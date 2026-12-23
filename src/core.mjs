// dsh-live-sessions 核心纯函数（精简版）：
// 只服务左侧「活动会话」入口（三状态角标 + 明细弹窗）与左侧栏内嵌「正在执行」列表。
// 负责把宿主 sessions/workspaces 快照与前缀 ack 记录派生成主会话条目、归类三组、
// 已读判定，以及宿主 ack 通道的增量补丁、尾沿落盘与孤儿记录判定。

const PENDING_LABELS = {
	approval: "待确认",
	"plan-review": "待审查",
	question: "提问中",
	subagent: "子代理待交互",
};
const PENDING_UNKNOWN_LABEL = "待处理";

/** 错误提醒信息截断上限。 */
export const ERROR_NOTE_MAX = 120;
export const ERROR_NOTE_FALLBACK = "回合以错误结束，请检查会话";

export function truncateErrorNote(text) {
	if (typeof text !== "string") return "";
	const chars = [...text];
	return chars.length <= ERROR_NOTE_MAX ? text : `${chars.slice(0, ERROR_NOTE_MAX).join("")}…`;
}

/** 等待交互的类型文案（无交互类型信息时回退中性文案）。 */
export function pendingText(kind) {
	return PENDING_LABELS[kind] ?? PENDING_UNKNOWN_LABEL;
}

/** 完成提醒的已读判定：条目的进入时刻（stateAt）晚于已读游标即未读；任一时刻不可得按未读。 */
export function doneEntryUnread(entry, readAt) {
	const rawEntered = entry?.stateAt;
	if (rawEntered === null || rawEntered === undefined) return true;
	const entered = Number(rawEntered);
	const seen = Number(readAt);
	if (!Number.isFinite(entered)) return true;
	if (!Number.isFinite(seen)) return true;
	return entered > seen;
}

/** 把主会话条目归为运行中 / 需要交互 / 已完成三组；完成条目就地注入 unread。 */
export function classifyActiveEntries(entries, doneReadById = null) {
	const running = [];
	const interaction = [];
	const completed = [];
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (entry?.kind === "running") {
			running.push(entry);
			continue;
		}
		if (entry?.kind !== "awaiting") continue;
		if (entry.waitClass === "blocked") interaction.push(entry);
		else if (entry.waitClass === "done") {
			if (doneReadById !== null && entry.unread === undefined) {
				const seen = doneReadById.get?.(String(entry.id)) ?? null;
				entry.unread = doneEntryUnread(entry, seen);
			}
			completed.push(entry);
		}
	}
	return { running, interaction, completed };
}

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value) {
	return typeof value === "string" ? value.trim() : "";
}

/** 会话行是否为某主会话的子代理。 */
export function isSubagentRow(row, byId = {}) {
	const id = row?.parentId;
	return row?.origin === "subagent" && id !== undefined && id !== null && isRecord(byId[id]);
}

const LIVE_JOB_STATUSES = new Set(["running", "stopping"]);

/** 后台任务是否仍占用会话：stopping 尚未收尾，也按活跃处理；终态不再托住主会话。 */
export function isLiveJobStatus(status) {
	return typeof status === "string" && LIVE_JOB_STATUSES.has(status);
}

/** 取某个会话名下的活跃后台任务（只保留 id 与 status，避免把宿主 JobView 引用带出核心层）。 */
export function liveJobsOf(jobsBySession, id) {
	if (!isRecord(jobsBySession)) return [];
	const list = jobsBySession[String(id)];
	if (!Array.isArray(list)) return [];
	const live = [];
	for (const job of list) {
		if (!isRecord(job) || !isLiveJobStatus(job.status)) continue;
		live.push({ id: typeof job.id === "string" ? job.id : "", status: job.status });
	}
	return live;
}

/**
 * 建立子代理 → 父会话关系：
 * - byId 中所有 origin === "subagent" 的行（含嵌套行）；
 * - projectionsBySession 的 subagentCatalog（即使父行不在 byId，也能沿目录上溯）。
 * external 目录条目没有本地子会话，保留关系仅用于承接其可观测后台任务；
 * 它们本身没有 running/pending 行时不会成为活动子代理。
 */
