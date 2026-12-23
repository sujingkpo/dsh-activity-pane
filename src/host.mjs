// dsh-live-sessions 宿主侧（精简版）：只保留完成/错误提醒的持久事实与广播通道。
//   - 订阅 session/event 的 turn/end，登记 lastTurnEnd / lastTurnEndKind / lastTurnEndError；
//   - POST /api/ack 写回 ackedAt（保留回合结束事实，只推进确认游标）；
//   - GET /api/acks 全量快照、GET /api/acks/stream SSE 推送（state 全量 + patch 增量）；
//   - 启动与会话移除时按会话服务全集对账，清理不再存在会话的孤儿记录。
// 其余功能（活动窗格、busy 回合统计、设置项等）已移除，不注册任何额外路由或定时任务。

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import schemastery from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { buildChannelPatch, createDirtyFlusher, reconcileOrphans, truncateErrorNote } from './core.mjs'

export const name = 'dsh-live-sessions'
export const inject = ['storageDomain', 'webServer', 'connection']

/** 保留唯一配置项：「左侧活动会话入口」显示开关（默认开启，volatile 热更新）。 */
export const Config = schemastery.object({
	sidebarEntryEnabled: schemastery
		.boolean()
		.default(true)
		.volatile()
		.description('在宿主左侧栏显示「活动会话」入口（点击打开三状态明细弹窗）。关闭后入口行隐藏，内嵌执行列表不受影响。'),
})

const API_PATH = '/dsh-live-sessions/api'
const API_ROUTES = [`${API_PATH}/acks`, `${API_PATH}/acks/stream`, `${API_PATH}/ack`]
const FLUSH_INTERVAL_MS = 500
const BODY_LIMIT_BYTES = 64 * 1024

const ackRecord = z.object({
	lastTurnEnd: z.number().nullable().optional(),
	lastTurnEndKind: z.string().nullable().optional(),
	lastTurnEndError: z.string().nullable().optional(),
	ackedAt: z.number().nullable().optional(),
})

const domainSpec = defineDomain({
	// 内部持久化 domain 名称沿用旧标识，避免升级后丢失已写入的确认记录。
	name: 'dsh_activity_pane',
	version: 1,
	global: { schema: z.object({}), initial: {} },
	tables: {
		acks: domainTable(ackRecord),
	},
})

/** 读取 JSON 请求体；超过上限/畸形/空体均返回 null，避免无界累积请求数据。 */
function readJsonBody(req) {
	return new Promise((resolve) => {
		const chunks = []
		let size = 0
		let tooLarge = false
		req.on('data', (chunk) => {
			if (tooLarge) return
			size += chunk.length
			if (size > BODY_LIMIT_BYTES) {
				tooLarge = true
				chunks.length = 0
				return
			}
			chunks.push(chunk)
		})
		req.on('end', () => {
			if (tooLarge || chunks.length === 0) return resolve(null)
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
			} catch {
				resolve(null)
			}
		})
		req.on('error', () => resolve(null))
	})
}

