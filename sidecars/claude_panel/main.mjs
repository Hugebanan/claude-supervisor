#!/usr/bin/env node
/**
 * main.mjs — Claude Supervisor Sidecar backend implementing the exact
 * Codex Supervisor `/api/tool` UI contract, backed by local Claude Code CLI
 * (`claude-bridge.mjs` + `~/.gemini/cache/claude-supervisor/`).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.join(__dirname, "vendor");
const CACHE_DIR = path.join(os.homedir(), ".gemini", "cache", "claude-supervisor");
const LOGS_DIR = path.join(CACHE_DIR, "logs");
const STATE_FILE = path.join(CACHE_DIR, "bridge.json");
const PREFS_FILE = path.join(CACHE_DIR, "prefs.json");
const REGISTRY_FILE = path.join(CACHE_DIR, "sessions.json");
const PLUGIN_VERSION = "1.3.0";
const NO_STORE = { "Cache-Control": "no-store" };

fs.mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });

const CLAUDE_MODELS = [
  {
    id: "opus",
    displayName: "Opus 5.6 (最新)",
    isDefault: true,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
  {
    id: "sonnet",
    displayName: "Sonnet 5.6 (最新)",
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
  {
    id: "fable",
    displayName: "Fable 5.2",
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
  {
    id: "haiku",
    displayName: "Haiku 5.5",
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
  {
    id: "claude-opus-5-6",
    displayName: "claude-opus-5-6",
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
  {
    id: "claude-sonnet-5-6",
    displayName: "claude-sonnet-5-6",
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
  {
    id: "claude-opus-5-5",
    displayName: "claude-opus-5-5",
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
  {
    id: "claude-sonnet-5-5",
    displayName: "claude-sonnet-5-5",
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
  {
    id: "claude-haiku-5-5",
    displayName: "claude-haiku-5-5",
    isDefault: false,
    supportedReasoningEfforts: ["low", "medium", "high"],
    serviceTiers: [],
    defaultServiceTier: "default",
  },
];

let cachedMarkdownIt = null;
function getMarkdownItJs() {
  if (cachedMarkdownIt !== null) return cachedMarkdownIt;
  try {
    const gz = fs.readFileSync(path.join(vendorDir, "markdown-it-15.0.3.js.gz"));
    cachedMarkdownIt = gunzipSync(gz).toString("utf8");
  } catch {
    cachedMarkdownIt = "";
  }
  return cachedMarkdownIt;
}

function getSessionNameScript() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, "session-name.mjs"), "utf8");
    return `(() => {\n${raw.replace(/^export\s+/gm, "")}\nwindow.codexSessionName = { normalizeSessionName, MAX_SESSION_NAME_LENGTH, SESSION_NAME_CONTROL_RE };\n})();\n`;
  } catch {
    return `window.codexSessionName = { normalizeSessionName: (v) => String(v || "").trim(), MAX_SESSION_NAME_LENGTH: 120 };`;
  }
}

function loadPreloadJs() {
  const p = path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "preload.js");
  try {
    if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
  } catch {}
  return "";
}

function renderSidecarHtml() {
  const rawHtml = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const scriptTags = [
    '<script src="/preload.js"></script>',
    '<script src="/vendor/markdown-it.js"></script>',
    '<script src="/reply.js"></script>',
    '<script src="/service-tier-ui.js"></script>',
    '<script src="/session-name.js"></script>',
    '<script src="/app.js"></script>',
    '<script src="/controls.js"></script>',
    '<script src="/view.js"></script>',
    '<script src="/transport.js"></script>',
    '<script src="/i18n.js"></script>',
  ].join("\n  ");
  return rawHtml
    .replace("<style><!-- STYLES --></style>", '<link rel="stylesheet" href="/styles.css">')
    .replace("<!-- VERSION -->", () => "v" + PLUGIN_VERSION)
    .replace("<!-- REPOSITORY -->", () => "https://github.com/Hugebanan/claude-supervisor")
    .replace("<script><!-- SCRIPTS --></script>", () => scriptTags);
}

// --- Preferences & Supervised Registry ---
function readPrefs() {
  const base = { model: "", effort: "", serviceTier: "", permissionMode: "", openDesktop: false, language: "auto", ignoredUpdateVersion: "" };
  if (!fs.existsSync(PREFS_FILE)) return base;
  try {
    const data = JSON.parse(fs.readFileSync(PREFS_FILE, "utf8"));
    return { ...base, ...(data && typeof data === "object" ? data : {}) };
  } catch {
    return base;
  }
}

function savePrefs(patch = {}) {
  const cur = readPrefs();
  const next = { ...cur };
  if (typeof patch.model === "string") next.model = patch.model.trim();
  if (typeof patch.effort === "string") next.effort = patch.effort.trim();
  if (typeof patch.serviceTier === "string") next.serviceTier = patch.serviceTier.trim();
  if (typeof patch.permissionMode === "string") next.permissionMode = patch.permissionMode.trim();
  if (typeof patch.openDesktop === "boolean") next.openDesktop = patch.openDesktop;
  if (patch.language === "auto" || patch.language === "en" || patch.language === "zh") next.language = patch.language;
  if (typeof patch.ignoredUpdateVersion === "string") next.ignoredUpdateVersion = patch.ignoredUpdateVersion;
  fs.writeFileSync(PREFS_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

function readRegistry() {
  if (!fs.existsSync(REGISTRY_FILE)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeRegistry(list) {
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}

// --- Bridge Connection ---
function readBridgeState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function bridgeRequest(state, method, urlPath, bodyObj = null, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const body = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const headers = { "x-claude-bridge-token": state.token || "" };
    if (body !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(body);
    }
    const req = http.request(
      { host: "127.0.0.1", port: state.port, path: urlPath, method, headers, timeout: timeoutMs },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(raw) });
          } catch {
            resolve({ status: res.statusCode, data: { raw } });
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    if (body !== null) req.write(body);
    req.end();
  });
}

async function getLiveBridge() {
  const st = readBridgeState();
  if (!st || !st.port) return null;
  try {
    const res = await bridgeRequest(st, "GET", "/healthz", null, 1000);
    if (res.status === 200 && res.data?.ok) return st;
  } catch {}
  return null;
}

// --- Transcript Parser (maps Claude stream-json -> Codex Supervisor messages[] format) ---
function basenameSafe(p) {
  if (!p) return "未指定目录";
  const parts = String(p).replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || p;
}

function formatModelSub(model, effort) {
  const parts = [];
  if (model) parts.push(model);
  if (effort) parts.push(`effort:${effort}`);
  return parts.join(" · ");
}

function summarizeInput(input) {
  if (!input || typeof input !== "object") return "";
  return Object.entries(input)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");
}

function findNativeClaudeProjectLog(sessionId) {
  const safeId = String(sessionId || "").replace(/[^A-Za-z0-9_.-]/g, "");
  const projRoot = path.join(os.homedir(), ".claude", "projects");
  if (fs.existsSync(projRoot)) {
    try {
      for (const d of fs.readdirSync(projRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const cand = path.join(projRoot, d.name, `${safeId}.jsonl`);
        if (fs.existsSync(cand)) return cand;
      }
    } catch {}
  }
  return null;
}

function findClaudeProjectLog(sessionId) {
  const safeId = String(sessionId || "").replace(/[^A-Za-z0-9_.-]/g, "");
  const bridgeLog = path.join(LOGS_DIR, `${safeId}.jsonl`);
  if (fs.existsSync(bridgeLog)) return bridgeLog;
  return findNativeClaudeProjectLog(sessionId);
}

function parseClaudeSessionLog(session) {
  const bridgeLog = (session.logPath && fs.existsSync(session.logPath))
    ? session.logPath
    : path.join(LOGS_DIR, `${String(session.sessionId || "").replace(/[^A-Za-z0-9_.-]/g, "")}.jsonl`);
  const nativeLog = findNativeClaudeProjectLog(session.sessionId);
  const logPath = (nativeLog && fs.existsSync(nativeLog)) ? nativeLog : (fs.existsSync(bridgeLog) ? bridgeLog : null);

  const messages = [];
  let seq = 0;
  let model = session.model || "";
  let effort = session.effort || "";
  let cwd = session.cwd || "";
  let permissionMode = session.permissionMode || "";
  let fileSize = 0;
  let mtimeMs = 0;

  if (logPath && fs.existsSync(logPath)) {
    try {
      const st = fs.statSync(logPath);
      fileSize = st.size;
      mtimeMs = st.mtimeMs;
      const sourceText = fs.readFileSync(logPath, "utf8");
      let userCount = 0;
      const seenResultTexts = new Set();

      for (const line of sourceText.split("\n")) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }

        const ts = obj.timestamp || session.updatedAt || new Date().toISOString();
        if (!cwd && obj.cwd) cwd = obj.cwd;

        if (obj.type === "supervisor_prompt" && obj.prompt) {
          userCount += 1;
          messages.push({
            id: ++seq,
            side: "supervisor",
            badge: obj.action === "start" || userCount === 1 ? "派发任务" : "继续指令",
            tone: "blue",
            ts,
            text: String(obj.prompt).trim(),
            tier: "core",
          });
          continue;
        }

        if (obj.type === "system" && obj.subtype === "init") {
          if (obj.model) model = obj.model;
          if (obj.permissionMode) permissionMode = obj.permissionMode;
          continue;
        }

        if (obj.type === "user" && obj.message) {
          const content = obj.message.content;
          if (typeof content === "string" && content.trim()) {
            userCount += 1;
            messages.push({
              id: ++seq,
              side: "supervisor",
              badge: userCount === 1 ? "派发任务" : "继续指令",
              tone: "blue",
              ts,
              text: content.trim(),
              tier: "core",
            });
          } else if (Array.isArray(content)) {
            for (const b of content) {
              if (b.type === "text" && b.text && b.text.trim()) {
                userCount += 1;
                messages.push({
                  id: ++seq,
                  side: "supervisor",
                  badge: userCount === 1 ? "派发任务" : "继续指令",
                  tone: "blue",
                  ts,
                  text: b.text.trim(),
                  tier: "core",
                });
              } else if (b.type === "tool_result") {
                const txt = typeof b.content === "string"
                  ? b.content
                  : Array.isArray(b.content)
                  ? b.content.map((c) => c.text || "").join("\n")
                  : "";
                messages.push({
                  id: ++seq,
                  side: "codex",
                  roleLabel: "Claude",
                  badge: b.is_error ? "工具报错" : "工具输出",
                  tone: b.is_error ? "red" : "muted",
                  sub: formatModelSub(model, effort),
                  ts,
                  text: txt.trim() || "(ok)",
                  tier: "tool",
                });
              }
            }
          }
          continue;
        }

        if (obj.type === "assistant" && obj.message && Array.isArray(obj.message.content)) {
          if (!model && obj.message.model) model = obj.message.model;
          for (const b of obj.message.content) {
            if (b.type === "text" && b.text && b.text.trim()) {
              messages.push({
                id: ++seq,
                side: "codex",
                roleLabel: "Claude",
                badge: "过程说明",
                tone: "muted",
                sub: formatModelSub(model, effort),
                ts,
                text: b.text.trim(),
                tier: "narration",
              });
            } else if (b.type === "tool_use") {
              messages.push({
                id: ++seq,
                side: "codex",
                roleLabel: "Claude",
                badge: `工具 · ${b.name || "tool"}`,
                tone: "muted",
                sub: formatModelSub(model, effort),
                ts,
                text: summarizeInput(b.input),
                tier: "tool",
              });
            }
          }
          continue;
        }

        if (obj.type === "result") {
          const txt = String(obj.result || "").trim();
          if (txt) seenResultTexts.add(txt);
          messages.push({
            id: ++seq,
            side: "codex",
            roleLabel: "Claude",
            badge: obj.is_error ? "执行错误" : "最终回复",
            tone: obj.is_error ? "red" : "green",
            sub: formatModelSub(model, effort),
            ts,
            text: txt || (obj.is_error ? "执行失败" : "已完成"),
            tier: "core",
          });
        }
      }

      // If no explicit `result` event was in the native project log, promote the last assistant message to `core` ("最终回复")
      if (seenResultTexts.size === 0) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i].side === "codex" && messages[i].tier === "narration") {
            messages[i].tier = "core";
            messages[i].badge = "最终回复";
            messages[i].tone = "green";
            break;
          }
        }
      }
    } catch {}
  }

  const coreCount = messages.filter((m) => m.tier === "core").length;
  const narrationCount = messages.filter((m) => m.tier === "narration").length;
  const toolCount = messages.filter((m) => m.tier === "tool").length;
  const contentHash = crypto
    .createHash("sha256")
    .update(`${fileSize}|${mtimeMs}|${messages.length}|${model}|${session.status || ""}`)
    .digest("hex")
    .slice(0, 16);

  return {
    messages,
    model,
    effort,
    cwd,
    permissionMode,
    fileSize,
    contentHash,
    coreCount,
    narrationCount,
    toolCount,
  };
}

// --- Usage Aggregator (matches Codex Supervisor `readUsage` schema) ---
function dayKey(date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function emptyUsageBucket() {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    cacheInput: 0,
    cacheSamples: 0,
    reasoningSamples: 0,
    partial: 0,
  };
}

function addBucket(dst, src) {
  for (const k of Object.keys(dst)) dst[k] += src[k] || 0;
}

function computeCodexStyleUsage() {
  const now = new Date();
  const ago = (n) => dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n));
  const today = ago(0);
  const start = ago(364);
  const monday = ago((now.getDay() + 6) % 7);
  const month = dayKey(new Date(now.getFullYear(), now.getMonth(), 1));
  const days = {};

  for (const s of readRegistry()) {
    const file = (s.logPath && fs.existsSync(s.logPath)) ? s.logPath : findClaudeProjectLog(s.sessionId);
    if (!file || !fs.existsSync(file)) continue;
    try {
      const stat = fs.statSync(file);
      const dk = dayKey(new Date(stat.mtimeMs));
      if (dk < start || dk > today) continue;
      const raw = fs.readFileSync(file, "utf8");
      for (const line of raw.split("\n")) {
        if (!line.includes('"usage"')) continue;
        try {
          const obj = JSON.parse(line);
          const u = obj.type === "result" ? obj.usage : null;
          if (!u) continue;
          const inp = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
          const cached = u.cache_read_input_tokens || 0;
          const out = u.output_tokens || 0;
          const reasoning = u.output_tokens_details?.thinking_tokens || 0;
          const total = inp + out;
          if (total <= 0) continue;
          days[dk] ??= emptyUsageBucket();
          addBucket(days[dk], {
            inputTokens: inp,
            cachedInputTokens: cached,
            outputTokens: out,
            reasoningOutputTokens: reasoning,
            totalTokens: total,
            cacheInput: inp,
            cacheSamples: 1,
            reasoningSamples: reasoning > 0 ? 1 : 0,
            partial: 0,
          });
        } catch {}
      }
    } catch {}
  }

  const periods = [today, monday, month, start].map((from) => {
    const totals = emptyUsageBucket();
    for (const [day, values] of Object.entries(days)) {
      if (day >= from) addBucket(totals, values);
    }
    return { ...totals, hitRate: totals.cacheInput ? totals.cachedInputTokens / totals.cacheInput : null };
  });

  return { today, start, periods, days };
}

// --- `/api/tool` Dispatcher ---
let boundThreadIdOverride = undefined; // null if user clicked unbind

async function handleTool({ name, args = {} }) {
  const bridge = await getLiveBridge();
  const daemonInstanceId = bridge?.instanceId || "offline";

  let rawSessions = readRegistry();
  if (bridge) {
    try {
      const resp = await bridgeRequest(bridge, "GET", "/sessions?limit=60&scope=supervised");
      if (resp.status === 200 && Array.isArray(resp.data?.sessions)) {
        const regById = new Map(rawSessions.map((r) => [r.sessionId, r]));
        rawSessions = resp.data.sessions.map((s) => ({
          ...(regById.get(s.sessionId) || {}),
          ...s,
        }));
      }
    } catch {}
  }

  const prefs = readPrefs();

  if (name === "connect_panel") {
    const firstActive = rawSessions.find((s) => !s.archived);
    const tid = boundThreadIdOverride !== undefined ? boundThreadIdOverride : (firstActive?.sessionId || null);
    return { ticket: "sidecar:claude", threadId: tid, ...(bridge ? {} : { offline: true }) };
  }

  if (name === "model_catalog") {
    return {
      models: CLAUDE_MODELS,
      configuredModel: prefs.model || "opus",
      configuredEffort: prefs.effort || "high",
      configuredServiceTier: "default",
      serviceTiersKnown: true,
      catalogComplete: true,
      daemonInstanceId,
      bridgeSupportsServiceTier: false,
      fromCache: false,
    };
  }

  if (name === "read_settings") {
    return prefs;
  }

  if (name === "save_settings") {
    return savePrefs(args.patch || {});
  }

  if (name === "save_session") {
    const saved = savePrefs(args.patch || {});
    return {
      selection: {
        model: saved.model || "",
        effort: saved.effort || "",
        serviceTier: saved.serviceTier || "",
      },
    };
  }

  if (name === "read_usage") {
    return computeCodexStyleUsage();
  }

  if (name === "check_updates") {
    return {
      currentVersion: PLUGIN_VERSION,
      latestVersion: PLUGIN_VERSION,
      updateAvailable: false,
      ignored: false,
    };
  }

  if (name === "rename_session") {
    const tid = args.threadId;
    const newName = String(args.name || "").trim().slice(0, 120);
    if (!tid || !newName) throw Object.assign(new Error("会话名称不能为空。"), { statusCode: 400 });
    const list = readRegistry();
    const idx = list.findIndex((s) => s.sessionId === tid);
    if (idx >= 0) {
      list[idx].name = newName;
      writeRegistry(list);
    }
    return { ok: true, outcome: "confirmed", observedState: "renamed", threadId: tid, name: newName };
  }

  if (name === "archive_session" || name === "unarchive_session") {
    const tid = args.threadId;
    const archived = name === "archive_session";
    const list = readRegistry();
    const idx = list.findIndex((s) => s.sessionId === tid);
    if (idx >= 0) {
      list[idx].archived = archived;
      writeRegistry(list);
    }
    if (archived && boundThreadIdOverride === tid) boundThreadIdOverride = null;
    return { ok: true, outcome: "confirmed", observedState: archived ? "archived" : "active", threadId: tid };
  }

  if (name === "unbind_session") {
    boundThreadIdOverride = null;
    return { ok: true, unbound: true };
  }

  if (name === "session_lease" || name === "reconcile_session") {
    return { ok: true };
  }

  if (name === "read_panel") {
    const archivedView = args.archived === true;
    const q = String(args.query || "").trim().toLowerCase();

    const mapped = rawSessions.map((s) => {
      const parsed = parseClaudeSessionLog(s);
      const name = s.name || basenameSafe(parsed.cwd || s.cwd);
      const model = parsed.model || s.model || "";
      const effort = parsed.effort || s.effort || "";
      return {
        _parsed: parsed,
        threadId: s.sessionId,
        isSubagent: false,
        sourceVerified: true,
        parentThreadId: null,
        rootParentThreadId: s.sessionId,
        projectKey: parsed.cwd || s.cwd || "unknown",
        projectName: basenameSafe(parsed.cwd || s.cwd),
        name,
        archived: Boolean(s.archived),
        sessionActions: {
          canRename: true,
          canArchive: !s.archived,
          canUnarchive: Boolean(s.archived),
        },
        shortName: name,
        agentPath: "",
        agentNickname: "",
        status: bridge ? (s.status || "idle") : "idle",
        updatedAt: s.updatedAt || new Date().toISOString(),
        size: parsed.fileSize,
        contentHash: parsed.contentHash,
        cwd: parsed.cwd || s.cwd || "",
        model,
        effort,
        serviceTier: "",
        serviceTierName: "",
        lastModelSub: formatModelSub(model, effort),
        sandbox: parsed.permissionMode || s.permissionMode || "",
        visibleCount: parsed.coreCount,
        displayCount: parsed.coreCount + parsed.narrationCount,
        subagentCount: 0,
        activeSubagentCount: 0,
      };
    });

    const filtered = mapped.filter((s) => {
      if (Boolean(s.archived) !== archivedView) return false;
      if (!q) return true;
      return `${s.name} ${s.projectName} ${s.cwd} ${s.threadId}`.toLowerCase().includes(q);
    });

    const limit = Math.min(Math.max(Number(args.limit || 40), 1), 100);
    const offset = Math.max(Number(args.offset || 0), 0);
    const pageSessions = filtered.slice(offset, offset + limit);

    const activeUnarchived = mapped.filter((s) => !s.archived);
    const currentThreadId =
      boundThreadIdOverride !== undefined
        ? boundThreadIdOverride
        : (activeUnarchived.find((s) => s.status === "running")?.threadId || activeUnarchived[0]?.threadId || null);

    const activeId = args.threadId || currentThreadId || pageSessions[0]?.threadId || null;
    const activeEntry = mapped.find((s) => s.threadId === activeId) || null;

    let active = null;
    if (activeEntry) {
      const p = activeEntry._parsed;
      active = {
        threadId: activeEntry.threadId,
        contentVersion: p.contentHash,
        meta: {
          threadId: activeEntry.threadId,
          name: activeEntry.name,
          projectName: activeEntry.projectName,
          cwd: activeEntry.cwd,
          model: activeEntry.model,
          effort: activeEntry.effort,
          sandbox: activeEntry.sandbox,
          status: activeEntry.status,
          lastModelSub: activeEntry.lastModelSub,
          visibleCount: p.coreCount,
          displayCount: p.coreCount + p.narrationCount,
          processCount: p.narrationCount + p.toolCount,
          counts: { core: p.coreCount, narration: p.narrationCount, tool: p.toolCount },
          activeTurnFinalized: activeEntry.status !== "running",
          pendingRequestsCount: 0,
        },
        inFlightDraft: "",
        inFlightDraftItemIds: [],
        messages: p.messages,
      };
    }

    const stripInternal = ({ _parsed, ...rest }) => rest;
    const cleanSessions = pageSessions.map(stripInternal);
    const currentObj = mapped.find((s) => s.threadId === currentThreadId);

    const home = {
      currentThreadId,
      bindingGen: 1,
      currentModel: currentObj?.model || null,
      currentEffort: currentObj?.effort || null,
      currentServiceTier: null,
      current: currentObj ? stripInternal(currentObj) : null,
      recent: activeUnarchived
        .filter((s) => s.threadId !== currentThreadId)
        .slice(0, 8)
        .map(stripInternal),
      selection: {
        model: prefs.model || "",
        effort: prefs.effort || "",
        serviceTier: prefs.serviceTier || "",
      },
      defaults: prefs,
    };

    const etag = crypto
      .createHash("sha256")
      .update(
        JSON.stringify([
          daemonInstanceId,
          Boolean(bridge),
          archivedView,
          q,
          activeId,
          active?.contentVersion || "",
          cleanSessions.map((s) => [s.threadId, s.name, s.status, s.archived, s.contentHash]),
          home.selection,
          home.defaults,
        ])
      )
      .digest("hex")
      .slice(0, 24);

    if (args.etag && args.etag === etag) {
      return { unchanged: true, etag, daemonInstanceId };
    }

    return {
      etag,
      daemonInstanceId,
      daemonOnline: Boolean(bridge),
      sessions: cleanSessions,
      activeThreadId: activeId,
      active,
      totalRoots: filtered.length,
      offset,
      nextOffset: offset + cleanSessions.length,
      limit,
      hasPrevRoots: offset > 0,
      hasMoreRoots: offset + cleanSessions.length < filtered.length,
      currentPage: Math.floor(offset / limit) + 1,
      totalPages: Math.max(1, Math.ceil(filtered.length / limit)),
      pageToken: "",
      pageReset: false,
      sessionManagement: { enabled: true },
      archivedView,
      home,
    };
  }

  throw Object.assign(new Error(`未知的面板操作：${name}`), { statusCode: 400 });
}

// --- HTTP Server ---
function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...NO_STORE,
  });
  res.end(body);
}

async function startServer() {
  const port = Number.parseInt(String(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || "0"), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid ANTIGRAVITY_SIDECAR_WEB_PORT");
  }
  const preloadJs = loadPreloadJs();
  getMarkdownItJs();

  const staticRoutes = new Map([
    ["/styles.css", [path.join(__dirname, "styles.css"), "text/css; charset=utf-8"]],
    ["/reply.js", [path.join(__dirname, "reply.js"), "application/javascript; charset=utf-8"]],
    ["/service-tier-ui.js", [path.join(__dirname, "service-tier-ui.js"), "application/javascript; charset=utf-8"]],
    ["/app.js", [path.join(__dirname, "app.js"), "application/javascript; charset=utf-8"]],
    ["/controls.js", [path.join(__dirname, "controls.js"), "application/javascript; charset=utf-8"]],
    ["/view.js", [path.join(__dirname, "view.js"), "application/javascript; charset=utf-8"]],
    ["/transport.js", [path.join(__dirname, "transport.js"), "application/javascript; charset=utf-8"]],
    ["/i18n.js", [path.join(__dirname, "i18n.js"), "application/javascript; charset=utf-8"]],
  ]);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port || 80}`);

    if (req.method === "GET" && url.pathname === "/healthz") {
      return sendJson(res, 200, { ok: true, pid: process.pid });
    }
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...NO_STORE });
      res.end(renderSidecarHtml());
      return;
    }
    if (req.method === "GET" && url.pathname === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", ...NO_STORE });
      res.end(preloadJs);
      return;
    }
    if (req.method === "GET" && url.pathname === "/vendor/markdown-it.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", ...NO_STORE });
      res.end(getMarkdownItJs());
      return;
    }
    if (req.method === "GET" && url.pathname === "/session-name.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", ...NO_STORE });
      res.end(getSessionNameScript());
      return;
    }
    if (req.method === "GET" && staticRoutes.has(url.pathname)) {
      const [filePath, mime] = staticRoutes.get(url.pathname);
      res.writeHead(200, { "Content-Type": mime, ...NO_STORE });
      res.end(fs.readFileSync(filePath, "utf8"));
      return;
    }
    if (req.method === "POST" && url.pathname === "/_sidecar/get-conversation-metadata") {
      return sendJson(res, 200, {});
    }
    if (req.method === "POST" && url.pathname === "/api/tool") {
      let body = "";
      req.on("data", (c) => {
        body += c;
        if (body.length > 512 * 1024) req.destroy();
      });
      req.on("end", async () => {
        try {
          const parsed = body.trim() ? JSON.parse(body) : {};
          const result = await handleTool(parsed);
          sendJson(res, 200, { result });
        } catch (err) {
          sendJson(res, err.statusCode || 500, { isError: true, error: err.message || String(err) });
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE });
    res.end("Not found");
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`[claude-supervisor sidecar] listening on 127.0.0.1:${server.address().port}`);
  });
}

startServer().catch((err) => {
  console.error("[claude-supervisor sidecar] fatal:", err);
  process.exit(1);
});
