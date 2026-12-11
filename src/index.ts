import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DshBridgeHostService } from './host-service.js'
import type { ApprovalMode, BridgeConfig, SandboxMode } from './types.js'

export const name = 'dsh-acp-bridge'

export const inject = {
  required: ['agents', 'sessions', 'sessionPersistence'] as const,
  optional: ['agentPresets', 'llm', 'workspaceRegistry', 'sessionQuery', 'sessionTitle', 'tools', 'approval'] as const,
}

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

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('Enable the local ACP bridge server inside dsh'),
  host: Schema.string().default('127.0.0.1').description('Loopback bind address for the local ACP bridge'),
  port: Schema.number().default(18095).description('Port for the local ACP bridge server'),
  authToken: Schema.string().role('secret').description('Optional static Bearer token (auto-generated if omitted)'),
  provider: Schema.string().description('Optional LLM provider override for ACP-driven turns'),
  model: Schema.string().description('Optional model override for ACP-driven turns'),
  preset: Schema.string().default('standard').description('Default dsh agent preset mounted for ACP sessions'),
  defaultSandbox: Schema.union(['read-only', 'workspace-write', 'danger-full-access'] as const)
    .default('workspace-write')
    .description('Default sandbox mode for new ACP sessions'),
  approvalMode: Schema.union(['bridge', 'auto-allow', 'auto-reject'] as const)
    .default('bridge')
    .description('How tool approval requests are handled for ACP sessions'),
  workspaceRoots: Schema.array(Schema.string()).description('Optional workspace root allowlist'),
  maxAgents: Schema.number().default(8).description('Maximum live agent handles kept warm in memory'),
})

export function apply(ctx: Context, config: Config = {}): void {
  if (config.enabled === false) return

  const resolvedConfig: BridgeConfig = {
    enabled: true,
    host: config.host ?? '127.0.0.1',
    port: config.port ?? 18095,
    authToken: config.authToken,
    provider: config.provider,
    model: config.model,
    preset: config.preset ?? 'standard',
    defaultSandbox: config.defaultSandbox ?? 'workspace-write',
    approvalMode: config.approvalMode ?? 'bridge',
    workspaceRoots: config.workspaceRoots,
    maxAgents: config.maxAgents ?? 8,
  }

  const service = new DshBridgeHostService(ctx, resolvedConfig)

  ctx.effect(() => {
    void service.start().then(
      (info) => {
        console.info(`[dsh-acp-bridge] listening on http://${info.host}:${info.port} (pid=${info.pid})`)
      },
      (err) => {
        console.error('[dsh-acp-bridge] failed to start bridge server:', err)
      },
    )
    return () => {
      void service.stop()
    }
  }, 'dsh-acp-bridge')
}
