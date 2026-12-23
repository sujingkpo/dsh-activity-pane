// dsh-live-sessions 浏览器运行时（精简版）。
// 只保留两项功能：
//   1. 宿主左侧栏「活动会话」入口行（三状态角标 + 点击打开的明细弹窗）；
//   2. 左侧栏「自动化任务」行下方的内嵌「正在执行」会话列表。
// 运行时自清理：旧功能遗留样式/节点/本地存储键一次性移除；失效会话的已读游标、
// 待关联记录、列表行节点、弹窗条目节点、失效监听与定时器在数据变化时或卸载时回收。

const name = "dsh-live-sessions";
const inject = ["sessions", "workspaces", "uiSession", "jobs", "uiWorkspace"];

const LEGACY_STORAGE_PREFIX = "dsh-activity-pane:";
const LEGACY_DONE_READ_STORAGE_KEY = `${LEGACY_STORAGE_PREFIX}done-read`;
const LEGACY_SIDEBAR_ENTRY_STORAGE_KEY = `${LEGACY_STORAGE_PREFIX}sidebar-entry-enabled`;
const INSTANCE_KEY = "__dshLiveSessionsCleanup";
const LEGACY_INSTANCE_KEY = "__dshActivityPaneCleanup";
const STYLE_ID = "dsh-live-sessions-style";
const LEGACY_STYLE_ID = "dsh-activity-pane-style";
const PANE_API_BASE = "/dsh-live-sessions/api";
const DONE_READ_STORAGE_KEY = "dsh-live-sessions:done-read";
const SIDEBAR_ENTRY_STORAGE_KEY = "dsh-live-sessions:sidebar-entry-enabled";
const SIDEBAR_ENTRY_DEFAULT = true;
const PANE_SETTINGS_SLOT = "plugins.bundle.config";
const SETTINGS_NAMESPACE = "dsh-live-sessions";
const BADGE_PANEL_ID = "dsh-live-sessions";
const BADGE_ROW_ORDER = 5;
const BADGE_MODAL_GROUPS = [
	["running", "运行中"],
	["interaction", "需要交互"],
	["completed", "已完成"],
];
const SCHEDULE_PANEL_LABELS = new Set([
	"自动化任务",
	"Automation tasks",
	"自動化タスク",
	"Tareas de automatización",
	"Tâches d’automatisation",
	"Automatisierungsaufgaben",
	"Задачи автоматизации",
	"Tarefas de automação",
]);
const SYNC_MIN_INTERVAL_MS = 150;
const MAINTENANCE_INTERVAL_MS = 15_000;
const LINKED_READ_PENDING_MS = 60_000;
const BADGE_HIT_MS = 3300;
const BADGE_ALERT_HIT_MS = 2900;
const LEGACY_SELECTOR = [
	"[data-dsh-activity-pane]",
	".dap-toggle",
	".dap-backdrop",
	".dap-move-ghost",
	".dap-inprompt",
	".dap-side-run",
	".dap-modal-backdrop",
	`#${STYLE_ID}`,
	`#${LEGACY_STYLE_ID}`,
].join(", ");

/** 插件设置页开关卡片的内联样式（宿主插件页不提供外来组件样式类）。 */
const SETTINGS_CSS = `
.dap-settings-card { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24)); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, transparent); }
.dap-settings-card-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, inherit); }
.dap-settings-card-row { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--dsw-alias-label-primary, inherit); cursor: pointer; }
.dap-settings-card-row input { margin: 0; }
.dap-settings-card-note { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-tertiary, rgba(128, 128, 128, 0.9)); }
`;

