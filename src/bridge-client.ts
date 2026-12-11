import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getDshHome,
  listOfflineSessions,
  listOfflineWorkspaces,
  readOfflineSessionHistory,
} from './session-store.js'
import type {
  AcpModeId,
  DiscoveryInfo,
  DshBackend,
  NormalizedHistoryEvent,
  PromptStreamEvent,
  SessionSummary,
  WorkspaceSummary,
} from './types.js'

export interface BridgeClientOptions {
  url?: string
  token?: string
  discoveryPath?: string
}

interface Endpoint {
  baseUrl: string
  token: string
}

export class DshBridgeClient implements DshBackend {
  private readonly discoveryPath: string

  constructor(private readonly options: BridgeClientOptions = {}) {
    this.discoveryPath = options.discoveryPath ?? join(getDshHome(), 'dsh-acp-bridge.json')
  }

  private async resolveEndpoint(): Promise<Endpoint | undefined> {
    const envUrl = this.options.url ?? process.env.DSH_ACP_BRIDGE_URL
    const envToken = this.options.token ?? process.env.DSH_ACP_BRIDGE_TOKEN
    if (envUrl && envToken) {
      return { baseUrl: envUrl.replace(/\/$/, ''), token: envToken }
    }

    try {
      const raw = await readFile(this.discoveryPath, 'utf8')
      const info = JSON.parse(raw) as DiscoveryInfo
      if (info.host && info.port && info.token) {
        return { baseUrl: `http://${info.host}:${info.port}`, token: info.token }
      }
    } catch {
      return undefined
    }
    return undefined
  }

  private async getLiveEndpoint(): Promise<Endpoint | undefined> {
    const ep = await this.resolveEndpoint()
    if (!ep) return undefined
    try {
      const res = await fetch(`${ep.baseUrl}/health`, {
        headers: { Authorization: `Bearer ${ep.token}` },
        signal: AbortSignal.timeout(1500),
      })
      if (res.ok) return ep
    } catch {
      return undefined
    }
    return undefined
  }

  private async requireLiveEndpoint(): Promise<Endpoint> {
    const ep = await this.getLiveEndpoint()
    if (!ep) {
      throw new Error(
        'DeepSeek Harness (dsh) live bridge is not reachable. Start dsh with the dsh-acp-bridge plugin enabled, or set DSH_ACP_BRIDGE_URL and DSH_ACP_BRIDGE_TOKEN.',
      )
    }
    return ep
  }

