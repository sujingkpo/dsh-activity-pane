// dsh-activity-pane 宿主侧：完成确认与错误提醒状态（R-01-002/AC-03、AC-05、AC-10～AC-13、R-01-010/AC-06，C-030、C-043），
// 以及会话累计运行时长记账（R-01-020，C-074）。
//
// 职责：
//   1. 订阅 `session/event` 的 `turn/end`，把事件顶层 `time` 登记为会话的 `lastTurnEnd`，
//      并登记回合结束原因 `lastTurnEndKind`（取 `data.reason.kind`，缺失/非法归一
//      `'unknown'`）与 error 回合的错误信息 `lastTurnEndError`（截断至 ERROR_NOTE_MAX）；
//   2. `POST /dsh-activity-pane/api/ack` 写回 `ackedAt`；
//   3. `GET /dsh-activity-pane/api/acks` 全量快照；`GET /dsh-activity-pane/api/acks/stream` SSE 推送
//      （连接即发全量 `state`、变更按会话增量广播 `patch`）。
//   4. 订阅 `session/event` 按回合与等待边界（`approval/asked`–`decided`、`ask_user_question`
//      的 `tool/call`–`tool/result`）配对累计每会话运行过程时长（R-01-020）：
//      持久化于独立 domain 表 `turn_stats`（`{ busyMs, openTurnStart, openWaitStart,
//      openWaitKind, openWaitId, waitedMs, watermarkSeq }`），无记录/水位缺口/水位超前会话经
//      `sessionQuery.listEvents` 懒回填（统一 reconcileTurnStats 收敛，启动扫描强制结算
//      残留开放回合），经 `GET /api/busy` 快照（支持 `?ids=` 裁剪）与 `/busy/stream` SSE 只读下发，
//      无写回路径。
//
// 持久化：storageDomain 声明式 domain 表 `acks`（sessionId → { lastTurnEnd, lastTurnEndKind,
// lastTurnEndError, ackedAt }）与 `dsh_activity_pane_turns` 表 `turn_stats`（sessionId →
// { busyMs, openTurnStart, watermarkSeq }）——domain 无迁移机制（version 不同在 open 时
// 拒绝），新增表必须落在新 domain，不动既有 acks domain。
// 通道增量化（T-188）：插件侧缓存 Map 是内存权威状态与增量广播源——所有读点与读-改-写
// 都在缓存上闭合，变更点同步写缓存后立即广播 patch；KvTable 退化为落盘通道，脏键经
// createDirtyFlusher 尾沿合帧写盘（FLUSH_INTERVAL_MS，内部运行参数非契约）。合帧窗口内
// 进程崩溃至多丢该窗口的落盘写：下次懒回填经 reconcileTurnStats 从事件全量重放自愈
// （R-01-020/AC-04 恢复语义承载，水位不回退）；插件卸载把冲刷与关域合并进同一 disposer 顺序 await。
// 设计约束（C-030）：不写会话日志、不依赖 sessionProjections、不引入客户端轮询；
// 完成提醒成立 = 主会话 && 非 running && 无阻塞等待 && 非委托周期 && lastTurnEnd > ackedAt；
// 错误提醒成立 = 同样的前置条件 && lastTurnEndKind === 'error' && 该回合尚未被确认（与完成提醒
// 共用同一 ack 游标，C-102）。判定在客户端纯函数完成，本侧只维护持久事实与广播。

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
// 配置 schema 用 schemastery（与宿主 dsh-settings 的表单投影同一套 schema 语义：
// .volatile() 标记「可热更新字段」，volatileForm 只投影这些字段）；domain 记录
// schema 仍是 zod——两者用途不同，故分别引入，不复用同一个 z 名字。
import schemastery from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { applyTurnEventToStats, buildChannelPatch, createDirtyFlusher, createSessionEventSerializer, isBusyBoundaryEvent, parseBusyIdsParam, reconcileOrphans, reconcileTurnStats, turnStatsEqual, turnStatsFrom, truncateErrorNote } from './core.mjs'

export const name = 'dsh-activity-pane'
export const inject = ['storageDomain', 'webServer', 'sessionQuery', 'connection']