export function apply(ctx) {
	let resolveDomain = null
	const domainReady = new Promise((resolve) => {
		resolveDomain = resolve
	})
	let acks = null
	const acksState = new Map()
	let flusher = null
	const streamClients = new Set()
	let disposed = false

	async function flushRecords(keys) {
		if (acks === null) return
		for (const id of keys) {
			const record = acksState.get(id)
			if (record === undefined) continue
			try {
				await acks.put(id, record)
			} catch (error) {
				ctx.logger?.warn?.(`dsh-live-sessions: 合帧落盘失败（${id}）: ${String(error)}`)
			}
		}
	}

	ctx.inject(['storageDomain'], async (domainCtx) => {
		let domain = null
		try {
			domain = await domainCtx.storageDomain.open(domainSpec)
			acks = domain.table('acks')
			for (const [id, record] of acks.entries()) acksState.set(String(id), record)
			flusher = createDirtyFlusher({ flush: flushRecords, intervalMs: FLUSH_INTERVAL_MS })
			ctx.effect(() => async () => {
				try {
					await flusher.dispose()
				} finally {
					await domain.close()
				}
			}, 'dsh-live-sessions: acksFlushDomainClose')
		} catch (error) {
			ctx.logger?.warn?.(`dsh-live-sessions: 打开 ack 存储失败: ${String(error)}`)
		} finally {
			resolveDomain()
		}
		if (domain !== null) void reconcileOrphanRecords('startup')
	})

	function snapshot() {
		const out = {}
		for (const [id, record] of acksState) out[id] = record
		return out
	}

	function broadcast() {
		const data = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`
		for (const res of [...streamClients]) {
			try {
				res.write(data)
			} catch {
				streamClients.delete(res)
			}
		}
	}

	function broadcastPatch(ids) {
		const patch = buildChannelPatch(acksState, ids)
		if (Object.keys(patch.upserts).length === 0) return
		const data = `event: patch\ndata: ${JSON.stringify(patch)}\n\n`
		for (const res of [...streamClients]) {
			try {
				res.write(data)
			} catch {
				streamClients.delete(res)
			}
		}
	}

	async function dropRecord(id, reason) {
		if (acks === null) return
		try {
			const tableRemoved = (await acks.delete(id)) === true
			const cacheRemoved = acksState.delete(id)
			if (tableRemoved || cacheRemoved) broadcast()
		} catch (error) {
			ctx.logger?.warn?.(`dsh-live-sessions: 记录清理失败（${id}，${reason}）: ${String(error)}`)
		}
	}

	/** 清理不在会话服务列表中的 ack 记录；持久化未就绪或全集不可信时跳过，宁可留孤儿不误删。 */
	async function reconcileOrphanRecords(reason, onlyIds = null) {
		try {
			await domainReady
			if (acks === null) return
			let persistence = null
			try {
				persistence = ctx.get?.('sessionPersistence') ?? null
			} catch {
				persistence = null
			}
			if (persistence === null || persistence === undefined) {
				ctx.logger?.warn?.(`dsh-live-sessions: 会话持久化未就绪，跳过孤儿对账（${reason}）`)
				return
			}
			const only = Array.isArray(onlyIds) && onlyIds.length > 0 ? new Set(onlyIds.map((id) => String(id))) : null
			const ids = new Set()
			for (const [id] of acks.entries()) ids.add(String(id))
			for (const id of acksState.keys()) ids.add(String(id))
			const ackIds = [...ids].filter((id) => only === null || only.has(id))
			if (ackIds.length === 0) return
			const sessionQuery = await new Promise((resolve) => {
				ctx.inject(['sessionQuery'], (childCtx) => {
					resolve(childCtx.sessionQuery)
				})
			})
			const decision = await reconcileOrphans(ackIds, [], () => sessionQuery.listSessions())
			if (decision.skipped !== null) {
				ctx.logger?.warn?.(`dsh-live-sessions: 跳过孤儿对账（${reason}）：${decision.skipped}`)
				return
			}
			for (const id of decision.deleteIds) await dropRecord(id, reason)
		} catch (error) {
			ctx.logger?.warn?.(`dsh-live-sessions: 孤儿对账失败（${reason}）: ${String(error)}`)
		}
	}

	ctx.on('session/event', async (session, event) => {
		if (disposed || event?.type !== 'turn/end') return
		const time = Number(event.time)
		if (!Number.isFinite(time)) return
		const id = String(session?.id ?? '')
		if (id === '') return
		try {
			await domainReady
			if (acks === null) return
			const reason = event.data && typeof event.data === 'object' && event.data.reason && typeof event.data.reason === 'object'
				? event.data.reason
				: null
			const kind = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
			const errorMessage = kind === 'error' && typeof reason?.error?.message === 'string' ? reason.error.message : ''
			const current = acksState.get(id)
			acksState.set(id, {
				lastTurnEnd: time,
				lastTurnEndKind: kind,
				lastTurnEndError: kind === 'error' && errorMessage !== '' ? truncateErrorNote(errorMessage) : null,
				ackedAt: current?.ackedAt ?? null,
			})
			flusher?.markDirty(id)
			broadcastPatch([id])
		} catch (error) {
			ctx.logger?.warn?.(`dsh-live-sessions: turn/end 登记失败（${id}）: ${String(error)}`)
		}
	})

	ctx.on('session/disposed', (session) => {
		const id = String(session?.id ?? '')
		if (id === '') return
		void reconcileOrphanRecords('disposed', [id])
	})

	function handleApiRequest(req, res) {
			const rejection = ctx.connection?.requestRejection?.(req)
			if (rejection !== undefined) {
				res.writeHead(rejection, { 'Content-Type': 'text/plain' })
				res.end('unauthorized')
				return
			}
			const url = new URL(req.url || '/', 'http://dsh-live-sessions')
			const route = url.pathname.slice(API_PATH.length)
			const method = req.method || 'GET'
			if (route === '/acks' && method === 'GET') {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify(snapshot()))
				return
			}
			if (route === '/acks/stream' && method === 'GET') {
				res.writeHead(200, {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					Connection: 'keep-alive',
				})
				res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`)
				streamClients.add(res)
				const remove = () => streamClients.delete(res)
				req.on('close', remove)
				res.on('close', remove)
				res.on('error', remove)
				return
			}
			if (route === '/ack' && method === 'POST') {
				readJsonBody(req).then(async (body) => {
					const sessionId = body !== null && typeof body?.sessionId === 'string' ? body.sessionId : ''
					if (sessionId === '') {
						res.writeHead(400, { 'Content-Type': 'application/json' })
						res.end(JSON.stringify({ ok: false, error: 'sessionId 缺失或非法' }))
						return
					}
					try {
						await domainReady
						if (acks === null) throw new Error('ack 存储不可用')
						const current = acksState.get(sessionId)
						if (current === undefined || current === null) {
							res.writeHead(200, { 'Content-Type': 'application/json' })
							res.end(JSON.stringify({ ok: true, skipped: 'no-record' }))
							return
						}
						const record = {
							lastTurnEnd: current.lastTurnEnd ?? null,
							lastTurnEndKind: current.lastTurnEndKind ?? null,
							lastTurnEndError: current.lastTurnEndError ?? null,
							ackedAt: Date.now(),
						}
						acksState.set(sessionId, record)
						await acks.put(sessionId, record)
						broadcastPatch([sessionId])
						res.writeHead(200, { 'Content-Type': 'application/json' })
						res.end(JSON.stringify({ ok: true }))
					} catch (error) {
						res.writeHead(500, { 'Content-Type': 'application/json' })
						res.end(JSON.stringify({ ok: false, error: String(error) }))
					}
				})
				return
			}
			res.writeHead(404, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: false, error: 'not found' }))
	}

	ctx.effect(() => {
		const disposers = []
		try {
			for (const path of API_ROUTES) {
				disposers.push(ctx.webServer.register({ kind: 'exact', path, handler: handleApiRequest }))
			}
		} catch (error) {
			for (const dispose of disposers.splice(0)) {
				try {
					dispose()
				} catch {
					/* 清理已注册路由失败时仍抛出原始注册错误 */
				}
			}
			throw error
		}
		return () => {
			for (const dispose of disposers.splice(0)) {
				try {
					dispose()
				} catch {
					/* 插件卸载时保持幂等，不因单个路由释放失败中断其他清理 */
				}
			}
		}
	}, 'dsh-live-sessions: API routes')

	return () => {
		disposed = true
		for (const res of [...streamClients]) {
			try {
				res.end()
			} catch {
				/* 连接已断 */
			}
		}
		streamClients.clear()
	}
}
