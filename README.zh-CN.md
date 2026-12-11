# dsh-acp-bridge

[English](./README.md) | [简体中文](./README.zh-CN.md)

基于 **Agent Client Protocol (ACP)** 为本机 **DeepSeek Harness (`dsh`)** 打造的桥接插件。

`dsh-acp-bridge` 作为标准 Cordis 插件运行在 `dsh` 内部，向外暴露 `dsh` 的**对话历史**、**工作区**与**任务执行能力**，让本机或外部的其他强模型（如 Gemini、Codex、Zed 或自定义 ACP 编排器）作为“大脑”，通过标准 ACP 协议查看上下文并指挥 `dsh` 干活。

---

## 核心特性

- **完整 ACP v1 服务端（`dsh-acp`）**：基于官方 `@agentclientprotocol/sdk` 实现，通过标准 JSON-RPC 2.0 `ndJsonStream`（`stdio`）通信。
- **实时 + 离线对话历史暴露**：
  - `session/list`：合并列出 `dsh` 运行中的实时会话与磁盘持久化会话（支持 `session.v4.jsonl.zstd`、`session.v3.jsonl.zstd`、`session.jsonl`），支持按工作区 `cwd` 过滤。
  - `session/load`：完整回放历史对话事件（`user_message_chunk`、`agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`）。
- **工作区与任务编排**：
  - `session/new` / `session/resume`：自动通过 `workspaceRegistry` 创建并关联工作区，新会话会同步显示在 `dsh` 桌面端 UI 中。
  - `session/prompt` / `session/cancel`：向 `dsh` 下发编码或分析任务，并实时流式回传思考过程、回复文本与工具调用进度。
  - `session/set_mode`：支持切换三种权限/模式：`standard`（`workspace-write`）、`plan`（`read-only`）、`full-access`（`danger-full-access`）。
  - `session/set_title`：支持重命名会话标题。
- **ACP 扩展能力**：
  - `_dsh/workspaces/list`：枚举 `dsh` 已注册或历史使用过的工作区列表及会话数。
  - `_dsh/status`：查询桥接插件当前运行模式（`live-bridge` / `offline-store`）与能力状态。
- **离线降级支持**：即使 `dsh` 桌面端未启动，`dsh-acp` 依然可直接读取 `~/.dsh/sessions/` 完成 `session/list`、`session/load` 与 `_dsh/workspaces/list`。
- **符合 DSH 插件市场规范**：包含 [dsh-plugin.json](./dsh-plugin.json)（`manifestVersion: "0.15"`）、[cordis.patch.yml](./cordis.patch.yml)、[icon.png](./icon.png) 与多语言 [locale/](./locale/) 元数据。

---

## 安装

### 安装到 `dsh`（宿主插件）

```powershell
dsh plugin --profile desktop add dsh-acp-bridge
```

### 全局安装 CLI（供外部 ACP 客户端调用）

```powershell
npm install -g dsh-acp-bridge
dsh-acp --version
```

---

## 接入外部大脑（Gemini / Codex / Zed / 自定义编排器）

在你的 ACP 客户端中配置以 `stdio` 方式启动 `dsh-acp`：

```json
{
  "command": "dsh-acp",
  "args": []
}
```

当本机 `dsh` 启用了 `dsh-acp-bridge` 后，插件会在 `127.0.0.1:18095` 启动受 Bearer Token 保护的本地回环桥接服务，并将连接信息写入 `~/.dsh/dsh-acp-bridge.json`。`dsh-acp` 启动时会自动发现并连接该文件。

### CLI 参数与环境变量

- `--url <url>` / `DSH_ACP_BRIDGE_URL`：手动指定桥接地址（默认读取 `~/.dsh/dsh-acp-bridge.json`）。
- `--token <token>` / `DSH_ACP_BRIDGE_TOKEN`：手动指定 Bearer Token。
- `--discovery <path>`：指定自定义的发现文件路径。
- `-v, --version`：输出版本号。
- `-h, --help`：查看帮助信息。

---

## 插件配置项（Cordis `Config`）

可在 `dsh` 设置界面或 `cordis.patch.yml` 中配置以下字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用本地 ACP 桥接服务 |
| `host` | `127.0.0.1` | 本地监听地址（建议保持回环地址） |
| `port` | `18095` | 本地监听端口 |
| `authToken` | 自动生成 | 可选静态 Bearer Token；留空则每次启动随机生成 |
| `provider` | 跟随 `dsh` | 可选，覆盖 ACP 会话使用的 LLM Provider |
| `model` | 跟随 `dsh` | 可选，覆盖 ACP 会话使用的模型 |
| `preset` | `standard` | 新建/恢复会话挂载的默认 Agent Preset |
| `defaultSandbox` | `workspace-write` | 默认文件权限档位（`read-only` / `workspace-write` / `danger-full-access`） |
| `approvalMode` | `bridge` | 审批处理模式（`bridge` / `auto-allow` / `auto-reject`） |
| `workspaceRoots` | 不限制 | 可选工作区路径白名单 |
| `maxAgents` | `8` | 常驻内存的活跃 Agent 句柄上限 |

---

## 支持的协议方法

### 标准 ACP 方法
- `initialize`
- `session/list`
- `session/load`
- `session/new`
- `session/resume`
- `session/prompt`
- `session/cancel`
- `session/set_mode`
- `session/set_title`

### DSH 扩展方法
- `_dsh/workspaces/list`
- `_dsh/status`

---

## 本地开发与测试

```powershell
git clone https://github.com/heihei783/dsh-acp-bridge.git
cd dsh-acp-bridge
npm install
npm run build
npm test
```

## 开源协议

[MIT](./LICENSE)