function subagentParentById(snapshot, byId) {
	const parents = new Map();
	const projections = isRecord(snapshot?.projectionsBySession) ? snapshot.projectionsBySession : {};
	for (const [parentId, projection] of Object.entries(projections)) {
		const catalog = projection?.values?.subagentCatalog;
		if (!Array.isArray(catalog)) continue;
		const parentKey = String(parentId);
		for (const child of catalog) {
			if (!isRecord(child) || child.id === undefined || child.id === null) continue;
			const childId = String(child.id);
			if (childId === "" || childId === parentKey || parents.has(childId)) continue;
			parents.set(childId, parentKey);
		}
	}
	for (const [id, row] of Object.entries(byId)) {
		if (!isRecord(row) || row.origin !== "subagent") continue;
		if (row.parentId === undefined || row.parentId === null) continue;
		const key = String(id);
		const parentKey = String(row.parentId);
		if (key === parentKey || parents.has(key)) continue;
		parents.set(key, parentKey);
	}
	return parents;
}

/** 每个会话名下活跃后台任务数量（running/stopping），按会话键索引。 */
function liveJobCountsBySession(jobsBySession) {
	const counts = new Map();
	if (!isRecord(jobsBySession)) return counts;
	for (const id of Object.keys(jobsBySession)) {
		const live = liveJobsOf(jobsBySession, id);
		if (live.length > 0) counts.set(String(id), live.length);
	}
	return counts;
}

/**
 * 把活动子代理（running、pendingInteraction 或持有活跃后台任务）沿父链上溯，
 * 汇总到每个祖先会话：count 为活动子代理总数（含嵌套），pending 表示至少一个在等交互。
 * 已归档节点不参与；父链带 seen 防止异常自环。
 */
function activeSubagentAncestors(byId, parents, liveJobCounts, archived) {
	const buckets = new Map();
	for (const id of parents.keys()) {
		if (archived.has(id)) continue;
		const row = byId[id];
		const pending = isRecord(row)
			&& row.pendingInteraction !== undefined
			&& row.pendingInteraction !== null;
		const running = (isRecord(row) && row.running === true) || (liveJobCounts.get(id) ?? 0) > 0;
		if (!pending && !running) continue;
		const seen = new Set([id]);
		let parent = parents.get(id);
		while (parent !== undefined && parent !== null && !seen.has(parent)) {
			if (archived.has(parent)) break;
			seen.add(parent);
			const bucket = buckets.get(parent) ?? { count: 0, pending: false };
			bucket.count += 1;
			if (pending) bucket.pending = true;
			buckets.set(parent, bucket);
			parent = parents.get(parent);
		}
	}
	return buckets;
}

function completionFor(id, completions) {
	if (!(completions instanceof Map)) return null;
	const record = completions.get(String(id));
	return isRecord(record) ? record : null;
}

/** 主会话存在未确认完成提醒（lastTurnEnd > ackedAt 或尚未确认）。 */
export function completionReminder(row, completion, isSub = false) {
	if (isSub || !isRecord(row)) return false;
	const record = isRecord(completion) ? completion : null;
	const lastTurnEnd = record === null ? null : Number(record.lastTurnEnd);
	const ackedAt = record === null ? null : Number(record.ackedAt);
	if (!Number.isFinite(lastTurnEnd)) return false;
	if (!Number.isFinite(ackedAt)) return true;
	return lastTurnEnd > ackedAt;
}

/** 主会话最近回合计错误结束且未被确认（与完成提醒共用 ack 游标）。 */
export function errorReminder(row, completion, isSub = false) {
	if (isSub || !isRecord(row)) return false;
	const record = isRecord(completion) ? completion : null;
	if (record === null || record.lastTurnEndKind !== "error") return false;
	const rawLast = record.lastTurnEnd;
	const rawAck = record.ackedAt;
	const lastTurnEnd = rawLast === null || rawLast === undefined ? Number.NaN : Number(rawLast);
	const ackedAt = rawAck === null || rawAck === undefined ? Number.NaN : Number(rawAck);
	if (!Number.isFinite(lastTurnEnd)) return !Number.isFinite(ackedAt);
	if (!Number.isFinite(ackedAt)) return true;
	return lastTurnEnd > ackedAt;
}

const workspaceIndexMemo = new WeakMap();

