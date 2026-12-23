// 精简后性能与运行时自清理检查。
// 用法：node scripts/perf-check.mjs [--iterations 200] [--cycles 30]
// 1) core：大快照（5000 主会话 + 子代理）派生/分类耗时；
// 2) browser：Playwright + 假 React/宿主服务加载真实 .dsh-plugin/client.js，
//    验证入口弹窗、侧栏列表、已读移除、旧存储键清理、DOM/游标回收与卸载清理，
//    并记录 JS 堆与节点数。
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { buildEntries, classifyActiveEntries, doneEntryUnread } from "../src/core.mjs";

const { chromium } = await import("playwright");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
	const index = args.indexOf(name);
	return index >= 0 && args[index + 1] !== undefined ? Number(args[index + 1]) : fallback;
};
const iterations = argValue("--iterations", 200);
const cycles = argValue("--cycles", 30);

// ---- 1. core 大快照基准 ----
function makeLargeSnapshot(sessions) {
	const ids = [];
	const byId = {};
	const completions = new Map();
	const now = Date.now();
	for (let i = 0; i < sessions; i += 1) {
		const id = `s-${i}`;
		ids.push(id);
		const mod = i % 50;
		const row = { id, displayTitle: `会话 ${i}`, updatedAt: now - i * 10, cwd: `/work/w${i % 12}` };
		if (mod < 2) row.running = true;
		else if (mod < 4) row.pendingInteraction = "approval";
		if (i % 30 === 0) {
			row.origin = "subagent";
			row.parentId = `s-${Math.max(0, i - 1)}`;
			row.running = true;
		}
		byId[id] = row;
		if (mod === 10) completions.set(id, { lastTurnEnd: now - i, ackedAt: null, lastTurnEndKind: "completed" });
		if (mod === 12) completions.set(id, { lastTurnEnd: now - i, ackedAt: null, lastTurnEndKind: "error" });
		if (mod === 14) completions.set(id, { lastTurnEnd: now - i, ackedAt: 1, lastTurnEndKind: "completed" });
	}
	const workspaceItems = [];
	for (let w = 0; w < 12; w += 1) {
		const workspaceIds = [];
		for (let i = w; i < sessions; i += 12) workspaceIds.push(`s-${i}`);
		workspaceItems.push({ title: `工作区 ${w}`, path: `/work/w${w}`, sessionIds: workspaceIds });
	}
	return { snapshot: { phase: "ready", ids, byId }, workspaceItems, completions };
}

const large = makeLargeSnapshot(5000);
const readLedger = new Map();
const timings = [];
for (let i = 0; i < 20; i += 1) {
	const entries = buildEntries({ ...large, archivedIds: [], currentId: "s-3" });
	classifyActiveEntries(entries, readLedger);
}
for (let i = 0; i < iterations; i += 1) {
	const started = performance.now();
	const entries = buildEntries({ ...large, archivedIds: [], currentId: "s-3" });
	for (const entry of entries) {
		if (entry.kind === "awaiting" && (entry.waitClass === "done" || entry.waitClass === "error")) {
			entry.unread = doneEntryUnread(entry, readLedger.get(entry.id));
		}
	}
	classifyActiveEntries(entries, readLedger);
	timings.push(performance.now() - started);
}
timings.sort((a, b) => a - b);
const avg = timings.reduce((sum, value) => sum + value, 0) / timings.length;
const p95 = timings[Math.min(timings.length - 1, Math.floor(timings.length * 0.95))];
console.log(`${JSON.stringify({ phase: "core", sessions: 5000, iterations, avgMs: Number(avg.toFixed(3)), p95Ms: Number(p95.toFixed(3)) })}`);
assert.ok(p95 < 20, `5000 会话派生 p95 应保持在毫秒级（实际 ${p95.toFixed(3)}ms）`);

