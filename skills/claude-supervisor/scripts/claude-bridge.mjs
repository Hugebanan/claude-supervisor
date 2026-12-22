#!/usr/bin/env node
/**
 * claude-bridge.mjs — Zero-dependency local HTTP bridge daemon for Claude Code CLI.
 *
 * Manages local `claude -p --output-format stream-json --verbose` turns,
 * tracks structured events, persists raw JSONL logs under
 * ~/.gemini/cache/claude-supervisor/, and provides zero-polling long-poll
 * wait with an activity-aware stall watchdog.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const CACHE_DIR = path.join(os.homedir(), ".gemini", "cache", "claude-supervisor");
const LOGS_DIR = path.join(CACHE_DIR, "logs");
const STATE_FILE = path.join(CACHE_DIR, "bridge.json");
const PREFS_FILE = path.join(CACHE_DIR, "prefs.json");
const REGISTRY_FILE = path.join(CACHE_DIR, "sessions.json");
const IDLE_EXIT_MS = 60 * 60 * 1000; // 60 minutes

// Core system prompt injected into every supervised Claude Code session (mirrors Codex Supervisor's SUPERVISOR_DEV_INSTRUCTIONS)
const SUPERVISOR_SYSTEM_PROMPT =
  "This session was started and is actively supervised on the user's behalf by a local coordinator agent (Antigravity). " +
  "Your final answer is delivered to the supervisor automatically; routine mid-turn commentary is not forwarded. " +
  "Work strictly within the authorized workspace and scope, make minimal well-tested changes, and never fabricate command outputs or test results. " +
  "In your final response, concisely report: (1) exact files created/modified and what changed, (2) verification commands run and their actual outcomes, " +
  "and (3) any unresolved risks, blockers, or decisions needed from the user/supervisor.";

function readPrefs() {
  if (!fs.existsSync(PREFS_FILE)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(PREFS_FILE, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function readSupervisedRegistry() {
  if (!fs.existsSync(REGISTRY_FILE)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function upsertSupervisedRegistry(session) {
  const sid = session.claudeSessionId || session.id;
  if (!sid) return;
  const list = readSupervisedRegistry();
  const entry = {
    sessionId: sid,
    source: "supervised",
    name: session.name || path.basename(session.cwd || "") || sid.slice(0, 10),
    cwd: session.cwd || null,
    status: session.status || "idle",
    model: session.model || null,
    effort: session.effort || null,
    permissionMode: session.permissionMode || null,
    turns: session.turnCount || 0,
    totalCostUsd: session.totalCostUsd || 0,
    logPath: session.logPath || null,
    updatedAt: new Date(session.lastActivityAt || Date.now()).toISOString(),
  };
  const idx = list.findIndex((item) => item.sessionId === sid || item.sessionId === session.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...entry };
  else list.unshift(entry);
  list.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  try {
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(list.slice(0, 100), null, 2), { mode: 0o600 });
  } catch {
    // non-fatal
  }
}
const MAX_EVENTS_PER_SESSION = 500;

fs.mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });

const INSTANCE_ID = crypto.randomBytes(6).toString("hex");
const AUTH_TOKEN = crypto.randomBytes(24).toString("hex");

function resolveClaudeBin() {
  const candidates = [
    process.env.CLAUDE_BIN,
    path.join(os.homedir(), ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
    "claude",
  ].filter(Boolean);

  for (const bin of candidates) {
    if (bin.includes(path.sep)) {
      try {
        fs.accessSync(bin, fs.constants.X_OK);
        return bin;
      } catch {
        continue;
      }
    } else {
      const probe = spawnSync("which", [bin], { encoding: "utf8" });
      if (probe.status === 0 && probe.stdout.trim()) {
        return probe.stdout.trim();
      }
    }
  }
  return "claude";
}

const CLAUDE_BIN = resolveClaudeBin();

async function checkExistingBridge() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!data.port || !data.pid) return null;
    const ok = await new Promise((resolve) => {
      const req = http.get(
        { host: "127.0.0.1", port: data.port, path: "/healthz", timeout: 1500 },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => {
            try {
              const parsed = JSON.parse(body);
              resolve(Boolean(parsed && parsed.ok));
            } catch {
              resolve(false);
            }
          });
        }
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    });
    return ok ? data : null;
  } catch {
    return null;
  }
}

// --- Session Store & Unread Inbox ---
const sessions = new Map(); // primaryId -> session
const aliasMap = new Map(); // claudeSessionId -> primaryId
const inboxQueue = []; // unread critical notifications for PreInvocation/Stop hooks
let lastHttpActivityAt = Date.now();

function getSession(id) {
  if (sessions.has(id)) return sessions.get(id);
  const aliased = aliasMap.get(id);
  if (aliased && sessions.has(aliased)) return sessions.get(aliased);
  return null;
}

function truncateText(str, maxLen = 1200) {
  if (typeof str !== "string") return "";
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + `… [truncated ${str.length - maxLen} chars]`;
}

function summarizeToolInput(input) {
  if (!input || typeof input !== "object") return "";
  const keys = Object.keys(input);
  if (keys.length === 0) return "";
  const parts = [];
  for (const k of keys.slice(0, 4)) {
    const v = input[k];
    const s = typeof v === "string" ? v : JSON.stringify(v);
    parts.push(`${k}=${truncateText(s, 120)}`);
  }
  return parts.join(", ");
}

function makeCursor(seq) {
  return `${INSTANCE_ID}:${seq}`;
}

function parseCursor(cursorStr) {
  if (!cursorStr) return { valid: true, gap: false, seq: 0 };
  const s = String(cursorStr).trim();
  if (s.includes(":")) {
    const [inst, seqStr] = s.split(":", 2);
    const seq = Number.parseInt(seqStr, 10);
    if (inst !== INSTANCE_ID) {
      return { valid: true, gap: true, seq: 0, reason: "instance_changed" };
    }
    return { valid: Number.isFinite(seq), gap: false, seq: Number.isFinite(seq) ? seq : 0 };
  }
  const seq = Number.parseInt(s, 10);
  return { valid: Number.isFinite(seq), gap: false, seq: Number.isFinite(seq) ? seq : 0 };
}

function pushEvent(session, type, payload = {}) {
  session.seq += 1;
  session.lastActivityAt = Date.now();
  const evt = {
    seq: session.seq,
    cursor: makeCursor(session.seq),
    type,
    ts: new Date().toISOString(),
    ...payload,
  };
  session.events.push(evt);
  if (session.events.length > MAX_EVENTS_PER_SESSION) {
    session.events.shift();
  }
  if (isCriticalEvent(type)) {
    upsertSupervisedRegistry(session);
    // Only enqueue to hook inbox if no active `wait` is already consuming this event
    const hasActiveWaiter = session.waiters && session.waiters.length > 0;
    if (!hasActiveWaiter) {
      inboxQueue.push({
        sessionId: session.claudeSessionId || session.id,
        name: session.name || null,
        type,
        cursor: evt.cursor,
        ts: evt.ts,
        message: payload.message || payload.partialMessage || null,
        costUsd: payload.costUsd ?? null,
        durationMs: payload.durationMs ?? null,
      });
      if (inboxQueue.length > 100) inboxQueue.shift();
    }
  }
  notifyWaiters(session, evt);
  return evt;
}

function isCriticalEvent(type) {
  return (
    type === "turn_completed" ||
    type === "turn_error" ||
    type === "turn_interrupted"
  );
}

function notifyWaiters(session, evt) {
  if (!session.waiters || session.waiters.length === 0) return;
  const remaining = [];
  for (const w of session.waiters) {
    const matches = w.eventsMode === "all" || isCriticalEvent(evt.type);
    if (matches && evt.seq > w.afterSeq) {
      w.resolve({
        wakeup: evt.type,
        sessionId: session.claudeSessionId || session.id,
        status: session.status,
        cursor: evt.cursor,
        event: evt,
        summary: buildSessionSummary(session),
      });
    } else {
      // Activity happened — reset stall timer if active
      if (w.resetStall) w.resetStall();
      remaining.push(w);
    }
  }
  session.waiters = remaining;
}

function buildSessionSummary(session) {
  return {
    sessionId: session.claudeSessionId || session.id,
    bridgeId: session.id,
    name: session.name || null,
    cwd: session.cwd,
    status: session.status,
    model: session.model || null,
    effort: session.effort || null,
    permissionMode: session.permissionMode || null,
    turns: session.turnCount,
    totalCostUsd: session.totalCostUsd,
    lastActivityAt: new Date(session.lastActivityAt).toISOString(),
    cursor: makeCursor(session.seq),
    logPath: session.logPath,
    lastResult: session.lastResult ? truncateText(session.lastResult, 2000) : null,
    lastError: session.lastError || null,
    activeTool: session.activeTool || null,
  };
}

function createOrUpdateSession({
  id,
  claudeSessionId,
  cwd,
  name,
  model,
  effort,
  permissionMode,
  maxBudgetUsd,
  worktree,
  addDirs,
  allowedTools,
  disallowedTools,
}) {
  const existing = getSession(claudeSessionId || id);
  if (existing) {
    if (cwd) existing.cwd = cwd;
    if (name) existing.name = name;
    if (model) existing.model = model;
    if (effort) existing.effort = effort;
    if (permissionMode) existing.permissionMode = permissionMode;
    if (maxBudgetUsd !== undefined) existing.maxBudgetUsd = maxBudgetUsd;
    return existing;
  }
  const primaryId = claudeSessionId || id || crypto.randomUUID();
  const logPath = path.join(LOGS_DIR, `${primaryId}.jsonl`);
  const session = {
    id: primaryId,
    claudeSessionId: claudeSessionId || null,
    cwd: cwd || process.cwd(),
    name: name || null,
    model: model || null,
    effort: effort || null,
    permissionMode: permissionMode || null,
    maxBudgetUsd: maxBudgetUsd ?? null,
    worktree: worktree || null,
    addDirs: Array.isArray(addDirs) ? addDirs : [],
    allowedTools: allowedTools || null,
    disallowedTools: disallowedTools || null,
    status: "idle",
    turnCount: 0,
    totalCostUsd: 0,
    seq: 0,
    events: [],
    history: [], // compact turn summaries
    waiters: [],
    child: null,
    interrupting: false,
    activeTool: null,
    lastResult: null,
    lastError: null,
    desktopOpened: false,
    logPath,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
  };
  sessions.set(primaryId, session);
  if (claudeSessionId && claudeSessionId !== primaryId) {
    aliasMap.set(claudeSessionId, primaryId);
  }
  return session;
}

function spawnClaudeTurn(session, opts) {
  if (session.status === "running" && session.child) {
    throw Object.assign(new Error("Session already has a running turn"), { statusCode: 409 });
  }

  const {
    prompt,
    mode, // "start" | "send" | "fork"
    sourceSessionId,
    model,
    effort,
    permissionMode,
    maxBudgetUsd,
    worktree,
    addDirs,
    allowedTools,
    disallowedTools,
    appendSystemPrompt,
    name,
  } = opts;

  if (!prompt || !String(prompt).trim()) {
    throw Object.assign(new Error("Prompt is required"), { statusCode: 400 });
  }

  const prefs = readPrefs();
  const effModel = model || session.model || prefs.model || undefined;
  const effEffort = effort || session.effort || prefs.effort || undefined;
  const effPerm = permissionMode || session.permissionMode || prefs.permissionMode || undefined;
  const effBudget = maxBudgetUsd ?? session.maxBudgetUsd;

  if (model) session.model = model;
  if (effort) session.effort = effort;
  if (permissionMode) session.permissionMode = permissionMode;
  if (maxBudgetUsd !== undefined) session.maxBudgetUsd = maxBudgetUsd;
  if (name) session.name = name;

  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompts",
    "none",
  ];

  if (mode === "start") {
    args.push("--session-id", session.id);
    session.claudeSessionId = session.id;
  } else if (mode === "fork") {
    args.push("--resume", sourceSessionId, "--fork-session");
  } else {
    // send / resume
    const targetId = session.claudeSessionId || session.id;
    args.push("--resume", targetId);
  }

  if (effModel) args.push("--model", String(effModel));
  if (effEffort) args.push("--effort", String(effEffort));
  if (effPerm) args.push("--permission-mode", String(effPerm));
  if (effBudget !== null && effBudget !== undefined && effBudget !== "") {
    args.push("--max-budget-usd", String(effBudget));
  }
  if (name && (mode === "start" || mode === "fork")) {
    args.push("--name", String(name));
  }
  if (worktree) {
    if (worktree === true) args.push("--worktree");
    else args.push("--worktree", String(worktree));
  }
  const dirs = addDirs && addDirs.length ? addDirs : session.addDirs;
  if (dirs && dirs.length) {
    args.push("--add-dir", ...dirs);
  }
  const aTools = allowedTools || session.allowedTools;
  if (aTools) args.push("--allowedTools", String(aTools));
  const dTools = disallowedTools || session.disallowedTools;
  if (dTools) args.push("--disallowedTools", String(dTools));
  const combinedSystemPrompt =
    mode === "start" || mode === "fork"
      ? [SUPERVISOR_SYSTEM_PROMPT, appendSystemPrompt].filter(Boolean).join("\n\n")
      : appendSystemPrompt;
  if (combinedSystemPrompt) {
    args.push("--append-system-prompt", String(combinedSystemPrompt));
  }

  // Ensure cwd exists
  if (!fs.existsSync(session.cwd)) {
    throw Object.assign(new Error(`Working directory does not exist: ${session.cwd}`), {
      statusCode: 400,
    });
  }

  session.status = "running";
  session.interrupting = false;
  session.lastError = null;
  session.activeTool = null;
  session.turnCount += 1;
  const turnIndex = session.turnCount;
  const turnRecord = {
    turn: turnIndex,
    startedAt: new Date().toISOString(),
    prompt: truncateText(prompt, 500),
    toolsUsed: [],
    result: null,
    isError: false,
    costUsd: null,
    durationMs: null,
  };
  session.history.push(turnRecord);
  if (session.history.length > 50) session.history.shift();

  pushEvent(session, "turn_started", {
    turn: turnIndex,
    mode,
    cwd: session.cwd,
    model: effModel || null,
    permissionMode: effPerm || null,
  });
  upsertSupervisedRegistry(session);

  const env = { ...process.env };
  // Avoid nested Claude Code detection issues if running inside another env
  delete env.CLAUDECODE;

  const child = spawn(CLAUDE_BIN, args, {
    cwd: session.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  session.child = child;

  const logStream = fs.createWriteStream(session.logPath, { flags: "a", mode: 0o600 });
  logStream.write(
    JSON.stringify({
      type: "supervisor_prompt",
      action: mode,
      prompt: String(prompt),
      timestamp: new Date().toISOString(),
    }) + "\n"
  );
  let stdoutBuf = "";
  let stderrBuf = "";
  let gotTerminalResult = false;
  let lastAssistantSnippet = "";

  const handleJsonLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    logStream.write(trimmed + "\n");

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    session.lastActivityAt = Date.now();
    // Reset stall timers on any valid stream activity
    for (const w of session.waiters) {
      if (w.resetStall) w.resetStall();
    }

    if (msg.session_id && msg.session_id !== session.claudeSessionId) {
      session.claudeSessionId = msg.session_id;
      aliasMap.set(msg.session_id, session.id);
    }

    if (msg.type === "system" && msg.subtype === "init") {
      if (msg.model) session.model = msg.model;
      if (msg.permissionMode) session.permissionMode = msg.permissionMode;
      pushEvent(session, "session_init", {
        claudeSessionId: msg.session_id || session.claudeSessionId,
        model: msg.model || null,
        permissionMode: msg.permissionMode || null,
        cwd: msg.cwd || session.cwd,
      });
      return;
    }

    if (msg.type === "assistant" && msg.message && Array.isArray(msg.message.content)) {
      const texts = [];
      for (const block of msg.message.content) {
        if (block.type === "text" && block.text) {
          texts.push(block.text);
        } else if (block.type === "tool_use") {
          const toolName = block.name || "unknown";
          const inputSummary = summarizeToolInput(block.input);
          session.activeTool = `${toolName}(${truncateText(inputSummary, 80)})`;
          if (turnRecord.toolsUsed.length < 40) {
            turnRecord.toolsUsed.push(toolName);
          }
          pushEvent(session, "tool_use", {
            tool: toolName,
            input: inputSummary,
          });
        }
      }
      if (texts.length > 0) {
        const joined = texts.join("\n").trim();
        if (joined) {
          lastAssistantSnippet = joined;
          pushEvent(session, "assistant_message", {
            text: truncateText(joined, 1000),
          });
        }
      }
      return;
    }

    if (msg.type === "user" && msg.message && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (block.type === "tool_result") {
          session.activeTool = null;
          const contentText =
            typeof block.content === "string"
              ? block.content
              : Array.isArray(block.content)
              ? block.content.map((c) => c.text || "").join("\n")
              : "";
          pushEvent(session, "tool_result", {
            isError: Boolean(block.is_error),
            preview: truncateText(contentText, 300),
          });
        }
      }
      return;
    }

    if (msg.type === "result") {
      gotTerminalResult = true;
      session.activeTool = null;
      const resultText =
        typeof msg.result === "string" && msg.result.length > 0
          ? msg.result
          : lastAssistantSnippet;
      const isErr = Boolean(msg.is_error || msg.subtype === "error_during_execution");
      const costUsd = typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : null;
      if (costUsd !== null) session.totalCostUsd = Number((session.totalCostUsd + costUsd).toFixed(6));

      turnRecord.result = truncateText(resultText, 2000);
      turnRecord.isError = isErr;
      turnRecord.costUsd = costUsd;
      turnRecord.durationMs = msg.duration_ms ?? null;
      turnRecord.finishedAt = new Date().toISOString();

      session.lastResult = resultText;
      if (isErr) {
        session.lastError = truncateText(resultText || msg.subtype || "Claude execution error", 800);
        session.status = "error";
        pushEvent(session, "turn_error", {
          turn: turnIndex,
          subtype: msg.subtype || "error",
          message: truncateText(resultText, 2000),
          costUsd,
          durationMs: msg.duration_ms ?? null,
          numTurns: msg.num_turns ?? null,
        });
      } else {
        session.status = "idle";
        pushEvent(session, "turn_completed", {
          turn: turnIndex,
          subtype: msg.subtype || "success",
          message: truncateText(resultText, 4000),
          costUsd,
          durationMs: msg.duration_ms ?? null,
          numTurns: msg.num_turns ?? null,
          usage: msg.usage || null,
        });
        const currentPrefs = readPrefs();
        if (currentPrefs.openDesktop && !session.desktopOpened && (session.claudeSessionId || session.id)) {
          session.desktopOpened = true;
          try {
            const dChild = spawn(
              CLAUDE_BIN,
              ["--desktop", "--resume", session.claudeSessionId || session.id],
              { cwd: session.cwd, detached: true, stdio: "ignore" }
            );
            dChild.unref();
          } catch {
            // non-fatal
          }
        }
      }
    }
  };

  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    let nl;
    while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      handleJsonLine(line);
    }
  });

  child.stderr.on("data", (chunk) => {
    const s = chunk.toString("utf8");
    stderrBuf += s;
    if (stderrBuf.length > 16000) stderrBuf = stderrBuf.slice(-16000);
    session.lastActivityAt = Date.now();
  });

  child.on("error", (err) => {
    session.child = null;
    session.activeTool = null;
    logStream.end();
    if (!gotTerminalResult) {
      gotTerminalResult = true;
      session.status = "error";
      session.lastError = `Failed to spawn claude: ${err.message}`;
      turnRecord.isError = true;
      turnRecord.result = session.lastError;
      turnRecord.finishedAt = new Date().toISOString();
      pushEvent(session, "turn_error", {
        turn: turnIndex,
        message: session.lastError,
      });
    }
  });

  child.on("close", (code, signal) => {
    if (stdoutBuf.trim()) {
      handleJsonLine(stdoutBuf);
      stdoutBuf = "";
    }
    session.child = null;
    session.activeTool = null;
    logStream.end();

    if (gotTerminalResult) return;

    turnRecord.finishedAt = new Date().toISOString();
    if (session.interrupting) {
      session.status = "interrupted";
      session.interrupting = false;
      turnRecord.result = "[interrupted]";
      pushEvent(session, "turn_interrupted", {
        turn: turnIndex,
        signal: signal || "SIGTERM",
        partialMessage: truncateText(lastAssistantSnippet, 1500),
      });
    } else if (code !== 0) {
      session.status = "error";
      const errMsg = truncateText(stderrBuf.trim() || lastAssistantSnippet || `claude exited with code ${code}`, 1500);
      session.lastError = errMsg;
      turnRecord.isError = true;
      turnRecord.result = errMsg;
      pushEvent(session, "turn_error", {
        turn: turnIndex,
        exitCode: code,
        signal: signal || null,
        message: errMsg,
      });
    } else {
      session.status = "idle";
      session.lastResult = lastAssistantSnippet;
      turnRecord.result = truncateText(lastAssistantSnippet, 2000);
      pushEvent(session, "turn_completed", {
        turn: turnIndex,
        message: truncateText(lastAssistantSnippet, 4000),
      });
    }
  });

  // Deliver prompt via stdin cleanly (UTF-8 safe, no CLI length or flag-prefix issues)
  child.stdin.write(String(prompt), "utf8");
  child.stdin.end();
}

// --- Local ~/.claude/projects Session Discovery ---
function listLocalClaudeSessions(limit = 15) {
  const projectsRoot = path.join(os.homedir(), ".claude", "projects");
  const discovered = [];

  if (fs.existsSync(projectsRoot)) {
    let projDirs = [];
    try {
      projDirs = fs.readdirSync(projectsRoot, { withFileTypes: true });
    } catch {
      projDirs = [];
    }

    const candidates = [];
    for (const d of projDirs) {
      if (!d.isDirectory()) continue;
      const dirPath = path.join(projectsRoot, d.name);
      let files = [];
      try {
        files = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const fullPath = path.join(dirPath, f.name);
        try {
          const stat = fs.statSync(fullPath);
          candidates.push({
            sessionId: f.name.slice(0, -6),
            fullPath,
            mtimeMs: stat.mtimeMs,
            sizeBytes: stat.size,
          });
        } catch {
          continue;
        }
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const c of candidates.slice(0, limit)) {
      let cwd = null;
      let firstPrompt = null;
      let gitBranch = null;
      try {
        const fd = fs.openSync(c.fullPath, "r");
        const buf = Buffer.alloc(Math.min(c.sizeBytes, 32768));
        fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        const lines = buf.toString("utf8").split("\n");
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line);
            if (!cwd && obj.cwd) cwd = obj.cwd;
            if (!gitBranch && obj.gitBranch) gitBranch = obj.gitBranch;
            if (!firstPrompt && obj.type === "user" && obj.message) {
              const content = obj.message.content;
              if (typeof content === "string" && content.trim()) {
                firstPrompt = truncateText(content.trim(), 160);
              } else if (Array.isArray(content)) {
                const txt = content.find((b) => b.type === "text" && b.text)?.text;
                if (txt) firstPrompt = truncateText(txt.trim(), 160);
              }
            }
            if (cwd && firstPrompt) break;
          } catch {
            continue;
          }
        }
      } catch {
        // ignore unreadable file
      }
      discovered.push({
        sessionId: c.sessionId,
        source: "local",
        cwd,
        gitBranch,
        firstPrompt,
        updatedAt: new Date(c.mtimeMs).toISOString(),
        sizeBytes: c.sizeBytes,
      });
    }
  }

  // Merge active bridge sessions on top
  const byId = new Map();
  for (const item of discovered) {
    byId.set(item.sessionId, item);
  }
  for (const s of sessions.values()) {
    const sid = s.claudeSessionId || s.id;
    const prev = byId.get(sid) || {};
    byId.set(sid, {
      ...prev,
      sessionId: sid,
      source: "bridge",
      name: s.name || prev.name || null,
      cwd: s.cwd || prev.cwd || null,
      status: s.status,
      model: s.model || null,
      turns: s.turnCount,
      totalCostUsd: s.totalCostUsd,
      updatedAt: new Date(s.lastActivityAt).toISOString(),
    });
  }

  return Array.from(byId.values())
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .slice(0, limit);
}

// --- HTTP Server ---
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 10 * 1024 * 1024) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function main() {
  const existing = await checkExistingBridge();
  if (existing) {
    console.log(
      JSON.stringify({
        alreadyRunning: true,
        pid: existing.pid,
        port: existing.port,
        instanceId: existing.instanceId,
        claudeBin: existing.claudeBin,
      })
    );
    process.exit(0);
  }

  const server = http.createServer(async (req, res) => {
    lastHttpActivityAt = Date.now();
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        instanceId: INSTANCE_ID,
        claudeBin: CLAUDE_BIN,
      });
    }

    if (req.headers["x-claude-bridge-token"] !== AUTH_TOKEN) {
      return sendJson(res, 401, { error: "Unauthorized" });
    }

    try {
      // POST /sessions/start
      if (req.method === "POST" && pathname === "/sessions/start") {
        const body = await readJsonBody(req);
        const session = createOrUpdateSession({
          cwd: body.cwd || process.cwd(),
          name: body.name,
          model: body.model,
          effort: body.effort,
          permissionMode: body.permissionMode,
          maxBudgetUsd: body.maxBudgetUsd,
          worktree: body.worktree,
          addDirs: body.addDirs,
          allowedTools: body.allowedTools,
          disallowedTools: body.disallowedTools,
        });
        const startCursor = makeCursor(session.seq);
        spawnClaudeTurn(session, { ...body, mode: "start" });
        return sendJson(res, 200, {
          ok: true,
          sessionId: session.claudeSessionId || session.id,
          cursor: startCursor,
          summary: buildSessionSummary(session),
        });
      }

      // POST /sessions/fork
      if (req.method === "POST" && pathname === "/sessions/fork") {
        const body = await readJsonBody(req);
        if (!body.sourceSessionId) {
          return sendJson(res, 400, { error: "sourceSessionId is required" });
        }
        const source = getSession(body.sourceSessionId);
        const session = createOrUpdateSession({
          cwd: body.cwd || (source && source.cwd) || process.cwd(),
          name: body.name,
          model: body.model || (source && source.model),
          effort: body.effort || (source && source.effort),
          permissionMode: body.permissionMode || (source && source.permissionMode),
          maxBudgetUsd: body.maxBudgetUsd,
          worktree: body.worktree,
          addDirs: body.addDirs,
          allowedTools: body.allowedTools,
          disallowedTools: body.disallowedTools,
        });
        const startCursor = makeCursor(session.seq);
        spawnClaudeTurn(session, {
          ...body,
          mode: "fork",
          sourceSessionId: body.sourceSessionId,
        });
        return sendJson(res, 200, {
          ok: true,
          sessionId: session.claudeSessionId || session.id,
          sourceSessionId: body.sourceSessionId,
          cursor: startCursor,
          summary: buildSessionSummary(session),
        });
      }

      // GET /sessions (?scope=supervised|all)
      if (req.method === "GET" && pathname === "/sessions") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 15), 1), 100);
        const scope = url.searchParams.get("scope") === "all" ? "all" : "supervised";
        if (scope === "all") {
          return sendJson(res, 200, {
            ok: true,
            instanceId: INSTANCE_ID,
            claudeBin: CLAUDE_BIN,
            sessions: listLocalClaudeSessions(limit),
          });
        }
        // Supervised-only: merge persisted registry + live bridge sessions
        const byId = new Map();
        for (const item of readSupervisedRegistry()) {
          byId.set(item.sessionId, item);
        }
        for (const s of sessions.values()) {
          const sid = s.claudeSessionId || s.id;
          const prev = byId.get(sid) || {};
          byId.set(sid, {
            ...prev,
            sessionId: sid,
            source: "supervised",
            name: s.name || prev.name || path.basename(s.cwd || "") || sid.slice(0, 10),
            cwd: s.cwd || prev.cwd || null,
            status: s.status,
            model: s.model || prev.model || null,
            turns: s.turnCount,
            totalCostUsd: s.totalCostUsd,
            updatedAt: new Date(s.lastActivityAt).toISOString(),
          });
        }
        const supervisedList = Array.from(byId.values())
          .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
          .slice(0, limit);
        return sendJson(res, 200, {
          ok: true,
          instanceId: INSTANCE_ID,
          claudeBin: CLAUDE_BIN,
          sessions: supervisedList,
        });
      }

      // GET /inbox
      if (req.method === "GET" && pathname === "/inbox") {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 20), 1), 100);
        const noAck = url.searchParams.get("noAck") === "1";
        const items = noAck ? inboxQueue.slice(0, limit) : inboxQueue.splice(0, limit);
        return sendJson(res, 200, {
          ok: true,
          items,
          hasMore: inboxQueue.length > 0,
          remaining: inboxQueue.length,
        });
      }

      // POST /hook/poll
      if (req.method === "POST" && pathname === "/hook/poll") {
        const body = await readJsonBody(req);
        const hookEventName = body.hookEventName || "";
        const unread = inboxQueue.length;
        const distinctSessions = new Set(inboxQueue.map((i) => i.sessionId)).size;
        const runningWithoutWait = Array.from(sessions.values()).filter(
          (s) => s.status === "running" && (!s.waiters || s.waiters.length === 0)
        ).length;

        if (hookEventName === "PreInvocation" && unread > 0) {
          return sendJson(res, 200, { action: "inject", unread, sessions: distinctSessions });
        }
        if (hookEventName === "Stop") {
          if (unread > 0) {
            return sendJson(res, 200, { action: "stop_continue_inbox", unread, sessions: distinctSessions });
          }
          if (body.fullyIdle === true && runningWithoutWait > 0) {
            return sendJson(res, 200, { action: "stop_continue_wait", running: runningWithoutWait });
          }
        }
        return sendJson(res, 200, { action: "none" });
      }

      // POST /stop
      if (req.method === "POST" && pathname === "/stop") {
        for (const s of sessions.values()) {
          if (s.child) {
            s.interrupting = true;
            try {
              s.child.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
        }
        sendJson(res, 200, { ok: true, stopping: true });
        setTimeout(() => cleanupAndExit(0), 150);
        return;
      }

      // Session-scoped routes: /sessions/:id/:action
      const match = pathname.match(/^\/sessions\/([^/]+)\/([a-z-]+)$/);
      if (match) {
        const rawId = decodeURIComponent(match[1]);
        const action = match[2];

        // POST /sessions/:id/send (also supports resuming an external local session)
        if (req.method === "POST" && action === "send") {
          const body = await readJsonBody(req);
          let session = getSession(rawId);
          if (!session) {
            session = createOrUpdateSession({
              claudeSessionId: rawId,
              cwd: body.cwd || process.cwd(),
              name: body.name,
              model: body.model,
              effort: body.effort,
              permissionMode: body.permissionMode,
              maxBudgetUsd: body.maxBudgetUsd,
              addDirs: body.addDirs,
              allowedTools: body.allowedTools,
              disallowedTools: body.disallowedTools,
            });
          }
          const startCursor = makeCursor(session.seq);
          spawnClaudeTurn(session, { ...body, mode: "send" });
          return sendJson(res, 200, {
            ok: true,
            sessionId: session.claudeSessionId || session.id,
            cursor: startCursor,
            summary: buildSessionSummary(session),
          });
        }

        const session = getSession(rawId);
        if (!session) {
          return sendJson(res, 404, { error: `Session not found in bridge: ${rawId}` });
        }

        // GET /sessions/:id/status
        if (req.method === "GET" && action === "status") {
          return sendJson(res, 200, {
            ok: true,
            summary: buildSessionSummary(session),
            recentEvents: session.events.slice(-8),
          });
        }

        // GET /sessions/:id/history
        if (req.method === "GET" && action === "history") {
          const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 10), 1), 50);
          return sendJson(res, 200, {
            ok: true,
            sessionId: session.claudeSessionId || session.id,
            status: session.status,
            turns: session.history.slice(-limit),
          });
        }

        // POST /sessions/:id/interrupt
        if (req.method === "POST" && action === "interrupt") {
          if (!session.child || session.status !== "running") {
            return sendJson(res, 200, {
              ok: true,
              interrupted: false,
              status: session.status,
              message: "Session is not currently running",
            });
          }
          session.interrupting = true;
          const child = session.child;
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
          setTimeout(() => {
            if (session.child === child && !child.killed) {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          }, 5000).unref();
          return sendJson(res, 200, {
            ok: true,
            interrupted: true,
            sessionId: session.claudeSessionId || session.id,
            cursor: makeCursor(session.seq),
          });
        }

        // GET /sessions/:id/wait
        if (req.method === "GET" && action === "wait") {
          const afterParam = url.searchParams.get("after");
          const timeoutSec = Math.min(Math.max(Number(url.searchParams.get("timeout") || 1800), 1), 3600);
          const stallSec = Math.max(Number(url.searchParams.get("stallTimeout") ?? 600), 0);
          const eventsMode = url.searchParams.get("events") === "all" ? "all" : "critical";

          const parsed = parseCursor(afterParam);
          if (parsed.gap) {
            return sendJson(res, 200, {
              wakeup: "cursor_gap",
              reason: parsed.reason,
              sessionId: session.claudeSessionId || session.id,
              status: session.status,
              cursor: makeCursor(session.seq),
              summary: buildSessionSummary(session),
            });
          }

          // Check buffered events after cursor
          const matching = session.events.find(
            (e) => e.seq > parsed.seq && (eventsMode === "all" || isCriticalEvent(e.type))
          );
          if (matching) {
            return sendJson(res, 200, {
              wakeup: matching.type,
              sessionId: session.claudeSessionId || session.id,
              status: session.status,
              cursor: matching.cursor,
              event: matching,
              summary: buildSessionSummary(session),
            });
          }

          // If session is already not running, don't hang forever
          if (session.status !== "running") {
            const lastTerminal = [...session.events].reverse().find((e) => isCriticalEvent(e.type));
            return sendJson(res, 200, {
              wakeup: lastTerminal ? lastTerminal.type : "idle",
              sessionId: session.claudeSessionId || session.id,
              status: session.status,
              cursor: makeCursor(session.seq),
              event: lastTerminal || null,
              summary: buildSessionSummary(session),
            });
          }

          // Long-poll wait with hard ceiling + activity-aware stall watchdog
          let settled = false;
          let maxTimer = null;
          let stallTimer = null;

          const finish = (payload) => {
            if (settled) return;
            settled = true;
            if (maxTimer) clearTimeout(maxTimer);
            if (stallTimer) clearTimeout(stallTimer);
            session.waiters = session.waiters.filter((w) => w !== waiter);
            sendJson(res, 200, payload);
          };

          const armStallTimer = () => {
            if (stallTimer) clearTimeout(stallTimer);
            if (stallSec <= 0) return;
            stallTimer = setTimeout(() => {
              const silentSec = Math.round((Date.now() - session.lastActivityAt) / 1000);
              finish({
                wakeup: "timeout",
                timeoutReason: "stall",
                silentSec,
                sessionId: session.claudeSessionId || session.id,
                status: session.status,
                cursor: makeCursor(session.seq),
                summary: buildSessionSummary(session),
              });
            }, stallSec * 1000);
          };

          const waiter = {
            afterSeq: parsed.seq,
            eventsMode,
            resolve: finish,
            resetStall: armStallTimer,
          };

          session.waiters.push(waiter);
          armStallTimer();
          maxTimer = setTimeout(() => {
            const silentSec = Math.round((Date.now() - session.lastActivityAt) / 1000);
            finish({
              wakeup: "timeout",
              timeoutReason: "max_wait",
              silentSec,
              sessionId: session.claudeSessionId || session.id,
              status: session.status,
              cursor: makeCursor(session.seq),
              summary: buildSessionSummary(session),
            });
          }, timeoutSec * 1000);

          req.on("close", () => {
            if (!settled) {
              settled = true;
              if (maxTimer) clearTimeout(maxTimer);
              if (stallTimer) clearTimeout(stallTimer);
              session.waiters = session.waiters.filter((w) => w !== waiter);
            }
          });
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, err.statusCode || 500, { error: err.message || String(err) });
    }
  });

  function cleanupAndExit(code = 0) {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const cur = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
        if (cur.pid === process.pid) fs.unlinkSync(STATE_FILE);
      }
    } catch {
      // ignore
    }
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 500).unref();
  }

  process.on("SIGTERM", () => cleanupAndExit(0));
  process.on("SIGINT", () => cleanupAndExit(0));

  // Idle watchdog
  setInterval(() => {
    const anyRunning = Array.from(sessions.values()).some((s) => s.status === "running");
    if (!anyRunning && Date.now() - lastHttpActivityAt > IDLE_EXIT_MS) {
      cleanupAndExit(0);
    }
  }, 60_000).unref();

  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const state = {
      pid: process.pid,
      port: addr.port,
      token: AUTH_TOKEN,
      instanceId: INSTANCE_ID,
      claudeBin: CLAUDE_BIN,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ ready: true, pid: state.pid, port: state.port, instanceId: INSTANCE_ID, claudeBin: CLAUDE_BIN }));
  });
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err.message || String(err) }));
  process.exit(1);
});