/** 可配置项（配置通道的 schema 声明，参照 @deepseek-ai/dsh-client-ui-theme 的 Config）：
 *    - paneEnabled：「启用活动会话窗格」——本插件的总开关。false 时窗格 DOM、右栏 tab
 *      类型与正文席位、右栏引导页入口、位置切换入口全部不建立（左右两列都不出现），
 *      宿主侧栏角标与内嵌执行列表仍然保留；重新打开只能走宿主「插件」页的设置卡片
 *      （插件包自己的 configForms 通道，见 src/client.mjs 的 connectPaneSettingsSlot）。
 *    - position：「面板位置」——'left' 停靠会话区左侧、'right' 呈现于宿主右侧栏；
 *    - recentHidden：「隐藏最近历史」——true 时不呈现历史区整段；
 *    - recentCollapsible：「最近历史可折叠」——true 时历史区段头成为折叠开关；
 *    - interactionPrompt：「交互提醒自动弹出」——需要交互的会话阻塞等待满 30 秒仍无人
 *      应答时自动浮出提醒浮层（东家 2026-11-26）；同一批只弹一次，关掉后直到会话集合
 *      变化才再提醒。浮层无遮罩、不抢焦点；关掉即整段不自动浮出（角标与弹窗不受影响）；
 *    - sidebarEntryEnabled：「左侧活动会话入口」——false 时不注册宿主左侧栏的
 *      「活动会话」入口行（点击打开三状态明细弹窗）；窗格与内嵌执行列表不受影响。
 *    五项均为 .volatile()：改动只更新配置值、不重挂插件，浏览器半侧经 configForms
 *    订阅即时生效。
 *    默认值（东家 2026-10-14 反馈后确定）：position='left'、recentHidden=false 等价于
 *    原项目行为；recentCollapsible=true ——「最近历史」默认即可折叠，不再需要先配置。
 *    paneEnabled=true 等价于既有行为；置 false 是「彻底停掉窗格成本、只留宿主侧栏
 *    角标与内嵌执行列表」的开关（东家 2026-11-12 需求）。
 *    注意这里的默认值必须与 src/client.mjs 的 PANE_OPTION_DEFAULTS 保持一致：schema 的
 *    default 永远参与解码，宿主侧这个默认会覆盖浏览器侧的兜底常量。
 *    .description() 的文案由插件设置页卡片自行消费（宿主不自动渲染表单）。
 *    宿主侧不读取配置值：本插件宿主半只做持久事实与广播，配置由浏览器半消费。 */
export const Config = schemastery.object({
	paneEnabled: schemastery.boolean().default(true).volatile().description('启用活动会话窗格：关闭后左右两列都不再出现窗格，宿主右侧栏的本插件 tab 与引导页入口一并撤除；宿主侧栏角标与内嵌执行列表保留。重新打开请回到本页。'),
	position: schemastery.union(['left', 'right']).default('left').volatile().description('面板位置：左侧贴会话区，或停靠到宿主右侧栏。'),
	recentHidden: schemastery.boolean().default(false).volatile().description('隐藏「最近历史」整段。'),
	recentCollapsible: schemastery.boolean().default(true).volatile().description('「最近历史」可否折叠。'),
	interactionPrompt: schemastery.boolean().default(true).volatile().description('需要交互满 30 秒无人应答时自动浮出提醒浮层。'),
	sidebarEntryEnabled: schemastery.boolean().default(true).volatile().description('在宿主左侧栏显示「活动会话」入口（点击打开三状态明细弹窗）。关闭后入口行隐藏，窗格与内嵌执行列表不受影响。'),
})

const API_PATH = '/dsh-activity-pane/api'

/** 落盘合帧间隔（T-188，内部运行参数非契约）：脏键自首标起至该毫秒数的尾沿合并写盘，
 *  落盘延迟上界即该值（flush 耗时挤过尾沿时按剩余时间补排，见 createDirtyFlusher）。 */
const FLUSH_INTERVAL_MS = 500

/** GET /api/busy?ids= 裁剪的 id 数上限（T-188 防御参数）：超过即整体回退全量响应。 */
const BUSY_IDS_MAX = 200

/** 每会话完成/错误登记：lastTurnEnd 最后回合结束时刻（事件 time，毫秒）、
 *  lastTurnEndKind 回合结束原因（completed/blocked/max-tokens/aborted/error/unknown）、
 *  lastTurnEndError error 回合的错误信息（截断，非 error 回合为 null）、ackedAt 确认时刻。
 *  字段全部可选/可空：容纳升级前仅含 { lastTurnEnd, ackedAt } 的旧记录——
 *  dsh-storage-domain 打开时对每条记录做 valueSchema.parse，缺失必填键会以 invalid-record
 *  使整个 domain 打开失败、登记与确认写回永久挂起（C-043 Spec 轴审核发现）；写入侧恒写全字段。 */
const ackRecord = z.object({
	lastTurnEnd: z.number().nullable().optional(),
	lastTurnEndKind: z.string().nullable().optional(),
	lastTurnEndError: z.string().nullable().optional(),
	ackedAt: z.number().nullable().optional(),
})

const domainSpec = defineDomain({
	name: 'dsh_activity_pane',
	version: 1,
	global: { schema: z.object({}), initial: {} },
	tables: {
		acks: domainTable(ackRecord),
	},
})

/** 每会话累计运行时长记账（R-01-020）：busyMs 运行过程时长累计（null=尚无有效计时）、
 *  openTurnStart 当前开放回合起点（无开放回合为 null）、openWaitStart/openWaitKind 当前
 *  未配对等待区间（回合内阻塞等待：approval/question）、waitedMs 本回合已配对等待时长
 *  累计、watermarkSeq 实时登记已覆盖的最大事件 seq（回填与实时登记以水位衔接，seq ≤
 *  watermark 的事件不重复应用）、watermarkTime 水位处事件的时刻（实时登记据此识别 seq
 *  空间重编：低 seq 事件携带比水位更新的时刻，增量口径失效，须全量重放）。全部字段
 *  可选/可空。 */
const turnStatRecord = z.object({
	busyMs: z.number().nullable().optional(),
	openTurnStart: z.number().nullable().optional(),
	openWaitStart: z.number().nullable().optional(),
	openWaitKind: z.string().nullable().optional(),
	openWaitId: z.string().nullable().optional(),
	waitedMs: z.number().nullable().optional(),
	watermarkSeq: z.number().nullable().optional(),
	watermarkTime: z.number().nullable().optional(),
})