const CSS = `
/* ---- 宿主侧栏三状态角标入口行 ---- */
.dap-badge-glyph {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  width: 18px;
  height: 18px;
}
.dap-badge-glyph i {
  width: 4px;
  height: 4px;
  border-radius: 999px;
  background: currentColor;
  opacity: 0.28;
}
.dap-badge-glyph i[data-on="true"] { opacity: 1; }
.dap-badge-glyph i[data-tone="running"][data-on="true"] { background: #65a0ff; }
.dap-badge-glyph i[data-tone="interaction"][data-on="true"] { background: #d8a12a; }
.dap-badge-glyph i[data-tone="completed"][data-on="true"] { background: #3fbf7f; }
.dap-badge-glyph[data-badge-awaiting] { color: #ffca4a; }
.dap-badge-glyph[data-badge-awaiting] i[data-on="true"] { animation: dap-badge-await-chase 1.5s ease-in-out infinite; }
.dap-badge-glyph[data-badge-awaiting] i:nth-child(1) { animation-delay: 0s; }
.dap-badge-glyph[data-badge-awaiting] i:nth-child(2) { animation-delay: 0.18s; }
.dap-badge-glyph[data-badge-awaiting] i:nth-child(3) { animation-delay: 0.36s; }
@keyframes dap-badge-await-chase {
  0%, 100% { transform: scale(1); filter: brightness(1); }
  40% { transform: scale(1.9); filter: brightness(2.4); }
}
.dap-badge-glyph[data-badge-unread] i[data-tone="completed"] { animation: dap-badge-done-breathe 2.4s ease-in-out infinite; }
@keyframes dap-badge-done-breathe {
  0%, 100% { transform: scale(1.2); filter: brightness(1.15); }
  50% { transform: scale(1.7); filter: brightness(2.1); }
}
.dap-badge-glyph[data-badge-awaiting] i[data-tone="completed"][data-on="true"] { animation: dap-badge-await-chase 1.5s ease-in-out 0.36s infinite; }
.dap-badge-glyph[data-badge-awaiting][data-badge-unread] i[data-tone="completed"] { box-shadow: 0 0 4px 1.5px rgba(63, 191, 127, 0.75); }
@media (prefers-reduced-motion: reduce) {
  .dap-badge-glyph[data-badge-awaiting] i,
  .dap-badge-glyph[data-badge-unread] i[data-tone="completed"] { animation: none; }
  .dap-badge-glyph[data-badge-unread] i[data-tone="completed"] { transform: scale(1.45); filter: brightness(1.62); }
}
.dap-badge-glyph[data-badge-hit] { animation: dap-badge-hop 0.75s cubic-bezier(0.28, 0.84, 0.42, 1) 4; }
@keyframes dap-badge-hop {
  0%, 100% { transform: translateY(0) scale(1, 1); }
  22% { transform: translateY(-3px) scale(0.9, 1.18); }
  46% { transform: translateY(0) scale(1.18, 0.88); }
  64% { transform: translateY(-1.2px) scale(0.96, 1.08); }
}
.dap-badge-glyph[data-badge-hit][data-badge-alert] { animation: dap-badge-hop-alert 0.65s cubic-bezier(0.28, 0.84, 0.42, 1) 4; color: #ffca4a; }
@keyframes dap-badge-hop-alert {
  0%, 100% { transform: translateY(0) scale(1, 1); filter: brightness(1); }
  24% { transform: translateY(-4px) scale(0.86, 1.26); filter: brightness(2.6); }
  48% { transform: translateY(0) scale(1.26, 0.84); filter: brightness(1.3); }
  68% { transform: translateY(-1.6px) scale(0.94, 1.12); filter: brightness(1.9); }
}
.dap-badge-glyph[data-badge-hit] i[data-tone] { animation: none; }

/* ---- 三状态角标弹窗 ---- */
.dap-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: color-mix(in srgb, var(--dsw-alias-bg-mask-2, #0b0d12) 78%, transparent);
  backdrop-filter: blur(3px);
  animation: dap-modal-in 0.14s ease-out;
}
.dap-modal-backdrop[hidden] { display: none; }
@keyframes dap-modal-in { from { opacity: 0; } to { opacity: 1; } }
.dap-modal {
  display: flex;
  flex-direction: column;
  width: min(600px, 100%);
  max-height: min(76vh, 640px);
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  color: var(--dsw-alias-label-primary, #0f1115);
  box-shadow: var(--dsw-alias-bg-mask-drop, 0 18px 48px rgba(0, 0, 0, 0.28));
  overflow: hidden;
  animation: dap-modal-rise 0.16s cubic-bezier(0.2, 0.8, 0.3, 1);
}
@keyframes dap-modal-rise {
  from { opacity: 0; transform: translateY(8px) scale(0.985); }
  to { opacity: 1; transform: none; }
}
@media (prefers-reduced-motion: reduce) {
  .dap-modal-backdrop, .dap-modal { animation: none; }
}
.dap-modal-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 13px 12px 11px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent));
}
.dap-modal-title { flex: 1; font-size: 13px; font-weight: 700; letter-spacing: 0.02em; }
.dap-modal-close {
  display: flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; padding: 0;
  border: 0; border-radius: 8px;
  background: none; color: inherit; cursor: pointer;
  transition: background-color 0.12s ease-out;
}
.dap-modal-close:hover, .dap-modal-close:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent));
}
.dap-modal-body { display: flex; flex-direction: column; gap: 16px; padding: 14px 16px 18px; overflow: auto; }
.dap-modal-group { display: flex; flex-direction: column; gap: 4px; }
.dap-modal-group-head {
  display: flex; align-items: center; gap: 7px;
  position: sticky; top: -14px; z-index: 1;
  padding: 6px 0 6px;
  background: var(--dsw-alias-bg-layer-2, #ffffff);
}
.dap-modal-group-title { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 58%, transparent)); }
.dap-modal-group-count {
  min-width: 18px; height: 16px; padding: 0 5px;
  border-radius: 8px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 10px; font-weight: 700; line-height: 1;
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.dap-modal-group-count[data-zero] { opacity: 0.45; }
.dap-modal-group[data-tone="running"] .dap-modal-group-count { color: #2f7ae5; }
.dap-modal-group[data-tone="interaction"] .dap-modal-group-count { color: #b8831a; }
.dap-modal-group[data-tone="completed"] .dap-modal-group-count { color: #2f9e6a; }
.dap-modal-empty { padding: 2px 2px 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 38%, transparent)); }
.dap-modal-group-items { display: flex; flex-direction: column; gap: 4px; }
.dap-modal-group-items[hidden] { display: none; }
.dap-modal-item {
  display: flex; align-items: center; gap: 9px;
  width: 100%; padding: 8px 10px;
  border: 1px solid transparent; border-radius: 8px;
  background: none; color: inherit; font: inherit; font-size: 12px; text-align: left; cursor: pointer;
  transition: background-color 0.12s ease-out, border-color 0.12s ease-out;
}
.dap-modal-item:hover, .dap-modal-item:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 7%, transparent));
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 12%, transparent));
}
.dap-modal-dot { width: 7px; height: 7px; flex: none; border-radius: 50%; background: color-mix(in srgb, currentColor 40%, transparent); }
.dap-modal-item[data-tone="running"] .dap-modal-dot { background: #65a0ff; }
.dap-modal-item[data-tone="interaction"] .dap-modal-dot { background: #d8a12a; }
.dap-modal-item[data-tone="completed"] .dap-modal-dot { background: #3fbf7f; }
.dap-modal-item-text { display: flex; align-items: baseline; gap: 8px; min-width: 0; flex: 1; }
.dap-modal-item-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dap-modal-item-ws { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 48%, transparent)); }
.dap-modal-item-state {
  flex: none; font-size: 10px; line-height: 14px; font-weight: 700;
  border-radius: 999px; padding: 0 6px;
  color: color-mix(in srgb, currentColor 46%, transparent);
}
.dap-modal-item[data-unread] .dap-modal-item-state {
  color: #3fbf7f;
  background: color-mix(in srgb, #3fbf7f 16%, transparent);
}
.dap-modal-item[data-unread] .dap-modal-dot { box-shadow: 0 0 6px color-mix(in srgb, #3fbf7f 80%, transparent); }
.dap-modal-item[data-unread] .dap-modal-item-title { font-weight: 600; }
.dap-modal-item[data-tone="completed"]:not([data-unread]) .dap-modal-item-title { color: color-mix(in srgb, currentColor 62%, transparent); }
.dap-modal-item[data-tone="completed"]:not([data-unread]) .dap-modal-dot {
  background: transparent;
  box-shadow: inset 0 0 0 1.5px color-mix(in srgb, #3fbf7f 50%, transparent);
}
.dap-modal-item-go {
  flex: none; width: 14px; height: 14px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 40%, transparent));
  opacity: 0; transition: opacity 0.12s ease-out;
}
.dap-modal-item:hover .dap-modal-item-go, .dap-modal-item:focus-visible .dap-modal-item-go { opacity: 1; }

/* ---- 弹窗批量动作按钮 ---- */
.dap-read-all {
  margin-left: auto;
  flex: none;
  padding: 1px 8px;
  border: 1px solid color-mix(in srgb, #3fbf7f 42%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, #3fbf7f 12%, transparent);
  color: #3fbf7f;
  font: inherit;
  font-size: 10px;
  font-weight: 600;
  line-height: 14px;
  letter-spacing: 0;
  text-transform: none;
  cursor: pointer;
}
.dap-read-all:hover, .dap-read-all:focus-visible { background: color-mix(in srgb, #3fbf7f 26%, transparent); }
.dap-read-all:focus-visible { outline: 2px solid color-mix(in srgb, #3fbf7f 55%, transparent); outline-offset: 1px; }
.dap-read-all[hidden] { display: none; }
.dap-done-all {
  flex: none;
  padding: 1px 8px;
  border: 1px solid color-mix(in srgb, currentColor 16%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 9%, transparent);
  color: color-mix(in srgb, currentColor 58%, transparent);
  font: inherit;
  font-size: 10px;
  font-weight: 600;
  line-height: 14px;
  letter-spacing: 0;
  text-transform: none;
  cursor: pointer;
}
.dap-done-all:hover, .dap-done-all:focus-visible {
  background: color-mix(in srgb, currentColor 16%, transparent);
  color: color-mix(in srgb, currentColor 82%, transparent);
}
.dap-done-all:focus-visible { outline: 2px solid color-mix(in srgb, currentColor 45%, transparent); outline-offset: 1px; }
.dap-done-all[hidden] { display: none; }
.dap-read-all[hidden] ~ .dap-done-all { margin-left: auto; }

/* ---- 左侧栏内嵌「正在执行」会话列表 ---- */
.dap-side-run {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 2px 0 0;
  padding: 6px 0 0;
  border-top: 1px solid color-mix(in srgb, currentColor 8%, transparent);
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 72%, transparent));
  font-size: 12px;
  user-select: none;
}
.dap-side-run[hidden] { display: none; }
[data-sidebar-collapsed] .dap-side-run { display: none; }
.dap-side-run-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 12px 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 58%, transparent));
}
.dap-side-run-count {
  min-width: 16px;
  padding: 0 5px;
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 10%, transparent);
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.dap-side-run-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dap-side-run-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 6px 12px;
  border: 0;
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dap-side-run-item:hover, .dap-side-run-item:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 9%, transparent));
}
.dap-side-run-item:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #65a0ff);
  outline-offset: -2px;
}
.dap-side-run-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #65a0ff;
}
.dap-side-run-item[data-tone="blocked"] .dap-side-run-dot { background: #d8a12a; }
.dap-side-run-item[data-tone="done"] .dap-side-run-dot { background: #3fbf7f; }
.dap-side-run-item[data-tone="error"] .dap-side-run-dot { background: #e5534b; }
@keyframes dap-side-run-breathe {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.4); }
}
@keyframes dap-side-run-alert {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.5); }
}
@keyframes dap-side-run-unread {
  0%, 100% { transform: scale(1.1); }
  50% { transform: scale(1.6); }
}
.dap-side-run-item[data-tone="running"] .dap-side-run-dot { animation: dap-side-run-breathe 2.2s ease-in-out infinite; }
.dap-side-run-item[data-tone="blocked"] .dap-side-run-dot { animation: dap-side-run-alert 1.2s ease-in-out infinite; }
.dap-side-run-item[data-tone="done"]:not([data-read="true"]) .dap-side-run-dot { animation: dap-side-run-unread 2.4s ease-in-out infinite; }
.dap-side-run-item[data-tone="error"]:not([data-read="true"]) .dap-side-run-dot { animation: dap-side-run-unread 2.4s ease-in-out infinite; }
.dap-side-run-item[data-read="true"] .dap-side-run-dot {
  background: color-mix(in srgb, currentColor 32%, transparent);
  animation: none;
}
@media (prefers-reduced-motion: reduce) {
  .dap-side-run-dot { animation: none !important; }
  .dap-side-run-item[data-tone="done"]:not([data-read="true"]) .dap-side-run-dot,
  .dap-side-run-item[data-tone="error"]:not([data-read="true"]) .dap-side-run-dot { transform: scale(1.25); }
}
.dap-side-run-texts {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1 1 auto;
}
.dap-side-run-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 18px;
}
.dap-side-run-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  line-height: 15px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 55%, transparent));
}
`;

function getSnapshot(service, key) {
	try {
		return service?.[key]?.getSnapshot?.() ?? null;
	} catch {
		return null;
	}
}

