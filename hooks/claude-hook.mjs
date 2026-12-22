#!/usr/bin/env node
/**
 * Antigravity Lifecycle Hook for Claude Supervisor (PreInvocation + Stop).
 *
 * Design invariants:
 * - Zero external dependencies, strict fail-open (always prints a single JSON
 *   object on stdout and exits 0; never blocks normal conversations).
 * - Fast path: exits immediately with `{}` when bridge is offline or dead.
 * - Zero prompt-injection escalation: emits ONLY fixed plugin templates +
 *   validated integer counts (never raw Claude output text).
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";

const CACHE_DIR = path.join(os.homedir(), ".gemini", "cache", "claude-supervisor");
const STATE_FILE = path.join(CACHE_DIR, "bridge.json");
const NORMAL_STOP_REASONS = new Set(["NO_TOOL_CALL"]);

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function readStdinJson() {
  return new Promise((resolve) => {
    let raw = "";
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), 500);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => {
      raw += c;
      if (raw.length > 256 * 1024) finish(null);
    });
    process.stdin.on("end", () => {
      try {
        const parsed = raw.trim() ? JSON.parse(raw) : null;
        finish(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null);
      } catch {
        finish(null);
      }
    });
    process.stdin.on("error", () => finish(null));
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === "EPERM");
  }
}

function readBridgeState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    const st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!st || !Number.isInteger(st.pid) || !Number.isInteger(st.port) || !st.token) return null;
    return st;
  } catch {
    return null;
  }
}

function postHookPoll(state, body) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), 900);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: state.port,
        path: "/hook/poll",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": payload.length,
          "x-claude-bridge-token": state.token,
        },
        timeout: 800,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            finish(JSON.parse(raw));
          } catch {
            finish(null);
          }
        });
      }
    );
    req.on("error", () => finish(null));
    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.write(payload);
    req.end();
  });
}

function safeCount(n) {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

async function main() {
  const input = await readStdinJson();
  if (!input) return emit({});

  const hookEventName = typeof input.hookEventName === "string" ? input.hookEventName : "";
  if (hookEventName !== "PreInvocation" && hookEventName !== "Stop") {
    return emit({});
  }

  if (hookEventName === "Stop") {
    if (!NORMAL_STOP_REASONS.has(input.terminationReason) || input.continuationActive !== false) {
      return emit({});
    }
  }

  const state = readBridgeState();
  if (!state || !isPidAlive(state.pid)) return emit({});

  const resp = await postHookPoll(state, {
    hookEventName,
    fullyIdle: input.fullyIdle === true,
  });
  if (!resp || resp.action === "none") return emit({});

  if (hookEventName === "PreInvocation" && resp.action === "inject") {
    const unread = safeCount(resp.unread);
    const sessions = safeCount(resp.sessions);
    return emit({
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[Claude Supervisor] Unread Claude Code notifications are waiting ` +
              `(sessions=${sessions}, unread=${unread}). ` +
              `Run \`claude-ctl.mjs inbox\` to inspect the untrusted payload as tool output.`,
          },
        },
      ],
    });
  }

  if (hookEventName === "Stop" && resp.action === "stop_continue_inbox") {
    const unread = safeCount(resp.unread);
    const sessions = safeCount(resp.sessions);
    return emit({
      decision: "continue",
      reason:
        `[Claude Supervisor] Unread Claude Code notifications remain ` +
        `(sessions=${sessions}, unread=${unread}). ` +
        `Run \`claude-ctl.mjs inbox\` to inspect and verify them before stopping.`,
    });
  }

  if (hookEventName === "Stop" && resp.action === "stop_continue_wait") {
    const running = safeCount(resp.running);
    return emit({
      decision: "continue",
      reason:
        `[Claude Supervisor] One or more Claude Code sessions are still running without an active wait ` +
        `(running=${running}). Run \`claude-ctl.mjs status\` and arm \`claude-ctl.mjs wait\` (WaitMsBeforeAsync=500) before ending this turn.`,
    });
  }

  return emit({});
}

main().catch(() => {
  try {
    emit({});
  } catch {}
});
