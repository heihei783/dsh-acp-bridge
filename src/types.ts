export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type ApprovalMode = 'bridge' | 'auto-allow' | 'auto-reject'
export type AcpModeId = 'standard' | 'plan' | 'full-access'

export interface BridgeConfig {
  enabled: boolean
  host: string
  port: number
  authToken?: string
  provider?: string
  model?: string
  preset: string
  defaultSandbox: SandboxMode
  approvalMode: ApprovalMode
  workspaceRoots?: string[]
  maxAgents: number
}

export interface DiscoveryInfo {
  version: string
  pid: number
  host: string
  port: number
  token: string
  startedAt: string
}

export interface WorkspaceSummary {
  id?: string
  path: string
  name?: string
  sessionCount?: number
}

export interface SessionSummary {
  sessionId: string
  cwd: string
  title?: string | null
  updatedAt?: string | null
  createdAt?: string | null
  sandboxMode?: SandboxMode
  agentPreset?: string
  isLive?: boolean
  workspaceId?: string
}

export type NormalizedHistoryEvent =
  | { kind: 'user_message'; text: string; timestamp?: string }
  | { kind: 'agent_message'; text: string; timestamp?: string }
  | { kind: 'agent_thought'; text: string; timestamp?: string }
  | {
      kind: 'tool_call'
      toolCallId: string
      title: string
      toolName: string
      rawInput?: unknown
      timestamp?: string
    }
  | {
      kind: 'tool_result'
      toolCallId: string
      status: 'completed' | 'failed'
      text: string
      rawOutput?: unknown
      timestamp?: string
    }

export type PromptStreamEvent =
  | { type: 'agent_message_chunk'; text: string }
  | { type: 'agent_thought_chunk'; text: string }
  | { type: 'tool_call'; toolCallId: string; title: string; toolName: string; rawInput?: unknown }
  | { type: 'tool_call_update'; toolCallId: string; status: 'completed' | 'failed'; text: string; rawOutput?: unknown }
  | {
      type: 'permission_request'
      requestId: string
      toolCallId: string
      title: string
      toolName: string
      rawInput?: unknown
    }
  | { type: 'done'; stopReason: 'end_turn' | 'cancelled' }
  | { type: 'error'; message: string; code?: number }

export interface DshBackend {
  getStatus(): Promise<{
    online: boolean
    mode: 'live-bridge' | 'offline-store' | 'mock'
    version: string
    capabilities: { prompt: boolean; loadSession: boolean; listSessions: boolean; workspaces: boolean }
  }>
  listWorkspaces(): Promise<WorkspaceSummary[]>
  listSessions(params?: { cwd?: string; cursor?: string }): Promise<{ sessions: SessionSummary[]; nextCursor?: string }>
  loadSessionHistory(sessionId: string): Promise<{ header: SessionSummary; events: NormalizedHistoryEvent[] }>
  createSession(params: { cwd: string; title?: string; mode?: AcpModeId }): Promise<SessionSummary>
  resumeSession(params: { sessionId: string; cwd?: string }): Promise<SessionSummary>
  setSessionTitle(params: { sessionId: string; title: string }): Promise<{ title: string }>
  setSessionMode(params: { sessionId: string; modeId: AcpModeId }): Promise<void>
  promptStream(
    params: { sessionId: string; promptText: string; signal?: AbortSignal },
    onEvent: (event: PromptStreamEvent) => Promise<void> | void,
  ): Promise<{ stopReason: 'end_turn' | 'cancelled' }>
  cancelSession(sessionId: string): Promise<void>
  respondPermission?(requestId: string, outcome: 'allow-once' | 'allow-always' | 'reject-once' | 'cancelled'): Promise<void>
}
