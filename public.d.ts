import type { Context, Volatile } from '@deepseek-ai/cordis'

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type ApprovalMode = 'bridge' | 'auto-allow' | 'auto-reject'

export interface Config {
  enabled?: boolean
  host?: string
  port?: number
  authToken?: string
  provider?: string
  model?: string
  preset?: string
  defaultSandbox?: SandboxMode
  approvalMode?: ApprovalMode
  workspaceRoots?: string[]
  maxAgents?: number
}

export declare const name: 'dsh-acp-bridge'
export declare const Config: unknown
export declare const inject: {
  required: readonly ['agents', 'sessions', 'sessionPersistence']
  optional: readonly ['agentPresets', 'llm', 'workspaceRegistry', 'sessionQuery', 'sessionTitle', 'tools', 'approval']
}
export declare function apply(ctx: Context, config?: Config | Volatile<Config>): void
