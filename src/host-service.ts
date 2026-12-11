import type { Context } from '@deepseek-ai/cordis'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, join, resolve } from 'node:path'
import {
  extractReasoningParts,
  extractTextParts,
  getDshHome,
  listOfflineSessions,
  normalizeLogEvents,
  readOfflineSessionHistory,
  stripReasoningTags,
} from './session-store.js'
import type {
  AcpModeId,
  BridgeConfig,
  DiscoveryInfo,
  NormalizedHistoryEvent,
  PromptStreamEvent,
  SandboxMode,
  SessionSummary,
  WorkspaceSummary,
} from './types.js'

const PLUGIN_VERSION = '0.1.0'
const DISCOVERY_FILENAME = 'dsh-acp-bridge.json'

interface DshSessionHeader {
  id: string
  cwd?: string
  title?: string
  createdAt?: string
  agentPreset?: string
}

interface DshSessionLike {
  header: DshSessionHeader
  log?: unknown[]
  append?: (type: string, data: unknown) => void
  on?: (event: string, listener: (ev: unknown) => void) => (() => void) | void
  off?: (event: string, listener: (ev: unknown) => void) => void
}

interface DshAgentLike {
  session: DshSessionLike
  followup: (message: unknown) => void
  whenIdle: () => Promise<void>
  abort?: () => void
  cancel?: () => void
}

interface DshAgentHandle {
  agent: DshAgentLike
  dispose?: () => Promise<void> | void
}

interface AgentsService {
  get?: (id: string) => DshAgentLike | undefined
  list?: () => DshAgentLike[]
  create: (opts: {
    sessionId: string
    meta?: { cwd?: string; agentPreset?: string }
    agentOptions?: { provider?: string; model?: string }
    setup?: (agentCtx: Context) => Promise<void> | void
  }) => Promise<DshAgentHandle>
  resume: (opts: {
    resumeSessionId: string
    agentOptions?: { provider?: string; model?: string }
    setup?: (agentCtx: Context) => Promise<void> | void
  }) => Promise<DshAgentHandle>
}

interface SessionsService {
  get?: (id: string) => DshSessionLike | undefined
  list?: () => DshSessionLike[]
  flush?: (session: DshSessionLike) => Promise<void>
}

interface PersistenceHandle {
  header?: DshSessionHeader
  read?: (offset?: number) => Promise<unknown>
  close?: () => Promise<void>
}

interface PersistenceService {
  list?: () => Promise<unknown[]>
  open?: (id: string, mode: 'read' | 'write') => Promise<PersistenceHandle>
  inspect?: (id: string) => Promise<{ meta?: DshSessionHeader; events?: unknown[] } | undefined>
}

interface WorkspaceRecord {
  id?: string
  path: string
  name?: string
  attachSession?: (sessionId: string) => Promise<void> | void
}

interface WorkspaceRegistryService {
  list?: () => Promise<WorkspaceRecord[]> | WorkspaceRecord[]
  resolveByPath?: (path: string) => Promise<WorkspaceRecord | undefined>
  create?: (path: string) => Promise<WorkspaceRecord>
}

interface SessionTitleService {
  rename?: (sessionId: string, title: string) => Promise<unknown>
}

interface AgentPresetsService {
  mount?: (agentCtx: Context, preset: string) => Promise<void> | void
}

interface HostHelpers {
  createUserMessage: (input: { content: { type: 'text'; text: string }[]; source: { kind: 'user' } }) => unknown
  scopeOf?: (ctx: Context) => object | undefined
}

async function loadHostHelpers(): Promise<HostHelpers> {
  let createUserMessage: HostHelpers['createUserMessage'] = (input) => ({
    role: 'user',
    ...input,
  })
  let scopeOf: HostHelpers['scopeOf']

  try {
    const llmMod = (await import('@deepseek-ai/dsh-llm' as string)) as {
      createUserMessage?: HostHelpers['createUserMessage']
    }
    if (typeof llmMod.createUserMessage === 'function') {
      createUserMessage = llmMod.createUserMessage
    }
  } catch {
    // Fallback works in standalone/test environments
  }

  try {
    const scopeMod = (await import('@deepseek-ai/dsh-scope' as string)) as {
      scopeOf?: HostHelpers['scopeOf']
    }
    if (typeof scopeMod.scopeOf === 'function') {
      scopeOf = scopeMod.scopeOf
    }
  } catch {
    // Optional
  }

  return { createUserMessage, scopeOf }
}

