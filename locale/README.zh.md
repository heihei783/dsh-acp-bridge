# DSH ACP 桥接插件

基于 **Agent Client Protocol (ACP)** 暴露本机 DeepSeek Harness (`dsh`) 的对话历史、工作区与任务执行能力，让 Gemini、Codex 等外部强模型作为大脑指挥 `dsh` 干活。

## 快速开始

1. 在 `dsh` 中安装并启用 `dsh-acp-bridge` 插件。
2. 在外部 ACP 客户端中配置以 `stdio` 方式启动 `dsh-acp`。
3. 通过标准 ACP 方法（`session/list`、`session/load`、`session/new`、`session/prompt`、`session/set_mode`）以及扩展方法 `_dsh/workspaces/list` 读取 `dsh` 历史与工作区并下发任务。