/** 独立 domain：dsh-storage-domain 无迁移机制（version 不同在 open 时拒绝），新增表落新 domain，
 *  不动既有 acks domain 的 version 1 medium（C-074）。 */
const turnDomainSpec = defineDomain({
	name: 'dsh_activity_pane_turns',
	version: 1,
	global: { schema: z.object({}), initial: {} },
	tables: {
		turn_stats: domainTable(turnStatRecord),
	},
})

/** 从请求流读取 JSON body；空 body 返回 null。 */
function readJsonBody(req) {
	return new Promise((resolve) => {
		const chunks = []
		req.on('data', (chunk) => chunks.push(chunk))
		req.on('end', () => {
			if (chunks.length === 0) return resolve(null)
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
	// domain 就绪 Promise：路由与事件登记都先等它（storageDomain.open 是异步的）。
	let resolveDomain = null
	const domainReady = new Promise((resolve) => {
		resolveDomain = resolve
	})
	let acks = null // KvTable: sessionId -> { lastTurnEnd, lastTurnEndKind, lastTurnEndError, ackedAt }
	let turnStats = null // KvTable: sessionId -> { busyMs, openTurnStart, watermarkSeq }
	/** 内存权威缓存（T-188）：读点与读-改-写只在缓存上闭合，KvTable 退化为合帧落盘通道
	 *  （domain open 后由 entries() 灌入，此后不回落 KvTable 读）。 */
	const acksState = new Map()
	const turnStatsState = new Map()
	/** 合帧落盘调度器（T-188）：dispose 与 domain.close 合并进同一 disposer 顺序 await——
	 *  cordis 卸载对多个 effect 的 disposer 是 Promise.all 并发，effect 间无顺序保证。 */
	let acksFlusher = null
	let busyFlusher = null
	/** SSE 连接集合：连接即发 `state` 全量，此后变更广播 `patch`。 */
	const streamClients = new Set()
	const busyStreamClients = new Set()
	/** 懒回填单飞：每会话至多一个在途回填，重复触发共享同一 promise（R-01-020/AC-05）。 */
	const backfills = new Map()

	ctx.inject(['storageDomain'], async (domainCtx) => {
		const domain = await domainCtx.storageDomain.open(domainSpec)
		const turnDomain = await domainCtx.storageDomain.open(turnDomainSpec)
		acks = domain.table('acks')
		turnStats = turnDomain.table('turn_stats')
		for (const [id, record] of acks.entries()) acksState.set(id, record)
		for (const [id, record] of turnStats.entries()) turnStatsState.set(id, record)
		acksFlusher = createDirtyFlusher({ flush: (keys) => flushRecords(acks, acksState, keys), intervalMs: FLUSH_INTERVAL_MS })
		busyFlusher = createDirtyFlusher({ flush: (keys) => flushRecords(turnStats, turnStatsState, keys), intervalMs: FLUSH_INTERVAL_MS })
		// 冲刷与关域合并进同一 disposer（T-188）：cordis 卸载对多个 effect 的 disposer 是
		// Promise.all 并发（effect 之间无顺序保证），只有同一 disposer 内的 await 是真串行——
		// 先 await flusher.dispose() 把合帧窗口内的最后一批变更 put 排入域写链并等待完成，
		// 再 domain.close()（幂等：disposal ??= 共享同一 teardown，runClose 先排空已排队写、
		// 后关 unit）；facility 兜底 closeAll 对 double-close 无害。
		ctx.effect(() => async () => {
			await acksFlusher.dispose()
			await domain.close()
		}, 'dsh-activity-pane: acksFlushDomainClose')
		ctx.effect(() => async () => {
			await busyFlusher.dispose()
			await turnDomain.close()
		}, 'dsh-activity-pane: busyFlushDomainClose')
		resolveDomain()
		// 启动对账（R-01-027/AC-03，C-103）：两张表里可能残留已不存在的会话记录——
		// 旧版本没有任何删除路径，实测已积压孤儿记录。以会话服务的完整列表为权威判据，
		// 删掉不在其中的记录；失败只记 warn，留待下次启动再收敛。
		void reconcileOrphanRecords('startup').then(() => {
			// 启动扫描（R-01-020/AC-04）：宿主重启后不存在仍在运行的回合——残留开放回合的
			// 记账按日志最后事件时刻强制结算关闭，否则总耗时按 now − openTurnStart 无限增长。
			// 无 watermarkTime 的存量记录（本字段引入前写入）强制全量重放复核一次——无论重编
			// 后日志 seq 是否已超越旧水位（部分重叠重编）都能收敛，重写后带上该字段、不再
			// 重复扫描；此后重编由实时登记的重编检测承接。必须排在对账之后：扫描会为
			// legacy/openTurnStart 记录重新记账，并行时被删掉的孤儿会被它重新写回（实测 gotcha）。
			for (const [id, record] of turnStatsState) {
				const closeOpenTurn = record?.openTurnStart != null
				const legacy = record?.watermarkTime == null
				if (closeOpenTurn || legacy) ensureTurnStatsFresh(id, { closeOpenTurn, forceFresh: legacy })
			}
		})
	})

	/** 单会话 busy 下发视图（R-01-020）：{ busyMs, openTurnStart, waitedMs, openWaitStart }
	 *  （水位与等待种类为宿主内部记账，不下发）。 */
	function busyRecordView(record) {
		return {
			busyMs: record?.busyMs ?? null,
			openTurnStart: record?.openTurnStart ?? null,
			waitedMs: record?.waitedMs ?? null,
			openWaitStart: record?.openWaitStart ?? null,
		}
	}

	/** 全量 busy 快照：{ [sessionId]: { busyMs, openTurnStart, waitedMs, openWaitStart } }
	 *  （水位与等待种类为宿主内部记账，不下发）。 */
	function busySnapshot() {
		const out = {}
		for (const [id, record] of turnStatsState) out[id] = busyRecordView(record)
		return out
	}

	/** 指定 id 的 busy 下发形状记录（busyViewsById 与 busyRecordView 一名之差消歧：前者
	 *  是 id 集视图、后者是单条归一）。patch 广播源：内部水位字段不下发。 */
	function busyViewsById(ids) {
		const out = {}
		for (const id of ids) {
			const record = turnStatsState.get(id)
			if (record !== undefined) out[id] = busyRecordView(record)
		}
		return out
	}

	/** 向 acks 通道全部连接广播全量 state 帧（R-01-027/AC-02）：删除属「记录消失」，增量 patch
	 *  只有 upserts、无法表达墓碑，故删除后以全量帧让客户端整体收敛（客户端 state 处理器即整体替换）。 */
	function broadcast() {
		const data = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`
		for (const res of streamClients) {
			try {
				res.write(data)
			} catch {
				streamClients.delete(res)
			}
		}
	}

	/** 向 busy 通道全部连接广播全量 state 帧（R-01-027/AC-02）：同 broadcast 的理由。 */
	function broadcastBusy() {
		const data = `event: state\ndata: ${JSON.stringify(busySnapshot())}\n\n`
		for (const res of busyStreamClients) {
			try {
				res.write(data)
			} catch {
				busyStreamClients.delete(res)
			}
		}
	}

	/** 向指定 SSE 连接集合广播增量补丁（T-188）：仅本次变更会话的 upserts；空 patch
	 *  （无有效 upsert）不广播。写失败（连接已断）的连接直接移除。 */
	function broadcastPatch(clients, records, ids) {
		const patch = buildChannelPatch(records, ids)
		if (Object.keys(patch.upserts).length === 0) return
		const data = `event: patch\ndata: ${JSON.stringify(patch)}\n\n`
		for (const res of clients) {
			try {
				res.write(data)
			} catch {
				clients.delete(res)
			}
		}
	}

	/** 合帧落盘（T-188）：flusher 尾沿把脏键集合交给此处逐键写盘。逐键 await 使同批内
	 *  同键 put 串行；批次间经 flusher 的 inflight 互斥串行——同键落盘严格有序，值取
	 *  put 调用瞬间的最新缓存态，磁盘值序列是内存值序列的子序列。写盘失败 logger 告警
	 *  不吞错，内存态（权威状态）继续，下次变更再标脏重写；窗口内进程崩溃由懒回填
	 *  reconcileTurnStats 从事件全量重放自愈（R-01-020/AC-04，水位不回退）。 */
	async function flushRecords(table, cache, keys) {
		for (const id of keys) {
			const record = cache.get(id)
			if (record === undefined) continue
			try {
				await table.put(id, record)
			} catch (error) {
				ctx.logger?.warn?.(`dsh-activity-pane: 合帧落盘失败（${id}）: ${String(error)}`)
			}
		}
	}

	/** 懒回填（R-01-020/AC-05，C-074）：经 sessionQuery.listEvents 读取会话事件，统一经
	 *  reconcileTurnStats 收敛——无记录、水位非法或水位超前于日志最大 seq（事件 seq 空间
	 *  被重编，如 dsh 0.1.5 V3 迁移）的会话自空状态全量重放；已有记录会话仅增量应用
	 *  seq > watermarkSeq 的事件（宿主离线期间经其它入口发生的回合），以水位衔接保证
	 *  不重复、不遗漏。forceFresh：调用侧已证实水位口径失效（实时登记识别出 seq 空间
	 *  重编，或存量记录尚未携带 watermarkTime）时丢弃已有记账、强制从空状态全量重放；
	 *  在途回填不得吞掉该选项——命中时在其完成后补一次强制重放。closeOpenTurn（启动
	 *  扫描）：重放后仍开放的回合按日志最后事件时刻强制结算。读取失败保留已有记账，
	 * 随下次请求重试；会话不存在/已删除时静默跳过。 */
	function ensureTurnStatsFresh(id, { closeOpenTurn = false, forceFresh = false } = {}) {
		if (backfills.has(id)) {
			const inflight = backfills.get(id)
			if (!forceFresh) return inflight
			return inflight.then(() => ensureTurnStatsFresh(id, { closeOpenTurn, forceFresh: true }))
		}
		// 注意 cordis 的 ctx.inject(deps, cb) 语义：cb 的首个实参是**子 Context**，服务挂在它的
		// 同名属性上；把实参当服务对象会抛 cannot get property ... without inject（生产日志曾长期
		// 刷这条告警，见 T-178 审核记录）。
		const promise = new Promise((resolve) => {
			ctx.inject(['sessionQuery'], (childCtx) => {
				resolve(childCtx.sessionQuery)
			})
		}).then(async (sessionQuery) => {
			try {
				await domainReady
				const current = forceFresh ? null : turnStatsState.get(id) ?? null
				const records = await sessionQuery.listEvents(id)
				const next = reconcileTurnStats(current, Array.isArray(records) ? records : [], { closeOpenTurn })
				const changed =
					forceFresh ||
					current === null ||
					next.watermarkSeq !== (current.watermarkSeq ?? null) ||
					!turnStatsEqual(next, current)
				if (changed) {
					// 内存即改（T-188）：回填结果写入权威缓存后立即按变更 id 增量广播；
					// 落盘经 busyFlusher 尾沿合帧，崩溃窗口由懒回填全量重放自愈（R-01-020/AC-04）。
					turnStatsState.set(id, { ...turnStatsFrom(next), watermarkSeq: next.watermarkSeq, watermarkTime: next.watermarkTime })
					busyFlusher?.markDirty(id)
					broadcastPatch(busyStreamClients, busyViewsById([id]), [id])
				}
			} catch (error) {
				ctx.logger?.warn?.(`dsh-activity-pane: busy 回填失败（${id}）: ${String(error)}`)
			} finally {
				backfills.delete(id)
			}
		})
		backfills.set(id, promise)
		return promise
	}

	/** 记录删除单点（R-01-027/AC-02、AC-03，C-103）：从两张表各删一条，失败只记 warn。
	 *  KvTable.delete 幂等（记录不存在返回 false），并发删除同一 id 不会抛错；不依赖返回值
	 *  分支，故启动对账与实时删除可以同时进行。按表分别广播：只删了提醒登记就只推 acks
	 *  通道，避免无变化时向 busy 通道推空帧。 */
	async function dropSessionRecords(id, reason) {
		let removedAck = false
		let removedTurn = false
		try {
			await domainReady
			// 缓存与 KvTable 同删（T-188）：只删表会让 flushRecords/懒回填按缓存写回。
			const tableAck = (await acks.delete(id)) === true
			const stateAck = acksState.delete(id)
			removedAck = tableAck || stateAck
			const tableTurn = (await turnStats.delete(id)) === true
			const stateTurn = turnStatsState.delete(id)
			removedTurn = tableTurn || stateTurn
		} catch (error) {
			ctx.logger?.warn?.(`dsh-activity-pane: 记录清理失败（${id}，${reason}）: ${String(error)}`)
			return
		}
		if (removedAck) broadcast()
		if (removedTurn) broadcastBusy()
	}

	/** 孤儿对账（R-01-027/AC-02、AC-03，C-103）：以会话服务列表为**唯一**权威判据，删掉两表中
	 *  不属于该集合的记录。启动全量对账与 `session/disposed` 的实时复核共用本函数——后者不是
	 *  「删除信号」，只是「值得复核一次」的提示（disposed = live store 移除，日志仍在磁盘的会话
	 *  依旧会被列出），所以也走同一判据。
	 *  「该不该判」的规则收敛在 core 的 `orphanRecordIds`（空集合/非 Set 一律不删）。这里两次保险：
	 *    1. 列表读取失败或非数组 → 整体跳过（此时任何判断都可能是错的）；
	 *    2. 读到的集合为空 → 视为「会话全集尚不可信」跳过并记 warn。持久化后端是可选注入，
	 *       启动瞬间可能还没挂载，此时 listSessions 只并入内存会话，而内存里同样没有会话，
	 *       照删会把两张表清空（ackedAt 不可恢复）。宁可留下孤儿，等下次启动再收敛。
	 *  归档集合不参与判断：归档的会话仍在会话服务列表里，只由客户端显示过滤，记录必须保留。
	 *  @param {string} reason 触发来源（startup / disposed），只用于日志
	 *  @param {string[]|null} onlyIds 非空时只复核这些 id（实时路径），空/缺省即全量对账（启动路径） */
	async function reconcileOrphanRecords(reason, onlyIds = null) {
		try {
			await domainReady
			// 持久化面未就绪时不做判断（C-103）：sessionQuery 的持久化后端是可选注入，
			// 未挂载时 listSessions 只并入内存会话。若内存里恰好有一个刚恢复的会话，集合
			// 非空但极不完整，其余会话的记录会被误判为孤儿——ackedAt 不可恢复。宁可等下次
			// 启动再收敛。
			let persistence = null
			try {
				persistence = ctx.get?.('sessionPersistence') ?? null
			} catch {
				persistence = null
			}
			if (persistence === null || persistence === undefined) {
				ctx.logger?.warn?.(`dsh-activity-pane: 会话持久化未就绪，跳过孤儿对账（${reason}）`)
				return
			}
			// 同步段先取两张表的 id 快照，再 await 会话列表：反过来的话，await 期间新写入的
			// 记录会出现在快照里却不在列表里，被误判成孤儿（T-178 审核 P3）。
			const only = Array.isArray(onlyIds) && onlyIds.length > 0 ? new Set(onlyIds.map((id) => String(id))) : null
			// 两表 id 取「KvTable ∪ 内存缓存」：实时路径的记录可能只在缓存里（未落盘），
			// 而刚写入的也可能只在表里（测试直写表），任一侧缺席都不得漏判孤儿。
			const collectIds = (table, cache) => {
				const ids = new Set()
				for (const [id] of table.entries()) ids.add(String(id))
				for (const id of cache.keys()) ids.add(String(id))
				return [...ids].filter((id) => only === null || only.has(id))
			}
			const ackIds = collectIds(acks, acksState)
			const turnIds = collectIds(turnStats, turnStatsState)
			if (ackIds.length === 0 && turnIds.length === 0) return
			// cordis 的 ctx.inject(deps, cb) 语义：cb 的首个实参是**子 Context**，服务挂在它的同名
			// 属性上。把实参当服务对象会抛 cannot get property ... without inject（本文件历史上
			// busy 懒回填就是这样长期静默失败的，见 T-178 审核记录）。
			const sessionQuery = await new Promise((resolve) => {
				ctx.inject(['sessionQuery'], (childCtx) => {
					resolve(childCtx.sessionQuery)
				})
			})
			// 判断本身交给 core 的 reconcileOrphans（可被单测真正执行到）：它负责读取会话全集、
			// 判定孤儿，并给出「为什么跳过」；这里只负责把决定执行成删除与广播。
			const decision = await reconcileOrphans(ackIds, turnIds, () => sessionQuery.listSessions())
			if (decision.skipped !== null) {
				ctx.logger?.warn?.(`dsh-activity-pane: 跳过孤儿对账（${reason}）：${decision.skipped}`)
				return
			}
			for (const id of decision.deleteIds) await dropSessionRecords(id, reason)
		} catch (error) {
			ctx.logger?.warn?.(`dsh-activity-pane: 孤儿对账失败（${reason}）: ${String(error)}`)
		}
	}

	/** 全量快照：{ [sessionId]: { lastTurnEnd, lastTurnEndKind, lastTurnEndError, ackedAt } }。
	 *  acks 未就绪时缓存为空，返回空对象。旧记录缺新字段时按 null/undefined 下发（客户端判定恒安全）。 */
	function snapshot() {
		const out = {}
		for (const [id, record] of acksState) out[id] = record
		return out
	}

	// turn/end 登记（R-01-002/AC-03、AC-11～AC-13、C-043）：保留既有 ackedAt（回合更替
	// 不清确认游标），lastTurnEnd 前移即让旧提醒失效、新提醒成立；同回合登记结束原因与
	// 错误信息（错误提醒的持久事实来源）。
	// 内存即改（T-188）：await domainReady 之后的读-改-写-标脏-广播是全同步段——单线程
	// 执行内无 await 即不可分割，并发派发下也无读-改-写竞态；事件序 = 派发序 = 缓存变更序
	// = patch 广播序，落盘延后不改变内存权威性（原「put 先落盘后内存」串行点的竞态防护
	// 由同步段取代，见下方实时登记注释的完整论证）。
	ctx.on('session/event', async (session, event) => {
		if (event?.type !== 'turn/end') return
		const time = Number(event.time)
		if (!Number.isFinite(time)) return
		const id = String(session?.id ?? '')
		if (id === '') return
		try {
			await domainReady
			const reason = event.data && typeof event.data === 'object' && event.data.reason && typeof event.data.reason === 'object'
				? event.data.reason
				: null
			const kind = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
			// 错误信息契约仅为字符串（agent-loop 的 LlmError failure.message）；非字符串不展示，
			// 避免界面出现 "[object Object]"（C-043 复审收紧）。
			const errorMessage = kind === 'error' && typeof reason?.error?.message === 'string' ? reason.error.message : ''
			const current = acksState.get(id)
			acksState.set(id, {
				lastTurnEnd: time,
				lastTurnEndKind: kind,
				lastTurnEndError: kind === 'error' && errorMessage !== '' ? truncateErrorNote(errorMessage) : null,
				ackedAt: current?.ackedAt ?? null,
			})
			acksFlusher?.markDirty(id)
			broadcastPatch(streamClients, acksState, [id])
		} catch (error) {
			ctx.logger?.warn?.(`dsh-activity-pane: turn/end 登记失败（${id}）: ${String(error)}`)
		}
	})

	// 累计运行时长实时登记（R-01-020/AC-02、AC-04、AC-05、AC-07，C-074）：turn/start–turn/end
	// 配对记账，回合内阻塞等待经 approval/asked–decided 与 ask_user_question 的 tool/call–
	// tool/result 配对扣除；completed/blocked/max-tokens/aborted/error 全部结束原因均计入；
	// 事件按会话序提交，seq ≤ watermark 的事件幂等跳过；无效果的边界事件（如非提问工具的
	// tool/call）不落盘、不广播；主/子统一登记，过滤由客户端判定。
	// 表内无记录的会话先懒回填存量回合再应用实时事件——否则首个实时事件会以 null 建立记录、
	// 存量回合永远失去补齐机会。
	// 读-改-写经 createSessionEventSerializer 按会话串行：run 内含 await（domainReady、
	// 在途回填、强制重放），串行域保证同一会话的缓存变更按事件序落定（原依赖
	// KvTable.put「先落盘后内存」的串行点防并发丢效果，T-188 解耦后由串行域承接，
	// 机制见 core.mjs 同名 JSDoc）；注册同步进行保持派发序，run 内 catch-all 保证
	// 链不因单事件失败中断。
	const serializeBusyEvent = createSessionEventSerializer()
	ctx.on('session/event', (session, event) => {
		const type = event?.type
		if (!isBusyBoundaryEvent(type)) return
		const seq = Number(event.seq)
		if (!Number.isFinite(seq)) return
		const id = String(session?.id ?? '')
		if (id === '') return
		serializeBusyEvent(id, async () => {
			try {
				await domainReady
				if (!turnStatsState.has(id)) {
					await ensureTurnStatsFresh(id)
				} else {
					// 回填在途时排队等待其写入完成，再按水位应用实时事件，避免回填快照
					// 覆盖（回退）实时事件的效果或造成缺口丢失（R-01-020/AC-04）。
					const inflight = backfills.get(id)
					if (inflight) await inflight
				}
				let current = turnStatsState.get(id)
				if (Number.isFinite(current?.watermarkSeq) && seq <= current.watermarkSeq) {
					// 重编检测（R-01-020/AC-04）：稳定 seq 空间内低水位事件的时刻不可能比水位处
					// 事件更新；时刻反而更新说明事件 seq 空间被重编（如 dsh 0.1.5 V3 迁移），
					// 持久化水位已失效，增量口径不再封死后续事件。无 watermarkTime 的存量记录
					//（本字段引入前写入，其水位未经重编检测校验）同样不可信——两者统一丢弃旧
					// 记账强制全量重放自愈；重放若仍覆盖不到本事件（日志写入滞后），落回下方
					// 正常增量路径应用。
					const time = Number(event.time)
					if (!Number.isFinite(time)) return
					if (Number.isFinite(current.watermarkTime) && time <= current.watermarkTime) return
					await ensureTurnStatsFresh(id, { forceFresh: true })
					current = turnStatsState.get(id)
					if (Number.isFinite(current?.watermarkSeq) && seq <= current.watermarkSeq) return
				}
				const next = applyTurnEventToStats(turnStatsFrom(current), event)
				if (turnStatsEqual(next, current)) {
					// 无效果事件（非提问工具调用、未配对的结算事件等）：不落盘不广播，
					// 水位不前移——重放路径对同类事件同样不改变记账状态，口径一致。
					return
				}
				const time = Number(event.time)
				// 与 reconcile 同口径：时刻无效时保留既有 watermarkTime 不前推（能走到此处的
				// 必为有效果事件、时刻有效，null 分支仅作防御）。
				// 内存即改（T-188）：读-改-写在会话串行域内的权威缓存上闭合——await domainReady、
				// 在途回填等 await 点之后到缓存写入之间无其它 await，缓存变更按事件派发序落定；
				// 事件序 = 串行域执行序 = 缓存变更序 = patch 广播序。落盘延后由 flusher 尾沿
				// 执行：批次间经 inflight 互斥串行，同键 put 值取调用瞬间缓存态，磁盘值序列是
				// 缓存值序列的子序列，最终一致；窗口内崩溃由懒回填重放自愈（R-01-020/AC-04），
				// 不再依赖 KvTable.put 的「先落盘后内存」串行点（该点原本兼作并发读-改-写的
				// 竞态防护，解耦后由串行域 + 同步缓存段取代）。
				turnStatsState.set(id, { ...turnStatsFrom(next), watermarkSeq: seq, watermarkTime: Number.isFinite(time) ? time : turnStatsFrom(current).watermarkTime ?? null })
				busyFlusher?.markDirty(id)
				broadcastPatch(busyStreamClients, busyViewsById([id]), [id])
			} catch (error) {
				ctx.logger?.warn?.(`dsh-activity-pane: 回合统计登记失败（${id}）: ${String(error)}`)
			}
		})
	})

	// 会话移除的实时清理（R-01-027/AC-02，C-103）：`session/disposed` 是**live Session store 移除**，
	// 不等于「不再被会话服务列出」——listSessions = persisted ∪ live，一个已 disposed 但日志仍在
	// 磁盘的主会话仍会被列出（T-178 审核 P1）。因此这里不能直接删，必须复用与启动对账相同的
	// 权威判据：事件到了之后对该 id 做一次列表复核，确实不在列表里才删；acl 复核失败/集合不可信
	// 时一律不删，留待下次启动对账收敛。复核是 fire-and-forget（不阻塞事件派发的其它订阅者）。
	ctx.on('session/disposed', (session) => {
		const id = String(session?.id ?? '')
		if (id === '') return
		void reconcileOrphanRecords('disposed', [id])
	})

	// HTTP API（前缀挂载，handler 内按子路径分发）。
	// A1-08：自定义 webServer 路由不继承宿主鉴权门——每个请求先过
	// connection.requestRejection，401/403 直接拒绝，避免 acks/busy 读写通道
	// 成为绕过 bootstrap token/signed cookie 的安全空洞。
	ctx.webServer.register({
		path: API_PATH,
		handler(req, res) {
			const rejection = ctx.connection?.requestRejection?.(req)
			if (rejection !== undefined) {
				res.writeHead(rejection, { 'Content-Type': 'text/plain' })
				res.end('unauthorized')
				return
			}
			const url = new URL(req.url || '/', 'http://dsh-activity-pane')
			const route = url.pathname.slice(API_PATH.length)
			const method = req.method || 'GET'
			if (route === '/acks' && method === 'GET') {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify(snapshot()))
				return
			}
			if (route === '/acks/stream' && method === 'GET') {
				// SSE：连接即发全量快照，此后每次变更广播；浏览器 EventSource 自动重连，
				// 重连时再收一次全量，状态必然收敛（R-01-002/AC-12）。
				res.writeHead(200, {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					Connection: 'keep-alive',
				})
				const hello = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`
				res.write(hello)
				streamClients.add(res)
				const remove = () => streamClients.delete(res)
				req.on('close', remove)
				res.on('close', remove)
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
						const current = acksState.get(sessionId)
						// 记录已不存在（会话刚被清理，或在飞行的 ack 晚于清理到达，R-01-027/AC-02）：
						// 此时写回只会造出一条没有回合事实的空壳记录（lastTurnEnd 为 null 的记录会被
						// 客户端整条丢弃，却永久占着存储）。按幂等成功返回、不写。
						if (current === undefined || current === null) {
							res.writeHead(200, { 'Content-Type': 'application/json' })
							res.end(JSON.stringify({ ok: true, skipped: 'no-record' }))
							return
						}
						// 确认写回只动 ackedAt：保留回合结束时刻、结束原因与错误信息（C-043）。
						// 内存即改（T-188）：同步写权威缓存后标脏，落盘经 flusher 尾沿合帧。
						const record = {
							lastTurnEnd: current.lastTurnEnd ?? null,
							lastTurnEndKind: current.lastTurnEndKind ?? null,
							lastTurnEndError: current.lastTurnEndError ?? null,
							ackedAt: Date.now(),
						}
						acksState.set(sessionId, record)
						// 确认写回是低频用户动作，直接落盘、不占合帧窗口：ack 游标不可恢复，
						// 丢一次写等于把「已读」状态回退；高频回合记账才走 flusher 合帧。
						await acks.put(sessionId, record)
						broadcastPatch(streamClients, acksState, [sessionId])
						res.writeHead(200, { 'Content-Type': 'application/json' })
						res.end(JSON.stringify({ ok: true }))
					} catch (error) {
						res.writeHead(500, { 'Content-Type': 'application/json' })
						res.end(JSON.stringify({ ok: false, error: String(error) }))
					}
				})
				return
			}
			if (route === '/busy' && method === 'GET') {
				// 只读下发：响应立即返回快照；查询参数 ids（逗号分隔会话 id）指定客户端当前
				// 可见的主会话——响应按 ids 裁剪（解析不出合法 id 或超量形态整体回退全量），
				// 并对其中无记录者触发懒回填（fire-and-forget），回填完成经 /busy/stream
				// 增量 patch 推送（R-01-020/AC-05，T-188）。
				const raw = url.searchParams.get('ids')
				const scopedIds = parseBusyIdsParam(raw, BUSY_IDS_MAX)
				// 回填触发口径与全量时代一致：携带 ids 的请求对每个非空片段（trim 后）都触发
				// ensureTurnStatsFresh——合法与回退（非法/空/超量）形态同口径，重复 id 单飞幂等；
				// 已有记录会话由此补齐宿主离线期间经其它入口发生的回合。
				if (raw !== null) {
					for (const id of raw.split(',')) {
						const trimmed = id.trim()
						if (trimmed !== '') ensureTurnStatsFresh(trimmed)
					}
				}
				if (scopedIds === null) {
					// 非法/空/超量/未携带 ids：响应回全量。
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify(busySnapshot()))
					return
				}
				const full = busySnapshot()
				const scoped = {}
				for (const id of scopedIds) {
					if (Object.hasOwn(full, id)) scoped[id] = full[id]
				}
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify(scoped))
				return
			}
			if (route === '/busy/stream' && method === 'GET') {
				// SSE：连接即发全量快照，此后每次变更广播；浏览器 EventSource 自动重连，
				// 重连时再收一次全量，状态必然收敛。
				res.writeHead(200, {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					Connection: 'keep-alive',
				})
				const hello = `event: state\ndata: ${JSON.stringify(busySnapshot())}\n\n`
				res.write(hello)
				busyStreamClients.add(res)
				const remove = () => busyStreamClients.delete(res)
				req.on('close', remove)
				res.on('close', remove)
				return
			}
			res.writeHead(404, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: false, error: 'not found' }))
		},
	})

	// 卸载：关闭全部 SSE 连接；冲刷与关域的合并 disposer 见 storageDomain 注入回调
	//（cordis 卸载对多个 effect 的 disposer 是 Promise.all 并发，仅同一 disposer 内的
	// await 是真串行，T-188）。
	return () => {
		for (const res of streamClients) {
			try {
				res.end()
			} catch {
				/* 连接已断 */
			}
		}
		streamClients.clear()
		for (const res of busyStreamClients) {
			try {
				res.end()
			} catch {
				/* 连接已断 */
			}
		}
		busyStreamClients.clear()
	}
}