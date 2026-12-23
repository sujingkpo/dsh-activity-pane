// dsh-live-sessions 精简后静态与核心行为检查：只覆盖保留的侧栏入口与内嵌执行列表。
// 运行：node scripts/check.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildChannelPatch,
	buildEntries,
	buildWorkspaceIndex,
	classifyActiveEntries,
	completionReminder,
	createDirtyFlusher,
	createStatusOverlayMemo,
	currentIdOf,
	doneEntryUnread,
	errorReminder,
	orphanRecordIds,
	reconcileOrphans,
	truncateErrorNote,
} from "../src/core.mjs";
import { Config } from "../src/host.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// ---- 已读判定与分类 ----
{
	assert.equal(doneEntryUnread({ stateAt: 1000 }, 999), true, "游标早于进入时刻按未读");
	assert.equal(doneEntryUnread({ stateAt: 1000 }, 1000), false, "游标追平进入时刻即已读");
	assert.equal(doneEntryUnread({ stateAt: 1000 }, null), true, "无游标按未读");
	assert.equal(doneEntryUnread({ stateAt: null }, 1000), true, "非法进入时刻按未读");
}
{
	const done = { id: "d", kind: "awaiting", waitClass: "done", stateAt: 1000 };
	const err = { id: "e", kind: "awaiting", waitClass: "error", stateAt: 2000 };
	const blocked = { id: "b", kind: "awaiting", waitClass: "blocked", stateAt: null };
	const running = { id: "r", kind: "running" };
	const groups = classifyActiveEntries([running, blocked, done, err], new Map([["d", 999], ["e", 2000]]));
	assert.deepEqual(groups.running.map((entry) => entry.id), ["r"]);
	assert.deepEqual(groups.interaction.map((entry) => entry.id), ["b"]);
	assert.deepEqual(groups.completed.map((entry) => entry.id), ["d"]);
	assert.equal(done.unread, true, "分类时按游标写入完成未读");
	assert.equal(err.waitClass, "error", "错误条目留在错误类别，不混入已完成组");
}

