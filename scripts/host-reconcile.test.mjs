// @description 宿主侧精简后 ack 通道执行级测试：孤儿对账、空全集/未就绪保护、确认写回幂等与 SSE 推送。
// @author czy
// @date 2026-12-23
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { apply, name } from "../src/host.mjs";

function createTable(initial = {}) {
	const records = new Map(Object.entries(initial));
	return {
		get: (key) => records.get(key),
		put: async (key, value) => {
			records.set(key, value);
		},
		delete: async (key) => {
			if (!records.has(key)) return false;
			records.delete(key);
			return true;
		},
		entries: () => [...records.entries()][Symbol.iterator](),
		keys: () => [...records.keys()][Symbol.iterator](),
		get size() {
			return records.size;
		},
		keysNow: () => [...records.keys()].sort(),
	};
}

function createHost({ sessions = [], persistence = {}, ackSeed = {} } = {}) {
	const ackTable = createTable(ackSeed);
	const handlers = new Map();
	const events = new Map();
	const warnings = [];
	const services = {
		storageDomain: {
			open: async (spec) => ({
				table: (tableName) => {
					assert.equal(tableName, "acks", "精简后只打开 acks 表");
					assert.equal(spec.name, "dsh_activity_pane", "内部持久化域沿用旧标识以保留 ack 数据");
					return ackTable;
				},
				close: async () => {},
				domainName: spec.name,
			}),
		},
		sessionQuery: {
			async listSessions() {
				return sessions;
			},
		},
	};
	const ctx = {
		logger: { warn: (message) => warnings.push(String(message)) },
		inject: (deps, callback) => {
			const child = {};
			for (const dep of deps) child[dep] = services[dep];
			return callback(child);
		},
		get: (name) => (name === "sessionPersistence" ? persistence.value : undefined),
		effect: () => {},
		on: (event, handler) => {
			if (!events.has(event)) events.set(event, []);
			events.get(event).push(handler);
			return () => {};
		},
		webServer: {
			register: ({ path, handler }) => {
				handlers.set(path, handler);
			},
		},
		connection: { requestRejection: () => undefined },
	};
	return { ctx, ackTable, handlers, events, warnings };
}

async function emit(runtime, event, ...args) {
	for (const handler of runtime.events.get(event) ?? []) await handler(...args);
}