/** 工作区清单 → 会话 id 到 { title, key } 的 O(1) 索引。 */
export function buildWorkspaceIndex(workspaceItems) {
	if (!Array.isArray(workspaceItems)) return new Map();
	const hit = workspaceIndexMemo.get(workspaceItems);
	if (hit !== undefined) return hit;
	const index = new Map();
	for (const workspace of workspaceItems) {
		if (!isRecord(workspace)) continue;
		const title = cleanText(workspace.title);
		if (!title || !Array.isArray(workspace.sessionIds)) continue;
		const key = cleanText(workspace.path) || title;
		for (const candidate of workspace.sessionIds) {
			const id = String(candidate);
			if (!index.has(id)) index.set(id, { title, key });
		}
	}
	workspaceIndexMemo.set(workspaceItems, index);
	return index;
}

/** 按会话 id 找所属工作区；会话不在显式列表时按 cwd 匹配工作区路径。 */
export function workspaceInfoForSession(sessionId, workspaceItems, byId = {}) {
	const id = String(sessionId);
	const items = Array.isArray(workspaceItems) ? workspaceItems : [];
	for (const workspace of items) {
		if (!isRecord(workspace)) continue;
		const title = cleanText(workspace.title);
		if (!title || !Array.isArray(workspace.sessionIds)) continue;
		if (workspace.sessionIds.some((candidate) => String(candidate) === id))
			return { title, key: cleanText(workspace.path) || title };
	}
	const cwd = cleanText(byId[id]?.cwd);
	if (!cwd) return { title: "", key: "" };
	const workspace = items.find((candidate) => isRecord(candidate) && cleanText(candidate.path) === cwd);
	const title = cleanText(workspace?.title);
	return { title, key: title ? cleanText(workspace?.path) || title : "" };
}

/** 把 sessionStatus 快照的实时 running 与 pendingInteraction 叠加到会话行副本上。 */
function applyStatusOverlay(snapshot, statusSnapshot) {
	if (!(statusSnapshot instanceof Map) || statusSnapshot.size === 0 || !isRecord(snapshot?.byId)) return snapshot;
	const byId = { ...snapshot.byId };
	for (const [id, status] of statusSnapshot) {
		const row = byId[id];
		if (!isRecord(row) || !isRecord(status)) continue;
		let next = row;
		if (typeof status.running === "boolean" && next.running !== status.running) {
			next = { ...next, running: status.running };
		}
		const kind = status.pendingInteraction?.kind;
		if (typeof kind === "string" && next.pendingInteraction !== kind) {
			next = { ...next, pendingInteraction: kind };
		}
		if (next !== row) byId[id] = next;
	}
	return { ...snapshot, byId };
}

/** 以（基快照, 状态快照）双引用备忘覆盖层，避免每帧全量复制 byId。 */
export function createStatusOverlayMemo() {
	let memo = null;
	return (snapshot, statusSnapshot) => {
		if (memo !== null && memo.base === snapshot && memo.status === statusSnapshot) return memo.overlay;
		const overlay = applyStatusOverlay(snapshot, statusSnapshot);
		memo = overlay === snapshot ? null : { base: snapshot, status: statusSnapshot, overlay };
		return overlay;
	};
}

function instructionTime(row) {
	const time = Number(row?.updatedAt);
	return Number.isFinite(time) ? time : -1;
}

const currentIdMemo = new WeakMap();

/** 当前会话 id：取 retainedBy.mainView > 0 的首行（与宿主外壳口径一致）。 */
export function currentIdOf(list) {
	if (!isRecord(list)) return null;
	const memo = currentIdMemo.get(list);
	if (memo !== undefined) return memo;
	const byId = isRecord(list.byId) ? list.byId : {};
	let result = null;
	for (const row of Object.values(byId)) {
		if (!isRecord(row) || !isRecord(row.retainedBy)) continue;
		const count = Number(row.retainedBy.mainView);
		if (Number.isFinite(count) && count > 0) {
			result = typeof row?.id === "string" ? row.id : null;
			break;
		}
	}
	currentIdMemo.set(list, result);
	return result;
}

/** 当前快照加载态：pending/缺失 → loading，带错误 → error，否则 ready。 */
export function listLoadState(snapshot) {
	if (!snapshot || snapshot.phase === "pending") return "loading";
	if (snapshot.state === "error" || snapshot.error != null) return "error";
	return "ready";
}

