# DSH ACP Bridge

Expose DeepSeek Harness (`dsh`) conversation history, workspaces, and agent execution over the **Agent Client Protocol (ACP)** so external models like Gemini and Codex can orchestrate `dsh`.

## Quick Start

1. Enable `dsh-acp-bridge` in your `dsh` profile.
2. Point any ACP-compatible client to `dsh-acp` over `stdio`.
3. Use `session/list`, `session/load`, `session/new`, `session/prompt`, and `_dsh/workspaces/list` to inspect history and delegate tasks to `dsh`.
