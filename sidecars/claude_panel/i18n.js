/**
 * i18n.js — Lightweight Auto / English / Chinese UI localization for Claude Supervisor.
 * Translates both static labels and dynamic DOM updates cleanly without mutating
 * core panel state logic.
 */
(() => {
  const EXACT = new Map([
    ["正在加载会话…", "Loading sessions…"],
    ["正在连接当前对话…", "Connecting to conversation…"],
    ["主页", "Home"],
    ["当前会话", "Current Session"],
    ["跟随默认", "Follow Default"],
    ["已切换同步", "Pending Sync"],
    ["同步自 Claude", "Synced from Claude"],
    ["工作模型", "Model"],
    ["思考强度", "Reasoning Effort"],
    ["修改后将在下一轮生效，全局默认在右上角设置。", "Applies on the next turn. Configure global defaults in Settings."],
    ["当前对话", "Current Conversation"],
    ["待派单", "Ready"],
    ["已绑定", "Bound"],
    ["解除绑定", "Unbind"],
    ["进入", "Open"],
    ["尚未关联 Claude 会话，左侧发送任务后自动绑定", "No Claude session linked yet. Dispatch a task on the left to bind automatically."],
    ["最近监管会话", "Recent Supervised Sessions"],
    ["已归档", "Archived"],
    ["未归档", "Active"],
    ["常规设置", "General Settings"],
    ["全局默认工作模型", "Default Model"],
    ["全局默认思考强度", "Default Effort"],
    ["界面语言", "Language"],
    ["自动（跟随系统）", "Auto (System)"],
    [" 派单后打开 Claude Code 桌面会话", " Open Claude Desktop (Code) after dispatch"],
    ["派单后打开 Claude Code 桌面会话", "Open Claude Desktop (Code) after dispatch"],
    ["检查更新", "Check for Updates"],
    ["查看更新", "View Update"],
    ["监管会话用量", "Supervised Usage"],
    ["近一年每日 Token", "Daily Tokens (Past Year)"],
    ["返回主会话", "Back to Main Session"],
    ["简洁", "Minimal"],
    ["默认", "Default"],
    ["详细", "Detailed"],
    ["暂无监管会话记录", "No supervised sessions yet"],
    ["在对话里让我派 Claude Code 干活后，双方的派单、插队、阶段汇报和验收回复会实时显示在这里。", "Once you dispatch tasks to Claude Code in chat, dispatches, progress updates, and final replies will appear here live."],
    ["执行中", "Running"],
    ["最新消息", "Latest"],
    ["会话", "Sessions"],
    ["重命名", "Rename"],
    ["归档", "Archive"],
    ["恢复", "Restore"],
    ["上一页", "Prev"],
    ["下一页", "Next"],
    ["更新", "Update"],
    ["插件更新", "Plugin Update"],
    ["忽略本版本", "Ignore Version"],
    ["关闭", "Close"],
    ["重命名会话", "Rename Session"],
    ["会话名称", "Session Name"],
    ["核对结果", "Reconcile"],
    ["取消", "Cancel"],
    ["保存", "Save"],
    ["子代理", "Subagent"],
    ["派发任务", "Dispatched"],
    ["继续指令", "Follow-up"],
    ["接管续聊", "Resumed"],
    ["分叉续聊", "Forked"],
    ["过程说明", "Progress"],
    ["最终回复", "Final Reply"],
    ["执行错误", "Error"],
    ["工具输出", "Tool Output"],
    ["工具报错", "Tool Error"],
    ["跟随 Claude", "Follow Claude CLI"],
    ["低 (low)", "Low"],
    ["中等 · 推荐 (medium)", "Medium (Recommended)"],
    ["高 (high)", "High"],
    ["超高 (xhigh)", "Extra High"],
    ["最高 · 5×用量 (max)", "Max (5× usage)"],
    ["Opus 5.6 (最新)", "Opus 5.6 (Latest)"],
    ["Sonnet 5.6 (最新)", "Sonnet 5.6 (Latest)"],
    ["显示更多", "Show more"],
    ["收起", "Collapse"],
    ["今日", "Today"],
    ["本周", "This Week"],
    ["本月", "This Month"],
    ["近一年", "Past Year"],
    ["未指定目录", "No directory"],
    ["已保存", "Saved"],
  ]);

  const ATTR_MAP = new Map([
    ["打开会话树", "Open session tree"],
    ["立即刷新", "Refresh"],
    ["用量统计", "Usage"],
    ["设置", "Settings"],
    ["主页", "Home"],
    ["会话状态", "Session status"],
    ["搜索会话", "Search sessions"],
    ["钉住到右侧", "Pin drawer"],
    ["关闭 (Esc)", "Close (Esc)"],
    ["清空搜索", "Clear search"],
    ["回到最新消息", "Jump to latest"],
    ["过滤项目、会话或子代理…", "Filter projects or sessions…"],
    ["仅显示核心双边对话", "Core messages only"],
    ["核心对话 + 过程说明与计划（不含工具调用）", "Core + progress updates"],
    ["全部展开（含命令、文件改动及其他工具调用）", "Show all including tool calls"],
  ]);

  let currentLang = "auto"; // "auto" | "en" | "zh"

  function effectiveLang() {
    if (currentLang === "en" || currentLang === "zh") return currentLang;
    const nav = String(navigator.language || "").toLowerCase();
    return nav.startsWith("zh") ? "zh" : "en";
  }

  function translateText(str) {
    if (!str || typeof str !== "string") return str;
    if (EXACT.has(str)) return EXACT.get(str);
    const trimmed = str.trim();
    if (EXACT.has(trimmed)) {
      return str.replace(trimmed, EXACT.get(trimmed));
    }
    if (trimmed.startsWith("跟随默认（") && trimmed.endsWith("）")) {
      const inner = trimmed.slice(5, -1);
      return `Follow Default (${EXACT.get(inner) || inner})`;
    }
    if (trimmed.startsWith("工具 · ")) {
      return `Tool · ${trimmed.slice(5)}`;
    }
    if (/^\d+条$/.test(trimmed)) {
      return trimmed.replace("条", " msgs");
    }
    return str;
  }

  function applyToNode(root) {
    if (effectiveLang() !== "en" || !root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parentTag = node.parentElement?.tagName;
      if (parentTag === "SCRIPT" || parentTag === "STYLE" || parentTag === "CODE" || parentTag === "PRE") continue;
      // Skip user/Claude message bodies to avoid altering actual conversation text
      if (node.parentElement?.closest?.(".bubble-body")) continue;
      const next = translateText(node.nodeValue);
      if (next !== node.nodeValue) node.nodeValue = next;
    }
    if (root.querySelectorAll) {
      root.querySelectorAll("[title],[placeholder],[aria-label]").forEach((el) => {
        for (const attr of ["title", "placeholder", "aria-label"]) {
          const val = el.getAttribute(attr);
          if (val && ATTR_MAP.has(val)) el.setAttribute(attr, ATTR_MAP.get(val));
        }
      });
    }
  }

  const observer = new MutationObserver((mutations) => {
    if (effectiveLang() !== "en") return;
    for (const m of mutations) {
      if (m.type === "characterData" && m.target) {
        const parentTag = m.target.parentElement?.tagName;
        if (parentTag !== "CODE" && parentTag !== "PRE" && !m.target.parentElement?.closest?.(".bubble-body")) {
          const next = translateText(m.target.nodeValue);
          if (next !== m.target.nodeValue) m.target.nodeValue = next;
        }
      } else if (m.addedNodes) {
        m.addedNodes.forEach((n) => {
          if (n.nodeType === 1) applyToNode(n);
          else if (n.nodeType === 3 && n.parentElement && !n.parentElement.closest?.(".bubble-body")) {
            const next = translateText(n.nodeValue);
            if (next !== n.nodeValue) n.nodeValue = next;
          }
        });
      }
    }
  });

  async function initLanguageSelector() {
    const sel = document.getElementById("lang-select");
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;

    try {
      const res = await fetcher("/api/tool", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "read_settings", args: {} }),
      });
      const json = await res.json();
      const lang = json?.result?.language || "auto";
      currentLang = lang === "en" || lang === "zh" ? lang : "auto";
    } catch {
      currentLang = "auto";
    }

    if (sel) {
      sel.value = currentLang;
      sel.disabled = false;
      sel.addEventListener("change", async () => {
        const nextLang = sel.value;
        currentLang = nextLang;
        try {
          await fetcher("/api/tool", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "save_settings", args: { patch: { language: nextLang } } }),
          });
        } catch {}
        window.location.reload();
      });
    }

    document.documentElement.lang = effectiveLang() === "en" ? "en" : "zh-CN";
    if (effectiveLang() === "en") {
      applyToNode(document.body);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initLanguageSelector);
  } else {
    initLanguageSelector();
  }
})();
