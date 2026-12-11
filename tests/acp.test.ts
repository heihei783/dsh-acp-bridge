import * as acp from '@agentclientprotocol/sdk'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { createAcpAgent } from '../src/acp-agent.js'
import { DshBridgeClient } from '../src/bridge-client.js'
import { DshBridgeHostService } from '../src/host-service.js'
import { listOfflineSessions, readOfflineSessionHistory } from '../src/session-store.js'
import type { AcpModeId, DshBackend, PromptStreamEvent, SessionSummary, WorkspaceSummary } from '../src/types.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function createMockBackend(): DshBackend {
  const workspaces: WorkspaceSummary[] = [
    { id: 'ws-1', path: 'E:\\dev\\demo', name: 'demo', sessionCount: 1 },
  ]
  const sessions: SessionSummary[] = [
    {
      sessionId: 'sess-existing',
      cwd: 'E:\\dev\\demo',
      title: 'Fix login flow',
      createdAt: '2026-12-11T04:00:00.000Z',
      updatedAt: '2026-12-11T04:05:00.000Z',
      sandboxMode: 'workspace-write',
      isLive: true,
    },
  ]

  return {
    async getStatus() {
      return {
        online: true,
        mode: 'mock',
        version: '0.1.0',
        capabilities: { prompt: true, loadSession: true, listSessions: true, workspaces: true },
      }
    },
    async listWorkspaces() {
      return workspaces
    },
    async listSessions(params) {
      const filtered = params?.cwd ? sessions.filter((s) => s.cwd === params.cwd) : sessions
      return { sessions: filtered }
    },
    async loadSessionHistory(sessionId) {
      const found = sessions.find((s) => s.sessionId === sessionId)
      if (!found) throw new Error(`Not found: ${sessionId}`)
      return {
        header: found,
        events: [
          { kind: 'user_message', text: 'Check auth.ts' },
          { kind: 'agent_thought', text: 'Reading auth.ts first' },
          { kind: 'tool_call', toolCallId: 'call_1', toolName: 'read_file', title: 'Run read_file' },
          { kind: 'tool_result', toolCallId: 'call_1', status: 'completed', text: 'export const ok = true' },
          { kind: 'agent_message', text: 'auth.ts looks clean.' },
        ],
      }
    },
    async createSession(params) {
      const created: SessionSummary = {
        sessionId: 'sess-new-1',
        cwd: params.cwd,
        title: params.title ?? null,
        sandboxMode: 'workspace-write',
        isLive: true,
      }
      sessions.push(created)
      return created
    },
    async resumeSession(params) {
      const found = sessions.find((s) => s.sessionId === params.sessionId)
      if (!found) throw new Error(`Not found: ${params.sessionId}`)
      return found
    },
    async setSessionTitle(params) {
      const found = sessions.find((s) => s.sessionId === params.sessionId)
      if (!found) throw new Error(`Not found: ${params.sessionId}`)
      found.title = params.title
      return { title: params.title }
    },
    async setSessionMode(params) {
      const found = sessions.find((s) => s.sessionId === params.sessionId)
      if (!found) throw new Error(`Not found: ${params.sessionId}`)
      const map: Record<AcpModeId, SessionSummary['sandboxMode']> = {
        standard: 'workspace-write',
        plan: 'read-only',
        'full-access': 'danger-full-access',
      }
      found.sandboxMode = map[params.modeId]
    },
    async promptStream(params, onEvent) {
      const events: PromptStreamEvent[] = [
        { type: 'agent_thought_chunk', text: 'Planning task' },
        { type: 'tool_call', toolCallId: 'c1', toolName: 'edit_file', title: 'Run edit_file' },
        { type: 'tool_call_update', toolCallId: 'c1', status: 'completed', text: 'Updated' },
        { type: 'agent_message_chunk', text: `Executed: ${params.promptText}` },
      ]
      for (const ev of events) {
        await onEvent(ev)
      }
      return { stopReason: 'end_turn' }
    },
    async cancelSession() {},
  }
}

