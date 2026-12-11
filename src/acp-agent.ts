import * as acp from '@agentclientprotocol/sdk'
import type { ContentBlock, SessionModeState } from '@agentclientprotocol/sdk'
import type { AcpModeId, DshBackend, NormalizedHistoryEvent } from './types.js'

const MODE_STATE_TEMPLATE: Omit<SessionModeState, 'currentModeId'> = {
  availableModes: [
    {
      id: 'standard',
      name: 'Standard (Workspace Write)',
      description: 'Default dsh coding agent with workspace-write sandbox',
    },
    {
      id: 'plan',
      name: 'Plan (Read Only)',
      description: 'Read-only planning mode without modifying workspace files',
    },
    {
      id: 'full-access',
      name: 'Full Access',
      description: 'Unrestricted workspace and shell execution (trusted environments only)',
    },
  ],
}

function sandboxToModeId(sandbox?: string): AcpModeId {
  if (sandbox === 'read-only') return 'plan'
  if (sandbox === 'danger-full-access') return 'full-access'
  return 'standard'
}

function extractPromptText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push(block.text)
    } else if (block.type === 'resource') {
      const res = block.resource
      if ('text' in res && typeof res.text === 'string') {
        parts.push(`[Resource: ${res.uri}]\n${res.text}`)
      } else {
        parts.push(`[Resource: ${res.uri}]`)
      }
    } else if (block.type === 'resource_link') {
      parts.push(`[Resource Link: ${block.name} (${block.uri})]`)
    }
  }
  return parts.join('\n\n').trim()
}

async function replayHistoryEvent(
  ctx: acp.AgentRequestContext<unknown>,
  sessionId: string,
  event: NormalizedHistoryEvent,
): Promise<void> {
  switch (event.kind) {
    case 'user_message':
      await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: event.text },
        },
      })
      return
    case 'agent_thought':
      await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: event.text },
        },
      })
      return
    case 'agent_message':
      await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: event.text },
        },
      })
      return
    case 'tool_call':
      await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: event.toolCallId,
          title: event.title,
          kind: 'execute',
          status: 'in_progress',
          rawInput: event.rawInput,
        },
      })
      return
    case 'tool_result':
      await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: event.toolCallId,
          status: event.status,
          content: event.text
            ? [{ type: 'content', content: { type: 'text', text: event.text } }]
            : undefined,
          rawOutput: event.rawOutput,
        },
      })
      return
  }
}

