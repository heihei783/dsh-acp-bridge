import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type { NormalizedHistoryEvent, SandboxMode, SessionSummary, WorkspaceSummary } from './types.js'

const SESSION_FILE_CANDIDATES = [
  'session.v4.jsonl.zstd',
  'session.v3.jsonl.zstd',
  'session.jsonl.zstd',
  'session.jsonl',
] as const

export function getDshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

export function stripReasoningTags(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
    .trim()
}

export function extractTextParts(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { type?: unknown; text?: unknown; content?: unknown }
    if (rec.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text)
    } else if (typeof rec.content === 'string') {
      parts.push(rec.content)
    }
  }
  return parts.join('\n')
}

export function extractReasoningParts(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { type?: unknown; text?: unknown; thinking?: unknown }
    if ((rec.type === 'thinking' || rec.type === 'reasoning') && typeof rec.text === 'string') {
      parts.push(rec.text)
    } else if (typeof rec.thinking === 'string') {
      parts.push(rec.thinking)
    }
  }
  return parts.join('\n')
}

export function normalizeLogEvents(rawEvents: readonly unknown[]): {
  events: NormalizedHistoryEvent[]
  title?: string
  sandboxMode?: SandboxMode
} {
  const events: NormalizedHistoryEvent[] = []
  let title: string | undefined
  let sandboxMode: SandboxMode | undefined
  let callCounter = 0

  for (const raw of rawEvents) {
    if (!raw || typeof raw !== 'object') continue
    const ev = raw as {
      type?: string
      timestamp?: string
      data?: Record<string, unknown>
      message?: { content?: unknown }
      title?: string
      mode?: string
    }
    const ts = typeof ev.timestamp === 'string' ? ev.timestamp : undefined

    if (ev.type === 'session/title') {
      const nextTitle = (ev.data?.title as string | undefined) ?? ev.title
      if (typeof nextTitle === 'string' && nextTitle.trim()) title = nextTitle.trim()
      continue
    }

    if (ev.type === 'sandbox/mode') {
      const m = (ev.data?.mode as string | undefined) ?? ev.mode
      if (m === 'read-only' || m === 'workspace-write' || m === 'danger-full-access') {
        sandboxMode = m
      }
      continue
    }

    if (ev.type === 'user/message') {
      const msg = (ev.data?.message as { content?: unknown } | undefined) ?? ev.message
      const text = extractTextParts(msg?.content ?? ev.data?.content)
      if (text.trim()) {
        events.push({ kind: 'user_message', text, timestamp: ts })
      }
      continue
    }

    if (ev.type === 'assistant/message') {
      const msg = (ev.data?.message as { content?: unknown } | undefined) ?? ev.message
      const content = msg?.content ?? ev.data?.content
      const thought = extractReasoningParts(content)
      if (thought.trim()) {
        events.push({ kind: 'agent_thought', text: thought, timestamp: ts })
      }
      const rawText = extractTextParts(content)
      const cleaned = stripReasoningTags(rawText)
      if (cleaned) {
        events.push({ kind: 'agent_message', text: cleaned, timestamp: ts })
      }
      continue
    }

    if (ev.type === 'tool/call') {
      callCounter += 1
      const toolName = String(ev.data?.name ?? ev.data?.toolName ?? 'tool')
      const toolCallId = String(ev.data?.id ?? ev.data?.callId ?? `call_${callCounter}`)
      const rawInput = ev.data?.input ?? ev.data?.arguments
      events.push({
        kind: 'tool_call',
        toolCallId,
        toolName,
        title: `Run ${toolName}`,
        rawInput,
        timestamp: ts,
      })
      continue
    }

    if (ev.type === 'tool/result') {
      const toolCallId = String(ev.data?.id ?? ev.data?.callId ?? `call_${Math.max(1, callCounter)}`)
      const isError = Boolean(ev.data?.isError ?? ev.data?.error)
      const text =
        extractTextParts(ev.data?.content) ||
        (typeof ev.data?.output === 'string'
          ? ev.data.output
          : ev.data?.output !== undefined
            ? JSON.stringify(ev.data.output)
            : '')
      events.push({
        kind: 'tool_result',
        toolCallId,
        status: isError ? 'failed' : 'completed',
        text: text.slice(0, 8000),
        rawOutput: ev.data?.output ?? ev.data?.content,
        timestamp: ts,
      })
    }
  }

  return { events, title, sandboxMode }
}