/** 读取「已完成」分区的未读游标：sessionId → 已读时的 lastTurnEnd。损坏时按空表处理。 */
function readDoneReadLedger() {
	const map = new Map();
	try {
		const raw = window.localStorage.getItem(DONE_READ_STORAGE_KEY);
		if (raw === null || raw === "") return map;
		const parsed = JSON.parse(raw);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			for (const [id, at] of Object.entries(parsed)) {
				const value = Number(at);
				if (Number.isFinite(value)) map.set(String(id), value);
			}
		}
	} catch {}
	return map;
}

function writeDoneReadLedger(map) {
	try {
		window.localStorage.setItem(DONE_READ_STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
	} catch {}
}

/** 读取布尔型本地配置：只有字面量 "true"/"false" 生效，其余回落缺省值。 */
function readStoredBool(key, fallback) {
	try {
		const raw = window.localStorage.getItem(key);
		if (raw === "true") return true;
		if (raw === "false") return false;
	} catch {}
	return fallback;
}

/** 迁移旧项目名称的本地数据并清理旧版本键：已读游标与入口开关迁移到新键，其余删除。 */
function migrateLegacyStorage() {
	try {
		const storage = window.localStorage;
		const oldLedger = storage.getItem(LEGACY_DONE_READ_STORAGE_KEY);
		if (oldLedger !== null && storage.getItem(DONE_READ_STORAGE_KEY) === null) {
			storage.setItem(DONE_READ_STORAGE_KEY, oldLedger);
		}
		const oldEntry = storage.getItem(LEGACY_SIDEBAR_ENTRY_STORAGE_KEY);
		if (oldEntry !== null && storage.getItem(SIDEBAR_ENTRY_STORAGE_KEY) === null) {
			storage.setItem(SIDEBAR_ENTRY_STORAGE_KEY, oldEntry);
		}
		const stale = [];
		for (let index = 0; index < storage.length; index += 1) {
			const key = storage.key(index);
			if (typeof key === "string" && key.startsWith(LEGACY_STORAGE_PREFIX)) stale.push(key);
		}
		for (const key of stale) storage.removeItem(key);
	} catch {}
}

function apply(ctx) {
	const previousCleanup = document[INSTANCE_KEY]
		?? globalThis[INSTANCE_KEY]
		?? document[LEGACY_INSTANCE_KEY]
		?? globalThis[LEGACY_INSTANCE_KEY]
		?? null;
	if (typeof previousCleanup === "function") {
		try {
			previousCleanup();
		} catch {}
	}
	for (const node of document.querySelectorAll(LEGACY_SELECTOR)) node.remove();
	migrateLegacyStorage();

	const styleEl = document.createElement("style");
	styleEl.id = STYLE_ID;
	styleEl.textContent = CSS;
	document.head.append(styleEl);

	let disposed = false;
	let sessions = null;
	let workspaces = null;
	let uiSession = null;
	let sessionUnsubscribe = null;
	let workspaceUnsubscribe = null;
	let statusService = null;
	let statusUnsubscribe = null;
	let jobs = null;
	let jobsUnsubscribe = null;
	let lastJobsSig = "";
	/** String(sessionId) → watchRows 返回的 stop；随会话列表差集与卸载回收。 */
	const jobWatchById = new Map();

	let syncTimer = null;
	let lastSyncAt = 0;
	let maintenanceTimer = null;

	const completeAcksById = new Map();
	const doneReadById = readDoneReadLedger();
	const doneEntriesById = new Map();
	const sideEntriesById = new Map();
	const linkedReadPending = new Map();
	const sideRunAutoReadIds = new Set();
	let sideRunAutoReadLastCurrentId = null;
	let sideRunAutoReadSeen = false;

	let badgeEntries = { running: [], interaction: [], completed: [] };
	let badgeCounts = { running: 0, interaction: 0, completed: 0, completedUnread: 0 };
	let badgeCountsSig = "";
	const badgeListeners = new Set();
	let badgePanelDisposer = null;
	let badgeHitTimer = null;
	let reactLib = null;
	let configController = null;
	let configUnsubscribe = null;
	let hostConfigValue = null;
	let paneSettingsDisposer = null;

	let badgeModalEl = null;
	let badgeModalGroups = null;
	let badgeModalOpen = false;
	let badgeModalReturnFocus = null;
	let badgeFocusRaf = 0;

	let sideRunEl = null;
	let sideRunCountEl = null;
	let sideRunListEl = null;
	let sideRunSig = "";
	const sideRunItems = new Map();
	let sideRunNavObserver = null;
	let sideRunObservedNav = null;

	let acksSource = null;

	const statusOverlayMemo = createStatusOverlayMemo();
	const onVisibilityResume = () => {
		if (document.visibilityState === "visible") resumePushChannels();
	};
	const onPageShow = (event) => {
		if (event?.persisted === true) resumePushChannels();
	};
	const onOnline = () => resumePushChannels();

	function optionalService(serviceName) {
		try {
			return ctx.get(serviceName, false) ?? null;
		} catch {
			return null;
		}
	}

	function sessionStatusService() {
		const nested = optionalService("uiSession.sessionStatus");
		if (nested) return nested;
		try {
			return uiSession?.sessionStatus ?? null;
		} catch {
			return null;
		}
	}

	function getReact() {
		if (reactLib !== null) return reactLib;
		try {
			reactLib = require("react");
		} catch {
			reactLib = null;
		}
		return reactLib;
	}

	function makeEl(tag, cls) {
		const node = document.createElement(tag);
		if (cls) node.className = cls;
		return node;
	}

	function createInlineIcon({ viewBox, width = 12, height = 12, parts }) {
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.setAttribute("viewBox", viewBox);
		svg.setAttribute("width", String(width));
		svg.setAttribute("height", String(height));
		svg.setAttribute("fill", "none");
		svg.setAttribute("aria-hidden", "true");
		for (const part of parts) {
			const node = document.createElementNS("http://www.w3.org/2000/svg", part.tag ?? "path");
			for (const [name, value] of Object.entries(part.attrs)) node.setAttribute(name, value);
			svg.append(node);
		}
		return svg;
	}

	function createCloseIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			width: 12,
			height: 12,
			parts: [
				{ attrs: { d: "M3.5 3.5l7 7", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" } },
				{ attrs: { d: "M10.5 3.5l-7 7", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" } },
			],
		});
	}

	function createGoIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			width: 14,
			height: 14,
			parts: [
				{ attrs: { d: "M5 3.5 8.5 7 5 10.5", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
			],
		});
	}

	// ---- 调度与渲染 ----

	function deliverSync() {
		syncTimer = null;
		if (disposed) return;
		lastSyncAt = Date.now();
		render();
	}

	/** 渲染合帧 + 节流：短时间内的多次推送合并为一轮，空闲期不产生任何唤醒。 */
	function queueSync() {
		if (disposed || syncTimer !== null) return;
		const wait = Math.max(0, SYNC_MIN_INTERVAL_MS - (Date.now() - lastSyncAt));
		syncTimer = setTimeout(deliverSync, wait);
	}

	function jobsRowsOf() {
		try {
			return jobs?.state?.getSnapshot?.()?.rows ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * jobs 快照对可见结果的最小组签名：只关心 running/stopping 的任务身份与状态。
	 * 输出行（observed）变化不改变签名，避免后台日志流唤醒侧栏渲染。
	 */
	function jobsLiveSignature(rows) {
		if (rows === null || typeof rows !== "object") return "";
		const parts = [];
		for (const id of Object.keys(rows)) {
			const list = rows[id];
			if (!Array.isArray(list)) continue;
			const live = [];
			for (const job of list) {
				if (job === null || typeof job !== "object") continue;
				if (job.status !== "running" && job.status !== "stopping") continue;
				live.push(`${typeof job.id === "string" ? job.id : ""}:${job.status}`);
			}
			if (live.length > 0) parts.push(`${id}=${live.sort().join(",")}`);
		}
		parts.sort();
		return parts.join("|");
	}

	function handleJobsChange() {
		if (disposed) return;
		const sig = jobsLiveSignature(jobsRowsOf());
		if (sig === lastJobsSig) return;
		lastJobsSig = sig;
		queueSync();
	}

	function releaseAllJobWatches() {
		for (const stop of jobWatchById.values()) {
			try {
				stop?.();
			} catch {}
		}
		jobWatchById.clear();
	}

	/** 对当前快照中的会话（含子代理行，排除归档）差集维护 jobs.watchRows，移除/卸载即停订。 */
	function syncJobWatches(snapshot, archivedIds) {
		if (disposed) return;
		if (jobs === null || typeof jobs.watchRows !== "function") {
			releaseAllJobWatches();
			return;
		}
		const byId = snapshot !== null && typeof snapshot === "object" && snapshot.byId !== null && typeof snapshot.byId === "object"
			? snapshot.byId
			: {};
		const archived = new Set((Array.isArray(archivedIds) ? archivedIds : []).map((id) => String(id)));
		const wanted = new Set();
		for (const id of Object.keys(byId)) {
			if (!archived.has(String(id))) wanted.add(String(id));
		}
		for (const [id, stop] of [...jobWatchById]) {
			if (wanted.has(id)) continue;
			jobWatchById.delete(id);
			try {
				stop?.();
			} catch {}
		}
		for (const id of wanted) {
			if (jobWatchById.has(id)) continue;
			try {
				jobWatchById.set(id, jobs.watchRows(id) ?? null);
			} catch {}
		}
	}

	function installServiceSubscriptions() {
		const nextSessions = optionalService("sessions");
		const nextWorkspaces = optionalService("workspaces");
		const nextUiSession = optionalService("uiSession");
		if (nextSessions !== sessions || nextWorkspaces !== workspaces || nextUiSession !== uiSession) {
			sessionUnsubscribe?.();
			workspaceUnsubscribe?.();
			statusUnsubscribe?.();
			releaseAllJobWatches();
			sessionUnsubscribe = null;
			workspaceUnsubscribe = null;
			statusUnsubscribe = null;
			sessions = nextSessions;
			workspaces = nextWorkspaces;
			uiSession = nextUiSession;
			try {
				sessionUnsubscribe = sessions?.list?.subscribe?.(queueSync) ?? null;
			} catch {
				sessionUnsubscribe = null;
			}
			try {
				workspaceUnsubscribe = workspaces?.list?.subscribe?.(queueSync) ?? null;
			} catch {
				workspaceUnsubscribe = null;
			}
			statusService = null;
		}
		const nextStatus = sessionStatusService();
		if (nextStatus !== statusService) {
			statusUnsubscribe?.();
			statusService = nextStatus;
			try {
				statusUnsubscribe = nextStatus?.subscribe?.(queueSync) ?? null;
			} catch {
				statusUnsubscribe = null;
			}
		}
		const nextJobs = optionalService("jobs");
		if (nextJobs !== jobs) {
			jobsUnsubscribe?.();
			jobsUnsubscribe = null;
			releaseAllJobWatches();
			jobs = nextJobs ?? null;
			lastJobsSig = jobsLiveSignature(jobsRowsOf());
			try {
				jobsUnsubscribe = jobs?.state?.subscribe?.(handleJobsChange) ?? null;
			} catch {
				jobsUnsubscribe = null;
			}
			queueSync();
		}
	}

	// ---- 已完成已读游标与跨会话联动 ----

	function advanceDoneReadCursor(sessionId, entry) {
		const id = String(sessionId);
		const rawEntered = entry?.stateAt;
		if (rawEntered === null || rawEntered === undefined) return false;
		const entered = Number(rawEntered);
		if (!Number.isFinite(entered)) return false;
		const current = doneReadById.get(id);
		if (Number.isFinite(current) && current >= entered) return false;
		doneReadById.set(id, entered);
		entry.unread = false;
		return true;
	}

	function markDoneRead(sessionId) {
		const id = String(sessionId);
		const entry = doneEntriesById.get(id) ?? sideEntriesById.get(id) ?? null;
		if (entry === null) return false;
		if (!advanceDoneReadCursor(id, entry)) return false;
		writeDoneReadLedger(doneReadById);
		queueSync();
		return true;
	}

	function markAllDoneRead() {
		let changed = false;
		for (const [id, entry] of doneEntriesById) {
			if (entry.unread !== true) continue;
			if (advanceDoneReadCursor(id, entry)) changed = true;
		}
		if (changed) {
			writeDoneReadLedger(doneReadById);
			queueSync();
		}
	}

	async function ackCompletion(sessionId) {
		const id = String(sessionId);
		const prev = completeAcksById.get(id) ?? null;
		completeAcksById.set(id, { ...prev, lastTurnEnd: prev?.lastTurnEnd ?? null, ackedAt: Date.now() });
		queueSync();
		try {
			const response = await fetch(`${PANE_API_BASE}/ack`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ sessionId: id }),
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
		} catch (error) {
			console.warn(`[dsh-live-sessions] 完成确认写回失败（${id}）:`, error);
			if (prev !== null) completeAcksById.set(id, prev);
			else completeAcksById.delete(id);
			queueSync();
		}
	}

	function ackAllDone() {
		markAllDoneRead();
		for (const id of [...doneEntriesById.keys()]) void ackCompletion(id);
	}

	/** 当前会话已聚焦且存在未读完成/错误条目时，自动推进已读游标；条目保留到下次切换。 */
	function syncWorkspaceReadLink(entries, currentId) {
		const current = currentId !== null && currentId !== undefined ? String(currentId) : "";
		if (current !== "") linkedReadPending.set(current, Date.now());
		if (linkedReadPending.size === 0) return false;
		const byId = new Map();
		for (const entry of entries) {
			if (entry?.id !== undefined && entry?.id !== null) byId.set(String(entry.id), entry);
		}
		let changed = false;
		const now = Date.now();
		for (const [id, seenAt] of [...linkedReadPending]) {
			const entry = byId.get(id) ?? null;
			if (entry === null) {
				if (now - seenAt > LINKED_READ_PENDING_MS) linkedReadPending.delete(id);
				continue;
			}
			linkedReadPending.delete(id);
			if (entry.unread !== true) continue;
			if (advanceDoneReadCursor(id, entry)) {
				changed = true;
				if (id === current && entry.parentId === null) sideRunAutoReadIds.add(id);
			}
		}
		return changed;
	}

	function syncSideRunAutoReadOnSwitch(currentId) {
		const id = currentId !== null && currentId !== undefined ? String(currentId) : null;
		if (!sideRunAutoReadSeen) {
			sideRunAutoReadSeen = true;
			sideRunAutoReadLastCurrentId = id;
			return;
		}
		if (id === sideRunAutoReadLastCurrentId) return;
		sideRunAutoReadLastCurrentId = id;
		for (const keepId of [...sideRunAutoReadIds]) {
			if (keepId !== id) sideRunAutoReadIds.delete(keepId);
		}
	}

	/** 清理不再存在的会话在客户端留下的已读游标、自动已读标记与待关联记录。 */
	function pruneClientState(snapshot) {
		if (listLoadState(snapshot) !== "ready") return;
		const byId = snapshot && typeof snapshot.byId === "object" && snapshot.byId !== null ? snapshot.byId : null;
		if (byId === null) return;
		const live = new Set(Object.keys(byId));
		let changed = false;
		for (const id of [...doneReadById.keys()]) {
			if (live.has(id)) continue;
			doneReadById.delete(id);
			changed = true;
		}
		if (changed) writeDoneReadLedger(doneReadById);
		for (const id of [...sideRunAutoReadIds]) {
			if (!live.has(id)) sideRunAutoReadIds.delete(id);
		}
		const now = Date.now();
		for (const [id, at] of [...linkedReadPending]) {
			if (!live.has(id) || now - at > LINKED_READ_PENDING_MS) linkedReadPending.delete(id);
		}
	}

	// ---- 完成/错误提醒 ack SSE 通道 ----

	function ackRecordFrom(record) {
		const lastTurnEnd = Number(record?.lastTurnEnd);
		if (!(Number.isFinite(lastTurnEnd) && lastTurnEnd > 0)) return null;
		return {
			lastTurnEnd,
			lastTurnEndKind: typeof record?.lastTurnEndKind === "string" ? record.lastTurnEndKind : null,
			lastTurnEndError: typeof record?.lastTurnEndError === "string" ? record.lastTurnEndError : null,
			ackedAt: Number(record?.ackedAt) || null,
		};
	}

	function applyAcksState(raw) {
		if (disposed) return;
		let state = null;
		try {
			state = JSON.parse(raw);
		} catch {
			state = null;
		}
		if (state === null || typeof state !== "object") return;
		completeAcksById.clear();
		for (const [id, record] of Object.entries(state)) {
			const normalized = ackRecordFrom(record);
			if (normalized !== null) completeAcksById.set(String(id), normalized);
		}
		queueSync();
	}

	function applyAcksPatch(raw) {
		if (disposed) return;
		let patch = null;
		try {
			patch = JSON.parse(raw);
		} catch {
			patch = null;
		}
		if (patch === null || typeof patch !== "object") return;
		const upserts = patch.upserts;
		if (upserts === null || typeof upserts !== "object") return;
		for (const [id, record] of Object.entries(upserts)) {
			const normalized = ackRecordFrom(record);
			if (normalized !== null) completeAcksById.set(String(id), normalized);
		}
		queueSync();
	}

	function connectAcksStream() {
		try {
			acksSource?.close();
		} catch {}
		acksSource = null;
		if (disposed || typeof window.EventSource !== "function") return;
		try {
			const source = new window.EventSource(`${PANE_API_BASE}/acks/stream`);
			source.addEventListener("state", (event) => applyAcksState(event.data ?? ""));
			source.addEventListener("patch", (event) => applyAcksPatch(event.data ?? ""));
			acksSource = source;
		} catch {
			acksSource = null;
		}
	}

	function resumePushChannels() {
		if (!disposed) connectAcksStream();
	}

	// ---- 入口行：三状态角标 ----

	function isCurrentRunning(entries) {
		return entries.some((entry) => entry?.isCurrent === true);
	}

	function subscribeBadgeCounts(listener) {
		if (typeof listener !== "function") return () => {};
		badgeListeners.add(listener);
		return () => badgeListeners.delete(listener);
	}

	function notifyBadgeCounts() {
		for (const listener of [...badgeListeners]) {
			try {
				listener();
			} catch {}
		}
	}

	function createStatusBadgeGlyph() {
		return function StatusBadgeGlyph() {
			const react = getReact();
			const glyphRef = react.useRef(null);
			const snapshot = react.useSyncExternalStore(subscribeBadgeCounts, () => badgeCounts, () => badgeCounts);
			react.useEffect(() => {
				const glyph = glyphRef.current;
				const row = glyph === null ? null : glyph.closest("button");
				if (row === null) return undefined;
				const onClick = (event) => {
					event.preventDefault();
					event.stopPropagation();
					setBadgeModalOpen(true);
				};
				row.addEventListener("click", onClick);
				return () => row.removeEventListener("click", onClick);
			}, []);
			const running = snapshot.running;
			const interaction = snapshot.interaction;
			const completed = snapshot.completed;
			const unread = snapshot.completedUnread;
			const label = `活动会话：运行中 ${running}，需要交互 ${interaction}，已完成 ${completed}${unread > 0 ? `（未读 ${unread}）` : ""}，点击查看明细`;
			return react.createElement(
				"span",
				{
					ref: glyphRef,
					className: "dap-badge-glyph",
					"data-badge-awaiting": interaction > 0 ? "true" : undefined,
					"data-badge-unread": unread > 0 ? "true" : undefined,
					role: "img",
					"aria-label": label,
					title: label,
				},
				react.createElement("i", { "data-tone": "running", "data-on": running > 0 ? "true" : "false", "data-count": String(running) }),
				react.createElement("i", { "data-tone": "interaction", "data-on": interaction > 0 ? "true" : "false", "data-count": String(interaction) }),
				react.createElement("i", { "data-tone": "completed", "data-on": unread > 0 ? "true" : "false", "data-count": String(completed) }),
			);
		};
	}

	function connectStatusBadges() {
		if (disposed || badgePanelDisposer !== null || effectiveSidebarEntryEnabled() === false) return;
		const slots = optionalService("slots");
		const react = getReact();
		if (!slots || !react) return;
		try {
			badgePanelDisposer = slots.inject("sidebar.panellist", () => {
				return slots.register({
					name: "sidebar.panellist",
					id: BADGE_PANEL_ID,
					order: BADGE_ROW_ORDER,
					label: "活动会话",
				}, createStatusBadgeGlyph());
			}) ?? null;
		} catch (error) {
			badgePanelDisposer = null;
			console.warn("[dsh-live-sessions] 注册活动会话入口失败:", error);
		}
	}

	// ---- 左侧「活动会话」入口开关：宿主配置 → localStorage → 默认开启 ----

	function effectiveSidebarEntryEnabled() {
		const raw = hostConfigValue?.sidebarEntryEnabled;
		if (typeof raw === "boolean") return raw;
		return readStoredBool(SIDEBAR_ENTRY_STORAGE_KEY, SIDEBAR_ENTRY_DEFAULT);
	}

	function syncHostConfigValue() {
		try {
			hostConfigValue = configController?.getSnapshot?.()?.value ?? null;
		} catch {
			hostConfigValue = null;
		}
	}

	function connectHostConfig() {
		if (disposed || configController !== null) return;
		const controller = optionalService("configForms")?.get?.(SETTINGS_NAMESPACE) ?? null;
		if (controller === null || controller === undefined) return;
		configController = controller;
		syncHostConfigValue();
		try {
			configUnsubscribe = controller.subscribe?.(() => {
				if (disposed) return;
				syncHostConfigValue();
				queueSync();
			}) ?? null;
		} catch {
			configUnsubscribe = null;
			configController = null;
		}
	}

	function createSidebarEntrySettingsCard(react, controller, subscribe, getSnapshot) {
		return function SidebarEntrySettingsCard(props) {
			const snap = react.useSyncExternalStore(subscribe, getSnapshot);
			if (props?.view === "summary") return null;
			const status = snap?.status ?? "loading";
			const loading = status === "loading";
			const unavailable = status === "unavailable";
			const enabled = typeof snap?.value?.sidebarEntryEnabled === "boolean"
				? snap.value.sidebarEntryEnabled
				: SIDEBAR_ENTRY_DEFAULT;
			const writable = snap?.writable !== false;
			const editable = !loading && !unavailable && writable;
			const onChange = () => {
				if (!editable) return;
				const next = !enabled;
				Promise.resolve()
					.then(() => controller.set("sidebarEntryEnabled", next))
					.then((ok) => {
						if (ok === false) console.warn("[dsh-live-sessions] 宿主拒绝了活动会话入口开关写入");
					})
					.catch((error) => console.warn("[dsh-live-sessions] 活动会话入口开关写入失败:", error));
			};
			const note = loading
				? "正在读取宿主配置…"
				: unavailable
					? "宿主未服务本插件命名空间，开关不可用。"
					: writable
						? "关闭后宿主左侧栏不再显示「活动会话」入口行（已打开的明细弹窗一并收起）；内嵌「正在执行」列表不受影响。"
						: "当前配置只读（由 profile 补丁锁定），只能在文件里修改。";
			return react.createElement(
				"section",
				{ className: "dap-settings-card", "data-dap-settings-card": "" },
				react.createElement("style", null, SETTINGS_CSS),
				react.createElement("h3", { className: "dap-settings-card-title" }, "左侧「活动会话」"),
				react.createElement(
					"label",
					{ className: "dap-settings-card-row" },
					react.createElement("input", {
						type: "checkbox",
						checked: enabled,
						disabled: !editable,
						onChange,
						"data-pane-setting": "sidebarEntryEnabled",
					}),
					react.createElement("span", null, "显示左侧「活动会话」入口"),
				),
				react.createElement("p", { className: "dap-settings-card-note" }, note),
			);
		};
	}

	function connectPaneSettingsSlot() {
		if (disposed || paneSettingsDisposer !== null) return;
		const slots = optionalService("slots");
		if (!slots) return;
		const controller = configController;
		if (controller === null || controller === undefined) return;
		const react = getReact();
		if (!react || typeof react.useSyncExternalStore !== "function") return;
		const subscribe = (listener) => {
			try {
				return controller.subscribe?.(listener) ?? (() => {});
			} catch {
				return () => {};
			}
		};
		const getSnapshot = () => {
			try {
				return controller.getSnapshot?.() ?? null;
			} catch {
				return null;
			}
		};
		try {
			paneSettingsDisposer = slots.inject(PANE_SETTINGS_SLOT, () =>
				slots.register(
					{ name: PANE_SETTINGS_SLOT, key: SETTINGS_NAMESPACE },
					createSidebarEntrySettingsCard(react, controller, subscribe, getSnapshot),
				),
			) ?? null;
		} catch (error) {
			paneSettingsDisposer = null;
			console.warn("[dsh-live-sessions] 注册活动会话入口开关卡片失败:", error);
		}
	}

	/** 按生效配置注册或注销宿主侧栏入口行；关闭时收起弹窗，内嵌执行列表保持显示。 */
	function syncSidebarEntryVisibility() {
		if (effectiveSidebarEntryEnabled() === false) {
			if (badgeModalOpen) setBadgeModalOpen(false);
			if (badgePanelDisposer !== null) {
				try {
					badgePanelDisposer();
				} catch {}
				badgePanelDisposer = null;
			}
			return;
		}
		if (badgePanelDisposer === null) connectStatusBadges();
	}

	// ---- 弹窗 ----

	function makeBadgeModalItem(tone) {
		const item = document.createElement("button");
		item.type = "button";
		item.className = "dap-modal-item";
		item.dataset.tone = tone;
		item.append(makeEl("span", "dap-modal-dot"));
		const text = makeEl("span", "dap-modal-item-text");
		const title = makeEl("span", "dap-modal-item-title");
		const ws = makeEl("span", "dap-modal-item-ws");
		ws.hidden = true;
		const state = makeEl("span", "dap-modal-item-state");
		state.hidden = true;
		text.append(title, ws, state);
		const go = makeEl("span", "dap-modal-item-go");
		go.append(createGoIcon());
		item.append(text, go);
		return { el: item, title, ws, state };
	}

	function clearBadgeModalItems() {
		if (badgeModalGroups === null) return;
		for (const rec of badgeModalGroups.values()) {
			rec.items.replaceChildren();
			rec.byId.clear();
		}
	}

	function ensureBadgeModal() {
		if (badgeModalEl !== null && badgeModalEl.isConnected) return badgeModalEl;
		const backdrop = makeEl("div", "dap-modal-backdrop");
		backdrop.hidden = true;
		const dialog = makeEl("div", "dap-modal");
		dialog.setAttribute("role", "dialog");
		dialog.setAttribute("aria-modal", "true");
		dialog.setAttribute("aria-label", "活动会话");
		const head = makeEl("div", "dap-modal-head");
		const title = makeEl("div", "dap-modal-title");
		title.textContent = "活动会话";
		const close = document.createElement("button");
		close.type = "button";
		close.className = "dap-modal-close";
		close.setAttribute("aria-label", "关闭");
		close.title = "关闭";
		close.append(createCloseIcon());
		head.append(title, close);
		const body = makeEl("div", "dap-modal-body");
		const groups = new Map();
		for (const [tone, label] of BADGE_MODAL_GROUPS) {
			const group = makeEl("div", "dap-modal-group");
			group.dataset.tone = tone;
			const groupHead = makeEl("div", "dap-modal-group-head");
			const groupTitle = makeEl("span", "dap-modal-group-title");
			groupTitle.textContent = label;
			const count = makeEl("span", "dap-modal-group-count");
			const readAll = tone === "completed" ? makeEl("button", "dap-read-all") : null;
			if (readAll !== null) {
				readAll.type = "button";
				readAll.textContent = "全部已读";
				readAll.hidden = true;
				readAll.addEventListener("click", (event) => {
					event.preventDefault();
					event.stopPropagation();
					markAllDoneRead();
				});
			}
			const doneAll = tone === "completed" ? makeEl("button", "dap-done-all") : null;
			if (doneAll !== null) {
				doneAll.type = "button";
				doneAll.textContent = "全部移入历史";
				doneAll.hidden = true;
				doneAll.addEventListener("click", (event) => {
					event.preventDefault();
					event.stopPropagation();
					ackAllDone();
				});
			}
			const empty = makeEl("div", "dap-modal-empty");
			empty.textContent = "暂无";
			empty.hidden = true;
			const items = makeEl("div", "dap-modal-group-items");
			items.hidden = true;
			groupHead.append(groupTitle, count);
			if (readAll !== null) groupHead.append(readAll);
			if (doneAll !== null) groupHead.append(doneAll);
			group.append(groupHead, empty, items);
			groups.set(tone, { count, empty, items, readAll, doneAll, byId: new Map() });
			body.append(group);
		}
		dialog.append(head, body);
		backdrop.append(dialog);
		document.body.append(backdrop);
		badgeModalEl = backdrop;
		badgeModalGroups = groups;
		close.addEventListener("click", () => setBadgeModalOpen(false));
		backdrop.addEventListener("pointerdown", (event) => {
			if (event.target === backdrop) setBadgeModalOpen(false);
		});
		return backdrop;
	}

	function renderBadgeModal() {
		const groups = badgeModalGroups;
		if (groups === null) return;
		for (const [tone] of BADGE_MODAL_GROUPS) {
			const entries = badgeEntries[tone] ?? [];
			const rec = groups.get(tone);
			if (rec === undefined) continue;
			const countText = String(entries.length);
			if (rec.count.textContent !== countText) rec.count.textContent = countText;
			rec.count.toggleAttribute("data-zero", entries.length === 0);
			rec.empty.hidden = entries.length > 0;
			rec.items.hidden = entries.length === 0;
			if (rec.readAll !== null) {
				const unreadCount = entries.filter((entry) => entry.unread === true).length;
				const labelText = `全部标记为已读（${unreadCount}）`;
				rec.readAll.hidden = unreadCount === 0;
				if (rec.readAll.getAttribute("aria-label") !== labelText) rec.readAll.setAttribute("aria-label", labelText);
				if (rec.readAll.title !== labelText) rec.readAll.title = labelText;
			}
			if (rec.doneAll !== null) {
				const labelText = `全部标记为已读并移入历史（${entries.length}）`;
				rec.doneAll.hidden = entries.length === 0;
				if (rec.doneAll.getAttribute("aria-label") !== labelText) rec.doneAll.setAttribute("aria-label", labelText);
				if (rec.doneAll.title !== labelText) rec.doneAll.title = labelText;
			}
			const live = new Set(entries.map((entry) => String(entry.id)));
			for (const [key, item] of rec.byId) {
				if (live.has(key)) continue;
				item.el.remove();
				rec.byId.delete(key);
			}
			entries.forEach((entry, index) => {
				const key = String(entry.id);
				let item = rec.byId.get(key);
				if (item === undefined) {
					item = makeBadgeModalItem(tone);
					rec.byId.set(key, item);
					item.el.addEventListener("click", () => {
						setBadgeModalOpen(false);
						openSessionFromBadge(key);
					});
				}
				const titleText = entry.title ?? key;
				if (item.title.textContent !== titleText) item.title.textContent = titleText;
				const wsText = entry.workspaceTitle ?? "";
				if (item.ws.textContent !== wsText) item.ws.textContent = wsText;
				item.ws.hidden = wsText === "";
				let stateText = "";
				if (tone === "completed") {
					stateText = entry.unread === true ? "未读" : "已读";
					item.el.toggleAttribute("data-unread", entry.unread === true);
				} else {
					item.el.removeAttribute("data-unread");
					if (tone === "interaction" && entry.pendingKind === "subagent") stateText = "子代理待交互";
					else if (tone === "running") stateText = activeBackgroundText(entry);
				}
				if (item.state.textContent !== stateText) item.state.textContent = stateText;
				item.state.hidden = stateText === "";
				const ref = rec.items.children[index] ?? null;
				if (ref !== item.el) rec.items.insertBefore(item.el, ref);
			});
		}
	}

	function onBadgeModalKeydown(event) {
		if (!badgeModalOpen) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			setBadgeModalOpen(false);
			return;
		}
		if (event.key !== "Tab" || badgeModalEl === null) return;
		const focusables = [...badgeModalEl.querySelectorAll("button")].filter((el) => !el.disabled && el.offsetParent !== null);
		if (focusables.length === 0) return;
		const first = focusables[0];
		const last = focusables[focusables.length - 1];
		const active = document.activeElement;
		if (event.shiftKey && (active === first || !badgeModalEl.contains(active))) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && (active === last || !badgeModalEl.contains(active))) {
			event.preventDefault();
			first.focus();
		}
	}

	function setBadgeModalOpen(open) {
		if (open === badgeModalOpen) {
			if (open) {
				ensureBadgeModal();
				renderBadgeModal();
			}
			return;
		}
		if (open) {
			const el = ensureBadgeModal();
			badgeModalOpen = true;
			el.hidden = false;
			document.addEventListener("keydown", onBadgeModalKeydown, true);
			badgeModalReturnFocus = document.activeElement;
			renderBadgeModal();
			if (badgeFocusRaf !== 0) cancelAnimationFrame(badgeFocusRaf);
			badgeFocusRaf = requestAnimationFrame(() => {
				badgeFocusRaf = 0;
				if (!badgeModalOpen || badgeModalEl === null) return;
				badgeModalEl.querySelector(".dap-modal-close")?.focus();
			});
			return;
		}
		badgeModalOpen = false;
		document.removeEventListener("keydown", onBadgeModalKeydown, true);
		if (badgeFocusRaf !== 0) {
			cancelAnimationFrame(badgeFocusRaf);
			badgeFocusRaf = 0;
		}
		if (badgeModalEl !== null) badgeModalEl.hidden = true;
		// 关闭即释放动态条目节点（组成员骨架保留，下次打开按最新快照重建条目）。
		clearBadgeModalItems();
		const back = badgeModalReturnFocus;
		badgeModalReturnFocus = null;
		if (back !== null && back !== undefined && back.isConnected === true) back.focus?.();
	}

	function openSessionFromBadge(sessionId) {
		const id = String(sessionId ?? "");
		if (id === "") return false;
		markDoneRead(id);
		return openSession(optionalService("uiWorkspace"), id);
	}

	// ---- 左侧栏内嵌「正在执行」列表 ----

	/** 面板行是否匹配「自动化任务」：优先看 aria-label（避免图标文本干扰），无则看 textContent。 */
	function isScheduleRow(button) {
		const aria = button.getAttribute("aria-label");
		const sources = aria !== null && aria.trim() !== "" ? [aria] : [button.textContent ?? ""];
		for (const source of sources) {
			const label = source.trim();
			if (SCHEDULE_PANEL_LABELS.has(label)) return true;
			for (const known of SCHEDULE_PANEL_LABELS) {
				if (label.includes(known)) return true;
			}
		}
		return false;
	}

	function findSidebarNav() {
		const glyph = document.querySelector(".dap-badge-glyph");
		const viaGlyph = glyph?.closest?.("nav") ?? null;
		if (viaGlyph !== null) return viaGlyph;
		for (const nav of document.querySelectorAll("nav")) {
			for (const button of nav.querySelectorAll("button")) {
				if (isScheduleRow(button)) return nav;
			}
		}
		return null;
	}

	function findScheduleRow(nav) {
		for (const button of nav.querySelectorAll("button")) {
			if (isScheduleRow(button)) return button;
		}
		return null;
	}

	function observeSideRunNav(nav) {
		if (sideRunObservedNav === nav) return;
		sideRunNavObserver?.disconnect();
		sideRunObservedNav = nav;
		if (nav === null) {
			sideRunNavObserver = null;
			return;
		}
		try {
			sideRunNavObserver = new MutationObserver(() => {
				if (!disposed) queueSync();
			});
			sideRunNavObserver.observe(nav, { childList: true });
		} catch {
			sideRunNavObserver = null;
		}
	}

	function ensureSideRunSection() {
		if (sideRunEl !== null) return sideRunEl;
		const section = document.createElement("section");
		section.className = "dap-side-run";
		section.setAttribute("aria-label", "正在执行的会话");
		const head = document.createElement("div");
		head.className = "dap-side-run-head";
		const title = document.createElement("span");
		title.className = "dap-side-run-title";
		title.textContent = "正在执行";
		const count = document.createElement("span");
		count.className = "dap-side-run-count";
		head.append(title, count);
		const list = document.createElement("div");
		list.className = "dap-side-run-list";
		section.append(head, list);
		sideRunEl = section;
		sideRunCountEl = count;
		sideRunListEl = list;
		return section;
	}

	function placeSideRunSection(nav, section) {
		const scheduleButton = findScheduleRow(nav);
		const scheduleAnchor = scheduleButton?.parentElement ?? scheduleButton;
		if (scheduleAnchor !== null && scheduleAnchor !== undefined && scheduleAnchor.parentElement === nav) {
			if (section.parentElement !== nav || section.previousElementSibling !== scheduleAnchor) {
				nav.insertBefore(section, scheduleAnchor.nextSibling);
			}
			return;
		}
		const badgeButton = nav.querySelector(".dap-badge-glyph")?.closest("button") ?? null;
		const badgeAnchor = badgeButton?.parentElement ?? badgeButton;
		if (badgeAnchor !== null && badgeAnchor !== undefined && badgeAnchor.parentElement === nav) {
			if (section.parentElement !== nav || section.previousElementSibling !== badgeAnchor) {
				nav.insertBefore(section, badgeAnchor.nextSibling);
			}
			return;
		}
		if (section.parentElement !== nav) nav.appendChild(section);
	}

	function makeSideRunItem() {
		const item = document.createElement("button");
		item.type = "button";
		item.className = "dap-side-run-item";
		const dot = document.createElement("span");
		dot.className = "dap-side-run-dot";
		const texts = document.createElement("span");
		texts.className = "dap-side-run-texts";
		const name = document.createElement("span");
		name.className = "dap-side-run-name";
		const meta = document.createElement("span");
		meta.className = "dap-side-run-meta";
		texts.append(name, meta);
		item.append(dot, texts);
		return { el: item, name, meta };
	}

	function activeBackgroundText(entry) {
		const parts = [];
		const liveJobs = Number(entry?.liveJobCount) || 0;
		const activeSubagents = Number(entry?.activeSubagentCount) || 0;
		if (liveJobs > 0) parts.push(`后台任务 ${liveJobs}`);
		if (activeSubagents > 0) parts.push(`子代理 ${activeSubagents}`);
		return parts.join(" · ");
	}

	function sideRunStateText(entry) {
		if (entry?.kind === "running") {
			const background = activeBackgroundText(entry);
			return background === "" ? "运行中" : `运行中 · ${background}`;
		}
		if (entry?.kind === "awaiting") {
			if (entry.waitClass === "blocked") return entry.pendingKind === "subagent" ? "子代理待交互" : "等待交互";
			if (entry.waitClass === "done") return entry.unread === true ? "未读" : "已读";
			if (entry.waitClass === "error") return entry.unread === true ? "出错未读" : "已读";
		}
		return "";
	}

	function sideRunEntriesOf(active) {
		const out = [];
		for (const entry of Array.isArray(active) ? active : []) {
			if (entry === null || entry === undefined || entry.parentId !== null) continue;
			if (entry.kind === "running") {
				out.push({ entry, tone: "running", state: sideRunStateText(entry) });
				continue;
			}
			if (entry.kind !== "awaiting") continue;
			if (entry.waitClass === "blocked") {
				out.push({ entry, tone: "blocked", state: sideRunStateText(entry) });
				continue;
			}
			if (entry.waitClass === "done") {
				if (entry.unread === true || sideRunAutoReadIds.has(String(entry.id))) {
					out.push({ entry, tone: "done", state: sideRunStateText(entry) });
				}
				continue;
			}
			if (entry.waitClass === "error" && (entry.unread === true || sideRunAutoReadIds.has(String(entry.id)))) {
				out.push({ entry, tone: "error", state: sideRunStateText(entry) });
			}
		}
		return out;
	}

	function releaseSideRunSection(removeNode) {
		observeSideRunNav(null);
		for (const item of sideRunItems.values()) item.el.remove();
		sideRunItems.clear();
		sideRunSig = "";
		if (removeNode) {
			sideRunEl?.remove();
			sideRunEl = null;
			sideRunCountEl = null;
			sideRunListEl = null;
		}
	}

	function syncSidebarExecutionList(active) {
		if (disposed) return;
		const entries = sideRunEntriesOf(active);
		const nav = findSidebarNav();
		if (nav === null) {
			releaseSideRunSection(true);
			return;
		}
		observeSideRunNav(nav);
		const section = ensureSideRunSection();
		placeSideRunSection(nav, section);
		section.hidden = entries.length === 0;
		if (entries.length === 0) {
			releaseSideRunSection(false);
			return;
		}
		const sig = JSON.stringify(entries.map(({ entry, tone, state }) => [
			String(entry.id),
			tone,
			entry.title ?? "",
			entry.workspaceTitle ?? "",
			state,
		]));
		if (sig === sideRunSig) return;
		sideRunSig = sig;
		if (sideRunCountEl !== null) sideRunCountEl.textContent = String(entries.length);
		const live = new Set(entries.map(({ entry }) => String(entry.id)));
		for (const [key, item] of sideRunItems) {
			if (live.has(key)) continue;
			item.el.remove();
			sideRunItems.delete(key);
		}
		entries.forEach(({ entry, tone, state }, index) => {
			const key = String(entry.id);
			let item = sideRunItems.get(key);
			if (item === undefined) {
				item = makeSideRunItem();
				sideRunItems.set(key, item);
				item.el.addEventListener("click", () => {
					sideRunAutoReadIds.delete(key);
					openSessionFromBadge(key);
				});
			}
			item.el.dataset.tone = tone;
			item.el.dataset.read = entry.unread === false ? "true" : "false";
			const titleText = entry.title ?? key;
			if (item.name.textContent !== titleText) item.name.textContent = titleText;
			const metaText = [entry.workspaceTitle ?? "", state].filter((part) => part !== "").join(" · ");
			if (item.meta.textContent !== metaText) item.meta.textContent = metaText;
			item.meta.hidden = metaText === "";
			const labelText = metaText === "" ? titleText : `${titleText}（${metaText}）`;
			if (item.el.getAttribute("aria-label") !== labelText) item.el.setAttribute("aria-label", labelText);
			const ref = sideRunListEl.children[index] ?? null;
			if (ref !== item.el) sideRunListEl.insertBefore(item.el, ref);
		});
	}

	// ---- 角标统计聚合与提示动效 ----

	function syncBadgeSurface(active) {
		const groups = classifyActiveEntries(active, doneReadById);
		const completedUnread = groups.completed.filter((entry) => entry.unread === true).length;
		badgeEntries = { running: groups.running, interaction: groups.interaction, completed: groups.completed };
		for (const entry of groups.completed) doneEntriesById.set(String(entry.id), entry);
		const next = {
			running: groups.running.length,
			interaction: groups.interaction.length,
			completed: groups.completed.length,
			completedUnread,
		};
		syncSidebarExecutionList(active);
		const sig = JSON.stringify([
			next,
			groups.running.map((entry) => String(entry.id)),
			groups.interaction.map((entry) => String(entry.id)),
			groups.completed.map((entry) => String(entry.id)),
		]);
		if (sig !== badgeCountsSig) {
			const firstSync = badgeCountsSig === "";
			const prev = badgeCounts;
			badgeCountsSig = sig;
			badgeCounts = next;
			if (!firstSync) playBadgeHit(prev, next);
			notifyBadgeCounts();
		}
	}

	function playBadgeHit(prev, next) {
		const alertHit = next.interaction > prev.interaction;
		const runningHit = next.running > prev.running;
		const completedHit = next.completedUnread > prev.completedUnread;
		if (!alertHit && !runningHit && !completedHit) return;
		const glyph = document.querySelector(".dap-badge-glyph");
		if (glyph === null) return;
		if (badgeHitTimer !== null) {
			clearTimeout(badgeHitTimer);
			badgeHitTimer = null;
		}
		glyph.removeAttribute("data-badge-hit");
		glyph.removeAttribute("data-badge-alert");
		glyph.toggleAttribute("data-badge-alert", alertHit);
		glyph.setAttribute("data-badge-hit", "");
		badgeHitTimer = setTimeout(() => {
			badgeHitTimer = null;
			if (disposed) return;
			glyph.removeAttribute("data-badge-hit");
			glyph.removeAttribute("data-badge-alert");
		}, alertHit ? BADGE_ALERT_HIT_MS : BADGE_HIT_MS);
	}

	// ---- 渲染管线 ----

	function render() {
		if (disposed) return;
		installServiceSubscriptions();
		syncSidebarEntryVisibility();
		const rawSnapshot = getSnapshot(sessions, "list");
		const statusSnapshot = sessionStatusService()?.getSnapshot?.() ?? null;
		const modelSnapshot = statusOverlayMemo(rawSnapshot, statusSnapshot);
		const workspaceSnapshot = getSnapshot(workspaces, "list");
		const workspaceItems = workspaceSnapshot?.items ?? [];
		const archivedIds = workspaceSnapshot?.archivedSessionIds ?? [];
		const currentId = currentIdOf(rawSnapshot);
		syncJobWatches(rawSnapshot, archivedIds);
		pruneClientState(rawSnapshot);
		syncSideRunAutoReadOnSwitch(currentId);
		const active = buildEntries({
			snapshot: modelSnapshot,
			workspaceItems,
			completions: completeAcksById,
			archivedIds,
			currentId,
			jobsBySession: jobsRowsOf(),
		});
		doneEntriesById.clear();
		sideEntriesById.clear();
		const readEntries = [];
		for (const entry of active) {
			if (entry.kind !== "awaiting") continue;
			if (entry.waitClass !== "done" && entry.waitClass !== "error") continue;
			entry.unread = doneEntryUnread(entry, doneReadById.get(String(entry.id)) ?? null);
			if (entry.waitClass === "done") doneEntriesById.set(String(entry.id), entry);
			sideEntriesById.set(String(entry.id), entry);
			readEntries.push(entry);
		}
		if (syncWorkspaceReadLink(readEntries, currentId)) writeDoneReadLedger(doneReadById);
		syncBadgeSurface(active);
		if (badgeModalOpen) renderBadgeModal();
	}

	/** 低频自愈：宿主重挂侧栏 nav 时重新定位列表；失联的弹窗节点按当前状态重建。 */
	function repairDom() {
		if (disposed) return;
		if (configController === null) connectHostConfig();
		if (paneSettingsDisposer === null) connectPaneSettingsSlot();
		syncSidebarEntryVisibility();
		if (sideRunEl !== null && !sideRunEl.isConnected) queueSync();
		else if (sideRunEl === null && findSidebarNav() !== null) queueSync();
		if (badgeModalEl !== null && !badgeModalEl.isConnected) {
			badgeModalEl = null;
			badgeModalGroups = null;
			if (badgeModalOpen) {
				ensureBadgeModal();
				renderBadgeModal();
			}
		}
	}

	function maintenanceTick() {
		if (disposed || document.hidden === true) return;
		installServiceSubscriptions();
		const snapshot = getSnapshot(sessions, "list");
		syncJobWatches(snapshot, getSnapshot(workspaces, "list")?.archivedSessionIds ?? []);
		pruneClientState(snapshot);
		repairDom();
		if (typeof window.EventSource === "function" && (acksSource === null || acksSource.readyState === 2)) {
			connectAcksStream();
		}
	}

	function cleanup() {
		if (disposed) return;
		disposed = true;
		if (syncTimer !== null) {
			clearTimeout(syncTimer);
			syncTimer = null;
		}
		if (badgeHitTimer !== null) {
			clearTimeout(badgeHitTimer);
			badgeHitTimer = null;
		}
		if (maintenanceTimer !== null) {
			clearInterval(maintenanceTimer);
			maintenanceTimer = null;
		}
		if (badgeFocusRaf !== 0) {
			cancelAnimationFrame(badgeFocusRaf);
			badgeFocusRaf = 0;
		}
		sessionUnsubscribe?.();
		workspaceUnsubscribe?.();
		statusUnsubscribe?.();
		jobsUnsubscribe?.();
		configUnsubscribe?.();
		sessionUnsubscribe = null;
		workspaceUnsubscribe = null;
		statusUnsubscribe = null;
		jobsUnsubscribe = null;
		configUnsubscribe = null;
		configController = null;
		releaseAllJobWatches();
		jobs = null;
		lastJobsSig = "";
		try {
			paneSettingsDisposer?.();
		} catch {}
		paneSettingsDisposer = null;
		try {
			badgePanelDisposer?.();
		} catch {}
		badgePanelDisposer = null;
		try {
			acksSource?.close();
		} catch {}
		acksSource = null;
		document.removeEventListener("keydown", onBadgeModalKeydown, true);
		document.removeEventListener("visibilitychange", onVisibilityResume);
		window.removeEventListener("pageshow", onPageShow);
		window.removeEventListener("online", onOnline);
		clearBadgeModalItems();
		badgeModalEl?.remove();
		badgeModalEl = null;
		badgeModalGroups = null;
		badgeModalOpen = false;
		badgeModalReturnFocus = null;
		badgeListeners.clear();
		releaseSideRunSection(true);
		doneReadById.clear();
		doneEntriesById.clear();
		sideEntriesById.clear();
		linkedReadPending.clear();
		sideRunAutoReadIds.clear();
		completeAcksById.clear();
		styleEl.remove();
		if (document[INSTANCE_KEY] === cleanup) delete document[INSTANCE_KEY];
		if (globalThis[INSTANCE_KEY] === cleanup) delete globalThis[INSTANCE_KEY];
		if (document[LEGACY_INSTANCE_KEY] === cleanup) delete document[LEGACY_INSTANCE_KEY];
		if (globalThis[LEGACY_INSTANCE_KEY] === cleanup) delete globalThis[LEGACY_INSTANCE_KEY];
	}

	document[INSTANCE_KEY] = cleanup;
	globalThis[INSTANCE_KEY] = cleanup;

	connectHostConfig();
	connectPaneSettingsSlot();
	installServiceSubscriptions();
	syncSidebarEntryVisibility();
	connectAcksStream();
	document.addEventListener("visibilitychange", onVisibilityResume);
	window.addEventListener("pageshow", onPageShow);
	window.addEventListener("online", onOnline);
	maintenanceTimer = setInterval(maintenanceTick, MAINTENANCE_INTERVAL_MS);
	queueSync();
	return cleanup;
}

module.exports = { name, inject, apply };