  private async requestJson<T>(ep: Endpoint, path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${ep.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${ep.token}`,
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    })
    if (!res.ok) {
      let msg = `Bridge HTTP ${res.status}`
      try {
        const body = (await res.json()) as { error?: string }
        if (body.error) msg = body.error
      } catch {
        // Ignore parse error
      }
      throw new Error(msg)
    }
    return (await res.json()) as T
  }

  async getStatus(): Promise<{
    online: boolean
    mode: 'live-bridge' | 'offline-store' | 'mock'
    version: string
    capabilities: { prompt: boolean; loadSession: boolean; listSessions: boolean; workspaces: boolean }
  }> {
    const ep = await this.getLiveEndpoint()
    if (ep) {
      const health = await this.requestJson<{
        version: string
        capabilities: { prompt: boolean; loadSession: boolean; listSessions: boolean; workspaces: boolean }
      }>(ep, '/health')
      return {
        online: true,
        mode: 'live-bridge',
        version: health.version,
        capabilities: health.capabilities,
      }
    }
    return {
      online: false,
      mode: 'offline-store',
      version: '0.1.0',
      capabilities: { prompt: false, loadSession: true, listSessions: true, workspaces: true },
    }
  }

  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    const ep = await this.getLiveEndpoint()
    if (ep) {
      const data = await this.requestJson<{ workspaces: WorkspaceSummary[] }>(ep, '/workspaces')
      return data.workspaces
    }
    return listOfflineWorkspaces()
  }

  async listSessions(params?: {
    cwd?: string
    cursor?: string
  }): Promise<{ sessions: SessionSummary[]; nextCursor?: string }> {
    const ep = await this.getLiveEndpoint()
    const query = params?.cwd ? `?cwd=${encodeURIComponent(params.cwd)}` : ''
    const all = ep
      ? (await this.requestJson<{ sessions: SessionSummary[] }>(ep, `/sessions${query}`)).sessions
      : (await listOfflineSessions()).filter((s) => !params?.cwd || s.cwd === params.cwd)

    const offset = params?.cursor ? Math.max(0, Number.parseInt(params.cursor, 10) || 0) : 0
    const pageSize = 50
    const slice = all.slice(offset, offset + pageSize)
    const nextCursor = offset + pageSize < all.length ? String(offset + pageSize) : undefined
    return { sessions: slice, ...(nextCursor ? { nextCursor } : {}) }
  }

  async loadSessionHistory(
    sessionId: string,
  ): Promise<{ header: SessionSummary; events: NormalizedHistoryEvent[] }> {
    const ep = await this.getLiveEndpoint()
    if (ep) {
      return this.requestJson<{ header: SessionSummary; events: NormalizedHistoryEvent[] }>(
        ep,
        `/sessions/${encodeURIComponent(sessionId)}`,
      )
    }
    const offline = await readOfflineSessionHistory(sessionId)
    if (!offline) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    return offline
  }

  async createSession(params: {
    cwd: string
    title?: string
    mode?: AcpModeId
  }): Promise<SessionSummary> {
    const ep = await this.requireLiveEndpoint()
    const data = await this.requestJson<{ session: SessionSummary }>(ep, '/sessions', {
      method: 'POST',
      body: JSON.stringify(params),
    })
    return data.session
  }

  async resumeSession(params: { sessionId: string; cwd?: string }): Promise<SessionSummary> {
    const ep = await this.requireLiveEndpoint()
    const data = await this.requestJson<{ session: SessionSummary }>(
      ep,
      `/sessions/${encodeURIComponent(params.sessionId)}/resume`,
      { method: 'POST', body: JSON.stringify({ cwd: params.cwd }) },
    )
    return data.session
  }

  async setSessionTitle(params: { sessionId: string; title: string }): Promise<{ title: string }> {
    const ep = await this.requireLiveEndpoint()
    return this.requestJson<{ title: string }>(
      ep,
      `/sessions/${encodeURIComponent(params.sessionId)}/title`,
      { method: 'POST', body: JSON.stringify({ title: params.title }) },
    )
  }

  async setSessionMode(params: { sessionId: string; modeId: AcpModeId }): Promise<void> {
    const ep = await this.requireLiveEndpoint()
    await this.requestJson(ep, `/sessions/${encodeURIComponent(params.sessionId)}/mode`, {
      method: 'POST',
      body: JSON.stringify({ modeId: params.modeId }),
    })
  }

  async promptStream(
    params: { sessionId: string; promptText: string; signal?: AbortSignal },
    onEvent: (event: PromptStreamEvent) => Promise<void> | void,
  ): Promise<{ stopReason: 'end_turn' | 'cancelled' }> {
    const ep = await this.requireLiveEndpoint()
    const res = await fetch(`${ep.baseUrl}/sessions/${encodeURIComponent(params.sessionId)}/prompt`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ep.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ promptText: params.promptText }),
      signal: params.signal,
    })

    if (!res.ok || !res.body) {
      throw new Error(`Prompt failed with HTTP ${res.status}`)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let stopReason: 'end_turn' | 'cancelled' = 'end_turn'

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const ev = JSON.parse(trimmed) as PromptStreamEvent
        if (ev.type === 'done') {
          stopReason = ev.stopReason
        } else if (ev.type === 'error') {
          throw new Error(ev.message)
        } else {
          await onEvent(ev)
        }
      }
    }

    if (buffer.trim()) {
      const ev = JSON.parse(buffer.trim()) as PromptStreamEvent
      if (ev.type === 'done') {
        stopReason = ev.stopReason
      } else if (ev.type === 'error') {
        throw new Error(ev.message)
      } else {
        await onEvent(ev)
      }
    }

    return { stopReason }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const ep = await this.getLiveEndpoint()
    if (!ep) return
    await this.requestJson(ep, `/sessions/${encodeURIComponent(sessionId)}/cancel`, {
      method: 'POST',
      body: '{}',
    })
  }

  async respondPermission(
    requestId: string,
    outcome: 'allow-once' | 'allow-always' | 'reject-once' | 'cancelled',
  ): Promise<void> {
    const ep = await this.getLiveEndpoint()
    if (!ep) return
    await this.requestJson(ep, `/permissions/${encodeURIComponent(requestId)}`, {
      method: 'POST',
      body: JSON.stringify({ outcome }),
    })
  }
}