describe('dsh-acp-bridge ACP protocol', () => {
  it('handles initialize, session/list, session/load replay, session/new, session/prompt, and _dsh extensions', async () => {
    const backend = createMockBackend()
    const agentApp = createAcpAgent(backend)
    const updates: acp.SessionNotification[] = []

    const clientApp = acp.client().onNotification(acp.CLIENT_METHODS.session_update, async (ctx) => {
      updates.push(ctx.params)
    })

    const conn = clientApp.connect(agentApp)
    try {
      const init = await conn.agent.request(acp.AGENT_METHODS.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      })
      expect(init.agentCapabilities?.loadSession).toBe(true)
      expect(init.agentInfo?.name).toBe('dsh-acp-bridge')

      const listRes = await conn.agent.request(acp.AGENT_METHODS.session_list, {})
      expect(listRes.sessions).toHaveLength(1)
      expect(listRes.sessions[0].sessionId).toBe('sess-existing')

      await conn.agent.request(acp.AGENT_METHODS.session_load, {
        sessionId: 'sess-existing',
        cwd: 'E:\\dev\\demo',
        mcpServers: [],
      })
      expect(updates.some((u) => u.update.sessionUpdate === 'user_message_chunk')).toBe(true)
      expect(updates.some((u) => u.update.sessionUpdate === 'agent_message_chunk')).toBe(true)
      expect(updates.some((u) => u.update.sessionUpdate === 'tool_call')).toBe(true)

      updates.length = 0
      const created = await conn.agent.request(acp.AGENT_METHODS.session_new, {
        cwd: 'E:\\dev\\demo',
        mcpServers: [],
      })
      expect(created.sessionId).toBe('sess-new-1')

      await conn.agent.request(acp.AGENT_METHODS.session_set_mode, {
        sessionId: created.sessionId,
        modeId: 'plan',
      })
      const renamed = await conn.agent.request(acp.AGENT_METHODS.session_set_title, {
        sessionId: created.sessionId,
        title: 'Refactored module',
      })
      expect(renamed.title).toBe('Refactored module')

      const promptRes = await conn.agent.request(acp.AGENT_METHODS.session_prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'Run tests' }],
      })
      expect(promptRes.stopReason).toBe('end_turn')
      expect(updates.some((u) => u.update.sessionUpdate === 'agent_message_chunk')).toBe(true)

      const wsRes = await conn.agent.request<{ workspaces: WorkspaceSummary[] }>('_dsh/workspaces/list', {})
      expect(wsRes.workspaces).toHaveLength(1)
      expect(wsRes.workspaces[0].path).toBe('E:\\dev\\demo')
    } finally {
      conn.close()
    }
  })
})

describe('session-store offline v4 zstd reader', () => {
  it('reads session.v4.jsonl.zstd history and normalizes events', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-acp-home-'))
    tempDirs.push(home)

    const sessDir = join(home, 'sessions', '--E-dev-demo--', 'session-abc-123')
    await mkdir(sessDir, { recursive: true })

    const lines = [
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'abc-123',
        createdAt: '2026-12-11T01:00:00.000Z',
        cwd: 'E:\\dev\\demo',
        agentPreset: 'standard',
      }),
      JSON.stringify({ type: 'session/title', data: { title: 'Offline session' } }),
      JSON.stringify({
        type: 'user/message',
        data: { message: { content: [{ type: 'text', text: 'Hello dsh' }] } },
      }),
      JSON.stringify({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '<think>hmm</think>Done!' }] } },
      }),
    ].join('\n')

    await writeFile(join(sessDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines, 'utf8')))

    const list = await listOfflineSessions(home)
    expect(list).toHaveLength(1)
    expect(list[0].sessionId).toBe('abc-123')
    expect(list[0].title).toBe('Offline session')

    const detail = await readOfflineSessionHistory('abc-123', home)
    expect(detail?.events).toHaveLength(2)
    expect(detail?.events[0]).toMatchObject({ kind: 'user_message', text: 'Hello dsh' })
    expect(detail?.events[1]).toMatchObject({ kind: 'agent_message', text: 'Done!' })
  })
})

describe('DshBridgeHostService + DshBridgeClient loopback', () => {
  it('serves live workspaces, sessions, and streaming prompts over authenticated HTTP', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-acp-bridge-'))
    tempDirs.push(home)
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = home

    const fakeLog: unknown[] = []
    const fakeSession = {
      header: { id: 'live-1', cwd: 'E:\\dev\\demo', createdAt: '2026-12-11T02:00:00.000Z' },
      log: fakeLog,
      append(type: string, data: unknown) {
        fakeLog.push({ type, data })
      },
    }
    const fakeAgent = {
      session: fakeSession,
      followup() {
        fakeLog.push({
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'Live response' }] } },
        })
      },
      async whenIdle() {},
    }

    const services = new Map<string, unknown>([
      ['sessions', { list: () => [fakeSession], get: (id: string) => (id === 'live-1' ? fakeSession : undefined) }],
      ['sessionPersistence', { list: async () => [] }],
      ['agents', { get: (id: string) => (id === 'live-1' ? fakeAgent : undefined), create: async () => ({ agent: fakeAgent }), resume: async () => ({ agent: fakeAgent }) }],
      ['workspaceRegistry', { list: async () => [{ id: 'w1', path: 'E:\\dev\\demo', name: 'demo' }] }],
    ])

    const fakeCtx = {
      get: (key: string) => services.get(key),
    } as never

    const service = new DshBridgeHostService(fakeCtx, {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      preset: 'standard',
      defaultSandbox: 'workspace-write',
      approvalMode: 'auto-allow',
      maxAgents: 4,
    })

    try {
      const info = await service.start()
      const client = new DshBridgeClient({
        url: `http://${info.host}:${info.port}`,
        token: info.token,
      })

      const status = await client.getStatus()
      expect(status.online).toBe(true)
      expect(status.mode).toBe('live-bridge')

      const ws = await client.listWorkspaces()
      expect(ws.some((w) => w.path === 'E:\\dev\\demo')).toBe(true)

      const streamed: PromptStreamEvent[] = []
      const res = await client.promptStream(
        { sessionId: 'live-1', promptText: 'Ping' },
        (ev) => {
          streamed.push(ev)
        },
      )
      expect(res.stopReason).toBe('end_turn')
      expect(streamed.some((e) => e.type === 'agent_message_chunk' && e.text === 'Live response')).toBe(true)
    } finally {
      await service.stop()
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })
})