// ---- 主会话条目派生 ----
{
	const snapshot = {
		phase: "ready",
		ids: ["run1", "wait", "done", "err", "idle", "archived", "child", "parentIdle", "child2"],
		byId: {
			run1: { id: "run1", displayTitle: "运行一", running: true, updatedAt: 100, cwd: "/w/a" },
			wait: { id: "wait", displayTitle: "等交互", pendingInteraction: "approval", updatedAt: 300, cwd: "/w/b" },
			done: { id: "done", displayTitle: "已完成", updatedAt: 400 },
			err: { id: "err", displayTitle: "出错", updatedAt: 500 },
			idle: { id: "idle", displayTitle: "空闲", updatedAt: 600 },
			archived: { id: "archived", displayTitle: "归档", running: true, updatedAt: 999 },
			child: { id: "child", displayTitle: "子代理", origin: "subagent", parentId: "run1", running: true, updatedAt: 101 },
			parentIdle: { id: "parentIdle", displayTitle: "母会话", updatedAt: 50 },
			child2: { id: "child2", displayTitle: "活动子代理", origin: "subagent", parentId: "parentIdle", running: true, updatedAt: 60 },
		},
	};
	const workspaceItems = [
		{ title: "工作区 A", path: "/w/a", sessionIds: ["run1", "done", "err"] },
		{ title: "工作区 B", path: "/w/b", sessionIds: ["wait"] },
	];
	const completions = new Map([
		["done", { lastTurnEnd: 1000, lastTurnEndKind: "completed", ackedAt: null }],
		["err", { lastTurnEnd: 2000, lastTurnEndKind: "error", lastTurnEndError: "boom", ackedAt: null }],
		["idle", { lastTurnEnd: 900, lastTurnEndKind: "completed", ackedAt: 900 }],
	]);
	const entries = buildEntries({
		snapshot,
		workspaceItems,
		completions,
		archivedIds: ["archived", "child2"],
		currentId: "run1",
	});
	assert.deepEqual(entries.map((entry) => [entry.id, entry.kind, entry.waitClass ?? ""]), [
		["run1", "running", ""],
		["err", "awaiting", "error"],
		["done", "awaiting", "done"],
		["wait", "awaiting", "blocked"],
	]);
	assert.equal(entries.find((entry) => entry.id === "run1").workspaceTitle, "工作区 A");
	assert.equal(entries.find((entry) => entry.id === "wait").workspaceTitle, "工作区 B");
	assert.equal(entries.find((entry) => entry.id === "run1").isCurrent, true);
	assert.equal(entries.some((entry) => entry.id === "idle"), false, "已确认的完成提醒不再展示");
	assert.equal(entries.some((entry) => entry.id === "child" || entry.id === "child2"), false, "子代理不进入主条目列表");
	assert.equal(entries.every((entry) => entry.parentId === null), true, "列表只含主会话");
}
{
	const snapshot = {
		ids: ["p", "c"],
		byId: {
			p: { id: "p", displayTitle: "母会话", updatedAt: 10 },
			c: { id: "c", origin: "subagent", parentId: "p", running: true, updatedAt: 20 },
		},
	};
	const entries = buildEntries({ snapshot, workspaceItems: [], completions: new Map() });
	assert.deepEqual(entries.map((entry) => [entry.id, entry.kind]), [["p", "running"]], "活动子代理使母会话保持运行中");
}
{
	const snapshot = {
		ids: ["a"],
		byId: { a: { id: "a", displayTitle: "同时有错误与完成", updatedAt: 10 } },
	};
	const entries = buildEntries({
		snapshot,
		workspaceItems: [],
		completions: new Map([["a", { lastTurnEnd: 100, lastTurnEndKind: "error", ackedAt: null }]]),
	});
	assert.equal(entries[0].waitClass, "error", "错误提醒优先于完成提醒");
}
{
	const snapshot = { ids: ["r"], byId: { r: { id: "r", running: true, updatedAt: 1 } } };
	const entries = buildEntries({
		snapshot,
		workspaceItems: [],
		completions: new Map([["r", { lastTurnEnd: 100, lastTurnEndKind: "completed", ackedAt: null }]]),
	});
	assert.equal(entries[0].kind, "running", "运行中屏蔽完成/错误提醒");
}
{
	const snapshot = { ids: ["p"], byId: { p: { id: "p", pendingInteraction: "approval", updatedAt: 1 } } };
	const entries = buildEntries({
		snapshot,
		workspaceItems: [],
		completions: new Map([["p", { lastTurnEnd: 100, lastTurnEndKind: "error", ackedAt: null }]]),
	});
	assert.deepEqual([entries[0].kind, entries[0].waitClass], ["awaiting", "blocked"], "待交互状态优先于提醒");
}

// ---- 状态覆盖层 memo ----
{
	const base = { ids: ["s"], byId: { s: { id: "s", displayTitle: "状态叠加", updatedAt: 1 } } };
	const status = new Map([["s", { pendingInteraction: { kind: "approval" } }]]);
	const memo = createStatusOverlayMemo();
	const first = memo(base, status);
	const second = memo(base, status);
	assert.equal(first, second, "双引用不变时复用覆盖层");
	assert.equal(first.byId.s.pendingInteraction, "approval");
	assert.equal(base.byId.s.pendingInteraction, undefined, "不修改宿主基快照");
	const entries = buildEntries({ snapshot: first, workspaceItems: [], completions: new Map() });
	assert.deepEqual([entries[0].kind, entries[0].waitClass], ["awaiting", "blocked"]);
}

// ---- 当前会话与工作区索引 ----
{
	const list = {
		byId: {
			a: { id: "a", retainedBy: { mainView: 0 } },
			b: { id: "b", retainedBy: { mainView: 1 } },
		},
	};
	assert.equal(currentIdOf(list), "b");
	assert.equal(currentIdOf(list), "b", "当前会话按快照引用备忘");
	const workspaces = [
		{ title: "W1", path: "/one", sessionIds: ["a"] },
		{ title: "W2", path: "/two", sessionIds: ["b"] },
	];
	const index = buildWorkspaceIndex(workspaces);
	assert.equal(index.get("a").title, "W1");
	assert.equal(index.get("missing"), undefined);
}