async function readSessionFileLines(sessionDir: string): Promise<{ lines: unknown[]; mtimeIso: string } | undefined> {
  for (const candidate of SESSION_FILE_CANDIDATES) {
    const filePath = join(sessionDir, candidate)
    try {
      const st = await stat(filePath)
      const buf = await readFile(filePath)
      const text = candidate.endsWith('.zstd')
        ? zstdDecompressSync(buf).toString('utf8')
        : buf.toString('utf8')
      const lines: unknown[] = []
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          lines.push(JSON.parse(trimmed))
        } catch {
          // Skip malformed line so one bad line does not break the session
        }
      }
      return { lines, mtimeIso: st.mtime.toISOString() }
    } catch {
      // Try next candidate
    }
  }
  return undefined
}

export async function listOfflineSessions(dshHome = getDshHome()): Promise<SessionSummary[]> {
  const sessionsRoot = join(dshHome, 'sessions')
  let workspaceDirs: string[]
  try {
    workspaceDirs = await readdir(sessionsRoot)
  } catch {
    return []
  }

  const summaries: SessionSummary[] = []
  for (const wsDirName of workspaceDirs) {
    const wsPath = join(sessionsRoot, wsDirName)
    let wsStat
    try {
      wsStat = await stat(wsPath)
    } catch {
      continue
    }
    if (!wsStat.isDirectory()) continue

    let sessionDirs: string[]
    try {
      sessionDirs = await readdir(wsPath)
    } catch {
      continue
    }

    for (const sessDirName of sessionDirs) {
      const sessPath = join(wsPath, sessDirName)
      const parsed = await readSessionFileLines(sessPath)
      if (!parsed || parsed.lines.length === 0) continue

      const first = parsed.lines[0] as Record<string, unknown>
      const sessionId =
        typeof first.id === 'string'
          ? first.id
          : sessDirName.replace(/^session-/, '')
      const cwd = typeof first.cwd === 'string' ? first.cwd : ''
      const normalized = normalizeLogEvents(parsed.lines.slice(1))

      summaries.push({
        sessionId,
        cwd,
        title: normalized.title ?? (typeof first.title === 'string' ? first.title : null),
        createdAt: typeof first.createdAt === 'string' ? first.createdAt : null,
        updatedAt: parsed.mtimeIso,
        sandboxMode: normalized.sandboxMode,
        agentPreset: typeof first.agentPreset === 'string' ? first.agentPreset : undefined,
        isLive: false,
      })
    }
  }

  summaries.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return summaries
}

export async function readOfflineSessionHistory(
  sessionId: string,
  dshHome = getDshHome(),
): Promise<{ header: SessionSummary; events: NormalizedHistoryEvent[] } | undefined> {
  const sessionsRoot = join(dshHome, 'sessions')
  let workspaceDirs: string[]
  try {
    workspaceDirs = await readdir(sessionsRoot)
  } catch {
    return undefined
  }

  for (const wsDirName of workspaceDirs) {
    const wsPath = join(sessionsRoot, wsDirName)
    let sessionDirs: string[]
    try {
      sessionDirs = await readdir(wsPath)
    } catch {
      continue
    }
    for (const sessDirName of sessionDirs) {
      const cleanDirId = sessDirName.replace(/^session-/, '')
      if (cleanDirId !== sessionId && sessDirName !== sessionId) continue

      const parsed = await readSessionFileLines(join(wsPath, sessDirName))
      if (!parsed || parsed.lines.length === 0) continue

      const first = parsed.lines[0] as Record<string, unknown>
      const normalized = normalizeLogEvents(parsed.lines.slice(1))
      return {
        header: {
          sessionId: typeof first.id === 'string' ? first.id : cleanDirId,
          cwd: typeof first.cwd === 'string' ? first.cwd : '',
          title: normalized.title ?? (typeof first.title === 'string' ? first.title : null),
          createdAt: typeof first.createdAt === 'string' ? first.createdAt : null,
          updatedAt: parsed.mtimeIso,
          sandboxMode: normalized.sandboxMode,
          agentPreset: typeof first.agentPreset === 'string' ? first.agentPreset : undefined,
          isLive: false,
        },
        events: normalized.events,
      }
    }
  }
  return undefined
}

export async function listOfflineWorkspaces(dshHome = getDshHome()): Promise<WorkspaceSummary[]> {
  const sessions = await listOfflineSessions(dshHome)
  const byPath = new Map<string, WorkspaceSummary>()
  for (const s of sessions) {
    if (!s.cwd) continue
    const existing = byPath.get(s.cwd)
    if (existing) {
      existing.sessionCount = (existing.sessionCount ?? 0) + 1
    } else {
      byPath.set(s.cwd, {
        path: s.cwd,
        name: basename(s.cwd) || s.cwd,
        sessionCount: 1,
      })
    }
  }
  return [...byPath.values()]
}
