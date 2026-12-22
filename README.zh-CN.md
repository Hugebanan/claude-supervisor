# Claude Supervisor

[English](./README.md) | **简体中文**

一个用于 **Antigravity** 的本地 **Claude Code CLI**（`claude`）监工插件：内置原生侧边栏实时面板（支持自动 / 英文 / 简体中文切换）、模型与思考强度控制、零轮询阻塞唤醒、轮间自动提醒钩子，以及 Claude Desktop（Code）桌面端联动。

---

## 核心特性

- **原生侧边栏监工面板（支持中/英文切换）**：
  - 支持自动检测系统语言（也可在设置页手动切换 **自动 / English / 简体中文**）。
  - 主页直接切换**工作模型**与**思考强度**（支持 `Opus 5.6`、`Sonnet 5.6`、`Fable 5.2`、`Haiku 5.5`、具体版本号如 `claude-opus-5-6` / `claude-sonnet-5-6`，以及 `低 / 中等 / 高 / 超高 / 最高` 5 档强度）。
  - 左右双边实时对话流（右侧为 Antigravity 派单，左侧为 Claude 过程说明与最终回复），内置 `markdown-it` 渲染与 **简洁 / 默认 / 详细** 三档切换。
  - 右侧滑出式**会话树抽屉**：按项目分组、支持搜索、`F2` 重命名与归档/恢复，且**仅展示你通过本插件派出的监管任务**。
  - 本地监管会话 Token 用量统计与年度活跃热力图。
- **零依赖本地桥接守护进程**：
  - 纯 Node.js（`>=18`）驱动 `claude -p --output-format stream-json --verbose`，状态与日志仅当前用户可读（`~/.gemini/cache/claude-supervisor/`），空闲 60 分钟自动退出。
  - 支持活动感知静默看门狗（`--stall-timeout` + `--timeout`）与完整生命周期控制（`start`、`send`、`resume`、`fork`、`wait`、`status`、`history`、`sessions`、`inbox`、`interrupt`、`stop`）。
- **轮间自动提醒钩子**：
  - `PreInvocation` + `Stop` 钩子在后台任务完成或报错时自动提醒 Antigravity，采用固定安全模板防提示词注入。
- **桌面版 Claude Code 联动**：
  - 可在设置页勾选「派单后打开 Claude Code 桌面会话」，自动调用 `claude --desktop --resume <sessionId>` 交接到桌面端。

---

## 环境要求

- **Antigravity** 桌面端或 CLI
- 已安装并登录本地 **Claude Code CLI**（`claude auth login`）
- **Node.js 18+**

---

## 安装方式

### 方式一：Antigravity CLI 一键安装（推荐）

```bash
agy plugin install https://github.com/Hugebanan/claude-supervisor
```

### 方式二：Git 克隆安装

```bash
git clone https://github.com/Hugebanan/claude-supervisor.git ~/.gemini/config/plugins/claude-supervisor
```

### 方式三：下载 Release 压缩包

前往 [Releases](https://github.com/Hugebanan/claude-supervisor/releases) 下载 `claude-supervisor-v1.3.0.zip`，解压到 `~/.gemini/config/plugins/claude-supervisor`。

安装后在 Antigravity 打开 **Customizations → Plugins → Claude Supervisor** 启用插件（如未立即刷出侧边栏，重启一次客户端即可），然后在右侧边栏点 **`+` → Claude Supervisor**。

---

## 开源致谢与协议

- 基于 **MIT License** 开源（详见 [LICENSE](./LICENSE)）。
- 侧边栏前端 UI（`sidecars/claude_panel/`）改编自 [cxgit12138/codex-supervisor](https://github.com/cxgit12138/codex-supervisor)（MIT License）。
- 内置 Markdown 渲染库：[markdown-it](https://github.com/markdown-it/markdown-it)（MIT License）。
