# Claude Supervisor Auto-Routing & Side-Pane Shortcut

Whenever the user asks to delegate work, run a task, analyze/plan a repo, or check progress with **Claude** or **Claude Code**:

1. Automatically use the `claude-supervisor` skill (`claude-ctl.mjs`) without asking the user to invoke the plugin manually.
2. Immediately after dispatching (`start` / `resume` / `fork`) a Claude Code session, include the one-click side-pane shortcut pill `[Claude Supervisor](sidecar://claude-supervisor/claude_panel/)` in your reply (once per dispatch) so the user can open the live viewer in one click.
