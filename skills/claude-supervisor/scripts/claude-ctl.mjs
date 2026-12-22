#!/usr/bin/env node
/**
 * claude-ctl.mjs — CLI controller for claude-bridge.mjs.
 *
 * Commands:
 *   start     --cwd <dir> [--model <m>] [--effort <e>] [--permission-mode <mode>]
 *             [--name <title>] [--max-budget-usd <n>] [--worktree [name]]
 *             [--add-dir <dir>] [--allowed-tools <t>] [--disallowed-tools <t>]
 *             (--prompt <text> | --prompt-file <path> | --stdin)
 *   send      <sessionId> [--cwd <dir>] [--model <m>] [--effort <e>]
 *             [--permission-mode <mode>] (--prompt <text> | --prompt-file <path> | --stdin)
 *   resume    <sessionId> (alias of send; supports external local Claude Code sessions)
 *   fork      <sourceSessionId> [--cwd <dir>] [--name <title>] [--model <m>]
 *             [--effort <e>] [--permission-mode <mode>] (--prompt | --prompt-file | --stdin)
 *   wait      <sessionId> [--after <cursor>] [--timeout 1800] [--stall-timeout 600] [--events critical|all]
 *   status    <sessionId>
 *   history   <sessionId> [--limit 10]
 *   sessions  [--limit 15]
 *   interrupt <sessionId>
 *   stop
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT = path.join(__dirname, "claude-bridge.mjs");
const CACHE_DIR = path.join(os.homedir(), ".gemini", "cache", "claude-supervisor");
const STATE_FILE = path.join(CACHE_DIR, "bridge.json");

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const multiFlags = new Set(["add-dir"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      let key, val;
      if (eq !== -1) {
        key = arg.slice(2, eq);
        val = arg.slice(eq + 1);
      } else {
        key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          val = next;
          i++;
        } else {
          val = true;
        }
      }
      if (multiFlags.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = [];
        if (val !== true) flags[key].push(val);
      } else {
        flags[key] = val;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

async function resolvePrompt(flags) {
  if (flags["prompt-file"]) {
    return fs.readFileSync(String(flags["prompt-file"]), "utf8");
  }
  if (flags.stdin) {
    return await readStdin();
  }
  if (typeof flags.prompt === "string") {
    return flags.prompt;
  }
  return null;
}

function readBridgeState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function httpRequest(state, method, urlPath, bodyObj = null, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const body = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const headers = {
      "x-claude-bridge-token": state.token || "",
    };
    if (body !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(body);
    }

    const req = http.request(
      {
        host: "127.0.0.1",
        port: state.port,
        path: urlPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = { raw };
          }
          resolve({ status: res.statusCode, data: parsed });
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("HTTP request timed out"));
    });
    if (body !== null) req.write(body);
    req.end();
  });
}

async function isBridgeAlive(state) {
  if (!state || !state.port) return false;
  try {
    const res = await httpRequest(state, "GET", "/healthz", null, 1500);
    return res.status === 200 && Boolean(res.data && res.data.ok);
  } catch {
    return false;
  }
}

async function ensureBridge() {
  const existing = readBridgeState();
  if (await isBridgeAlive(existing)) return existing;

  const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const st = readBridgeState();
    if (await isBridgeAlive(st)) return st;
  }
  throw new Error("Timed out waiting for claude-bridge daemon to start");
}

function buildTurnPayload(flags, prompt) {
  return {
    prompt,
    cwd: flags.cwd ? path.resolve(String(flags.cwd)) : undefined,
    name: typeof flags.name === "string" ? flags.name : undefined,
    model: typeof flags.model === "string" ? flags.model : undefined,
    effort: typeof flags.effort === "string" ? flags.effort : undefined,
    permissionMode: typeof flags["permission-mode"] === "string" ? flags["permission-mode"] : undefined,
    maxBudgetUsd: flags["max-budget-usd"] !== undefined ? Number(flags["max-budget-usd"]) : undefined,
    worktree: flags.worktree,
    addDirs: flags["add-dir"],
    allowedTools: typeof flags["allowed-tools"] === "string" ? flags["allowed-tools"] : undefined,
    disallowedTools: typeof flags["disallowed-tools"] === "string" ? flags["disallowed-tools"] : undefined,
    appendSystemPrompt: typeof flags["append-system-prompt"] === "string" ? flags["append-system-prompt"] : undefined,
  };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help) {
    console.log(
      JSON.stringify({
        usage:
          "node claude-ctl.mjs <start|send|resume|fork|wait|status|history|sessions|interrupt|stop> [args] [flags]",
      })
    );
    process.exit(0);
  }

  if (cmd === "stop") {
    const st = readBridgeState();
    if (!(await isBridgeAlive(st))) {
      console.log(JSON.stringify({ ok: true, alreadyStopped: true }));
      return;
    }
    const res = await httpRequest(st, "POST", "/stop", {});
    console.log(JSON.stringify(res.data));
    return;
  }

  if (cmd === "inbox") {
    const st = readBridgeState();
    if (!(await isBridgeAlive(st))) {
      console.log(JSON.stringify({ ok: true, items: [], hasMore: false, remaining: 0 }));
      return;
    }
    const limit = flags.limit ? Number(flags.limit) : 20;
    const noAck = flags["no-ack"] ? "&noAck=1" : "";
    const res = await httpRequest(st, "GET", `/inbox?limit=${encodeURIComponent(limit)}${noAck}`);
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  const state = await ensureBridge();

  if (cmd === "sessions") {
    const limit = flags.limit ? Number(flags.limit) : 15;
    const scope = flags.all ? "all" : "supervised";
    const res = await httpRequest(
      state,
      "GET",
      `/sessions?limit=${encodeURIComponent(limit)}&scope=${scope}`
    );
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  if (cmd === "start") {
    const prompt = await resolvePrompt(flags);
    if (!prompt) {
      throw new Error("start requires --prompt, --prompt-file, or --stdin");
    }
    const payload = buildTurnPayload(flags, prompt);
    if (!payload.cwd) payload.cwd = process.cwd();
    const res = await httpRequest(state, "POST", "/sessions/start", payload);
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  if (cmd === "send" || cmd === "resume") {
    const sessionId = positional[1];
    if (!sessionId) throw new Error(`${cmd} requires <sessionId>`);
    const prompt = await resolvePrompt(flags);
    if (!prompt) {
      throw new Error(`${cmd} requires --prompt, --prompt-file, or --stdin`);
    }
    const payload = buildTurnPayload(flags, prompt);
    const res = await httpRequest(
      state,
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/send`,
      payload
    );
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  if (cmd === "fork") {
    const sourceSessionId = positional[1];
    if (!sourceSessionId) throw new Error("fork requires <sourceSessionId>");
    const prompt = await resolvePrompt(flags);
    if (!prompt) {
      throw new Error("fork requires --prompt, --prompt-file, or --stdin");
    }
    const payload = buildTurnPayload(flags, prompt);
    payload.sourceSessionId = sourceSessionId;
    const res = await httpRequest(state, "POST", "/sessions/fork", payload);
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  if (cmd === "wait") {
    const sessionId = positional[1];
    if (!sessionId) throw new Error("wait requires <sessionId>");
    const timeoutSec = flags.timeout !== undefined ? Number(flags.timeout) : 1800;
    const stallSec = flags["stall-timeout"] !== undefined ? Number(flags["stall-timeout"]) : 600;
    const eventsMode = flags.events === "all" ? "all" : "critical";
    const qs = new URLSearchParams({
      timeout: String(timeoutSec),
      stallTimeout: String(stallSec),
      events: eventsMode,
    });
    if (flags.after) qs.set("after", String(flags.after));

    const res = await httpRequest(
      state,
      "GET",
      `/sessions/${encodeURIComponent(sessionId)}/wait?${qs.toString()}`,
      null,
      (timeoutSec + 30) * 1000
    );
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  if (cmd === "status") {
    const sessionId = positional[1];
    if (!sessionId) throw new Error("status requires <sessionId>");
    const res = await httpRequest(
      state,
      "GET",
      `/sessions/${encodeURIComponent(sessionId)}/status`
    );
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  if (cmd === "history") {
    const sessionId = positional[1];
    if (!sessionId) throw new Error("history requires <sessionId>");
    const limit = flags.limit ? Number(flags.limit) : 10;
    const res = await httpRequest(
      state,
      "GET",
      `/sessions/${encodeURIComponent(sessionId)}/history?limit=${encodeURIComponent(limit)}`
    );
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  if (cmd === "interrupt") {
    const sessionId = positional[1];
    if (!sessionId) throw new Error("interrupt requires <sessionId>");
    const res = await httpRequest(
      state,
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/interrupt`,
      {}
    );
    console.log(JSON.stringify(res.data, null, 2));
    if (res.status >= 400) process.exit(1);
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err.message || String(err) }));
  process.exit(1);
});