export function createAcpAgent(backend: DshBackend): acp.AgentApp {
  const activeControllers = new Map<string, AbortController>()

  return acp
    .agent()
    .onRequest(acp.AGENT_METHODS.initialize, async (ctx) => {
      const protocolVersion = Math.min(ctx.params.protocolVersion, acp.PROTOCOL_VERSION)
      return {
        protocolVersion,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            embeddedContext: true,
          },
          sessionCapabilities: {
            list: {},
            resume: {},
          },
        },
        agentInfo: {
          name: 'dsh-acp-bridge',
          title: 'DeepSeek Harness (dsh)',
          version: '0.1.2',
        },
      }
    })
    .onRequest(acp.AGENT_METHODS.session_list, async (ctx) => {
      const res = await backend.listSessions({
        cwd: ctx.params.cwd ?? undefined,
        cursor: ctx.params.cursor ?? undefined,
      })
      return {
        sessions: res.sessions.map((s) => ({
          sessionId: s.sessionId,
          cwd: s.cwd || process.cwd(),
          title: s.title ?? null,
          updatedAt: s.updatedAt ?? null,
          _meta: {
            isLive: s.isLive ?? false,
            sandboxMode: s.sandboxMode ?? 'workspace-write',
            agentPreset: s.agentPreset,
          },
        })),
        nextCursor: res.nextCursor ?? null,
      }
    })
    .onRequest(acp.AGENT_METHODS.session_load, async (ctx) => {
      const { sessionId } = ctx.params
      let detail
      try {
        detail = await backend.loadSessionHistory(sessionId)
      } catch (err) {
        throw acp.RequestError.resourceNotFound(
          err instanceof Error ? err.message : sessionId,
        )
      }

      for (const ev of detail.events) {
        await replayHistoryEvent(ctx, sessionId, ev)
      }

      return {
        modes: {
          ...MODE_STATE_TEMPLATE,
          currentModeId: sandboxToModeId(detail.header.sandboxMode),
        },
        _meta: {
          cwd: detail.header.cwd,
          title: detail.header.title,
          isLive: detail.header.isLive ?? false,
        },
      }
    })
    .onRequest(acp.AGENT_METHODS.session_new, async (ctx) => {
      try {
        const created = await backend.createSession({ cwd: ctx.params.cwd })
        return {
          sessionId: created.sessionId,
          modes: {
            ...MODE_STATE_TEMPLATE,
            currentModeId: sandboxToModeId(created.sandboxMode),
          },
          _meta: {
            cwd: created.cwd,
          },
        }
      } catch (err) {
        throw acp.RequestError.internalError(
          undefined,
          err instanceof Error ? err.message : String(err),
        )
      }
    })
    .onRequest(acp.AGENT_METHODS.session_resume, async (ctx) => {
      const { sessionId, cwd } = ctx.params
      try {
        const resumed = await backend.resumeSession({ sessionId, cwd })
        return {
          modes: {
            ...MODE_STATE_TEMPLATE,
            currentModeId: sandboxToModeId(resumed.sandboxMode),
          },
        }
      } catch (err) {
        throw acp.RequestError.resourceNotFound(
          err instanceof Error ? err.message : sessionId,
        )
      }
    })
    .onRequest(acp.AGENT_METHODS.session_set_title, async (ctx) => {
      const { sessionId, title } = ctx.params
      const normalized = title.trim()
      if (!normalized) {
        throw acp.RequestError.invalidParams(undefined, 'Title cannot be empty')
      }
      try {
        const res = await backend.setSessionTitle({
          sessionId,
          title: normalized,
        })
        return { title: res.title }
      } catch (err) {
        throw acp.RequestError.resourceNotFound(
          err instanceof Error ? err.message : sessionId,
        )
      }
    })
    .onRequest(acp.AGENT_METHODS.session_set_mode, async (ctx) => {
      const { sessionId, modeId } = ctx.params
      if (modeId !== 'standard' && modeId !== 'plan' && modeId !== 'full-access') {
        throw acp.RequestError.invalidParams(undefined, `Unsupported modeId: ${modeId}`)
      }
      await backend.setSessionMode({ sessionId, modeId: modeId as AcpModeId })
      return {}
    })
    .onRequest(acp.AGENT_METHODS.session_prompt, async (ctx) => {
      const { sessionId, prompt } = ctx.params
      const promptText = extractPromptText(prompt)
      if (!promptText) {
        throw acp.RequestError.invalidParams(undefined, 'Prompt contains no text content')
      }

      const ac = new AbortController()
      activeControllers.set(sessionId, ac)

      try {
        const result = await backend.promptStream(
          { sessionId, promptText, signal: ac.signal },
          async (ev) => {
            if (ev.type === 'agent_message_chunk') {
              await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: ev.text },
                },
              })
            } else if (ev.type === 'agent_thought_chunk') {
              await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: ev.text },
                },
              })
            } else if (ev.type === 'tool_call') {
              await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: ev.toolCallId,
                  title: ev.title,
                  kind: 'execute',
                  status: 'in_progress',
                  rawInput: ev.rawInput,
                },
              })
            } else if (ev.type === 'tool_call_update') {
              await ctx.client.notify(acp.CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: ev.toolCallId,
                  status: ev.status,
                  content: ev.text
                    ? [{ type: 'content', content: { type: 'text', text: ev.text } }]
                    : undefined,
                  rawOutput: ev.rawOutput,
                },
              })
            } else if (ev.type === 'permission_request' && backend.respondPermission) {
              const permRes = await ctx.client.request(acp.CLIENT_METHODS.session_request_permission, {
                sessionId,
                toolCall: {
                  toolCallId: ev.toolCallId,
                  title: ev.title,
                  kind: 'execute',
                  status: 'pending',
                  rawInput: ev.rawInput,
                },
                options: [
                  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
                  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
                ],
              })
              const outcome =
                permRes.outcome.outcome === 'selected'
                  ? (permRes.outcome.optionId as 'allow-once' | 'allow-always' | 'reject-once')
                  : 'cancelled'
              await backend.respondPermission(ev.requestId, outcome)
            }
          },
        )
        return { stopReason: result.stopReason }
      } catch (err) {
        if (ac.signal.aborted) {
          return { stopReason: 'cancelled' as const }
        }
        throw acp.RequestError.internalError(
          undefined,
          err instanceof Error ? err.message : String(err),
        )
      } finally {
        activeControllers.delete(sessionId)
      }
    })
    .onNotification(acp.AGENT_METHODS.session_cancel, async (ctx) => {
      activeControllers.get(ctx.params.sessionId)?.abort()
      await backend.cancelSession(ctx.params.sessionId)
    })
    .onRequest(
      '_dsh/workspaces/list',
      (raw) => (raw ?? {}) as Record<string, unknown>,
      async () => {
        const workspaces = await backend.listWorkspaces()
        return { workspaces }
      },
    )
    .onRequest(
      '_dsh/status',
      (raw) => (raw ?? {}) as Record<string, unknown>,
      async () => backend.getStatus(),
    )
}
