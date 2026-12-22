# Claude Supervisor

An **Antigravity** plugin for dispatching, monitoring, and supervising local **Claude Code CLI** (`claude`) sessions — featuring a native side-pane UI, model & reasoning effort controls, zero-polling reactive wakeups, between-turn lifecycle hooks, and Claude Desktop (`Code`) handoff.

一个用于 **Antigravity** 的本地 **Claude Code CLI** 监工插件：支持侧边栏实时查看对话与工具调用、模型与思考强度切换、零轮询阻塞唤醒、轮间自动提醒钩子，以及一键交接到桌面版 Claude Code。

---

## Features / 核心特性

- **Native Side-Pane Viewer（原生侧边栏监工面板）**:
  - Home dashboard with model & reasoning effort controls (`Opus 5.6`, `Sonnet 5.6`, `Fable 5.2`, `Haiku 5.5`, plus explicit version IDs like `claude-opus-5-6` / `claude-sonnet-5-6` and 5 effort levels `low`–`max`).
  - Dual-sided live conversation stream (Antigravity dispatches on the right, Claude Code updates & final replies on the left) with `markdown-it` rendering and 3 detail modes (**简洁 / 默认 / 详细**).
  - Slide-out **Session Tree** drawer grouped by project with search, rename (`F2`), and archive/unarchive — showing **only** your supervised dispatched tasks.
  - Local token usage summary & daily activity heatmap.
- **Zero-Polling Local Bridge（零依赖本地桥接）**:
  - Pure Node.js (`>=18`) daemon driving `claude -p --output-format stream-json --verbose`, storing owner-only state/logs in `~/.gemini/cache/claude-supervisor/` and auto-exiting after 60 minutes idle.
  - Activity-aware stall watchdog (`--stall-timeout` + `--timeout`) and full session lifecycle (`start`, `send`, `resume`, `fork`, `wait`, `status`, `history`, `sessions`, `inbox`, `interrupt`, `stop`).
- **Between-Turn Lifecycle Hooks（轮间自动提醒钩子）**:
  - `PreInvocation` + `Stop` hooks notify Antigravity with prompt-injection-safe templates when background Claude Code turns finish or error.
- **Claude Desktop (Code) Handoff（桌面端联动）**:
  - Optional setting to automatically open completed sessions in Claude Desktop via `claude --desktop --resume <sessionId>`.

---

## Prerequisites / 环境要求

- **Antigravity** desktop app or CLI
- **Claude Code CLI** (`claude`) installed and signed in (`claude auth login`)
- **Node.js 18+**

---

## Installation / 安装方式

### Option 1: Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/Hugebanan/claude-supervisor
```

### Option 2: Manual Git Clone

```bash
git clone https://github.com/Hugebanan/claude-supervisor.git ~/.gemini/config/plugins/claude-supervisor
```

Then open **Customizations → Plugins → Claude Supervisor** in Antigravity to enable the plugin and its Sidecar panel (restart Antigravity if the new sidecar does not appear immediately), and open **`+` → Claude Supervisor** in the side pane.

---

## Usage Examples / 使用示例

Simply ask Antigravity in natural language:

- *"派 Claude Code 在当前仓库里实现这个功能，你来全程监工验收"*
- *"让 Claude Code 先用 plan 模式分析这个需求并给出方案"*
- *"列出我最近派给 Claude Code 的监管会话"*

---

## Credits & License / 开源致谢与协议

- Licensed under the **MIT License** (see [LICENSE](./LICENSE)).
- The side-pane UI frontend (`sidecars/claude_panel/`) is adapted from [cxgit12138/codex-supervisor](https://github.com/cxgit12138/codex-supervisor) (MIT License).
- Bundled Markdown renderer: [markdown-it](https://github.com/markdown-it/markdown-it) (MIT License).