/**
 * 派生侧栏入口/弹窗/执行列表所需的主会话条目（按运行中优先、进入状态时间倒序排列）。
 * 只会产出主会话（parentId 恒为 null）：kind 为 running 或 awaiting，awaiting 时带 waitClass。
 * options: { snapshot, workspaceItems, completions, archivedIds, currentId, jobsBySession }
 *
 * 主会话的回合结束不必然代表工作结束：只要自身或任意活动子代理仍持有
 * running/stopping 后台任务（jobsBySession），或存在活动子代理，就保持 running，
 * 暂缓进入 done/error 终态；子代理自身 pendingInteraction 时主会话归入
 * awaiting blocked（pendingKind = "subagent"），由渲染层显示「子代理待交互」。
 */
export function buildEntries(options = {}) {
	const { snapshot, workspaceItems, completions = null, archivedIds = [], currentId, jobsBySession = null } = options ?? {};
	const byId = isRecord(snapshot) && isRecord(snapshot.byId) ? snapshot.byId : {};
	const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : [];
	const archived = new Set((Array.isArray(archivedIds) ? archivedIds : []).map((id) => String(id)));
	const current = currentId === undefined ? currentIdOf(snapshot) : currentId;
	const liveJobCounts = liveJobCountsBySession(jobsBySession);
	const subagentParents = subagentParentById(snapshot, byId);
	const activeSubagents = activeSubagentAncestors(byId, subagentParents, liveJobCounts, archived);
	const workspaceIndex = buildWorkspaceIndex(workspaceItems);
	const order = new Map();
	const mainIds = [];
	for (let i = 0; i < ids.length; i += 1) {
		const raw = ids[i];
		const key = String(raw);
		if (order.has(key)) continue;
		order.set(key, i);
		const row = byId[raw] ?? byId[key];
		if (!isRecord(row) || archived.has(key) || isSubagentRow(row, byId)) continue;
		mainIds.push(key);
	}
	const entries = [];
	for (const key of mainIds) {
		const row = byId[key] ?? byId[Number(key)] ?? null;
		if (!isRecord(row)) continue;
		const pending = row.pendingInteraction !== undefined && row.pendingInteraction !== null;
		const running = row.running === true;
		const liveJobCount = liveJobCounts.get(key) ?? 0;
		const subagentInfo = activeSubagents.get(key) ?? null;
		const activeSubagentCount = subagentInfo?.count ?? 0;
		const subagentWaiting = subagentInfo?.pending === true;
		const backgroundActive = liveJobCount > 0 || activeSubagentCount > 0;
		const completion = completionFor(key, completions);
		const done = completionReminder(row, completion, false);
		const err = errorReminder(row, completion, false);
		const idle = !pending && !running && !backgroundActive;
		let kind = null;
		let waitClass;
		let pendingKind;
		if (pending) {
			kind = "awaiting";
			waitClass = "blocked";
			pendingKind = typeof row.pendingInteraction === "string" ? row.pendingInteraction : undefined;
		} else if (subagentWaiting) {
			kind = "awaiting";
			waitClass = "blocked";
			pendingKind = "subagent";
		} else if (running || backgroundActive) {
			kind = "running";
		} else if (err) {
			kind = "awaiting";
			waitClass = "error";
		} else if (done) {
			kind = "awaiting";
			waitClass = "done";
		}
		if (kind === null) continue;
		const workspace = workspaceIndex.get(key) ?? workspaceInfoForSession(key, workspaceItems ?? [], byId);
		let stateAt;
		if (waitClass === "done" || waitClass === "error") {
			const end = Number(completion?.lastTurnEnd);
			stateAt = Number.isFinite(end) ? end : null;
		} else if (waitClass === "blocked") {
			stateAt = null;
		}
		entries.push({
			id: key,
			parentId: null,
			depth: 0,
			kind,
			title: cleanText(row.displayTitle) || key || "当前会话",
			workspaceTitle: workspace.title,
			workspaceKey: workspace.key,
			isCurrent: current !== null && current !== undefined && String(current) === key,
			waitClass,
			pendingKind,
			stateAt,
			idle,
			liveJobCount,
			activeSubagentCount,
			subagentWaiting,
			backgroundActive,
		});
	}
	const isRunningEntry = (entry) => entry.kind === "running";
	const sortTime = (entry) => (isRunningEntry(entry)
		? instructionTime(byId[entry.id] ?? null)
		: (Number.isFinite(entry.stateAt) ? entry.stateAt : instructionTime(byId[entry.id] ?? null)));
	entries.sort((a, b) => {
		const byGroup = Number(isRunningEntry(b)) - Number(isRunningEntry(a));
		if (byGroup !== 0) return byGroup;
		const byTime = sortTime(b) - sortTime(a);
		if (byTime !== 0) return byTime;
		return (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1);
	});
	return entries;
}

