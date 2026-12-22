# Claude Supervisor

**English** | [简体中文](./README.zh-CN.md)

An **Antigravity** plugin for dispatching, monitoring, and supervising local **Claude Code CLI** (`claude`) sessions — featuring a native side-pane UI (Auto / English / Chinese), model & reasoning effort controls, zero-polling reactive wakeups, between-turn lifecycle hooks, and Claude Desktop (`Code`) handoff.

---

## Features

- **Native Side-Pane Viewer (`English` & `简体中文`)**:
  - Automatic language detection (`Auto` follows your system/browser locale, or switch manually between **English** and **简体中文** in Settings).
  - Home dashboard with **Model** & **Reasoning Effort** controls (`Opus 5.6`, `Sonnet 5.6`, `Fable 5.2`, `Haiku 5.5`, explicit version IDs such as `claude-opus-5-6` / `claude-sonnet-5-6`, and 5 effort levels from `low` to `max`).
  - Dual-sided live conversation stream (Antigravity dispatches on the right, Claude Code progress updates & final replies on the left) with `markdown-it` rendering and 3 detail levels (**Minimal / Default / Detailed**).
  - Slide-out **Session Tree** drawer grouped by project with search, rename (`F2`), and archive/unarchive — showing **only** your supervised dispatched tasks.
  - Local token usage summary & 1-year daily activity heatmap.
- **Zero-Dependency Local Bridge**:
  - Pure Node.js (`>=18`) daemon driving `claude -p --output-format stream-json --verbose`, storing owner-only state/logs in `~/.gemini/cache/claude-supervisor/` and auto-exiting after 60 minutes idle.
  - Activity-aware stall watchdog (`--stall-timeout` + `--timeout`) and full session lifecycle (`start`, `send`, `resume`, `fork`, `wait`, `status`, `history`, `sessions`, `inbox`, `interrupt`, `stop`).
- **Between-Turn Lifecycle Hooks**:
  - `PreInvocation` + `Stop` hooks inject prompt-injection-safe reminders when background Claude Code turns finish or error.
- **Claude Desktop (`Code`) Handoff**:
  - Optional setting to automatically open completed sessions in Claude Desktop via `claude --desktop --resume <sessionId>`.

---

## Prerequisites

- **Antigravity** desktop app or CLI
- **Claude Code CLI** (`claude`) installed and signed in (`claude auth login`)
- **Node.js 18+**

---

## Installation

### Option 1: Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/Hugebanan/claude-supervisor
```

### Option 2: Manual Git Clone

```bash
git clone https://github.com/Hugebanan/claude-supervisor.git ~/.gemini/config/plugins/claude-supervisor
```

### Option 3: Release ZIP

Download `claude-supervisor-v1.3.0.zip` from [Releases](https://github.com/Hugebanan/claude-supervisor/releases) and extract it to `~/.gemini/config/plugins/claude-supervisor`.

After installing, open **Customizations → Plugins → Claude Supervisor** in Antigravity to enable the plugin and its Sidecar panel (restart Antigravity once if the new sidecar does not appear immediately), then open **`+` → Claude Supervisor** in the side pane.

---

## Quick Usage

Simply ask Antigravity in natural language:

- *"Delegate this task to Claude Code in the current repo and supervise until verified"*
- *"Have Claude Code analyze this requirement in plan mode first"*
- *"List my recent supervised Claude Code sessions"*

---

## Credits & License

- Licensed under the **MIT License** (see [LICENSE](./LICENSE)).
- The side-pane UI frontend (`sidecars/claude_panel/`) is adapted from [cxgit12138/codex-supervisor](https://github.com/cxgit12138/codex-supervisor) (MIT License).
- Bundled Markdown renderer: [markdown-it](https://github.com/markdown-it/markdown-it) (MIT License).