// ---- 2. 浏览器运行时检查 ----
const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>dsh-live-sessions perf harness</title>
<style>
:root { --dsw-alias-bg-layer-2: #1b1f27; --dsw-alias-label-primary: #e8ebf2; --dsw-alias-label-secondary: #b8bfce; --dsw-alias-label-tertiary: #8c95a6; --dsw-alias-border-l2: #343b47; --dsw-alias-interactive-bg-hover: #252b36; --dsw-alias-state-business-primary: #65a0ff; --dsw-alias-bg-mask-2: #080a0e; --dsw-alias-bg-mask-drop: 0 18px 48px rgba(0,0,0,.45); --dsw-radius-md: 8px; }
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { background: #0f1115; color: #e8ebf2; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
.app { display: flex; height: 100vh; }
.sidebar { width: 248px; padding: 12px 8px; background: #151920; border-right: 1px solid #262c36; display: flex; flex-direction: column; gap: 12px; }
.brand { padding: 4px 10px 8px; font-size: 12px; font-weight: 700; letter-spacing: .08em; color: #8c95a6; }
nav.panelList { display: flex; flex-direction: column; gap: 2px; }
.panel-row { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 10px; border: 0; border-radius: 8px; background: transparent; color: #cfd5e2; font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.panel-row:hover { background: #222834; }
.panel-icon { width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; flex: none; color: #9aa4b6; }
.side-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.side-caption { margin: 14px 10px 4px; font-size: 11px; font-weight: 600; letter-spacing: .06em; color: #778195; }
.workspace-row { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-radius: 8px; font-size: 13px; color: #c3cad8; }
.workspace-row.active { background: #222834; color: #f0f3f8; }
.ws-badge { width: 18px; height: 18px; border-radius: 6px; background: #38455b; display: inline-flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 700; color: #bcd0f7; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; background: #11151b; }
.main-head { display: flex; align-items: center; gap: 10px; height: 52px; padding: 0 22px; border-bottom: 1px solid #232a34; color: #aab3c4; font-size: 13px; }
.main-head .dot { width: 8px; height: 8px; border-radius: 50%; background: #3fbf7f; }
.conversation { max-width: 760px; width: 100%; margin: 0 auto; padding: 28px 24px; display: flex; flex-direction: column; gap: 18px; }
.msg { display: flex; gap: 12px; align-items: flex-start; }
.avatar { width: 28px; height: 28px; border-radius: 8px; background: #2d3a52; color: #aac6ff; display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 700; flex: none; }
.bubble { background: #1a2029; border: 1px solid #29323e; border-radius: 12px; padding: 12px 14px; font-size: 13px; line-height: 1.65; color: #cbd2df; }
.bubble.user { background: #202b3d; border-color: #31415a; color: #e4ecfb; }
.composer { margin: 0 auto 22px; width: min(760px, calc(100% - 48px)); border: 1px solid #2b3442; border-radius: 14px; background: #171c24; padding: 12px 14px; color: #778195; font-size: 13px; }
.hidden { display: none !important; }
</style>
<script>
window.__ModuleLoader__ = { load(mod) { window.__module = mod; } };
window.__es = [];
window.__fetchCalls = [];
class FakeEventSource {
  constructor(url) { this.url = url; this.readyState = 1; this.listeners = {}; this.closed = false; window.__es.push(this); }
  addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); }
  emit(type, data) { for (const fn of (this.listeners[type] || [])) fn({ data: data }); }
  close() { if (!this.closed) { this.closed = true; window.__esClosed = (window.__esClosed || 0) + 1; } this.readyState = 2; }
}
window.EventSource = FakeEventSource;
window.fetch = async (url, options) => { window.__fetchCalls.push({ url: String(url), method: (options && options.method) || "GET" }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
window.__ReactRuntime = (() => {
  const buckets = new Set();
  function normalizeChildren(children) {
    const out = [];
    const push = (value) => {
      if (Array.isArray(value)) { for (const item of value) push(item); return; }
      if (value === null || value === undefined || typeof value === "boolean") return;
      out.push(value);
    };
    push(children);
    return out;
  }
  function setRef(ref, el) { if (typeof ref === "function") ref(el); else if (ref && typeof ref === "object") ref.current = el; }
  function setProp(el, key, value) {
    if (key === "children" || key === "key" || key === "ref") return;
    if (key === "checked" || key === "disabled") { el[key] = Boolean(value); el.toggleAttribute(key, Boolean(value)); return; }
    if (key === "className") { el.className = value || ""; return; }
    if (value === undefined || value === null || value === false) { el.removeAttribute(key); return; }
    if (value === true) { el.setAttribute(key, ""); return; }
    el.setAttribute(key, String(value));
  }
  function bindHandler(el, key, value) {
    if (typeof value !== "function" || !key.startsWith("on")) return;
    const eventName = key.slice(2).toLowerCase();
    const handlers = el.__handlers || (el.__handlers = {});
    if (handlers[key]) el.removeEventListener(eventName, handlers[key]);
    handlers[key] = value;
    el.addEventListener(eventName, value);
  }
  function unbindHandler(el, key) {
    if (!key.startsWith("on")) return;
    const handlers = el.__handlers || {};
    if (handlers[key]) el.removeEventListener(key.slice(2).toLowerCase(), handlers[key]);
    delete handlers[key];
  }
  function createDom(node, pending) {
    if (typeof node === "string" || typeof node === "number") return document.createTextNode(String(node));
    const el = document.createElement(node.type);
    const props = node.props || {};
    for (const key of Object.keys(props)) {
      if (key === "ref") setRef(props[key], el);
      else if (key.startsWith("on") && typeof props[key] === "function") bindHandler(el, key, props[key]);
      else setProp(el, key, props[key]);
    }
    for (const child of normalizeChildren(node.children)) el.append(createDom(child, pending));
    el.__props = props;
    el.__nodeType = node.type;
    return el;
  }
  function patchDom(el, node) {
    if (typeof node === "string" || typeof node === "number") { if (el.nodeValue !== String(node)) el.nodeValue = String(node); return; }
    const prev = el.__props || {};
    const props = node.props || {};
    for (const key of Object.keys(prev)) {
      if (key === "children" || key === "key" || key === "ref" || key in props) continue;
      if (key.startsWith("on")) unbindHandler(el, key); else setProp(el, key, undefined);
    }
    for (const key of Object.keys(props)) {
      if (key === "ref" || key === "children" || key === "key") continue;
      if (prev[key] === props[key]) continue;
      if (key.startsWith("on")) bindHandler(el, key, props[key]); else setProp(el, key, props[key]);
    }
    el.__props = props;
    const kids = normalizeChildren(node.children);
    const current = Array.from(el.childNodes);
    const sameShape = current.length === kids.length && kids.every((child, index) => {
      const c = current[index];
      if (typeof child === "string" || typeof child === "number") return c && c.nodeType === 3;
      return c && c.__nodeType === child.type;
    });
    if (!sameShape) { el.replaceChildren(...kids.map((child) => createDom(child, []))); return; }
    kids.forEach((child, index) => patchDom(current[index], child));
  }
  function renderBucket(bucket) {
    bucket.scheduled = false;
    if (bucket.disposed) return;
    bucket.hookIndex = 0;
    bucket.pending = [];
    React._current = bucket;
    const tree = bucket.Component();
    patchDom(bucket.root, tree);
    const effects = bucket.pending;
    bucket.pending = [];
    for (const effect of effects) effect();
  }
  function scheduleRender(bucket) {
    if (bucket.scheduled || bucket.disposed) return;
    bucket.scheduled = true;
    requestAnimationFrame(() => renderBucket(bucket));
  }
  const React = {
    _current: null,
    createElement(type, props, ...children) { return { type: type, props: props || {}, children: children }; },
    useRef(initial) { const b = React._current; const i = b.hookIndex++; if (!(i in b.refs)) b.refs[i] = { current: initial }; return b.refs[i]; },
    useEffect(fn, deps) {
      const b = React._current; const i = b.hookIndex++; const prev = b.effects[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((dep, j) => !Object.is(dep, prev.deps[j]));
      if (!changed) return;
      b.pending.push(() => { if (prev && prev.cleanup) prev.cleanup(); const record = prev || { deps: null, cleanup: null }; record.deps = deps; record.cleanup = fn(); b.effects[i] = record; });
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const b = React._current; const i = b.hookIndex++; let slot = b.stores[i];
      if (!slot) {
        slot = b.stores[i] = { value: undefined, unsubscribe: null };
        b.pending.push(() => {
          slot.unsubscribe = subscribe(() => {
            const next = getSnapshot();
            if (Object.is(next, slot.value)) return;
            slot.value = next;
            scheduleRender(b);
          });
          b.cleanups.push(() => { try { if (slot.unsubscribe) slot.unsubscribe(); } catch (e) {} });
        });
      }
      const value = getSnapshot();
      slot.value = value;
      return value;
    },
  };
  function mount(Component, container) {
    const bucket = { Component: Component, root: null, hookIndex: 0, refs: {}, effects: {}, stores: {}, pending: [], cleanups: [], scheduled: false, disposed: false, container: container };
    React._current = bucket;
    const tree = bucket.Component();
    bucket.root = createDom(tree, bucket.pending);
    bucket.root.__props = tree.props || {};
    container.replaceChildren(bucket.root);
    const effects = bucket.pending;
    bucket.pending = [];
    for (const effect of effects) effect();
    buckets.add(bucket);
    return { unmount() { bucket.disposed = true; for (const record of Object.values(bucket.effects)) { try { if (record && record.cleanup) record.cleanup(); } catch (e) {} } for (const cleanup of bucket.cleanups) { try { cleanup(); } catch (e) {} } container.replaceChildren(); buckets.delete(bucket); } };
  }
  return { React: React, mount: mount };
})();
</script></head>
<body><div class="app">
  <aside class="sidebar">
    <div class="brand">DEEPSEEK HARNESS</div>
    <nav class="panelList" aria-label="面板">
      <button type="button" class="panel-row" id="row-plugins"><span class="panel-icon">◈</span><span class="side-label">插件</span></button>
      <button type="button" class="panel-row" id="row-activity"><span class="panel-icon"></span><span class="side-label">活动会话</span></button>
      <button type="button" class="panel-row" id="row-schedule"><span class="panel-icon">◷</span><span class="side-label">自动化任务</span></button>
    </nav>
    <div>
      <div class="side-caption">工作区</div>
      <div class="workspace-row active"><span class="ws-badge">A</span><span class="side-label">产品迭代 / dsh-live-sessions</span></div>
      <div class="workspace-row"><span class="ws-badge">B</span><span class="side-label">测试与发布</span></div>
    </div>
  </aside>
  <main class="main">
    <div class="main-head"><span class="dot"></span><span>实现侧栏执行列表</span><span style="color:#657083">· 产品迭代 / dsh-live-sessions</span></div>
    <div class="conversation">
      <div class="msg"><div class="avatar">你</div><div class="bubble user">把侧栏入口和「正在执行」会话列表保留下来，其余功能都移除，并把长期运行时留下的无用状态清理掉。</div></div>
      <div class="msg"><div class="avatar">AI</div><div class="bubble">已按两项保留功能精简客户端与宿主：角标入口继续汇总运行中、需要交互与已完成会话；左侧栏内嵌列表紧随「自动化任务」行，状态点用呼吸动效区分运行、等待与未读。</div></div>
      <div class="msg"><div class="avatar">你</div><div class="bubble">完成后做一次性能检查，并截两张图放到 README。</div></div>
    </div>
    <div class="composer">给 DeepSeek 发送消息…</div>
  </main>
</div>
<div id="settings-host" class="hidden" aria-hidden="true"></div>
<script>
window.__harness = (() => {
  const now = Date.now();
  const sessionsStore = { snapshot: { phase: "ready", ids: [], byId: {} }, listeners: new Set() };
  const workspacesStore = { snapshot: { phase: "ready", items: [], archivedSessionIds: [] }, listeners: new Set() };
  const statusStore = { snapshot: new Map(), listeners: new Set() };
  const jobsStore = { snapshot: { rows: {}, observed: {} }, listeners: new Set(), watched: new Set(), stopCalls: 0 };
  const opened = [];
  const hostClicks = [];
  let statusMap = new Map();
  function session(id, title, extra) { return Object.assign({ id: id, displayTitle: title, updatedAt: now, cwd: "/work/alpha" }, extra || {}); }
  const initialRows = [
    session("run-1", "实现侧栏执行列表", { running: true, updatedAt: now, cwd: "/work/alpha", retainedBy: { mainView: 1 } }),
    session("run-2", "整理性能报告", { running: true, updatedAt: now - 1200, cwd: "/work/beta" }),
    session("wait-1", "等待确认发布", { updatedAt: now - 1800, cwd: "/work/alpha" }),
    session("done-1", "已完成代码审查", { updatedAt: now - 2400, cwd: "/work/alpha" }),
    session("done-2", "生成变更日志", { updatedAt: now - 3000, cwd: "/work/beta" }),
    session("err-1", "测试运行失败", { updatedAt: now - 3600, cwd: "/work/alpha" }),
    session("idle-1", "空闲会话", { updatedAt: now - 4200, cwd: "/work/beta" }),
  ];
  const initialAcks = {
    "done-1": { lastTurnEnd: now - 2400, lastTurnEndKind: "completed", lastTurnEndError: null, ackedAt: null },
    "done-2": { lastTurnEnd: now - 3000, lastTurnEndKind: "completed", lastTurnEndError: null, ackedAt: null },
    "err-1": { lastTurnEnd: now - 3600, lastTurnEndKind: "error", lastTurnEndError: "测试断言失败", ackedAt: null },
  };
  function setSessions(rows) {
    const ids = rows.map((r) => r.id); const byId = {};
    for (const row of rows) byId[row.id] = row;
    sessionsStore.snapshot = { phase: "ready", ids: ids, byId: byId };
    for (const fn of [...sessionsStore.listeners]) fn();
  }
  function setWorkspaces(items, archived) { workspacesStore.snapshot = { phase: "ready", items: items, archivedSessionIds: archived || [] }; for (const fn of [...workspacesStore.listeners]) fn(); }
  function setStatus(entries) {
    statusMap = new Map(entries);
    for (const fn of [...statusStore.listeners]) fn();
  }
  function setJobs(rows) {
    jobsStore.snapshot = { rows: rows || {}, observed: {} };
    for (const fn of [...jobsStore.listeners]) fn();
  }
  setSessions(initialRows);
  setWorkspaces([
    { title: "产品迭代 / dsh-live-sessions", path: "/work/alpha", sessionIds: ["run-1", "wait-1", "done-1", "err-1"] },
    { title: "测试与发布", path: "/work/beta", sessionIds: ["run-2", "done-2", "idle-1"] },
  ]);
  setStatus([["wait-1", { pendingInteraction: { kind: "approval" } }]]);
  // 制造一些旧版本遗留的本地存储键，验证启动时清理。
  try {
    localStorage.clear();
    // 旧项目名时代的遗留键：已读游标与入口开关应迁移到新前缀，其余旧键删除。
    localStorage.setItem("dsh-activity-pane:width", "420");
    localStorage.setItem("dsh-activity-pane:dock-enabled", "false");
    localStorage.setItem("dsh-activity-pane:sidebar-entry-enabled", "false");
    localStorage.setItem("dsh-activity-pane:done-read", JSON.stringify({ "gone-old": 1, "done-1": 1 }));
  } catch (e) {}
  let configSnapshot = { status: "ready", writable: true, value: { sidebarEntryEnabled: true } };
  const configListeners = new Set();
  const configController = {
    getSnapshot: () => configSnapshot,
    subscribe: (fn) => { configListeners.add(fn); return () => configListeners.delete(fn); },
    set: async (field, value) => {
      configSnapshot = { ...configSnapshot, value: { ...(configSnapshot.value || {}), [field]: value } };
      for (const fn of [...configListeners]) fn();
      return true;
    },
  };
  function updateConfig(snapshot) {
    configSnapshot = snapshot;
    for (const fn of [...configListeners]) fn();
  }
  const services = {
    sessions: { list: { getSnapshot: () => sessionsStore.snapshot, subscribe: (fn) => { sessionsStore.listeners.add(fn); return () => sessionsStore.listeners.delete(fn); } } },
    workspaces: { list: { getSnapshot: () => workspacesStore.snapshot, subscribe: (fn) => { workspacesStore.listeners.add(fn); return () => workspacesStore.listeners.delete(fn); } } },
    uiSession: { sessionStatus: { getSnapshot: () => statusMap, subscribe: (fn) => { statusStore.listeners.add(fn); return () => statusStore.listeners.delete(fn); } } },
    jobs: {
      state: {
        getSnapshot: () => jobsStore.snapshot,
        subscribe: (fn) => { jobsStore.listeners.add(fn); return () => jobsStore.listeners.delete(fn); },
      },
      watchRows: (sessionId) => {
        const id = String(sessionId);
        jobsStore.watched.add(id);
        let stopped = false;
        return () => {
          if (stopped) return;
          stopped = true;
          jobsStore.stopCalls += 1;
          jobsStore.watched.delete(id);
        };
      },
    },
    uiWorkspace: { openSession: (id) => { opened.push(String(id)); } },
    configForms: { get: (namespace) => (namespace === "dsh-live-sessions" ? configController : null) },
    slots: {
      inject: (name, callback) => { return callback(); },
      register: (meta, Component) => {
        if (meta.name === "plugins.bundle.config") {
          const host = document.getElementById("settings-host");
          const mount = window.__ReactRuntime.mount(Component, host);
          return () => mount.unmount();
        }
        const row = document.getElementById("row-activity");
        row.dataset.panelId = meta.id;
        row.setAttribute("aria-label", meta.label);
        const mount = window.__ReactRuntime.mount(Component, row.querySelector(".panel-icon"));
        window.__activityMounted = mount;
        return () => mount.unmount();
      },
    },
  };
  document.querySelector(".panelList").addEventListener("click", (event) => { const row = event.target.closest(".panel-row"); hostClicks.push(row ? row.id : ""); });
  function emitAcks(records, mode) {
    const source = [...window.__es].reverse().find((item) => !item.closed);
    if (!source) return false;
    if (mode === "patch") source.emit("patch", JSON.stringify({ upserts: records }));
    else source.emit("state", JSON.stringify(records));
    return true;
  }
  function start() {
    const mod = window.__module.factory((id) => { if (id === "react") return window.__ReactRuntime.React; throw new Error("unsupported require " + id); });
    window.__moduleExports = mod;
    window.__activityCleanup = mod.apply({ get: (name) => services[name] || null });
    emitAcks(initialAcks, "state");
    return mod.name;
  }
  function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
  return { start: start, services: services, emitAcks: emitAcks, setStatus: setStatus, setWorkspaces: setWorkspaces, setSessions: setSessions, setJobs: setJobs, jobWatchedIds: () => [...jobsStore.watched], jobListenerCount: () => jobsStore.listeners.size, jobStopCalls: () => jobsStore.stopCalls, updateConfig: updateConfig, configController: configController, configListeners: configListeners, wait: wait, opened: opened, hostClicks: hostClicks, initialRows: initialRows, initialAcks: initialAcks, now: now };
})();
</script>
</body></html>`;

const bundle = await readFile(join(root, ".dsh-plugin/client.js"), "utf8");
const pageServer = http.createServer((req, res) => {
	if (req.url === "/") {
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end(PAGE_HTML);
		return;
	}
	res.writeHead(404);
	res.end("not found");
});
await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;
const browser = await chromium.launch({ headless: true, args: ["--enable-precise-memory-info"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const consoleErrors = [];
page.on("pageerror", (error) => consoleErrors.push(String(error)));
await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
await page.addScriptTag({ content: bundle });
const applyStarted = performance.now();
await page.evaluate(() => window.__harness.start());
await page.waitForFunction(() => document.querySelectorAll(".dap-side-run-item").length === 6, null, { timeout: 5000 });
const initialRenderMs = performance.now() - applyStarted;

// 旧存储键清理、初始列表与入口 DOM
const initial = await page.evaluate(() => ({
	sideItems: [...document.querySelectorAll(".dap-side-run-item")].map((el) => ({ name: el.querySelector(".dap-side-run-name")?.textContent, meta: el.querySelector(".dap-side-run-meta")?.textContent, tone: el.dataset.tone, read: el.dataset.read })),
	sideParentNext: document.querySelector(".dap-side-run")?.previousElementSibling?.id,
	glyphExists: Boolean(document.querySelector(".dap-badge-glyph")),
	staleKeys: Object.keys(localStorage).filter((key) => (key.startsWith("dsh-live-sessions:") || key.startsWith("dsh-activity-pane:")) && key !== "dsh-live-sessions:done-read" && key !== "dsh-live-sessions:sidebar-entry-enabled"),
	legacyKeys: Object.keys(localStorage).filter((key) => key.startsWith("dsh-activity-pane:")),
	entryStorage: localStorage.getItem("dsh-live-sessions:sidebar-entry-enabled"),
	settingsCard: Boolean(document.querySelector('#settings-host .dap-settings-card [data-pane-setting="sidebarEntryEnabled"]')),
	settingsChecked: document.querySelector('#settings-host [data-pane-setting="sidebarEntryEnabled"]')?.checked === true,
	ledger: JSON.parse(localStorage.getItem("dsh-live-sessions:done-read") || "{}"),
}));
assert.equal(initial.glyphExists, true, "侧栏应注册活动会话入口 glyph");
assert.equal(initial.sideItems.length, 6, "初始列表应包含 2 运行中 + 1 等待 + 2 完成未读 + 1 出错未读");
assert.deepEqual(initial.sideItems.map((item) => item.tone), ["running", "running", "blocked", "done", "done", "error"]);
assert.equal(initial.sideItems[0].read, "false");
assert.equal(initial.sideItems.some((item) => item.name === "空闲会话"), false);
assert.equal(initial.sideParentNext, "row-schedule", "内嵌列表应紧随自动化任务行");
assert.deepEqual(initial.staleKeys, [], "启动时应清理旧版与失效的新前缀 localStorage 键");
assert.deepEqual(initial.legacyKeys, [], "旧项目名 localStorage 键应迁移后移除");
assert.equal(initial.entryStorage, "false", "旧项目名的活动会话入口兜底值应迁移到新键");
assert.equal(initial.settingsCard, true, "宿主插件页应注册活动会话入口开关卡片");
assert.equal(initial.settingsChecked, true, "宿主配置为 true 时开关应勾选，并优先于本地兜底值");
assert.equal(Object.hasOwn(initial.ledger, "gone-old"), false, "失效会话的已读游标应在首轮清理");

// 点击入口行：宿主导航不触发，弹窗打开并显示三组。
await page.click(".dap-badge-glyph");
await page.waitForFunction(() => !document.querySelector(".dap-modal-backdrop")?.hidden);
await page.waitForTimeout(60);
const modalOpen = await page.evaluate(() => ({
	groups: [...document.querySelectorAll(".dap-modal-group")].map((group) => ({ tone: group.dataset.tone, count: group.querySelectorAll(".dap-modal-item").length, title: group.querySelector(".dap-modal-group-title")?.textContent })),
	hostClicks: window.__harness.hostClicks.slice(),
}));
assert.equal(modalOpen.groups.length, 3);
assert.deepEqual(modalOpen.groups.map((group) => group.count), [2, 1, 2]);
assert.deepEqual(modalOpen.hostClicks, [], "点击入口 glyph 不应触达宿主行导航");

// 弹窗点完成条：关闭弹窗、跳转目标、写游标，并从侧栏列表移除该条。
await page.click('.dap-modal-item[data-tone="completed"]');
await page.waitForFunction(() => document.querySelector(".dap-modal-backdrop")?.hidden === true);
await page.waitForFunction(() => document.querySelectorAll(".dap-side-run-item").length === 5, null, { timeout: 5000 });
const afterRead = await page.evaluate(() => ({
	opened: window.__harness.opened.slice(),
	names: [...document.querySelectorAll(".dap-side-run-name")].map((el) => el.textContent),
	ledger: JSON.parse(localStorage.getItem("dsh-live-sessions:done-read") || "{}"),
	modalItemsWhenClosed: document.querySelectorAll(".dap-modal-item").length,
}));
assert.equal(afterRead.opened.length, 1, "点击完成条目应调用宿主 openSession");
assert.equal(afterRead.names.includes("已完成代码审查"), false, "已完成条目点击后应从执行列表移除");
assert.equal(afterRead.names.length, 5);
assert.equal(afterRead.modalItemsWhenClosed, 0, "弹窗关闭后应释放动态条目节点");

// 全部已读：重新打开弹窗（还有 done-2 未读），点全部已读，完成条从侧栏列表消失但弹窗仍显示已读。
await page.click(".dap-badge-glyph");
await page.waitForFunction(() => !document.querySelector(".dap-modal-backdrop")?.hidden);
await page.waitForFunction(() => document.querySelector(".dap-read-all")?.hidden === false);
await page.click(".dap-read-all");
await page.waitForFunction(() => document.querySelectorAll(".dap-modal-item[data-unread]").length === 0, null, { timeout: 5000 });
await page.waitForFunction(() => document.querySelectorAll(".dap-side-run-item").length === 4, null, { timeout: 5000 });
const allRead = await page.evaluate(() => ({
	modalCompleted: [...document.querySelectorAll('.dap-modal-group[data-tone="completed"] .dap-modal-item')].map((el) => el.textContent),
	sideNames: [...document.querySelectorAll(".dap-side-run-name")].map((el) => el.textContent),
}));
assert.equal(allRead.sideNames.some((name) => name.includes("生成变更日志") || name.includes("已完成代码审查")), false, "全部已读后已完成条目不再留在执行列表");
assert.ok(allRead.modalCompleted.length >= 1, "弹窗仍保留已完成条目（全部已读不等于移入历史）");

// 当前会话聚焦自动已读：新增一条未读完成 done-3，切为当前会话后保留为已读灰点，切走才移除。
await page.evaluate(() => {
	const rows = window.__harness.initialRows.map((row) => Object.assign({}, row, { retainedBy: { mainView: row.id === "run-1" ? 1 : 0 } }));
	const stamp = window.__harness.now - 500;
	rows.push({ id: "done-3", displayTitle: "自动已读测试", updatedAt: stamp, cwd: "/work/beta", retainedBy: { mainView: 0 } });
	window.__harness.emitAcks({ "done-3": { lastTurnEnd: stamp, lastTurnEndKind: "completed", ackedAt: null } }, "patch");
	window.__harness.setSessions(rows);
});
await page.waitForFunction(() => [...document.querySelectorAll(".dap-side-run-item")].some((el) => el.querySelector(".dap-side-run-name")?.textContent === "自动已读测试" && el.dataset.read === "false"), null, { timeout: 5000 });
await page.evaluate(() => {
	const stamp = window.__harness.now - 500;
	const rows = window.__harness.initialRows.map((row) => Object.assign({}, row, { retainedBy: { mainView: 0 } }));
	rows.push({ id: "done-3", displayTitle: "自动已读测试", updatedAt: stamp, cwd: "/work/beta", retainedBy: { mainView: 1 } });
	window.__harness.setSessions(rows);
});
await page.waitForFunction(() => [...document.querySelectorAll(".dap-side-run-item")].some((el) => el.querySelector(".dap-side-run-name")?.textContent === "自动已读测试" && el.dataset.read === "true"), null, { timeout: 5000 });
const autoRead = await page.evaluate(() => [...document.querySelectorAll(".dap-side-run-item")].map((el) => ({ name: el.querySelector(".dap-side-run-name")?.textContent, tone: el.dataset.tone, read: el.dataset.read })));
assert.ok(autoRead.some((item) => item.name === "自动已读测试" && item.read === "true"), "当前会话聚焦时应自动已读完成条并保留为已读灰点");
await page.evaluate(() => {
	const stamp = window.__harness.now - 500;
	const rows = window.__harness.initialRows.map((row) => Object.assign({}, row, { retainedBy: { mainView: row.id === "run-1" ? 1 : 0 } }));
	rows.push({ id: "done-3", displayTitle: "自动已读测试", updatedAt: stamp, cwd: "/work/beta", retainedBy: { mainView: 0 } });
	window.__harness.setSessions(rows);
});
await page.waitForFunction(() => ![...document.querySelectorAll(".dap-side-run-name")].some((el) => el.textContent === "自动已读测试"), null, { timeout: 5000 });

// 全部移入历史：确认写回后完成组被清空，并产生对应 POST /ack 调用。
await page.waitForFunction(() => document.querySelector(".dap-done-all")?.hidden === false, null, { timeout: 5000 });
await page.click(".dap-done-all");
await page.waitForFunction(() => document.querySelectorAll('.dap-modal-group[data-tone="completed"] .dap-modal-item').length === 0, null, { timeout: 5000 });
const ackAll = await page.evaluate(() => ({
	ackPosts: window.__fetchCalls.filter((call) => call.url.endsWith("/ack") && call.method === "POST").length,
	completedItems: document.querySelectorAll('.dap-modal-group[data-tone="completed"] .dap-modal-item').length,
}));
assert.ok(ackAll.ackPosts >= 3, "全部移入历史应对每个完成条目写回 ack");
assert.equal(ackAll.completedItems, 0, "确认写回后已完成组应从弹窗清空");

// 活动会话入口开关：插件页卡片写宿主配置，关闭仅撤掉入口并收弹窗，内嵌列表不受影响。
await page.evaluate(() => document.querySelector('#settings-host [data-pane-setting="sidebarEntryEnabled"]').click());
await page.waitForFunction(() => !document.querySelector(".dap-badge-glyph") && document.querySelector(".dap-modal-backdrop")?.hidden === true, null, { timeout: 5000 });
const hiddenBySwitch = await page.evaluate(() => ({
	glyph: document.querySelectorAll(".dap-badge-glyph").length,
	modalHidden: document.querySelector(".dap-modal-backdrop")?.hidden === true,
	modalItems: document.querySelectorAll(".dap-modal-item").length,
	sideItems: document.querySelectorAll(".dap-side-run-item").length,
	sideParentNext: document.querySelector(".dap-side-run")?.previousElementSibling?.id,
	checked: document.querySelector('#settings-host [data-pane-setting="sidebarEntryEnabled"]')?.checked === false,
}));
assert.deepEqual(hiddenBySwitch, { glyph: 0, modalHidden: true, modalItems: 0, sideItems: 4, sideParentNext: "row-schedule", checked: true });
await page.evaluate(() => document.querySelector('#settings-host [data-pane-setting="sidebarEntryEnabled"]').click());
await page.waitForFunction(() => Boolean(document.querySelector(".dap-badge-glyph")) && document.querySelector('#settings-host [data-pane-setting="sidebarEntryEnabled"]')?.checked === true, null, { timeout: 5000 });
const shownAgain = await page.evaluate(() => ({
	glyph: document.querySelectorAll(".dap-badge-glyph").length,
	sideItems: document.querySelectorAll(".dap-side-run-item").length,
	sideParentNext: document.querySelector(".dap-side-run")?.previousElementSibling?.id,
}));
assert.deepEqual(shownAgain, { glyph: 1, sideItems: 4, sideParentNext: "row-schedule" }, "重新打开开关应恢复入口且列表保持原位");

// 配置源不可用/无布尔值时应回落 localStorage 兜底值。
await page.evaluate(() => {
	localStorage.setItem("dsh-live-sessions:sidebar-entry-enabled", "false");
	window.__harness.updateConfig({ status: "unavailable", writable: false, value: null });
});
await page.waitForFunction(() => !document.querySelector(".dap-badge-glyph"), null, { timeout: 5000 });
assert.equal(await page.evaluate(() => document.querySelectorAll(".dap-side-run-item").length), 4, "兜底隐藏入口时内嵌列表仍保留");
await page.evaluate(() => {
	localStorage.setItem("dsh-live-sessions:sidebar-entry-enabled", "true");
	window.__harness.updateConfig({ status: "unavailable", writable: false, value: null });
});
await page.waitForFunction(() => Boolean(document.querySelector(".dap-badge-glyph")), null, { timeout: 5000 });
await page.evaluate(() => window.__harness.updateConfig({ status: "ready", writable: true, value: { sidebarEntryEnabled: true } }));
await page.click(".dap-badge-glyph");
await page.waitForFunction(() => document.querySelector(".dap-modal-backdrop")?.hidden === false, null, { timeout: 5000 });

// 自清理与长期运行模拟：保持弹窗打开，连续多轮替换为全新会话（每轮产生被移除的会话），
// 验证动态节点、侧栏节点、已读游标与旧 SSE 连接不随轮数累积。
const beforeCycles = await page.evaluate(() => ({
	nodes: document.querySelectorAll("*").length,
	heap: performance.memory ? performance.memory.usedJSHeapSize : null,
}));
await page.evaluate(async (rounds) => {
	for (let round = 0; round < rounds; round += 1) {
		const base = Date.now() - round;
		const rows = [];
		const acks = {};
		for (let i = 0; i < 12; i += 1) {
			const id = "cycle-" + round + "-" + i;
			const row = { id: id, displayTitle: "周期 " + round + " 会话 " + i, updatedAt: base - i, cwd: i % 2 ? "/work/alpha" : "/work/beta", retainedBy: { mainView: i === 0 ? 1 : 0 } };
			if (i < 3) row.running = true;
			if (i === 3) row.pendingInteraction = "approval";
			rows.push(row);
			if (i === 4 || i === 5) acks[id] = { lastTurnEnd: base - i, lastTurnEndKind: "completed", ackedAt: null };
			if (i === 6) acks[id] = { lastTurnEnd: base - i, lastTurnEndKind: "error", ackedAt: null };
		}
		window.__harness.setStatus(rows.filter((row) => row.pendingInteraction).map((row) => [row.id, { pendingInteraction: { kind: "approval" } }]));
		window.__harness.emitAcks(acks, "state");
		window.__harness.setSessions(rows);
		await window.__harness.wait(175);
	}
	// 最后一轮保留 8 个未读/运行条目，等待一轮渲染落稳
	await window.__harness.wait(220);
}, cycles);
const afterCycles = await page.evaluate(() => ({
	nodes: document.querySelectorAll("*").length,
	heap: performance.memory ? performance.memory.usedJSHeapSize : null,
	sideItems: document.querySelectorAll(".dap-side-run-item").length,
	modalItems: document.querySelectorAll(".dap-modal-item").length,
	ledger: JSON.parse(localStorage.getItem("dsh-live-sessions:done-read") || "{}"),
	esCount: window.__es.length,
	esClosed: window.__esClosed || 0,
}));
assert.ok(afterCycles.sideItems >= 1 && afterCycles.sideItems <= 8, `侧栏条目应只保留当前活动项（实际 ${afterCycles.sideItems}）`);
assert.ok(afterCycles.modalItems <= 8, `弹窗动态条目应随当前快照回收（实际 ${afterCycles.modalItems}）`);
assert.ok(Object.keys(afterCycles.ledger).every((id) => id.startsWith(`cycle-${cycles - 1}-`)), "每轮失效会话的已读游标应被清理，只保留当前会话");
assert.ok(afterCycles.nodes <= beforeCycles.nodes + 160, `DOM 节点数不应随轮数线性增长（前 ${beforeCycles.nodes}，后 ${afterCycles.nodes}）`);
if (beforeCycles.heap !== null && afterCycles.heap !== null) {
	const growthMb = (afterCycles.heap - beforeCycles.heap) / 1048576;
	assert.ok(growthMb < 12, `JS 堆增长应受控（实际 ${growthMb.toFixed(2)}MB）`);
}

// 卸载清理：再次 apply 会先清理旧实例；验证节点、样式、事件连接与全局清理入口被回收。
const cleanupResult = await page.evaluate(() => {
	const before = { nodes: document.querySelectorAll("*").length, esClosed: window.__esClosed || 0, jobWatchers: window.__harness.jobWatchedIds().length };
	window.__activityCleanup();
	const afterCleanup = {
		nodes: document.querySelectorAll("*").length,
		sideRun: document.querySelectorAll(".dap-side-run").length,
		modal: document.querySelectorAll(".dap-modal-backdrop").length,
	style: Boolean(document.getElementById("dsh-live-sessions-style")),
		esClosed: window.__esClosed || 0,
		documentKey: Boolean(document.__dshLiveSessionsCleanup),
		globalKey: Boolean(window.__dshLiveSessionsCleanup),
		legacyDocumentKey: Boolean(document.__dshActivityPaneCleanup),
		legacyGlobalKey: Boolean(window.__dshActivityPaneCleanup),
		glyphAfterCleanup: document.querySelectorAll(".dap-badge-glyph").length,
		settingsCardAfterCleanup: document.querySelectorAll("#settings-host .dap-settings-card").length,
		configListenersAfterCleanup: window.__harness.configListeners.size,
		jobWatchersAfterCleanup: window.__harness.jobWatchedIds().length,
		jobListenersAfterCleanup: window.__harness.jobListenerCount(),
	};
	return { before, afterCleanup };
});
assert.equal(cleanupResult.afterCleanup.sideRun, 0, "卸载后应移除内嵌列表");
assert.equal(cleanupResult.afterCleanup.modal, 0, "卸载后应移除弹窗");
assert.equal(cleanupResult.afterCleanup.style, false, "卸载后应移除注入样式");
assert.ok(cleanupResult.afterCleanup.esClosed > cleanupResult.before.esClosed, "卸载后应关闭 ack SSE 连接");
assert.equal(cleanupResult.afterCleanup.documentKey, false);
assert.equal(cleanupResult.afterCleanup.globalKey, false);
assert.equal(cleanupResult.afterCleanup.legacyDocumentKey, false);
assert.equal(cleanupResult.afterCleanup.legacyGlobalKey, false);
assert.equal(cleanupResult.afterCleanup.glyphAfterCleanup, 0, "卸载后应解除 slots 注册并卸载角标组件");
assert.equal(cleanupResult.afterCleanup.settingsCardAfterCleanup, 0, "卸载后应注销插件页设置卡片");
assert.equal(cleanupResult.afterCleanup.configListenersAfterCleanup, 0, "卸载后应解除宿主配置订阅");
assert.equal(cleanupResult.afterCleanup.jobWatchersAfterCleanup, 0, "卸载后应停止全部后台任务 roster 订阅");
assert.equal(cleanupResult.afterCleanup.jobListenersAfterCleanup, 0, "卸载后应解除 jobs.state 订阅");
assert.ok(cleanupResult.before.jobWatchers > 0, "运行期应按会话维护 jobs.watchRows 订阅");
assert.equal(consoleErrors.length, 0, `页面不应出现未捕获异常：${consoleErrors.join(" | ")}`);

// ---- 后台任务与活动子代理：主会话保持运行中/子代理待交互，收尾后才进入终态 ----
const bgPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const bgErrors = [];
bgPage.on("pageerror", (error) => bgErrors.push(String(error)));
await bgPage.goto(pageUrl, { waitUntil: "domcontentloaded" });
await bgPage.addScriptTag({ content: bundle });
await bgPage.evaluate(() => window.__harness.start());
await bgPage.waitForFunction(() => Boolean(document.querySelector(".dap-badge-glyph")), null, { timeout: 5000 });
await bgPage.evaluate(() => {
	const now = window.__harness.now;
	const rows = [
		{ id: "bg-main", displayTitle: "后台收尾", updatedAt: now - 10, cwd: "/work/alpha" },
		{ id: "bg-err", displayTitle: "错误后收尾", updatedAt: now - 20, cwd: "/work/beta" },
		{ id: "sub-wait", displayTitle: "子代理等待交互", updatedAt: now - 30, cwd: "/work/alpha" },
		{ id: "sub-wait-child", displayTitle: "提问子代理", origin: "subagent", parentId: "sub-wait", updatedAt: now - 31, cwd: "/work/alpha" },
		{ id: "sub-run", displayTitle: "子代理运行中", updatedAt: now - 40, cwd: "/work/beta" },
		{ id: "sub-run-child", displayTitle: "运行子代理", origin: "subagent", parentId: "sub-run", running: false, updatedAt: now - 41, cwd: "/work/beta" },
		{ id: "sub-job", displayTitle: "子代理后台任务", updatedAt: now - 50, cwd: "/work/alpha" },
		{ id: "sub-job-child", displayTitle: "持有任务子代理", origin: "subagent", parentId: "sub-job", updatedAt: now - 51, cwd: "/work/alpha" },
		{ id: "done-main", displayTitle: "正常已完成", updatedAt: now - 60, cwd: "/work/beta" },
		{ id: "archived-bg", displayTitle: "归档后台", updatedAt: now - 70, cwd: "/work/alpha" },
	];
	const acks = {
		"bg-main": { lastTurnEnd: now - 10, lastTurnEndKind: "completed", ackedAt: null },
		"bg-err": { lastTurnEnd: now - 20, lastTurnEndKind: "error", ackedAt: null },
		"sub-wait": { lastTurnEnd: now - 30, lastTurnEndKind: "completed", ackedAt: null },
		"sub-run": { lastTurnEnd: now - 40, lastTurnEndKind: "completed", ackedAt: null },
		"sub-job": { lastTurnEnd: now - 50, lastTurnEndKind: "completed", ackedAt: null },
		"done-main": { lastTurnEnd: now - 60, lastTurnEndKind: "completed", ackedAt: null },
		"archived-bg": { lastTurnEnd: now - 70, lastTurnEndKind: "completed", ackedAt: null },
	};
	window.__harness.setWorkspaces([
		{ title: "后台测试", path: "/work/alpha", sessionIds: ["bg-main", "sub-wait", "sub-wait-child", "sub-job", "sub-job-child", "archived-bg"] },
		{ title: "子代理测试", path: "/work/beta", sessionIds: ["bg-err", "sub-run", "sub-run-child", "done-main"] },
	], ["archived-bg"]);
	window.__harness.setStatus([
		["sub-wait-child", { pendingInteraction: { kind: "question" } }],
		["sub-run-child", { running: true }],
	]);
	window.__harness.emitAcks(acks, "state");
	window.__harness.setSessions(rows);
	window.__harness.setJobs({
		"bg-main": [{ id: "j1", status: "running" }, { id: "j2", status: "stopping" }, { id: "j3", status: "completed" }],
		"bg-err": [{ id: "j4", status: "running" }],
		"sub-job-child": [{ id: "j5", status: "stopping" }],
		"archived-bg": [{ id: "j6", status: "running" }],
	});
});
await bgPage.waitForFunction(() => document.querySelectorAll(".dap-side-run-item").length === 6
	&& [...document.querySelectorAll(".dap-side-run-name")].some((el) => el.textContent === "后台收尾"), null, { timeout: 5000 });
const bgInitial = await bgPage.evaluate(() => ({
	sideItems: [...document.querySelectorAll(".dap-side-run-item")].map((el) => ({
		name: el.querySelector(".dap-side-run-name")?.textContent,
		meta: el.querySelector(".dap-side-run-meta")?.textContent,
		tone: el.dataset.tone,
	})),
	watched: window.__harness.jobWatchedIds().sort(),
	glyphLabel: document.querySelector(".dap-badge-glyph")?.getAttribute("aria-label"),
}));
assert.deepEqual(bgInitial.sideItems.map((item) => item.name), ["后台收尾", "错误后收尾", "子代理运行中", "子代理后台任务", "子代理等待交互", "正常已完成"]);
assert.deepEqual(bgInitial.sideItems.map((item) => item.tone), ["running", "running", "running", "running", "blocked", "done"]);
assert.deepEqual(bgInitial.sideItems.map((item) => item.meta), [
	"后台测试 · 运行中 · 后台任务 2",
	"子代理测试 · 运行中 · 后台任务 1",
	"子代理测试 · 运行中 · 子代理 1",
	"后台测试 · 运行中 · 子代理 1",
	"后台测试 · 子代理待交互",
	"子代理测试 · 未读",
]);
assert.deepEqual(bgInitial.watched, ["bg-err", "bg-main", "done-main", "sub-job", "sub-job-child", "sub-run", "sub-run-child", "sub-wait", "sub-wait-child"], "应订阅非归档主会话与子代理，排除归档");
assert.equal(bgInitial.glyphLabel, "活动会话：运行中 4，需要交互 1，已完成 1（未读 1），点击查看明细");

await bgPage.click(".dap-badge-glyph");
await bgPage.waitForFunction(() => document.querySelector(".dap-modal-backdrop")?.hidden === false, null, { timeout: 5000 });
const bgModal = await bgPage.evaluate(() => Object.fromEntries(
	[...document.querySelectorAll(".dap-modal-group")].map((group) => [
		group.dataset.tone,
		{
			count: group.querySelectorAll(".dap-modal-item").length,
			items: [...group.querySelectorAll(".dap-modal-item")].map((el) => ({
				title: el.querySelector(".dap-modal-item-title")?.textContent,
				state: el.querySelector(".dap-modal-item-state")?.textContent,
				stateHidden: el.querySelector(".dap-modal-item-state")?.hidden,
				unread: el.hasAttribute("data-unread"),
			})),
		},
	]),
));
assert.deepEqual([bgModal.running.count, bgModal.interaction.count, bgModal.completed.count], [4, 1, 1]);
assert.deepEqual(bgModal.running.items.map((item) => [item.title, item.state]), [
	["后台收尾", "后台任务 2"],
	["错误后收尾", "后台任务 1"],
	["子代理运行中", "子代理 1"],
	["子代理后台任务", "子代理 1"],
]);
assert.deepEqual(bgModal.interaction.items.map((item) => [item.title, item.state, item.unread]), [["子代理等待交互", "子代理待交互", false]]);
assert.deepEqual(bgModal.completed.items.map((item) => [item.title, item.state, item.unread]), [["正常已完成", "未读", true]]);
await bgPage.click(".dap-modal-close");
await bgPage.waitForFunction(() => document.querySelector(".dap-modal-backdrop")?.hidden === true, null, { timeout: 5000 });

// 收尾：后台任务 terminated、子代理交互解除并退出运行 -> 主会话按原回合结果进入已完成/出错。
await bgPage.evaluate(() => {
	window.__harness.setStatus([["sub-run-child", { running: false }]]);
	window.__harness.setJobs({
		"bg-main": [{ id: "j1", status: "completed" }, { id: "j2", status: "killed" }],
		"bg-err": [{ id: "j4", status: "failed" }],
	});
});
await bgPage.waitForFunction(() => document.querySelectorAll(".dap-side-run-item").length === 6
	&& [...document.querySelectorAll(".dap-side-run-item")].every((el) => el.dataset.tone === "done" || el.dataset.tone === "error"), null, { timeout: 5000 });
const bgDrained = await bgPage.evaluate(() => ({
	sideItems: [...document.querySelectorAll(".dap-side-run-item")].map((el) => ({
		name: el.querySelector(".dap-side-run-name")?.textContent,
		meta: el.querySelector(".dap-side-run-meta")?.textContent,
		tone: el.dataset.tone,
	})),
	glyphLabel: document.querySelector(".dap-badge-glyph")?.getAttribute("aria-label"),
}));
assert.deepEqual(bgDrained.sideItems.map((item) => item.name), ["后台收尾", "错误后收尾", "子代理等待交互", "子代理运行中", "子代理后台任务", "正常已完成"]);
assert.deepEqual(bgDrained.sideItems.map((item) => item.tone), ["done", "error", "done", "done", "done", "done"]);
assert.equal(bgDrained.sideItems[0].meta, "后台测试 · 未读");
assert.equal(bgDrained.sideItems[1].meta, "子代理测试 · 出错未读");
assert.equal(bgDrained.sideItems[2].meta, "后台测试 · 未读");
assert.equal(bgDrained.glyphLabel, "活动会话：运行中 0，需要交互 0，已完成 5（未读 5），点击查看明细");
const bgCleanupResult = await bgPage.evaluate(() => {
	window.__activityCleanup();
	return { watchers: window.__harness.jobWatchedIds().length, listeners: window.__harness.jobListenerCount() };
});
assert.equal(bgCleanupResult.watchers, 0, "后台场景卸载后应释放全部 jobs.watchRows 订阅");
assert.equal(bgCleanupResult.listeners, 0, "后台场景卸载后应解除 jobs.state 订阅");
assert.equal(bgErrors.length, 0, `后台任务场景不应出现未捕获异常：${bgErrors.join(" | ")}`);
await bgPage.close();

console.log(JSON.stringify({
	phase: "browser",
	viewport: { width: 1440, height: 900 },
	initialRenderMs: Number(initialRenderMs.toFixed(1)),
	cycles,
	beforeCycles,
	afterCycles,
	cleanup: cleanupResult.afterCleanup,
	initialSideItems: initial.sideItems.length,
	modalGroups: modalOpen.groups.map((group) => group.count),
	consoleErrors,
}));

// 用同一套测试页、全新上下文加载真实 client bundle，截取 README 用的两张界面预览。
await mkdir(join(root, "assets/screenshots"), { recursive: true });
const shotPage = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 1 });
await shotPage.goto(pageUrl, { waitUntil: "domcontentloaded" });
await shotPage.evaluate(() => localStorage.clear());
await shotPage.reload({ waitUntil: "domcontentloaded" });
await shotPage.addScriptTag({ content: bundle });
await shotPage.evaluate(() => window.__harness.start());
await shotPage.waitForFunction(() => document.querySelectorAll(".dap-side-run-item").length === 6, null, { timeout: 5000 });
await shotPage.waitForTimeout(350);
await shotPage.screenshot({ path: join(root, "assets/screenshots/sidebar-execution-list.png"), fullPage: false });
await shotPage.click(".dap-badge-glyph");
await shotPage.waitForFunction(() => document.querySelector(".dap-modal-backdrop")?.hidden === false);
await shotPage.waitForTimeout(260);
await shotPage.screenshot({ path: join(root, "assets/screenshots/activity-modal.png"), fullPage: false });
await shotPage.close();
await browser.close();
pageServer.close();
console.log("perf-check: passed");