/** 由全量 ack 状态与变更 id 生成 SSE 增量补丁帧。 */
export function buildChannelPatch(records, changedIds) {
	const upserts = {};
	if (records === null || typeof records !== "object" || changedIds === null || typeof changedIds[Symbol.iterator] !== "function") {
		return { upserts };
	}
	const byGet = typeof records.get === "function";
	for (const id of changedIds) {
		if (typeof id !== "string" || id === "") continue;
		const record = byGet ? records.get(id) : records[id];
		if (record === undefined || record === null) continue;
		upserts[id] = record;
	}
	return { upserts };
}

/** 脏键尾沿合帧落盘调度器：dispose 时取消定时器并冲刷剩余脏键。 */
export function createDirtyFlusher({ flush, intervalMs, now = Date.now, schedule = setTimeout, cancel = clearTimeout } = {}) {
	const delay = Number(intervalMs);
	if (typeof flush !== "function") throw new TypeError("flush 必须为函数");
	if (!Number.isFinite(delay) || !(delay > 0)) throw new TypeError("intervalMs 必须为正数毫秒");
	const at = typeof now === "function" ? now : Date.now;
	let dirty = new Set();
	let timer = null;
	let inflight = null;
	let storedError = null;

	function pump(remaining = delay) {
		if (timer !== null || inflight !== null) return;
		timer = schedule(runTail, remaining);
	}
	async function deliver(batch) {
		try {
			await flush(batch);
		} catch (error) {
			storedError = storedError ?? error;
		}
	}
	function startBatch(batch, dueAt) {
		inflight = deliver(batch).finally(() => {
			inflight = null;
			if (dirty.size > 0) pump(Math.max(0, delay - (at() - dueAt)));
		});
		return inflight;
	}
	function runTail() {
		timer = null;
		if (inflight !== null || dirty.size === 0) return;
		startBatch(dirty, at());
		dirty = new Set();
	}
	function markDirty(...keys) {
		for (const key of keys) {
			if (typeof key === "string" && key !== "") dirty.add(key);
		}
		if (dirty.size > 0) pump();
	}
	async function flushNow() {
		if (timer !== null) {
			cancel(timer);
			timer = null;
		}
		for (;;) {
			if (inflight !== null) {
				await inflight;
				continue;
			}
			if (dirty.size > 0) {
				const batch = dirty;
				dirty = new Set();
				await startBatch(batch, at());
				continue;
			}
			if (storedError !== null) {
				const error = storedError;
				storedError = null;
				throw error;
			}
			return;
		}
	}
	async function dispose() {
		if (timer !== null) {
			cancel(timer);
			timer = null;
		}
		await flushNow();
	}
	return { markDirty, flushNow, dispose };
}

/** 在给定线上会话全集下返回应清理的孤儿记录 id；空全集/非 Set 不删除任何记录。 */
export function orphanRecordIds(ids, live) {
	if (!(live instanceof Set) || live.size === 0) return [];
	const out = [];
	const seen = new Set();
	if (ids === null || ids === undefined) return out;
	for (const raw of ids) {
		const id = String(raw ?? "");
		if (id === "" || seen.has(id)) continue;
		seen.add(id);
		if (!live.has(id)) out.push(id);
	}
	return out;
}

/** 读取会话全集并判定孤儿记录；listSessions 失败/为空/不可得时一律跳过，宁可留下也不误删。 */
export async function reconcileOrphans(ackIds, turnIds, listSessions) {
	if (typeof listSessions !== "function") return { deleteIds: [], skipped: "no-query" };
	let records;
	try {
		records = await listSessions();
	} catch {
		return { deleteIds: [], skipped: "list-failed" };
	}
	if (!Array.isArray(records)) return { deleteIds: [], skipped: "list-failed" };
	const live = new Set(records.map((record) => String(record?.header?.id ?? "")).filter((id) => id !== ""));
	if (live.size === 0) return { deleteIds: [], skipped: "empty-corpus" };
	const out = [];
	const seen = new Set();
	for (const id of [...orphanRecordIds(ackIds, live), ...orphanRecordIds(turnIds, live)]) {
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	return { deleteIds: out, skipped: null };
}