// ---- 提醒判定 ----
{
	assert.equal(completionReminder({}, { lastTurnEnd: 100, ackedAt: null }), true);
	assert.equal(completionReminder({}, { lastTurnEnd: 100, ackedAt: 100 }), false);
	assert.equal(completionReminder({}, null), false);
	assert.equal(errorReminder({}, { lastTurnEnd: 100, lastTurnEndKind: "error", ackedAt: null }), true);
	assert.equal(errorReminder({}, { lastTurnEnd: 100, lastTurnEndKind: "error", ackedAt: 101 }), false);
	assert.equal(errorReminder({}, { lastTurnEnd: 100, lastTurnEndKind: "completed", ackedAt: null }), false);
	assert.equal(truncateErrorNote("x".repeat(200)).length < 140, true);
}

// ---- 宿主通道与清理工具 ----
{
	const patch = buildChannelPatch(new Map([["a", { lastTurnEnd: 1 }], ["b", { lastTurnEnd: 2 }]]), ["a", "missing"]);
	assert.deepEqual(patch, { upserts: { a: { lastTurnEnd: 1 } } });
	const live = new Set(["a", "b"]);
	assert.deepEqual(orphanRecordIds(["a", "gone", "gone"], live), ["gone"]);
	assert.deepEqual(orphanRecordIds(["a"], new Set()), [], "空全集不删");
	assert.deepEqual((await reconcileOrphans(["a"], [], async () => [])).skipped, "empty-corpus");
	assert.deepEqual((await reconcileOrphans(["a"], [], async () => [{ header: { id: "b" } }])).deleteIds, ["a"]);
}
{
	const flushed = [];
	let scheduled = null;
	const flusher = createDirtyFlusher({
		flush: async (batch) => flushed.push([...batch]),
		intervalMs: 10,
		schedule: (fn) => {
			scheduled = fn;
			return 1;
		},
		cancel: () => {},
	});
	flusher.markDirty("a", "b", "a");
	scheduled?.();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(flushed, [["a", "b"]], "批内脏键去重合并落盘");
	await flusher.dispose();
}

// ---- 生成物与静态契约 ----
{
	assert.equal(Config.dict.sidebarEntryEnabled.meta.default, true, "活动会话入口开关默认开启");
	assert.equal(Config.dict.sidebarEntryEnabled.meta.volatile, true, "活动会话入口开关支持热更新");
	assert.deepEqual(Object.keys(Config.dict), ["sidebarEntryEnabled"], "宿主仅保留活动会话入口开关配置");
	const bundle = await readFile(join(root, ".dsh-plugin/client.js"), "utf8");
	const clientSource = await readFile(join(root, "src/client.mjs"), "utf8");
	assert.ok(bundle.includes("window.__ModuleLoader__.load({"), "客户端 bundle 保持宿主模块加载格式");
	assert.ok(bundle.includes('id: "dsh-live-sessions"'));
	assert.equal(bundle.includes('id: "dsh-activity-pane"'), false, "bundle 模块 id 应使用新项目名");
	for (const token of ["dap-badge-glyph", "dap-side-run", "/acks/stream", "全部标记为已读", "sidebarEntryEnabled", "plugins.bundle.config", "pruneClientState", "migrateLegacyStorage", "releaseSideRunSection"]) {
		assert.ok(bundle.includes(token), `生成物应包含 ${token}`);
	}
	for (const removed of ["createPaneSettingsCard", "connectSidebarRight", "quickSwitch", "turnStats", "parseBusyIdsParam", "interactionPromptEl"]) {
		assert.equal(bundle.includes(removed), false, `生成物不应残留已移除功能 ${removed}`);
	}
	assert.ok(bundle.length < 200_000, `精简后 bundle 应明显变小（当前 ${bundle.length} 字节）`);
	for (const fn of ["pruneClientState", "migrateLegacyStorage", "clearBadgeModalItems", "releaseSideRunSection", "maintenanceTick", "cleanup", "connectHostConfig", "connectPaneSettingsSlot", "syncSidebarEntryVisibility", "createSidebarEntrySettingsCard"]) {
		assert.ok(clientSource.includes(`function ${fn}`), `客户端保留运行时自清理函数 ${fn}`);
	}
	assert.ok(clientSource.includes('document.addEventListener("visibilitychange", onVisibilityResume)'));
	assert.ok(clientSource.includes('window.removeEventListener("visibilitychange"') === false, "监听器使用 document 注册/移除成对");
	assert.ok(clientSource.includes('document.removeEventListener("visibilitychange", onVisibilityResume)'));
}

console.log("check: core, host helpers and bundle contract passed");