async function settle(predicate, message) {
	const deadline = Date.now() + 2000;
	for (;;) {
		if (predicate()) return;
		if (Date.now() > deadline) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function callApi(handler, { method, url, body }) {
	const req = new EventEmitter();
	req.method = method;
	req.url = url;
	let settleResponse;
	const responded = new Promise((resolve) => {
		settleResponse = resolve;
	});
	const res = {
		status: 0,
		payload: "",
		writeHead(status) {
			this.status = status;
			return this;
		},
		end(payload) {
			this.payload = payload ?? "";
			settleResponse();
			return this;
		},
	};
	setImmediate(() => {
		if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
		req.emit("end");
	});
	await Promise.resolve(handler(req, res));
	await responded;
	return { status: res.status, body: res.payload === "" ? null : JSON.parse(res.payload) };
}

// 启动对账：删除不在会话列表中的孤儿，保留在线会话。
{
	const runtime = createHost({
		persistence: { value: {} },
		sessions: [{ header: { id: "live-1" } }],
		ackSeed: { "live-1": { lastTurnEnd: 1, ackedAt: null }, "gone-1": { lastTurnEnd: 2, ackedAt: 3 } },
	});
	apply(runtime.ctx);
	await settle(() => runtime.ackTable.keysNow().join() === "live-1", "启动对账应删除不在会话全集内的提醒登记");
	assert.deepEqual(runtime.ackTable.keysNow(), ["live-1"]);
}

// 空全集与持久化未就绪：宁可保留孤儿也不误删。
{
	const runtime = createHost({
		persistence: { value: {} },
		sessions: [],
		ackSeed: { a: { lastTurnEnd: 1 }, b: { lastTurnEnd: 2 } },
	});
	apply(runtime.ctx);
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.deepEqual(runtime.ackTable.keysNow(), ["a", "b"]);
	assert.ok(runtime.warnings.some((line) => line.includes("empty-corpus")));
}
{
	const runtime = createHost({
		persistence: { value: undefined },
		sessions: [{ header: { id: "live-1" } }],
		ackSeed: { "live-1": { lastTurnEnd: 1 }, "gone-1": { lastTurnEnd: 2 } },
	});
	apply(runtime.ctx);
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.deepEqual(runtime.ackTable.keysNow(), ["gone-1", "live-1"]);
	assert.ok(runtime.warnings.some((line) => line.includes("会话持久化未就绪")));
}

// disposed 只是复核提示：仍被 listSessions 列出就保留，真移除才删。
{
	const runtime = createHost({
		persistence: { value: {} },
		sessions: [{ header: { id: "still-listed" } }],
		ackSeed: { "still-listed": { lastTurnEnd: 1, ackedAt: null } },
	});
	apply(runtime.ctx);
	await emit(runtime, "session/disposed", { id: "still-listed" });
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.deepEqual(runtime.ackTable.keysNow(), ["still-listed"]);
}
{
	const runtime = createHost({
		persistence: { value: {} },
		sessions: [{ header: { id: "other" } }],
		ackSeed: { "really-gone": { lastTurnEnd: 1, ackedAt: null } },
	});
	apply(runtime.ctx);
	await settle(() => runtime.ackTable.keysNow().join() === "", "启动对账应删除已不存在的会话记录");
	await runtime.ackTable.put("disposed-gone", { lastTurnEnd: 3, ackedAt: null });
	await emit(runtime, "session/disposed", { id: "disposed-gone" });
	await settle(() => runtime.ackTable.keysNow().join() === "", "disposed 且不再列出时应删除记录");
}

// 确认写回：无记录幂等跳过；有记录只推进 ackedAt 并保留错误事实。
{
	const runtime = createHost({
		persistence: { value: {} },
		sessions: [{ header: { id: "live-1" } }],
		ackSeed: { "live-1": { lastTurnEnd: 7, lastTurnEndKind: "error", lastTurnEndError: "boom", ackedAt: null } },
	});
	apply(runtime.ctx);
	assert.equal(name, "dsh-live-sessions");
	await settle(() => runtime.handlers.has("/dsh-live-sessions/api"), "应注册 HTTP 路由");
	const handler = runtime.handlers.get("/dsh-live-sessions/api");
	const skipped = await callApi(handler, {
		method: "POST",
		url: "/dsh-live-sessions/api/ack",
		body: { sessionId: "never-existed" },
	});
	assert.equal(skipped.status, 200);
	assert.equal(skipped.body?.skipped, "no-record");
	assert.deepEqual(runtime.ackTable.keysNow(), ["live-1"]);
	const ok = await callApi(handler, {
		method: "POST",
		url: "/dsh-live-sessions/api/ack",
		body: { sessionId: "live-1" },
	});
	assert.equal(ok.status, 200);
	const record = runtime.ackTable.get("live-1");
	assert.equal(record.lastTurnEnd, 7);
	assert.equal(record.lastTurnEndKind, "error");
	assert.equal(record.lastTurnEndError, "boom");
	assert.ok(Number.isFinite(record.ackedAt));
}

// SSE：连接即发全量 state，turn/end 增量广播 patch，断开后不再写入。
{
	const runtime = createHost({
		persistence: { value: {} },
		sessions: [{ header: { id: "live-1" } }],
		ackSeed: { "live-1": { lastTurnEnd: 1, ackedAt: null } },
	});
	apply(runtime.ctx);
	const handler = runtime.handlers.get("/dsh-live-sessions/api");
	const req = new EventEmitter();
	req.method = "GET";
	req.url = "/dsh-live-sessions/api/acks/stream";
	const chunks = [];
	const res = new EventEmitter();
	res.writeHead = () => res;
	res.write = (chunk) => {
		chunks.push(String(chunk));
		return true;
	};
	res.end = () => {};
	handler(req, res);
	assert.match(chunks[0], /event: state/);
	await emit(runtime, "session/event", { id: "live-1" }, { type: "turn/end", time: 2000, data: { reason: { kind: "error", error: { message: "bad" } } } });
	await settle(() => chunks.length >= 2, "turn/end 应推送增量 patch");
	assert.match(chunks[1], /event: patch/);
	assert.match(chunks[1], /lastTurnEndKind/);
	const beforeClose = chunks.length;
	req.emit("close");
	res.emit("close");
	await emit(runtime, "session/event", { id: "live-1" }, { type: "turn/end", time: 3000, data: { reason: { kind: "completed" } } });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(chunks.length, beforeClose, "已断开连接不再收到广播");
}

console.log("host-reconcile: all assertions passed");
