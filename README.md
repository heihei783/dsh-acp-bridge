# dsh-acp-bridge

[English](./README.md) | [简体中文](./README.zh-CN.md)

Agent Client Protocol (ACP) bridge plugin for **DeepSeek Harness (`dsh`)**.

`dsh-acp-bridge` runs inside `dsh` as a standard Cordis plugin and exposes `dsh`'s **conversation history**, **workspaces**, and **agent execution** over the **Agent Client Protocol (ACP)** so external AI brains (such as Gemini, Codex, Zed, or custom ACP orchestrators) can inspect `dsh` sessions and drive `dsh` to execute coding tasks.

## Features

- **Full ACP v1 Server (`dsh-acp`)**: Speaks standard JSON-RPC 2.0 ndJSON over `stdio` via `@agentclientprotocol/sdk`.
- **Live + Offline Conversation History**:
  - `session/list` lists live and persisted `dsh` sessions (`session.v4.jsonl.zstd` / `v3` / `jsonl`), filterable by workspace `cwd`.
  - `session/load` replays full conversation history (`user_message_chunk`, `agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`).
- **Workspace & Task Execution**:
  - `session/new` and `session/resume` attach sessions to `dsh`'s `workspaceRegistry` so they appear in the `dsh` Desktop UI.
  - `session/prompt` and `session/cancel` stream real-time agent thoughts, assistant chunks, and tool calls.
  - `session/set_mode` switches between `standard` (`workspace-write`), `plan` (`read-only`), and `full-access` (`danger-full-access`).
  - `session/set_title` renames `dsh` sessions.
- **ACP Extension Methods**:
  - `_dsh/workspaces/list` — returns all registered and discovered `dsh` workspaces.
  - `_dsh/status` — returns live/offline bridge status and capabilities.

## Installation

Install into your `dsh` profile:

```bash
dsh plugin --profile desktop add dsh-acp-bridge
```

Or install globally / run via `npx` for the `dsh-acp` stdio CLI:

```bash
npm install -g dsh-acp-bridge
dsh-acp
```

## Connecting an ACP Client (Gemini / Codex / Zed / Custom Orchestrator)

Configure your ACP client to spawn `dsh-acp` over stdio:

```json
{
  "command": "dsh-acp",
  "args": []
}
```

When `dsh` Desktop/Web is running with `dsh-acp-bridge` enabled, `dsh-acp` automatically discovers the loopback bridge via `~/.dsh/dsh-acp-bridge.json` (authenticated with a per-session Bearer token). When `dsh` is offline, `dsh-acp` still supports `session/list`, `session/load`, and `_dsh/workspaces/list` by reading `~/.dsh/sessions/` directly.

## Publishing to npm & DSH Plugin Market

1. Build and run tests:
   ```bash
   npm run build
   npm test
   ```
2. Verify `dsh-plugin.json`, `cordis.patch.yml`, `locale/*.json`, `icon.png`, and `package.json` (`dsh.bundle.patch` + `dsh-plugin` keyword).
3. Publish to npm:
   ```bash
   npm publish --access public
   ```
4. Submit the repository / package to the DSH Community Plugin Market index.