function modeToSandboxAndPreset(modeId: AcpModeId, defaultPreset: string): { sandbox: SandboxMode; preset: string } {
  if (modeId === 'plan') {
    return { sandbox: 'read-only', preset: 'plan' }
  }
  if (modeId === 'full-access') {
    return { sandbox: 'danger-full-access', preset: defaultPreset }
  }
  return { sandbox: 'workspace-write', preset: defaultPreset }
}

async function canonicalCwd(cwd: string): Promise<string> {
  const resolved = resolve(cwd)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > 4 * 1024 * 1024) {
      throw new Error('Request body too large')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {} as T
  return JSON.parse(raw) as T
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

export class DshBridgeHostService {
  private server: http.Server | undefined
  private readonly token: string
  private readonly discoveryPath: string
  private readonly livePool = new Map<
    string,
    { sessionId: string; cwd: string; handle: DshAgentHandle; disposeOnEvict: boolean }
  >()
  private readonly activeTurns = new Map<string, AbortController>()
  private readonly pendingPermissions = new Map<
    string,
    { resolve: (outcome: 'allow-once' | 'allow-always' | 'reject-once' | 'cancelled') => void }
  >()
  private helpersPromise: Promise<HostHelpers> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: BridgeConfig,
  ) {
    this.token = config.authToken?.trim() || randomBytes(24).toString('hex')
    this.discoveryPath = join(getDshHome(), DISCOVERY_FILENAME)
  }

  private getHelpers(): Promise<HostHelpers> {
    if (!this.helpersPromise) {
      this.helpersPromise = loadHostHelpers()
    }
    return this.helpersPromise
  }

  private assertAllowedCwd(cwd: string): void {
    const roots = this.config.workspaceRoots
    if (!roots || roots.length === 0) return
    const target = resolve(cwd).toLowerCase()
    const allowed = roots.some((root) => {
      const r = resolve(root).toLowerCase()
      return target === r || target.startsWith(r + '\\') || target.startsWith(r + '/')
    })
    if (!allowed) {
      throw new Error(`Workspace path "${cwd}" is outside configured workspaceRoots`)
    }
  }

  async start(): Promise<DiscoveryInfo> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })

    await new Promise<void>((resolveStart, rejectStart) => {
      server.once('error', rejectStart)
      server.listen(this.config.port, this.config.host, () => {
        server.off('error', rejectStart)
        resolveStart()
      })
    })

    this.server = server
    const addr = server.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : this.config.port

    const info: DiscoveryInfo = {
      version: PLUGIN_VERSION,
      pid: process.pid,
      host: this.config.host,
      port: boundPort,
      token: this.token,
      startedAt: new Date().toISOString(),
    }

    await mkdir(getDshHome(), { recursive: true })
    await writeFile(this.discoveryPath, JSON.stringify(info, null, 2), 'utf8')
    return info
  }

  async stop(): Promise<void> {
    for (const [, pending] of this.pendingPermissions) {
      pending.resolve('cancelled')
    }
    this.pendingPermissions.clear()

    for (const [, ac] of this.activeTurns) {
      ac.abort()
    }
    this.activeTurns.clear()

    for (const [, entry] of this.livePool) {
      if (entry.disposeOnEvict) {
        try {
          await entry.handle.dispose?.()
        } catch {
          // Ignore dispose errors during shutdown
        }
      }
    }
    this.livePool.clear()

    if (this.server) {
      const srv = this.server
      this.server = undefined
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()))
    }

    try {
      await unlink(this.discoveryPath)
    } catch {
      // Ignore if already removed
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const auth = req.headers.authorization ?? ''
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      if (!bearer || !constantTimeTokenMatch(this.token, bearer)) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }

      const url = new URL(req.url ?? '/', `http://${this.config.host}:${this.config.port}`)
      const path = url.pathname
      const method = req.method ?? 'GET'

      if (method === 'GET' && path === '/health') {
        sendJson(res, 200, {
          ok: true,
          version: PLUGIN_VERSION,
          pid: process.pid,
          mode: 'live-bridge',
          capabilities: { prompt: true, loadSession: true, listSessions: true, workspaces: true },
        })
        return
      }

      if (method === 'GET' && path === '/workspaces') {
        const workspaces = await this.listWorkspaces()
        sendJson(res, 200, { workspaces })
        return
      }

      if (method === 'POST' && path === '/workspaces/ensure') {
        const body = await readJsonBody<{ cwd: string }>(req)
        if (!body.cwd) {
          sendJson(res, 400, { error: 'cwd is required' })
          return
        }
        this.assertAllowedCwd(body.cwd)
        const ws = await this.ensureWorkspace(body.cwd)
        sendJson(res, 200, { workspace: ws })
        return
      }

      if (method === 'GET' && path === '/sessions') {
        const cwdFilter = url.searchParams.get('cwd') ?? undefined
        const sessions = await this.listSessions(cwdFilter)
        sendJson(res, 200, { sessions })
        return
      }

      const sessionMatch = path.match(/^\/sessions\/([^/]+)$/)
      if (method === 'GET' && sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1])
        const detail = await this.loadSessionHistory(sessionId)
        if (!detail) {
          sendJson(res, 404, { error: `Session not found: ${sessionId}` })
          return
        }
        sendJson(res, 200, detail)
        return
      }

      if (method === 'POST' && path === '/sessions') {
        const body = await readJsonBody<{ cwd: string; title?: string; mode?: AcpModeId }>(req)
        if (!body.cwd) {
          sendJson(res, 400, { error: 'cwd is required' })
          return
        }
        this.assertAllowedCwd(body.cwd)
        const session = await this.createSession(body)
        sendJson(res, 200, { session })
        return
      }

      const resumeMatch = path.match(/^\/sessions\/([^/]+)\/resume$/)
      if (method === 'POST' && resumeMatch) {
        const sessionId = decodeURIComponent(resumeMatch[1])
        const session = await this.resumeSession(sessionId)
        sendJson(res, 200, { session })
        return
      }

      const titleMatch = path.match(/^\/sessions\/([^/]+)\/title$/)
      if (method === 'POST' && titleMatch) {
        const sessionId = decodeURIComponent(titleMatch[1])
        const body = await readJsonBody<{ title: string }>(req)
        if (!body.title?.trim()) {
          sendJson(res, 400, { error: 'title is required' })
          return
        }
        const title = await this.renameSession(sessionId, body.title.trim())
        sendJson(res, 200, { title })
        return
      }

      const modeMatch = path.match(/^\/sessions\/([^/]+)\/mode$/)
      if (method === 'POST' && modeMatch) {
        const sessionId = decodeURIComponent(modeMatch[1])
        const body = await readJsonBody<{ modeId: AcpModeId }>(req)
        await this.setSessionMode(sessionId, body.modeId ?? 'standard')
        sendJson(res, 200, { ok: true })
        return
      }

      const promptMatch = path.match(/^\/sessions\/([^/]+)\/prompt$/)
      if (method === 'POST' && promptMatch) {
        const sessionId = decodeURIComponent(promptMatch[1])
        const body = await readJsonBody<{ promptText: string }>(req)
        if (!body.promptText) {
          sendJson(res, 400, { error: 'promptText is required' })
          return
        }
        await this.streamPrompt(sessionId, body.promptText, res)
        return
      }

      const cancelMatch = path.match(/^\/sessions\/([^/]+)\/cancel$/)
      if (method === 'POST' && cancelMatch) {
        const sessionId = decodeURIComponent(cancelMatch[1])
        await this.cancelSession(sessionId)
        sendJson(res, 200, { ok: true })
        return
      }

      const permMatch = path.match(/^\/permissions\/([^/]+)$/)
      if (method === 'POST' && permMatch) {
        const reqId = decodeURIComponent(permMatch[1])
        const body = await readJsonBody<{ outcome: 'allow-once' | 'allow-always' | 'reject-once' | 'cancelled' }>(req)
        const pending = this.pendingPermissions.get(reqId)
        if (pending) {
          this.pendingPermissions.delete(reqId)
          pending.resolve(body.outcome ?? 'reject-once')
        }
        sendJson(res, 200, { ok: true })
        return
      }

      sendJson(res, 404, { error: `Unknown route: ${method} ${path}` })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendJson(res, 500, { error: message })
      } else {
        res.write(JSON.stringify({ type: 'error', message }) + '\n')
        res.end()
      }
    }
  }

  private async listWorkspaces(): Promise<WorkspaceSummary[]> {
    const byPath = new Map<string, WorkspaceSummary>()
    const registry = this.ctx.get('workspaceRegistry' as never, false) as WorkspaceRegistryService | undefined
    try {
      const items = (await registry?.list?.()) ?? []
      for (const w of items) {
        if (!w?.path) continue
        byPath.set(w.path, {
          id: w.id,
          path: w.path,
          name: w.name ?? basename(w.path),
        })
      }
    } catch {
      // Fallback to sessions
    }

    const sessions = await this.listSessions()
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

  private async ensureWorkspace(cwd: string): Promise<WorkspaceSummary> {
    const canonical = await canonicalCwd(cwd)
    const registry = this.ctx.get('workspaceRegistry' as never, false) as WorkspaceRegistryService | undefined
    if (registry) {
      const ws = (await registry.resolveByPath?.(canonical)) ?? (await registry.create?.(canonical))
      if (ws) {
        return { id: ws.id, path: ws.path ?? canonical, name: ws.name ?? basename(canonical) }
      }
    }
    return { path: canonical, name: basename(canonical) || canonical }
  }

  private async attachSessionToWorkspace(sessionId: string, cwd?: string): Promise<void> {
    if (!cwd) return
    try {
      const canonical = await canonicalCwd(cwd)
      const registry = this.ctx.get('workspaceRegistry' as never, false) as WorkspaceRegistryService | undefined
      const ws = (await registry?.resolveByPath?.(canonical)) ?? (await registry?.create?.(canonical))
      await ws?.attachSession?.(sessionId)
    } catch {
      // Best-effort workspace grouping
    }
  }

  private async listSessions(cwdFilter?: string): Promise<SessionSummary[]> {
    const map = new Map<string, SessionSummary>()
    const sessionsSvc = this.ctx.get('sessions' as never, false) as SessionsService | undefined

    try {
      for (const s of sessionsSvc?.list?.() ?? []) {
        if (!s?.header?.id) continue
        const normalized = normalizeLogEvents(s.log ?? [])
        map.set(s.header.id, {
          sessionId: s.header.id,
          cwd: s.header.cwd ?? '',
          title: normalized.title ?? s.header.title ?? null,
          createdAt: s.header.createdAt ?? null,
          updatedAt: s.header.createdAt ?? null,
          sandboxMode: normalized.sandboxMode,
          agentPreset: s.header.agentPreset,
          isLive: true,
        })
      }
    } catch {
      // Ignore live store errors
    }

    const persistence = this.ctx.get('sessionPersistence' as never, false) as PersistenceService | undefined
    try {
      const entries = (await persistence?.list?.()) ?? []
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue
        const rec = entry as { header?: DshSessionHeader; id?: string; cwd?: string }
        const header = rec.header ?? (rec.id ? (rec as unknown as DshSessionHeader) : undefined)
        if (!header?.id || map.has(header.id)) continue
        map.set(header.id, {
          sessionId: header.id,
          cwd: header.cwd ?? '',
          title: header.title ?? null,
          createdAt: header.createdAt ?? null,
          updatedAt: header.createdAt ?? null,
          agentPreset: header.agentPreset,
          isLive: false,
        })
      }
    } catch {
      // Fall back to disk scan
    }

    try {
      const diskSessions = await listOfflineSessions()
      for (const ds of diskSessions) {
        const existing = map.get(ds.sessionId)
        if (!existing) {
          map.set(ds.sessionId, ds)
        } else {
          if (!existing.title && ds.title) existing.title = ds.title
          if (ds.updatedAt) existing.updatedAt = ds.updatedAt
          if (!existing.sandboxMode && ds.sandboxMode) existing.sandboxMode = ds.sandboxMode
        }
      }
    } catch {
      // Ignore disk fallback error
    }

    let list = [...map.values()]
    if (cwdFilter) {
      const target = resolve(cwdFilter).toLowerCase()
      list = list.filter((s) => s.cwd && resolve(s.cwd).toLowerCase() === target)
    }
    list.sort((a, b) => (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? ''))
    return list
  }

  private async loadSessionHistory(
    sessionId: string,
  ): Promise<{ header: SessionSummary; events: NormalizedHistoryEvent[] } | undefined> {
    const sessionsSvc = this.ctx.get('sessions' as never, false) as SessionsService | undefined
    const live = sessionsSvc?.get?.(sessionId)
    if (live) {
      const normalized = normalizeLogEvents(live.log ?? [])
      return {
        header: {
          sessionId: live.header.id,
          cwd: live.header.cwd ?? '',
          title: normalized.title ?? live.header.title ?? null,
          createdAt: live.header.createdAt ?? null,
          sandboxMode: normalized.sandboxMode,
          agentPreset: live.header.agentPreset,
          isLive: true,
        },
        events: normalized.events,
      }
    }

    const persistence = this.ctx.get('sessionPersistence' as never, false) as PersistenceService | undefined
    if (persistence?.open) {
      let handle: PersistenceHandle | undefined
      try {
        handle = await persistence.open(sessionId, 'read')
        const raw = await handle.read?.(0)
        const rawEvents = Array.isArray(raw)
          ? raw
          : raw && typeof raw === 'object' && Array.isArray((raw as { events?: unknown }).events)
            ? (raw as { events: unknown[] }).events
            : undefined
        if (handle.header?.id && rawEvents) {
          const normalized = normalizeLogEvents(rawEvents)
          return {
            header: {
              sessionId: handle.header.id,
              cwd: handle.header.cwd ?? '',
              title: normalized.title ?? handle.header.title ?? null,
              createdAt: handle.header.createdAt ?? null,
              sandboxMode: normalized.sandboxMode,
              agentPreset: handle.header.agentPreset,
              isLive: false,
            },
            events: normalized.events,
          }
        }
      } catch {
        // Fall through to disk reader
      } finally {
        try {
          await handle?.close?.()
        } catch {
          // Ignore
        }
      }
    }

    return readOfflineSessionHistory(sessionId)
  }

  private async resolveOrResumeAgent(sessionId: string): Promise<{
    handle: DshAgentHandle
    disposeOnEvict: boolean
  }> {
    const pooled = this.livePool.get(sessionId)
    if (pooled) {
      return { handle: pooled.handle, disposeOnEvict: pooled.disposeOnEvict }
    }

    const agentsSvc = this.ctx.get('agents' as never, false) as AgentsService | undefined
    if (!agentsSvc) {
      throw new Error('dsh agents service is unavailable')
    }

    const liveAgent = agentsSvc.get?.(sessionId)
    if (liveAgent) {
      const handle: DshAgentHandle = { agent: liveAgent }
      this.cacheAgentHandle(sessionId, liveAgent.session.header.cwd ?? '', handle, false)
      return { handle, disposeOnEvict: false }
    }

    const presetsSvc = this.ctx.get('agentPresets' as never, false) as AgentPresetsService | undefined
    const helpers = await this.getHelpers()

    const handle = await agentsSvc.resume({
      resumeSessionId: sessionId,
      agentOptions: {
        ...(this.config.provider ? { provider: this.config.provider } : {}),
        ...(this.config.model ? { model: this.config.model } : {}),
      },
      setup: async (agentCtx) => {
        if (helpers.scopeOf && helpers.scopeOf(agentCtx) === undefined) return
        await presetsSvc?.mount?.(agentCtx, this.config.preset)
      },
    })

    await this.attachSessionToWorkspace(sessionId, handle.agent.session.header.cwd)
    this.cacheAgentHandle(sessionId, handle.agent.session.header.cwd ?? '', handle, true)
    return { handle, disposeOnEvict: true }
  }

  private cacheAgentHandle(
    sessionId: string,
    cwd: string,
    handle: DshAgentHandle,
    disposeOnEvict: boolean,
  ): void {
    while (this.livePool.size >= this.config.maxAgents) {
      const oldestId = this.livePool.keys().next().value as string | undefined
      if (!oldestId) break
      const old = this.livePool.get(oldestId)
      this.livePool.delete(oldestId)
      if (old?.disposeOnEvict) {
        void Promise.resolve(old.handle.dispose?.()).catch(() => {})
      }
    }
    this.livePool.set(sessionId, { sessionId, cwd, handle, disposeOnEvict })
  }

  private async createSession(params: {
    cwd: string
    title?: string
    mode?: AcpModeId
  }): Promise<SessionSummary> {
    const agentsSvc = this.ctx.get('agents' as never, false) as AgentsService | undefined
    if (!agentsSvc) {
      throw new Error('dsh agents service is unavailable')
    }

    const canonical = await canonicalCwd(params.cwd)
    const sessionId = randomUUID()
    const presetsSvc = this.ctx.get('agentPresets' as never, false) as AgentPresetsService | undefined
    const helpers = await this.getHelpers()
    const { sandbox, preset } = modeToSandboxAndPreset(params.mode ?? 'standard', this.config.preset)

    const handle = await agentsSvc.create({
      sessionId,
      meta: { cwd: canonical, agentPreset: preset },
      agentOptions: {
        ...(this.config.provider ? { provider: this.config.provider } : {}),
        ...(this.config.model ? { model: this.config.model } : {}),
      },
      setup: async (agentCtx) => {
        if (helpers.scopeOf && helpers.scopeOf(agentCtx) === undefined) return
        await presetsSvc?.mount?.(agentCtx, preset)
      },
    })

    try {
      handle.agent.session.append?.('sandbox/mode', { mode: sandbox })
    } catch {
      // Ignore if sandbox/mode not supported
    }

    if (params.title?.trim()) {
      await this.renameSession(sessionId, params.title.trim())
    }

    await this.attachSessionToWorkspace(sessionId, canonical)
    this.cacheAgentHandle(sessionId, canonical, handle, true)

    return {
      sessionId,
      cwd: canonical,
      title: params.title?.trim() ?? null,
      createdAt: handle.agent.session.header.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sandboxMode: sandbox,
      agentPreset: preset,
      isLive: true,
    }
  }

  private async resumeSession(sessionId: string): Promise<SessionSummary> {
    const { handle } = await this.resolveOrResumeAgent(sessionId)
    const header = handle.agent.session.header
    const normalized = normalizeLogEvents(handle.agent.session.log ?? [])
    return {
      sessionId: header.id,
      cwd: header.cwd ?? '',
      title: normalized.title ?? header.title ?? null,
      createdAt: header.createdAt ?? null,
      updatedAt: new Date().toISOString(),
      sandboxMode: normalized.sandboxMode,
      agentPreset: header.agentPreset,
      isLive: true,
    }
  }

  private async renameSession(sessionId: string, title: string): Promise<string> {
    const titleSvc = this.ctx.get('sessionTitle' as never, false) as SessionTitleService | undefined
    if (titleSvc?.rename) {
      await titleSvc.rename(sessionId, title)
    } else {
      const sessionsSvc = this.ctx.get('sessions' as never, false) as SessionsService | undefined
      const live = sessionsSvc?.get?.(sessionId)
      live?.append?.('session/title', { title })
    }
    return title
  }

  private async setSessionMode(sessionId: string, modeId: AcpModeId): Promise<void> {
    const { handle } = await this.resolveOrResumeAgent(sessionId)
    const { sandbox } = modeToSandboxAndPreset(modeId, this.config.preset)
    handle.agent.session.append?.('sandbox/mode', { mode: sandbox })
  }

  private async cancelSession(sessionId: string): Promise<void> {
    const ac = this.activeTurns.get(sessionId)
    ac?.abort()
    const pooled = this.livePool.get(sessionId)
    if (pooled) {
      try {
        pooled.handle.agent.abort?.()
        pooled.handle.agent.cancel?.()
      } catch {
        // Ignore
      }
    }
  }

  private async streamPrompt(sessionId: string, promptText: string, res: ServerResponse): Promise<void> {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })

    const writeEvent = (ev: PromptStreamEvent): void => {
      if (!res.writableEnded) {
        res.write(JSON.stringify(ev) + '\n')
      }
    }

    const ac = new AbortController()
    this.activeTurns.set(sessionId, ac)

    const { handle } = await this.resolveOrResumeAgent(sessionId)
    const helpers = await this.getHelpers()
    const session = handle.agent.session
    const baseline = (session.log ?? []).length
    let sentCount = baseline
    let toolCounter = 0

    const emitNewEvents = (): void => {
      const log = session.log ?? []
      while (sentCount < log.length) {
        const raw = log[sentCount]
        sentCount += 1
        if (!raw || typeof raw !== 'object') continue
        const ev = raw as { type?: string; data?: Record<string, unknown>; message?: { content?: unknown } }
        if (ev.type === 'assistant/message') {
          const msg = (ev.data?.message as { content?: unknown } | undefined) ?? ev.message
          const content = msg?.content ?? ev.data?.content
          const thought = extractReasoningParts(content)
          if (thought.trim()) {
            writeEvent({ type: 'agent_thought_chunk', text: thought })
          }
          const text = stripReasoningTags(extractTextParts(content))
          if (text) {
            writeEvent({ type: 'agent_message_chunk', text })
          }
        } else if (ev.type === 'tool/call') {
          toolCounter += 1
          const toolName = String(ev.data?.name ?? ev.data?.toolName ?? 'tool')
          const toolCallId = String(ev.data?.id ?? ev.data?.callId ?? `call_${toolCounter}`)
          writeEvent({
            type: 'tool_call',
            toolCallId,
            toolName,
            title: `Run ${toolName}`,
            rawInput: ev.data?.input ?? ev.data?.arguments,
          })
        } else if (ev.type === 'tool/result') {
          const toolCallId = String(ev.data?.id ?? ev.data?.callId ?? `call_${Math.max(1, toolCounter)}`)
          const isError = Boolean(ev.data?.isError ?? ev.data?.error)
          const text =
            extractTextParts(ev.data?.content) ||
            (typeof ev.data?.output === 'string'
              ? ev.data.output
              : ev.data?.output !== undefined
                ? JSON.stringify(ev.data.output)
                : '')
          writeEvent({
            type: 'tool_call_update',
            toolCallId,
            status: isError ? 'failed' : 'completed',
            text: text.slice(0, 8000),
            rawOutput: ev.data?.output ?? ev.data?.content,
          })
        }
      }
    }

    const pollTimer = setInterval(emitNewEvents, 120)
    const onAbort = (): void => {
      try {
        handle.agent.abort?.()
        handle.agent.cancel?.()
      } catch {
        // Ignore
      }
    }
    ac.signal.addEventListener('abort', onAbort, { once: true })

    try {
      handle.agent.followup(
        helpers.createUserMessage({
          content: [{ type: 'text', text: promptText }],
          source: { kind: 'user' },
        }),
      )
      await handle.agent.whenIdle()
      emitNewEvents()

      const sessionsSvc = this.ctx.get('sessions' as never, false) as SessionsService | undefined
      await sessionsSvc?.flush?.(session).catch(() => {})

      writeEvent({
        type: 'done',
        stopReason: ac.signal.aborted ? 'cancelled' : 'end_turn',
      })
    } catch (err) {
      writeEvent({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      })
    } finally {
      clearInterval(pollTimer)
      ac.signal.removeEventListener('abort', onAbort)
      this.activeTurns.delete(sessionId)
      if (!res.writableEnded) {
        res.end()
      }
    }
  }
}
