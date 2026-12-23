// dsh-activity-pane 浏览器运行时。
//
// 挂载策略：把窗格作为 AppFrame 中 keyed `main` 槽容器的前置兄弟列插入
// （`#root [data-slot="main"] || .parentElement` 即中列 flex，dsh 0.1.5 起原
// `conversation` Slot 迁移为 `main` 的 `conversation` key），让外壳的让步链
// 挤压中间栏；窄屏（<=767px）转为固定抽屉 + 浮动开关按钮。桌面窗格常驻，
// 显隐与展开/收起只由用户操作决定，不随主区域在会话视图与全局面板之间切换
// 而自动隐藏（R-01-007/AC-03、AC-05，C-114）。
//
// 数据来源：DSH 原生 `sessions` / `workspaces` 客户端服务（推送式快照）+ `remote`
// 服务的部署级模型目录（session/modelCatalog）与会话日志分页（session/page，
// Session 格式 V3——快照不再携带会话内容、connection.api 门面移除）+ `jobs` 服务的
// 会话任务 roster（watchRows/state.rows，0.2.0 起 jobsBySession 自列表快照移除）+
// `uiSession.sessionStatus` 统一状态面（running/pendingInteraction/completionUnread，
// 0.2.0 取代 pendingInteractions；0.3.0 起该面为独立服务、注册名不变，经
// sessionStatusService() 两条通道解析）+ 运行中会话的原生订阅（retain 引用的 binding，
// 运行状态面与 eventSource 日志窗口）+ 可选 `modelDirectories` 目录 store 订阅
// （模型选择实时更新），不依赖任何第三方插件数据路由，也不做状态轮询。
//
// 生命周期（dsh 0.2.0，T-170）：`binding()` 只借用已保留代际，插件经
// `sessions.retain(target, { source: "dsh-activity-pane" })` 显式持有可见卡片的
// 会话引用（子代理以 `sessions.subagentAddress()` 解析的持久父地址为 target），
// `reference.ready` 落定后接线 binding.eventSource 日志窗口与 session 运行态订阅；
// 引用随可见性 prune、紧凑档拆窗、服务代际更替与卸载释放。
//
// 回前台自愈（R-01-001/AC-03）：acks/busy 自建 SSE 无条件重建 + 渲染管线补齐 +
// 隐藏时长达到阈值时经软依赖 `connection.reconnect()` 请求壳层重建连接——移动挂起
// 后壳层 gateway 半开死连接无法自检，壳层推送通道（卡片运行状态的唯一来源）的
// 收敛由本通道兜底（R-01-002/AC-12 同族失效的壳层侧补位）。

const name = "dsh-activity-pane";
// remote.session：会话 RPC（目录/日志分页）经 api-remotes 的点分命名空间注入
// （cordis 代理对未注入属性直接抛错，父服务声明不代表子命名空间可用；仅声明
// 子命名空间即可解析，无需再注入父面）。jobs/uiWorkspace：0.2.0 起后台任务
// roster 与会话导航分别由 jobs 服务（dsh-api-job-controller client 半面）与
// uiWorkspace.openSession（dsh-client-ui-workspace）承载。
// dsh 0.3.0：uiSession.sessionStatus 由「uiSession 上的普通属性」变为独立服务
// （同名点分注册），直接读属性会撞 cordis 的服务代理并抛 without inject；该面
// 不进 inject（0.2.x 无此服务名，硬声明会让旧宿主整插件不加载），走软通道解析。
const inject = ["sessions", "workspaces", "uiSession", "remote.session", "jobs", "uiWorkspace"];

const CONVERSATION_SELECTOR = "#root [data-slot=\"main\"]";
const PANE_ATTR = "data-dsh-activity-pane";
const PANE_CLASS = "dap-pane";
const LIST_CLASS = "dap-list";
const RECENT_CLASS = "dap-recent";
const CARD_CLASS = "dap-card";
const STYLE_ID = "dsh-activity-pane-style";
const INSTANCE_KEY = "__dshActivityPaneCleanup";
/** 拖拽调宽的 localStorage 持久化键（R-01-015/AC-04）。 */
const WIDTH_STORAGE_KEY = "dsh-activity-pane:width";
/** 卡片紧凑显示的 localStorage 持久化键（R-01-021/AC-06）。 */
const DENSITY_STORAGE_KEY = "dsh-activity-pane:density";
/** 三档显示的可访问名称用中文标签，键为档位值（R-01-021/AC-01）。 */
const DENSITY_LABELS = { full: "完整", medium: "中间", compact: "紧凑" };
const COLLAPSED_WIDTH = 34;
/** 宿主侧完成确认 API 前缀（C-030）：acks 快照 / SSE 推送 / ack 写回，同源受信。 */
const PANE_API_BASE = "/dsh-activity-pane/api";
// 缩进槽宽：与连接线 CSS 几何耦合（left:-8px = INDENT_PX/2 缩进槽中线，
// top:-6px/bottom:-2px 对应 .dap-list 的 gap:6px），改任一数值须三处同步；
// scripts/check.mjs 有钉住断言。
const INDENT_PX = 16;
const MOBILE_BREAKPOINT = "767px";
/** 运行卡时钟：只要存在运行中会话，就以该周期刷新时长显示。 */
const CLOCK_MS = 1000;
/** 渲染与流式派生的最小合并间隔：事件密集（流式输出）时把渲染/派生频率硬顶在
 *  4Hz——事件率随宿主流式 chunk 数增长，显示粒度（秒级时长走独立 1Hz 时钟、块级
 *  时间线 4Hz 粒度无感）不受影响，而渲染与 O(日志窗口) 派生不再随刷新率与事件率
 *  线性放大（T-127 立项 10Hz；T-185 实测长窗口会话并发流式下折叠占单核 86%
 *  ——活实例 CPU 115.5% × 折叠占比 74.3% 折算——250ms 为折叠频率与流式呈现
 *  粒度的再平衡点，增量派生落地后可回调）。 */
const SYNC_MIN_INTERVAL_MS = 250;
/** 历史卡相对时间与等待卡状态年龄的刷新周期；无需每秒重绘整列。 */
const RECENT_TIME_REFRESH_MS = 60_000;
/** 角标弹窗的三组固定构成（顺序即文档序，段头文案与骨架、渲染共用同一处口径）。 */
const BADGE_MODAL_GROUPS = [
	["running", "运行中"],
	["interaction", "需要交互"],
	["completed", "已完成"],
];
/** 冷数据读取并发池上限：慢网下避免几十张卡片的 models/history 一次性挤占通道。 */
const LOAD_CONCURRENCY = 3;
/** 历史分页每批数量；后续批次只由底部按钮显式加载。 */
const RECENT_PAGE_SIZE = 10;
/** 「回到顶部」悬浮按钮显隐阈值：scrollTop 超过该值（px）时显示（R-01-018/AC-01）。 */
const TOP_THRESHOLD = 200;
/** 面板停靠位置配置的 localStorage 持久化键（left/right 切换）。 */
const POSITION_STORAGE_KEY = "dsh-activity-pane:position";
/** 「启用活动会话窗格」配置的 localStorage 持久化键：false 时窗格整段不建立
 *  （左右两列都不出现），只保留宿主侧栏角标与内嵌执行列表。
 *  键名沿用早期「右栏停靠开关」的字符串：那次实验性写入可能已经落在用户浏览器里，
 *  改名会让旧值变成孤儿键；语义按新口径解释（false = 窗格停用）。 */
const PANE_ENABLED_STORAGE_KEY = "dsh-activity-pane:dock-enabled";
/** 「隐藏最近历史」配置的 localStorage 持久化键。 */
const RECENT_HIDDEN_STORAGE_KEY = "dsh-activity-pane:recent-hidden";
/** 「最近历史可折叠」能力开关的 localStorage 持久化键。 */
const RECENT_COLLAPSIBLE_STORAGE_KEY = "dsh-activity-pane:recent-collapsible";
/** 最近历史折叠态的 localStorage 持久化键（仅折叠能力开启时读写）。 */
const RECENT_COLLAPSED_STORAGE_KEY = "dsh-activity-pane:recent-collapsed";
/** 「交互提醒自动弹出」配置的 localStorage 持久化键（缺省开启）：需要交互的会话
 *  阻塞等待满 INTERACTION_PROMPT_DELAY_MS 仍无人应答时，自动浮出提醒浮层。 */
const INTERACTION_PROMPT_STORAGE_KEY = "dsh-activity-pane:interaction-prompt";
/** 「左侧活动会话入口」配置的 localStorage 持久化键（缺省开启）：false 时宿主左侧栏
 *  不再显示本插件的「活动会话」面板行，角标弹窗也无入口；窗格与内嵌执行列表不受影响。 */
const SIDEBAR_ENTRY_STORAGE_KEY = "dsh-activity-pane:sidebar-entry-enabled";
/** 宿主右侧栏 tab 的注册 id 与 kind：同 id 二次注册会抛错，故取全局唯一常量。 */
const RIGHT_TAB_ID = "dsh-activity-pane";
/** 插件页「本包配置」槽：宿主按包名派发（插件包详情页派发该槽时以包名作 key），
 *  key 必须正好等于包的 package name / 设置命名空间。 */
const PANE_SETTINGS_SLOT = "plugins.bundle.config";
const RIGHT_TAB_KIND = "dsh-activity-pane";
/** 宿主设置命名空间 = profile 补丁条目 id（与 cordis.patch.yml 的 id 保持一致）。 */
const SETTINGS_NAMESPACE = "dsh-activity-pane";
/** 「已完成」分区的 class（在活动区与历史区之间，位于「最近历史」之上）。 */
const DONE_CLASS = "dap-done";
/** 「已完成」分区未读游标的 localStorage 持久化键：sessionId → 已读时的 lastTurnEnd。 */
const DONE_READ_STORAGE_KEY = "dsh-activity-pane:done-read";
/** 「新增」强调动画的时长（与 CSS 的 dap-badge-hop 0.75s × 4 拍对齐，留一帧余量）：
 *  到期摘除属性，使下一次新增能重新触发同一段动画。 */
const BADGE_HIT_MS = 3300;
/** 「需要交互」新增的强调时长（CSS dap-badge-hop-alert 0.65s × 4 拍）：与 BADGE_HIT_MS 同口径。 */
const BADGE_ALERT_HIT_MS = 2900;
/** 交互提醒浮层的触发阈值（ms）：阻塞等待超过该时长仍无人应答即自动浮出（东家
 *  2026-11-26 需求）；浮层同一批只自动弹一次，关掉后直到会话集合变化才再提醒。 */
const INTERACTION_PROMPT_DELAY_MS = 30_000;
/** 迁移后焦点让位定位的有效期（ms）：窗内每次渲染都把焦点卡滚回视口，
 *  覆盖异步详情到达引起的卡片高度变化；超窗即止，不无界追随。 */
const FOCUS_HANDOFF_MS = 800;

/** 宿主侧栏面板 id：同一 id 同时用于 sidebar.panellist 入口行与 main keyed 面板正文。 */
const BADGE_PANEL_ID = "dsh-activity-pane";
/** 宿主侧栏「活动会话」面板行/页面 id 与右栏 tab 的 kind 共用同一身份常量。 */
const BADGE_ROW_ORDER = 5;
/** 宿主侧栏「自动化任务」面板行的各语言标签：内嵌执行列表要插在该行之后。 */
const SCHEDULE_PANEL_LABELS = new Set([
	"自动化任务",
	"Automation tasks",
	"自動化タスク",
	"Tareas de automatización",
	"Tâches d'automatisation",
	"Automatisierungsaufgaben",
	"Задачи автоматизации",
	"Tarefas de automação",
]);
/** 右栏 tab 打开请求的启动竞态重试：最多 RIGHT_TAB_RETRY_MAX 次、间隔
 *  RIGHT_TAB_RETRY_MS（约 1.5s 窗口）。窗口外永不重试——持续重试会让用户
 *  手动关闭的 tab 被反复重新打开。 */
const RIGHT_TAB_RETRY_MAX = 5;
const RIGHT_TAB_RETRY_MS = 300;
/** 面板内配置弹层的开关按钮 class。 */
const SETTINGS_BTN_CLASS = "dap-settings";
/** 呈现与入口相关配置的缺省值。position/recentHidden/paneEnabled 等价于既有行为；
 *  recentCollapsible 按东家 2026-10-14 反馈改为默认开启——「最近历史」段头默认即
 *  折叠开关，折叠能力本身不再需要配置才可用（配置项仍可关掉它）。
 *  paneEnabled=false 是**窗格总开关**（东家 2026-11-12：「停用之后连左侧也不出现，
 *  并且可以在插件设置中设置打开」）：窗格在任何停靠面都不建立，右栏接线（react 探测、
 *  tab 类型与正文席位注册）同样整段跳过；宿主侧栏三状态角标与内嵌执行列表
 *  照常工作（两者都与窗格无关，是停用后仍能回到插件的入口）。 */
const PANE_OPTION_DEFAULTS = Object.freeze({
	position: "left",
	paneEnabled: true,
	recentHidden: false,
	recentCollapsible: true,
	// 交互提醒浮层：需要交互满 30 秒无人应答时自动浮出（东家 2026-11-26 需求）。
	interactionPrompt: true,
	// 左侧「活动会话」入口行（sidebar.panellist）：缺省显示，关闭后仍可从窗格设置或
	// 宿主插件页重新打开。
	sidebarEntryEnabled: true,
});


/** 插件页设置卡片的内联样式（宿主插件页不给外来组件任何样式类，自备一份；
 *  只用作尺寸/配色，全部取宿主别名变量，深浅主题自动跟随）。 */
const PANE_SETTINGS_CSS = `
.dap-settings-card { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24)); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, transparent); }
.dap-settings-card-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, inherit); }
.dap-settings-card-row { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--dsw-alias-label-primary, inherit); cursor: pointer; }
.dap-settings-card-row input { margin: 0; }
.dap-settings-card-note { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-tertiary, rgba(128, 128, 128, 0.9)); }
.dap-settings-card-error { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-state-error-primary, #d9534f); }
`;
/** 回前台壳层连接重建的最小隐藏时长（R-01-001/AC-03 回归修复，T-191）：移动 PWA 挂起
 *  期间壳层 gateway 连接被系统/中间链路掐断，恢复后常呈半开死形态——无 close 事件、
 *  无 online 事件（解锁不触发网络状态翻转），壳层连接层无心跳与可见性处理，推送永久
 *  停滞（与 acks 通道 R-01-002/AC-12 同族失效，但壳层数据通道不经插件自建 SSE）。
 *  窗格在 visible 边沿主动请求 `connection.reconnect()` 兜底重建：generation 中止重建
 *  驱动壳层会话控制流 restart() 重发全量快照，半开与 CLOSED 一并收敛；对健康连接等价
 *  于壳层对 online 事件的既有反应。阈值避开短切 tab 的无谓重连。 */
const RESUME_RECONNECT_MIN_HIDDEN_MS = 30_000;
/** 同一恢复沿去重窗口：visibilitychange 与 bfcache pageshow 可能相继到达，只重建一次。 */
const RESUME_RECONNECT_DEDUPE_MS = 2_000;

const CSS = `
[data-dsh-activity-pane] {
  --dap-width: ${PANE_WIDTH_DEFAULT}px;
  flex: 0 0 var(--dap-width);
  min-width: 0;
  min-height: 0;
  position: relative;
  z-index: 5;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-sizing: border-box;
  border-right: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  background: color-mix(in srgb, currentColor 3%, transparent);
  color: var(--dsw-alias-label-primary, #e8ebf2);
  user-select: none;
}
/* ---- 宿主侧栏三状态角标入口行（sidebar.panellist 注册行内的 glyph）----
   宿主 PanelRow 只给 16/18px 的字形盒，三个带计数的角标放不进一行；因此 glyph 呈现
   三枚状态色点（运行中/需要交互/已完成），精确计数与分组明细在点击后打开的弹窗里，
   以及 glyph 的 aria-label / title 上。色点计数为 0 时置灰、不隐藏（避免布局跳动）；
  「已完成」点的置灰判据是**未读完成数**而非计数（R-01-026/AC-16）：点亮即代表还有没看过的
  完成提醒，全部已读后与计数为 0 同款灰点——无需新增第三种颜色，4px 点也分不清暗绿亮绿。 */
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
/* ---- 角标动效（R-01-026/AC-08、AC-10、AC-17）：三态各用不同通道，全部不使用边框环 ----
  东家 2026-10-28 选型：一次性新增强调走「弹跳（压扁-拉长）」，未读走「完成点慢呼吸」，
  「需要交互」走「三点金色跑马」。原先三处各自套了一圈 border 环（::before 绿环、::after
  金环与白环），环在 18px 字形盒里读不出「一圈光」而更像一条线，故全部改为纯变换/阴影通道。 */
/* 「需要交互」持续强调（R-01-026/AC-08、AC-17）：只要还有待处理的交互（计数 > 0），三枚点
   就错开 0.18s 依次放大提亮，形成循环追逐，直到该计数归零（用户处理完成）。只有已点亮的
   点参与追逐——置灰的点跟着跑会让人误以为那一类也有东西；置灰判据仍按各自计数（已完成按未读数）。
   待处理项要求用户立刻行动，一次性提示到点即灭会让仍未处理的交互重新静默下去，所以用无界动画。
   节奏 1.5s，快于未读完成点的 2.4s 慢呼吸——两条动效靠节奏区分，不靠有无动效区分。
   常驻动效挂在三枚点自身、一次性强调挂在 glyph 盒上，两者属性不同层；为使「新来了一条」
   不与常驻追逐叠成噪声，源码后段的 [data-badge-hit] i[data-tone] { animation: none; }
   在强调播放期间暂停点动效，收口摘属性后自然恢复——仍不需要 JS 在两边做互斥。 */
.dap-badge-glyph[data-badge-awaiting] { color: #ffca4a; }
.dap-badge-glyph[data-badge-awaiting] i[data-on="true"] { animation: dap-badge-await-chase 1.5s ease-in-out infinite; }
.dap-badge-glyph[data-badge-awaiting] i:nth-child(1) { animation-delay: 0s; }
.dap-badge-glyph[data-badge-awaiting] i:nth-child(2) { animation-delay: 0.18s; }
.dap-badge-glyph[data-badge-awaiting] i:nth-child(3) { animation-delay: 0.36s; }
@keyframes dap-badge-await-chase {
  0%, 100% { transform: scale(1); filter: brightness(1); }
  40% { transform: scale(1.9); filter: brightness(2.4); }
}
/* 完成提醒未读提示（R-01-026/AC-10、AC-12、AC-17）：还有未读完成项时，完成色点以 2.4s
   周期慢呼吸（放大 1.2→1.7 倍 + 提亮），用节奏本身表达「有东西等你看」。慢于「需要交互」
   的 1.5s 跑马，两条常驻动效不会互相盖住；全部已读即摘属性，呼吸随之停止、点回到置灰。
   动效只在完成点自身，不套任何外环——18px 盒里的环读起来是一条线，不是一个光晕。 */
.dap-badge-glyph[data-badge-unread] i[data-tone="completed"] { animation: dap-badge-done-breathe 2.4s ease-in-out infinite; }
@keyframes dap-badge-done-breathe {
  0%, 100% { transform: scale(1.2); filter: brightness(1.15); }
  50% { transform: scale(1.7); filter: brightness(2.1); }
}
/* 两态同现时的优先级（R-01-026/AC-17）：「需要交互」要求立刻行动，紧迫度高过「未读」——
   同一枚 glyph 上两者同时成立时，完成点也并入跑马队列（沿用第三位的 0.36s 延迟），不在
   同一组点上同时跑 1.5s 追逐与 2.4s 呼吸两套节奏。选择器与未读规则同特异性，靠位置在后胜出。 */
.dap-badge-glyph[data-badge-awaiting] i[data-tone="completed"][data-on="true"] { animation: dap-badge-await-chase 1.5s ease-in-out 0.36s infinite; }
/* 并入跑马后，未读的完成点不再有慢呼吸可用，改用一枚常驻绿色柔光区分「这枚是未读的完成」——
   阴影画光、不画线，与「不新增边框」的取向一致；全部已读时该点置灰、柔光随之消失。 */
.dap-badge-glyph[data-badge-awaiting][data-badge-unread] i[data-tone="completed"] { box-shadow: 0 0 4px 1.5px rgba(63, 191, 127, 0.75); }
@media (prefers-reduced-motion: reduce) {
  /* 降低动效偏好下只关动效、不关状态：金色与「未读点比已读点更大更亮」必须保留，
     否则状态反馈会随动效一起消失（与等待胶囊 dap-await-pulse 同一条口径）。 */
  .dap-badge-glyph[data-badge-awaiting] i,
  .dap-badge-glyph[data-badge-unread] i[data-tone="completed"] { animation: none; }
  .dap-badge-glyph[data-badge-unread] i[data-tone="completed"] { transform: scale(1.45); filter: brightness(1.62); }
}
/* 「新增」强调：计数增加的那一次播放一次，动画结束后由 JS 摘属性。
   东家 2026-10-28 选型「弹跳」：先上跳并压扁-拉长再落地（squash & stretch），0.75s × 4 拍。
   比单纯放大更像「有东西落进来了」，且完全不依赖额外绘制的圈层。 */
.dap-badge-glyph[data-badge-hit] { animation: dap-badge-hop 0.75s cubic-bezier(0.28, 0.84, 0.42, 1) 4; }
@keyframes dap-badge-hop {
  0%, 100% { transform: translateY(0) scale(1, 1); }
  22% { transform: translateY(-3px) scale(0.9, 1.18); }
  46% { transform: translateY(0) scale(1.18, 0.88); }
  64% { transform: translateY(-1.2px) scale(0.96, 1.08); }
}
/* 「需要交互」新增：金色 + 更大的形变 + 更快的一轮，与运行中/已完成区分开。 */
.dap-badge-glyph[data-badge-hit][data-badge-alert] { animation: dap-badge-hop-alert 0.65s cubic-bezier(0.28, 0.84, 0.42, 1) 4; color: #ffca4a; }
@keyframes dap-badge-hop-alert {
  0%, 100% { transform: translateY(0) scale(1, 1); filter: brightness(1); }
  24% { transform: translateY(-4px) scale(0.86, 1.26); filter: brightness(2.6); }
  48% { transform: translateY(0) scale(1.26, 0.84); filter: brightness(1.3); }
  68% { transform: translateY(-1.6px) scale(0.94, 1.12); filter: brightness(1.9); }
}
/* 一次性强调（data-badge-hit）播放期间接管常驻点动效：两者都改点的 transform，
   同现会叠成噪声（30 秒一次的跳 + 一直在跑的追逐/呼吸同时出现）。这条规则与未读点的
   规则同为「两属性 + 一类型」权重，靠源码位置在后胜出；摘属性后常驻动效自然恢复。 */
.dap-badge-glyph[data-badge-hit] i[data-tone] { animation: none; }

/* 角标面板正文：三组明细，与窗格卡片同一视觉语言。 */
.dap-badge-panel { display: flex; flex-direction: column; gap: 12px; padding: 16px; overflow: auto; }
.dap-badge-group { display: flex; flex-direction: column; gap: 6px; }
.dap-badge-group-title { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; color: color-mix(in srgb, currentColor 58%, transparent); }
.dap-badge-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 5%, transparent);
  color: inherit;
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.dap-badge-item:hover, .dap-badge-item:focus-visible { background: color-mix(in srgb, currentColor 11%, transparent); }
.dap-badge-empty { font-size: 12px; color: color-mix(in srgb, currentColor 42%, transparent); }

/* ---- 三状态角标弹窗（点侧栏「活动会话」入口行打开）----
   遮罩 + 居中对话框；对话框内三组条目，每组一个段头（标题 + 计数）与逐条会话行。
   视觉沿用宿主浮层语言：layer-2 底、圆角、柔和投影与描边全部取宿主主题别名
   （--dsw-alias-*），深浅主题自动跟随；仅在别名缺席的裁剪部署里回落到硬编码值。
   零色字面量的部分（文本/分隔线）用 currentColor 的 mix 派生，主题切换无需改码。 */
.dap-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  /* 遮罩取宿主 layer-1 深压：与宿主其它浮层（菜单/对话框）同一底色族，
     不再自造 #0b0d12 常量，浅色主题下也不会出现偏蓝的暗块。 */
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
/* 降低动效偏好：本插件的入场动画整体关闭（与宿主 reduced-motion 口径一致）。 */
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
/* 标题左侧的状态汇总点：与各分组色相同源，弹窗收起来也能一眼认出是哪三类。 */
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
  /* 段头随滚动吸顶：长列表滚到中段仍能辨认当前分组。 */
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
/* 条目容器：与「段头 → 首条」的 4px 间距同值，接住原先直接挂在分组上的行间距。
   空组时整体隐藏（display:flex 会盖掉 UA 的 [hidden] 规则，故显式声明）。 */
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
/* 条目已读/未读状态文本（R-01-026/AC-09～AC-12）：仅「已完成」组携带。未读为绿底绿字，
   已读为灰字；与状态点形状（实心/空心）和标题字重一起构成三条通道，不只靠颜色。 */
.dap-modal-item-state {
  flex: none; font-size: 10px; line-height: 14px; font-weight: 700;
  border-radius: 999px; padding: 0 6px;
  color: color-mix(in srgb, currentColor 46%, transparent);
}
.dap-modal-item[data-unread] .dap-modal-item-state {
  color: #3fbf7f;
  background: color-mix(in srgb, #3fbf7f 16%, transparent);
}
/* 未读条目：状态点实心并带光晕、标题加粗；已读条目：状态点改空心（用 inset 阴影保持
   7px 占位不变，避免行内元素尺寸跳动）、标题常规字重、整体弱化。 */
.dap-modal-item[data-unread] .dap-modal-dot { box-shadow: 0 0 6px color-mix(in srgb, #3fbf7f 80%, transparent); }
.dap-modal-item[data-unread] .dap-modal-item-title { font-weight: 600; }
/* 已读条目（属性不存在）：标题色调回落、状态点改空心（inset 阴影保持 7px 占位不变）。 */
.dap-modal-item[data-tone="completed"]:not([data-unread]) .dap-modal-item-title { color: color-mix(in srgb, currentColor 62%, transparent); }
.dap-modal-item[data-tone="completed"]:not([data-unread]) .dap-modal-dot {
  background: transparent;
  box-shadow: inset 0 0 0 1.5px color-mix(in srgb, #3fbf7f 50%, transparent);
}
/* 条目行尾的跳转提示：悬停/聚焦才显现，静止时保持列表干净。 */
.dap-modal-item-go {
  flex: none; width: 14px; height: 14px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 40%, transparent));
  opacity: 0; transition: opacity 0.12s ease-out;
}
.dap-modal-item:hover .dap-modal-item-go, .dap-modal-item:focus-visible .dap-modal-item-go { opacity: 1; }
/* ---- 交互提醒浮层（东家 2026-11-26）：需要交互满 30 秒无人应答时自动浮出 ----
   与角标弹窗刻意分开做：无遮罩、不抢焦点、不拦键盘，只贴在侧栏角标旁，列出
   「需要交互」的会话、等待时长与会话正在等的问题（最多 3 条）。同一批只自动
   弹一次；关掉后直到会话集合变化才再提醒。 */
.dap-inprompt {
  position: fixed;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: min(62vh, 460px);
  padding: 12px 12px 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  color: var(--dsw-alias-label-primary, #0f1115);
  box-shadow: var(--dsw-alias-bg-mask-drop, 0 18px 48px rgba(0, 0, 0, 0.28));
  animation: dap-modal-rise 0.16s cubic-bezier(0.2, 0.8, 0.3, 1);
}
.dap-inprompt[hidden] { display: none; }
@media (prefers-reduced-motion: reduce) { .dap-inprompt { animation: none; } }
.dap-inprompt-head { display: flex; align-items: center; gap: 8px; }
.dap-inprompt-head-title { flex: 1; font-size: 13px; font-weight: 700; letter-spacing: 0.02em; }
.dap-inprompt-count {
  min-width: 18px; height: 16px; padding: 0 5px;
  border-radius: 8px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 10px; font-weight: 700; line-height: 1;
  color: #b8831a;
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.dap-inprompt-close {
  display: flex; align-items: center; justify-content: center;
  width: 24px; height: 24px; padding: 0;
  border: 0; border-radius: 8px;
  background: none; color: inherit; cursor: pointer;
  transition: background-color 0.12s ease-out;
}
.dap-inprompt-close:hover, .dap-inprompt-close:focus-visible { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 10%, transparent)); }
.dap-inprompt-body { display: flex; flex-direction: column; gap: 6px; overflow: auto; }
.dap-inprompt-item {
  display: flex; flex-direction: column; gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 3%, transparent);
}
.dap-inprompt-item-head { display: flex; align-items: center; gap: 7px; min-width: 0; }
.dap-inprompt-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #d8a12a; box-shadow: 0 0 6px color-mix(in srgb, #d8a12a 70%, transparent); }
.dap-inprompt-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 600; }
.dap-inprompt-meta { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 48%, transparent)); }
.dap-inprompt-meta[hidden] { display: none; }
.dap-inprompt-go {
  flex: none; margin-left: auto; padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 999px; background: none; color: inherit;
  font: inherit; font-size: 11px; cursor: pointer;
  transition: background-color 0.12s ease-out;
}
.dap-inprompt-go:hover, .dap-inprompt-go:focus-visible { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent)); }
.dap-inprompt-note { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 58%, transparent)); }
.dap-inprompt-note[hidden] { display: none; }
.dap-inprompt-list { margin: 0; padding-left: 16px; font-size: 12px; line-height: 1.55; }
.dap-inprompt-list[hidden] { display: none; }
.dap-inprompt-more { list-style: none; margin-left: -12px; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 48%, transparent)); }
.dap-inprompt-foot { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 44%, transparent)); }

/* ---- 「已完成」分区（位于「最近历史」之上，与活动区/历史区同构）---- */
[data-dsh-activity-pane] .dap-done {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border-top: 1px solid color-mix(in srgb, currentColor 10%, transparent);
  padding: 10px 8px 0;
  margin-top: 10px;
}
[data-dsh-activity-pane] .dap-done[hidden] { display: none; }
[data-dsh-activity-pane] .dap-done-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: color-mix(in srgb, currentColor 52%, transparent);
  text-transform: uppercase;
}
/* 未读/已读标识（R-01-026/AC-09～AC-12）：未读为实心状态色圆点 + 左缘色条 + 加粗标题 +
   末行脉冲；已读为空心圆点 + 无左缘色条 + 常规字重 + 整卡弱化。形状、色条、字重、动效
   四条通道叠加，不只靠颜色区分（颜色对色觉障碍用户不可靠），aria-label 另载文字语义。 */
/* 已读（属性不存在）：空心环。选择器必须带 :not([data-unread]) ——等待卡的状态点规则
   （.dap-card[data-kind="awaiting"] .dap-dot，特异性同为 0-3-0 但定义在后）会把实心
   完成色写回来；带一个属性选择器后特异性 0-4-0，稳定压过它。 */
[data-dsh-activity-pane] .dap-done .dap-card:not([data-unread]) .dap-dot {
  width: 7px;
  height: 7px;
  background: transparent;
  border: 1.5px solid color-mix(in srgb, currentColor 45%, transparent);
  box-shadow: none;
}
[data-dsh-activity-pane] .dap-done .dap-card[data-unread] .dap-dot {
  background: #3fbf7f;
  border-color: #3fbf7f;
  box-shadow: 0 0 7px rgba(88, 201, 143, 0.8);
}
/* 未读条目的左缘色条：贴卡片左缘的 3px 竖条，扫一眼列表即可看出还有哪些没读。
   用 ::before 绘制而非 border-left——等待卡面与当前会话卡的 border-color 是整边简写，
   定义在本规则之后、特异性也更高，边框着色会被它们顶掉（实测当前会话的未读完成卡
   左缘显蓝）；伪元素不受边框层影响，也不占布局（卡片已是 position: relative）。 */
[data-dsh-activity-pane] .dap-done .dap-card[data-unread]::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  border-radius: 14px 0 0 14px;
  background: #3fbf7f;
  pointer-events: none;
}
/* 未读条目标题加粗一档：形状 + 字重 + 色条 + 脉冲四通道，不只靠颜色区分未读/已读。 */
[data-dsh-activity-pane] .dap-done .dap-card[data-unread] .dap-title { font-weight: 600; }
/* 已读条目整体弱化（与最近历史卡同一弱化手法，见 .dap-card[data-kind="recent"]），
   与未读条目拉开层级；已读后末行停止脉冲（门控见下方 data-unread 作用域规则），
   完成提醒由「待你看一眼」转为静止的就绪呈现。悬停时回到可辨的不透明度。 */
[data-dsh-activity-pane] .dap-done .dap-card:not([data-unread]) {
  opacity: 0.72;
}
[data-dsh-activity-pane] .dap-done .dap-card:not([data-unread]):hover {
  opacity: 0.88;
}

/* 新增功能一：停靠在宿主右侧栏 tab 正文内时，窗格不再是中列的 flex 子项，
   不再靠 --dap-width 撑开中列，也不再绘制左缘 1px 分隔线（右栏自身有边界）；
   宽高由右栏面板接管，窗格填满正文容器。 */
/* 右栏停靠时不存在「折叠为窄条」这一形态——右栏由宿主接管宽度与开合
   （面板折叠按钮就在右栏 chrome 上），窗格自身的标题行折叠必须退场：
   提示图标隐藏、标题行不再是可激活控件（JS 侧同步摘掉 role/tabindex 与监听）。
   左右停靠的折叠语义因此各自独立，不互相干扰。 */
[data-dsh-activity-pane][data-dap-docked="right"] .dap-collapse-hint { display: none; }
[data-dsh-activity-pane][data-dap-docked="right"] .dap-titlebar { cursor: default; }
[data-dsh-activity-pane][data-dap-docked="right"] .dap-titlebar:hover { background: none; }
[data-dsh-activity-pane][data-dap-docked="right"] {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  --dap-width: 100%;
  border-right: 0;
  border-left: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  background: transparent;
}
/* 右栏 tab 正文容器：自身不产生内边距与滚动，滚动仍由窗格内的 .dap-scroll 独占。 */
/* 右栏 tab 标题席位：小图标 + 文字同排（与宿主其它侧栏插件的 chip 一致）。 */
.dap-right-title { display: inline-flex; align-items: center; gap: 5px; }
.dap-right-title .dap-badge-glyph { width: 14px; height: 14px; gap: 1px; }
.dap-right-title .dap-badge-glyph i { width: 3px; height: 3px; }
.dap-right-host {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
[data-dsh-activity-pane] .dap-header {
  display: flex;
  align-items: center;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
/* 标题行拆为三部分：最左仓库入口独立区（T-144，与工具区按钮分处标题行两端）、左侧标题区
   （flex:1 占满剩余宽度）整体即收起控件，悬停/聚焦高亮只覆盖标题区
   （R-01-011/AC-03、AC-07、R-01-008/AC-02）；右侧工具区独立，
   不参与标题区的悬停高亮与折叠激活。 */
[data-dsh-activity-pane] .dap-titlebar {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 8px 10px 12px;
  cursor: pointer;
}
[data-dsh-activity-pane] .dap-titlebar:hover,
[data-dsh-activity-pane] .dap-titlebar:focus-visible {
  background: color-mix(in srgb, currentColor 8%, transparent);
}
[data-dsh-activity-pane] .dap-titlebar:focus-visible { outline: none; }
[data-dsh-activity-pane] .dap-count {
  flex: none;
  font-size: 10px;
  line-height: 16px;
  font-weight: 600;
  color: color-mix(in srgb, currentColor 88%, transparent);
  background: color-mix(in srgb, currentColor 12%, transparent);
  border-radius: 999px;
  padding: 0 7px;
}
[data-dsh-activity-pane] .dap-count[data-awaiting] {
  /* 底色/透明度与等待卡完全一致、无描边与外环（R-01-002/AC-06）；脉冲走亮度呼吸而非整体
     不透明度——半透明会让底色透进列头背景；固定 1.2s 并与等待卡末行同步（AC-07、C-065）。
     任一等待行动即脉冲：三类等待行动行为一致（C-037）。
     底色跟随等待构成（C-040、C-043）：默认金（阻塞在即），tone=done 取完成提醒同款暗绿、
     tone=error 取错误提醒同款暗红（错误 > 阻塞 > 完成 优先级）。 */
  background: rgba(42, 40, 30, 0.97);
  animation: dap-await-pulse 1.2s ease-in-out infinite;
}
[data-dsh-activity-pane] .dap-count[data-awaiting][data-tone="done"],
[data-dsh-activity-pane] .dap-rail-count[data-awaiting][data-tone="done"],
.dap-toggle[data-awaiting][data-tone="done"] .dap-toggle-count {
  background: rgba(31, 36, 33, 0.97);
}
[data-dsh-activity-pane] .dap-count[data-awaiting][data-tone="error"],
[data-dsh-activity-pane] .dap-rail-count[data-awaiting][data-tone="error"],
.dap-toggle[data-awaiting][data-tone="error"] .dap-toggle-count {
  background: rgba(37, 31, 32, 0.97);
}
@keyframes dap-await-pulse { 0%,100% { filter: brightness(1); } 50% { filter: brightness(1.3); } }
/* 单一滚动区：活动区与最近历史同一容器滚动；touch-action/overscroll 防止
   触屏滚动穿透到下层页面（移动端「滚的是下面的会话界面」即根因）。 */
[data-dsh-activity-pane] .dap-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  touch-action: pan-y;
  -webkit-overflow-scrolling: touch;
  padding: 0 0 10px;
  /* Keep the native scrollbar just left of the edge handle, as in the host
     sidebar; stable keeps the list geometry unchanged when overflow appears.
     max() 下限 = 调宽手柄宽度（6px）：dsh 0.2.0 起宿主 scrollbar-width token
     收窄到 5px，裸 token 会让手柄压住滚动条命中区（T-170）。 */
  margin-right: max(var(--dsh-scrollbar-width, 8px), 6px);
  scrollbar-gutter: stable;
}
/* 滚动条在滚动或鼠标进入窗格时显示（R-01-004/AC-03，与外壳侧栏一致）：thumb 默认透明，
   经 data-scrolling/data-pointer-inside 显示，悬停时读取主题 hover token。Firefox 路径必须在
   @supports 门内——非 auto 的 scrollbar-color 会让 Chromium 丢弃该元素的 ::-webkit-scrollbar 规则。 */
[data-dsh-activity-pane] .dap-scroll::-webkit-scrollbar-thumb {
  background: transparent;
}
[data-dsh-activity-pane] .dap-scroll[data-scrolling]::-webkit-scrollbar-thumb {
  background: var(--dsh-scrollbar-thumb, color-mix(in srgb, currentColor 25%, transparent));
}
[data-dsh-activity-pane][data-pointer-inside] .dap-scroll::-webkit-scrollbar-thumb {
  background: var(--dsh-scrollbar-thumb, color-mix(in srgb, currentColor 25%, transparent));
}
[data-dsh-activity-pane][data-pointer-inside] .dap-scroll::-webkit-scrollbar-thumb:hover {
  background: var(--dsh-scrollbar-thumb-hover, color-mix(in srgb, currentColor 40%, transparent));
}
@supports not selector(::-webkit-scrollbar) {
  [data-dsh-activity-pane] .dap-scroll { scrollbar-color: transparent transparent; }
  [data-dsh-activity-pane] .dap-scroll[data-scrolling] {
    scrollbar-color: var(--dsh-scrollbar-thumb, color-mix(in srgb, currentColor 25%, transparent)) transparent;
  }
  [data-dsh-activity-pane][data-pointer-inside] .dap-scroll {
    scrollbar-color: var(--dsh-scrollbar-thumb, color-mix(in srgb, currentColor 25%, transparent)) transparent;
  }
}
/* 「回到顶部」（R-01-018）悬浮图标按钮：右缘对齐、28px 圆形、不透明底色。
   默认 hidden，scrollTop 超阈值时由滚动监听揭隐；基类 display:flex 会压过 UA 的
   [hidden] 规则，故显式补 [hidden] 隐藏。 */
[data-dsh-activity-pane] .dap-top {
  position: absolute;
  right: 12px;
  bottom: 12px;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: #1d1f25;
  color: inherit;
  cursor: pointer;
}
[data-dsh-activity-pane] .dap-top[hidden] { display: none; }
[data-dsh-activity-pane] .dap-top:hover,
[data-dsh-activity-pane] .dap-top:focus-visible {
  background: #262932;
}
/* 标题行右侧工具按钮区（R-01-021/AC-05）：固定于行尾、常显档位切换按钮，未来新
   工具按钮统一加入此区；宽度不随悬停态变化，收起方向图标的显隐不挤动本区按钮；
   左缘 padding 12px 与标题区保持充分间隔。收起方向图标（R-01-011/AC-07）是标题区
   的行尾提示：常态宽度为 0 不占位，鼠标悬停或键盘聚焦标题区时在标题区最右端即时
   显现（无过渡动画），离开即隐藏。 */
[data-dsh-activity-pane] .dap-tools {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 10px 12px;
}
[data-dsh-activity-pane] .dap-dock {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: #1d1f25;
  color: inherit;
  cursor: pointer;
}
[data-dsh-activity-pane] .dap-dock:hover,
[data-dsh-activity-pane] .dap-dock:focus-visible {
  background: #262932;
}
/* 位置切换按钮的 hidden 兜底：display:flex 会盖掉 UA 的 [hidden] 规则。
   总开关移到宿主插件设置页后按钮常显，这条留作防御（宿主重排/停靠面切换期
   仍可能临时置 hidden）。 */
[data-dsh-activity-pane] .dap-dock[hidden] { display: none; }
[data-dsh-activity-pane] .dap-settings {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: #1d1f25;
  color: inherit;
  cursor: pointer;
}
[data-dsh-activity-pane] .dap-settings:hover,
[data-dsh-activity-pane] .dap-settings:focus-visible {
  background: #262932;
}
/* 面板设置弹层：贴标题行下缘的浮层，点外部或 Esc 关闭（JS 侧单点收敛）。
   不用宿主 Modal——设置项只有三项，浮层更轻、也不打断窗格布局。 */
[data-dsh-activity-pane] .dap-settings-pop {
  position: absolute;
  top: 38px;
  right: 8px;
  z-index: 20;
  min-width: 190px;
  padding: 6px;
  border: 1px solid color-mix(in srgb, currentColor 17%, transparent);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, #1d1f25);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
[data-dsh-activity-pane] .dap-settings-pop[hidden] { display: none; }
/* 关闭时彻底移出可访问性树与命中测试（display:none 已挡呈现，这里再兜一层）。 */
[data-dsh-activity-pane] .dap-settings-pop[inert] { visibility: hidden; }
[data-dsh-activity-pane] .dap-settings-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
}
[data-dsh-activity-pane] .dap-settings-row:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
/* 同上：display:flex 会盖掉 UA 的 [hidden]，行级隐藏须显式补规则（右栏停用时的位置行）。 */
[data-dsh-activity-pane] .dap-settings-row[hidden] { display: none; }
[data-dsh-activity-pane] .dap-settings-row input { margin: 0; accent-color: #65a0ff; }
[data-dsh-activity-pane] .dap-density {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: #1d1f25;
  color: inherit;
  cursor: pointer;
}
[data-dsh-activity-pane] .dap-density:hover,
[data-dsh-activity-pane] .dap-density:focus-visible {
  background: #262932;
}
/* 仓库入口移至标题行最左独立区（T-144，R-01-022/AC-01）：与右侧工具区的档位切换按钮
   分处标题行两端以消除触屏误触；无描边（T-139），视觉强度弱于带描边的档位切换按钮，仅以不透明
   底色圆形呈现。原依赖 .dap-tools 的 padding 由自身 margin 承担（圆形底色盒不可用
   padding 扩容）；左右 margin 各 12px——右缘与标题区的接缝间距对齐工具区的接缝间距
   （tools padding-left 12px），标题区悬停高亮两侧留白对称（T-146）。 */
[data-dsh-activity-pane] .dap-repo {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 999px;
  background: #1d1f25;
  color: inherit;
  cursor: pointer;
  text-decoration: none;
  margin: 0 12px;
}
[data-dsh-activity-pane] .dap-repo:hover,
[data-dsh-activity-pane] .dap-repo:focus-visible {
  background: #262932;
}
[data-dsh-activity-pane] .dap-collapse-hint {
  margin-left: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 0;
  height: 22px;
  opacity: 0;
  overflow: hidden;
}
[data-dsh-activity-pane] .dap-titlebar:hover .dap-collapse-hint,
[data-dsh-activity-pane] .dap-titlebar:focus-visible .dap-collapse-hint {
  width: 22px;
  opacity: 1;
}
/* 卡片显示档位（R-01-021）：中间档保留标题行、工作区徽标行、等待末行与最近卡
   消息预览行、经渲染层 lastOnly 单行渲染时间线（仅最新一行，AC-08）；完成提醒卡
   末行在中间档收合为单行（见下方 data-wait="done" 作用域规则）；紧凑档在
   中间档基础上再隐藏工作区徽标行、时间线末行、等待末行与消息预览行，仅保留
   标题行（AC-02）——激活跳转逻辑不感知档位，渲染签名含显示档位分量（档位切换
   经 queueSync 触发一轮重渲染）（R-01-021/AC-04）。 */
[data-dsh-activity-pane][data-density="medium"] .dap-card :is(
    .dap-progress,
    .dap-token-stats
  ) {
  display: none;
}
/* 紧凑档整行隐藏次要行（R-01-021/AC-02）：含行内右缘累计运行时长（T-185 移出紧凑
   标题行——时长承载语义由完整/中间档保持，R-01-025/AC-07）；时长节点三档同码
   构建、compact 下随档位隐藏，切回高档随重渲染恢复。 */
[data-dsh-activity-pane][data-density="compact"] .dap-card :is(
    .dap-card-head,
    .dap-trace,
    .dap-subtrace,
    .dap-progress,
    .dap-token-stats,
    .dap-total-time,
    .dap-foot,
    .dap-history-line,
    .dap-note
  ) {
  display: none;
}
/* 中间档完成提醒卡末行收合为单行（R-01-021/AC-08，东家反馈）：末行两行内容
   （「已完成」胶囊行 +「继续对话，或移入历史」与「移入历史」按钮行）冗余，收合为
   单行——「已完成」胶囊居左、按钮 margin-left:auto 居右、正文不再显示；两段包裹层
   以 display: contents 释放为同行 flex 项。选择器以卡片根 data-wait="done" 作用域，
   阻塞/错误提醒卡与完整呈现档的两行结构不受影响，紧凑档仍整体隐藏末行。 */
[data-dsh-activity-pane][data-density="medium"] .dap-card[data-kind="awaiting"][data-wait="done"] .dap-foot {
  flex-direction: row;
  align-items: center;
  gap: 6px;
}
[data-dsh-activity-pane][data-density="medium"] .dap-card[data-kind="awaiting"][data-wait="done"] :is(.dap-await-head, .dap-note-row) {
  display: contents;
}
[data-dsh-activity-pane][data-density="medium"] .dap-card[data-kind="awaiting"][data-wait="done"] .dap-note {
  display: none;
}
[data-dsh-activity-pane][data-density="medium"] .dap-card[data-kind="awaiting"][data-wait="done"] .dap-confirm {
  margin-left: auto;
}
/* 错误提醒卡（C-102）不参与上述收合：错误信息正文是用户判断「是否移入历史」的唯一依据，
   中间档收掉它会让用户看不见错在哪；卡片沿用基础的「胶囊行 + 正文行」两行结构，
   「移入历史」按钮由 .dap-note-row 的既有横向排布落在正文行右侧（R-01-002/AC-09、AC-10）。 */
[data-dsh-activity-pane] .dap-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 8px;
  /* 轨道层的定位包含块（轨道绝对定位在列表坐标系内） */
  position: relative;
}
/* 最近历史区：同一滚动区内的块段；整段可隐藏。 */
[data-dsh-activity-pane] .dap-recent {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border-top: 1px solid color-mix(in srgb, currentColor 10%, transparent);
  padding: 10px 8px 0;
  margin-top: 10px;
}
[data-dsh-activity-pane] .dap-recent[hidden] { display: none; }
/* 新增功能三：最近历史折叠——收起态仅卡片不呈现，段头与「加载更多...」保持可见，
   以便再次点击展开；段头仅在折叠能力开启时呈可点/可键盘激活形态。 */
[data-dsh-activity-pane] .dap-recent[data-recent-folded] .dap-card { display: none; }
[data-dsh-activity-pane] .dap-recent-head[data-foldable] {
  cursor: pointer;
  border-radius: 6px;
  user-select: none;
  /* 背景显隐加一点过渡，避免鼠标扫过时硬切。 */
  transition: background-color 120ms ease, color 120ms ease;
}
[data-dsh-activity-pane] .dap-recent-head[data-foldable]:hover,
[data-dsh-activity-pane] .dap-recent-head[data-foldable]:focus-visible {
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: inherit;
}
[data-dsh-activity-pane] .dap-recent-head[data-foldable]:focus-visible {
  outline: 2px solid color-mix(in srgb, currentColor 45%, transparent);
  outline-offset: 1px;
}
/* 折叠态箭头提示：展开时朝下、收起时朝右，纯装饰（aria-expanded 承载语义）。 */
[data-dsh-activity-pane] .dap-recent-head[data-foldable]::after {
  content: "";
  width: 6px;
  height: 6px;
  margin-left: auto;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(45deg) translate(-1px, -1px);
}
[data-dsh-activity-pane] .dap-recent[data-recent-folded] .dap-recent-head[data-foldable]::after {
  transform: rotate(-45deg);
}
/* 段头内边距（东家反馈：hover 背景贴着文字、四边没有余白，观感差）：
   纵向 5px 给高亮上下留白；横向 10px 让文字与高亮边缘有呼吸。
   横向用 -8px 负外边距抵消所在分区的 8px 内边距（.dap-recent / .dap-done 的 padding），
   于是高亮整行铺满滚动区、而文字仍停在改动前的 x=10（原 padding-left 2px + 分区 8px 同值）——
   文字与下方卡片左缘的对齐关系完全不变，只是高亮变宽变高、不再贴边。
   两个区段头共用这套几何，因此互相对齐。 */
[data-dsh-activity-pane] .dap-recent-head,
[data-dsh-activity-pane] .dap-done-head {
  padding: 5px 10px;
  margin: 0 -8px;
}
[data-dsh-activity-pane] .dap-recent-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: color-mix(in srgb, currentColor 52%, transparent);
  text-transform: uppercase;
}
/* 历史分页只在用户明确激活底部按钮后追加（R-01-019/AC-02）。 */
[data-dsh-activity-pane] .dap-recent-more {
  align-self: center;
  flex: none;
  min-width: 132px;
  padding: 5px 10px;
  border: 1px solid color-mix(in srgb, currentColor 16%, transparent);
  border-radius: 6px;
  background: color-mix(in srgb, currentColor 7%, transparent);
  color: color-mix(in srgb, currentColor 70%, transparent);
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
}
[data-dsh-activity-pane] .dap-recent-more:hover,
[data-dsh-activity-pane] .dap-recent-more:focus-visible {
  background: color-mix(in srgb, currentColor 13%, transparent);
  color: inherit;
}
[data-dsh-activity-pane] .dap-recent-more:focus-visible { outline: 2px solid color-mix(in srgb, currentColor 45%, transparent); outline-offset: 1px; }
[data-dsh-activity-pane] .dap-recent-more[disabled] { cursor: wait; opacity: 0.6; }
[data-dsh-activity-pane] .dap-recent-more[hidden] { display: none; }
/* 段头行尾的「全部已读」小按钮（R-01-026/AC-13）：窗格「已完成」分区段头与弹窗「已完成」
   组段头共用同一套外观——段头右侧、胶囊形、字号与段头同量级；无未读条目时整枚隐藏
   （没有可标记的对象时不占位、也不诱导点击）。按钮只清未读，不等价于「移入历史」。 */
[data-dsh-activity-pane] .dap-read-all,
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
[data-dsh-activity-pane] .dap-read-all:hover,
[data-dsh-activity-pane] .dap-read-all:focus-visible,
.dap-read-all:hover,
.dap-read-all:focus-visible {
  background: color-mix(in srgb, #3fbf7f 26%, transparent);
}
[data-dsh-activity-pane] .dap-read-all:focus-visible,
.dap-read-all:focus-visible { outline: 2px solid color-mix(in srgb, #3fbf7f 55%, transparent); outline-offset: 1px; }
[data-dsh-activity-pane] .dap-read-all[hidden],
.dap-read-all[hidden] { display: none; }
/* 段头行尾的「全部移入历史」入口（R-01-026/AC-14）：与「全部已读」并排，语义更重
   （写回宿主、卡片迁出分区），故用中性次要按钮外观而非绿色——绿色留给「已读」这一
   无副作用的本地动作。它调用的是卡片上同一枚确认写回，不新增解除路径。
   行尾对齐：已读入口在场时由它的 margin-left:auto 顶开，不在场时本按钮自己顶到行尾。 */
[data-dsh-activity-pane] .dap-done-all,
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
[data-dsh-activity-pane] .dap-done-all:hover,
[data-dsh-activity-pane] .dap-done-all:focus-visible,
.dap-done-all:hover,
.dap-done-all:focus-visible {
  background: color-mix(in srgb, currentColor 16%, transparent);
  color: color-mix(in srgb, currentColor 82%, transparent);
}
[data-dsh-activity-pane] .dap-done-all:focus-visible,
.dap-done-all:focus-visible { outline: 2px solid color-mix(in srgb, currentColor 45%, transparent); outline-offset: 1px; }
[data-dsh-activity-pane] .dap-done-all[hidden],
.dap-done-all[hidden] { display: none; }
[data-dsh-activity-pane] .dap-read-all[hidden] ~ .dap-done-all,
.dap-read-all[hidden] ~ .dap-done-all { margin-left: auto; }
/* 折叠：仅桌面生效；窄条 + 竖排标题与计数（R-01-011/AC-04）。 */
[data-dsh-activity-pane] .dap-rail {
  display: none;
  /* 窄条整体（含下方空白）均为展开命中区（R-01-011/AC-04）：撑满窗格高度、内容顶对齐。 */
  flex: 1;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  width: 100%;
  margin: 0;
  padding: 8px 0 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
}
/* 窄条内的「展开」方向提示：与标题行的收起提示互为镜像（箭头指向右侧），
   常态弱化、悬停/聚焦时提亮——给窄条一个明确的「可展开」视觉线索。 */
[data-dsh-activity-pane] .dap-rail-hint {
  display: block;
  color: color-mix(in srgb, currentColor 42%, transparent);
}
[data-dsh-activity-pane][data-collapsed="true"] .dap-rail:hover .dap-rail-hint,
[data-dsh-activity-pane][data-collapsed="true"] .dap-rail:focus-visible .dap-rail-hint {
  color: currentColor;
}
[data-dsh-activity-pane] .dap-rail-count {
  min-width: 22px;
  height: 18px;
  border-radius: 9px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0;
  background: color-mix(in srgb, currentColor 14%, transparent);
}
/* 竖排标题：writing-mode 之后 line-height 是「字距」维度——必须显式给 1.35 左右，
   否则 unset 的 normal（约 1.2em，按横排基准算）会让中文字形上下相互叠压（东家实测）。
   letter-spacing 在竖排里同样作用于字距，取 0.08em 保持呼吸感。 */
[data-dsh-activity-pane] .dap-rail-title {
  writing-mode: vertical-rl;
  text-orientation: upright;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: 0.08em;
  color: color-mix(in srgb, currentColor 58%, transparent);
}
[data-dsh-activity-pane] .dap-rail-count[data-awaiting] {
  background: rgba(42, 40, 30, 0.97);
  animation: dap-await-pulse 1.2s ease-in-out infinite;
}
/* 桌面拖拽调宽手柄（R-01-015）：右缘 6px 透明命中区，拖拽实时写入 --dap-width；
   滚动区在其左侧留出 native scrollbar 命中带，手柄只改变光标、不绘制 hover 高亮；
   折叠窄条与移动端抽屉不提供拖拽（下方两处媒体查询隐藏）。 */
[data-dsh-activity-pane] .dap-resize {
  position: absolute;
  top: 0; right: 0; bottom: 0;
  width: 6px;
  cursor: col-resize;
  touch-action: none;
  z-index: 6;
}
/* 桌面：窗格作为中间列内的真实 flex 行元素参与布局——中间列被置为行方向，
   窗格固定宽、会话区弹性收缩，整个会话内容被真实挤到右边；折叠时收窄为窄条。 */
@media (min-width: 768px) {
  [data-dsh-activity-pane][data-collapsed="true"] { flex-basis: ${COLLAPSED_WIDTH}px; }
  [data-dsh-activity-pane][data-collapsed="true"] .dap-header,
  [data-dsh-activity-pane][data-collapsed="true"] .dap-scroll { display: none; }
  [data-dsh-activity-pane][data-collapsed="true"] .dap-resize { display: none; }
  [data-dsh-activity-pane][data-collapsed="true"] .dap-top { display: none; }
  [data-dsh-activity-pane][data-collapsed="true"] .dap-rail { display: flex; cursor: pointer; }
  /* 与展开态标题行对等的可点反馈（R-01-011/AC-04）：悬停/聚焦高亮。 */
  [data-dsh-activity-pane][data-collapsed="true"] .dap-rail:hover,
  [data-dsh-activity-pane][data-collapsed="true"] .dap-rail:focus-visible {
    background: color-mix(in srgb, currentColor 8%, transparent);
  }
  [data-dsh-activity-pane][data-collapsed="true"] .dap-rail:focus-visible { outline: none; }
}
@media (max-width: ${MOBILE_BREAKPOINT}) {
  [data-dsh-activity-pane] .dap-resize { display: none; }
}
/* 卡片视觉沿用 answer-pet 的多会话卡片设计（MIT 参考，见 README）。 */
[data-dsh-activity-pane] .dap-card {
  position: relative;
  flex: none;
  min-width: 0;
  padding: 9px 11px;
  border-radius: 14px;
  background: rgba(29, 31, 37, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.13);
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.22);
  display: grid;
  gap: 4px;
  cursor: pointer;
}
/* 子代理与后台任务子卡层级连接线（R-01-003/AC-04）：竖轨与横线全部由轨道层整体绘制——
   syncTracks 测量各卡片浮点矩形，trackBoxes 统一取整到 CSS 像素后写入：
   每个母会话一条连续竖轨 .dap-conn-track（母会话底缘 → 末级子卡中心，
   含收口行），每个子卡一条横线 .dap-conn-stub（竖轨右缘 → 子卡左缘）。
   不分段拼接（接缝在随机亚像素相位下断口与重叠并存），也不让 CSS 按小数
   坐标定位任何线段（抗锯齿随机摊薄导致粗细不一、端点方头错位）；统一取整
   使所有线段同相位，且轨道层整体 transform 对齐设备像素网格（层原点随窗
   口/滚动停在任意小数相位，不对齐则 1px 线段粗细不稳），滚动时经 rAF 重
   对齐（T-033）。 */
[data-dsh-activity-pane] .dap-tracks {
  position: absolute;
  inset: 0;
  pointer-events: none;
  /* 性能：轨道层每滚动帧写一次 transform（设备像素对齐），预告合成层避免
     每次写入触发祖先重绘；层内只有 1px 线段，独立层的内存代价可忽略。 */
  will-change: transform;
}
[data-dsh-activity-pane] .dap-conn-track {
  position: absolute;
  width: 1px;
  background: color-mix(in srgb, currentColor 24%, transparent);
  pointer-events: none;
}
[data-dsh-activity-pane] .dap-conn-stub {
  position: absolute;
  height: 1px;
  background: color-mix(in srgb, currentColor 24%, transparent);
  pointer-events: none;
}
[data-dsh-activity-pane] .dap-card:hover {
  border-color: rgba(255, 255, 255, 0.28);
}
[data-dsh-activity-pane] .dap-card:focus-visible {
  outline: 2px solid color-mix(in srgb, currentColor 70%, transparent);
  outline-offset: 2px;
}
[data-dsh-activity-pane] .dap-card[data-kind="subagent"] {
  padding: 6px 10px;
  border-radius: 12px;
  background: rgba(25, 27, 32, 0.95);
}
[data-dsh-activity-pane] .dap-card[data-kind="recent"] {
  padding: 6px 10px;
  border-radius: 12px;
  /* 弱化但可辨（R-01-013/AC-10、AC-11）：opacity 0.8 承载淡化；底色介于窗格底色与
     活动卡（rgba(29,31,37,0.94)）之间——暗于活动卡不抢视线、亮于背景可分辨，
     弱描边勾勒边界，淡化不得使卡片轮廓不可辨。 */
  background: rgba(26, 28, 34, 0.92);
  border-color: rgba(255, 255, 255, 0.08);
  opacity: 0.8;
}
/* 当前会话前台态（R-01-006/AC-01、AC-06，C-115）：窗格最高视觉层——外环、外光晕与
   内发光三层叠加，强调预算落在形状而非铺色。加粗以 box-shadow 外环实现，不改
   border-width 与布局盒；外光晕两侧受 .dap-list 横向 8px 内边距裁切，可见「发光」
   由内发光与外环承担（C-115）。--dap-current-color 供等待当前卡组合规则复用。 */
[data-dsh-activity-pane] .dap-card[data-current] {
  --dap-current-color: #8fbcff;
  border-color: color-mix(in srgb, var(--dap-current-color) 90%, transparent);
  box-shadow:
    0 0 0 1.5px color-mix(in srgb, var(--dap-current-color) 60%, transparent),
    0 0 16px color-mix(in srgb, var(--dap-current-color) 45%, transparent),
    inset 0 0 10px color-mix(in srgb, var(--dap-current-color) 20%, transparent);
}
/* 等待三类卡面按色彩语义分野（R-01-002/AC-03、AC-04、AC-13，C-040、C-043、C-115）：阻塞等待
   采用金色系催促尽快响应（自琥珀 #e8a33d 调亮调纯为金黄 #f5c542，底色同步提亮提黄——
   与旧琥珀底差异须一眼可辨，东家视觉反馈）；完成提醒采用绿色成功
   色系——深色取宿主 success 三级背景同款暗绿（green-900），底色仅保留轻微绿色色偏；
   错误提醒采用红色错误色系（与时间线错误分组行同源 #f06a72），警示会话出错。
   --dap-wait-color 供状态点与末行胶囊共用的类别色相。三类卡整体降权（C-115）：描边统一 34%、外环 22%，底色向
   活动卡底色收窄、投影减弱，不再以整卡铺色压过当前会话前台态；强度一致仅色相随类别区分。 */
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="blocked"],
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="done"],
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="error"] {
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--dap-wait-color) 22%, transparent), 0 4px 12px rgba(0,0,0,.22);
}
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="blocked"] {
  --dap-wait-color: #f5c542;
  border-color: color-mix(in srgb, #f5c542 34%, transparent);
  /* 金黄底：r/g 通道接近（明度较琥珀底更亮）、b 通道明显压低，扫一眼即金黄而非橙棕。 */
  background: rgba(42, 40, 30, 0.97);
}
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="done"] {
  --dap-wait-color: #58c98f;
  border-color: color-mix(in srgb, #58c98f 34%, transparent);
  /* 底色仅保留轻微绿色色偏（g 通道高于 r/b 均值约 +4），且弱于当前会话前台态；
     不用宿主 green-900 全饱和值——整卡大面积铺色时过绿过亮抢视线（东家视觉反馈，C-115）。 */
  background: rgba(31, 36, 33, 0.97);
}
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="error"] {
  --dap-wait-color: #f06a72;
  border-color: color-mix(in srgb, #f06a72 34%, transparent);
  background: rgba(37, 31, 32, 0.97);
}
/* 等待卡同为当前会话时描边/光晕回归蓝色前台态（R-01-006/AC-01、AC-06）：基态 [data-current]
   与 [data-kind="awaiting"] 同优先级且定义在前，深色下被等待色描边顶掉；组合选择器
   （0-4-0）压过两者。等待状态仍由圆点、等待徽标与底色承载。 */
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-current] {
  border-color: color-mix(in srgb, var(--dap-current-color) 90%, transparent);
  box-shadow:
    0 0 0 1.5px color-mix(in srgb, var(--dap-current-color) 60%, transparent),
    0 0 16px color-mix(in srgb, var(--dap-current-color) 45%, transparent),
    inset 0 0 10px color-mix(in srgb, var(--dap-current-color) 20%, transparent);
}
/* 当前会话后台态（R-01-006/AC-03、AC-06，C-115）：选中但主区域显示全局面板——保留蓝色
   可辨、强度低于前台态且不强于等待三类卡。东家反馈后台态蓝框过暗：经确认放开「不得强于等待卡」的比较口径后，
   描边提到 50%、1px 环与 14px 柔光可辨；仍全面低于前台态，且不形成整卡彩色铺面。须定义在等待当前卡组合之后
   （同优先级后定义者胜，完成提醒卡即当前会话时同样转后台态）。 */
[data-dsh-activity-pane] .dap-card[data-current]:not([data-foreground]) {
  border-color: color-mix(in srgb, var(--dap-current-color) 50%, transparent);
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--dap-current-color) 42%, transparent),
    0 0 14px color-mix(in srgb, var(--dap-current-color) 26%, transparent),
    inset 0 0 10px color-mix(in srgb, var(--dap-current-color) 10%, transparent);
}
/* 所有卡片统一提供可见的悬停反馈；不覆盖当前/等待态自身的颜色语义。
   性能：由 filter: brightness(1.12) 改为等效的实色悬停底（基数 29,31,37 提亮 12%）。
   filter 会为该卡片子树建立独立的光栅化/合成步骤，而卡片内有网格、徽标与多条
   1px 描边，滚动中鼠标扫过时逐卡重新光栅化是滚动卡顿的次要来源（浅色主题的
   悬停底来自 var()，无法预算实色，保持 filter 不变）。 */
[data-dsh-activity-pane] .dap-card:hover {
  background: rgba(33, 35, 41, 0.94);
}
/* 打开中提示（东家 2026-10-14 缺陷：「点过的卡一直在闪」）：动画次数与打开重试链的
   时间窗对齐——MAX_OPEN_ATTEMPTS（6）乘 500ms 约 3 秒，取 0.9s 乘 3 次共约 2.7 秒
   （本仓库全局断言禁止 bundle 出现约等于符号，故此处只用文字描述）。
   刻意不用 infinite：无论重试链因何种意外没有收口（宿主未回推 currentId、
   右栏 tab 被换成新会话座、卡片元素被重建后属性滞留），闪烁到点即止，
   残留属性最多只留下一个静态的 0.85 不透明度，不再是无界闪烁。
   属性摘除仍由渲染期执法与 cancelOpenRetry 的收链路径负责（不依赖动画结束）。 */
[data-dsh-activity-pane] .dap-card[data-opening] {
  opacity: 0.85;
  animation: dap-opening 0.9s ease-in-out 3;
}
@keyframes dap-opening { 0%,100% { opacity: 0.95; } 50% { opacity: 0.5; } }
[data-dsh-activity-pane] .dap-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
[data-dsh-activity-pane] .dap-dot {
  width: 7px; height: 7px; flex: none; border-radius: 50%;
  background: #58c98f;
  box-shadow: 0 0 7px rgba(88,201,143,.8);
  animation: dap-pulse 1.2s ease-in-out infinite;
}
@keyframes dap-pulse { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
/* 等待卡标题状态点静止（R-01-002/AC-08，C-040）：闪烁提醒已统一移至卡片末行，
   标题区不再抢眼；状态点只按等待类别着色——阻塞金、完成绿、错误红。 */
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"] .dap-dot {
  animation: none;
  background: var(--dap-wait-color, #58c98f);
  box-shadow: 0 0 8px color-mix(in srgb, var(--dap-wait-color, #58c98f) 85%, transparent);
}
[data-dsh-activity-pane] .dap-card[data-kind="recent"] .dap-dot {
  background: #8a94a3;
  box-shadow: none;
  animation: none;
}
/* 会话卡标题（活动卡、子代理卡与最近卡共用 .dap-title）统一常规字重，不加粗
   （R-01-013/AC-09 及东家 2026-09-11 视觉反馈）；无按卡类的字重覆盖。 */
[data-dsh-activity-pane] .dap-title {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; font-size: 12px; line-height: 16px; font-weight: 400;
}
/* 标题行最右侧的累计运行时长（R-01-020/AC-01）：固定占位不参与标题挤压，
   标题过长时以自身省略号让位；色调弱于标题，不与状态点抢视觉。 */
[data-dsh-activity-pane] .dap-total-time {
  flex: none; margin-left: auto; font-size: 12px; line-height: 16px;
  color: #8a94a3; white-space: nowrap;
}
[data-dsh-activity-pane] .dap-total-time[hidden] { display: none; }
/* 等待卡末行首行「类型胶囊」（R-01-002/AC-01、AC-02、AC-09、AC-13，C-043）：圆底类型
   图标 + 类型文字，色相随等待类别（--dap-wait-color）——阻塞金/完成绿/错误红；
   胶囊为行内元素不自占满宽，随文字内容收缩。 */
[data-dsh-activity-pane] .dap-capsule {
  flex: none; display: inline-flex; align-items: center; gap: 4px;
  font-size: 10px; line-height: 14px; font-weight: 600;
  color: color-mix(in srgb, var(--dap-wait-color, currentColor) 92%, transparent);
  background: color-mix(in srgb, var(--dap-wait-color, currentColor) 14%, transparent);
  border-radius: 999px; padding: 1px 8px 1px 3px;
}
/* 胶囊圆底类型图标：圆形底 + 12px 字形，与卡片其它图标尺度对齐。 */
[data-dsh-activity-pane] .dap-capsule-icon {
  width: 14px; height: 14px; display: inline-flex; align-items: center; justify-content: center;
  border-radius: 50%;
  background: color-mix(in srgb, var(--dap-wait-color, currentColor) 22%, transparent);
}
[data-dsh-activity-pane] .dap-capsule-icon:empty { display: none; }
[data-dsh-activity-pane] .dap-capsule-icon svg { display: block; width: 12px; height: 12px; }
/* 等待三类的末行脉冲（R-01-002/AC-07、AC-08，C-043、C-065；R-01-026/AC-11）：闪烁载体
   为卡片末行——类型胶囊与正文固定以 1.2s 同频同相闪烁；「移入历史」按钮不闪。等待队列
   变化时渲染层将全部末行元素与三处数量胶囊统一重启对相；标题状态点三类均静止。
   已读的完成提醒停止脉冲（东家 2026-10-16 反馈）：已读是本轮明确的「我看到了」动作，
   再闪等于把已处理的状态重新标成待办。故脉冲分两支——阻塞等待与错误提醒（没有已读
   语义、data-unread 属性根本不存在）照旧脉冲；完成提醒只有未读（data-unread 存在，
   与窗格 [data-unread] 同一 toggleAttribute 语义）才脉冲。 */
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"]:not([data-wait="done"]) .dap-foot :is(.dap-capsule, .dap-note),
[data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="done"][data-unread] .dap-foot :is(.dap-capsule, .dap-note) {
  animation: dap-pulse 1.2s ease-in-out infinite;
}
/* 复审修复（C-040、C-043）：状态点光晕三类同强度、仅换色相——阻塞金、完成绿与错误红光晕一致。 */
/* 工作区徽标「图标+文本」双段：文件夹图标与左边栏工作区条目同源（R-01-003/AC-06）；
   名称字号不低于 10.5px（AC-07），行高保持 14px 以维持胶囊与卡片高度。
   着色（AC-08～AC-12）：核心映射提供 12 个前景身份槽与每槽 3 个背景变体；
   深色/浅色主题分别使用前景与背景槽位的 L/C 参数，文字使用前景调色板色，
   底色使用独立背景源色、描边使用前景调色板色，分别在 OKLCH 空间按变体混合强度呈现；前景与背景保持同色相族。 */
[data-dsh-activity-pane] .dap-workspace {
  width: fit-content; max-width: 100%; display: flex; align-items: center; gap: 3px;
  overflow: hidden;
  font-size: 10.5px; line-height: 14px;
  --dap-workspace-color: oklch(
     var(--dap-workspace-dark-l, 0.78)
     var(--dap-workspace-dark-c, 0.16)
     var(--dap-workspace-hue, 235)
   );
  --dap-workspace-background-color: oklch(
     var(--dap-workspace-bg-dark-l, 0.38)
     var(--dap-workspace-bg-dark-c, 0.06)
     var(--dap-workspace-hue, 235)
   );
  color: var(--dap-workspace-color);
  background: color-mix(in oklch, var(--dap-workspace-background-color) var(--dap-workspace-bg-dark-mix, 31%), transparent);
  border: 1px solid color-mix(in oklch, var(--dap-workspace-color) var(--dap-workspace-bg-dark-border-mix, 52%), transparent);
  border-radius: 999px; padding: 0 7px;
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-workspace {
  --dap-workspace-color: oklch(
     var(--dap-workspace-light-l, 0.48)
     var(--dap-workspace-light-c, 0.15)
     var(--dap-workspace-hue, 235)
   );
  --dap-workspace-background-color: oklch(
     var(--dap-workspace-bg-light-l, 0.84)
     var(--dap-workspace-bg-light-c, 0.06)
     var(--dap-workspace-hue, 235)
   );
  background: color-mix(in oklch, var(--dap-workspace-background-color) var(--dap-workspace-bg-light-mix, 27%), transparent);
  border-color: color-mix(in oklch, var(--dap-workspace-color) var(--dap-workspace-bg-light-border-mix, 42%), transparent);
}
[data-dsh-activity-pane] .dap-workspace-icon { flex: none; display: inline-flex; }
[data-dsh-activity-pane] .dap-workspace-icon svg { display: block; }
[data-dsh-activity-pane] .dap-workspace-text {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[data-dsh-activity-pane] .dap-workspace[hidden] { display: none; }
/* 行内工作区名胶囊（R-01-021/AC-10，T-184）：仅紧凑档标题行显示——完整/中间档由
   独立徽标行承担归属标识，行内节点隐藏（形态互斥）；几何/字号/着色全部复用
   .dap-workspace 既有规则（10.5px/14px、胶囊圆角与槽位着色变量），此处只管显隐，
   行尾定位与固定宽见下一条规则（T-185 改行尾固定宽后行内收缩口径作废）。 */
[data-dsh-activity-pane] .dap-row .dap-workspace { display: none; }
/* 行内胶囊行尾固定宽（R-01-021/AC-10，东家反馈 T-185）：宽度固定 84px（border-box，
   含左右内边距 14px）不随名称长度变化，使会话标题起点在各卡间对齐；文字水平居中，
   超长名称由 .dap-workspace-text 既有省略截断承载（R-01-021/AC-10 截断条款）。 */
[data-dsh-activity-pane][data-density="compact"] .dap-row .dap-workspace {
  display: flex; flex: none; width: 84px; box-sizing: border-box; justify-content: center;
}
/* 无归属会话胶囊由渲染层赋 hidden（同徽标行门控），此规则须排在上面 compact
   展示规则之后：同特异性下后者先声明、hidden 态仍由本规则兜底隐藏。 */
[data-dsh-activity-pane] .dap-row .dap-workspace[hidden] { display: none; }
[data-dsh-activity-pane] .dap-card-head {
  display: flex; align-items: center; gap: 6px; min-width: 0;
}
[data-dsh-activity-pane] .dap-card-head .dap-workspace {
  flex: 0 1 auto; min-width: 0;
}
[data-dsh-activity-pane] .dap-model {
  flex: 0 1 auto; max-width: 58%; margin-left: auto;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: color-mix(in srgb, currentColor 72%, transparent);
  font-size: 9.5px; line-height: 14px; text-align: right;
}
[data-dsh-activity-pane] .dap-model:empty { display: none; }
[data-dsh-activity-pane] .dap-note {
  min-width: 0; overflow: hidden;
  font-size: 11px; line-height: 15px;
  color: color-mix(in srgb, currentColor 62%, transparent);
}
/* 待回复卡使用原生列表语义（R-01-002/AC-09，C-064）：单问 ul bullet，多问 ol 编号。 */
[data-dsh-activity-pane] .dap-question-list {
  margin: 0; padding-inline-start: 18px;
}
[data-dsh-activity-pane] .dap-question-list > li { padding-inline-start: 1px; }
[data-dsh-activity-pane] .dap-question-ellipsis { list-style: none; }
/* 等待卡末行两段容器（R-01-002/AC-08、AC-09、AC-13，C-043）：首行类型胶囊、其下为
   正文行（正文文字 + 完成提醒卡的「移入历史」按钮——胶囊与正文同闪，按钮不闪）。 */
[data-dsh-activity-pane] .dap-foot {
  display: flex; flex-direction: column; align-items: flex-start; gap: 4px;
  min-width: 0; margin: 2px 0 0;
}
/* 等待类型胶囊独立同行：耗时回到统计行最右侧，不参与等待脉冲。 */
[data-dsh-activity-pane] .dap-await-head {
  display: flex; align-items: center; gap: 8px; align-self: stretch; min-width: 0;
}
/* 进入状态相对年龄（R-01-002/AC-14）：胶囊右侧裸相对时间，弱化色调不与胶囊争抢，
   不参与等待脉冲；进入状态时刻不可得时隐藏节点，不以虚假时刻冒充。 */
[data-dsh-activity-pane] .dap-await-age {
  flex: none; font-size: 10px; line-height: 14px; white-space: nowrap;
  color: color-mix(in srgb, currentColor 55%, transparent);
}
[data-dsh-activity-pane] .dap-await-age[hidden] { display: none; }
[data-dsh-activity-pane] .dap-note-row {
  display: flex; align-items: center; gap: 6px; min-width: 0; align-self: stretch;
}
[data-dsh-activity-pane] .dap-note-row .dap-note { flex: 1 1 auto; }
[data-dsh-activity-pane] .dap-confirm {
  flex: none; padding: 0 7px; margin: 1px 0;
  font-size: 10.5px; line-height: 16px;
  /* 次要按钮（东家视觉反馈）：文字压暗不与末行提示争抢，悬停略提仍可辨。 */
  color: color-mix(in srgb, currentColor 58%, transparent);
  background: color-mix(in srgb, currentColor 9%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 16%, transparent);
  border-radius: 5px;
  cursor: pointer;
}
[data-dsh-activity-pane] .dap-confirm:hover {
  color: color-mix(in srgb, currentColor 82%, transparent);
  background: color-mix(in srgb, currentColor 14%, transparent);
}
/* 紧凑档标题行 ✓ 确认按钮（R-01-021/AC-02、R-01-002/AC-10，C-105）：与「已完成」胶囊
   共用对勾几何，压暗色调与末行文字按钮同族；按钮 margin-box 20px 使标题行框 16→20px，
   悬停略提。伪元素透明外扩触屏命中区至 24×24（视觉盒 20×18 不变；button 的 UA 默认
   即 border-box，伪元素基准是 padding 盒，与 content-box 口径的基准 20×18 相对）。
   [hidden] 显式覆盖（display 规则优先级高于隐藏属性，惯例同 .dap-await-age）。 */
[data-dsh-activity-pane] .dap-confirm-icon {
  position: relative;
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 20px; height: 18px; margin: 1px 0; padding: 0;
  color: color-mix(in srgb, currentColor 58%, transparent);
  background: color-mix(in srgb, currentColor 9%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 16%, transparent);
  border-radius: 5px;
  cursor: pointer;
}
/* 命中区外扩：inset -4px -3px 基于 padding 盒 18×16（button UA 默认 border-box）解出
   24×24；若渲染环境改用 content-box（基准 20×18）则为 26×26，两种口径均 ≥24×24。
   透明伪元素随按钮激活，不占布局。 */
[data-dsh-activity-pane] .dap-confirm-icon::before {
  content: ""; position: absolute; inset: -4px -3px;
}
[data-dsh-activity-pane] .dap-confirm-icon:hover {
  color: color-mix(in srgb, currentColor 82%, transparent);
  background: color-mix(in srgb, currentColor 14%, transparent);
}
[data-dsh-activity-pane] .dap-confirm-icon[hidden] { display: none; }
/* 运行卡与最近卡统计（对齐 answer-pet 卡片；MIT 参考，见 README）。 */
[data-dsh-activity-pane] .dap-progress {
  display: flex; align-items: center; gap: 7px; min-width: 0;
}
[data-dsh-activity-pane] .dap-progress[hidden] { display: none; }
[data-dsh-activity-pane] .dap-progress .dap-track { flex: 1 1 auto; min-width: 0; }
[data-dsh-activity-pane] .dap-pct {
  flex: none; width: 5ch; font-size: 12px; line-height: 15px; font-weight: 700; text-align: right;
  color: #9fe8c4; font-variant-numeric: tabular-nums; transform: translateY(-1px);
}
[data-dsh-activity-pane] .dap-token-stats {
  display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
  min-width: 0;
  font-size: 10px; line-height: 14px; color: #8f9aaa; font-variant-numeric: tabular-nums;
}
/* 左列超长时省略号截断；时长 flex:none 恒贴最右（R-01-009/AC-05）。 */
[data-dsh-activity-pane] .dap-token-main {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[data-dsh-activity-pane] .dap-token-time { flex: none; }
[data-dsh-activity-pane] .dap-token-stats[hidden] { display: none; }
/* 后台任务数量注（R-01-023/AC-01）：母卡标题行内「后台 ×N」小注，弱化色调不抢标题。 */
[data-dsh-activity-pane] .dap-jobs-chip {
  flex: none; font-size: 10px; line-height: 15px;
  color: color-mix(in srgb, currentColor 55%, transparent);
  font-variant-numeric: tabular-nums;
}
[data-dsh-activity-pane] .dap-jobs-chip[hidden] { display: none; }
/* 等待态数量注闪烁门控（R-01-023/AC-11）：回合已结束（等待态、非阻塞等待）仍有在跑后台
   任务时，卡根打 data-jobs-blink，数量注以 dap-pulse 同节奏闪烁（与 AC-09 状态点同源同周期）；
   自身回合运行中、阻塞等待与最近历史卡不打标（blinking 恒假）。闪烁由 CSS 动画承载，
   不引入 JS 周期性工作（R-01-025/AC-08 静默门禁不受影响）。 */
[data-dsh-activity-pane] .dap-card[data-jobs-blink="true"] .dap-jobs-chip {
  animation: dap-pulse 1.2s ease-in-out infinite;
}
/* 同门控暂停 R-01-009/AC-09 的圆点闪烁承诺：时间线执行中行圆点与卡片标题行状态点
   静止（着色与光晕不变），表明会话当前没有 LLM 活动、仅有后台任务活动；等待态末行
   胶囊与正文的脉冲由完成/错误提醒语义承载（R-01-002/AC-08），不受本条约束。
   状态结束后随卡根属性复位恢复呼吸。 */
[data-dsh-activity-pane] .dap-card[data-jobs-blink="true"] .dap-trace-item[data-status="running"]::before {
  animation: none;
}
[data-dsh-activity-pane] .dap-card[data-jobs-blink="true"] .dap-dot {
  animation: none;
}
/* 后台任务子卡（R-01-023/AC-05、AC-07）：与子代理卡同构的两行卡面，底色在子代理卡
   底色上轻染任务状态点同族的蓝以相互可辨；状态点色随任务状态翻转。
   子卡为纯展示（R-01-023/AC-08）：默认光标，悬停不提供可点反馈。 */
[data-dsh-activity-pane] .dap-card[data-kind="job"] {
  padding: 6px 10px;
  border-radius: 12px;
  background: color-mix(in srgb, #65a0ff 8%, rgba(25, 27, 32, 0.95));
  cursor: default;
}
[data-dsh-activity-pane] .dap-card[data-kind="job"]:hover {
  border-color: rgba(255, 255, 255, 0.13);
  filter: none;
}
/* 任务卡行 1（R-01-023/AC-05、AC-09）：状态点 + 工具名称 + 右缘随时钟时长；工具名不可得时
   文本段隐藏，仅保留状态点与时长。状态点活性脉冲（AC-09）：与运行中主会话卡标题状态点
   同源同节奏（dap-pulse 1.2s），光晕与着色同色相——运行中任务蓝、停止中琥珀。 */
[data-dsh-activity-pane] .dap-card[data-kind="job"] .dap-job-kind {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 11px; line-height: 15px;
}
[data-dsh-activity-pane] .dap-job-dot {
  flex: none; width: 6px; height: 6px; border-radius: 50%;
}
[data-dsh-activity-pane] .dap-job-dot[data-status="running"] {
  background: #65a0ff;
  box-shadow: 0 0 6px rgba(101, 160, 255, 0.8);
}
[data-dsh-activity-pane] .dap-job-dot[data-status="stopping"] { background: #f5a524; box-shadow: 0 0 6px rgba(245, 165, 36, 0.8); }
/* 活性门控（AC-09）：着色、光晕与脉冲只作用于 running/stopping 两个在跑状态，AC 条件由
   CSS 显式表达，不依赖「liveJobs 只收 running/stopping」的跨层隐式前提（双轴复审修复）。 */
[data-dsh-activity-pane] .dap-job-dot[data-status="running"],
[data-dsh-activity-pane] .dap-job-dot[data-status="stopping"] {
  animation: dap-pulse 1.2s ease-in-out infinite;
}
[data-dsh-activity-pane] .dap-job-elapsed {
  flex: none; margin-left: auto; font-size: 10px; line-height: 15px;
  color: color-mix(in srgb, currentColor 55%, transparent); font-variant-numeric: tabular-nums;
}
/* 任务内容行（R-01-023/AC-05、AC-06）：mono 原文单行省略，原生 tooltip 承载完整原文；
   内容不可得时整行 hidden（[hidden] 显式覆盖 display:flex），紧凑档经密度规则隐藏。 */
[data-dsh-activity-pane] .dap-job-content {
  display: flex; align-items: baseline; min-width: 0;
  margin-top: 1px;
}
[data-dsh-activity-pane] .dap-job-content[hidden] { display: none; }
[data-dsh-activity-pane] .dap-card[data-kind="job"] .dap-job-label {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--dsh-font-mono, monospace); font-size: 11px; line-height: 15px;
}
[data-dsh-activity-pane] .dap-history-line {
  display: flex; align-items: center; gap: 4px; height: 15px;
  min-width: 0; overflow: hidden; white-space: nowrap;
  font-size: 10.5px; line-height: 15px; color: color-mix(in srgb, currentColor 68%, transparent);
}
[data-dsh-activity-pane] .dap-history-line[data-role="agent"] { color: color-mix(in srgb, currentColor 54%, transparent); }
[data-dsh-activity-pane] .dap-history-icon {
  flex: none; width: 12px; height: 12px; display: inline-flex;
  align-items: center; justify-content: center;
}
[data-dsh-activity-pane] .dap-history-icon svg { display: block; width: 12px; height: 12px; }
[data-dsh-activity-pane] .dap-history-text {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[data-dsh-activity-pane] .dap-history-label { flex: none; }
[data-dsh-activity-pane] .dap-history-separator {
  width: 2px; height: 2px; flex: none; border-radius: 50%;
  background: #778394;
}
/* 动作时间线：纵向竖线串起圆点（对齐 answer-pet 的 .ap-session-trace，并修正几何细节——
   轨道列从卡片内容左边起步，和标题圆点/状态行/进度条共用左边界；竖线回收为容器级
   整条绘制，节点项只留圆点。时间线节点与 7px 标题点使用同尺寸承载盒（left:0、圆心
   x=3.5），和 1px 竖线保持同一跨 DPR 光栅相位；承载盒 1px border 完全透明，padding-box
   背景只显示内部 5px 圆核，drop-shadow 从圆核 alpha 生成半透明光晕，不显露 7px 盒边界。
   1px 竖线 left:3px（圆心 x=3.5），与圆点严格同圆心。竖线为容器
   ::before 单元素整条绘制（对齐层级连接线 .dap-conn-track 的零拼接原则，T-033）：
   逐项分段曾在接缝处双线叠加、半透明相加成亮带（T-069）。线从容器顶贯穿（穿过首个
   节点圆点并向上引出，表示更早历史被省略），bottom:7px 使终点没入最末圆点内部不外露；
   单项（含加载行）不画线；圆点高处盖线、位于内容区内不被子代理卡 overflow 裁切。 */
[data-dsh-activity-pane] .dap-trace {
  position: relative;   /* 容器级整条竖线的定位基准 */
  display: flex; flex-direction: column; gap: 3px;
  margin: 1px 0 2px;
  min-width: 0;
}
[data-dsh-activity-pane] .dap-trace:empty { display: none; }
/* 单条连续竖线（z-index 低于圆点）：行恒 14px + 间距 3px，最末圆心距容器底 7.5px，
   bottom:7px 使终点没入最末圆点实心核内不外露；:only-child 时无可连接的下一颗圆点，
   沿用原末项不画线语义。 */
[data-dsh-activity-pane] .dap-trace::before,
[data-dsh-activity-pane] .dap-subtrace::before {
  content: ""; position: absolute; left: 3px; top: 0; bottom: 7px;
  width: 1px; z-index: 0;
  background: rgba(126, 147, 177, .3);
}
[data-dsh-activity-pane] .dap-trace:has(> :only-child)::before,
[data-dsh-activity-pane] .dap-subtrace:has(> :only-child)::before { content: none; }
/* 用户消息行标识（C-019、C-022）：行下 1px 中性灰实线下划线，宽度仅为图标+文字的内容
 *  宽度（fit-content 收缩、超长仍按可用宽截断，不贯穿整行），深浅主题各自适配，
 *  不占用状态色（蓝=运行中、绿=完成、红=错误、橙=中断）；浅色主题在覆盖块中改色。
 *  以 bottom 1px 背景渐变画实线而非 border-bottom——border 会把 14px 行高撑成 15px，
 *  破坏圆点/竖线节奏；背景不占盒高。 */
[data-dsh-activity-pane] .dap-trace-item[data-icon="user"] .dap-trace-main {
  width: fit-content;
  max-width: 100%;
  background-image: linear-gradient(rgba(139, 152, 165, .55), rgba(139, 152, 165, .55));
  background-size: 100% 1px;
  background-position: bottom;
  background-repeat: no-repeat;
}
[data-dsh-activity-pane] .dap-trace-item {
  position: relative; display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  column-gap: 7px; min-width: 0;
  padding-left: 14px;   /* 左侧轨道：7px 承载盒、竖线与 7px 标题点共用圆心 x=3.5 */
  color: #c7ced9; font-size: 10px; line-height: 14px;
}
[data-dsh-activity-pane] .dap-trace-item::before {
  content: ""; position: absolute; left: 0; top: 3px;
  width: 7px; height: 7px;
  box-sizing: border-box; border: 1px solid transparent; border-radius: 50%;
  z-index: 1;           /* 圆点盖在竖线上：竖线从圆点中穿过被其遮盖 */
  background-color: #778394; background-clip: padding-box;
  filter: drop-shadow(0 0 1px rgba(119,131,148,.32));
}
[data-dsh-activity-pane] .dap-trace-item[data-status="running"]::before {
  background-color: #65a0ff;
  filter: drop-shadow(0 0 1px rgba(101,160,255,.32)) drop-shadow(0 0 3px rgba(101,160,255,.65));
  animation: dap-pulse 1.15s ease-in-out infinite;
}
[data-dsh-activity-pane] .dap-trace-item[data-status="done"]::before {
  background-color: #58c98f;
}
[data-dsh-activity-pane] .dap-trace-item[data-status="error"]::before {
  background-color: #f06a72;
}
[data-dsh-activity-pane] .dap-trace-item[data-status="stopped"]::before {
  background-color: #f5a524;
}
/* 竖线不在节点项内分段自绘（接缝双线叠加成亮带，T-069），统一由上方容器 ::before
   整条绘制。 */
[data-dsh-activity-pane] .dap-trace-icon {
   width: 14px; height: 14px;   /* 真实 14px 盒：content-box 下 1px padding 会把盒撑成 16px、
                                   抬高时间线行并打破圆点/竖线的 14px 行高几何 */
   flex: none; display: inline-flex;
   align-items: center; justify-content: center; color: #a9b8cc; text-align: center;
 }
[data-dsh-activity-pane] .dap-trace-icon svg {
  display: block; width: 12px; height: 12px;
}
[data-dsh-activity-pane] .dap-trace-main {
  display: flex; align-items: center; gap: 5px; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[data-dsh-activity-pane] .dap-trace-label {
  flex: none; font-weight: 400; color: #c7ced9;
}
[data-dsh-activity-pane] .dap-trace-summary {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: #8f9aaa;
}
/* 镜像原生 ReasoningRow：钉行尾跟随时不渲染省略号（溢出在左侧行首）。 */
[data-dsh-activity-pane] .dap-trace-summary[data-follow="end"] { text-overflow: clip; }
[data-dsh-activity-pane] .dap-trace-detail {
  color: #8f9aaa;
}
[data-dsh-activity-pane] .dap-trace-separator {
  width: 2px; height: 2px; flex: none; border-radius: 50%;
  background: #778394;
}
[data-dsh-activity-pane] .dap-trace-item[data-status="error"] .dap-trace-icon,
[data-dsh-activity-pane] .dap-trace-item[data-status="error"] .dap-trace-label,
[data-dsh-activity-pane] .dap-trace-item[data-status="error"] .dap-trace-summary,
[data-dsh-activity-pane] .dap-trace-item[data-status="error"] .dap-trace-separator {
   color: #f06a72;
}
[data-dsh-activity-pane] .dap-trace-item[data-status="error"] .dap-trace-separator {
   background: currentColor;
}
/* 子代理：同一节点项几何（轨道/圆点在项内自绘，竖线由容器 ::before 整条绘制）；
   去掉容器级 overflow/padding/border，避免把左侧圆点裁掉。文本截断由 .dap-trace-main
   自处理。 */
[data-dsh-activity-pane] .dap-subtrace {
  position: relative;   /* 容器级整条竖线的定位基准 */
  min-width: 0;
  font-size: 10px; line-height: 14px;
  color: color-mix(in srgb, currentColor 72%, transparent);
  margin: 1px 0 0;
}
[data-dsh-activity-pane] .dap-subtrace .dap-trace-item {
  color: inherit;
}
[data-dsh-activity-pane] .dap-track {
  position: relative; height: 5px; border-radius: 6px; overflow: hidden;
  background: rgba(255, 255, 255, 0.11);
}
[data-dsh-activity-pane] .dap-fill {
  position: absolute; inset: 0 auto 0 0; width: 0%;
  border-radius: 6px;
  overflow: hidden;
  box-shadow: 0 0 7px rgba(88, 201, 143, 0.5);
  transition: width 0.45s cubic-bezier(0.22, 1, 0.36, 1);
  /* 进度条仅存于运行卡骨架：会话运行全程持续向右滚动条纹，作为活动标志
     （对齐 answer-pet 的 ap-stripes，R-01-009/AC-08）。 */
  /* 条带载体 ::after 与滚动动画分离（T-128）：background-position 不可合成，
     每帧重绘；改由伪元素 transform 平移承载滚动，fill 只保留 width 过渡与
     裁切，滚动帧全程合成器驱动。 */
}
[data-dsh-activity-pane] .dap-fill::after {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  /* 覆盖 fill 宽度 + 一次位移量：平移全程右缘不落后于 fill 右缘，无缝循环。 */
  width: calc(100% + 40px);
  /* 周期 20px（色带 10px）与原 background-position 实现一致——px 色标不受
     background-size 拉伸（T-128 双轴实测）；translateX(-40px) 恰为 2 个周期，
     无缝且速度 40px/0.8s 与原实现一致。 */
  background: repeating-linear-gradient(90deg, #58c98f 0 10px, #3fbf86 10px 20px);
  animation: dap-stripes 0.8s linear infinite;
}
@keyframes dap-stripes {
  from { transform: translateX(-40px); }
  to { transform: translateX(0); }
}
@media (prefers-reduced-motion: reduce) {
  /* answer-pet 保留状态脉冲/进度条纹；仅关闭宽度过渡，避免状态反馈消失。 */
  [data-dsh-activity-pane] .dap-fill { transition: none; }
}
[data-dsh-activity-pane] .dap-empty {
  padding: 14px 12px; font-size: 12px; text-align: center;
  color: color-mix(in srgb, currentColor 45%, transparent);
}
[data-dsh-activity-pane] .dap-empty[data-mode="loading"] {
  display: flex; align-items: center; justify-content: center; gap: 6px;
}
/* 加载指示：列表/卡片字段在途时的活动图标（R-01-014）。 */
[data-dsh-activity-pane] .dap-spinner,
.dap-toggle .dap-toggle-count .dap-spinner {
  width: 10px; height: 10px; flex: none; border-radius: 50%;
  border: 2px solid color-mix(in srgb, currentColor 25%, transparent);
  border-top-color: color-mix(in srgb, currentColor 85%, transparent);
  animation: dap-spin 0.8s linear infinite;
  box-sizing: border-box;
  display: inline-block;
}
@keyframes dap-spin { to { transform: rotate(360deg); } }
[data-dsh-activity-pane] .dap-model .dap-spinner,
[data-dsh-activity-pane] .dap-history-line .dap-spinner {
  width: 8px; height: 8px; border-width: 1.5px;
}
/* 数量标识加载指示：列表在途时三处徽标内显示活动图标（R-01-014/AC-06）。 */
[data-dsh-activity-pane] .dap-count .dap-spinner,
[data-dsh-activity-pane] .dap-rail-count .dap-spinner,
.dap-toggle .dap-toggle-count .dap-spinner {
  vertical-align: middle;
}
/* 移动端「活动」开关按钮：仅在窄屏显示（桌面隐藏）。呈紧凑形态（仅计数徽标，
   无图标与文字标签，T-162）——面板图标被东家误读为边栏按钮，撤销）。常态嵌入
   宿主头部的标题行行首作为布局子项参与排布（R-01-008/AC-04，T-163；视觉上位于
   左边栏切换按钮右侧，其余头部控件被真实后挤）；标题行不可得且宿主侧栏展开按钮
   在屏时落位 hero 形态贴靠该按钮右侧（T-167）。落位由 placeToggle 驱动
   （data-embedded / data-hero 属性承载）；未落位的开关不进入 DOM（不可嵌即不
   渲染，C-093）。本基规则不再携带 fixed 定位与高层级 z-index：按钮处于 flex
   容器时其 z-index 即使 static 也生效（CSS Flexbox 规范），高层级声明曾使嵌入
   态整体逃逸宿主抽屉之上（T-167 根因）。按钮本体无外层胶囊壳：不携带底色、
   描边与投影（T-168，东家指示只留内部涂色的计数胶囊），可见形态即
   .dap-toggle-count 徽标本体；border:none 与 background:none 显式压掉 UA
   默认按钮壳——appearance:none 不摘除 UA 声明的边框与底色，WebKit 探针实测
   漏出 2px 灰壳；外层命中盒最小 44×38px，内层计数徽标最小 36×24px，
    计数文字 12px、水平 padding 8px（R-01-008/AC-07、C-095）。
   width:max-content + appearance:none + max-width:64px 显式钉宽并钳硬上限；
   两位计数时外层命中盒保持至少 44px 宽，较长计数沿既有上限处理。 */
.dap-toggle {
  display: none;
  align-items: center; gap: 5px;
  min-width: 44px; height: 38px; min-height: 38px; padding: 0;
  appearance: none; white-space: nowrap; width: max-content; max-width: 64px;
  box-sizing: border-box;
  border: none; background: none;
  font-size: 12px; font-weight: 600;
  cursor: pointer;
}
/* 嵌入态：回归文档流参与标题行排布；flex:none + width:max-content +
   max-width:64px 在此重复声明是特异度保险——宿主样式表的 (0,1,1) 级后代规则
   可压过 0-1-0 的基规则，嵌入态处于宿主子树内必须自带 (0,2,0) 钉宽；min-width
   44px、height 38px 与宿主移动控件对齐；右缘 8px 与标题簇分隔。z-index:1 为层级归位
   （T-167）：flex 子项的 z-index 即使 static 也生效，置 1 使按钮略高于行内
   兄弟、仍远低于宿主任何覆盖层（移动壳层抽屉 1300 / 遮罩 1250 / 菜单 1100），
   抽屉滑入即被正常遮挡；同时免疫宿主 header 内 absolute 装饰的意外覆盖。 */
.dap-toggle[data-embedded] {
  position: relative;
  margin-right: 8px;
  flex: none;
  width: max-content; max-width: 64px; min-width: 44px;
  height: 38px; min-height: 38px;
  z-index: 2;
}
/* hero 形态（T-167）：标题行不可得（宿主 data-phase="hero"，英雄页/空白会话）
   时贴靠宿主侧栏展开按钮（dsh-web-mobile ⊡，data-mobile-nav="fab"/"toggle"）
   右侧 8px 并垂直居中，几何由 placeToggle 内联钉死（T-164 策略），此处承载
   position 缺省。z-index:1060 等同页面内容层：低于壳层遮罩（1250）、宿主抽屉
   （1300）与宿主菜单（1100，抽屉打开期间壳层把宿主浮层抬至 1400 同样盖住它），
   抽屉滑入即被逐步遮挡；数值耦合 dsh-web-mobile 层契约，壳层改版会漂移，记录
   为边界（同 T-165 判据耦合）。 */
.dap-toggle[data-hero] {
  position: absolute;
  z-index: 1060;
}
.dap-toggle .dap-toggle-count {
  display: inline-flex; align-items: center; justify-content: center;
  box-sizing: border-box; min-width: 36px; max-width: 64px; height: 24px;
  line-height: 24px; text-align: center; border-radius: 999px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  background: color-mix(in srgb, currentColor 16%, transparent);
  padding: 0 8px; font-size: 12px; font-weight: 700;
}
/* 徽标等待态：执行色底 + 呼吸动画（有待执行行动时点亮）。 */
.dap-toggle[data-awaiting] .dap-toggle-count {
  background: rgba(42, 40, 30, 0.97);
  animation: dap-await-pulse 1.2s ease-in-out infinite;
}
/* 移动端抽屉透明遮罩：抽屉打开时铺满视口、点击收起抽屉（R-01-008/AC-03）。
   完全透明不占布局；z-index 介于主会话与抽屉（2147482990）之间；抽屉打开期间
   浮动开关隐藏（见 .dap-toggle[data-drawer-open]，R-01-008/AC-05），关闭由
   标题行激活（无独立 × 关闭按钮，T-137）与遮罩承担；桌面断点外由媒体查询保持隐藏。 */
.dap-backdrop {
  position: fixed; inset: 0;
  z-index: 2147482989;
  background: transparent;
  display: none;
}
/* 活动区↔历史区迁移动画（R-01-010/AC-07、AC-10）：旧卡克隆 ghost 挂载于窗格元素内
   （卡片样式经 [data-dsh-activity-pane] 作用域自然生效），以 absolute 覆盖层从原矩形
   FLIP 平移并形变至目标区卡片矩形，到位后再淡出、真卡同步淡入；ghost 生命周期由
   transitionend 收口。迁移帧内位置受影响的其它卡片（含历史区段头）经 dap-shift
   反向位移平滑归位，不瞬间跳变。prefers-reduced-motion 时 JS 侧整体跳过（不创建
   ghost、不加 dap-move-in、不量取受影响卡片矩形）。 */
[data-dsh-activity-pane] > .dap-move-ghost {
  position: absolute;
  z-index: 6;
  margin: 0;
  pointer-events: none;
  transition: transform 0.3s ease, width 0.3s ease, height 0.3s ease, opacity 0.1s ease 0.2s;
}
[data-dsh-activity-pane] .dap-move-in {
  animation: dap-move-in 0.3s ease;
}
@keyframes dap-move-in { from { opacity: 0; } }
/* 受影响卡片 FLIP（R-01-010/AC-10）：JS 先以无过渡内联 transform 把元素钉回旧视觉
   位置，reflow 后挂本类并清除内联位移，经 transform 过渡平滑归位；与 ghost 同时长
   同缓动。.dap-card/.dap-recent-head 均无既有 transition 规则，本类不覆盖其它过渡。 */
[data-dsh-activity-pane] .dap-shift {
  transition: transform 0.3s ease;
}
/* 窄屏：窗格变为固定抽屉 + 浮动开关按钮；抽屉默认隐藏在屏外。
   抽屉需不透明背景（否则透出下层会话内容）+ touch-action:none（把手/头部的
   触摸不滚动下层页面），桌面列则保持低透明分界。 */
@media (max-width: ${MOBILE_BREAKPOINT}) {
  [data-dsh-activity-pane] {
    position: fixed; left: 0; top: 0; bottom: 0;
    width: min(84vw, 320px);
    margin: 0;
    border-right: 1px solid currentColor;
    background: var(--dsw-alias-bg-layer-2, rgba(18, 21, 27, 0.97));
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    box-shadow: 8px 0 28px rgba(0,0,0,.5);
    transform: translateX(-102%);
    transition: transform 180ms ease;
    z-index: 2147482990;
    touch-action: none;
  }
  [data-dsh-activity-pane][data-open="true"] { transform: translateX(0); }
  /* 屏外休眠（T-127）：抽屉关闭（含初始未开，data-open 缺省视同关闭）时子树整体
     跳过渲染——无限动画与样式失效不再产生渲染开销；布局状态保留，scrollTop 不归零
     （区别于 display:none，T-027）；打开瞬间恢复渲染，滑入过渡不变。开关与遮罩挂
     body，不落本规则，浮动开关徽标脉冲（R-01-002/AC-06、AC-07）照常。 */
  [data-dsh-activity-pane]:not([data-open="true"]) { content-visibility: hidden; }
  .dap-backdrop[data-drawer-open] { display: block; }
  /* 开关显隐改为落位属性驱动（T-167）：嵌入态/hero 态各自 display:flex，
     未落位（不在 DOM）自然不显示；fixed 兜底形态已去除。 */
  .dap-toggle[data-embedded] { display: flex; }
  .dap-toggle[data-hero] { display: flex; }
  /* 插件抽屉打开时开关留位隐藏：visibility 不可见且不可命中（满足 AC-05 隐藏），
     标题行不因开合重排（T-160 闸口决策）；pointer-events 同步摘除，不可见盒
     不拦截宿主抽屉点击；hero 态 absolute 脱流，留位语义等价。 */
  .dap-toggle[data-drawer-open] { display: flex; visibility: hidden; pointer-events: none; }
}
/* 浅色主题适配：外壳以 body 上 data-ds-dark-theme 属性标记深色（缺省即浅色），
   并在两个作用域下翻转整套 --dsw-alias-* 变量。本块只覆盖上文暗色专用的硬编码
   颜色（卡片底色/描边/阴影、时间线文字与轨道、进度轨道），深色主题下
   全部规则保持原值；状态色（绿/蓝/橙/红）与 currentColor 派生色两主题通用，不覆盖。
   ::before 状态圆点不覆盖：基色本就被各 data-status 规则接管，覆盖反而会以更高
   优先级压掉运行/完成/错误状态色。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card {
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  border-color: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  box-shadow: var(--dsw-shadow-lv2, 0 6px 16px rgba(0, 0, 0, 0.12));
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card:hover {
  border-color: var(--dsw-alias-border-l4, rgba(0, 0, 0, 0.16));
  filter: brightness(0.97);
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-kind="subagent"] {
  background: var(--dsw-specific-sidebar-fill, rgb(249, 250, 251));
}
/* 后台任务子卡浅色主题与子代理卡同源（R-01-023）：淡侧栏填充底，轻染同族蓝与子代理卡区分（R-01-023/AC-07）。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-kind="job"] {
  background: color-mix(in srgb, #65a0ff 8%, var(--dsw-specific-sidebar-fill, rgb(249, 250, 251)));
}
/* 纯展示子卡（R-01-023/AC-08）：浅色主题同样不提供悬停反馈（回归基态描边）。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-kind="job"]:hover {
  border-color: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  filter: none;
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-kind="recent"] {
  /* 暗于活动卡的 --dsw-alias-bg-layer-2 纯白、深于窗格底色（R-01-013/AC-10、AC-11）。 */
  background: rgb(243, 244, 246);
  border-color: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
}
/* 当前会话前台态（R-01-006/AC-01、AC-06）：浅色底上亮蓝对比不足，取深一档蓝
   #2f7cf6；光晕 alpha 亦低于深色（浅底大光晕易发脏）。浅色块必须在 [data-kind] 覆盖
   之后重声明——浅色 .dap-card/:hover/[data-kind] 规则的优先级均高于基态 [data-current]
   规则，不重声明则浅色下选中描边与光晕被顶掉。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-current] {
  --dap-current-color: #2f7cf6;
  border-color: color-mix(in srgb, var(--dap-current-color) 88%, transparent);
  box-shadow:
    0 0 0 1.5px color-mix(in srgb, var(--dap-current-color) 55%, transparent),
    0 0 16px color-mix(in srgb, var(--dap-current-color) 30%, transparent),
    inset 0 0 10px color-mix(in srgb, var(--dap-current-color) 12%, transparent);
}
/* 当前会话后台态（R-01-006/AC-03、AC-06）：浅色取 46% 描边 + 1px 环 + 12px 柔光，同样全面低于浅色前台态；
   须定义在浅色前台态之后同优先级后定义者胜。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-current]:not([data-foreground]) {
  border-color: color-mix(in srgb, var(--dap-current-color) 46%, transparent);
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--dap-current-color) 38%, transparent),
    0 0 12px color-mix(in srgb, var(--dap-current-color) 20%, transparent),
    inset 0 0 10px color-mix(in srgb, var(--dap-current-color) 8%, transparent);
}

/* 等待三类卡浅色底色向白收（C-115）：保留类别色偏但不再整卡铺亮，强度低于当前会话前台态。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="blocked"] {
  background: color-mix(in srgb, rgb(253, 244, 208) 55%, #fff);
}
/* 完成提醒卡浅色主题取宿主 success 三级背景别名（R-01-002/AC-04，C-040）：淡绿成功底。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="done"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-tertiary, rgb(230, 250, 237)) 55%, #fff);
}
/* 错误提醒卡浅色主题：与深色错误红同源的淡红错误底（C-043）。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-card[data-kind="awaiting"][data-wait="error"] {
  background: color-mix(in srgb, rgb(252, 233, 234) 55%, #fff);
}
/* 数量徽标等待态浅色主题覆盖：默认金色跟随阻塞卡、tone=done 跟随完成卡别名、
  tone=error 跟随错误卡淡红（R-01-002/AC-06，无描边与外环；底色与卡面同值）。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-count[data-awaiting],
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-rail-count[data-awaiting],
body:not([data-ds-dark-theme]) .dap-toggle[data-awaiting] .dap-toggle-count {
  background: color-mix(in srgb, rgb(253, 244, 208) 55%, #fff);
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-count[data-awaiting][data-tone="done"],
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-rail-count[data-awaiting][data-tone="done"],
body:not([data-ds-dark-theme]) .dap-toggle[data-awaiting][data-tone="done"] .dap-toggle-count {
  background: color-mix(in srgb, var(--dsw-alias-state-success-tertiary, rgb(230, 250, 237)) 55%, #fff);
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-count[data-awaiting][data-tone="error"],
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-rail-count[data-awaiting][data-tone="error"],
body:not([data-ds-dark-theme]) .dap-toggle[data-awaiting][data-tone="error"] .dap-toggle-count {
  background: color-mix(in srgb, rgb(252, 233, 234) 55%, #fff);
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-pct {
  color: var(--dsw-alias-state-success-primary, #22c55e);
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-token-stats,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-trace-summary,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-trace-detail,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-trace-icon {
  color: var(--dsw-alias-label-tertiary, rgb(129, 133, 140));
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-trace-item,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-trace-label {
  color: var(--dsw-alias-label-secondary, rgb(97, 102, 107));
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-trace-separator,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-history-separator {
  background: var(--dsw-alias-label-caption, rgb(173, 178, 184));
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-trace::before,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-subtrace::before {
  background: var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12));
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-trace-item[data-icon="user"] .dap-trace-main {
  background-image: linear-gradient(var(--dsw-alias-label-tertiary, rgb(129, 133, 140)), var(--dsw-alias-label-tertiary, rgb(129, 133, 140)));
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-track {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.08));
}
/* 「回到顶部」与标题行档位按钮及左侧仓库入口的浅色覆盖：不透明层-2 底色与外壳描边别名
   （R-01-018/AC-05、R-01-021/AC-05、R-01-022/AC-01）；仓库入口无描边（T-139），只并入底色组。 */
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-top,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-density,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-settings,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-dock,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-repo {
  background: var(--dsw-alias-bg-layer-2, #ffffff);
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-top,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-density,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-settings,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-dock {
  border-color: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
}
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-top:hover,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-top:focus-visible,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-density:hover,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-density:focus-visible,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-settings:hover,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-settings:focus-visible,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-dock:hover,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-dock:focus-visible,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-repo:hover,
body:not([data-ds-dark-theme]) [data-dsh-activity-pane] .dap-repo:focus-visible {
  background: var(--dsw-alias-bg-layer-3, #eceef1);
}

/* ---- 左侧栏内嵌「正在执行」会话列表 ----
   宿主侧栏面板行之下没有可用的内容槽位，故直接挂到面板列表 nav 内、自动化任务行之后。
   视觉沿用侧栏行高与圆角；折叠为窄栏时整块隐藏（宿主 frame 带 data-sidebar-collapsed）。 */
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
.dap-side-run-item:hover,
.dap-side-run-item:focus-visible {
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
/* 左侧执行列表状态点动效：运行中蓝点慢呼吸，需要交互金点更快的提醒脉冲，
   完成/出错未读点沿用较慢的呼吸节奏；全部只做点自身的缩放，不改变颜色/亮度/透明度，
   也不加外环。 */
.dap-side-run-item[data-tone="running"] .dap-side-run-dot {
  animation: dap-side-run-breathe 2.2s ease-in-out infinite;
}
.dap-side-run-item[data-tone="blocked"] .dap-side-run-dot {
  animation: dap-side-run-alert 1.2s ease-in-out infinite;
}
.dap-side-run-item[data-tone="done"]:not([data-read="true"]) .dap-side-run-dot {
  animation: dap-side-run-unread 2.4s ease-in-out infinite;
}
.dap-side-run-item[data-tone="error"]:not([data-read="true"]) .dap-side-run-dot {
  animation: dap-side-run-unread 2.4s ease-in-out infinite;
}
/* 自动已读后保留在列表中的条目：未读状态点换成中性灰并停止呼吸，不再沿用完成/出错的未读色。 */
.dap-side-run-item[data-read="true"] .dap-side-run-dot {
  background: color-mix(in srgb, currentColor 32%, transparent);
  animation: none;
}
@media (prefers-reduced-motion: reduce) {
  .dap-side-run-dot { animation: none !important; }
  .dap-side-run-item[data-tone="done"]:not([data-read="true"]) .dap-side-run-dot,
  .dap-side-run-item[data-tone="error"]:not([data-read="true"]) .dap-side-run-dot {
    transform: scale(1.25);
  }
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

/** 页面隐藏判定（T-181 ③）：时钟类自驱动与流式派生折叠在隐藏页停摆——时长显示
 *  不可见，渲染管线经 rAF 挂起本就不消费派生结果；可见性恢复经 visibilitychange →
 *  resumeRenderPipeline 补一轮渲染并按需重启。自门控不依赖浏览器对隐藏页的定时器
 *  豁免行为（版本间可能收紧）。 */
function pageHidden() {
	return typeof document !== "undefined" && document.hidden === true;
}

function schedule(callback) {
	if (typeof window.requestAnimationFrame === "function") {
		window.requestAnimationFrame(callback);
	} else {
		queueMicrotask(callback);
	}
}

/** Map 键数组兜底：非 Map 输入归一空数组（快照字段防御性读取）。 */
function mapKeys(value) {
	return value instanceof Map ? [...value.keys()] : [];
}

/** 从原生会话快照归一运行卡回合开始时间。
 *  elapsed 不在快照事件时固化——渲染期用 Date.now()-startTime 实时算，时长才能
 *  随 1s 时钟逐秒跳动（R-01-009/AC-03）。 */
function livenessFromSnapshot(snap) {
	let startTime = null;
	const timings = snap?.turnTimings;
	if (timings instanceof Map) {
		for (const timing of timings.values()) {
			if (
				timing &&
				Number.isFinite(timing.startTime) &&
				timing.endTime === undefined
			) {
				startTime = timing.startTime;
				break;
			}
		}
	}
	return { startTime };
}

/** 历史卡时间同时给出本地绝对日期时分与相对年龄；跨年份的绝对日期带年份。
 *  格式化结果按「时刻+分钟桶」缓存（T-183）：每次交付对每张历史卡重复格式化
 *  同一 activityAt，字符串在分钟粒度内恒定——有界 Map 命中即返回，超界整表
 *  清空（相对年龄按分钟分级，分钟桶翻转时自然失效重算）。 */
const recentTimeCache = new Map();
function fmtRecentTime(ts, now = Date.now()) {
	try {
		const value = Number(ts);
		const current = Number(now);
		const cacheKey = `${value}:${Math.floor(current / 60_000)}`;
		const cached = recentTimeCache.get(cacheKey);
		if (cached !== undefined) return cached;
		const absolute = fmtAbsoluteDateTime(ts, now);
		const formatted = absolute
			? (() => {
					const relative = fmtRelativeAge(current - value);
					return relative ? `最后活动 · ${absolute} · ${relative}` : `最后活动 · ${absolute}`;
				})()
			: "";
		if (recentTimeCache.size >= 256) recentTimeCache.clear();
		recentTimeCache.set(cacheKey, formatted);
		return formatted;
	} catch {
		return "";
	}
}

/** 等待卡状态年龄文案（R-01-002/AC-14）：进入状态时刻的裸相对时间，单点派生；
 *  时刻不可得或差值为负（时钟偏差）返回空串（节点隐藏）。 */
function awaitAgeText(entry, now = Date.now()) {
	return Number.isFinite(entry?.stateAt) ? fmtRelativeAge(now - entry.stateAt) : "";
}

/** 读取持久化列宽：缺失/非法/越界值经 clampPaneWidth 归一；localStorage 不可用（隐私模式）静默回退默认（R-01-015/AC-04）。 */
function readStoredPaneWidth() {
	try {
		return clampPaneWidth(window.localStorage.getItem(WIDTH_STORAGE_KEY));
	} catch {
		return PANE_WIDTH_DEFAULT;
	}
}
/** 拖拽结束持久化列宽；localStorage 不可用时静默跳过（R-01-015/AC-04）。 */
function writeStoredPaneWidth(width) {
	try {
		window.localStorage.setItem(WIDTH_STORAGE_KEY, String(width));
	} catch {}
}

/** 读取持久化卡片显示档位：缺失/非法值经 normalizeDensity 归一为默认中间档；
 *  localStorage 不可用（隐私模式）静默回退中间档（R-01-021/AC-06）。 */
function readStoredDensity() {
	try {
		return normalizeDensity(window.localStorage.getItem(DENSITY_STORAGE_KEY));
	} catch {
		return "medium";
	}
}
/** 切换时持久化卡片显示档位；localStorage 不可用时静默跳过（R-01-021/AC-06）。 */
function writeStoredDensity(value) {
	try {
		window.localStorage.setItem(DENSITY_STORAGE_KEY, value);
	} catch {}
}

/** 归一停靠位置：仅接受 "right"，其余（缺失/非法）一律回退缺省左列——默认行为与原项目一致。 */
function normalizePosition(raw) {
	return raw === "right" ? "right" : PANE_OPTION_DEFAULTS.position;
}

/** 归一布尔型配置：配置通道给出真布尔时以其为准，否则读 localStorage 的 "true"/"false" 字面量，
 *  两者皆不可用时回退缺省值——三项新增功能在默认配置下均不改变既有呈现。 */
function readStoredBool(key, fallback) {
	try {
		const raw = window.localStorage.getItem(key);
		if (raw === "true") return true;
		if (raw === "false") return false;
	} catch {}
	return fallback;
}

/** 写入布尔型配置的 localStorage 记忆（localStorage 不可用时静默跳过）。 */
function writeStoredBool(key, value) {
	try {
		window.localStorage.setItem(key, String(value));
	} catch {}
}

/** 读取持久化停靠位置（配置通道未表态时的兜底）。 */
function readStoredPosition() {
	try {
		return normalizePosition(window.localStorage.getItem(POSITION_STORAGE_KEY));
	} catch {
		return PANE_OPTION_DEFAULTS.position;
	}
}

/** 「已完成」分区未读游标读取：sessionId → 已读时的 lastTurnEnd（数字）。
 *  与宿主侧完成确认账本同形（lastTurnEnd 前移即重新未读），但相互独立——本游标只驱动
 *  分区内的未读/已读标识，不写宿主、不解除完成提醒（R-01-002/AC-05 明确要求打开会话
 *  不解除提醒）。损坏/不可用时返回空表，全部条目按未读呈现。 */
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

/** 写入「已完成」分区未读游标；localStorage 不可用时静默跳过。 */
function writeDoneReadLedger(map) {
	try {
		window.localStorage.setItem(DONE_READ_STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
	} catch {}
}

/** 持久化停靠位置；localStorage 不可用时静默跳过。 */
function writeStoredPosition(value) {
	try {
		window.localStorage.setItem(POSITION_STORAGE_KEY, value);
	} catch {}
}

function apply(ctx) {
	const previousCleanup = document[INSTANCE_KEY] ?? globalThis[INSTANCE_KEY];
	if (typeof previousCleanup === "function") previousCleanup();
	for (const node of document.querySelectorAll(
		`[${PANE_ATTR}], .dap-toggle, .dap-backdrop, .dap-move-ghost, #${STYLE_ID}`,
	))
		node.remove();
	let disposed = false;
	let sessions = null;
	let workspaces = null;
	let uiSession = null;
	let jobs = null;
	let sessionUnsubscribe = null;
	let workspaceUnsubscribe = null;
	let pendingUnsubscribe = null;
	let jobsUnsubscribe = null;
	/** 布局 store 服务代际与其 panelInfo 订阅（R-01-006/AC-03、AC-05，C-115）。 */
	let layoutService = null;
	let panelUnsubscribe = null;
	// jobs 快照的窗格相关签名基线（T-181 ①）：脏检查跳过签名不变的推送帧。
	let lastJobsSignature = null;
	/** jobs 快照 rows 读取单点（T-181 ①）：订阅回调与基线重置共用同一取法。 */
	const jobsRowsOf = () => jobs?.state?.getSnapshot?.()?.rows ?? null;
	// jobs 订阅差集的快照引用基线（T-183）：同快照引用下 ids 集合不变，免逐帧重建。
	let lastJobsWatchSnapshot = null;
	let clockTimer = null;
	let recentTimeTimer = null;
	let syncScheduled = false;
	/** 渲染节流状态（T-127）：lastSyncAt 取 0 保证首轮立即渲染；syncThrottleTimer 为
	 *  节流窗口尾的在途 timer，交付或卸载时清空。 */
	let lastSyncAt = 0;
	let syncThrottleTimer = null;
	let lastSig = "";
	/** 新增呈现配置的去重键（隐藏最近历史 / 最近历史收起态）：与 lastSig 并列，
	 *  两者都未变才跳过本轮渲染。单独成键是为了不动既有 lastSig 的提交口径。 */
	let lastOptionSig = "";
	/** 等待条目 id/类别队列签名：变化时统一重启数量胶囊与等待卡末行动画对相（R-01-002/AC-07、AC-08）。 */
	let pulseSignature = "";
	// E2E-only deterministic seams（T-089/T-090）：显式 URL fragment 最多把本页首次列表 ready 呈现
	// 或正式 models RPC 延后 1s；列表延迟从首个窗格 render 开始计时，避免宿主启动耗时
	// 把 pending 观察窗口提前消耗；默认路径为 0，不伪造服务响应、快照或生产时序。
	// dap-e2e-resume-reconnect-ms（T-191）：把回前台壳层连接重建的隐藏时长阈值覆盖为
	// 0–3_600_000ms，使「观测到 hidden 边沿且隐藏达阈值」的断言可在 e2e 内到达；参数
	// 缺失（get 返回 null）不构成覆盖——生产门控语义不变。合成 hidden→visible 对的
	// 时长由 spec 以 stub document.visibilityState 承载。
	const e2eParams = new URLSearchParams(window.location.hash.slice(1));
	const requestedListDelay = Number(e2eParams.get("dap-e2e-list-delay"));
	const e2eListDelayMs = Number.isFinite(requestedListDelay) && requestedListDelay > 0
		? Math.min(requestedListDelay, 1_000)
		: 0;
	const requestedModelDelay = Number(e2eParams.get("dap-e2e-model-delay"));
	const e2eModelDelayMs = Number.isFinite(requestedModelDelay) && requestedModelDelay > 0
		? Math.min(requestedModelDelay, 1_000)
		: 0;
	const requestedResumeReconnectRaw = e2eParams.get("dap-e2e-resume-reconnect-ms");
	const requestedResumeReconnectMs = Number(requestedResumeReconnectRaw);
	const resumeReconnectSeam = requestedResumeReconnectRaw !== null
		&& Number.isFinite(requestedResumeReconnectMs)
		&& requestedResumeReconnectMs >= 0;
	const resumeReconnectMinHiddenMs = resumeReconnectSeam
		? Math.min(requestedResumeReconnectMs, 3_600_000)
		: RESUME_RECONNECT_MIN_HIDDEN_MS;
	let e2eListReadyAt = 0;
	let e2eListReleaseTimer = null;
	const e2eModelDelayWaiters = new Map();
	function delayedModelCall(call) {
		if (e2eModelDelayMs === 0) return Promise.resolve().then(call);
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				e2eModelDelayWaiters.delete(timer);
				resolve(disposed ? null : Promise.resolve().then(call));
			}, e2eModelDelayMs);
			e2eModelDelayWaiters.set(timer, resolve);
		});
	}
	let renderedPane = null;
	let boundPane = null;
	let unbindPaneControls = null;
	/** 停靠面相关的控件态同步钩子（bindPaneControls 安装，卸载清空）：
	 *  右栏停靠时要摘掉标题行的折叠语义、让设置弹层的复选框对齐生效配置。 */
	let paneControlSync = null;
	let collapsed = false;
	/** 当前桌面列宽：启动时从 localStorage 恢复，拖拽实时更新，重挂载后保留（R-01-015）。 */
	let paneWidth = readStoredPaneWidth();
	/** 卡片显示档位（full/medium/compact）：启动时从 localStorage 恢复，切换实时更新，
	 *  重挂载后保留（R-01-021/AC-06）。 */
	let densityLevel = readStoredDensity();
	// ---- 新增呈现与入口配置（面板位置 / 隐藏最近历史 / 最近历史可折叠 / 左侧入口开关）----
	// 双通道：宿主设置服务（dsh-settings 的 configForms，命名空间 = profile 补丁条目 id）
	// 优先；服务缺席（无 ui-settings 的部署）或字段未表态时回落 localStorage；两者皆
	// 不可用取缺省值。新增缺省值全部等价于既有行为（入口开关默认开启），默认配置下呈现不变。
	let configController = null;
	let configUnsubscribe = null;
	let hostConfigValue = null;
	/** 生效中的新增呈现配置（每轮渲染前刷新一次；配置通道变更即时驱动一轮渲染）。 */
	let paneOptions = {
		position: readStoredPosition(),
		paneEnabled: readStoredBool(PANE_ENABLED_STORAGE_KEY, PANE_OPTION_DEFAULTS.paneEnabled),
		recentHidden: readStoredBool(RECENT_HIDDEN_STORAGE_KEY, PANE_OPTION_DEFAULTS.recentHidden),
		recentCollapsible: readStoredBool(RECENT_COLLAPSIBLE_STORAGE_KEY, PANE_OPTION_DEFAULTS.recentCollapsible),
		interactionPrompt: readStoredBool(INTERACTION_PROMPT_STORAGE_KEY, PANE_OPTION_DEFAULTS.interactionPrompt),
		sidebarEntryEnabled: readStoredBool(SIDEBAR_ENTRY_STORAGE_KEY, PANE_OPTION_DEFAULTS.sidebarEntryEnabled),
		recentCollapsed: readStoredBool(RECENT_COLLAPSED_STORAGE_KEY, false),
	};
	let rightTabDisposer = null;
	let rightSlotDisposer = null;
	/** 已开始清扫残留 tab 的「在屏会话」id（停用期专用）。宿主右栏把 tab 布局持久化在
	 *  localStorage 的 dsh.sidebar-right.v1.<sessionId> 里，注销 tab 类型不会清掉已存记录：
	 *  停用期间打开某个会话时，那条旧 tab 会以「无可用查看方式」的空壳复活。故停用期间
	 *  每换一次在屏会话就清扫（同一会话连续数轮都扫，见 rightDockSweepRounds）。 */
	let rightDockSweptFor = null;
	/** 当前在屏会话还要再扫几轮：宿主在 seat 挂载时才采纳 store、恢复持久化布局，
	 *  这一拍可能晚于「在屏会话变化」的那一轮渲染，只扫一次会漏掉刚复活的空壳 tab。 */
	let rightDockSweepRounds = 0;
	/** 插件页设置卡片（窗格总开关）的槽位注销函数。 */
	let paneSettingsDisposer = null;
	/** 右栏接线是否已经尝试过（apply 期启用即 true；停用启动时为 false，重新启用补做一次）。 */
	let paneWiringAttempted = false;
	/** 待发起的右栏 tab 打开请求：只在停靠面切到 right 的那一刻置位，消费一次即清。
	 *  这样「用户关掉 tab」不会被下一轮渲染重新打开。 */
	let rightTabNeedsRequest = false;
	/** 单条已读游标推进（R-01-026/AC-11）：进入时刻晚于当前游标才推进，并就地更新条目的
	 *  unread 字段（弹窗与窗格两个面读同一字段，写盘后无须再等一轮派生即可呈现已读）。
	 *  返回是否真的发生了变化——调用方据此决定写盘与触发渲染。进入时刻不可得
	 *  （未登记 turn/end）时不动游标，与 core#doneEntryUnread 的保守判定同向。 */
	function advanceDoneReadCursor(id, entry) {
		const entered = Number(entry?.stateAt);
		if (!Number.isFinite(entered)) return false;
		const current = doneReadById.get(id);
		if (Number.isFinite(current) && current >= entered) return false;
		doneReadById.set(id, entered);
		entry.unread = false;
		return true;
	}

	/** 「已完成」条目点击即已读：把游标推进到该条目的进入时刻（stateAt）。
	 *  条目已不在分区/进入时刻不可得时不动游标。写盘后驱动一轮渲染更新未读标记。 */
	function markDoneRead(sessionId) {
		const id = String(sessionId);
		const entry = doneEntriesById.get(id) ?? sideEntriesById.get(id);
		if (entry === undefined) return;
		if (!advanceDoneReadCursor(id, entry)) return;
		writeDoneReadLedger(doneReadById);
		queueSync();
	}

	/** 一键已读（R-01-026/AC-13）：把当前全部未读的完成提醒一次标记为已读——游标逐个
	 *  推进到各自条目的进入时刻。只写本地已读游标，不触宿主完成确认账本（完成提醒本身
	 *  与「移入历史」按钮不受影响）；无未读条目时是空操作，不写盘、不触发渲染。
	 *  条目索引由窗格渲染与角标刷新两处共同维护，故窗格不可得（右栏 tab 关闭）时从
	 *  弹窗或角标路径触发同样成立。 */
	function markAllDoneRead() {
		let changed = false;
		for (const [id, entry] of doneEntriesById) {
			if (advanceDoneReadCursor(id, entry)) changed = true;
		}
		if (!changed) return;
		writeDoneReadLedger(doneReadById);
		queueSync();
	}

	/** 待结算的联动已读目标（sessionId → 最近一次确认时刻）：当前会话聚焦时其完成/错误
	 *  提醒记录可能还没随 ack 通道到达（首屏、SSE 尚在连接），本帧分区里没有它。
	 *  目标留在待结算表里，等条目出现的下一帧再推进游标——记录到达本身会经 ack SSE
	 *  推送触发渲染，故不另起定时器重试；超窗即丢弃，不至于无限累积。 */
	const linkedReadPending = new Map();
	/** 待结算目标的有效窗：完成提醒记录属于宿主持久事实，正常情况下一次推送内即可到达。 */
	const LINKED_READ_PENDING_MS = 60_000;

	/** 当前会话聚焦自动已读（R-01-026/AC-15）：当前会话视为「我看过了」，每轮渲染都把它
	 *  加入待结算并推进已读游标（与 markDoneRead 同一枚游标、同一份写盘）；宿主侧栏/工作区
	 *  切换、页面刷新/重连以及从任务栏激活回前台后落到当前会话同样覆盖。只清未读——不写
	 *  宿主完成确认账本、不解除完成提醒、不触发会话跳转（R-01-002/AC-05 口径不变）。
	 *  幂等：条目已读时不写盘。
	 *  @param {Array<object>} entries 本帧待结算条目（完成分区与侧栏错误条目，unread 已注入）
	 *  @param {string|null} currentId 本帧当前会话 id（宿主 retainedBy.mainView 口径） */
	function syncWorkspaceReadLink(entries, currentId) {
		const id = currentId === null || currentId === undefined ? "" : String(currentId);
		if (id !== "") linkedReadPending.set(id, Date.now());
		if (linkedReadPending.size === 0) return;
		const byId = new Map();
		for (const entry of entries) byId.set(String(entry?.id), entry);
		let changed = false;
		for (const [pendingId, at] of [...linkedReadPending]) {
			const entry = byId.get(pendingId) ?? null;
			// 无条目：可能只是完成提醒还没到达，留待后续帧；超窗即放弃。
			if (entry === null) {
				if (Date.now() - at > LINKED_READ_PENDING_MS) linkedReadPending.delete(pendingId);
				continue;
			}
			linkedReadPending.delete(pendingId);
			// 已读条目无须写盘：避免每次渲染都刷一遍 localStorage。
			if (entry.unread !== true) continue;
			if (advanceDoneReadCursor(pendingId, entry)) {
				changed = true;
				// 自动已读的条目不立刻从左侧列表消失：记入保留集合，下一次切换会话时清理；
				// 未读点变灰、停止呼吸（点击条目则直接移除，见列表点击处理）。
				if (entry.parentId === null && pendingId === id) sideRunAutoReadIds.add(pendingId);
			}
		}
		if (changed) writeDoneReadLedger(doneReadById);
	}

	/** 全部移入历史（R-01-026/AC-14）：把当前「已完成」分区里的每个会话逐个提交完成
	 *  确认——与卡片上的「移入历史」是同一枚写回（ackCompletion），不新增解除路径。
	 *  确认前先把这些会话标记为已读：用户一次处理掉整批，没有理由把它们留在未读态。
	 *  逐个串行提交，宿主侧按会话各自持久化与广播；单个失败由 ackCompletion 自行回滚
	 *  该会话的乐观游标，不影响其余会话。无完成条目时是空操作。 */
	function ackAllDone() {
		const ids = [...doneEntriesById.keys()];
		if (ids.length === 0) return;
		markAllDoneRead();
		for (const id of ids) {
			void ackCompletion(id);
		}
	}

	/** 宿主侧栏「运行中 / 需要交互 / 已完成」角标入口行：注册 disposer 与上一次已呈现的
	 *  计数。上一次计数只用于判定「新增」——强调动画只在计数增加的那一次播放。 */
	let badgePanelDisposer = null;
	/** 侧栏入口接线是否已经尝试过：启动时只尝试一次；运行期开关关闭会复位，
	 *  以便重新打开开关时重新注册（不重复 require / slots 探测）。 */
	let badgeWiringTried = false;
	let lastBadgeCounts = null;
	/** 角标面去重键（计数三元组 + 三组明细 id）：另起一路，不与窗格渲染签名共用（R-01-026/AC-03）。 */
	let lastBadgeSig = "";
	/** 「已完成」分区未读游标（sessionId → 已读时的 lastTurnEnd，见 readDoneReadLedger）。 */
	const doneReadById = readDoneReadLedger();
	/** 本帧「已完成」分区条目索引（sessionId → entry）：点击已读时取当时的进入时刻，
	 *  避免在事件回调里重跑一遍 buildEntries 派生。 */
	const doneEntriesById = new Map();
	/** 侧栏执行列表的已读条目索引（sessionId → entry）：含完成提醒与错误提醒；
	 *  点击侧栏条目时与 doneEntriesById 共用同一枚已读游标。 */
	const sideEntriesById = new Map();

	/** 可选服务解析：不声明 inject 也能读到的宿主服务（未提供时返回 null）。
	 *  三项新增功能全部建立在可选宿主能力之上——部署裁剪掉右侧栏/设置插件时，
	 *  本插件必须照常工作，故一律走这条软通道而不进 inject 数组
	 *  （strict=false：服务未提供时返回 undefined 而非抛错）。 */
	function optionalService(name) {
		try {
			if (typeof ctx.get === "function") return ctx.get(name, false) ?? null;
			return ctx.reflect?.get?.(name, false) ?? null;
		} catch {
			return null;
		}
	}

	/** 统一会话状态面解析（dsh 0.3.0 起可移植）：0.3.0 把 sessionStatus 从 uiSession 上的
	 *  普通属性提为独立服务（注册名仍是点分 `uiSession.sessionStatus`），旧写法
	 *  `uiSession.sessionStatus` 会走到 cordis 的服务代理并按「未 inject」抛错；0.2.x 没有
	 *  同名服务，仍取 uiSession 上的属性。两条通道都探，取先命中者。 */
	function sessionStatusService() {
		const nested = optionalService("uiSession.sessionStatus");
		if (nested) return nested;
		try {
			return uiSession?.sessionStatus ?? null;
		} catch {
			return null;
		}
	}

	/** react 运行时（宿主 ModuleLoader 的 require 种子表提供）：只有右栏 tab 正文
	 *  组件需要它；取不到即整段跳过右栏接线，既有中间列呈现不受影响。 */
	let rightReactLib = null;
	function rightReact() {
		if (rightReactLib === null) rightReactLib = require("react");
		return rightReactLib;
	}

	/** 生效值解析：单字段三级回退（配置 → localStorage → 缺省）。 */
	function effectivePaneOption(key) {
		const raw = hostConfigValue?.[key];
		if (key === "position") {
			if (raw === "left" || raw === "right") return raw;
			return readStoredPosition();
		}
		if (typeof raw === "boolean") return raw;
		// 新增布尔项必须在此显式加分支：下面两条是「其余字段一律回落
		// recentCollapsible 键」的兜底，漏加会读到别人的配置。
		if (key === "paneEnabled") {
			return readStoredBool(PANE_ENABLED_STORAGE_KEY, PANE_OPTION_DEFAULTS.paneEnabled);
		}
		if (key === "recentHidden") {
			return readStoredBool(RECENT_HIDDEN_STORAGE_KEY, PANE_OPTION_DEFAULTS.recentHidden);
		}
		if (key === "interactionPrompt") {
			return readStoredBool(INTERACTION_PROMPT_STORAGE_KEY, PANE_OPTION_DEFAULTS.interactionPrompt);
		}
		if (key === "sidebarEntryEnabled") {
			return readStoredBool(SIDEBAR_ENTRY_STORAGE_KEY, PANE_OPTION_DEFAULTS.sidebarEntryEnabled);
		}
		return readStoredBool(RECENT_COLLAPSIBLE_STORAGE_KEY, PANE_OPTION_DEFAULTS.recentCollapsible);
	}

	/** 刷新生效配置：每轮渲染前调用，折叠态另经 localStorage 记忆。 */
	function refreshPaneOptions() {
		paneOptions = {
			position: effectivePaneOption("position"),
			paneEnabled: effectivePaneOption("paneEnabled"),
			recentHidden: effectivePaneOption("recentHidden"),
			recentCollapsible: effectivePaneOption("recentCollapsible"),
			interactionPrompt: effectivePaneOption("interactionPrompt"),
			sidebarEntryEnabled: effectivePaneOption("sidebarEntryEnabled"),
			recentCollapsed: readStoredBool(RECENT_COLLAPSED_STORAGE_KEY, false),
		};
	}

	/** 写回配置通道：控制器可用时经 set 走宿主设置（volatile 字段即时生效、不重挂插件）；
	 *  不可用时返回 false，由调用方回落 localStorage 通道。 */
	function writeHostConfig(field, value) {
		if (configController === null) return false;
		try {
			const result = configController.set?.(field, value);
			result?.catch?.(() => {});
			return true;
		} catch {
			return false;
		}
	}

	/** 面板标题行内配置入口：位置在左右间循环切换（localStorage 记忆 + 尝试写回配置）。
	 *  「隐藏最近历史」「最近历史可折叠」两项由配置文件通道与段头折叠手势承担——
	 *  面板内不提供隐藏自身的控件，避免用户把历史区藏到找不回来。 */
	function syncPaneDock() {
		// 窗格停用（paneEnabled=false）时停靠面恒为左列：position 的 right 值保留在配置里
		// （重新启用即恢复），但不参与本轮停靠判定——停用态本来就不建窗格，这里只是让
		// 状态机保持在「左列」，重新启用时走一次正常的左→右转换（含 tab 打开请求）。
		const wantDock = paneOptions.paneEnabled !== false && paneOptions.position === "right" && desktopQuery.matches
			? "right"
			: "left";
		if (wantDock === paneDock) return;
		const pane = document.querySelector(`[${PANE_ATTR}]`);
		paneDock = wantDock;
		// 停靠面变更即整棵窗格换父：布局态、定位属性与滚动容器都随之改变，
		// 渲染签名与已渲染 id 集合整体作废，强制下一轮全量重建。
		renderedPane = null;
		// 换面即换窗格：旧窗格上的控件绑定必须先解绑再脱手。只把 boundPane 置空会让
		// bindPaneControls 挂的 document 级 capture 监听（pointerdown/keydown）失去唯一
		// 的解绑入口，随每次换面线性累积。
		releaseDetachedPaneBinding(true);
		// 折叠态是左列专属形态（右栏由宿主接管宽度与开合）。左列折叠后切右栏时若把
		// collapsed 带过去，data-collapsed="true" 会让右栏正文只剩 34px 窄条、且标题行
		// 在右栏态已摘掉激活语义，用户既看不全也点不开——换面即复位。
		if (wantDock === "right" && collapsed) {
			collapsed = false;
		}
		lastSig = "";
		pulseSignature = "";
		prevRenderedActiveIds = new Set();
		prevRenderedRecentIds = new Set();
		if (pane !== null) panelHostRemove(pane);
		// 切到右栏 = 用户（或启动配置）要求看到面板：置位一次打开请求，由下一轮渲染
		// 消费并做有界重试。切回左列不动宿主右栏——用户可能正用右栏做别的事，
		// 关栏是越权。这里不直接调用 openTab：此刻可能还没有在屏会话（宿主会拒绝）。
		if (paneDock === "right") rightTabNeedsRequest = true;
	}

	/** 本实例是否曾把中间列改为行方向（左列呈现的接管证据）：换停靠面时据此决定
	 *  是否需要还原中间列样式——从未接管过的实例（启动即右栏）不得清空宿主自有样式。 */
	let desktopWasRow = false;
	/** 停靠目标的宿主 DOM：position=right 的桌面态由宿主右栏 tab 正文提供挂载点
	 *  （sidebarRightHost），左列态沿用中列会话座之前的位置。 */
	let paneDock = "left";
	/** 右栏 tab 正文的挂载容器：由宿主右侧栏渲染的 React 组件在挂载/卸载时置位。 */
	let sidebarRightHost = null;

	/** 从当前父节点摘除窗格（换停靠面前调用；不销毁元素本身）。 */
	function panelHostRemove(pane) {
		pane.removeAttribute("data-dap-docked");
		pane.remove();
	}

	/** 宿主右栏呈现期（position=right 且桌面）：窗格挂进右栏 tab 正文容器。 */
	function mountPaneInRightHost(pane) {
		if (sidebarRightHost === null) return false;
		sidebarRightHost.appendChild(pane);
		pane.setAttribute("data-dap-docked", "right");
		return true;
	}

	/** 请求把本插件面板呈现到宿主右侧栏：注册 tab 类型与正文席位，并打开该 tab。
	 *  整段为可选接线——宿主未提供右侧栏服务（部署裁剪）时静默跳过，配置项退化为
	 *  「左列 / 右列」内的左列语义。 */
	function connectSidebarRight() {
		// 窗格停用：根本不注册 tab 类型与正文席位——宿主右栏不会出现本插件的 tab，
		// 「唯一停靠 tab 关闭即整列收起」那条宿主规则也不会因本插件而生效。
		// 生效值取缺省回退链（配置 → localStorage → 缺省），不直接读 paneOptions：
		// 装配期还没跑过 refreshPaneOptions。
		if (effectivePaneOption("paneEnabled") === false) return;
		// 幂等：运行期重新启用会再调一次本函数，已注册过就不再重复注册（重复注册会让宿主
		// 右栏出现两个同 id 的 tab 类型，后一个覆盖前一个，disposer 也只留最后一个）。
		if (rightTabDisposer !== null) return;
		const tabs = optionalService("sidebarRightTabs");
		const slots = optionalService("slots");
		if (!tabs || !slots) return;
		try {
			// guide 条目是 tab 被 X 关掉之后的回程：右栏的「+」打开引导页，引导页列出
			// 各类型贡献的入口胶囊，选中即 openTab(kind, { replaceTab: true }) 重新打开。
			// 不注册 guide 时该类型只能靠插件自己 openTab，用户手动关掉就再也找不回来
			//（dsh-auto 的 src/client.js:3569 是同一做法的参照）。
			rightTabDisposer = tabs.register({
				id: RIGHT_TAB_ID,
				kind: RIGHT_TAB_KIND,
				priority: "builtin",
				title: () => "活动会话",
				guide: [{
					order: 10,
					title: () => "活动会话",
					description: () => "正在运行、需要交互与已完成的会话总览",
					icon: createActivityPaneGlyph,
				}],
			}) ?? null;
		} catch {
			rightTabDisposer = null;
			return;
		}
		try {
			// 正文席位与标题席位成对注册：标题席位提供 tab 胶囊里的小图标，
			// 不注册时 chip 只有文字，与本机其它侧栏插件（文件/上下文）不一致。
			rightSlotDisposer = slots.inject("sidebar.right.pane.tab", () => [
				slots.register({ name: "sidebar.right.pane.tab", key: RIGHT_TAB_ID }, createRightPaneBody()),
				slots.register({ name: "sidebar.right.pane.tab.title", key: RIGHT_TAB_ID }, createRightPaneTitle()),
			]) ?? null;
		} catch {
			rightSlotDisposer = null;
		}
		// 此处刻意不请求打开：装配期还不知道配置的停靠面（可能仍是 left），而且
		// 此刻常无在屏会话会被宿主拒绝。真正的打开由 syncPaneDock 的停靠面转换置位、
		// render 消费（见 rightTabNeedsRequest）——这条路径同时覆盖「启动即右栏」。
	}

	/** 关掉本插件在宿主右栏留下的 tab（东家 2026-11-12：窗格停用后右栏连入口都不注册）。
	 *  只注销 tab 类型是不够的：宿主「无注册类型的 tab」是一种被承认的状态（正文渲染
	 *  「这类内容还没有可用的查看方式」），旧 tab 会以空壳形式继续占着 tab 条，整列也
	 *  不会收起。关最后一条停靠 tab 时宿主自己会把列收起（client.js 的 closeTab 规约）。
	 *  closeIn 不在宿主公开接口里（注释标着 "Not part of ISidebarRight"），故先探类型：
	 *  有 closeIn 就按会话关（非在屏会话也能关），否则退回只作用于在屏会话的 close。 */
	function closeRightDockTabs() {
		const sidebar = optionalService("sidebarRight");
		if (sidebar === null || typeof sidebar.tabsIn !== "function") return;
		const byId = getSnapshot(sessions, "list")?.byId ?? {};
		for (const id of Object.keys(byId)) {
			let tabs = null;
			try {
				// tabsIn 只对「已采纳 store」的会话返回记录，未打开的会话一律空数组。
				tabs = sidebar.tabsIn(id);
			} catch {
				continue;
			}
			if (!Array.isArray(tabs)) continue;
			for (const tab of tabs) {
				// 记录字段是 id（不是 tabId）：tabsIn 直接给出 layout.tabs 的 values。
				if (tab?.kind !== RIGHT_TAB_KIND || typeof tab.id !== "string") continue;
				try {
					if (typeof sidebar.closeIn === "function") sidebar.closeIn(id, tab.id);
					else sidebar.close?.(tab.id);
				} catch {
					/* 无在屏会话时宿主会拒绝：没有可关的列，不必补救 */
				}
			}
		}
	}

	/** 停用期的残留 tab 清扫：在屏会话一变就重新开一个清扫窗口，窗口内每轮渲染都扫。
	 *  停用那一刻的清扫盖不住之后才被打开的会话——它们的旧 tab 要等宿主采纳 store、
	 *  从 localStorage 恢复布局时才复活，而那一拍晚于会话切换本身，故给三轮余量。 */
	function sweepRightDockTabs() {
		const currentId = currentIdOf(getSnapshot(sessions, "list"));
		if (currentId !== rightDockSweptFor) {
			rightDockSweptFor = currentId;
			rightDockSweepRounds = 3;
		}
		if (rightDockSweepRounds <= 0) return;
		rightDockSweepRounds -= 1;
		closeRightDockTabs();
	}

	/** 右栏入口的注销收口（与 connectSidebarRight 对称）：关掉已打开的 tab、摘掉正文与
	 *  标题席位、注销 tab 类型。宿主 sidebarRightTabs.register 返回的就是幂等 disposer
	 *  （dsh-client-ui-sidebar-right/lib/client.js:4905-4933：this.ctx.effect 的清理里
	 *  从 ids/kinds 撤除并 refresh），调用后 tab 条与引导页都不再列出本插件这一项——
	 *  也就是说「停用后右栏连入口都不注册」是宿主本来就支持的能力，此前的 C-110 决策 8
	 *  （刻意不注销）建立在对宿主 API 的误判上。
	 *  顺序：先关 tab 再摘席位、最后注销类型。关 tab 会让正文组件卸载，此刻席位还在，
	 *  宿主按正常卸载路径清理；先注销类型则会让 tab 立刻退化成「无可用查看方式」的空壳。
	 *  幂等：两名 disposer 都为空时直接返回。 */
	function releaseRightDockWiring() {
		if (rightTabDisposer === null && rightSlotDisposer === null) return;
		closeRightDockTabs();
		if (rightSlotDisposer !== null) {
			const disposeSlot = rightSlotDisposer;
			rightSlotDisposer = null;
			try {
				disposeSlot();
			} catch {
				/* 宿主已卸载槽位：disposer 二次调用无副作用，忽略 */
			}
		}
		if (rightTabDisposer !== null) {
			const disposeTab = rightTabDisposer;
			rightTabDisposer = null;
			try {
				disposeTab();
			} catch {
				/* 同上：幂等 disposer，宿主先撤也不会抛到调用方 */
			}
		}
		// 正文组件已卸载：挂载点引用与「已尝试接线」标记一并复位，重新启用时由 render 的
		// 补接线块重新注册类型并按需重新打开 tab。
		sidebarRightHost = null;
		paneWiringAttempted = false;
	}

	/** 发起一次右栏 tab 打开请求（幂等：宿主按 contentId 去重，重复打开只是聚焦）。
	 *  无在屏会话时宿主会抛错（没有会话就没有停靠面），此处静默吞掉。 */
	function requestRightTab(sidebar) {
		if (!sidebar?.openTab) return false;
		try {
			sidebar.openTab(RIGHT_TAB_KIND, { revealIfOpened: true });
			return true;
		} catch {
			/* 无在屏会话（hero 页）时右栏不存在，面板在 hero 页按设计不可用 */
			return false;
		}
	}

	/** 有界重试一次打开请求：只要「停靠面切到右栏的那一刻」宿主可能还没把座位绑到
	 *  当前会话（启动竞态）。重试次数刻意极少且在窗口内——绝不做持续重试，
	 *  否则用户手动关掉 tab 后会被立刻重新打开（东家 2026-10-14 报的缺陷）。 */
	function requestRightTabWithRetry() {
		const attempt = () => requestRightTab(optionalService("sidebarRight"));
		if (attempt()) return;
		let tries = 0;
		const timer = setInterval(() => {
			tries += 1;
			if (disposed || paneDock !== "right" || tries > RIGHT_TAB_RETRY_MAX || attempt()) {
				clearInterval(timer);
			}
		}, RIGHT_TAB_RETRY_MS);
	}

	/** 右栏 tab 的图标（guide 胶囊与 tab 标题席位共用）：与宿主 StateDot 同形的
	 *  三状态色点（运行中蓝 / 需要交互金 / 已完成绿），几何取 activity-pane 的
	 *  角标语义。作为函数导出给 tab 定义，由宿主按需调用。 */
	function createActivityPaneGlyph() {
		const react = rightReact();
		return react.createElement(
			"span",
			{ className: "dap-badge-glyph", role: "img", "aria-label": "活动会话" },
			[["running", 1], ["interaction", 1], ["completed", 1]].map(([tone]) =>
				react.createElement("i", { key: tone, "data-tone": tone, "data-on": "true" }),
			),
		);
	}

	/** 右栏 tab 的标题席位组件：tab 胶囊里的小图标 + 文字。
	 *  宿主只把 title() 的文字当 chip 文案，图标要经这个席位提供。 */
	function createRightPaneTitle() {
		return function RightPaneTitle() {
			const react = rightReact();
			return react.createElement(
				"span",
				{ className: "dap-right-title" },
				createActivityPaneGlyph(),
				react.createElement("span", null, "活动会话"),
			);
		};
	}

	/** 右栏 tab 正文组件：把既有窗格 DOM 挂进一个容器 div。
	 *  用 createElement 而非 JSX——本插件构建产物不引入 JSX 运行时预编译，宿主
	 *  ModuleLoader 的 require 表已提供 react。 */
	function createRightPaneBody() {
		return function RightPaneBody() {
			const react = rightReact();
			const hostRef = react.useRef(null);
			react.useEffect(() => {
				const host = hostRef.current;
				if (host === null) return undefined;
				sidebarRightHost = host;
				queueSync();
				return () => {
					if (sidebarRightHost === host) sidebarRightHost = null;
					// 只摘掉「确实停在本 tab 正文里」的窗格：停用右栏停靠后窗格会搬回左列，
					// 此时用户再关掉这个（已空置的）tab，不能顺手把左列的窗格也摘了。
					const pane = document.querySelector(`[${PANE_ATTR}]`);
					if (pane !== null && pane.getAttribute("data-dap-docked") === "right") pane.remove();
					// 摘除后立即排一轮同步，让窗格回到它该在的落点（左列）。
					queueSync();
				};
			}, []);
			return react.createElement("div", { className: "dap-right-host", ref: hostRef });
		};
	}

	// ---- 宿主侧栏三状态角标（新增功能）：glyph 组件读的模块级快照 ----
	/** 三状态角标的最新计数（syncBadgeSurface 每轮刷新）；glyph 组件据此渲染，
	 *  面板正文据此列出分组明细。初值全 0，对应「0 值仍常显并置灰」。 */
	/** 未读完成提醒数（R-01-026/AC-10、AC-12）：与 completed 同源，计数大于 0 时
	 *  侧栏 glyph 的完成色点带未读提示环。glyph 与 aria 文案共用这一份读数。 */
	let badgeCounts = { running: 0, interaction: 0, completed: 0, completedUnread: 0 };
	/** 三状态角标明细：按状态分组的条目快照（面板正文列条目用）。 */
	let badgeEntries = { running: [], interaction: [], completed: [] };
	/** 强调动画的收口 timer（新增计数时播一次，到期摘属性）。 */
	let badgeHitTimer = null;
	const badgeListeners = new Set();

	/** 角标快照订阅（glyph 组件用；重挂载即重新订阅，卸载即全部释放）。 */
	function subscribeBadgeCounts(listener) {
		badgeListeners.add(listener);
		return () => badgeListeners.delete(listener);
	}

	/** 通知角标订阅者重新读取快照。 */
	function notifyBadgeCounts() {
		for (const listener of [...badgeListeners]) {
			try {
				listener();
			} catch {}
		}
	}

	/** 角标面刷新（窗格无关，R-01-026/AC-03、AC-04）：render() 在**取得窗格之前**调用，
	 *  故右侧栏 tab 被用户关闭、宿主布局未就位、hero 无会话座时角标仍随会话状态推进。
	 *  计数与明细口径取 src/core.mjs 的 classifyActiveEntries 单点（只统计主会话三类，与窗格数量徽标
	 *  同源）；明细条目取自同一轮派生（deriveActiveModel），与窗格卡片一致。
	 *  去重另起一路 lastBadgeSig（计数三元组 + 三组明细 id），不与窗格渲染签名共用——
	 *  共用会让面板关闭期间角标停在旧计数。计数增加时按类播一次强调动画。
	 *  @param activeEntries 本轮活动条目（含完成提醒，来自 deriveActiveModel 的 active）
	 *  @param doneList 本轮已完成分区条目（呈现分批用；三类归类以活动条目为准） */
	function syncBadgeSurface(activeEntries, doneList) {
		const active = Array.isArray(activeEntries) ? activeEntries : [];
		const done = Array.isArray(doneList) ? doneList : [];
		// 口径单点（src/core.mjs#classifyActiveEntries）：一次归类同时给出三组条目与计数，
		// 弹窗明细与角标计数同源；active 已含完成提醒条目（partitionDoneEntries 只是呈现
		// 分批、不改变 active 内容），故已完成组即 done 分区同集合，不会重复计数。
		// 已读游标一并传入（R-01-026/AC-09～AC-12）：完成提醒条目在此就地得到 unread
		// 字段，弹窗明细、侧栏 glyph 的未读读数和窗格「已完成」分区因此共用同一判定。
		const groups = classifyActiveEntries(active, doneReadById);
		const completedUnread = groups.completed.filter((entry) => entry.unread === true).length;
		const next = { running: groups.running.length, interaction: groups.interaction.length, completed: groups.completed.length, completedUnread };
		badgeEntries = { running: groups.running, interaction: groups.interaction, completed: groups.completed };
		// 交互提醒浮层（东家 2026-11-26）：挂在签名去重之前——「等待满 30 秒」本身不改变
		// 计数签名，放在去重之后永远不会触发。这里每轮渲染都会走到（1 秒时钟 / 推送）。
		maybeAutoOpenInteractionPrompt(badgeEntries.interaction, Date.now());
		if (interactionPromptOpen) renderInteractionPrompt();
		// 左侧栏内嵌执行列表：与角标同一轮派生结果，窗格缺席/停用时照常推进。
		syncSidebarExecutionList(active);
		// 完成提醒条目同时进 doneEntriesById（R-01-026/AC-12）：弹窗/角标点击也要能把
		// 已读游标推进到条目进入时刻，而这条路径不经过窗格渲染循环——窗格被关闭、宿主
		// 布局缺失时仍然成立。同一对象重复登记（窗格路径也写同一 map）是幂等的。
		for (const entry of groups.completed) {
			doneEntriesById.set(String(entry.id), entry);
		}
		const sig = JSON.stringify([next, groups.running.map((entry) => entry.id), groups.interaction.map((entry) => entry.id), groups.completed.map((entry) => entry.id)]);
		if (sig === lastBadgeSig) return;
		lastBadgeSig = sig;
		const prev = lastBadgeCounts;
		// 「新增」= 计数相对上一帧增加（首次记账只建立基线，不播动画）。
		// 「需要交互」新增单独识别：它要求用户立刻行动，走更高对比的强调变体
		//（金色 + 更快一轮），与运行中/已完成的新增区分开。
		const alert = prev !== null && next.interaction > prev.interaction;
		// 三种类型任一新增都触发动画（东家 2026-10-14 反馈：每种类型有新增都要提醒）；
		// 「需要交互」额外升级为 alert 变体，因为它是唯一要求用户立刻行动的一类。
		const hit = prev !== null
			&& (next.running > prev.running || next.interaction > prev.interaction || next.completed > prev.completed);
		lastBadgeCounts = next;
		badgeCounts = next;
		notifyBadgeCounts();
		const glyph = document.querySelector(".dap-badge-glyph");
		if (glyph === null) return;
		if (badgeHitTimer !== null) {
			clearTimeout(badgeHitTimer);
			badgeHitTimer = null;
		}
		glyph.removeAttribute("data-badge-hit");
		glyph.removeAttribute("data-badge-alert");
		if (!hit || prefersReducedMotion()) return;
		// 标记本次新增落在哪一类（CSS 按属性给不同色相的光环，用户一眼能看出是哪类在涨）。
		const bump = prev === null
			? ""
			: next.interaction > prev.interaction
				? "interaction"
				: next.completed > prev.completed
					? "completed"
					: "running";
		glyph.setAttribute("data-badge-bump", bump);
		// 强制一次样式重算，保证连续两次新增都能重启同一段动画（摘属性后立即重挂）。
		void glyph.offsetWidth;
		if (alert) glyph.setAttribute("data-badge-alert", "");
		glyph.setAttribute("data-badge-hit", "");
		// 收口时长按实际动画长度取（alert 更快但次数更多，取两者较大值再留一帧余量）。
		const hitMs = alert ? BADGE_ALERT_HIT_MS : BADGE_HIT_MS;
		badgeHitTimer = setTimeout(() => {
			badgeHitTimer = null;
			glyph.removeAttribute("data-badge-hit");
			glyph.removeAttribute("data-badge-alert");
			glyph.removeAttribute("data-badge-bump");
		}, hitMs);
	}

	/** 三状态角标图标组件（sidebar.panellist 的 glyph）：宿主给 16/18px 字形盒，
	 *  放不下三个带数字的角标，故呈三枚状态色点——精确计数在 aria-label/title
	 *  与点击后打开的面板里。计数为 0 的点置灰不隐藏（避免布局跳动）。
	 *  「已完成」点的点亮判据不是计数而是**未读数**（R-01-026/AC-16）：全部已读时
	 *  与计数为 0 同款置灰——点亮本身就代表「还有没看过的完成提醒」。 */
	function createStatusBadgeGlyph() {
		return function StatusBadgeGlyph() {
			const react = rightReact();
			// useSyncExternalStore：宿主重渲染与计数变化都能拿到最新快照。
			react.useSyncExternalStore(subscribeBadgeCounts, () => badgeCounts);
			const counts = badgeCounts;
			// 文字通道承担颜色之外的全部信息：完成色点的未读提示是纯视觉通道，读屏用户只能
			// 从这里取得「还有几条完成提醒没看」（R-01-026/AC-10）；全部读过时明说「已全部读」
			// （R-01-026/AC-16），于是「点为什么是灰的」也有文字依据；没有完成提醒时不追加后缀。
			const label = "运行中 " + counts.running + "，需要交互 " + counts.interaction + "，已完成 " + counts.completed
				+ (counts.completedUnread > 0
					? "（" + counts.completedUnread + " 个未读）"
					: counts.completed > 0 ? "（已全部读）" : "");
			// 三枚点的点亮判据：运行中/需要交互按各自计数；已完成按**未读**完成提醒数——
			// 全部已读即与计数为 0 同款置灰（R-01-026/AC-16），不再出现「都读过了却仍亮绿」。
			const dots = [["running", counts.running > 0], ["interaction", counts.interaction > 0], ["completed", counts.completedUnread > 0]];
			// 鼠标与键盘路径统一由「宿主行按钮上的原生 click 监听」承载（见组件内的
			// useEffect）：宿主把整行绑成了 selectPanel(id)，React 18 的合成事件委托在
			// 根容器上，故在行按钮自身（冒泡早于根容器）拦下并 stopPropagation，宿主
			// 处理器即收不到这次点击。
			// 不在 document 上拦点击：本仓库明令禁止（scripts/check.mjs 有断言）。
			// 键盘激活同样走 click——<button> 的 Enter/Space 由浏览器合成 click 事件
			// 派发在按钮自身，无需另绑 keydown。
			const glyphRef = react.useRef(null);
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
				// 清理在卸载/行按钮换代时执行：监听器不残留在宿主 DOM 上。
				return () => row.removeEventListener("click", onClick);
			}, []);
			return react.createElement(
				"span",
				{
					className: "dap-badge-glyph",
					"aria-label": label,
					title: label,
					role: "img",
					ref: glyphRef,
					// 「需要交互」常闪开关：声明式给出，随宿主重渲染与 React 重挂都自动跟随，
					// 不靠命令式挂属性（重挂会连同属性一起丢）。计数归零即摘，动画随之停止。
					"data-badge-awaiting": counts.interaction > 0 ? "true" : undefined,
					// 完成未读提示（R-01-026/AC-10、AC-12）：有未读完成提醒时完成色点带提示环，
					// 与窗格「已完成」分区的未读标识同一判定、同一视觉语言（实心 + 色条同源绿色）；
					// 全部已读即摘除，回到普通置灰/点亮的静态色点。
					"data-badge-unread": counts.completedUnread > 0 ? "true" : undefined,
				},
				dots.map(([tone, on]) => react.createElement("i", { key: tone, "data-tone": tone, "data-on": on ? "true" : "false" })),
			);
		};
	}

	/** 角标面板正文（main keyed 面板）：按三个状态分组列出条目，点击条目跳转会话。
	 *  为空的分组显示占位文案；与窗格共用同一份条目快照。 */
	function createStatusBadgePanel() {
		return function StatusBadgePanel() {
			const react = rightReact();
			react.useSyncExternalStore(subscribeBadgeCounts, () => badgeEntries);
			const groups = [
				["running", "运行中", badgeEntries.running],
				["interaction", "需要交互", badgeEntries.interaction],
				["completed", "已完成", badgeEntries.completed],
			];
			return react.createElement(
				"div",
				{ className: "dap-badge-panel" },
				groups.map(([tone, title, entries]) => react.createElement(
					"div",
					{ className: "dap-badge-group", key: tone },
					react.createElement("div", { className: "dap-badge-group-title" }, title),
					entries.length === 0
						? react.createElement("div", { className: "dap-badge-empty" }, "暂无")
						: entries.map((entry) => react.createElement(
							"button",
							{ key: String(entry.id), type: "button", className: "dap-badge-item", onClick: () => openSessionFromBadge(entry.id) },
							entry.title ?? String(entry.id),
						)),
				)),
			);
		};
	}

	/** 角标面板内的条目跳转：复用窗格的会话导航（uiWorkspace.openSession）。
	 *  顺带把「已完成」条目标记为已读（R-01-026/AC-11、AC-12）：从侧栏弹窗点进会话与
	 *  窗格点卡是同一次「我看过了」的动作，两条路径必须写入同一份已读游标，否则同一
	 *  条目在弹窗里读过了、在窗格里还挂着未读。非完成提醒条目在该 map 中不存在，
	 *  markDoneRead 自行短路。 */
	function openSessionFromBadge(sessionId) {
		markDoneRead(sessionId);
		if (typeof ctx.get("uiWorkspace")?.openSession !== "function") return;
		lastActivatedId = sessionId;
		cancelStaleOpenRetries({ activatedId: sessionId });
		attemptOpen(sessionId, 0);
	}

	// ---- 交互提醒浮层（东家 2026-11-26：需要交互超 30 秒无人应答自动弹出）----
	/** 浮层根元素：惰性创建后常驻，关闭只隐藏（复用节点，避免反复建树）。
	 *  与角标弹窗刻意分开做：没有遮罩、不抢焦点、不拦键盘——用户可能正在别处输入。 */
	let interactionPromptEl = null;
	/** 浮层是否在屏。 */
	let interactionPromptOpen = false;
	/** 已自动提醒过的批次签名（未回答交互会话 id 的稳定排序串）：同一批只自动弹一次。 */
	let interactionPromptBatch = "";
	/** 浮层条目节点复用表：sessionId → 复用单元（只改文案与顺序，不重建行）。 */
	const interactionPromptItems = new Map();

	/** 浮层条目行（复用单元）：状态点 + 标题 + 元信息 + 「去回复」 + 等待说明 + 提问列表。
	 *  @returns {{ el: HTMLElement, title: HTMLElement, meta: HTMLElement, note: HTMLElement, list: HTMLElement, go: HTMLButtonElement }} */
	function makeInteractionPromptItem() {
		const item = makeEl("div", "dap-inprompt-item");
		const head = makeEl("div", "dap-inprompt-item-head");
		head.append(makeEl("span", "dap-inprompt-dot"));
		const title = makeEl("span", "dap-inprompt-title");
		const meta = makeEl("span", "dap-inprompt-meta");
		const go = document.createElement("button");
		go.type = "button";
		go.className = "dap-inprompt-go";
		go.textContent = "去回复";
		head.append(title, meta, go);
		const note = makeEl("div", "dap-inprompt-note");
		const list = makeEl("ol", "dap-inprompt-list");
		item.append(head, note, list);
		return { el: item, title, meta, note, list, go, listSig: "" };
	}

	/** 惰性创建浮层骨架：标题行（标题 + 计数 + 稍后处理）+ 条目容器 + 底部说明。
	 *  节点全部一次建成并常驻，条目行按会话 id 复用——自动浮出时不做整表重建。 */
	function ensureInteractionPrompt() {
		if (interactionPromptEl !== null && interactionPromptEl.isConnected) return interactionPromptEl;
		const root = makeEl("section", "dap-inprompt");
		root.hidden = true;
		// 读屏通道：自动出现时只播报「有会话在等你回复」，不打断当前输入（不抢焦点）。
		root.setAttribute("role", "status");
		root.setAttribute("aria-live", "polite");
		root.setAttribute("aria-label", "需要交互的会话");
		const head = makeEl("div", "dap-inprompt-head");
		const title = makeEl("div", "dap-inprompt-head-title");
		title.textContent = "需要你回复";
		const count = makeEl("span", "dap-inprompt-count");
		const close = document.createElement("button");
		close.type = "button";
		close.className = "dap-inprompt-close";
		close.setAttribute("aria-label", "稍后处理");
		close.title = "稍后处理";
		close.append(createCloseIcon());
		close.addEventListener("click", () => closeInteractionPrompt());
		head.append(title, count, close);
		const body = makeEl("div", "dap-inprompt-body");
		const foot = makeEl("div", "dap-inprompt-foot");
		foot.textContent = "在会话里回复后，这里会自动收起。";
		root.append(head, body, foot);
		document.body.append(root);
		interactionPromptEl = root;
		window.addEventListener("resize", onInteractionPromptResize);
		return root;
	}

	/** 浮层定位（东家 2026-11-26 三轮调整后的终态）：固定在**中间会话区左上角**、
	 *  标题页签栏正下方——取会话滚动区的左/上边界内缩 16/12px 作起点，避开页签栏与
	 *  标题行。会话滚动区不可得时回落到左栏角标行右侧，两者都不可得时落视口左上。
	 *  尺寸与坐标写内联样式（位置随窗口变化，静态 CSS 无法表达）。 */
	function positionInteractionPrompt() {
		const root = interactionPromptEl;
		if (root === null) return;
		const width = Math.min(340, Math.max(240, window.innerWidth - 24));
		const measure = (selector) => {
			const el = document.querySelector(selector);
			return el !== null && typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
		};
		const centerRect = measure("[data-conversation-scroll]");
		const glyphRect = measure(".dap-badge-glyph");
		let left = 16;
		let top = 16;
		if (centerRect !== null && centerRect.width > 0) {
			// 中间区域左上方：左缘对齐会话内容区并内缩，顶端落在页签栏（标题 tab）之下。
			left = centerRect.left + 16;
			top = centerRect.top + 12;
		} else if (glyphRect !== null && glyphRect.width > 0) {
			// 回落：贴左栏角标行右侧（角标行与浮层同高起步），保持不压住入口行。
			left = glyphRect.right + 10;
			top = glyphRect.top - 12;
		}
		const clampedLeft = Math.max(12, Math.min(left, window.innerWidth - width - 12));
		const clampedTop = Math.max(12, Math.min(top, window.innerHeight - 160));
		root.style.width = width + "px";
		root.style.left = Math.round(clampedLeft) + "px";
		root.style.top = Math.round(clampedTop) + "px";
		// 由 bottom 锚定改为 top 锚定：显式清掉 bottom 的内联值，避免两套锚点共同生效。
		root.style.bottom = "auto";
	}

	function onInteractionPromptResize() {
		if (interactionPromptOpen) positionInteractionPrompt();
	}

	/** 按当前快照渲染浮层内容：只列「需要交互」的条目，每条给出等待时长、等待说明与
	 *  结构化提问预览（最多 3 条，超出提示去会话里看）。条目节点按 id 复用，先比再写。 */
	function renderInteractionPrompt() {
		const root = interactionPromptEl;
		if (root === null) return;
		const body = root.querySelector(".dap-inprompt-body");
		const count = root.querySelector(".dap-inprompt-count");
		if (body === null || count === null) return;
		const entries = Array.isArray(badgeEntries.interaction) ? badgeEntries.interaction : [];
		const countText = String(entries.length);
		if (count.textContent !== countText) count.textContent = countText;
		// 先回收本轮不再需要交互的条目，再按序就位（与角标弹窗同一纪律：不动未变化的行）。
		const live = new Set(entries.map((entry) => String(entry.id)));
		for (const [key, item] of interactionPromptItems) {
			if (live.has(key)) continue;
			item.el.remove();
			interactionPromptItems.delete(key);
		}
		entries.forEach((entry, index) => {
			const key = String(entry.id);
			let item = interactionPromptItems.get(key);
			if (item === undefined) {
				item = makeInteractionPromptItem();
				interactionPromptItems.set(key, item);
				// 回调只绑一次，按 key 取当前快照里的会话 id：文案随后变化无需重绑。
				item.go.addEventListener("click", () => {
					closeInteractionPrompt();
					openSessionFromBadge(key);
				});
			}
			const titleText = entry.title ?? key;
			if (item.title.textContent !== titleText) item.title.textContent = titleText;
			// 元信息：工作区（有则显示）+ 已等待多久（阻塞等待自 stateAt 起算）。
			const ws = typeof entry.workspaceTitle === "string" ? entry.workspaceTitle : "";
			const age = typeof entry.awaitAge === "string" ? entry.awaitAge : "";
			const metaText = [ws, age === "" ? "" : "等待 " + age].filter((part) => part !== "").join(" · ");
			if (item.meta.textContent !== metaText) item.meta.textContent = metaText;
			item.meta.hidden = metaText === "";
			// 交互信息：阻塞等待的说明（等待回答/审批中）在上，结构化提问预览在下。
			const noteText = typeof entry.pendingText === "string" ? entry.pendingText : "";
			if (item.note.textContent !== noteText) item.note.textContent = noteText;
			item.note.hidden = noteText === "";
			const preview = entry.questionPreview ?? null;
			const questions = preview !== null && Array.isArray(preview.items) ? preview.items : [];
			const lines = questions.map((question) => (typeof question?.text === "string" ? question.text : "")).filter((text) => text !== "");
			const omitted = preview !== null && preview.omitted === true;
			const listSig = JSON.stringify([lines, omitted]);
			if (item.listSig !== listSig) {
				item.listSig = listSig;
				const nodes = lines.map((text) => {
					const line = document.createElement("li");
					line.textContent = text;
					return line;
				});
				if (omitted) {
					const more = document.createElement("li");
					more.className = "dap-inprompt-more";
					more.textContent = "…还有更多问题，去会话里查看";
					nodes.push(more);
				}
				item.list.replaceChildren(...nodes);
			}
			item.list.hidden = lines.length === 0 && !omitted;
			const ref = body.children[index] ?? null;
			if (ref !== item.el) body.insertBefore(item.el, ref);
		});
	}

	function openInteractionPrompt() {
		const root = ensureInteractionPrompt();
		interactionPromptOpen = true;
		renderInteractionPrompt();
		positionInteractionPrompt();
		root.hidden = false;
	}

	function closeInteractionPrompt() {
		interactionPromptOpen = false;
		if (interactionPromptEl !== null) interactionPromptEl.hidden = true;
	}

	/** 自动弹出判定（东家 2026-11-26）：三条同时成立才浮出——开关开启、存在阻塞等待已满
	 *  INTERACTION_PROMPT_DELAY_MS 的交互条目、且这一批还没自动提醒过。批次签名取未回答
	 *  交互会话 id 的稳定排序串：同一批只弹一次（用户关掉后不再骚扰），集合变化（新会话
	 *  进来或旧的答完）才算新批次；全部答完即清空批次，下一批交互重新提醒。
	 *  @param interactionEntries 本轮「需要交互」条目（syncBadgeSurface 的归类结果）
	 *  @param now 本轮渲染时钟（毫秒） */
	function maybeAutoOpenInteractionPrompt(interactionEntries, now) {
		const entries = Array.isArray(interactionEntries) ? interactionEntries : [];
		if (entries.length === 0) {
			interactionPromptBatch = "";
			if (interactionPromptOpen) closeInteractionPrompt();
			return;
		}
		if (paneOptions.interactionPrompt !== true) return;
		if (interactionPromptOpen) return;
		const signature = entries.map((entry) => String(entry.id)).sort().join("|");
		if (signature === interactionPromptBatch) return;
		// 触发门槛：至少一条阻塞等待已满阈值（stateAt 不可得时视为不满足，宁可不弹）。
		const ready = entries.some((entry) => {
			const stateAt = Number(entry.stateAt);
			return Number.isFinite(stateAt) && now - stateAt >= INTERACTION_PROMPT_DELAY_MS;
		});
		if (!ready) return;
		interactionPromptBatch = signature;
		openInteractionPrompt();
	}

	// ---- 三状态角标弹窗（东家 2026-10-14 反馈：点侧栏入口要弹窗打开，而不是切主面板）----
	/** 弹窗根遮罩元素（首次打开时惰性创建，卸载时移除）。 */
	let badgeModalEl = null;
	let badgeModalOpen = false;
	/** 打开前的焦点：关闭时归还，键盘用户不丢位置。 */
	let badgeModalReturnFocus = null;
	/** 弹窗三组的常驻骨架记录：`tone → { count, empty, items, byId }`；非 null 即表示
	 *  弹窗骨架已建好（renderBadgeModal 的就位判据）。骨架只在 ensureBadgeModal 时建一次，
	 *  此后每轮渲染只改文案与顺序（见 renderBadgeModal）。 */
	let badgeModalGroups = null;

	/** 弹窗条目行（复用单元）：状态色点 + 标题 + 工作区后缀 + 已读/未读状态文本 +
	 *  行尾跳转提示。子节点一次建成后常驻——工作区后缀用文本 + hidden 表达有无，
	 *  状态文本按条目是否有已读语义整段隐藏，避免增删节点。
	 *  @param {string} tone 条目所属分组（running / interaction / completed）。
	 *  @returns {{ el: HTMLButtonElement, title: HTMLElement, ws: HTMLElement, state: HTMLElement }} */
	function makeBadgeModalItem(tone) {
		const item = document.createElement("button");
		item.type = "button";
		item.className = "dap-modal-item";
		item.dataset.tone = tone;
		item.append(makeEl("span", "dap-modal-dot"));
		const text = makeEl("span", "dap-modal-item-text");
		const name = makeEl("span", "dap-modal-item-title");
		const ws = makeEl("span", "dap-modal-item-ws");
		ws.hidden = true;
		// 已读/未读状态文本（R-01-026/AC-09～AC-12）：只有「已完成」组的条目会写入，
		// 其余组（与未读语义无关）整段隐藏——节点常驻、不参与增删。
		const state = makeEl("span", "dap-modal-item-state");
		state.hidden = true;
		text.append(name, ws, state);
		// 行尾跳转提示（悬停/聚焦显现）；纯装饰，语义已由条目按钮的可访问名承载。
		const go = makeEl("span", "dap-modal-item-go");
		go.append(createGoIcon());
		item.append(text, go);
		return { el: item, title: name, ws, state };
	}

	/** 惰性创建弹窗骨架：遮罩 + 居中对话框（标题行带关闭按钮）。 */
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
		// 三组骨架在这里一次建成并常驻：段头、计数、空态与条目容器。
		// 条目节点随之跨轮复用（renderBadgeModal 只改文案与顺序），因此内容刷新
		// 不再销毁指针下的行——悬停态与点击时序都不被整表重建打断。
		const groups = new Map();
		for (const [tone, label] of BADGE_MODAL_GROUPS) {
			const group = makeEl("div", "dap-modal-group");
			group.dataset.tone = tone;
			const groupHead = makeEl("div", "dap-modal-group-head");
			const groupTitle = makeEl("span", "dap-modal-group-title");
			groupTitle.textContent = label;
			const count = makeEl("span", "dap-modal-group-count");
			// 「已完成」组段头行尾的「全部已读」按钮（R-01-026/AC-13）：与窗格「已完成」
			// 分区段头同一外观与语义，其它两组不创建该节点。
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
			// 「全部移入历史」（R-01-026/AC-14）：与窗格段头的同名入口同一动作（逐个确认
			// 写回 + 先清未读）；非「已完成」组不创建该节点。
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
			// byId 记录该组当前持有的条目节点（entry.id → 复用单元），跨轮复用与回收的依据。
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

	/** 按当前条目快照就地更新弹窗内容：三组（运行中 / 需要交互 / 已完成），
	 *  每条一行——状态色点 + 标题 + 工作区，点击即跳转并关闭弹窗。
	 *
	 *  增量复用（东家 2026-10-14 缺陷三「鼠标停在列表上一直闪」）：弹窗打开期间
	 *  render() 随 1 秒运行卡时钟与推送逐轮执行，若每轮 replaceChildren 整表重建，
	 *  指针下的 .dap-modal-item 被反复销毁重建——CSS :hover 与行尾箭头的 0.12s
	 *  过渡被反复打断重启，视觉上即持续闪烁（同 5509 行附近卡片区既有教训）。
	 *  故条目按 entry.id 复用节点、只改文案与顺序：路径上无 DOM 移动即无 hover 丢失。 */
	function renderBadgeModal() {
		const groups = badgeModalGroups;
		if (groups === null) return;
		// 组序直接取 BADGE_MODAL_GROUPS 单点口径：段头文案、骨架与渲染同源，
		// 增删分组只需改常量一处（避免骨骼与渲染各写一份三元组而漂移）。
		for (const [tone] of BADGE_MODAL_GROUPS) {
			const entries = badgeEntries[tone] ?? [];
			const rec = groups.get(tone);
			if (rec === undefined) continue;
			// 先比再写：textContent 赋值会换掉文本节点，即使内容相同也触发一次排版；
			// 计数与状态未变时这一轮就应当是纯粹的「无写入」（R-02-003/AC-01）。
			const countText = String(entries.length);
			if (rec.count.textContent !== countText) {
				rec.count.textContent = countText;
			}
			rec.count.toggleAttribute("data-zero", entries.length === 0);
			rec.empty.hidden = entries.length > 0;
			rec.items.hidden = entries.length === 0;
			// 「全部已读」按钮（R-01-026/AC-13）：只在「已完成」组且仍有未读条目时显示，
			// 按钮文案带未读数，读屏与悬停提示同源。
			if (rec.readAll != null) {
				const unreadCount = entries.filter((entry) => entry.unread === true).length;
				const labelText = `全部标记为已读（${unreadCount}）`;
				rec.readAll.hidden = unreadCount === 0;
				if (rec.readAll.getAttribute("aria-label") !== labelText) rec.readAll.setAttribute("aria-label", labelText);
				if (rec.readAll.title !== labelText) rec.readAll.title = labelText;
			}
			// 「全部移入历史」按钮（R-01-026/AC-14）：与未读无关——组里有条目即可整批确认，
			// 条数为 0 时整枚隐藏；可访问名称给出本组条数。
			if (rec.doneAll != null) {
				const labelText = `全部标记为已读并移入历史（${entries.length}）`;
				rec.doneAll.hidden = entries.length === 0;
				if (rec.doneAll.getAttribute("aria-label") !== labelText) rec.doneAll.setAttribute("aria-label", labelText);
				if (rec.doneAll.title !== labelText) rec.doneAll.title = labelText;
			}
			// 先回收本轮不再出现的条目节点（会话落定/归档后不再属于该组），再按序就位。
			// 顺序不可颠倒：残留节点若还占着位置，下面的 ref 比对会误判成「顺序变了」，
			// 把悬停中的行也移除再插回，白丢一次 :hover。
			const live = new Set(entries.map((entry) => String(entry.id)));
			for (const [key, item] of rec.byId) {
				if (live.has(key)) {
					continue;
				}
				item.el.remove();
				rec.byId.delete(key);
			}
			entries.forEach((entry, index) => {
				const key = String(entry.id);
				let item = rec.byId.get(key);
				if (item === undefined) {
					item = makeBadgeModalItem(tone);
					rec.byId.set(key, item);
					// 点击回调只绑一次，按 key 取当前快照里的会话 id：条目文案随后
					// 变化时无需重绑，跳转目标永远是这一轮的最新 id。
					item.el.addEventListener("click", () => {
						setBadgeModalOpen(false);
						openSessionFromBadge(key);
					});
				}
				// 与 ws 同样先比再写：无条件赋值也会换掉文本节点，白触发一次排版。
				const titleText = entry.title ?? key;
				if (item.title.textContent !== titleText) {
					item.title.textContent = titleText;
				}
				const wsText = entry.workspaceTitle ?? "";
				if (item.ws.textContent !== wsText) {
					item.ws.textContent = wsText;
				}
				item.ws.hidden = wsText === "";
				// 已读/未读标识（R-01-026/AC-09～AC-12）：只有「已完成」组的条目带 unread
				// 语义——状态文本写「未读」或空串（配 CSS 的空状态胶囊）、行上挂
				// data-unread 驱动状态点实心/空心与标题字重；其余分组一律摘属性、隐藏文本，
				// 与运行中/需要交互的既有呈现完全一致（不影响其它状态的展示）。
				const unread = tone === "completed" ? entry.unread === true : null;
				if (unread === null) {
					item.el.removeAttribute("data-unread");
					item.state.hidden = true;
					if (item.state.textContent !== "") {
						item.state.textContent = "";
					}
				} else {
					// 属性存在即未读（与窗格卡片的 toggleAttribute 同一语义）；已读移除属性，
					// 由 CSS 的 :not([data-unread]) 切换到空心状态点。
					item.el.toggleAttribute("data-unread", unread);
					const stateText = unread ? "未读" : "已读";
					if (item.state.textContent !== stateText) {
						item.state.textContent = stateText;
					}
					item.state.hidden = false;
				}
				// 无需再写 aria-label：状态文本是按钮内的真实文本节点，读屏会把它并入
				// 条目的可访问名（「会话标题 未读」），语义与视觉一致且不新增属性。
				// 只有顺序真正变化时才移动 DOM（与卡片区同一条纪律）：ref 与自身相等
				// 即位置未变，此时不碰 DOM——悬停中的条目不会被移除再插回。
				const ref = rec.items.children[index] ?? null;
				if (ref !== item.el) {
					rec.items.insertBefore(item.el, ref);
				}
			});
		}
	}

	/** 开合弹窗：打开时按快照渲染内容并把焦点送进对话框，关闭时归还焦点。 */
	function setBadgeModalOpen(open) {
		const el = ensureBadgeModal();
		if (open === badgeModalOpen) return;
		badgeModalOpen = open;
		el.hidden = !open;
		if (open) {
			// Esc/Tab 只在弹窗开着时拦截（捕获期早于宿主自己的 Escape 处理）。
			document.addEventListener("keydown", onBadgeModalKeydown, true);
			badgeModalReturnFocus = document.activeElement;
			renderBadgeModal();
			requestAnimationFrame(() => {
				if (!badgeModalOpen) return;
				el.querySelector(".dap-modal-close")?.focus();
			});
			return;
		}
		document.removeEventListener("keydown", onBadgeModalKeydown, true);
		const back = badgeModalReturnFocus;
		badgeModalReturnFocus = null;
		if (back !== null && back !== undefined && back.isConnected === true) back.focus?.();
	}

	/** 弹窗的键盘收口（只在弹窗打开期间挂载文档监听，关闭即摘——不做常驻全局监听）：
	 *  Esc 关闭对话框，Tab 在对话框内循环（焦点陷阱）。两条都必须先判 badgeModalOpen
	 *  ——常驻监听若在弹窗关闭时仍 preventDefault/stopPropagation，会把宿主的
	 *  Escape/Tab 行为一并吞掉（宿主用 Esc 关自己的浮层、Tab 走自己的焦点序）。 */
	function onBadgeModalKeydown(event) {
		if (!badgeModalOpen) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			setBadgeModalOpen(false);
			return;
		}
		if (event.key !== "Tab" || badgeModalEl === null) return;
		// 焦点陷阱：可聚焦元素为对话框内可见的按钮（关闭键与条目行）。
		const focusables = [...badgeModalEl.querySelectorAll("button")].filter((el) => !el.disabled && el.offsetParent !== null);
		if (focusables.length === 0) return;
		const first = focusables[0];
		const last = focusables[focusables.length - 1];
		const active = document.activeElement;
		// 焦点落在对话框外（或 Tab 越过两端）即回卷到另一端；否则交给浏览器默认顺序。
		if (event.shiftKey && (active === first || !badgeModalEl.contains(active))) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && (active === last || !badgeModalEl.contains(active))) {
			event.preventDefault();
			first.focus();
		}
	}
	/** 三状态角标接线（可选）：在宿主侧栏注册一行入口（sidebar.panellist，
	 *  行内 glyph 承载整行点击 → 弹窗）。宿主未提供 slots / react 时整段跳过。 */
	function connectStatusBadges() {
		if (badgePanelDisposer !== null || badgeWiringTried) return;
		badgeWiringTried = true;
		const slots = optionalService("slots");
		if (!slots) return;
		try {
			rightReact();
		} catch {
			return;
		}
		try {
			// 只注册侧栏入口行；正文改用自建弹窗（东家 2026-10-14 反馈：点入口要弹窗，
			// 而不是切到 main 主面板）。因此不再注册 main keyed 面板。
			badgePanelDisposer = slots.inject("sidebar.panellist", () =>
				slots.register({ name: "sidebar.panellist", id: BADGE_PANEL_ID, order: BADGE_ROW_ORDER, label: "活动会话" }, createStatusBadgeGlyph()),
			) ?? null;
		} catch {
			badgePanelDisposer = null;
		}
		// 不在此常驻挂 keydown：Esc/Tab 监听只服务开着的弹窗，由 setBadgeModalOpen
		// 成对挂摘（不在 document 上拦点击——本仓库禁止，scripts/check.mjs 有断言）。
	}

	/** 按「左侧活动会话入口」配置注册或注销宿主侧栏行。关闭时同时收起已打开的角标
	 *  弹窗；入口行注销后内嵌执行列表自动回退到「自动化任务」行之后定位。 */
	function syncSidebarEntryVisibility() {
		if (paneOptions.sidebarEntryEnabled === false) {
			if (badgeModalOpen) setBadgeModalOpen(false);
			if (badgePanelDisposer !== null) {
				try {
					badgePanelDisposer();
				} catch {}
				badgePanelDisposer = null;
			}
			badgeWiringTried = false;
			return;
		}
		if (badgePanelDisposer === null) connectStatusBadges();
	}

	// ---- 左侧栏内嵌「正在执行」会话列表 ----
	// 宿主侧栏没有面板行之下的自定义内容槽，故直接向侧栏面板列表 nav 注入一段常驻列表
	// （插在「自动化任务」行之后）。列表只收主会话：运行中、等待交互、已完成未读、出错未读；
	// 完成/错误条目沿用「已完成」分区的已读游标：点击列表条目即自动已读并直接从列表移除；
	// 当前会话聚焦（含任务栏激活回前台、刷新/重连后当前会话、停留期间产生完成/出错）时
	// 自动已读，但条目以「已读」态（中性灰点、停止呼吸）继续留在列表，直到下一次切换会话
	// 才移除——避免自动已读把正在执行列表直接清空。
	let sideRunEl = null;
	let sideRunCountEl = null;
	let sideRunListEl = null;
	const sideRunItems = new Map();
	let sideRunSig = "";
	let sideRunNavObserver = null;
	let sideRunObservedNav = null;
	/** 因「当前会话聚焦」被自动已读、但仍在列表中保留为「已读」的会话 id。
	 *  点击该条目时直接移除；下一次切换会话时统一清理。 */
	const sideRunAutoReadIds = new Set();
	let sideRunAutoReadLastCurrentId = null;
	let sideRunAutoReadSeen = false;

	/** 跟随会话切换清理自动已读保留项：进入当前会话的那一次切换保留其条目，
	 *  此后切换到别的会话即移除；首次观测只登记基线。 */
	function syncSideRunAutoReadOnSwitch(currentId) {
		const id = currentId === null || currentId === undefined ? "" : String(currentId);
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

	/** 定位宿主左侧栏的面板列表 nav：优先以本插件「活动会话」行的 glyph 为锚，
	 *  找不到时回退到含「自动化任务」面板行的 nav。 */
	function findSidebarNav() {
		const glyph = document.querySelector(".dap-badge-glyph");
		const viaGlyph = glyph?.closest?.("nav") ?? null;
		if (viaGlyph !== null) return viaGlyph;
		for (const nav of document.querySelectorAll("nav")) {
			for (const button of nav.querySelectorAll("button")) {
				const label = (button.getAttribute("aria-label") ?? button.textContent ?? "").trim();
				if (SCHEDULE_PANEL_LABELS.has(label)) return nav;
			}
		}
		return null;
	}

	/** 在侧栏 nav 中找「自动化任务」面板行按钮（各语言标签见 SCHEDULE_PANEL_LABELS）。 */
	function findScheduleRow(nav) {
		for (const button of nav.querySelectorAll("button")) {
			const label = (button.getAttribute("aria-label") ?? button.textContent ?? "").trim();
			if (SCHEDULE_PANEL_LABELS.has(label)) return button;
		}
		return null;
	}

	/** 观察侧栏 nav 的直接子节点变化：宿主重渲染可能移除本列表或替换面板行，
	 *  下一轮渲染会重新定位并放回（本函数自身插入也会触发一次，幂等）。 */
	function observeSideRunNav(nav) {
		if (sideRunObservedNav === nav) return;
		sideRunNavObserver?.disconnect();
		sideRunObservedNav = nav;
		if (nav === null) {
			sideRunNavObserver = null;
			return;
		}
		sideRunNavObserver = new MutationObserver(() => {
			if (!disposed) queueSync();
		});
		sideRunNavObserver.observe(nav, { childList: true });
	}

	/** 惰性创建内嵌列表骨架（标题 + 计数 + 列表容器），节点常驻跨轮复用。 */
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

	/** 把内嵌列表放到「自动化任务」行之后；该行不在（被取消固定）时退回本插件入口行之后。 */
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

	/** 侧栏列表条目行（复用单元）：状态点 + 标题 + 元信息（工作区 · 状态）。 */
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

	/** 由活动条目派生侧栏列表：只收主会话，运行中/等待交互常显；完成与出错只在未读时保留。 */
	function sideRunEntriesOf(active) {
		const out = [];
		for (const entry of Array.isArray(active) ? active : []) {
			if (entry === null || entry === undefined || entry.parentId !== null) continue;
			if (entry.kind === "running") {
				out.push({ entry, tone: "running", state: "运行中" });
				continue;
			}
			if (entry.kind !== "awaiting") continue;
			if (entry.waitClass === "blocked") {
				out.push({ entry, tone: "blocked", state: "等待交互" });
				continue;
			}
			if (entry.waitClass === "done") {
				if (entry.unread === true || sideRunAutoReadIds.has(String(entry.id))) {
					out.push({ entry, tone: "done", state: entry.unread === true ? "未读" : "已读" });
				}
				continue;
			}
			if (entry.waitClass === "error" && (entry.unread === true || sideRunAutoReadIds.has(String(entry.id)))) {
				out.push({ entry, tone: "error", state: entry.unread === true ? "出错未读" : "已读" });
			}
		}
		return out;
	}

	/** 同步左侧栏内嵌执行列表：定位 nav、放回列表节点、增量更新条目行。 */
	function syncSidebarExecutionList(active) {
		if (disposed) return;
		const entries = sideRunEntriesOf(active);
		const nav = findSidebarNav();
		if (nav === null) {
			observeSideRunNav(null);
			if (sideRunEl !== null) sideRunEl.remove();
			return;
		}
		observeSideRunNav(nav);
		const section = ensureSideRunSection();
		placeSideRunSection(nav, section);
		section.hidden = entries.length === 0;
		if (entries.length === 0) {
			for (const item of sideRunItems.values()) item.el.remove();
			sideRunItems.clear();
			sideRunSig = "";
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
					// 点击列表条目即自动已读并直接从列表移除；已被自动已读而保留的条目
					// 也在此直接移除（不等下一次切换会话）。
					sideRunAutoReadIds.delete(key);
					openSessionFromBadge(key);
				});
			}
			item.el.dataset.tone = tone;
			// 已读保留条目不再呼吸，未读点换成中性灰（见样式）。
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

	/** 重读配置通道快照；快照缺失（服务未就绪/命名空间未服务）即回落下一级通道。 */
	function syncHostConfigValue() {
		try {
			hostConfigValue = configController?.getSnapshot?.()?.value ?? null;
		} catch {
			hostConfigValue = null;
		}
	}

	/** 配置通道接线（可选）：宿主设置服务存在且服务了本插件命名空间时以其为第一优先
	 *  配置源；服务缺席或命名空间未服务时整段跳过，功能退化到 localStorage 通道。 */
	function connectHostConfig() {
		const controller = optionalService("configForms")?.get?.(SETTINGS_NAMESPACE) ?? null;
		if (controller === null || controller === undefined) return;
		configController = controller;
		syncHostConfigValue();
		try {
			configUnsubscribe = controller.subscribe?.(() => {
				if (disposed) return;
				// volatile-only 写入不重挂插件，配置变更只能靠订阅驱动一轮渲染
				// （生效值在 render 开头统一重算）。
				syncHostConfigValue();
				queueSync();
			}) ?? null;
		} catch {
			configUnsubscribe = null;
		}
	}
	/** 插件设置页卡片本体（React 函数组件，createElement 构造——本插件不引入 JSX）。
	 *  `view === "summary"` 时返回 null：宿主在插件列表行里只要求一句话摘要，
	 *  表单只出现在包详情页（`view === "page"`）。
	 *  写入走 controller.set("paneEnabled", next)：宿主 settings.mutate 成功后快照变化，
	 *  subscribe 回调驱动 client.mjs 的 connectHostConfig 订阅者重算并重绘窗格。
	 *  @param {object} react 宿主 ModuleLoader 提供的 react 运行时。
	 *  @param {object} controller configForms 的 ConfigFormController。
	 *  @param {(listener: Function) => Function} subscribe 稳定引用的订阅器。
	 *  @param {() => object} getSnapshot 稳定引用的快照读取器。
	 *  @returns {Function} React 组件。 */
	function createPaneSettingsCard(react, controller, subscribe, getSnapshot) {
		return function PaneSettingsCard(props) {
			const snap = react.useSyncExternalStore(subscribe, getSnapshot);
			const [busy, setBusy] = react.useState(false);
			const [failure, setFailure] = react.useState("");
			if (props?.view === "summary") return null;
			const status = snap?.status ?? "loading";
			const loading = status === "loading";
			const unavailable = status === "unavailable";
			// 值取宿主快照；schema 缺省 true——与 PANE_OPTION_DEFAULTS 同口径。
			const enabled = typeof snap?.value?.paneEnabled === "boolean" ? snap.value.paneEnabled : true;
			const sidebarEntryEnabled = typeof snap?.value?.sidebarEntryEnabled === "boolean" ? snap.value.sidebarEntryEnabled : true;
			const writable = snap?.writable !== false;
			const editable = !loading && !unavailable && writable && !busy;
			const onToggle = (field, next) => {
				if (!editable) return;
				setBusy(true);
				setFailure("");
				Promise.resolve()
					.then(() => controller.set(field, next))
					.then((ok) => {
						if (ok === false) setFailure("宿主拒绝了本次写入，请稍后重试。");
					})
					.catch((error) => setFailure(String(error?.message ?? error)))
					.finally(() => setBusy(false));
			};
			const note = loading
				? "正在读取宿主配置…"
				: unavailable
					? "宿主未服务本插件命名空间，开关不可用。"
					: writable
						? "关闭后左右两列都不再出现窗格，宿主右侧栏的本插件 tab 与引导页入口一并撤除；宿主侧栏角标与内嵌执行列表保留。重新打开后窗格按保存的位置回来。"
						: "当前配置只读（由 profile 补丁锁定），只能在文件里修改。";
			const entryNote = loading
				? "正在读取宿主配置…"
				: unavailable
					? "宿主未服务本插件命名空间，开关不可用。"
					: writable
						? "关闭后宿主左侧栏不再显示「活动会话」入口行（点击该行打开的三状态明细弹窗随之不可从左侧打开）；窗格与内嵌执行列表不受影响。"
						: "当前配置只读（由 profile 补丁锁定），只能在文件里修改。";
			return react.createElement(
				"section",
				{ className: "dap-settings-card", "data-dap-settings-card": "" },
				react.createElement("style", null, PANE_SETTINGS_CSS),
				react.createElement("h3", { className: "dap-settings-card-title" }, "活动会话窗格"),
				react.createElement(
					"label",
					{ className: "dap-settings-card-row" },
					react.createElement("input", {
						type: "checkbox",
						checked: enabled,
						disabled: !editable,
						onChange: () => onToggle("paneEnabled", !enabled),
						"data-pane-setting": "paneEnabled",
					}),
					react.createElement("span", null, "启用活动会话窗格"),
				),
				react.createElement("p", { className: "dap-settings-card-note" }, note),
				react.createElement(
					"label",
					{ className: "dap-settings-card-row" },
					react.createElement("input", {
						type: "checkbox",
						checked: sidebarEntryEnabled,
						disabled: !editable,
						onChange: () => onToggle("sidebarEntryEnabled", !sidebarEntryEnabled),
						"data-pane-setting": "sidebarEntryEnabled",
					}),
					react.createElement("span", null, "显示左侧「活动会话」入口"),
				),
				react.createElement("p", { className: "dap-settings-card-note" }, entryNote),
				failure === "" ? null : react.createElement("p", { className: "dap-settings-card-error", role: "alert" }, failure),
			);
		};
	}

	/** 插件设置页卡片（东家 2026-11-12 需求）：窗格总开关的唯一入口。
	 *  宿主插件页把 `plugins.bundle.config` 槽按包名派发给包自己的组件——宿主不按
	 *  Config schema 自动生成表单（`dsh-client-ui-plugin-manager/lib/client.js:6019-6023`
	 *  只派发槽位，没有通用渲染器），所以本插件必须自带一个卡片。读写都走已接好
	 *  的 configForms 控制器：读 subscribe/getSnapshot，写 controller.set(field, value)。
	 *  约束（宿主 pwsh7 卡片的同款教训）：交给 useSyncExternalStore 的 subscribe /
	 *  getSnapshot 必须是**稳定引用**，每次渲染新建闭包会无限重渲染。 */
	function connectPaneSettingsSlot() {
		const slots = optionalService("slots");
		if (!slots) return;
		const controller = configController;
		if (controller === null || controller === undefined) return;
		let react = null;
		try {
			react = rightReact();
		} catch {
			return;
		}
		// useSyncExternalStore 是 React 18 起才有的：宿主没有它就不注册（卡片退场好过白屏）。
		if (typeof react.useSyncExternalStore !== "function") return;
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
					createPaneSettingsCard(react, controller, subscribe, getSnapshot),
				),
			) ?? null;
		} catch {
			paneSettingsDisposer = null;
		}
	}

	/** 待执行的锚定补偿：档位切换时登记当前选中卡片顶部的视口相对位置，本轮渲染
	 *  提交后量测该卡新位置并补偿 scrollTop（R-01-021/AC-01）。
	 *  dsh 0.2.0（T-170 审核）：切回更高档位时窗口经 retain→ready 异步重建，时间线
	 *  内容分多帧长回——补偿在沉降窗内逐帧执行，位置稳定或超窗即撤（单帧补偿
	 *  会漏掉后期增长，锚点漂移）。 */
	let pendingDensityAnchor = null;
	/** 锚定补偿沉降窗截止时刻：窗内逐帧补偿，位置稳定提前撤，超窗强制撤。 */
	let densityAnchorDeadline = 0;
	/** 用户最近一次激活的卡片 id；打开重试链被更新的激活意图取代即取消。 */
	let lastActivatedId = null;
	/** 最近一次已处理的当前卡片；同一卡片的运行时重绘不反复打断用户手动滚动。 */
	let autoScrolledCurrentId = null;
	let autoScrolledCurrentCard = null;
	/** 迁移后的焦点让位是否仍在收敛中：为真时挂起自动定位，避免两者互相推翻
	 *  （迁移卡此时仍是「当前卡」且已搬入「已完成」区，自动定位会把刚接棒的邻居
	 *  推出视口）。由 settleFocusTarget 的有界复核循环置位与复位。 */
	let focusHandoffActive = false;
	/** 让位定位的目标会话 id 与其有效期截止时刻（见 FOCUS_HANDOFF_MS）。 */
	let focusHandoffId = null;
	let focusHandoffUntil = 0;
	/** 刚跨区迁移过、因而不参与自动定位的会话 id：迁移卡在迁移前往往就是「当前卡」，
	 *  搬入新区后自动定位会追着它把刚接棒焦点的邻居推出视口。集合在当前会话
	 *  （由用户导航决定）发生变化时清空——下次用户切到该会话仍会正常定位。 */
	const autoScrollSkipIds = new Set();
	/** 上一帧的当前会话 id：变化即视为一次用户导航，重置上条的跳过集合。 */
	let lastCurrentSessionId = null;
	/** 完成确认状态（R-01-002/AC-03、AC-10～AC-12）：id → { lastTurnEnd, ackedAt }，
	 *  来自宿主侧 ack 通道（SSE 全量快照），随每次推送整体替换。 */
	const completeAcksById = new Map();
	/** 上一帧已提交渲染的活动区 id 集合：活动区→历史区迁移检测（R-01-010/AC-07）。 */
	let prevRenderedActiveIds = new Set();
	/** 上一帧已提交渲染的历史区 id 集合：历史区→活动区迁移检测（R-01-010/AC-07）。 */
	let prevRenderedRecentIds = new Set();
	/** 迁移中 ghost 元素集合（含 id 索引）：同一 id 再迁移时旧 ghost 移除，卸载时统一清理。 */
	const moveGhosts = new Set();
	const moveGhostsById = new Map();
	/** 在飞平移的元素级清理（元素 → transitionend 监听移除 + 类与内联位移复位）：
	 *  平移中再次迁移以当前视觉矩形为起点重启；prune 与卸载时同步取消（R-01-010/AC-10）。 */
	const shiftCleanups = new Map();
	/** 活动区卡片 id → { el, kind } 复用表。 */
	const cardsById = new Map();
	/** 历史区卡片 id → { el } 复用表。 */
	const recentCardsById = new Map();
	/** 「已完成」分区卡片 id → { el } 复用表（与活动/历史区同构，参与迁移量取与回收）。 */
	const doneCardsById = new Map();
	/** 上一帧「已完成」分区已渲染的 id 集合（迁移检测的输入）。 */
	let prevRenderedDoneIds = new Set();
	/** 上一已提交帧的条目对象引用（active+recent 全量，1Hz 时钟局部刷新通道 T-189）：
	 *  随钟叶子文本全部可由这些对象与 Date.now() 重算（字段已在富化循环注入条目）。
	 *  生命周期：renderOk 提交分支随 lastSig 同点重建；渲染失败帧保留上一成功帧
	 *  （与 lastSig 同语义，失败帧的半更新 DOM 由下一轮全量重试自愈）；窗格重挂载
	 *  与卸载时清空——旧条目的卡片已随旧 pane/卸载移除，复用表查不到即自然跳过。 */
	let lastCommittedEntries = [];
	/** 历史区渐进呈现状态：候选由核心完整派生，DOM 与详情读取只覆盖当前前缀。 */
	let recentVisibleCount = RECENT_PAGE_SIZE;
	let recentTotal = 0;
	let recentHasMore = false;
	let recentAppendQueued = false;
	/** 运行中会话原生快照订阅：id → { unsubscribe, liveness, snapshot }。 */
	const livenessById = new Map();
	/** 委托周期进度锚点记账：id → progressAnchor 状态（R-01-009/AC-06）。 */
	const progressAnchorById = new Map();
	/** 订阅停止后保留最近快照与最后已知运行统计，供 awaiting/recent 卡继续显示上下文。 */
	const sessionDetailsById = new Map();
	/** 会话跳转的单一重试链；避免重复点击叠加 refresh/timer。 */
	const openRetryStates = new Map();
	/** 主会话目录一次性 load 的在途记账：id → promise（字段级加载指示消费）。 */
	const modelLoads = new Map();
	/** native cold-session log reads, one promise per session and no polling. */
	const historyLoads = new Map();
	/** 模型目录订阅（R-01-012/AC-16）：id → unsubscribe；模型选择切换经原生
	 *  modelDirectories store 推送即时到达，随可见性清理/卸载先 unsubscribe 再除名。 */
	const modelDirectorySubs = new Map();
	const logSourceSubs = new Map();
	/** 模型目录分组的 modelId → {name, reasoning} 索引（R-01-012/AC-17）：同一部署的
	 *  目录分组在主/子会话间共享，经主会话的目录订阅与一次性 models RPC 就地收割，
	 *  渲染时解析显示名与 effort 回退。无原型对象：模型 id 可能恰为 "constructor" 等
	 *  继承键名，不得穿透回退。 */
	const catalogEntries = Object.create(null);
	/** 部署级目录分组（dsh 0.1.5 起模型上下文的显示名/effort 解析来源）：由
	 *  remote.sessions.modelCatalog 与 modelDirectories 订阅推送共同收割。 */
	let catalogGroups = [];
	/** 部署级 modelCatalog 一次性读取的在途 Promise：成功即缓存、失败允许重试。 */
	let catalogPromise = null;
	/** 冷数据读取并发池：队列顺序即优先级（调用方已排序），逐个完成逐个重绘。 */
	const loadQueue = [];
	let loadInflight = 0;
	function pumpDetailLoads() {
		while (loadInflight < LOAD_CONCURRENCY && loadQueue.length > 0) {
			const job = loadQueue.shift();
			loadInflight += 1;
			job().finally(() => {
				loadInflight = Math.max(0, loadInflight - 1);
				if (!disposed) pumpDetailLoads();
			});
		}
	}
	function enqueueDetailLoad(job) {
		const promise = new Promise((resolve) => {
			loadQueue.push(() => job().then(resolve, resolve));
		});
		pumpDetailLoads();
		return promise;
	}
	/** 插件持有的会话引用登记（dsh 0.2.0 retain 生命周期，T-170）：String(id) →
	 *  { reference, session, eventSource, pending }。retain 以独立
	 *  source `dsh-activity-pane` 持有可见卡片的会话代际（binding 只借用已保留代际，
	 *  旧打开/释放调用已移出会话面）；释放点 = 可见性 prune / 紧凑档拆窗 /
	 *  服务代际更替 / 卸载。 */
	const sessionRefs = new Map();
	/** 插件 retain source：与宿主 mainView/workspaceOperation 并列的独立消费方标识。 */
	const PLUGIN_RETAIN_SOURCE = "dsh-activity-pane";
	/** jobs 服务按会话 roster 订阅（dsh 0.2.0 起 jobsBySession 移除，R-01-023）：
	 *  String(id) → stop()；对列表内全会话订 roster，随列表 prune。 */
	const jobWatchById = new Map();
	/** 母会话投影按需拉取记账（T-151 后继）：parentId 在途记账，完成即除名允许重试。 */
	const projectionRefreshes = new Set();

	const style = document.createElement("style");
	style.id = STYLE_ID;
	style.textContent = CSS;
	document.head.appendChild(style);

	// 移动端浮动开关按钮（桌面隐藏见 CSS）：紧凑形骨架——仅计数徽标，无图标与
	// 文字标签（R-01-008/AC-04，T-162；面板图标被东家误读为边栏按钮，撤销）；
	// 可访问名称由 aria-label 承担。不预挂 DOM：开关仅在 placeToggle 落位时进入
	// 文档，未落位即不渲染（C-093，fail-visible——嵌入失败表现为按钮消失）。
	const toggle = document.createElement("button");
	toggle.className = "dap-toggle";
	toggle.type = "button";
	toggle.setAttribute("aria-label", "切换活动会话窗格");
	toggle.innerHTML = "<span class=\"dap-toggle-count\"></span>";

	// 移动端抽屉透明遮罩：仅窄屏且抽屉打开时显示，点击收起抽屉（R-01-008/AC-03）。
	const backdrop = document.createElement("div");
	backdrop.className = "dap-backdrop";
	document.body.appendChild(backdrop);

	// 移动端「活动」开关落位守卫（T-163/T-167/T-171，R-01-008/AC-04）：常态嵌入宿主
	// 头部参与布局——东家指示（左边栏弹出按钮的右侧，其余控件被真实后挤）。0.2.0 起
	// 头部结构代差：header.firstElementChild 只是左侧窄条 headerLeading；无壳层开关
	// 占座时仍嵌该行行首；移动壳层开关（data-mobile-nav="toggle"）占座时改嵌会话头
	// 标题行行首（座位右缘）。hero 页头部被壳层隐藏时几何感知回落 hero 形态。
	// 插入点取行内首个内容簇（标题 crumb 导航所在顶层簇）之前，无簇时行首 prepend；
	// 幂等：已是行首元素时不动 DOM；宿主重渲染丢弃嵌入节点后由下一轮渲染守卫重插
	// （头部在 seat 子树内，conversationObserver 的 subtree 监听会经 queueSync
	// 唤醒本守卫）。
	// 标题行不可得（宿主 data-phase="hero"：英雄页/空白会话；或会话视图未挂载
	// 窗口期）时落位 hero 形态：贴靠宿主侧栏展开按钮（dsh-web-mobile ⊡，语义属性
	// data-mobile-nav="toggle"/"fab"，互斥、任一时刻至多一个在屏）右侧 8px 并垂直
	// 居中，absolute 挂宿主 frame（[data-shell-overlay] 的 parentElement，与壳层
	// findFrame 同源，东家确认；hero 页无布局流容器可嵌，C-093）。两落位均不可得时
	// 摘除开关不渲染——静默浮层降级已去除（T-167，fail-visible）。
	// 在屏判据阈值：元素 x 超过 -10px 视为在屏内（移动壳层屏外收起抽屉 x 约 -300）
	const ON_SCREEN_X = -10;
	function placeToggle() {
		// 窗格停用：开关本身没有意义（点开也没有窗格可开），先从文档撤出再返回。
		if (paneOptions.paneEnabled === false) {
			if (toggle.parentElement !== null) toggle.remove();
			return;
		}
		const seat = document.querySelector(CONVERSATION_SELECTOR);
		const header = seat !== null ? (seat.querySelector("header") ?? null) : null;
		const row = header !== null ? (header.firstElementChild ?? null) : null;
		// 几何感知（T-171）：0.2.0 起 hero 页 header.firstElementChild 存在（左侧窄条
		// headerLeading），但移动壳层对 headerBlank/headerHidden 头部整条 display:none
		// ——行存在不等于行可见，嵌入其中会被连带隐藏（0.2.0 移动空白页入口消失根因）。
		// 可见性判据取 header 包围盒：headerLeading 自身可为 0 宽（未嵌入时槽内容被壳
		// 层隐藏，列宽塌缩），header 可见即行可嵌。宽高归零即回落 hero 形态贴靠 ⊡。
		const headerRect = header !== null ? header.getBoundingClientRect() : null;
		const headerVisible = headerRect !== null && headerRect.width > 0 && headerRect.height > 0;
		if (row !== null && headerVisible) {
			// 壳层左座检测（T-171）：移动壳层在头部左缘 absolute 挂自己的目录开关
			// （data-mobile-nav="toggle"，实测 [8,6,28,28]），嵌入 headerLeading 行首
			// 会与之同位叠置（0.2.0 active 页双开关冲突根因）。检出在屏壳层开关时改嵌
			// 会话头标题行（conversation.session.header 槽渲染的 titleRow，壳层以
			// padding-left:32 让出座位）行首——开关落座位右缘，标题被真实后挤；
			// 标题行不可得时维持 headerLeading 旧落位（叠置边界记录 T-171）。
			const shellToggle = [...header.querySelectorAll('button[data-mobile-nav="toggle"]')].find((el) => {
				const rect = el.getBoundingClientRect();
				return rect.width > 0 && rect.x > ON_SCREEN_X;
			});
			let target = row;
			if (shellToggle !== undefined) {
				const titleRow = header.querySelector('[data-slot="conversation.session.header"]')?.firstElementChild ?? null;
				if (titleRow !== null) target = titleRow;
			}
			// 插入点取行内首个内容簇（标题簇）之前：行首即视觉上位于左侧边栏切换按钮
			// 的右侧，其余头部控件被真实后挤（相对顺序契约，不断言行首）。簇内含 crumb
			// 导航即认定标题簇（nav 必在 head 子树内，顶层簇即 head 本身）。
			const head = target.firstElementChild;
			const cluster = head !== null && (head.tagName === "NAV" || head.querySelector("nav") !== null)
				? head
				: null;
			// 嵌入后避让已占左缘的宿主控件：壳层目录开关在 actions 槽（不在 target 内），
			// 窄视口宿主的 Open sidebar 则在 headerLeading 内。宿主控件可能晚于本次落位
			// 出现，故 settled 分支也重算；按当前 margin 增量修正，幂等不振荡。
			const seatOffset = () => {
				const rect = toggle.getBoundingClientRect();
				const localRight = [...target.querySelectorAll("button, a, [role='button'], input")]
					.filter((el) => el !== toggle && !toggle.contains(el))
					.map((el) => el.getBoundingClientRect())
					.filter((r) => r.width > 0 && r.height > 0 && r.right <= rect.right &&
						r.bottom > rect.top && r.top < rect.bottom)
					.reduce((right, r) => Math.max(right, r.right), 0);
				const shellRight = shellToggle !== undefined ? shellToggle.getBoundingClientRect().right : 0;
				// 0.2.2 窄视口新增宿主自己的浮动侧栏开关（aria-label Open sidebar，
				// visible），它不在 header 子树内；同样按可见命中盒避让，隐藏的侧栏内
				// 同名按钮（visibility:hidden）不计。
				const hostRight = [...document.querySelectorAll('button[aria-label="Open sidebar"], button[aria-label="Collapse sidebar"]')]
					.filter((el) => el !== toggle && getComputedStyle(el).visibility === "visible")
					.map((el) => el.getBoundingClientRect())
					.filter((r) => r.width > 0 && r.height > 0 && r.right <= rect.right &&
						r.bottom > rect.top && r.top < rect.bottom)
					.reduce((right, r) => Math.max(right, r.right), 0);
				const anchorRight = Math.max(localRight, shellRight, hostRight);
				const current = parseFloat(toggle.style.marginLeft) || 0;
				const next = Math.max(0, Math.round(current + anchorRight + 8 - rect.left));
				toggle.style.marginLeft = next > 0 ? `${next}px` : "";
				// 3.3.x 壳层在标题行下新增 Chat/Trajectory 标签行，标签的透明命中带上缘
				// 伸入标题行底部；开关保持 44×38 并以 relative+z-index 2 置顶，叠置带命中
				// 归开关，标签可见文字（y≥40）不被遮挡（R-01-008/AC-04，T-203）。
				toggle.style.height = "";
				toggle.style.minHeight = "";
				toggle.style.alignSelf = "";
			};
			const settled = toggle.parentElement === target && toggle.hasAttribute("data-embedded") &&
				(cluster !== null ? toggle.nextSibling === cluster : target.firstElementChild === toggle);
			if (settled) {
				seatOffset();
				return;
			}
			if (cluster !== null) target.insertBefore(toggle, cluster);
			else target.prepend(toggle);
			toggle.setAttribute("data-embedded", "");
			toggle.removeAttribute("data-hero");
			// 定位关键量内联钉死：嵌入态回归文档流不依赖样式表状态（东家真机
			// 疑似样式与脚本状态失配，T-164）；样式表只承担外观。
			// 嵌入态也建立定位上下文：壳层标签行按钮的透明内边距带伸入标题行底部且
			// DOM 在后，static 元素的 z-index 不生效会被标签抢走命中；relative + 1
			// 让叠置带内的点击归开关，且不改变布局盒与行首顺序。
			toggle.style.position = "relative";
			toggle.style.zIndex = "2";
			toggle.style.top = "";
			toggle.style.left = "";
			seatOffset();
			return;
		}
		// hero 形态：锚定宿主侧栏展开按钮（⊡）右侧。toggle/fab 属性值互斥（会话头
		// toggle 挂 header.actions 槽、hero 页 header 为空壳不渲染槽内容），统一
		// 寻址取首个在屏者；抽屉打开期间壳层在 drawerOpen 翻转的同一 reconciler 遍
		// 内移除 ⊡（overlay-backdrop-fab ensure），锚不可测走保留分支——开关已被
		// 抽屉与遮罩在层级上盖住，保留原位即「一直在抽屉后面被挡住」（T-168）。
		let fabEl = null;
		for (const fab of document.querySelectorAll('button[data-mobile-nav="toggle"], button[data-mobile-nav="fab"]')) {
			const rect = fab.getBoundingClientRect();
			if (rect.width > 0 && rect.x > ON_SCREEN_X) {
				fabEl = fab;
				break;
			}
		}
		const frame = document.querySelector("[data-shell-overlay]")?.parentElement ?? null;
		if (fabEl === null || frame === null) {
			// 锚或挂载点不可得：已落位开关保留原位几何——宿主抽屉打开窗口内壳层移除
			// ⊡，开关由抽屉（1300）与遮罩（1250）遮挡，摘除会在关抽屉后经复检凭空
			// 重现（T-168 东家否决）；随失效行/旧 frame detach 的开关不可见，由下一
			// 次成功落位回收。未落位开关不在此进入文档（不渲染，C-093）；壳层结构
			// 缺失（frame 不可得）时仍摘除已挂载开关。宿主改版致锚长期缺失时开关
			// 残留于最后有效位置，记录为边界（T-168 验证矩阵）。
			if (frame === null && toggle.parentElement !== null) toggle.remove();
			return;
		}
		if (toggle.parentElement !== frame) frame.appendChild(toggle);
		toggle.removeAttribute("data-embedded");
		toggle.setAttribute("data-hero", "");
		// 定位关键量内联钉死（T-164 策略）：absolute 几何不依赖样式表状态；
		// 38 为样式表 height 缺省，量测失败时保底。
		// 几何取「相对 frame 的 rect 差」（T-172、T-203）：frame 自身位移（rubber-band/
		// 滚动期合成层位移）在差中抵消，重落位幂等，与布局坐标口径等价；且不依赖
		// offsetParent——3.3.x 壳层把 ⊡ 移入带 transform 的头部容器，offsetParent 不再是
		// frame，旧的 offsetLeft 算式会把开关落在壳层开关左侧。
		const frameRect = frame.getBoundingClientRect();
		const fabRect = fabEl.getBoundingClientRect();
		const toggleHeight = toggle.offsetHeight || 38;
		toggle.style.position = "absolute";
		toggle.style.marginLeft = "";
		toggle.style.height = "";
		toggle.style.minHeight = "";
		toggle.style.alignSelf = "";
		toggle.style.top = `${Math.round(fabRect.top - frameRect.top + (fabRect.height - toggleHeight) / 2)}px`;
		toggle.style.left = `${Math.round(fabRect.left - frameRect.left + fabRect.width + 8)}px`;
	}

	// 桌面判定与"真实参与布局"：中间列切为行方向，窗格固定宽、主内容根弹性填充
	// 剩余宽度（flex:1 + min-width:0），让会话或全局面板内容被真实挤到窗格右侧；
	// 聊天列在增宽的会话带内自动居中。窗格显隐与展开/收起只由用户操作决定，
	// 不随主区域页面切换自动收起（R-01-007/AC-03、AC-05，C-114）。
	const desktopQuery = window.matchMedia("(min-width: 768px)");
	/** 找到作为 center 弹性子项的真实会话盒（跳过 display:contents 占位层）。 */
	function conversationFlexItem(center) {
		const scroll = document.querySelector("[data-conversation-scroll]");
		if (scroll === null) return null;
		let node = scroll;
		let candidate = null;
		while (node !== null && node !== center && node !== document.body) {
			let display = "";
			try {
				display = window.getComputedStyle(node).display;
			} catch {}
			if (display !== "contents") candidate = node;
			node = node.parentElement;
		}
		return candidate;
	}
	/** 当前 main 槽 entry 的根盒（跳过 display:contents 占位层）。全局面板没有会话
	 *  滚动区，主内容根只能从槽容器的 entry 根取（R-01-007/AC-04）。 */
	let entryFlexWarned = false;
	function entryFlexItem(seat) {
		let node = seat.firstElementChild;
		while (node !== null) {
			let display = "";
			try {
				display = window.getComputedStyle(node).display;
			} catch (error) {
				if (!entryFlexWarned) {
					entryFlexWarned = true;
					console.warn("[dsh-activity-pane] 主内容根 display 读取失败，回退会话根锚点", error);
				}
				// 读取失败不猜层级：返回 null 由 mainContentFlexItem 回退到滚动区
				// 锚定的会话根，避免把 flex 落到 display 未知的盒。
				return null;
			}
			if (display !== "contents") return node;
			node = node.firstElementChild;
		}
		return null;
	}
	/** 中列当前主内容的弹性盒：优先当前 entry 根（全局面板与页面切换窗口期都能
	 *  命中），回退到滚动区锚定的会话根（hero/加载态同样有滚动区）。 */
	function mainContentFlexItem(center, seat) {
		return entryFlexItem(seat) ?? conversationFlexItem(center);
	}
	/** 恢复中间列的外壳默认列布局，返回是否发生变化。 */
	function resetCenterColumn(center) {
		let changed = false;
		if (center.style.flexDirection !== "") {
			center.style.flexDirection = "";
			changed = true;
		}
		if (center.style.alignItems !== "") {
			center.style.alignItems = "";
			changed = true;
		}
		return changed;
	}
	/** 清除主内容根的弹性填充，返回是否发生变化。 */
	function resetContentFlex(flex) {
		if (flex === null) return false;
		let changed = false;
		if (flex.style.flex !== "") {
			flex.style.flex = "";
			changed = true;
		}
		if (flex.style.minWidth !== "") {
			flex.style.minWidth = "";
			changed = true;
		}
		return changed;
	}
	/** 窗格与开关的可见性单点：桌面窗格常驻，显隐只由用户折叠态决定。当前版本不产生
	 *  内联 display:none，这里只做防御性清理（宿主重挂载或旧实例窗口期），不提供自动
	 *  隐藏路径（R-01-007/AC-03、AC-05，C-114）。 */
	function ensurePaneVisible(pane, toggle) {
		let changed = false;
		// 释放路径（窗格被摘除、停用收口）调用本函数时不传元素：必须跳过缺省项，
		// 否则读 undefined.style 抛 TypeError，render 每轮中断、角标随之停摆
		// （2026-11-23 停用态回归根因，上游 0.22 的 applyLayout 释放分支假定元素恒在）。
		for (const el of [pane, toggle]) {
			if (el === null || el === undefined) continue;
			if (el.style.display !== "") {
				el.style.display = "";
				changed = true;
			}
		}
		return changed;
	}
	/** 中间列布局接管（R-01-008/AC-01、R-01-015）。上游 0.22 起主内容根取当前 main entry
	 *  根盒（跳过 display:contents 占位层）：会话视图为会话根、全局面板为页面根，故窗格常驻与
	 *  页面切换都不再需要收起。
	 *  @param {Element} [pane] 窗格元素；释放路径可不传（此时跳过显隐清理）。
	 *  @param {Element} [toggle] 窄条开关元素；同上。
	 *  @param {boolean} [forceRelease] 为真时无条件清空接管样式（窗格被停用、元素即将
	 *    从文档里摘掉，没人再负责还原——不还原的话行方向与 flex:1 会留在宿主外壳上）。 */
	function applyLayout(pane, toggle, forceRelease) {
		const seat = document.querySelector(CONVERSATION_SELECTOR);
		if (seat === null || seat.parentElement === null) return;
		const center = seat.parentElement;
		let changed = false;
		// 右栏呈现（position=right）时右栏由宿主自管宽度与让位，本插件不得再接管
		// 中间列布局：与移动端同一形状——清空既有接管样式、恢复外壳默认列布局。
		if (desktopQuery.matches && paneDock === "left") desktopWasRow = true;
		if (forceRelease === true || !desktopQuery.matches || paneDock === "right") {
			// 移动端：抽屉脱离文档流（fixed），不参与主会话布局；恢复外壳默认
			// 列布局，避免行方向扰动移动端主会话显示（R-01-008）。
			if (ensurePaneVisible(pane, toggle)) changed = true;
			if (resetCenterColumn(center)) changed = true;
			if (resetContentFlex(mainContentFlexItem(center, seat))) changed = true;
			if (changed) notifyLayoutChange();
			return;
		}
		// 桌面：窗格常驻，用户未折叠时保持展开宽度、折叠后保持窄条；页面切换、
		// 宿主重渲染与全局面板占屏都不改变该形态（R-01-007/AC-03、AC-05）。
		// 中列始终为「窗格 + 主内容」行布局，主内容按当前 entry 弹性填充余宽。
		if (ensurePaneVisible(pane, toggle)) changed = true;
		if (center.style.flexDirection !== "row") {
			center.style.flexDirection = "row";
			changed = true;
		}
		if (center.style.alignItems !== "stretch") {
			center.style.alignItems = "stretch";
			changed = true;
		}
		const flex = mainContentFlexItem(center, seat);
		if (flex !== null) {
			if (flex.style.flex !== "1 1 0%") {
				flex.style.flex = "1 1 0%";
				changed = true;
			}
			if (flex.style.minWidth !== "0") {
				flex.style.minWidth = "0";
				changed = true;
			}
		}
		if (changed) notifyLayoutChange();
	}

	function deliverSync() {
		syncScheduled = false;
		syncThrottleTimer = null;
		if (disposed) return;
		lastSyncAt = Date.now();
		render();
	}

	/** 渲染入口合帧 + 节流（T-127）：距上次渲染落点不足 SYNC_MIN_INTERVAL_MS 时，
	 *  本轮请求合并到窗口尾由 timer 交付（在途请求只此一个）；达到间隔走原 rAF
	 *  合帧立即渲染。空闲期无事件即无排队，不引入常驻唤醒。 */
	function queueSync() {
		if (disposed || syncScheduled) return;
		syncScheduled = true;
		const wait = SYNC_MIN_INTERVAL_MS - (Date.now() - lastSyncAt);
		if (wait > 0) syncThrottleTimer = setTimeout(deliverSync, wait);
		else schedule(deliverSync);
	}

	// ---- 完成确认通道（R-01-002/AC-10～AC-12、R-01-010/AC-06，C-030） ----
	// SSE 订阅宿主侧 ack 状态：连接即收全量快照（刷新/重连恢复），此后每次变更推送
	// 增量补丁（T-188：`patch` 事件逐 id upsert，仅本次变更会话）。无 EventSource 环境
	// 静默降级为无完成提醒（宿主侧不可用时插件其余功能不受影响）。
	// 移动 PWA 退后台时系统掐断连接，恢复时 EventSource 常以 CLOSED 终态落地不再
	// 自动重连（或半开死连接看似 OPEN 却不再收到广播），本地 ack 状态随之永久停滞；
	// 故回到前台时无条件重建连接——连接即收全量快照，各失效形态一并收敛
	// （R-01-002/AC-12 缺陷回归：完成等待中的会话曾被误判入历史区直至整页重载）。
	// 未注册监听的事件类型（含宿主未来新增类型）EventSource 天然忽略，向前兼容。
	let acksSource = null;

	/** ack 记录归一（R-01-002）：state 全量与 patch 增量共用同一形状校验——lastTurnEnd
	 *  非法时刻的记录不入 Map（返回 null），字段缺失按 null 容纳。 */
	function ackRecordFrom(record) {
		const lastTurnEnd = Number(record?.lastTurnEnd);
		if (!(Number.isFinite(lastTurnEnd) && lastTurnEnd > 0)) return null;
		return {
			lastTurnEnd,
			lastTurnEndKind: typeof record?.lastTurnEndKind === "string" ? record.lastTurnEndKind : null,
			lastTurnEndError: typeof record?.lastTurnEndError === "string" ? record.lastTurnEndError : null,
			ackedAt: Number(record.ackedAt) || null,
		};
	}

	/** SSE 全量快照应用：解析成功才整体替换本地状态并重绘；坏帧静默丢弃。 */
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

	/** SSE 增量补丁应用（T-188）：`{ upserts: { [id]: record } }` 逐 id 合并进本地状态，
	 *  形状校验与 state 同口径（ackRecordFrom）；坏帧与缺 upserts 静默丢弃。 */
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

	/** （重）建 SSE 连接：先关闭旧连接再新建；连接即收宿主侧全量快照。 */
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

	/** 回到前台（含 bfcache 还原）时 ack 通道自愈：重建 SSE（连接即发全量，状态必然收敛）。 */
	function resumePushChannels() {
		if (!disposed) {
			connectAcksStream();
		}
	}
	const onVisibilityResume = () => {
		if (document.visibilityState === "visible") resumePushChannels();
	};
	const onPageShow = (event) => {
		if (event?.persisted === true) resumePushChannels();
	};
	document.addEventListener("visibilitychange", onVisibilityResume);
	window.addEventListener("pageshow", onPageShow);
	connectAcksStream();

	/** 确认写回（R-01-002/AC-10～AC-12）：乐观更新本地游标（签名驱动即时解除），
	 *  再 POST 宿主侧持久化并广播；写回失败回滚本地游标（提醒恢复），不吞异常。 */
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
			console.warn(`[dsh-activity-pane] 完成确认写回失败（${id}）:`, error);
			if (prev !== null) completeAcksById.set(id, prev);
			else completeAcksById.delete(id);
			queueSync();
		}
	}

	// ---- 累计运行时长通道（R-01-020，C-074） ----
	// SSE 订阅宿主侧回合统计：连接即收全量快照（刷新/重连恢复），此后每次变更（回合
	// 边界、回填完成）推送增量补丁（T-188：`patch` 事件逐 id upsert，仅本次变更会话）。
	// 无 EventSource 环境静默降级为不显示累计时长。
	// 可见会话的懒回填经 GET /busy?ids= 触发（fire-and-forget），完成后经同一 SSE 增量
	// 推送；GET 响应按 id 只补缺（applyBusyBackfill），SSE 通道始终是权威通道。
	const busyById = new Map(); // sessionId -> { busyMs, openTurnStart }
	const busyRequestedIds = new Set(); // 已触发过回填的会话 id（宿主侧单飞，本地防重复请求）
	const busyRetryAtById = new Map(); // sessionId -> 回填失败后的最早重试时刻（30s 退避，不逼近轮询）
	// busy 内容版本号（T-186）：busyById 原地 clear+set、Map 引用恒不变，waitingStarts
	// 的帧间 memo 以本版本号记账——全部变更点（applyBusyState/applyBusyBackfill/
	// applyBusyPatch/cleanup）递增。
	let busyVersion = 0;
	// 渲染帧名册级 memo 实例（T-186）：statusSnapshot 覆盖层按（基快照, statusSnapshot）
	// 双引用短路不换壳；waitingStarts 按内容版本复用上帧 Map。
	const statusOverlayMemo = createStatusOverlayMemo();
	const waitingStartsMemo = createWaitingStartsMemo();
	let busySource = null;
	let busyFetchInflight = false;

	/** busy 记录归一（R-01-020）。 */
	function busyRecordFrom(record) {
		return {
			busyMs: normalizeBusyMs(record?.busyMs),
			openTurnStart: normalizeBusyMs(record?.openTurnStart),
			waitedMs: normalizeBusyMs(record?.waitedMs),
			openWaitStart: normalizeBusyMs(record?.openWaitStart),
		};
	}

	/** SSE 全量快照应用（权威通道）：接受已解析对象或原始 JSON 文本；解析失败静默丢弃。 */
	function applyBusyState(input) {
		if (disposed) return;
		let state = typeof input === "object" ? input : null;
		if (state === null) {
			try {
				state = JSON.parse(input);
			} catch {
				state = null;
			}
		}
		if (state === null || typeof state !== "object") return;
		busyById.clear();
		for (const [id, record] of Object.entries(state)) {
			busyById.set(String(id), busyRecordFrom(record));
		}
		busyVersion += 1;
		queueSync();
	}

	/** SSE 增量补丁应用（T-188）：`{ upserts: { [id]: record } }` 逐 id 覆盖合并（upsert
	 *  语义——宿主两表无删除路径，patch 只携带存在记录），busyRecordFrom 归一；内容变更
	 *  后递增 busyVersion（T-186 记账契约：busyById 原地变更、帧间 memo 按版本记账，patch
	 *  与 state/backfill 同为变更点）；坏帧与缺 upserts 静默丢弃。未知事件类型未注册监听，
	 *  EventSource 天然忽略（向前兼容）。 */
	function applyBusyPatch(input) {
		if (disposed) return;
		let patch = typeof input === "object" && input !== null ? input : null;
		if (patch === null) {
			try {
				patch = JSON.parse(input);
			} catch {
				patch = null;
			}
		}
		if (patch === null || typeof patch !== "object") return;
		const upserts = patch.upserts;
		if (upserts === null || typeof upserts !== "object") return;
		for (const [id, record] of Object.entries(upserts)) {
			busyById.set(String(id), busyRecordFrom(record));
		}
		busyVersion += 1;
		queueSync();
	}

	/** 懒回填响应应用（R-01-020/AC-05）：只补 busyById 缺失的 id，不覆盖、不清除既有记录。
	 *  安全依据：宿主每次变更（含回填完成）都经同一 SSE 单流按序推送（T-188 起 state 全量
	 *  或 patch 增量），SSE 数据恒不旧于同刻 GET 响应——回填响应可能先于宿主登记 turn/start
	 *  发出（卡片渲染早于登记）、迟到落地，按 id 只补缺即不会用陈旧点读回退新鲜状态；缺失
	 *  id 的补录在冷启动下与全量应用等价，刷新/重连路径无回归。 */
	function applyBusyBackfill(state) {
		if (disposed || state === null || typeof state !== "object") return;
		let changed = false;
		for (const [id, record] of Object.entries(state)) {
			if (busyById.has(id)) continue;
			busyById.set(String(id), busyRecordFrom(record));
			changed = true;
		}
		if (changed) {
			busyVersion += 1;
			queueSync();
		}
	}

	/** 累计运行时长注入（R-01-020/AC-01、AC-03、AC-07）：已完成回合累计 + 开放回合实时
	 *  已耗时（扣除等待区间）；渲染期按 now 合成，阻塞等待期间公式自冻结；子代理条目
	 *  不注入（entry.totalBusyMs 保持 undefined → 节点隐藏）。 */
	function applyTotalBusy(entry, now) {
		const busyRecord = busyById.get(entry.id);
		entry.totalBusyMs = totalBusyDisplayMs({
			busyMs: busyRecord?.busyMs ?? null,
			openTurnStart: busyRecord?.openTurnStart ?? null,
			waitedMs: busyRecord?.waitedMs ?? null,
			openWaitStart: busyRecord?.openWaitStart ?? null,
			now,
		});
	}

	/** 触发可见主会话的懒回填：只对未请求过的 id 发一次 GET；在途时跳过（SSE 广播兜底）。
	 *  响应只补缺（applyBusyBackfill），无缓存（cache:"no-store"，避免缓存层把陈旧快照
	 *  交给回填触发）。 */
	function requestBusyBackfill(ids) {
		if (disposed || typeof fetch !== "function") return;
		const pending = ids.filter((id) => !busyRequestedIds.has(id) && !busyById.has(id) && Date.now() >= (busyRetryAtById.get(id) ?? 0));
		if (pending.length === 0 || busyFetchInflight) return;
		for (const id of pending) busyRequestedIds.add(id);
		busyFetchInflight = true;
		fetch(`${PANE_API_BASE}/busy?ids=${encodeURIComponent(pending.join(","))}`, { cache: "no-store" })
			.then((response) => (response.ok ? response.json() : null))
			.then((state) => {
				if (state !== null && typeof state === "object") applyBusyBackfill(state);
			})
			.catch(() => {
				// 回填触发失败：30s 退避后允许重试，不逐帧逼近轮询形态。
				const retryAt = Date.now() + 30_000;
				for (const id of pending) {
					busyRequestedIds.delete(id);
					busyRetryAtById.set(id, retryAt);
				}
			})
			.finally(() => {
				busyFetchInflight = false;
			});
	}

	/** （重）建 SSE 连接：先关闭旧连接再新建；连接即收宿主侧全量快照。 */
	function connectBusyStream() {
		try {
			busySource?.close();
		} catch {}
		busySource = null;
		if (disposed || typeof window.EventSource !== "function") return;
		try {
			const source = new window.EventSource(`${PANE_API_BASE}/busy/stream`);
			source.addEventListener("state", (event) => applyBusyState(event.data ?? ""));
			source.addEventListener("patch", (event) => applyBusyPatch(event.data ?? ""));
			busySource = source;
		} catch {
			busySource = null;
		}
	}
	// 回到前台（含 bfcache 还原）时 busy 通道自愈：重建 SSE，借连接全量快照收敛；
	// 具名 handler 使 cleanup 能移除监听（与 acks 通道同模式，R-02-003）。
	const onBusyVisibilityResume = () => {
		if (document.visibilityState === "visible" && !disposed) connectBusyStream();
	};
	const onBusyPageShow = (event) => {
		if (event?.persisted === true && !disposed) connectBusyStream();
	};
	document.addEventListener("visibilitychange", onBusyVisibilityResume);
	window.addEventListener("pageshow", onBusyPageShow);
	connectBusyStream();

	// ---- 回到前台渲染管线自愈（R-01-001/AC-03 回归修复） ----
	// iOS 后台挂起会丢弃在途 setTimeout：queueSync 的节流窗口尾与流式派生窗口若在
	// 挂起前排队，恢复后永不交付——syncScheduled/logDeriveTimer 永久滞留，此后一切
	// 更新（store 订阅推送、SSE 快照、时钟 tick）都被 queueSync 早退吞掉，窗格停留
	// 在挂起前状态（会话已完成仍显示运行中）。回前台时无条件清掉两类在途 timer 并
	// 立即交付一轮渲染（rAF 路径挂起安全），与 acks/busy 通道回前台重建同模式。
	function resumeRenderPipeline() {
		if (disposed) return;
		if (syncThrottleTimer !== null) {
			clearTimeout(syncThrottleTimer);
			syncThrottleTimer = null;
		}
		syncScheduled = false;
		for (const [id, detail] of sessionDetailsById) {
			if (detail.logDeriveTimer && detail.logDeriveFlush) {
				clearTimeout(detail.logDeriveTimer);
				detail.logDeriveFlush();
			} else if (detail.logDerivePending) {
				// 隐藏期延迟的流式派生（T-181 ③b）：回前台按最新日志窗口一次补齐。
				detail.logDerivePending = false;
				deriveSessionDetail(id, detail, detail.logDerivePendingCwd);
			}
		}
		schedule(deliverSync);
	}
	const onSyncVisibilityResume = () => {
		if (document.visibilityState === "visible") resumeRenderPipeline();
	};
	const onSyncPageShow = (event) => {
		if (event?.persisted === true) resumeRenderPipeline();
	};
	document.addEventListener("visibilitychange", onSyncVisibilityResume);
	window.addEventListener("pageshow", onSyncPageShow);

	// ---- 回到前台壳层连接自愈（R-01-001/AC-03 回归修复，T-191） ----
	// 卡片运行状态（row.running/pendingInteraction/jobs roster/委托后代）全部来自壳层
	// gateway 推送式 store，不经插件自建 SSE——acks/busy 通道的回前台重建覆盖不到它。
	// 移动 PWA 挂起后该连接常呈半开死形态（看似 OPEN 却不再有推送，也无 close/online
	// 事件可观测），壳层连接层无心跳、无可见性处理，推送停滞至整页重载：卡片滞留挂起前
	// 状态（会话已完成仍显示运行中）。故在 visible 边沿主动请求壳层重建连接：
	// `connection.reconnect()` 中止当前 generation 并立即重连——onReconnectRequested
	// 强制 RemoteStreamMuxClient 重建共享 WebSocket，generation 变化驱动壳层会话控制流
	// restart() 重发全量快照、remote 事件流重开，sessions.list/sessionStatus 收敛。
	// 仅 hidden→visible 边沿且隐藏时长达到阈值才触发（短切 tab 不重建）；bfcache
	// pageshow(persisted) 视同长时缺席无条件触发。connection 为软依赖（不在 inject
	// 清单，cordis 对未提供服务返回 undefined）：get 不到或 reconnect 不可用即通道
	// 降级缺席，acks/busy SSE 重建与渲染管线补齐不受影响；reconnect 抛错同样不外溢。
	let connHiddenAt = 0;
	let connResumeAt = 0;
	/** 触屏形态判定（T-192）：半开死连接是移动 OS 挂起特有的失效形态，桌面浏览器与
	 *  桌面安装版 PWA 由连接层自身的关闭/错误路径承载——真机探针实证桌面主动 reconnect
	 *  是纯代价：generation 重建的快照重放中间态会让全卡 displayTitle 短暂退化为工作区
	 *  派生名再恢复，叠加时长跳变构成整窗格刷新风暴。触屏形态以「主输入无 hover 且主
	 *  指针为触屏」单口径判定（DOMAIN：触屏形态，与视口口径的移动端点相区分）——手机/
	 *  平板以触屏为主输入的任何浏览器形态命中；桌面鼠标主输入的形态（含触屏笔记本、
	 *  平板外接指针设备）不命中。判定不可用视为非触屏，通道降级缺席（与软依赖降级同
	 *  语义）。 */
	function isTouchFormFactor() {
		try {
			return window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
		} catch {
			return false;
		}
	}
	function resumeShellConnection(hiddenMs) {
		if (disposed) return;
		if (!isTouchFormFactor()) return;
		let connection = null;
		try {
			connection = ctx.get("connection") ?? null;
		} catch {
			connection = null; // 防御性兜底：服务读取异常等同缺席降级
		}
		if (typeof connection?.reconnect !== "function") return;
		// 去重窗口只由「实际触达 reconnect」的消费推进：软依赖降级路径不占窗口。
		const now = Date.now();
		if (now - connResumeAt < RESUME_RECONNECT_DEDUPE_MS) return;
		connResumeAt = now;
		try {
			connection.reconnect();
			const label = hiddenMs === Number.POSITIVE_INFINITY
				? "bfcache 还原"
				: `隐藏 ${Math.round(Math.max(0, hiddenMs) / 1000)}s`;
			console.info(`[dsh-activity-pane] 回前台重建壳层连接（${label}）`);
		} catch {
			// reconnect 抛错不阻断其余自愈通道（acks/busy SSE 重建、渲染管线补齐照常）。
		}
	}
	const onConnectionVisibilityResume = () => {
		if (disposed) return;
		if (document.visibilityState === "hidden") {
			connHiddenAt = Date.now();
			return;
		}
		// visible 边沿只评估「观测到 hidden 边沿」的隐藏-恢复对：connHiddenAt 为 0 表示
		// 本页未见 hidden 边沿（含 e2e 合成事件直发 visible），按 0 时长处理不触发。
		if (connHiddenAt === 0) return;
		const hiddenMs = Date.now() - connHiddenAt;
		connHiddenAt = 0;
		if (hiddenMs >= resumeReconnectMinHiddenMs) resumeShellConnection(hiddenMs);
	};
	const onConnectionPageShow = (event) => {
		if (event?.persisted === true && !disposed) {
			connHiddenAt = 0; // bfcache 还原视同长时缺席，无条件重建（去重窗口防双触发）
			resumeShellConnection(Number.POSITIVE_INFINITY);
		}
	};
	document.addEventListener("visibilitychange", onConnectionVisibilityResume);
	window.addEventListener("pageshow", onConnectionPageShow);

	function remoteValue(response) {
		if (response?.ok === true) return response.value;
		throw response?.error ?? new Error("remote request failed");
	}

	/** 母会话子代理目录条目查找（T-151 单源；T-170 改读 0.2.0 投影）：open 地址与
	 *  深翻分页地址共用同一取法，防条目形状或键名演化时两处漂移。 */
	function subagentCatalogEntry(projectionsBySession, parentId, id) {
		const entries = subagentCatalogOf(projectionsBySession, parentId);
		return entries?.find((candidate) => String(candidate?.id) === String(id));
	}

	/** 会话日志分页地址（R-01-012）：主会话 `{kind:"session", sessionId}`；子代理
	 *  `{kind:"subagent", parentSessionId, childSessionId, mode}`。mode 必须与子代理
	 *  描述符一致，不一致被宿主以 subagent/unauthorized 拒绝（T-151）：优先取母会话
	 *  目录条目的 mode；目录条目缺失（未加载、在途空窗或无该子条目）时以 `unknown`
	 *  兜底——0.2.0 SessionAddress 新增该合法值（旧行 `continuable` 字段已随 0.2.0
	 *  行形状移除，启发不再可靠；读取失败仍由 pagedHistoryEvents 以 null 收敛为空白
	 *  详情，R-01-013）。 */
	/** 子代理行的母会话 id（T-170 审核发现 7）：0.2.0 行形状 parentSessionId，
	 *  兼容旧 parentId 键，单点解析避免三处漂移。 */
	function parentSessionIdOf(row) {
		return row?.parentSessionId ?? row?.parentId;
	}

	function sessionPageAddress(id, byId, projectionsBySession = null) {
		const row = byId[id] ?? {};
		if (row?.origin === "subagent") {
			const parentId = parentSessionIdOf(row);
			if (parentId !== undefined && parentId !== null) {
				const entry = subagentCatalogEntry(projectionsBySession, String(parentId), id);
				return {
					kind: "subagent",
					parentSessionId: String(parentId),
					childSessionId: String(id),
					mode: typeof entry?.mode === "string" && entry.mode !== "" ? entry.mode : "unknown",
				};
			}
		}
		return { kind: "session", sessionId: String(id) };
	}

	/** 部署级目录分组收割（R-01-012/AC-01）：modelCatalog RPC 与 modelDirectories
	 *  目录订阅推送共享同一部署目录，后到覆盖（分组集合一致）；展平索引进
	 *  `catalogEntries` 供子代理溯源 id 解析显示名。空分组不覆盖既有缓存。 */
	function harvestCatalog(groups) {
		if (Array.isArray(groups) && groups.length > 0) catalogGroups = groups;
		Object.assign(catalogEntries, catalogModelEntries(groups));
	}

	/** 同帧重启等待提醒动画：数量胶囊保持亮度呼吸，卡片末行保持 opacity 脉冲，
	 *  只统一周期起点，不改变各自视觉载体（R-01-002/AC-07、AC-08，C-065）。 */
	function syncAwaitPulse(nodes) {
		const activeNodes = [...new Set(nodes)].filter((node) => node?.isConnected);
		if (activeNodes.length === 0) return;
		for (const node of activeNodes) node.style.animation = "none";
		void activeNodes[0].offsetWidth;
		for (const node of activeNodes) node.style.animation = "";
	}

	/** 模型目录订阅（R-01-012/AC-16，C-024）：订阅原生 modelDirectories 服务的
	 *  per-session 目录 store（与主会话窗口模型选择器同源），同客户端切换模型选择
	 *  经 select() 成功即推送，到达即重归一模型上下文并就地重绘。
	 *  只订阅不 load()——load 会推进目录 generation 计数，与进行中的 select() 竞争
	 *  会致其更新被「最新操作胜出」规则丢弃；初值与失败语义沿用一次性 RPC 路径。
	 *  服务缺失、会话无 scope 或订阅失败时静默回落为纯一次性读取。 */
	function subscribeModelDirectory(id, detail) {
		if (modelDirectorySubs.has(id)) return;
		let directory = null;
		try {
			directory = ctx.get("modelDirectories")?.directoryFor?.(id) ?? null;
		} catch {
			directory = null; // 会话无 scope：回落日志提取
		}
		if (directory === null) return;
		const syncFromDirectory = () => {
			if (disposed) return;
			const snap = directory.store?.getSnapshot?.();
			if (!snap?.current) return; // 目录未就绪：不覆写既有取值
			harvestCatalog(snap.groups);
			detail.models = { current: snap.current, groups: snap.groups ?? [] };
			detail.model = modelMetadata(detail.models);
			// 订阅已产值标记：晚到的一次性快照不得回写切换前的旧值。
			detail.modelLive = true;
			queueSync();
		};
		let unsubscribe = null;
		try {
			unsubscribe = directory.store.subscribe(syncFromDirectory);
		} catch {
			return; // 订阅失败：保持日志提取结果
		}
		modelDirectorySubs.set(id, unsubscribe);
		syncFromDirectory(); // 目录已被主窗口加载时立即同步，该会话免发一次性读取
	}

	/** 目录 store 一次性 load（dsh 0.1.5 起惰性加载：不 load 不产出当前选择，原生模型
	 *  选择器同样先 load）。load 与 select() 的 generation 竞争以「最新操作胜出」，用户
	 *  切换后到仍胜出。e2e 接缝（dap-e2e-model-delay）延迟 load 发起，使模型上下文
	 *  严格晚于时间线呈现，渐进渲染可观察（R-01-014/AC-03）。 */
	function loadDirectoryOnce(id) {
		if (disposed || !modelDirectorySubs.has(id) || modelLoads.has(id)) return;
		let directory = null;
		try {
			directory = ctx.get("modelDirectories")?.directoryFor?.(id) ?? null;
		} catch {
			directory = null;
		}
		if (directory === null) return;
		try {
			const loadPromise = delayedModelCall(() => (typeof directory.load === "function" ? directory.load() : null));
			if (loadPromise && typeof loadPromise.finally === "function") {
				modelLoads.set(id, loadPromise);
				// 守卫只在失败时释放（放行下一次渲染重试）；成功后保持到可见性 prune，
				// 兑现一次性 load 语义。若 settle 即释放，目录 store 的每次广播
				// （syncInputs 无条件以新引用 set）都会再驱动 render → load → 广播，
				// 形成 rAF 速率反馈环——空闲期 60fps 满载，手机端表现为持续发烫。
				loadPromise.catch(() => {
					if (modelLoads.get(id) === loadPromise) modelLoads.delete(id);
				});
			}
			loadPromise?.catch(() => {});
		} catch {
			// load 不可用：保持订阅，等待主窗口加载后的推送。
		}
	}

	function loadNativeDetails({ ids, previewFallbackIds = new Set(), durationFallbackIds = new Set(), subagentModelReadIds = new Set() }) {
		const sessionRemote = ctx.get("remote.session") ?? null;
		if (!sessionRemote) return;
		ensureCatalogGroups(sessionRemote);
		const listSnap = getSnapshot(sessions, "list");
		const byId = listSnap?.byId ?? {};
		const historyPromises = [];
		for (const id of ids) {
			const detail = sessionDetailsById.get(id) ?? {};
			const liveSnapshot = livenessById.get(id)?.snapshot;
			if (liveSnapshot) detail.snapshot = liveSnapshot;
			sessionDetailsById.set(id, detail);
			const subagent = isSubagentRow(byId[id], byId);
			// 主会话建立模型目录订阅：dsh 0.1.5 起目录 store 惰性加载（不 load 不产出当前
			// 选择），订阅与一次性 load 一并触发；子代理的目录不可用（宿主以 agent-busy
			// 拒绝其模型 RPC），不建立订阅。e2e 接缝把订阅与 load 整体延后，使模型上下文
			// 严格晚于时间线呈现（R-01-014/AC-03 渐进语义可观察）。
			// 档位资源纪律（R-01-025/AC-06）：紧凑档主会话的模型区域在头部行内、整体
			// 隐藏——模型上下文无可见消费者，不订阅不 load；切回更高档位后经既有
			// 一次性读取语义补齐。logWindowSuppressed 单点判定。
			if (!subagent && !logWindowSuppressedFor(id, byId)) {
				if (e2eModelDelayMs === 0) {
					subscribeModelDirectory(id, detail);
					loadDirectoryOnce(id);
				} else {
					delayedModelCall(() => {
						subscribeModelDirectory(id, detail);
						loadDirectoryOnce(id);
						return null;
					});
				}
			}
			captureSessionLog(id, { cwd: byId[id]?.cwd ?? "" });
			// 长会话深读兜底（R-01-013/AC-03）：最近卡预览/子代理溯源不在尾页日志窗口内
			// 且宿主标记 hasMore 时，按 beforeSeq 向前回溯翻页（默认无页数上限）。
			const windowEntries = Array.isArray(detail.log?.entries) ? detail.log.entries : [];
			const lastSeq = Number(windowEntries.at(-1)?.event?.seq);
			const deepReadNeeded =
				(previewFallbackIds.has(id) || durationFallbackIds.has(id) || (subagent && subagentModelReadIds.has(id))) &&
				// 档位资源纪律（R-01-025/AC-03）：紧凑档主会话不发起日志分页深翻——
				// 预览行与最近回合耗时在该档位均不可见，最近历史排序以既有可用时刻
				// 承载（R-01-010/AC-09 档位限定）；子代理模型溯源读取不受影响。
				(subagent || !logWindowSuppressed(densityLevel, subagent)) &&
				detail.log?.hasMore === true &&
				Number.isFinite(lastSeq) &&
				detail.historyDeepReadDone !== true;
			// 在途守卫：深翻未在途才入队。渲染逐帧发生而 deepReadNeeded 在深翻完成前恒真，
			// 无守卫时每帧重复入队新 job，队列以 LOAD_CONCURRENCY 并发放大发——同一会话的
			// page RPC 风暴，且 historyLoads 的 set/delete 随 job 翻转驱动加载指示高频闪烁。
			if (deepReadNeeded && !historyLoads.has(id)) {
				detail.previewFallbackLoaded = true;
				detail.durationFallbackLoaded = true;
				// 子代理目录未加载时先拉母会话投影再重试（T-170 审核）：0.2.0 起
				// 子代理分页地址的 mode 取自 projectionsBySession 目录，缺目录时
				// 以 mode:"unknown" 贸然翻页可能被宿主拒绝、首读收敛为空白；
				// 与 retain 路径同款单发拉取（ensureParentProjections），下一轮
				// 渲染目录就位后按真实 mode 重试。
				const rowById = byId[id] ?? {};
				if (rowById?.origin === "subagent") {
					const rowParentId = parentSessionIdOf(rowById);
					if (rowParentId != null && subagentCatalogOf(listSnap?.projectionsBySession ?? null, String(rowParentId)) === undefined) {
						ensureParentProjections(String(rowParentId));
						queueSync();
						continue;
					}
				}
				const address = sessionPageAddress(id, byId, listSnap?.projectionsBySession ?? null);
				const promise = enqueueDetailLoad(() => Promise.resolve()
					.then(async () => {
						const { events, error } = await pagedHistoryEvents({
							fetchPage: async (beforeSeq) => {
								// 档位资源纪律（R-01-025/AC-03）：分页响应点用时重读档位——
								// 切入紧凑档后，在途深翻不再发起下一页；中止时已取页不落地、
								// 保持既有详情，切回后重新入队重取。子代理模型溯源读取不受影响。
								if (logWindowSuppressed(densityLevel, subagent)) return null;
								const value = remoteValue(
									await sessionRemote.page({ address, throughSeq: lastSeq, beforeSeq, maxMessages: 50 }),
								);
								if (!value) return null;
								return { events: Array.isArray(value.records) ? value.records : [], hasMore: value.hasMore === true };
							},
						});
						// 切档中止的在途深翻不落地、不标记完成——historyDeepReadDone 无复位
						// 路径，中止即置位会让切回高档位后的预览/耗时补齐永久失效；中止时
						// 保持既有详情不变，切回后经 deepReadNeeded 重新入队（R-01-025/AC-01）。
						if (logWindowSuppressed(densityLevel, subagent)) return;
						if (error) detail.historyError = error instanceof Error ? error.message : String(error);
						detail.history = events;
						detail.historyDeepReadDone = true;
						applyLogEvents(id, detail, events, { subagent, cwd: byId[id]?.cwd ?? "", planSubagentModelRead: subagent });
					}));
				historyLoads.set(id, promise);
				promise.finally(() => {
					if (historyLoads.get(id) === promise) historyLoads.delete(id);
				});
				historyPromises.push(promise);
			}
		}
		const pending = historyPromises;
		if (pending.length > 0) {
			// 逐个完成即重绘（先就绪先显示，不等待全部，R-01-014/AC-03）；
			// 并立即重绘一次让加载指示在数据返回前出现。
			for (const promise of pending) promise.then(queueSync, queueSync);
			queueSync();
		}
	}

	/** 档位资源纪律单点判定（R-01-025）：档位谓词与子代理判定的唯一组合。
	 *  byId 缺省时读当帧列表快照；调用方已持有快照时传入以免重复读取。 */
	function logWindowSuppressedFor(id, byId = getSnapshot(sessions, "list")?.byId ?? {}) {
		return logWindowSuppressed(densityLevel, isSubagentRow(byId[id], byId));
	}

	/** 档位资源纪律拆窗（R-01-025/AC-01）：对非当前主会话的日志窗口订阅先
	 *  unsubscribe 再除名并清除窗口引用，并 dispose 会话运行时的 live 源
	 *  （openState 归 cold，底层 session/follow 流终止）——订阅回调移除不终止
	 *  共享传输流，dispose 才真正停带宽。当前会话的窗口由外壳会话视图持有，
	 *  不 dispose、不拆订阅（由本函数在渲染期持续执法：其切走后的下一轮渲染
	 *  照常释放）；当前会话不可判定（列表快照未就绪）时整轮跳过，不误释放。
	 *  子代理日志窗口承载标题行可见的模型上下文，保留。切回更高档位时经既有
	 *  渐进路径（captureSessionLog 重订阅 + retain 重新水合）就绪，
	 *  不新增恢复机制。 */
	function enforceDensityDataDiscipline() {
		if (densityLevel !== "compact") return;
		const listSnap = getSnapshot(sessions, "list");
		const currentId = currentIdOf(listSnap);
		if (currentId == null) return;
		for (const [id, unsubscribe] of [...logSourceSubs]) {
			if (!logWindowSuppressedFor(id, listSnap?.byId ?? {})) continue;
			if (String(id) === String(currentId)) continue;
			try {
				unsubscribe?.();
			} catch {
				/* 监听器已失效：除名即可 */
			}
			logSourceSubs.delete(id);
			const detail = sessionDetailsById.get(id) ?? null;
			if (detail !== null) detail.log = null;
			// dsh 0.2.0 retain 生命周期（T-170）：拆窗即释放插件引用——旧
			// sessions.binding(id).session.dispose() 随 open/dispose 移出会话面而删除。
			releaseSessionRef(id);
		}
		// 无窗口引用的兜底释放（T-170 审核）：引用可先于窗口存在（轮内状态订阅
		// 借用、切档在途），被抑制且非当前会话的残留引用一并释放，不留常驻
		// retain（R-01-025/AC-01）。
		for (const id of [...sessionRefs.keys()]) {
			if (logSourceSubs.has(id)) continue;
			if (!logWindowSuppressedFor(id, listSnap?.byId ?? {})) continue;
			if (String(id) === String(currentId)) continue;
			releaseSessionRef(id);
		}
	}

	/** 日志页落地后的详情派生（R-01-012、R-01-017）：时间线折叠、消息预览与子代理模型上下文。
	 *  子代理沿用溯源链（assistant/message source.model + 请求头 effort，T-122）；主会话模型
	 *  不经日志提取（目录链订阅 + 一次性 load 承载，见 installServiceSubscriptions 注）。
	 *  无请求头/无溯源时保持空白，不以部署默认或其它会话取值冒充（R-01-012/AC-18）。 */
	function applyLogEvents(id, detail, events, { subagent, cwd = "", planSubagentModelRead = false }) {
		// 增量派生（T-185）：折叠状态跨拍保留，纯追加只折新增条目；非纯追加
		//（窗口替换/落定替换/seq 变化/cwd 变化）整表重建——宁全量勿增量。
		const state = detail.foldState && detail.foldState.cwd === cwd ? detail.foldState : createHistoryFoldState(cwd);
		foldHistoryAppend(state, events, cwd);
		detail.foldState = state;
		detail.history = events;
		detail.timeline = foldedTimelineFromFoldState(state, 4);
		// flush 侧 cwd 记账（T-181 ②）：render 侧 memo 复用 detail.timeline 的前提——
		// 同一 history、同一 cwd、非 settle 变体三者同时对上才可复用（见 render memo）。
		detail.flushTimelineCwd = cwd;
		detail.previews = messagePreviews({ history: events });
		if (subagent) {
			if (planSubagentModelRead) {
				detail.modelReadDone = true;
				if (!detail.model) detail.model = modelFromHistoryEvents(events);
			} else if (!detail.model) {
				detail.model = modelFromHistoryEvents(events);
			}
			if (detail.model && !detail.model.reasoning) {
				detail.model.reasoning = reasoningEffortFromHistoryEvents(events) ?? "";
			}
			return;
		}
		// 主会话模型上下文不经日志提取：以 modelDirectories 目录订阅为准（实时推送
		// 当前选择），不可得时保持空白，不以日志历史取值或部署默认冒充（R-01-012/AC-18）。
	}

	/** 会话引用获取（dsh 0.2.0 retain 生命周期，T-170）：为可见卡片以独立 source
	 *  持有会话代际。子代理行先经 sessions.subagentAddress 解析持久父地址（旧
	 *  会话面地址安装路径随重构删除）；地址不可得时先拉取母会话投影
	 *  并返回 null 下轮重试。reference.ready 落定后接线 binding.eventSource 与
	 *  session 面（ObservableSnapshot 半面）。返回 { session, eventSource } 或
	 *  null（在途/不可得——调用方下轮渲染重试）。 */
	function liveSessionFace(id) {
		const key = String(id);
		const existing = sessionRefs.get(key);
		if (existing !== undefined) return existing.pending ? null : existing;
		const listSnap = getSnapshot(sessions, "list");
		const byId = listSnap?.byId ?? {};
		let target = id;
		if (isSubagentRow(byId[id], byId)) {
			const parentId = String(parentSessionIdOf(byId[id]));
			let address = null;
			try {
				address = sessions?.subagentAddress?.(String(id)) ?? null;
			} catch {
				address = null;
			}
			if (address === null || address === undefined) {
				ensureParentProjections(parentId);
				return null;
			}
			target = address;
		}
		let reference = null;
		try {
			reference = sessions?.retain?.(target, { source: PLUGIN_RETAIN_SOURCE }) ?? null;
		} catch {
			reference = null;
		}
		if (reference === null) return null;
		const record = { reference, session: null, eventSource: null, pending: true };
		sessionRefs.set(key, record);
		Promise.resolve(reference.ready)
			.then(() => {
				if (disposed) {
					try {
						reference.release();
					} catch {
						/* 已卸载：引用兜底释放 */
					}
					return;
				}
				let binding = null;
				try {
					binding = reference.binding ?? null;
				} catch {
					binding = null; // 代际已终结：下次渲染重新 retain
				}
				if (binding !== null) {
					record.session = binding.session ?? null;
					record.eventSource = binding.eventSource ?? null;
				}
				record.pending = false;
				queueSync();
			})
			.catch(() => {
				record.pending = false;
				if (!disposed) queueSync();
			});
		return null;
	}

	/** 只借用已接线会话面，不发起 retain（T-170 审核发现 1）：运行状态订阅的
	 *  面必须来自既有引用（日志窗口或外壳主视图 retain 的会话）。无引用时返回
	 *  null，调用方降级到统一状态面（sessionStatus）与 busy 记账，不得为
	 *  轮内状态订阅单独水合紧凑档非当前主会话（R-01-025/AC-01）。 */
	function peekSessionFace(id) {
		const record = sessionRefs.get(String(id));
		if (record === undefined || record.pending) return null;
		const session = record.session;
		const eventSource = record.eventSource;
		if ((session === null || session === undefined) && (eventSource === null || eventSource === undefined)) return null;
		return record;
	}

	/** 释放一个会话引用：release retain 引用（dsh 0.2.0），断流由宿主随引用计数收敛。 */
	function releaseSessionRef(id) {
		const key = String(id);
		const record = sessionRefs.get(key);
		if (record === undefined) return;
		sessionRefs.delete(key);
		try {
			record.reference?.release?.();
		} catch {
			/* 引用已释放 */
		}
	}

	/** 母会话投影按需拉取（T-170）：0.2.0 起子代理目录随列表快照的
	 *  projectionsBySession 下发，未加载时经 refreshProjections 拉取后重试。 */
	function ensureParentProjections(parentId) {
		if (typeof sessions?.refreshProjections !== "function") return;
		const key = String(parentId);
		if (projectionRefreshes.has(key)) return;
		projectionRefreshes.add(key);
		try {
			Promise.resolve(sessions.refreshProjections(key))
				.catch(() => {})
				.finally(() => {
					projectionRefreshes.delete(key);
					if (!disposed) queueSync();
				});
		} catch {
			projectionRefreshes.delete(key);
		}
	}

	// 绑定会话并水合事件源（dsh 0.2.0 retain 生命周期，T-170）：retain 的 ready
	// 承载共享初始历史打开（旧显式会话打开调用随 open 移出会话面而删除），
	/** 日志窗口详情派生单点（T-181 ③b）：flush 定时器与回前台补派生共用同一入口。
	 *  子代理/cwd 在消化时刻现取（timer 在途期间行属性可能突变，建窗入参不代表消化
	 *  时刻）；cwd 在快照不可得时回退调用方建窗入参（subagent 现取即权威，无回退）。 */
	function deriveSessionDetail(id, detail, fallbackCwd) {
		const listSnap = getSnapshot(sessions, "list");
		const entries = Array.isArray(detail.log?.entries) ? detail.log.entries : [];
		applyLogEvents(id, detail, entries, {
			subagent: isSubagentRow(listSnap?.byId?.[id], listSnap?.byId ?? {}),
			cwd: listSnap?.byId?.[id]?.cwd ?? fallbackCwd,
		});
	}

	/** 隐藏期顺延置位单点（T-181 ③b）：captureSessionLog 直通路径与在途 flush 定时器
	 *  路径共用同一记账；cwd 记建窗入参，作补齐时快照不可得的回退。 */
	function deferDetailDerive(detail, fallbackCwd) {
		detail.logDerivePending = true;
		detail.logDerivePendingCwd = fallbackCwd;
	}

	// binding.eventSource 打开即收完整日志窗口 + 实时尾（原生 Conversation 同源）。
	// 日志窗口快照引用变化即重派生详情（时间线/预览/模型），窗口由宿主按消息对齐分页。
	function captureSessionLog(id, { cwd } = {}) {
		// 档位资源纪律（R-01-025/AC-01）：紧凑档主会话不建立或保持会话日志窗口——
		// 不订阅事件流、不发起水合、不读窗口快照。判定必须先于 liveSessionFace：
		// dsh 0.2.0 起 retain.ready 承载共享初始历史打开，先 retain 后判档会让
		// 紧凑档非当前主会话被水合（T-170 审核发现 1）。判定在函数入口用时重读，
		// 切档在途的回调与重试不落地新窗口。子代理日志窗口承载标题行可见的
		// 模型上下文（R-01-012/AC-17），恒不裁剪（单点判定见 logWindowSuppressedFor）。
		if (logWindowSuppressedFor(id)) return;
		const detail = sessionDetailsById.get(id) ?? {};
		sessionDetailsById.set(id, detail);
		const live = liveSessionFace(id);
		if (live === null) return; // retain 在途/子代理地址未就绪：下轮渲染重试
		const session = live.session;
		const eventSource = live.eventSource;
		if ((session === null || session === undefined) && (eventSource === null || eventSource === undefined)) {
			// 代际已终结（binding 访问失败）：释放登记，下轮渲染重新 retain。
			releaseSessionRef(id);
			return;
		}
		// 日志窗口无效化订阅（事件驱动，不构成轮询，R-02-004）：等待/历史卡无会话状态
		// 订阅（syncLiveness 只订阅运行中），窗口推进（回合收尾、流式尾）必须经此回调
		// 重读快照并重绘；否则窗口更新只能靠渲染期重读兜底——渲染一旦静默（一次性
		// load 修复后），完成提醒耗时等窗口派生数据将永久停摆。随可见性 prune。
		if (typeof eventSource?.subscribe === "function" && !logSourceSubs.has(id)) {
			try {
				logSourceSubs.set(
					id,
					eventSource.subscribe(() => {
						if (disposed) return;
						const listSnap = getSnapshot(sessions, "list");
						captureSessionLog(id, { cwd: listSnap?.byId?.[id]?.cwd ?? "" });
						queueSync();
					}),
				);
			} catch {
				// 订阅不可用：回退渲染期重读。
			}
		}
		const log = eventSource?.getSnapshot?.() ?? null;
		if (log === detail.log) return;
		detail.log = log;
		// 隐藏页延迟派生（T-181 ③b）：渲染管线经 rAF 挂起，隐藏期渲染本就不消费派生
		// 结果——不建派生窗，折叠留到回前台 resumeRenderPipeline 按最新日志窗口一次
		// 补齐，隐藏期零折叠唤醒。在途定时器由 flushDerive 内同判收口。
		if (pageHidden()) {
			deferDetailDerive(detail, cwd);
			queueSync();
			return;
		}
		// 流式派生合并（T-127）：事件到达只更新引用并标脏，applyLogEvents 的 O(日志窗口)
		// 全量折叠/预览/模型提取合并进 SYNC_MIN_INTERVAL_MS 窗口执行——事件率与派生成本
		// 解耦，消化时读到的即最新窗口。subagent/cwd 在回调内经 list 快照现取（timer 在途
		// 期间行属性可能突变，建窗入参不代表消化时刻；与 logSourceSubs 回调同模式），
		// cwd 在快照不可得时回退建窗入参（subagent 现取即权威，无建窗回退）。
		// 深翻路径为一次性同步调用，不经本窗口。交付体同时挂在 detail.logDeriveFlush
		// 上：回前台自愈据此补交付被挂起丢弃的窗口（resumeRenderPipeline）。
		if (!detail.logDeriveTimer && typeof setTimeout === "function") {
			const flushDerive = () => {
				detail.logDeriveTimer = null;
				detail.logDeriveFlush = null;
				if (disposed) return;
				// 建窗后页面转入隐藏：折叠顺延到回前台（T-181 ③b），不吞事件——
				// detail.log 已随事件更新，补齐读到的即最新窗口。
				if (pageHidden()) {
					deferDetailDerive(detail, cwd);
					return;
				}
				// 在途定时器可见交付即消费挂起记账（T-181 审核发现 1）：隐藏期直通路径
				// 置位的 pending 已由本次派生一并覆盖，不清除会让下轮回前台重复补派生。
				detail.logDerivePending = false;
				deriveSessionDetail(id, detail, cwd);
				queueSync();
			};
			detail.logDeriveFlush = flushDerive;
			detail.logDeriveTimer = setTimeout(flushDerive, SYNC_MIN_INTERVAL_MS);
		}
		queueSync();
	}

	/** 部署级模型目录一次性读取（R-01-012/AC-01）：dsh 0.1.5 起 per-session models
	 *  RPC 移除，目录经 `remote.session.modelCatalog()` 无参数读取；成功即缓存不再
	 *  重发，失败留待下轮详情读取重试。 */
	function ensureCatalogGroups(sessionRemote) {
		if (catalogGroups.length > 0 || catalogPromise !== null) return;
		catalogPromise = Promise.resolve()
			.then(() => remoteValue(sessionRemote.modelCatalog()))
			.then((value) => {
				if (value && Array.isArray(value.groups)) harvestCatalog(value.groups);
			})
			.catch(() => {})
			.finally(() => {
				catalogPromise = null;
			});
	}

	/** 释放全部会话引用并停流 jobs roster 订阅（T-170 审核发现 5）：服务代际更替
	 *  与卸载两个释放点共用同一形状，抽单点避免漂移。 */
	function releaseAllSessionRefs() {
		for (const id of [...sessionRefs.keys()]) releaseSessionRef(id);
	}

	function stopAllJobWatches() {
		for (const [, stop] of jobWatchById) {
			try {
				stop?.();
			} catch {
				/* 流已随旧代际关闭或已卸载 */
			}
		}
		jobWatchById.clear();
	}

	/** 当前全局面板 id（R-01-006/AC-03、AC-04，C-115）：布局 store 的
	 *  `panelInfo.activePanelId` 为 null 表示主区域显示会话视图，非 null 表示插件页等
	 *  全局面板在屏。软依赖——服务缺失或读取失败按会话视图（null）处理，退回窗格跨页
	 *  常驻前的语义，不产生永久后台态。 */
	function activePanelId() {
		try {
			return ctx.get("layout")?.panelInfo?.getSnapshot?.()?.activePanelId ?? null;
		} catch {
			return null;
		}
	}
	/** 全局面板态订阅（R-01-006/AC-03、AC-05，C-115）：layout 服务可能晚于插件挂载注册
	 *  或被代际替换，故不并入 installServiceSubscriptions 的一次性代际分支，而在 setup
	 *  与每轮节流渲染前按服务身份补订/换订。页面切换不改其它渲染签名分量，缺少本订阅
	 *  时当前卡的前台/后台态只能等下一次其它事件才刷新。 */
	function installPanelSubscription() {
		const next = ctx.get("layout") ?? null;
		if (next === layoutService) return;
		panelUnsubscribe?.();
		layoutService = next;
		try {
			panelUnsubscribe = layoutService?.panelInfo?.subscribe?.(queueSync) ?? null;
		} catch {
			panelUnsubscribe = null;
		}
	}
	function installServiceSubscriptions() {
		const nextSessions = ctx.get("sessions");
		const nextWorkspaces = ctx.get("workspaces");
		const nextUiSession = ctx.get("uiSession");
		const nextJobs = ctx.get("jobs");
		if (nextSessions === sessions && nextWorkspaces === workspaces && nextUiSession === uiSession && nextJobs === jobs) return;

		// 服务代际更替：旧代际上登记的 retain 引用与 jobs roster 订阅一并释放——
		// 引用的 binding 在代际终结后访问即失败（dsh 0.2.0 retain 语义）。
		releaseAllSessionRefs();
		stopAllJobWatches();

		sessionUnsubscribe?.();
		workspaceUnsubscribe?.();
		pendingUnsubscribe?.();
		jobsUnsubscribe?.();
		sessions = nextSessions ?? null;
		workspaces = nextWorkspaces ?? null;
		uiSession = nextUiSession ?? null;
		jobs = nextJobs ?? null;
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
		try {
			// dsh 0.2.0（T-170）：统一会话状态面 sessionStatus 取代 pendingInteractions
			// （Map<sessionId, {running, pendingInteraction, completionUnread}>），
			// 订阅其快照变化驱动等待卡重算（R-01-002/AC-03）。0.3.0 起该面为独立服务，
			// 经 sessionStatusService() 取（见其注释）。
			pendingUnsubscribe = sessionStatusService()?.subscribe?.(queueSync) ?? null;
		} catch {
			pendingUnsubscribe = null;
		}
		try {
			// dsh 0.2.0（T-170）：后台任务 roster 经 jobs 服务的 state 快照推送
			// （rows: Record<sessionId, JobView[]>），订阅驱动在跑任务卡重算（R-01-023）。
			// 脏检查（T-181 ①）：窗格对 jobs 的全部消费经 liveJobsOf 派生（提升活动区、
			// 数量徽标、任务子卡）——签名不变的推送（观察态 churn、无关字段更新）不点亮
			// 渲染轮；签名覆盖全会话 live 行，提升/徽标语义不随订阅实现收窄。
			jobsUnsubscribe = jobs?.state?.subscribe?.(() => {
				if (disposed) return;
				const signature = jobsPaneSignature(jobsRowsOf());
				if (signature === lastJobsSignature) return;
				lastJobsSignature = signature;
				queueSync();
			}) ?? null;
			// 代际更替基线重置：以当帧快照为基线，其后仅真正变化点亮渲染轮。
			lastJobsSignature = jobsPaneSignature(jobsRowsOf());
		} catch {
			jobsUnsubscribe = null;
		}
		// 订阅差集基线重置不依赖订阅成功（T-183 复审）：subscribe 抛错时基线也须
		// 复位，否则旧引用早退会跳过下一轮的差集重建。
		lastJobsWatchSnapshot = null;

		queueSync();
	}

	function togglePane(open) {
		const pane = document.querySelector(`[${PANE_ATTR}]`);
		if (pane === null) return;
		// 开合状态单点写入：同步抽屉滑入、透明遮罩显隐与浮动开关显隐
		//（R-01-008/AC-03、AC-05）。
		pane.setAttribute("data-open", open ? "true" : "false");
		backdrop.toggleAttribute("data-drawer-open", open);
		toggle.toggleAttribute("data-drawer-open", open);
		queueSync();
	}
	// 帧状态观察（T-167/T-171）：键盘（Escape）与滑动手势关抽屉不派发 pointer 事件；
	// 壳层抽屉状态机本体是 frame 的 data-sidebar-collapsed 属性，观察其翻转是
	// 关抽屉后 ⊡ 重挂、hero 落位重锚的必然唤醒点——回调仅在状态翻转与 frame
	// 直系子节点变动（锚/开关挂载摘除，T-171）时发生，无轮询成本。按元素记挂：
	// frame 就绪前延迟挂载，外壳重挂载出新 frame 时换挂。
	// 开关在锚缺失期间保留原位（T-168），翻转即检与 400ms 复检均为同值重写或
	// 重锚，无显隐突变；宿主抽屉隐藏检测（T-165）随层级归位失去必要性，整体
	// 摘除（T-168）。
	let frameObserver = null;
	let observedFrame = null;
	function armFrameObserver() {
		if (disposed) return;
		const frame = document.querySelector("[data-shell-overlay]")?.parentElement;
		if (frame == null) return;
		if (frameObserver !== null && observedFrame === frame) return;
		frameObserver?.disconnect();
		frameObserver = new MutationObserver(() => {
			if (disposed) return;
			// 翻转即检 + 400ms 复检：壳层重挂 ⊡ 晚于属性翻转（reconcile 异步），
			// 仅翻转即检会扑空且再无唤醒点；开关未摘除，复检为重锚同值。
			placeToggle();
			setTimeout(() => {
				if (disposed) return;
				placeToggle();
			}, 400);
		});
		// childList（T-171）：锚（⊡/壳层开关）与开关自身的挂载摘除都是 frame 直接
		// 子节点变动——锚在静默页面上出现（壳层延迟挂 ⊡、e2e 注入）没有任何其它
		// 唤醒点（seat 突变、抽屉翻转、订阅均不发生），落位会悬到下一个任意时钟。
		// 观察直系子节点变动即检，落位从事件驱动变为确定；回调幂等无反馈环。
		frameObserver.observe(frame, { attributes: true, attributeFilter: ["data-sidebar-collapsed"], childList: true });
		observedFrame = frame;
	}
	armFrameObserver();
	placeToggle();
	function notifyLayoutChange() {
		try {
			window.dispatchEvent(new Event("resize"));
		} catch {}
	}
	function loadMoreRecent() {
		if (disposed || !recentHasMore || recentAppendQueued) return false;
		const nextCount = Math.min(recentVisibleCount + RECENT_PAGE_SIZE, recentTotal);
		if (nextCount <= recentVisibleCount) return false;
		recentAppendQueued = true;
		recentVisibleCount = nextCount;
		queueSync();
		return true;
	}
	function bindPaneControls(pane) {
		const header = pane.querySelector(".dap-titlebar");
		const rail = pane.querySelector(".dap-rail");
		const resize = pane.querySelector(".dap-resize");
		const scroll = pane.querySelector(".dap-scroll");
		const topBtn = pane.querySelector(".dap-top");
		const recentMore = pane.querySelector(".dap-recent-more");
		const readAllBtn = pane.querySelector(".dap-done-head .dap-read-all");
		const doneAllBtn = pane.querySelector(".dap-done-head .dap-done-all");
		const onRecentMoreClick = () => {
			if (loadMoreRecent() && recentMore !== null) recentMore.disabled = true;
		};
		// 一键已读（R-01-026/AC-13）：点击不触发任何会话跳转，也不解除完成提醒——
		// 只把「已完成」分区里仍未读的条目一次标记为已读。
		const onReadAllClick = (event) => {
			event.preventDefault();
			event.stopPropagation();
			markAllDoneRead();
		};
		// 全部移入历史（R-01-026/AC-14）：与卡片「移入历史」同一枚确认写回，逐个提交；
		// 同样不触发任何会话跳转。
		const onDoneAllClick = (event) => {
			event.preventDefault();
			event.stopPropagation();
			ackAllDone();
		};
		// 标题行整体即收起控件，两端断点一致：桌面折叠为窄条（R-01-011/AC-03）；
		// 移动端断点解释为收起抽屉，而非折叠窄条（R-01-008/AC-02、R-01-011/AC-06）。
		// 右栏停靠（新增功能一）：右栏由宿主接管宽度与开合，窗格自身的折叠形态不存在，
		// 标题行不再是收起控件——摘掉按钮语义与键盘序，并让激活直接返回。
		const syncHeaderCollapseAffordance = () => {
			if (header === null) return;
			const disabled = pane.getAttribute("data-dap-docked") === "right";
			if (disabled) {
				header.removeAttribute("role");
				header.removeAttribute("tabindex");
				header.removeAttribute("aria-expanded");
				header.setAttribute("title", "面板设置");
			} else {
				header.setAttribute("role", "button");
				header.setAttribute("tabindex", "0");
				header.setAttribute("aria-expanded", collapsed ? "false" : "true");
				header.setAttribute("title", "收起");
			}
		};
		syncHeaderCollapseAffordance();
		const onHeaderActivate = () => {
			if (window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT})`).matches) {
				togglePane(false);
				return;
			}
			// 右栏呈现期折叠整体退场（由宿主的面板控件承担），移动断点之外的激活直接返回。
			if (pane.getAttribute("data-dap-docked") === "right") return;
			collapsed = true;
			pane.setAttribute("data-collapsed", "true");
			queueSync();
			notifyLayoutChange();
		};
		// Enter/Space 键盘激活与 click 同路径（R-01-011/AC-03、R-01-008/AC-02）。
		const onHeaderKeydown = (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			onHeaderActivate();
		};
		// 「回到顶部」按钮显隐单点（R-01-018/AC-01、AC-03）：scrollTop 超阈值显示、阈值内隐藏。
		const syncTopBtn = () => {
			if (topBtn !== null && scroll !== null) topBtn.hidden = scroll.scrollTop <= TOP_THRESHOLD;
		};
		// 鼠标进入窗格即显示 scrollbar（R-01-004/AC-03）；触摸指针不改变桌面滚动条可见状态。
		const onPanePointerEnter = (event) => {
			if (event.pointerType !== "mouse") return;
			pane.setAttribute("data-pointer-inside", "");
		};
		const onPanePointerLeave = (event) => {
			if (event.pointerType !== "mouse") return;
			pane.removeAttribute("data-pointer-inside");
		};
		const onRailClick = () => {
			collapsed = false;
			pane.setAttribute("data-collapsed", "false");
			queueSync();
			notifyLayoutChange();
			// 折叠期间 display:none 可能令 scrollTop 归零而不派发 scroll 事件，展开时同步一次。
			syncTopBtn();
		};
		// 桌面拖拽调宽（R-01-015）：pointer capture 跟踪 pointermove 实时夹取写入
		// --dap-width（主会话经 flex 弹性同步让位），抬起/取消时持久化并通知布局。
		const onResizeDown = (event) => {
			if (event.button !== 0) return;
			event.preventDefault();
			const startX = event.clientX;
			const startWidth = pane.getBoundingClientRect().width;
			// 拖拽期间经 rAF 合帧派发 resize，依赖该事件的 sibling overlay 实时跟随让位。
			let resizeNotifyHandle = null;
			const onResizeMove = (move) => {
				paneWidth = clampPaneWidth(startWidth + move.clientX - startX);
				pane.style.setProperty("--dap-width", `${paneWidth}px`);
				if (resizeNotifyHandle === null) {
					resizeNotifyHandle = requestAnimationFrame(() => {
						resizeNotifyHandle = null;
						notifyLayoutChange();
					});
				}
			};
			const onResizeUp = () => {
				resize.removeAttribute("data-dragging");
				resize.removeEventListener("pointermove", onResizeMove);
				resize.removeEventListener("pointerup", onResizeUp);
				resize.removeEventListener("pointercancel", onResizeUp);
				if (resizeNotifyHandle !== null) cancelAnimationFrame(resizeNotifyHandle);
				writeStoredPaneWidth(paneWidth);
				notifyLayoutChange();
			};
			resize.setAttribute("data-dragging", "");
			resize.addEventListener("pointermove", onResizeMove);
			resize.addEventListener("pointerup", onResizeUp);
			resize.addEventListener("pointercancel", onResizeUp);
			resize.setPointerCapture(event.pointerId);
		};
		// 滚动条随滚动或窗格内鼠标指针显示（R-01-004/AC-03）：滚动即置位，停滚 600ms 后收口；
		// 指针离开后若仍在滚动拖尾内则保持显示，拖尾结束后隐藏。同一监听承载「回到顶部」按钮显隐
		//（R-01-018/AC-01、AC-03）：回顶后的收口不经额外事件，
		// 由平滑滚动触发的 scroll 事件自然完成。
		let scrollHideTimer = null;
		const onScroll = () => {
			// 滚动热路径（每次 scroll 事件都跑）：只做三类不能省的窄工作——轨道层
			// 重对齐（rAF 合帧，单次读数）、滚动条显隐属性、回顶按钮显隐。整轮
			// render() 不参与滚动：数据变化经 queueSync 的既有节流进入，滚动本身
			// 不产生渲染（滚动卡顿排查结论之二：滚动期唯一 O(卡片数) 的几何量取
			// 已由 syncTracks 的 alignmentOnly 通路消除）。
			queueTrackSync();
			scroll.setAttribute("data-scrolling", "");
			syncTopBtn();
			if (scrollHideTimer !== null) clearTimeout(scrollHideTimer);
			scrollHideTimer = setTimeout(() => {
				scrollHideTimer = null;
				scroll.removeAttribute("data-scrolling");
			}, 600);
		};
		// 「回到顶部」激活（R-01-018/AC-02）：reduced-motion 直接定位，否则平滑滚动；
		// 原生 <button> 的 Enter/Space 键盘激活与 click 同路径。
		const onTopClick = () => {
			scroll?.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
		};
		// 显示档位循环切换（R-01-021/AC-01）：紧凑→中间→完整→紧凑，形态写窗格根属性
		// 驱动纯 CSS 呈现，持久化于 localStorage（AC-06），会话状态变化不触碰已选档位（AC-07）。
		// 面板标题行内配置入口（位置左右切换）：走双通道写入——配置通道可用即写
		// 配置（volatile 即时生效），否则写 localStorage；两者都会经 queueSync 驱动
		// 停靠面切换，切换本身在 render→syncPaneDock 内完成。
		const dockBtn = pane.querySelector(".dap-dock");
		const onDockClick = () => {
			const next = paneOptions.position === "right" ? "left" : "right";
			paneOptions = { ...paneOptions, position: next };
			writeStoredPosition(next);
			writeHostConfig("position", next);
			syncPaneDock();
			queueSync();
		};
		// 面板设置弹层（新增功能一~三的配置落点）：开关按钮切换显隐，点弹层外或 Esc 关闭；
		// 三项复选框与生效配置双向同步（写入仍走双通道：配置优先、localStorage 兜底）。
		const settingsBtn = pane.querySelector(".dap-settings");
		const settingsPop = pane.querySelector(".dap-settings-pop");
		const setSettingsOpen = (open) => {
			if (settingsPop === null || settingsBtn === null) return;
			settingsPop.hidden = !open;
			settingsBtn.setAttribute("aria-expanded", open ? "true" : "false");
			syncSettingsInert();
		};
		// 弹层关闭时从 a11y 树与 Tab 序整体移除（hidden 只挡呈现，不影响 focus 顺序）。
		const syncSettingsInert = () => {
			if (settingsPop === null) return;
			if (settingsPop.hidden) settingsPop.setAttribute("inert", "");
			else settingsPop.removeAttribute("inert");
		};
		/** 把生效配置写进复选框与按钮态（每轮渲染后调用，保证外部改配置也同步）。 */
		const syncSettingsControls = () => {
			if (settingsPop === null) return;
			for (const input of settingsPop.querySelectorAll("input[data-setting]")) {
				const key = input.getAttribute("data-setting");
				// 复选框口径统一：position 以「是否在右侧」表达，其余字段直接取布尔生效值。
				const want = key === "position" ? paneOptions.position === "right" : paneOptions[key] === true;
				if (input.checked !== want) input.checked = want;
			}
			// 位置切换按钮的文案随停靠面切换；「窗格总开关」不再参与这里的显隐——
			// 它已移到宿主插件设置页，窗格在屏时位置切换始终可用。
			if (dockBtn !== null) {
				const right = paneOptions.position === "right";
				dockBtn.setAttribute("aria-label", right ? "面板移回左侧" : "面板移到右侧");
				dockBtn.title = right ? "面板移回左侧" : "面板移到右侧";
			}
		};
		const onSettingsClick = (event) => {
			event.stopPropagation();
			if (settingsPop === null) return;
			setSettingsOpen(settingsPop.hidden);
		};
		/** 复选框 → 生效配置：各复选框共用一条写入路径（写双通道后驱动一轮渲染）。 */
		const onSettingsChange = (event) => {
			const input = event.target;
			if (!(input instanceof HTMLInputElement)) return;
			const key = input.getAttribute("data-setting");
			if (key === "position") {
				const next = input.checked ? "right" : "left";
				paneOptions = { ...paneOptions, position: next };
				writeStoredPosition(next);
				writeHostConfig("position", next);
				syncPaneDock();
			} else if (key === "recentHidden") {
				const next = input.checked === true;
				paneOptions = { ...paneOptions, recentHidden: next };
				writeStoredBool(RECENT_HIDDEN_STORAGE_KEY, next);
				writeHostConfig("recentHidden", next);
			} else if (key === "recentCollapsible") {
				const next = input.checked === true;
				paneOptions = { ...paneOptions, recentCollapsible: next };
				writeStoredBool(RECENT_COLLAPSIBLE_STORAGE_KEY, next);
				writeHostConfig("recentCollapsible", next);
			} else if (key === "interactionPrompt") {
				const next = input.checked === true;
				paneOptions = { ...paneOptions, interactionPrompt: next };
				writeStoredBool(INTERACTION_PROMPT_STORAGE_KEY, next);
				writeHostConfig("interactionPrompt", next);
				// 关掉开关即收回正在显示的浮层，避免「已关闭却还挂着」。
				if (!next) closeInteractionPrompt();
			} else if (key === "sidebarEntryEnabled") {
				const next = input.checked === true;
				paneOptions = { ...paneOptions, sidebarEntryEnabled: next };
				writeStoredBool(SIDEBAR_ENTRY_STORAGE_KEY, next);
				writeHostConfig("sidebarEntryEnabled", next);
			}
			syncSettingsControls();
			queueSync();
		};
		const onDocumentPointerDown = (event) => {
			if (settingsPop === null || settingsPop.hidden) return;
			if (settingsPop.contains(event.target) || settingsBtn?.contains(event.target)) return;
			setSettingsOpen(false);
		};
		const onDocumentKeydown = (event) => {
			if (event.key !== "Escape" || settingsPop === null || settingsPop.hidden) return;
			setSettingsOpen(false);
		};
		document.addEventListener("pointerdown", onDocumentPointerDown, true);
		document.addEventListener("keydown", onDocumentKeydown, true);
		syncSettingsInert();

		// 最近历史段头即折叠开关（仅在 recentCollapsible 开启时呈现可激活态）：
		// 折叠态写 localStorage 记忆，点击在收起/展开间翻转。
		const recentHead = pane.querySelector(".dap-recent-head");
		const onRecentHeadClick = () => {
			if (!paneOptions.recentCollapsible) return;
			paneOptions = { ...paneOptions, recentCollapsed: !paneOptions.recentCollapsed };
			writeStoredBool(RECENT_COLLAPSED_STORAGE_KEY, paneOptions.recentCollapsed);
			queueSync();
		};
		const onRecentHeadKeydown = (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			event.preventDefault();
			onRecentHeadClick();
		};
		const densityBtn = pane.querySelector(".dap-density");
		const applyDensity = () => {
			pane.setAttribute("data-density", densityLevel);
			if (densityBtn !== null) {
				const next = nextDensity(densityLevel);
				densityBtn.setAttribute("aria-label", `切换为${DENSITY_LABELS[next]}显示`);
				densityBtn.title = `${DENSITY_LABELS[next]}显示`;
			}
		};
		const onDensityClick = () => {
			// 滚动锚定（R-01-021/AC-01）：记录切换前当前选中卡片顶部相对滚动视口的
			// 位置，档位翻转后把 scrollTop 补偿回该相对位置，使卡片顶部在屏幕上不动。
			const scrollEl = scroll ?? pane.querySelector(".dap-scroll");
			const currentCard = scrollEl?.querySelector(".dap-card[data-current]") ?? null;
			const viewportTop = scrollEl?.getBoundingClientRect().top ?? 0;
			const anchorTop = currentCard ? currentCard.getBoundingClientRect().top - viewportTop : null;
			densityLevel = nextDensity(densityLevel);
			writeStoredDensity(densityLevel);
			// 档位资源纪律（R-01-025/AC-01）：进入紧凑档即拆主会话日志窗口订阅；
			// captureSessionLog 入口门控阻止在途回调重建。
			enforceDensityDataDiscipline();
			applyDensity();
			// 档位已纳入渲染签名：触发一轮同步让时间线按新档位以 lastOnly 重建；
			// 锚定补偿在渲染提交后逐帧执行至沉降窗结束，此时量测才含新行高
			//（R-01-021/AC-01、AC-08）。
			pendingDensityAnchor = currentCard && anchorTop !== null ? anchorTop : null;
			densityAnchorDeadline = Date.now() + 1500;
			queueSync();
		};
		// 档位按钮位于标题行右侧的工具区（标题区折叠控件的兄弟节点），激活天然不会
		// 冒泡为标题区折叠，无需额外阻断。
		densityBtn?.addEventListener("click", onDensityClick);
		applyDensity();
		dockBtn?.addEventListener("click", onDockClick);
		settingsBtn?.addEventListener("click", onSettingsClick);
		settingsPop?.addEventListener("change", onSettingsChange);
		syncSettingsControls();
		// 暴露给 render 的每轮同步钩子（换停靠面后 pane 不变、控件态仍需重算）。
		paneControlSync = () => {
			syncHeaderCollapseAffordance();
			syncSettingsControls();
		};
		recentHead?.addEventListener("click", onRecentHeadClick);
		recentHead?.addEventListener("keydown", onRecentHeadKeydown);
		header?.addEventListener("click", onHeaderActivate);
		header?.addEventListener("keydown", onHeaderKeydown);
		rail?.addEventListener("click", onRailClick);
		pane.addEventListener("pointerenter", onPanePointerEnter);
		pane.addEventListener("pointerleave", onPanePointerLeave);
		scroll?.addEventListener("scroll", onScroll, { passive: true });
		recentMore?.addEventListener("click", onRecentMoreClick);
		readAllBtn?.addEventListener("click", onReadAllClick);
		doneAllBtn?.addEventListener("click", onDoneAllClick);
		topBtn?.addEventListener("click", onTopClick);
		resize?.addEventListener("pointerdown", onResizeDown);
		return () => {
			dockBtn?.removeEventListener("click", onDockClick);
			settingsBtn?.removeEventListener("click", onSettingsClick);
			settingsPop?.removeEventListener("change", onSettingsChange);
			document.removeEventListener("pointerdown", onDocumentPointerDown, true);
			document.removeEventListener("keydown", onDocumentKeydown, true);
			setSettingsOpen(false);
			recentHead?.removeEventListener("click", onRecentHeadClick);
			recentHead?.removeEventListener("keydown", onRecentHeadKeydown);
			header?.removeEventListener("click", onHeaderActivate);
			header?.removeEventListener("keydown", onHeaderKeydown);
			rail?.removeEventListener("click", onRailClick);
			pane.removeEventListener("pointerenter", onPanePointerEnter);
			pane.removeEventListener("pointerleave", onPanePointerLeave);
			pane.removeAttribute("data-pointer-inside");
			scroll?.removeEventListener("scroll", onScroll);
			recentMore?.removeEventListener("click", onRecentMoreClick);
			readAllBtn?.removeEventListener("click", onReadAllClick);
			doneAllBtn?.removeEventListener("click", onDoneAllClick);
			if (scrollHideTimer !== null) clearTimeout(scrollHideTimer);
			topBtn?.removeEventListener("click", onTopClick);
			densityBtn?.removeEventListener("click", onDensityClick);
			resize?.removeEventListener("pointerdown", onResizeDown);
		};
	}

	/** 数量标识与等待脉冲同步（抽自 render 的计数段，供折叠早退与完整渲染共用）。
	 *  n/m 只统计主会话——分子为运行中数、分母为其加等待行动主会话之和
	 *  （R-01-001/AC-04、AC-05）；空态同样显示 0/0（AC-06）。列表在途时不冒充计数，
	 *  三处数量标识显示加载指示（R-01-014/AC-06）。悬停 tips 说明分子/分母口径（AC-08）。
	 *  脉冲由 data-awaiting 承载：任一等待行动（阻塞等待、完成提醒或错误提醒）即脉冲
	 *  （R-01-002/AC-06，C-037）；底色经 data-tone 跟随等待构成——错误 > 阻塞 > 完成
	 *  优先级取红/金/绿（C-040、C-043）。
	 *  @param {Element} pane 窗格根元素
	 *  @param {string} listState 列表装载状态（loading/ready/error）
	 *  @param {Array<object>} active 活动区条目
	 *  @param {string} pulseSurface 脉冲面（rail/header/drawer/toggle）
	 *  @returns {string} 本帧脉冲签名（调用方负责与上一帧比较后提交） */
	function syncPaneCounts(pane, listState, active, pulseSurface) {
		const count = pane.querySelector(".dap-count");
		const railCount = pane.querySelector(".dap-rail-count");
		const { waiting, blocked, total } = awaitBadgeStats(active);
		const badge = countBadgeState(listState, waiting, total, blocked);
		const badgeTone = awaitBadgeTone(active);
		for (const el of [count, railCount])
			if (el !== null) {
				setCountBadgeContent(el, badge);
				el.toggleAttribute("data-awaiting", badge.awaiting);
				if (badge.awaiting && badgeTone !== null) el.setAttribute("data-tone", badgeTone);
				else el.removeAttribute("data-tone");
				if (el.getAttribute("aria-label") !== badge.ariaText) el.setAttribute("aria-label", badge.ariaText);
			}
		const toggleCount = toggle.querySelector(".dap-toggle-count");
		if (toggleCount !== null) {
			setCountBadgeContent(toggleCount, badge);
			toggle.toggleAttribute("data-awaiting", badge.awaiting);
			if (badge.awaiting && badgeTone !== null) toggle.setAttribute("data-tone", badgeTone);
			else toggle.removeAttribute("data-tone");
		}
		const nextPulseSignature = JSON.stringify([
			pulseSurface,
			active
				.filter((entry) => entry.kind === "awaiting")
				.map((entry) => `${entry.id}:${entry.waitClass ?? ""}`)
				.sort(),
		]);
		if (pulseSignature !== nextPulseSignature) {
			syncAwaitPulse([
				count,
				railCount,
				toggleCount,
				...pane.querySelectorAll('.dap-card[data-kind="awaiting"] .dap-foot :is(.dap-capsule, .dap-note)'),
			]);
		}
		return nextPulseSignature;
	}

	/** 窗格停用收口（东家 2026-11-12：停用后左右两列都不出现）：把本轮之前可能还挂在
	 *  文档里的窗格、浮动开关与遮罩全部撤掉，并还原中间列布局接管。幂等——没有任何
	 *  残留时只做几次属性判断；每轮只被调用一次（render 的停用分支）。
	 *  右栏入口的注销**不在这里**：tab 类型与席位的注销、残留 tab 的关闭由
	 *  releaseRightDockWiring() / sweepRightDockTabs() 承担，调用点在停用分支里本函数的
	 *  前一步（先关 tab 让正文组件卸载，再撤窗格；顺序反了会多走一条空跑的清理）。 */
	function releasePaneForDisabled() {
		const pane = document.querySelector(`[${PANE_ATTR}]`);
		if (pane !== null) {
			releaseDetachedPaneBinding(true);
			pane.remove();
		}
		renderedPane = null;
		lastSig = "";
		lastOptionSig = "";
		pulseSignature = "";
		// 浮动开关（<768px 抽屉入口）与遮罩同属窗格呈现，停用即撤；桌面态开关本就
		// 不呈现，一起移除不会有副作用。
		if (toggle.parentElement !== null) toggle.remove();
		backdrop.removeAttribute("data-drawer-open");
		// 中间列的行方向与 flex:1 是本插件写进宿主外壳的内联样式：没有窗格了必须还原。
		// 释放路径不传 pane/toggle：显隐清理只在窗格仍存在时做。
		applyLayout(undefined, undefined, true);
	}

	/** 回收已脱手的窗格控件绑定（R1 泄漏修复）。
	 *  bindPaneControls 在 document 上挂 capture 阶段的 pointerdown/keydown 监听，唯一的
	 *  解绑入口是 ensurePane 的「换了新窗格」分支与卸载段。窗格被宿主右栏 tab 关闭、
	 *  或换停靠面时被摘除后，这两条路径都不再执行——绑定就此成为没人解绑的常驻监听。
	 *  @param {boolean} force 为真时无条件解绑（调用方已确定旧窗格作废）；
	 *    为假时只在旧窗格已脱离文档（isConnected===false）时解绑，活着的窗格不动。 */
	function releaseDetachedPaneBinding(force) {
		if (boundPane === null) return;
		if (force !== true && boundPane.isConnected === true) return;
		unbindPaneControls?.();
		unbindPaneControls = null;
		paneControlSync = null;
		boundPane = null;
	}

	// ---- 窗格容器（conversation 槽座的前置兄弟列；外壳重挂载后重插） ----
	function ensurePane() {
		// 开关落位守卫先于窗格守卫：头部行存在与否独立于窗格挂载态（T-160）。
		placeToggle();
		// 上一枚窗格可能已被宿主摘除（右栏 tab 被关闭、宿主重排布局）：其控件绑定若仍
		// 挂在 document 上，本轮不建窗格就没有别的路径能解绑，故先回收一次。
		releaseDetachedPaneBinding(false);
		// 帧观察器在 frame 就绪后补挂（外壳重挂载后 frame 为新元素，须重挂）。
		armFrameObserver();
		// 停靠面判定先行：position=right 的桌面态把窗格挂进宿主右栏 tab 正文容器
		// （sidebarRightHost 由右栏正文组件置位）；容器未就绪时不建窗格，等
		// 宿主右栏渲染后的 queueSync 再建——不会误挂到中间列后又被搬走。
		// 窗格总开关关闭：左右两列都不建窗格（连左侧也不留残余），停靠面判定与
		// tab 注册都不再发生——重新打开只能走宿主「插件」页。
		if (paneOptions.paneEnabled === false) return null;
		const wantRight = paneOptions.position === "right" && desktopQuery.matches;
		if (wantRight && sidebarRightHost === null) return null;
		const seat = document.querySelector(CONVERSATION_SELECTOR);
		if (seat === null || seat.parentElement === null) return null;
		// [data-slot="conversation"] 的父级是 AppFrame 的中间列（flex column）。
		// 窗格作为该父级的真实 flex 子项、插在会话座之前（行方向 → 窗格在左），
		// 与其它元素一起参与布局，而不是浮层。
		const center = seat.parentElement;
		let pane = wantRight
			? sidebarRightHost.querySelector(`[${PANE_ATTR}]`)
			: center.querySelector(`[${PANE_ATTR}]`);
		if (pane === null) {
			pane = document.createElement("aside");
			pane.setAttribute(PANE_ATTR, "");
			pane.className = PANE_CLASS;
			// 挂载点按停靠面分派：右栏塞进宿主右栏正文容器，左列维持原插入点
			// （会话座之前）。原左列路径逐字保留，默认配置下建出的 DOM 与原项目一致。
			if (wantRight) {
				sidebarRightHost.appendChild(pane);
				pane.setAttribute("data-dap-docked", "right");
			} else {
				center.insertBefore(pane, seat);
			}
			pane.innerHTML = `
				<div class="dap-header">
					<a class="dap-repo" href="https://github.com/ccll/dsh-activity-pane" target="_blank" rel="noreferrer noopener" aria-label="报告问题" title="报告问题，点赞收藏"></a>
					<span class="dap-titlebar" role="button" tabindex="0" aria-expanded="true" aria-label="收起活动会话窗格" title="收起">
						<span>活动会话</span>
						<span class="dap-count" role="status" aria-live="polite"></span>
						<span class="dap-collapse-hint" aria-hidden="true"></span>
					</span>
					<span class="dap-tools">
						<button class="dap-density" type="button" aria-label="切换为完整显示" title="完整显示"></button>
						<button class="dap-settings" type="button" aria-label="面板设置" title="面板设置" aria-expanded="false" aria-haspopup="true"></button>
						<button class="dap-dock" type="button" aria-label="面板移到右侧" title="面板移到右侧"></button>
					</span>
					<!-- 配置弹层文案刻意不出现「最近历史」这个连续子串：历史区段头用该串作为
					     区域标记，e2e 的 paneRegions 按 pane.textContent 里的首个该串切分
					     活动区/历史区——弹层在 DOM 序里位于段头之前，一旦带上该串就会把
					     活动区截断在弹层处（实测三个 spec 因此失败）。 -->
					<div class="dap-settings-pop" hidden>
						<!-- 窗格总开关不在这个弹层里：停用后窗格本身不存在，弹层也就没有入口，
						     重新打开只能走宿主「插件」页（plugins.bundle.config 槽）。 -->
						<label class="dap-settings-row"><input type="checkbox" data-setting="position" /><span>面板停靠到右侧</span></label>
						<label class="dap-settings-row"><input type="checkbox" data-setting="recentHidden" /><span>隐藏历史区</span></label>
						<label class="dap-settings-row"><input type="checkbox" data-setting="recentCollapsible" /><span>历史区可折叠</span></label>
						<label class="dap-settings-row"><input type="checkbox" data-setting="interactionPrompt" /><span>交互提醒自动弹出</span></label>
						<label class="dap-settings-row"><input type="checkbox" data-setting="sidebarEntryEnabled" /><span>显示左侧活动会话入口</span></label>
					</div>
				</div>
				<div class="dap-scroll">
					<div class="dap-list" tabindex="-1"><div class="dap-tracks" aria-hidden="true"></div></div>
					<div class="dap-done" hidden>
						<div class="dap-done-head"><span>已完成</span><button class="dap-read-all" type="button" hidden>全部已读</button><button class="dap-done-all" type="button" hidden>全部移入历史</button></div>
					</div>
					<div class="dap-recent">
						<div class="dap-recent-head"><span>最近历史</span></div>
						<button class="dap-recent-more" type="button" hidden>加载更多...</button>
					</div>
				</div>
				<button class="dap-top" type="button" aria-label="回到顶部" title="回到顶部" hidden></button>
				<button class="dap-rail" type="button" aria-label="展开活动会话窗格" title="展开">
					<span class="dap-rail-hint" aria-hidden="true"></span>
					<span class="dap-rail-count" role="status" aria-live="polite"></span>
					<span class="dap-rail-title" aria-hidden="true">活动会话</span>
				</button>
				<div class="dap-resize" aria-hidden="true"></div>
			`;
			pane.style.setProperty("--dap-width", `${paneWidth}px`);
			// 「回到顶部」按钮为纯图标呈现（R-01-018/AC-05）：骨架无文字，图标在创建时注入。
			pane.querySelector(".dap-top").append(createTopIcon());
			// 紧凑显示切换按钮常显于标题行右侧工具区（R-01-021/AC-05）；切换时以 data-density
			// 驱动纯 CSS 呈现，骨架重建后由 bindPaneControls 的 applyDensity 恢复形态。
			pane.querySelector(".dap-density").append(createDensityIcon());
			// 面板设置入口（配置项集中落点）：标题行工具区常显，图标在创建时注入。
			pane.querySelector(".dap-settings").append(createSettingsIcon());
			// 面板位置切换入口（配置项的位置字段）：标题行工具区常显，图标在创建时注入。
			pane.querySelector(".dap-dock").append(createDockIcon());
			// 仓库入口常显于标题行最左独立区（R-01-022/AC-01，T-144）；图标在创建时注入。
			pane.querySelector(".dap-repo").append(createRepoIcon());
			// 收起方向图标为标题行悬停/聚焦的可见性提示（R-01-011/AC-07），图标在创建时注入。
			pane.querySelector(".dap-collapse-hint").append(createCollapseIcon());
			// 窄条内的展开方向提示（与收起提示镜像）：图标在创建时注入。
			pane.querySelector(".dap-rail-hint").append(createExpandIcon());
		}
		if (pane !== boundPane) {
			unbindPaneControls?.();
			paneControlSync = null;
			unbindPaneControls = bindPaneControls(pane);
			boundPane = pane;
		}
		return pane;
	}

	function makeEl(tag, cls) {
		const node = document.createElement(tag);
		if (cls) node.className = cls;
		return node;
	}

	/** 完成提醒卡与错误提醒卡共用的「移入历史」按钮（R-01-002/AC-10，C-040、C-102）：默认隐藏，
	 *  仅这两类卡显示；文案本身即可访问名称；点击与键盘激活均不得触发卡片跳转（激活锚点在渲染期绑定）。 */
	function makeConfirmButton() {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "dap-confirm";
		button.hidden = true;
		button.textContent = "移入历史";
		return button;
	}

	/** 紧凑档完成提醒卡的 ✓ 确认按钮（R-01-021/AC-02、R-01-002/AC-10，C-105）：图标形态
	 *  挂可访问名称「移入历史」（标示「我已看完了，不再需要看到它」的确认语义）；显隐由
	 *  渲染层每帧按档位与 waitClass 双条件赋值；点击与键盘激活均不得触发卡片跳转。 */
	function makeConfirmIconButton() {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "dap-confirm-icon";
		button.hidden = true;
		button.setAttribute("aria-label", "移入历史");
		button.append(createCapsuleIcon("done"));
		return button;
	}

	/** 紧凑档标题行内嵌的工作区名胶囊（R-01-021/AC-10）：同一徽标结构的无图标形态
	 *  （R-01-003/AC-06 紧凑例外）——同名 .dap-workspace 复用几何与槽位着色，仅名称
	 *  文本段；着色与名称由 renderCardInto 对全部胶囊节点双写，可见性交由 CSS 门控。 */
	function makeWorkspacePill() {
		const pill = makeEl("div", "dap-workspace");
		pill.append(makeEl("span", "dap-workspace-text"));
		return pill;
	}

	/** 将结构化提问预览写成原生列表元素；动态文本只经 textContent 写入（R-01-002/AC-09）。 */
	function renderQuestionPreview(note, preview) {
		const items = Array.isArray(preview?.items)
			? preview.items.filter((item) => Number.isInteger(item?.index) && item.index > 0 && typeof item.text === "string" && item.text !== "")
			: [];
		if (items.length === 0) return false;
		const ordered = items.length > 1;
		const list = makeEl(ordered ? "ol" : "ul", "dap-question-list");
		for (const item of items) {
			const itemEl = document.createElement("li");
			if (ordered) itemEl.value = item.index;
			itemEl.textContent = item.text;
			list.append(itemEl);
		}
		if (preview.omitted === true) {
			const omitted = makeEl("li", "dap-question-ellipsis");
			omitted.textContent = "…";
			list.append(omitted);
		}
		note.replaceChildren(list);
		return true;
	}

	/** 陈旧等待卡骨架就地迁移（C-043 热装兼容）：旧版末行为「正文行 + 行尾类型徽标」单行，
	 *  新版为「胶囊行 + 正文行」两段——把旧 noteRow 移入新的 .dap-foot 包裹并去掉行尾徽标，
	 *  confirm 按钮节点复用（已绑定的 ack 监听不丢）。 */
	function migrateAwaitingFoot(el) {
		const noteRow = el.querySelector(".dap-note-row");
		if (noteRow === null) return;
		noteRow.querySelector(".dap-badge")?.remove();
		const capsule = makeEl("div", "dap-capsule");
		capsule.append(makeEl("span", "dap-capsule-icon"), makeEl("span", "dap-capsule-text"));
		// 与新版骨架同形：胶囊行含类型胶囊与状态年龄段（R-01-002/AC-14）。
		const awaitHead = makeEl("div", "dap-await-head");
		awaitHead.append(capsule, makeEl("span", "dap-await-age"));
		const foot = makeEl("div", "dap-foot");
		noteRow.replaceWith(foot);
		foot.append(awaitHead, noteRow);
	}

	/** 进度行骨架（运行卡与子代理卡共用，R-01-009/AC-06、AC-14）：可伸缩轨道 + 固定宽百分比。 */
	function makeProgressRow() {
		const track = makeEl("div", "dap-track");
		track.append(makeEl("div", "dap-fill"));
		const progressRow = makeEl("div", "dap-progress");
		progressRow.append(track, makeEl("span", "dap-pct"));
		return progressRow;
	}

	/** 统计行骨架：左列 token/速率/命中率（超长省略号截断），时长固定最右（R-01-009/AC-05）。 */
	function makeStatsRow() {
		const statsRow = makeEl("div", "dap-token-stats");
		statsRow.append(makeEl("span", "dap-token-main"), makeEl("span", "dap-token-time"));
		statsRow.hidden = true;
		return statsRow;
	}

	/** 静态骨架卡片；动态文本一律走 textContent，规避 HTML 注入。 */
	function cardChildren(kind) {
		const head = makeEl("div", "dap-card-head");
		const workspace = makeEl("div", "dap-workspace");
		const workspaceIcon = makeEl("span", "dap-workspace-icon");
		workspaceIcon.append(createWorkspaceFolderIcon());
		workspace.append(workspaceIcon, makeEl("span", "dap-workspace-text"));
		const model = makeEl("div", "dap-model");
		head.append(workspace, model);
		if (kind === "subagent") {
			const row = makeEl("div", "dap-row");
			// 模型名与标题同行右对齐（东家反馈）：子代理卡无工作区徽标与累计时长，
			// 标题行右侧即模型位；空值时区域隐藏不占位（R-01-012/AC-17、AC-18）。
			row.append(makeEl("span", "dap-dot"), makeEl("span", "dap-title"), model, makeEl("span", "dap-total-time"));
			// 运行中子代理卡与主会话运行卡同构的进度行与统计行（R-01-009/AC-14）；
			// 非运行时进度行隐藏、统计行冻结（R-01-009/AC-15）。
			const progressRow = makeProgressRow();
			progressRow.hidden = true;
			return [row, makeEl("div", "dap-subtrace"), progressRow, makeStatsRow()];
		}
		if (kind === "recent") {
			const row = makeEl("div", "dap-row");
			// 行内工作区名胶囊（R-01-021/AC-10）：行尾耗时之前，仅紧凑档显示（CSS 门控）；
			// 固定宽行尾使会话标题起点在各卡间对齐（东家反馈，T-185）。
			row.append(makeEl("span", "dap-dot"), makeEl("span", "dap-title"), makeEl("span", "dap-jobs-chip"), makeWorkspacePill(), makeEl("span", "dap-total-time"));
			const userLine = makeEl("div", "dap-history-line");
			userLine.dataset.role = "user";
			const userIcon = makeEl("span", "dap-history-icon");
			userIcon.append(createUserIcon());
			const userLabel = makeEl("span", "dap-history-label");
			userLabel.textContent = "用户";
			userLine.append(userIcon, userLabel, makeEl("span", "dap-history-separator"), makeEl("span", "dap-history-text"));
			const agentLine = makeEl("div", "dap-history-line");
			agentLine.dataset.role = "agent";
			const agentIcon = makeEl("span", "dap-history-icon");
			agentIcon.append(createRobotIcon());
			const agentLabel = makeEl("span", "dap-history-label");
			agentLabel.textContent = "助手";
			agentLine.append(agentIcon, agentLabel, makeEl("span", "dap-history-separator"), makeEl("span", "dap-history-text"));
			return [head, row, userLine, agentLine, makeStatsRow(), makeEl("div", "dap-note")];
		}
		if (kind === "awaiting") {
			const row = makeEl("div", "dap-row");
			// 行内工作区名胶囊（R-01-021/AC-10）：行尾耗时之前，仅紧凑档显示（CSS 门控）；
			// 固定宽行尾使会话标题起点在各卡间对齐（东家反馈，T-185）。
			row.append(makeEl("span", "dap-dot"), makeEl("span", "dap-title"), makeEl("span", "dap-jobs-chip"), makeWorkspacePill(), makeEl("span", "dap-total-time"));
			// 紧凑档确认入口（R-01-021/AC-02，C-105）：✓ 图标按钮常驻标题行最右（工作区名
			// 胶囊之后），仅紧凑档显示，显隐由渲染层每帧赋值。
			row.append(makeConfirmIconButton());
			// 等待三类末行结构（R-01-002/AC-08、AC-09，C-043）：首行「类型胶囊」（圆底类型
			// 图标 + 类型文字），其下为正文行——阻塞/错误的说明文字，完成提醒的
			// 「继续对话，或移入历史」+ 行尾「移入历史」按钮。
			const capsule = makeEl("div", "dap-capsule");
			capsule.append(makeEl("span", "dap-capsule-icon"), makeEl("span", "dap-capsule-text"));
			// 正文行容器：正文文本 + 「移入历史」按钮（仅完成提醒卡显示，R-01-002/AC-10）。
			const noteRow = makeEl("div", "dap-note-row");
			noteRow.append(makeEl("div", "dap-note"), makeConfirmButton());
			const awaitHead = makeEl("div", "dap-await-head");
			// 状态年龄（R-01-002/AC-14）：进入状态时刻的裸相对时间，胶囊右侧静态显示。
			awaitHead.append(capsule, makeEl("span", "dap-await-age"));
			const foot = makeEl("div", "dap-foot");
			foot.append(awaitHead, noteRow);
			return [head, row, makeEl("div", "dap-trace"), makeStatsRow(), foot];
		}
		if (kind === "job") {
			// 后台任务子卡（R-01-023/AC-05）：行 1 = 状态点 + 工具名称 + 随时钟时长；
			// 行 2 = 任务内容原文（mono 省略 + tooltip）。仅完整档构建（R-01-023/AC-10、
			// R-01-025/AC-08，T-174）：低档位条目在渲染主循环即被剔除。
			const row = makeEl("div", "dap-row");
			row.append(makeEl("span", "dap-job-dot"), makeEl("span", "dap-job-kind"), makeEl("span", "dap-job-elapsed"));
			const content = makeEl("div", "dap-job-content");
			content.append(makeEl("span", "dap-job-label"));
			return [row, content];
		}
		const row = makeEl("div", "dap-row");
		// 行内工作区名胶囊（R-01-021/AC-10）：行尾耗时之前、后台任务数标注之后，仅紧凑档
		// 显示（CSS 门控）；固定宽行尾使会话标题起点在各卡间对齐（东家反馈，T-185）。
		row.append(makeEl("span", "dap-dot"), makeEl("span", "dap-title"), makeEl("span", "dap-jobs-chip"), makeWorkspacePill(), makeEl("span", "dap-total-time"));
		const progressRow = makeProgressRow();
		return [head, row, makeEl("div", "dap-trace"), progressRow, makeStatsRow()];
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

	/** 「回到顶部」按钮的向上箭头图标（canonical 图标集无现成箭头；
	 *  几何改编自 ISC 许可证的 Lucide arrow-up，归一到 14 盒——留白 24 盒由
	 *  R-01-012/AC-11 的机器人图标守卫全局禁用，与 C-021 同一来源声明）。 */
	function createTopIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			width: 14,
			height: 14,
			parts: [
				{ attrs: { d: "M7 12.5V2", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
				{ attrs: { d: "m2.5 6.5 4.5-4.5 4.5 4.5", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
			],
		});
	}

	/** 紧凑显示切换按钮的「多行收拢为单行」密度图标：上下两个指向中线的箭头夹一条
	 *  标题行横线，与「回到顶部」的单向箭头、标题行的收起方向图标均可区分
	 *  （canonical 图标集无现成字形，14 盒 stroke 风格与 createTopIcon 一致，R-01-021/AC-05）。 */
	function createDensityIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			width: 14,
			height: 14,
			parts: [
				{ attrs: { d: "m3.5 4.5 3.5-3.5 3.5 3.5", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
				{ attrs: { d: "M3 7h8", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
				{ attrs: { d: "m3.5 9.5 3.5 3.5 3.5-3.5", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
			],
		});
	}

	/** 面板位置切换图标（新增功能一）：外框 + 右侧竖分隔线，表达「面板停靠到右侧」；
	 *  与档位按钮同用 14px 字形盒，视觉强度一致。 */
	function createDockIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			width: 14,
			height: 14,
			parts: [
				{ attrs: { d: "M2.75 3h8.5a.75.75 0 0 1 .75.75v6.5a.75.75 0 0 1-.75.75h-8.5A.75.75 0 0 1 2 10.25v-6.5A.75.75 0 0 1 2.75 3Z", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
				{ attrs: { d: "M8.75 3.5v7", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
			],
		});
	}

	/** 面板设置图标：两条滑杆（线 + 圆形滑钮），与工具区既有图标同用 14px 字形盒。
	 *  早期版本用「三条全宽横线 + 三道竖划」表达三档滑杆，14px 下竖划与横线交叉成一团、
	 *  形似汉字（东家反馈「像乱码」）；改为两条滑杆 + 实心圆滑钮，小尺寸下轮廓干净。 */
	function createSettingsIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			width: 14,
			height: 14,
			parts: [
				{ attrs: { d: "M2.25 4.5h9.5", stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round" } },
				{ attrs: { d: "M2.25 9.5h9.5", stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round" } },
				{ tag: "circle", attrs: { cx: "5", cy: "4.5", r: "1.9", fill: "currentColor" } },
				{ tag: "circle", attrs: { cx: "9", cy: "9.5", r: "1.9", fill: "currentColor" } },
			],
		});
	}

	/** 弹窗关闭按钮图标：两条对角交叉线，14px 字形盒（与工具区图标同规格）。 */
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

	/** 窄条的「展开」方向图标：左侧竖杠 + 向右箭头指向竖杠，与标题行的收起提示镜像。
	 *  窄条上没有标题行，这个图标是「点这里能展开」的唯一视觉线索。 */
	function createExpandIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			width: 12,
			height: 12,
			parts: [
				{ attrs: { d: "M3 2.5v9", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
				{ attrs: { d: "M2.5 7H9", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
				{ attrs: { d: "M6.25 3.75 9.5 7l-3.25 3.25", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
			],
		});
	}

	/** 标题行的「收起」方向图标（R-01-011/AC-07）：左侧竖杠 + 向左箭头指向竖杠，
	 *  表达窗格收缩到左侧；随 .dap-collapse-hint 在标题行悬停/聚焦时显现。 */
	function createCollapseIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			width: 14,
			height: 14,
			parts: [
				{ attrs: { d: "M3 2.5v9", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
				{ attrs: { d: "M11.5 7H5", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
				{ attrs: { d: "M8.25 3.75 5 7l3.25 3.25", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" } },
			],
		});
	}

	/** 弹窗条目行尾的「前往」箭头（几何与 createExpandIcon 同源，归一到 14 盒）：
	 *  悬停/聚焦时才显现，提示该行可点击跳转。 */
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

	/** 标题行左侧独立区的仓库入口图标（R-01-022/AC-01，T-144）：GitHub Octicon `mark-github` 字形
	 *  （MIT 许可，Primer Octicons），与工具区既有图标同用 14px 字形盒。 */
	function createRepoIcon() {
		return createInlineIcon({
			viewBox: "0 0 16 16",
			width: 14,
			height: 14,
			parts: [
				{ attrs: { d: "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z", fill: "currentColor" } },
			],
		});
	}

	function createUserIcon() {
		return createInlineIcon({
			viewBox: "0 0 16 16",
			parts: [
				{ attrs: { d: "M11.0307 5.46369C11.0305 3.78995 9.6734 2.43357 7.99961 2.43357C6.32601 2.43379 4.96972 3.79009 4.96949 5.46369C4.96949 7.13748 6.32587 8.49455 7.99961 8.49477C9.67354 8.49477 11.0307 7.13762 11.0307 5.46369ZM12.3163 5.46369C12.3163 7.84777 10.3837 9.78042 7.99961 9.78042C5.61572 9.7802 3.68288 7.84763 3.68288 5.46369C3.6831 3.07993 5.61586 1.14718 7.99961 1.14695C10.3836 1.14695 12.3161 3.0798 12.3163 5.46369Z", fill: "currentColor" } },
				{ attrs: { d: "M8.00002 10.3316C11.7343 10.3316 14.1864 11.8997 15.0387 14.4445L14.4292 14.6483L13.8197 14.8531C13.1955 12.9893 11.3673 11.6182 8.00002 11.6182C4.63277 11.6182 2.80455 12.9893 2.18031 14.8531L1.5708 14.6483L0.961304 14.4445C1.81368 11.8997 4.26579 10.3316 8.00002 10.3316Z", fill: "currentColor" } },
			],
		});
	}

	/** 左边栏工作区行同款 canonical 文件夹图标（dsh-client-ui-primitives 的 IconFolderClose16），
	 *  置于工作区徽标文字前使归属一眼可辨（R-01-003/AC-06）。 */
	function createWorkspaceFolderIcon() {
		return createInlineIcon({
			viewBox: "0 0 16 16",
			parts: [
				{ attrs: { transform: "translate(1.5 2.429)", d: "M5.05582 0.518756L4.50669 0.86654L5.05582 0.518756ZM13 9.4837L13.65 9.4837L13.65 3.53962L13 3.53962L12.35 3.53962L12.35 9.4837L13 9.4837ZM11.3264 1.86603L11.3264 1.21603L6.52313 1.21603L6.52313 1.86603L6.52313 2.51603L11.3264 2.51603L11.3264 1.86603ZM5.58054 1.34727L6.12968 0.999489L5.60495 0.170972L5.05582 0.518756L4.50669 0.86654L5.03141 1.69506L5.58054 1.34727ZM4.11323 1.23058e-13L4.11323 -0.65L1.67359 -0.65L1.67359 5.00699e-14L1.67359 0.65L4.11323 0.65L4.11323 1.23058e-13ZM0 1.67359L-0.65 1.67359L-0.65 9.4837L0 9.4837L0.65 9.4837L0.65 1.67359L0 1.67359ZM11.3264 11.1573L11.3264 10.5073L1.67359 10.5073L1.67359 11.1573L1.67359 11.8073L11.3264 11.8073L11.3264 11.1573ZM0 9.4837L-0.65 9.4837C-0.65 10.767 0.390308 11.8073 1.67359 11.8073L1.67359 11.1573L1.67359 10.5073C1.10828 10.5073 0.65 10.049 0.65 9.4837L0 9.4837ZM1.67359 5.00699e-14L1.67359 -0.65C0.390307 -0.65 -0.65 0.390309 -0.65 1.67359L0 1.67359L0.65 1.67359C0.65 1.10828 1.10828 0.65 1.67359 0.65L1.67359 5.00699e-14ZM5.05582 0.518756L5.60495 0.170972C5.28121 -0.340193 4.71829 -0.65 4.11323 -0.65L4.11323 1.23058e-13L4.11323 0.65C4.27282 0.65 4.4213 0.731715 4.50669 0.86654L5.05582 0.518756ZM6.52313 1.86603L6.52313 1.21603C6.36354 1.21603 6.21507 1.13431 6.12968 0.999489L5.58054 1.34727L5.03141 1.69506C5.35515 2.20622 5.91808 2.51603 6.52313 2.51603L6.52313 1.86603ZM13 3.53962L13.65 3.53962C13.65 2.25634 12.6097 1.21603 11.3264 1.21603L11.3264 1.86603L11.3264 2.51603C11.8917 2.51603 12.35 2.97431 12.35 3.53962L13 3.53962ZM13 9.4837L12.35 9.4837C12.35 10.049 11.8917 10.5073 11.3264 10.5073L11.3264 11.1573L11.3264 11.8073C12.6097 11.8073 13.65 10.767 13.65 9.4837L13 9.4837Z", fill: "currentColor" } },
			],
		});
	}

	/** DSH canonical IconApiOutline14, used when the native row is unavailable/errored. */
	function createBashIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			parts: [
				{ attrs: { transform: "translate(0.6689 1.073)", d: "M11.4818 5.57813C11.4818 4.45301 11.4807 3.66237 11.4075 3.05908C11.3359 2.46953 11.2024 2.13852 10.9939 1.89441C10.9247 1.81341 10.8493 1.73801 10.7683 1.66882C10.5242 1.46033 10.1932 1.32686 9.60364 1.25525C9.00034 1.18198 8.20974 1.18091 7.0846 1.18091L5.57813 1.18091C4.45301 1.18091 3.66238 1.18198 3.05908 1.25525C2.46953 1.32686 2.13852 1.46033 1.89441 1.66882C1.81341 1.73801 1.73801 1.81341 1.66882 1.89441C1.46033 2.13852 1.32686 2.46953 1.25525 3.05908C1.18198 3.66238 1.18091 4.45301 1.18091 5.57813L1.18091 6.2771C1.18091 7.40218 1.18197 8.19288 1.25525 8.79614C1.32687 9.38553 1.46036 9.71674 1.66882 9.96082C1.73797 10.0417 1.81347 10.1173 1.89441 10.1864C2.13851 10.3948 2.46965 10.5275 3.05908 10.5991C3.66238 10.6724 4.45298 10.6735 5.57813 10.6735L7.0846 10.6735C8.20977 10.6735 9.00033 10.6724 9.60364 10.5991C10.1931 10.5275 10.5242 10.3948 10.7683 10.1864C10.8493 10.1173 10.9247 10.0417 10.9939 9.96082C11.2024 9.71674 11.3358 9.38553 11.4075 8.79614C11.4808 8.19288 11.4818 7.40218 11.4818 6.2771L11.4818 5.57813ZM12.6627 6.2771C12.6627 7.37222 12.6637 8.247 12.5798 8.93799C12.4942 9.64284 12.3133 10.2359 11.8928 10.7282C11.7834 10.8562 11.6637 10.9751 11.5356 11.0845C11.0434 11.5049 10.4511 11.6867 9.74634 11.7723C9.05525 11.8563 8.17999 11.8552 7.0846 11.8552L5.57813 11.8552C4.48273 11.8552 3.60747 11.8562 2.91638 11.7723C2.21157 11.6867 1.61933 11.5049 1.12708 11.0845C0.99901 10.975 0.879281 10.8562 0.769898 10.7282C0.349454 10.2359 0.168506 9.64284 0.0828864 8.93799C-0.00101964 8.247 4.88512e-7 7.37222 6.47206e-7 6.2771L6.47206e-7 5.57813C6.47206e-7 4.48273 -0.00106163 3.60747 0.0828864 2.91638C0.168502 2.21168 0.349594 1.61928 0.769898 1.12708C0.879302 0.998981 0.998981 0.879302 1.12708 0.769898C1.61928 0.349594 2.21168 0.168502 2.91638 0.0828864C3.60747 -0.00106163 4.48273 6.47206e-7 5.57813 6.47206e-7L7.0846 6.47206e-7C8.17999 6.47206e-7 9.05525 -0.00106163 9.74634 0.0828864C10.451 0.168505 11.0434 0.349587 11.5356 0.769898C11.6637 0.879302 11.7834 0.998981 11.8928 1.12708C12.3131 1.61928 12.4942 2.21169 12.5798 2.91638C12.6638 3.60747 12.6627 4.48273 12.6627 5.57813L12.6627 6.2771Z", fill: "currentColor" } },
				{ attrs: { transform: "translate(0.6689 1.073)", d: "M6.02607 5.50955L6.44306 5.9274L3.84284 8.52762L3.425 8.11063L3.00715 7.69278L4.77253 5.9274L3.00715 4.16202L3.84284 3.32633L6.02607 5.50955Z", fill: "currentColor" } },
				{ attrs: { transform: "translate(0.6689 1.073)", d: "M9.23789 7.35397L9.23789 8.53488L6.96238 8.53488L6.96238 7.35397L9.23789 7.35397Z", fill: "currentColor" } },
			],
		});
	}

	/** 以下 canonical 图标与主会话网页同源（dsh-client-ui-primitives 的 figma extract），
	 *  供非当前会话/无原生行时 fallback 使用，保证选中态切换不漂移（R-01-012/AC-03）。 */
	function createSearchIcon() {
		return createInlineIcon({
			viewBox: "0 0 16 16",
			parts: [
				{ attrs: { d: "M11.894845 6.647401C11.894845 3.725463 9.534486 1.356779 6.623219 1.35657C3.711786 1.35657 1.351635 3.725338 1.351635 6.647401C1.351843 9.569296 3.711911 11.938273 6.623219 11.938273C9.534361 11.938064 11.894637 9.569171 11.894845 6.647401ZM13.245462 6.647401C13.245254 10.317935 10.280401 13.293613 6.623219 13.293821C2.965871 13.293821 0.000204 10.31806 0 6.647401C0 2.976574 2.965746 0 6.623219 0C10.280526 0.000205 13.245462 2.9767 13.245462 6.647401Z", fill: "currentColor" } },
				{ attrs: { d: "M16.000417 15.041079L15.044449 16.000433L11.530434 12.473588L12.486298 11.514234L16.000417 15.041079Z", fill: "currentColor" } },
			],
		});
	}

	function createBrowseIcon() {
		return createInlineIcon({
			viewBox: "0 0 16 16",
			parts: [
				{ attrs: { d: "M11.2426 4.80473V6.10551H4.75819V4.80473H11.2426Z", fill: "currentColor" } },
				{ attrs: { d: "M9.40858 7.84478V9.14557H4.75819V7.84478H9.40858Z", fill: "currentColor" } },
				{ attrs: { d: "M9.23438 0.546389C10.1941 0.546389 10.9683 0.544914 11.5859 0.611819C12.2161 0.680096 12.7634 0.825745 13.2393 1.17139C13.5172 1.3733 13.7619 1.61812 13.9639 1.896C14.3096 2.37183 14.4551 2.91922 14.5234 3.54932C14.5903 4.16686 14.5889 4.94133 14.5889 5.90088V10.0981C14.5889 11.0576 14.5903 11.8321 14.5234 12.4497C14.4552 13.0798 14.3094 13.6272 13.9639 14.103C13.7619 14.381 13.5172 14.6257 13.2393 14.8276C12.7633 15.1734 12.2163 15.3189 11.5859 15.3872C10.9683 15.4541 10.1942 15.4536 9.23438 15.4536H6.76563C5.80591 15.4536 5.03168 15.4541 4.41407 15.3872C3.78385 15.3189 3.23665 15.1734 2.76074 14.8276C2.48291 14.6257 2.23802 14.3809 2.03614 14.103C1.69066 13.6272 1.54483 13.0798 1.47657 12.4497C1.40973 11.8321 1.41114 11.0576 1.41114 10.0981V5.90088C1.41113 4.94132 1.40966 4.16686 1.47657 3.54932C1.54488 2.91921 1.69042 2.37184 2.03614 1.896C2.2381 1.61807 2.4828 1.37333 2.76074 1.17139C3.23665 0.825682 3.78386 0.680109 4.41407 0.611819C5.03168 0.544905 5.80591 0.546389 6.76563 0.546389H9.23438ZM6.76563 1.896C5.77586 1.896 5.0876 1.89738 4.55957 1.95459C4.0443 2.01043 3.76214 2.11349 3.55469 2.26416C3.39135 2.38284 3.24761 2.52662 3.12891 2.68994C2.97821 2.89736 2.8752 3.17967 2.81934 3.69483C2.76214 4.22279 2.76075 4.91131 2.76074 5.90088V10.0981C2.76074 11.0876 2.76221 11.7762 2.81934 12.3042C2.87516 12.8194 2.97829 13.1026 3.12891 13.3101C3.24754 13.4733 3.39147 13.6172 3.55469 13.7358C3.76213 13.8865 4.04438 13.9896 4.55957 14.0454C5.0876 14.1026 5.77586 14.103 6.76563 14.103H9.23438C10.2242 14.103 10.9124 14.1026 11.4404 14.0454C11.9556 13.9896 12.2379 13.8865 12.4453 13.7358C12.6086 13.6172 12.7525 13.4733 12.8711 13.3101C13.0217 13.1026 13.1248 12.8195 13.1807 12.3042C13.2378 11.7762 13.2393 11.0876 13.2393 10.0981V5.90088C13.2393 4.91131 13.2379 4.22279 13.1807 3.69483C13.1248 3.17969 13.0218 2.89736 12.8711 2.68994C12.7524 2.52667 12.6086 2.38281 12.4453 2.26416C12.2379 2.11355 11.9556 2.01041 11.4404 1.95459C10.9124 1.8974 10.2241 1.896 9.23438 1.896H6.76563Z", fill: "currentColor" } },
			],
		});
	}

	function createEditIcon() {
		return createInlineIcon({
			viewBox: "0 0 16 16",
			parts: [
				{ attrs: { d: "M9.94076 1.34942C10.7047 0.90231 11.6503 0.902415 12.4143 1.34942C12.7061 1.52015 12.9688 1.79118 13.3104 2.13284C13.6521 2.47448 13.9231 2.73721 14.0939 3.02894C14.5408 3.79294 14.5409 4.73856 14.0939 5.50251C13.9231 5.79415 13.652 6.05704 13.3104 6.39861L6.65932 13.0497C6.28068 13.4284 6.00695 13.7108 5.66543 13.9097C5.32391 14.1085 4.94315 14.2074 4.42705 14.3498L3.24394 14.6761C2.77527 14.8054 2.34538 14.9262 2.00131 14.9684C1.65196 15.0112 1.17964 15.0013 0.810764 14.6325C0.441921 14.2637 0.432107 13.7913 0.47486 13.442C0.517035 13.0979 0.6379 12.668 0.767181 12.1993L1.09352 11.0162C1.23588 10.5001 1.33481 10.1193 1.5336 9.77784C1.7325 9.43632 2.0149 9.1626 2.39355 8.78395L9.04466 2.13284C9.38625 1.79126 9.64911 1.52016 9.94076 1.34942ZM15.5427 14.8398H7.55223L8.96707 13.425H15.5427V14.8398ZM3.39382 9.78422C2.965 10.213 2.84244 10.3436 2.75709 10.49C2.67183 10.6366 2.61862 10.8079 2.45733 11.3925L2.13099 12.5756C2.00183 13.0439 1.92194 13.3419 1.88863 13.5536C2.10041 13.5204 2.39872 13.4416 2.86764 13.3123L4.05075 12.9859C4.63544 12.8246 4.80669 12.7715 4.95323 12.6862C5.09968 12.6008 5.23022 12.4783 5.65905 12.0494L10.721 6.98644L8.45577 4.72121L3.39382 9.78422ZM11.7 2.57079C11.3774 2.38198 10.9777 2.38198 10.6551 2.57079C10.5602 2.62647 10.4487 2.72931 10.0449 3.13311L9.45604 3.72094L11.7213 5.98617L12.3102 5.39833C12.7139 4.99457 12.8168 4.88307 12.8725 4.78818C13.0613 4.46561 13.0612 4.06585 12.8725 3.74326C12.8169 3.64827 12.7146 3.53752 12.3102 3.13311C11.9057 2.72863 11.795 2.6264 11.7 2.57079Z", fill: "currentColor" } },
			],
		});
	}

	function createCodeIcon() {
		return createInlineIcon({
			viewBox: "0 0 16 16",
			parts: [
				{ attrs: { d: "M12.3368 1.53569L11.931 4.43172H14.8086V5.79673H11.7404L11.1962 9.67859H14.2839V11.0436H11.0056L10.4994 14.6529L9.14873 14.4643L9.62731 11.0436H5.75876L5.25252 14.6529L3.90186 14.4643L4.38043 11.0436H1.69141V9.67859H4.57104L5.11417 5.79673H2.21609V4.43172H5.30581L5.73724 1.34713L7.08995 1.53569L6.68414 4.43172H10.5527L10.9841 1.34713L12.3368 1.53569ZM5.94937 9.67859H9.81791L10.361 5.79673H6.49353L5.94937 9.67859Z", fill: "currentColor", "fill-rule": "evenodd", "clip-rule": "evenodd" } },
			],
		});
	}

	function createSparkleIcon() {
		return createInlineIcon({
			viewBox: "0 0 16 16",
			parts: [
				{ attrs: { d: "M6.1 3.1Q6.6 7.8 11.3 8.3Q6.6 8.8 6.1 13.5Q5.6 8.8 0.9 8.3Q5.6 7.8 6.1 3.1Z", fill: "currentColor" } },
				{ attrs: { d: "M11.9 1Q12.2 3.7 14.9 4Q12.2 4.3 11.9 7Q11.6 4.3 8.9 4Q11.6 3.7 11.9 1Z", fill: "currentColor" } },
				{ attrs: { d: "M12.5 9.4Q12.7 11.4 14.7 11.6Q12.7 11.8 12.5 13.8Q12.3 11.8 10.3 11.6Q12.3 11.4 12.5 9.4Z", fill: "currentColor" } },
			],
		});
	}

	/** agent 角色机器人图标（R-01-013/AC-08、R-01-012/AC-09）：canonical 图标集无现成机器人，
	 *  以 Lucide bot 图标几何（ISC 许可，来源声明见 LICENSE/README）为底改造，24 框描边风格：
	 *  去双耳、头顶单折线天线改为两条外撇斜短线（bilibili 小电视式）；viewBox 保持笔墨边界盒
	 * （1 3 22 18）——纵向墨迹 y4..21（短斜天线尖含描边触 y4），横向虽去耳收窄，保框使机身
	 *  显示尺度与其他 canonical 图标一致（R-01-012/AC-11），不因裁小框而变粗变大。
	 *  字形与其他时间线图标同用 12px 盒：13px 盒在 14px 图标盒内产生 0.5px 半像素居中偏移，
	 *  所有描边边缘落在物理像素之间被抗锯齿抹灰；stroke-width 2.2 使 12/22 缩放后渲染笔触
	 *  保持 1.2px，与 canonical 填充轮廓环（约 1px）视觉重量相当。 */
	function createRobotIcon() {
		const stroke = { fill: "none", stroke: "currentColor", "stroke-width": "2.2", "stroke-linecap": "round", "stroke-linejoin": "round" };
		return createInlineIcon({
			viewBox: "1 3 22 18",
			parts: [
				{ attrs: { d: "M10 8L7 5M14 8L17 5", ...stroke } },
				{ tag: "rect", attrs: { x: "4", y: "8", width: "16", height: "12", rx: "2", ...stroke } },
				{ attrs: { d: "M15 13v2M9 13v2", ...stroke } },
			],
		});
	}

	function createGlobeIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			parts: [
				{ attrs: { d: "M7.00018 0.353516C10.6708 0.353535 13.6468 3.32958 13.6469 7.00018C13.6468 10.6708 10.6708 13.6468 7.00018 13.6469C3.32957 13.6468 0.353535 10.6708 0.353516 7.00018C0.353535 3.32957 3.32957 0.353531 7.00018 0.353516ZM5.44643 7.59661C5.49463 8.97506 5.70762 10.191 6.02136 11.0793C6.20141 11.5891 6.40328 11.9585 6.59898 12.1889C6.79501 12.4196 6.93213 12.454 7.00018 12.454C7.06822 12.454 7.20533 12.4197 7.40138 12.1889C7.59708 11.9585 7.79895 11.589 7.979 11.0793C8.29274 10.191 8.50574 8.97506 8.55394 7.59661H5.44643ZM1.57861 7.59661C1.80785 9.70467 3.2386 11.4509 5.1715 12.1388C5.07135 11.9317 4.97972 11.7098 4.89746 11.477C4.53084 10.4391 4.30224 9.0828 4.25357 7.59661H1.57861ZM9.74679 7.59661C9.69813 9.0828 9.46952 10.4391 9.1029 11.477C9.0206 11.7099 8.92818 11.9316 8.82797 12.1388C10.7613 11.4511 12.1925 9.70496 12.4218 7.59661H9.74679ZM5.1706 1.8616C3.23814 2.54963 1.80876 4.29604 1.5795 6.40376H4.25357C4.30224 4.91756 4.53083 3.56129 4.89746 2.5234C4.97968 2.29066 5.07051 2.0686 5.1706 1.8616ZM7.00018 1.54637C6.93213 1.54638 6.79503 1.5807 6.59898 1.81145C6.40332 2.04177 6.20139 2.41058 6.02136 2.92012C5.70754 3.80851 5.49461 5.02499 5.44643 6.40376H8.55394C8.50575 5.025 8.29282 3.80851 7.979 2.92012C7.79898 2.41059 7.59705 2.04177 7.40138 1.81145C7.20531 1.58067 7.06823 1.54637 7.00018 1.54637ZM8.82887 1.8616C8.92902 2.0687 9.02064 2.29053 9.1029 2.5234C9.46953 3.56129 9.69812 4.91756 9.74679 6.40376H12.4209C12.1916 4.29575 10.7618 2.54943 8.82887 1.8616Z", fill: "currentColor", "fill-rule": "evenodd", "clip-rule": "evenodd" } },
			],
		});
	}

	function createThinkIcon() {
		return createInlineIcon({
			viewBox: "0 0 14 14",
			parts: [
				{ attrs: { d: "M7.06431 5.93342C7.68763 5.93342 8.19307 6.43904 8.19322 7.06233C8.19322 7.68573 7.68772 8.19123 7.06431 8.19123C6.44099 8.19113 5.9354 7.68567 5.9354 7.06233C5.93555 6.43911 6.44108 5.93353 7.06431 5.93342Z", fill: "currentColor" } },
				{ attrs: { d: "M8.6815 0.963693C10.1169 0.447019 11.6266 0.374829 12.5633 1.31135C13.5 2.24805 13.4277 3.75776 12.911 5.19319C12.7126 5.74431 12.4386 6.31796 12.0965 6.89729C12.4969 7.54638 12.8141 8.19018 13.036 8.80647C13.5527 10.2419 13.6251 11.7516 12.6883 12.6883C11.7516 13.625 10.242 13.5527 8.8065 13.036C8.19022 12.8141 7.54641 12.4969 6.89732 12.0965C6.31797 12.4386 5.74435 12.7125 5.19322 12.911C3.75777 13.4276 2.2481 13.5 1.31138 12.5633C0.374859 11.6266 0.447049 10.1168 0.963724 8.68147C1.17185 8.10338 1.46321 7.50063 1.82896 6.8924C1.52182 6.35711 1.27235 5.82825 1.08872 5.31819C0.572068 3.88278 0.499714 2.37306 1.43638 1.43635C2.37308 0.499655 3.8828 0.572044 5.31822 1.08869C5.82828 1.27232 6.35715 1.5218 6.89243 1.82893C7.50066 1.46318 8.10341 1.17181 8.6815 0.963693ZM11.3573 8.01154C10.9083 8.62253 10.3901 9.22873 9.80943 9.8094C9.22877 10.3901 8.62255 10.9083 8.01158 11.3572C8.4257 11.5841 8.8287 11.7688 9.21275 11.9071C10.5456 12.3868 11.4246 12.2547 11.8397 11.8397C12.2548 11.4246 12.3869 10.5456 11.9071 9.21272C11.7688 8.82866 11.5841 8.42568 11.3573 8.01154ZM2.56529 8.02912C2.37344 8.39322 2.21495 8.74796 2.09263 9.08772C1.61291 10.4204 1.74512 11.2995 2.16001 11.7147C2.57505 12.1297 3.45415 12.2618 4.78697 11.7821C5.11057 11.6656 5.44786 11.5164 5.7938 11.3367C5.249 10.9223 4.70922 10.4533 4.19029 9.9344C3.57578 9.31987 3.03169 8.67633 2.56529 8.02912ZM6.90708 3.2469C6.24065 3.70479 5.5646 4.26321 4.91392 4.91389C4.26325 5.56456 3.70482 6.24063 3.24693 6.90705C3.72674 7.63325 4.32777 8.37459 5.03892 9.08576C5.64943 9.69627 6.28183 10.2265 6.90806 10.6678C7.59368 10.2025 8.2908 9.63076 8.96079 8.96076C9.6308 8.29075 10.2025 7.59366 10.6678 6.90803C10.2265 6.2818 9.69631 5.6494 9.08579 5.03889C8.37462 4.32773 7.63328 3.72672 6.90708 3.2469ZM11.7147 2.15998C11.2996 1.74509 10.4204 1.61288 9.08775 2.0926C8.74835 2.21479 8.39382 2.37271 8.03013 2.56428C8.67728 3.03065 9.31995 3.5758 9.93443 4.19026C10.4534 4.7092 10.9223 5.24896 11.3368 5.79377C11.5164 5.44785 11.6656 5.11052 11.7821 4.78694C12.2618 3.45416 12.1297 2.57502 11.7147 2.15998ZM4.91197 2.2176C3.57922 1.73788 2.70004 1.86995 2.28501 2.28498C1.87001 2.70003 1.73791 3.5792 2.21763 4.91194C2.31709 5.18822 2.44112 5.47427 2.58677 5.7674C3.01931 5.1887 3.51474 4.6158 4.06529 4.06526C4.61584 3.5147 5.18872 3.01928 5.76743 2.58674C5.47431 2.4411 5.18824 2.31706 4.91197 2.2176Z", fill: "currentColor", "fill-rule": "evenodd", "clip-rule": "evenodd" } },
			],
		});
	}

	/* 胶囊类型种类（R-01-002/AC-01、AC-02、AC-09、AC-13，C-043、C-064）：阻塞待确认/待审查/提问、
	 * 完成提醒（对勾）与错误提醒（感叹号）；未知种类不给图标（不冒充已知类型）。 */
	const CAPSULE_ICON_KINDS = new Set(["approval", "plan-review", "question", "done", "error"]);

	/** 阻塞等待徽标类型图标（R-01-002/AC-01、AC-02）：通用几何自绘（对勾/文档/问号气泡），
	 *  stroke 风格与机器人图标一致；16 框、12px 字形盒，与卡片其它图标尺度对齐。 */
	function createPendingIcon(kind) {
		const stroke = { fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" };
		if (kind === "approval")
			return createInlineIcon({
				viewBox: "0 0 16 16",
				parts: [{ attrs: { d: "M3.5 8.8L6.8 12.1L12.6 4.3", ...stroke } }],
			});
		if (kind === "plan-review")
			return createInlineIcon({
				viewBox: "0 0 16 16",
				parts: [
					{ tag: "rect", attrs: { x: "4", y: "2.5", width: "8", height: "11", rx: "1.5", ...stroke } },
					{ attrs: { d: "M6.3 6.5h3.4M6.3 9.2h3.4", ...stroke } },
				],
			});
		// question：问号气泡（圆 + 问号钩 + 圆点）。
		return createInlineIcon({
			viewBox: "0 0 16 16",
			parts: [
				{ tag: "circle", attrs: { cx: "8", cy: "8", r: "5.9", ...stroke } },
				{ attrs: { d: "M6.6 6.1c.25-1.05 1.05-1.65 1.95-1.65 1.05 0 1.85.7 1.85 1.65 0 1.25-1.25 1.55-1.85 2.3v.35", ...stroke } },
				{ attrs: { d: "M8.55 11.4v.5", ...stroke } },
			],
		});
	}

	/** 等待卡类型胶囊图标（R-01-002/AC-09、AC-13，C-043）：done 复用对勾几何（与待确认同形、
	 *  靠胶囊与卡面颜色区分成功/确认语义），error 为感叹号气泡（圆 + 感叹号钩 + 圆点）；
	 *  其余走阻塞等待图标。 */
	function createCapsuleIcon(kind) {
		const stroke = { fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" };
		if (kind === "done")
			return createInlineIcon({
				viewBox: "0 0 16 16",
				parts: [{ attrs: { d: "M3.5 8.8L6.8 12.1L12.6 4.3", ...stroke } }],
			});
		if (kind === "error")
			return createInlineIcon({
				viewBox: "0 0 16 16",
				parts: [
					{ tag: "circle", attrs: { cx: "8", cy: "8", r: "5.9", ...stroke } },
					{ attrs: { d: "M8 5.2v3.5", ...stroke } },
					{ attrs: { d: "M8 11.4v.5", ...stroke } },
				],
			});
		return createPendingIcon(kind);
	}

	/** fallback 图标分类：先按 toolName 镜像原生 classifyTool 与行级覆盖（web_search 用地球、
	 *  cordis 插件动作用 sparkle），未知工具按 view.kind 语义兜底，再兜底原生 others 的 sparkle。 */
	const TOOL_ICON_FACTORIES = {
		bash: createBashIcon,
		pwsh: createBashIcon,
		read: createBrowseIcon,
		web_fetch: createBrowseIcon,
		cordis_package_inspect: createBrowseIcon,
		cordis_runtime_inspect: createBrowseIcon,
		web_search: createGlobeIcon,
		grep: createSearchIcon,
		glob: createSearchIcon,
		write: createEditIcon,
		edit: createEditIcon,
		run_code: createCodeIcon,
		cordis_run: createSparkleIcon,
		cordis_stop: createSparkleIcon,
		cordis_undefine: createSparkleIcon,
	};
	const KIND_ICON_FACTORIES = {
		read: createBrowseIcon,
		fetch: createBrowseIcon,
		search: createSearchIcon,
		bash: createBashIcon,
		execute: createBashIcon,
		edit: createEditIcon,
		write: createEditIcon,
		code: createCodeIcon,
	};
	function fallbackTraceIcon(item) {
		// 折叠组行（R-01-017）：think 组用思考图标、context 组用浏览图标；tool 组按末位工具成员 icon 兜底。
		// 折叠组行（R-01-017）：think 组用思考图标、context 组用浏览图标；
		// tool 组统一 DSH canonical IconApiOutline14（createBashIcon），与 auto-collapse 工具 chip 同源（C-016）。
		if (item.fold === true) {
			if (item.kind === "assistant") return createThinkIcon();
			if (item.kind === "context") return createBrowseIcon();
			return createBashIcon();
		}

		if (item.kind === "user") return createUserIcon();
		// 与 core 思考语义判定同源的 truthy 谓词：detail（reasoning）存在即思考行，否则正文行。
		if (item.kind === "assistant") return item.detail ? createThinkIcon() : createRobotIcon();
		if (item.kind === "context") return createBrowseIcon();
		return (TOOL_ICON_FACTORIES[item.toolName] ?? KIND_ICON_FACTORIES[item.icon] ?? createSparkleIcon)();
	}


	/**
	 * 更新 trace 容器。运行中的同一节点只更新文字，复用 DOM 保持脉冲动画连续；
	 * 节点身份或数量变化时才重建（R-02-003/AC-01）。
	 */
	function renderTrace(container, items, { lastOnly = false } = {}) {
		const list = Array.isArray(items) ? items : [];
		const sources = lastOnly ? (list.length === 0 ? [] : [list[list.length - 1]]) : list;
		const valid = sources.filter((item) => item !== null && typeof item === "object");
		const existing = Array.from(container.children);
		const stable =
			existing.length === valid.length &&
			existing.every((line, index) => line.dataset.traceKey === String(valid[index].id ?? index));
		const lines = stable ? existing : [];
		if (!stable) container.replaceChildren();
		for (let index = 0; index < valid.length; index += 1) {
			const item = valid[index];
			const key = String(item.id ?? index);
			const line = lines[index] ?? makeEl("div", "dap-trace-item");
			line.dataset.traceKey = key;
			// 核心派生状态直接上卡：显示行全部由核心折叠派生，无原生 data-state 合并维度。
			line.dataset.status = item.status ?? "running";
			// data-icon 供 CSS 区分呈现：机器人正文行单设 "robot"（思考组/思考行 icon 同为 "assistant" 但渲染
			// 思考图标，不用机器人圆底；图标圆底仅限用户指令行与助手正文行）。
			line.dataset.icon =
				item.kind === "assistant" && item.fold !== true && !item.detail
					? "robot"
					: typeof item.icon === "string" ? item.icon : "other";
			// 活动流式更新只改文本，保留命中节点；按下/抬起之间替换子节点会让浏览器取消 click。
			let main = line.querySelector(".dap-trace-main");
			if (main === null) {
				main = makeEl("span", "dap-trace-main");
				line.append(main);
			}
			const labelText = item.label || "";
			// context 项的 text 是注入内容原文，不是摘要，禁止兜底上卡。
			const summaryText = item.summary || item.detail || (item.kind === "context" ? "" : item.text) || "";
			const structure = [
				"dap-trace-icon",
				labelText ? "dap-trace-label" : null,
				labelText && summaryText ? "dap-trace-separator" : null,
				summaryText ? "dap-trace-summary" : null,
			].filter(Boolean);
			const currentStructure = [...main.children].map((child) => child.className);
			const iconKey = JSON.stringify([item.kind ?? "", item.icon ?? "", item.toolName ?? "", item.label ?? "", line.dataset.status]);
			const paintIcon = (host) => {
				host.replaceChildren();
				host.append(fallbackTraceIcon(item));
				host.dataset.iconKey = iconKey;
			};
			let iconHost = main.querySelector(".dap-trace-icon");
			if (currentStructure.join("\0") !== structure.join("\0")) {
				main.replaceChildren();
				iconHost = makeEl("span", "dap-trace-icon");
				main.append(iconHost);
				if (labelText) main.append(makeEl("span", "dap-trace-label"));
				if (labelText && summaryText) main.append(makeEl("span", "dap-trace-separator"));
				if (summaryText) main.append(makeEl("span", "dap-trace-summary"));
			}
			if (iconHost !== null && iconHost.dataset.iconKey !== iconKey) paintIcon(iconHost);
			const label = main.querySelector(".dap-trace-label");
			if (label !== null) label.textContent = labelText;
			const separator = main.querySelector(".dap-trace-separator");
			if (separator !== null) separator.setAttribute("aria-hidden", "true");
			const summary = main.querySelector(".dap-trace-summary");
			if (summary !== null) {
				// 镜像原生 ReasoningRow follow-end：running 摘要视口钉行尾跟随流式输出，
				// 否则回行首；仅在文本或跟随态变化时读写 scrollLeft（scrollWidth 读取触发布局）。
				const follow = line.dataset.status === "running" ? "end" : "start";
				if (summary.textContent !== summaryText || summary.dataset.follow !== follow) {
					summary.textContent = summaryText;
					summary.dataset.follow = follow;
					summary.scrollLeft = follow === "end" ? summary.scrollWidth : 0;
				}
			}
			const statusLabels = { running: "进行中", done: "已完成", ok: "已完成", error: "失败", stopped: "已停止" };
			line.setAttribute("aria-label", [labelText, summaryText, statusLabels[line.dataset.status] ?? line.dataset.status].filter(Boolean).join(" · "));
			if (!stable) container.append(line);
		}
	}

	/** 字段写回：离开加载态时无条件写回（spinner 无文本，相等守卫会漏清空值）；
	 *  否则只在文本变化时写入（保持 DOM 去重语义）。 */
	function restoreTextField(el, text) {
		if (el.dataset.loading === "true") {
			delete el.dataset.loading;
			el.textContent = text;
		} else if (el.textContent !== text) {
			el.textContent = text;
		}
	}

	/** 标题行累计运行时长写入（R-01-020/AC-01、AC-06）：有数据才显示，无数据（含
	 *  子代理卡）隐藏节点，不以 0 冒充。事件帧（renderCardInto）与 1Hz 时钟帧
	 *  （tickEntryClock，T-189）共用同一守卫式写入点。 */
	function setTotalTimeText(el, entry) {
		const totalTime = el.querySelector(".dap-total-time");
		if (totalTime === null) return;
		const totalText = Number.isFinite(entry.totalBusyMs) && entry.totalBusyMs >= 0 ? fmtElapsedMs(entry.totalBusyMs) : "";
		if (totalTime.textContent !== totalText) totalTime.textContent = totalText;
		const totalHidden = totalText === "";
		if (totalTime.hidden !== totalHidden) totalTime.hidden = totalHidden;
	}

	/** job 子卡时长写入（R-01-023/AC-05）：任务起点有效时按起点重算随钟时长，无效
	 *  时清空（不残留上一任务的时长）。事件帧（renderJobCardInto）与 1Hz 时钟帧
	 *  （tickEntryClock，T-189）共用同一守卫式写入点；now 参数化供时钟帧统一时钟源。 */
	function setJobElapsedText(el, entry, now = Date.now()) {
		const elapsed = el.querySelector(".dap-job-elapsed");
		if (elapsed === null) return;
		const elapsedText =
			Number.isFinite(entry.jobStartedAt) && entry.jobStartedAt > 0
				? fmtElapsedMs(Math.max(0, now - entry.jobStartedAt))
				: "";
		if (elapsed.textContent !== elapsedText) elapsed.textContent = elapsedText;
	}

	/** 进度行写入（运行卡与子代理卡共用，R-01-009/AC-06、AC-14）：百分比与填充宽度，
	 *  未变化跳过 DOM 写。百分比同样写前比对——1Hz 时钟帧（T-189）复用本函数补写，
	 *  同值写入会替换文本节点并触发无谓的 characterData 变更（background-jobs 静默
	 *  观测窗把文本变更计为逐秒重绘）。 */
	function renderProgressRow(el, progress) {
		const pct = el.querySelector(".dap-pct");
		if (pct !== null) {
			const pctText = `${Math.round(progress ?? 0)}%`;
			if (pct.textContent !== pctText) pct.textContent = pctText;
		}
		const fill = el.querySelector(".dap-fill");
		if (fill !== null) {
			const width = `${Math.min(100, Math.max(0, progress ?? 0))}%`;
			if (fill.style.width !== width) fill.style.width = width;
		}
	}

	/** 最近回合耗时 memo（等待卡与暂停子代理卡共用，R-01-009/AC-12、AC-15）：history 引用
	 *  不变即命中缓存。busy 口径（起止差值扣除回合内阻塞等待），与标题行总耗时同口径，
	 *  保证恒不大于累计值（R-01-020）。 */
	function memoTurnDuration(detail) {
		const history = detail.history ?? null;
		if (detail.memoTurnDurationHistoryOf !== history) {
			detail.memoTurnDurationHistoryOf = history;
			detail.memoTurnDuration = lastTurnDuration({ history });
		}
		return detail.memoTurnDuration ?? null;
	}

	/** 统计行渲染：运行卡、等待卡与最近卡写入速率、token 与耗时，旧骨架缺节点时就地补齐。 */
	function renderTokenStats(el, entry) {
		let stats = el.querySelector(".dap-token-stats");
		if (stats === null) {
			stats = makeEl("div", "dap-token-stats");
			stats.append(makeEl("span", "dap-token-main"), makeEl("span", "dap-token-time"));
			stats.hidden = true;
			const foot = entry.kind === "awaiting" ? el.querySelector(".dap-foot") : null;
			if (foot !== null) el.insertBefore(stats, foot);
			else el.append(stats);
		} else if (entry.kind === "awaiting") {
			const foot = el.querySelector(".dap-foot");
			if (foot !== null && stats.nextElementSibling !== foot) el.insertBefore(stats, foot);
		}
		let mainTextEl = stats.querySelector(".dap-token-main");
		let timeEl = stats.querySelector(".dap-token-time");
		if (mainTextEl === null || timeEl === null) {
			mainTextEl = makeEl("span", "dap-token-main");
			timeEl = makeEl("span", "dap-token-time");
			stats.replaceChildren(mainTextEl, timeEl);
		}
		const parts = [];
		if (Number.isFinite(entry.rateTokS) && entry.rateTokS > 0) parts.push(`${Math.round(entry.rateTokS)} tok/s`);
		if (Number.isFinite(entry.cacheHitPct)) parts.push(`缓存 ${entry.cacheHitPct}%`);
		if (Number.isFinite(entry.inputTokens) && entry.inputTokens >= 0) parts.push(`输入 ${fmtTokens(entry.inputTokens) ?? entry.inputTokens}`);
		if (Number.isFinite(entry.outputTokens) && entry.outputTokens >= 0) parts.push(`输出 ${fmtTokens(entry.outputTokens) ?? entry.outputTokens}`);
		const mainText = parts.join(" · ");
		const timeText = Number.isFinite(entry.elapsedMs) && entry.elapsedMs >= 0 ? fmtElapsedMs(entry.elapsedMs) : "";
		if (mainTextEl.textContent !== mainText) mainTextEl.textContent = mainText;
		if (timeEl.textContent !== timeText) timeEl.textContent = timeText;
		const statsHidden = mainText === "" && timeText === "";
		if (stats.hidden !== statsHidden) stats.hidden = statsHidden;
	}

	/** 旧热装等待骨架清理：耗时已迁回统计行，去掉胶囊同行残留的时长节点。 */
	function removeAwaitingHeadDuration(el) {
		el.querySelector(".dap-await-head .dap-token-time")?.remove();
	}

	/** 时间线区加载指示：数据在途且尚无工作项时显示活动图标行（R-01-014/AC-02）。 */
	function renderTraceLoading(container) {
		if (container.dataset.loading === "true") return;
		container.dataset.loading = "true";
		const row = makeEl("div", "dap-trace-item");
		row.dataset.status = "running";
		const main = makeEl("span", "dap-trace-main");
		const summary = makeEl("span", "dap-trace-summary");
		summary.textContent = "加载中…";
		main.append(makeEl("span", "dap-spinner"), summary);
		row.append(main);
		container.replaceChildren(row);
	}

	/** 时间线区统一渲染：在途且无工作项时显示加载行，否则渲染工作项时间线。 */
	function renderTimelineArea(container, entry, { lastOnly = false } = {}) {
		if (entry.loadingTimeline === true && entry.timeline.length === 0) {
			renderTraceLoading(container);
			return;
		}
		if (container.dataset.loading === "true") delete container.dataset.loading;
		renderTrace(container, entry.timeline, { lastOnly });
	}

	/** 后台任务状态的两字中文短语（R-01-023 呈现）：与原生 ui-jobs 状态词同口径。 */
	const JOB_STATUS_LABELS = { running: "运行中", stopping: "停止中", completed: "已完成", killed: "已终止", failed: "失败" };

	/** 后台任务数量注与闪烁门控（R-01-023/AC-01、AC-11）：标题行内 `后台 ×N` 小注；任务本体
	 *  以 job 子卡呈现（R-01-023），本注只承载数量语义，无 liveJobs 时隐藏节点。闪烁三态
	 *  由 core 纯函数 jobsChipState 单点判定，闪烁态写卡根 data-jobs-blink 属性，CSS 动画
	 *  承载呈现、不引入 JS 周期性工作（R-01-025/AC-08）。
	 *  陈旧骨架补建（C-043 热装惯例）：热装新版本后既有等待/历史卡骨架没有数量注节点，
	 *  就地插入标题行，避免必须重建骨架才出现标注。 */
	function renderJobsChip(el, entry) {
		let chip = el.querySelector(".dap-jobs-chip");
		if (chip === null) {
			const row = el.querySelector(".dap-row");
			if (row === null) return;
			chip = makeEl("span", "dap-jobs-chip");
			const pill = row.querySelector(".dap-workspace");
			if (pill !== null) pill.insertAdjacentElement("beforebegin", chip);
			else row.append(chip);
		}
		const { text, hidden } = jobsChipState(entry);
		if (chip.textContent !== text) chip.textContent = text;
		if (chip.hidden !== hidden) chip.hidden = hidden;
	}

	/** 数量注与闪烁门控单点写入（R-01-023/AC-01、AC-11）：运行、等待与最近历史三类卡片共用，
	 *  避免各分支各写一遍。闪烁态取 jobsChipState 的判定结果写入卡根 data-jobs-blink，CSS
	 *  据卡根门控数量注脉冲与圆点停闪；按变化写入避免每帧 DOM 属性写。 */
	function applyJobsChip(el, entry) {
		renderJobsChip(el, entry);
		const blink = String(jobsChipState(entry).blinking);
		if (el.dataset.jobsBlink !== blink) el.dataset.jobsBlink = blink;
	}

	/** 后台任务子卡渲染（R-01-023/AC-01、AC-05）：状态点着色、标题与随时钟推进的
	 *  已运行时长。任务消失由条目派生侧收卡（随 liveJobs 清空整个条目消失），
	 *  此处只呈现当帧状态。 */
	function renderJobCardInto(el, entry) {
		const dot = el.querySelector(".dap-job-dot");
		if (dot !== null && dot.dataset.status !== entry.jobStatus) dot.dataset.status = entry.jobStatus;
		// 工具名称（R-01-023/AC-05）：核心友好映射；不可得时隐藏文本段，仅保留状态点与时长。
		const kindEl = el.querySelector(".dap-job-kind");
		if (kindEl !== null) {
			const kindText = jobKindLabel(entry.jobKind);
			if (kindEl.textContent !== kindText) kindEl.textContent = kindText;
			const kindHidden = kindText === "";
			if (kindEl.hidden !== kindHidden) kindEl.hidden = kindHidden;
		}
		// 任务内容行（R-01-023/AC-05、AC-06）：mono 原文单行省略，完整原文以原生 tooltip
		// 显示（tooltip 归内容行）；内容不可得时整行隐藏，不补空白或占位。
		const contentRow = el.querySelector(".dap-job-content");
		const labelText = String(entry.title ?? "");
		if (contentRow !== null) {
			const contentHidden = labelText === "";
			if (contentRow.hidden !== contentHidden) contentRow.hidden = contentHidden;
			if (!contentHidden) {
				const label = contentRow.querySelector(".dap-job-label");
				if (label !== null) {
					if (label.textContent !== labelText) label.textContent = labelText;
					if (label.title !== labelText) label.title = labelText;
				}
			}
		}
		setJobElapsedText(el, entry);
	}

	function renderCardInto(el, entry, colorByWorkspace) {
		// 行内工作区名胶囊陈旧骨架就地补建（R-01-021/AC-10，同确认按钮补建惯例）：
		// 三态卡（running/awaiting/recent）标题行在行尾耗时之前补建（T-185 行尾语义）；
		// subagent 卡无工作区归属承诺（R-01-012/AC-17、AC-18）、job 卡仅完整档构建，均不补。
		const headRow = el.querySelector(".dap-row");
		if (headRow !== null && (entry.kind === "running" || entry.kind === "awaiting" || entry.kind === "recent")) {
			if (headRow.querySelector(":scope > .dap-workspace") === null
				&& headRow.querySelector(":scope > .dap-dot") !== null) {
				const total = headRow.querySelector(":scope > .dap-total-time");
				const pill = makeWorkspacePill();
				if (total !== null) total.before(pill);
				else headRow.append(pill);
			}
		}
		const workspaceLabels = el.querySelectorAll(".dap-workspace");
		for (const workspaceLabel of workspaceLabels) {
			const workspaceText = workspaceLabel.querySelector(".dap-workspace-text");
			const color = colorByWorkspace.get(entry.workspaceKey);
			const foreground = color?.foreground;
			const background = color?.background;
			const colorVariables = {
				"--dap-workspace-hue": foreground?.hue,
				"--dap-workspace-dark-l": foreground?.darkL,
				"--dap-workspace-dark-c": foreground?.darkC,
				"--dap-workspace-light-l": foreground?.lightL,
				"--dap-workspace-light-c": foreground?.lightC,
				"--dap-workspace-bg-dark-l": background?.dark?.l,
				"--dap-workspace-bg-dark-c": background?.dark?.c,
				"--dap-workspace-bg-dark-mix": background?.dark?.mix,
				"--dap-workspace-bg-dark-border-mix": background?.dark?.borderMix,
				"--dap-workspace-bg-light-l": background?.light?.l,
				"--dap-workspace-bg-light-c": background?.light?.c,
				"--dap-workspace-bg-light-mix": background?.light?.mix,
				"--dap-workspace-bg-light-border-mix": background?.light?.borderMix,
			};
			if (entry.workspaceTitle !== "" && foreground !== undefined && background !== undefined) {
				if (workspaceText !== null) restoreTextField(workspaceText, entry.workspaceTitle);
				for (const [property, value] of Object.entries(colorVariables)) {
					const next = value === undefined ? "" : String(value);
					if (workspaceLabel.style.getPropertyValue(property) === next) continue;
					if (next === "") workspaceLabel.style.removeProperty(property);
					else workspaceLabel.style.setProperty(property, next);
				}
				workspaceLabel.removeAttribute("hidden");
			} else {
				if (workspaceText !== null) restoreTextField(workspaceText, "");
				for (const property of Object.keys(colorVariables)) workspaceLabel.style.removeProperty(property);
				workspaceLabel.setAttribute("hidden", "");
			}
		}
		const modelLabel = el.querySelector(".dap-model");
		if (modelLabel !== null) {
			if (entry.loadingModel === true) {
				if (modelLabel.dataset.loading !== "true") {
					modelLabel.dataset.loading = "true";
					modelLabel.replaceChildren(makeEl("span", "dap-spinner"));
				}
			} else {
				restoreTextField(modelLabel, [entry.model, entry.reasoning].filter(Boolean).join(" · "));
			}
		}
		const title = el.querySelector(".dap-title");
		if (title !== null && title.textContent !== entry.title)
			title.textContent = entry.title;
		// 标题行最右侧的累计运行时长（R-01-020/AC-01、AC-06）：有数据才显示，
		// 无数据（含子代理卡）隐藏节点，不以 0 冒充。
		setTotalTimeText(el, entry);

		const capsule = el.querySelector(".dap-capsule");
		// 陈旧骨架就地迁移（C-043 热装兼容）：旧版「正文行 + 行尾类型徽标」骨架升级为
		// 「胶囊行 + 正文行」；仅迁移等待卡且确认按钮节点复用（不丢已绑定的 ack 监听）。
		if (capsule === null && entry.kind === "awaiting" && el.querySelector(".dap-badge") !== null) {
			migrateAwaitingFoot(el);
		}
		if (capsule !== null || entry.kind === "awaiting") {
			// 胶囊文字：blocked=待确认/待审查/提问中（pendingText），done=「已完成」，error=「错误」。
			const capsuleText = el.querySelector(".dap-capsule-text");
			const text =
				entry.waitClass === "blocked"
					? (entry.pendingText ?? "")
					: entry.waitClass === "done"
						// 已读/未读是同一完成提醒状态的两个呈现（R-01-026/AC-09～AC-12）：
						// 未读在胶囊文案上直接标注，已读回落为「已完成」——文字通道与
						// 圆点/色条/字重/脉冲并列，不只靠颜色区分。文案由 core 单点派生。
						? doneWaitLabel(entry.unread)
						: entry.waitClass === "error"
							? "错误"
							: "";
			if (capsuleText !== null && capsuleText.textContent !== text) capsuleText.textContent = text;
			// 胶囊前置圆形类型图标：blocked=对勾/文档/问号，done=对勾，error=感叹号。
			const iconHolder = el.querySelector(".dap-capsule-icon");
			const iconKind =
				entry.waitClass === "blocked"
					? CAPSULE_ICON_KINDS.has(entry.pendingKind)
						? entry.pendingKind
						: ""
					: entry.waitClass === "done"
						? "done"
						: entry.waitClass === "error"
							? "error"
							: "";
			if (iconHolder !== null && (iconHolder.dataset.kind ?? "") !== iconKind) {
				iconHolder.dataset.kind = iconKind;
				iconHolder.replaceChildren(...(iconKind === "" ? [] : [createCapsuleIcon(iconKind)]));
			}
			// 状态年龄（R-01-002/AC-14）：进入状态时刻的裸相对时间，紧随胶囊之后；文案由
			// 帧内 enrichment 单点派生（entry.awaitAge，与签名同时钟源）。陈旧骨架就地
			// 补建年龄节点（C-043 热装兼容同惯例）。
			const capsuleEl = el.querySelector(".dap-capsule");
			if (capsuleEl !== null) {
				let ageEl = capsuleEl.nextElementSibling;
				if (ageEl === null || !ageEl.classList.contains("dap-await-age")) {
					ageEl = makeEl("span", "dap-await-age");
					capsuleEl.insertAdjacentElement("afterend", ageEl);
				}
				const ageText = entry.awaitAge ?? "";
				if (ageEl.textContent !== ageText) ageEl.textContent = ageText;
				const ageHidden = ageText === "";
				if (ageEl.hidden !== ageHidden) ageEl.hidden = ageHidden;
			}
		}

		if (entry.kind === "running") {
			// 在跑后台任务（R-01-023/AC-02）：运行呈现由回合状态决定，任务只作数量标注；
			// 运行卡数量注恒不闪（闪烁只覆盖等待态卡片，AC-11）。
			applyJobsChip(el, entry);
			const progressRow = el.querySelector(".dap-progress");
			// 档位资源纪律（R-01-025/AC-05）：进度行在中间/紧凑档被 CSS 隐藏，不写入；
			// 切回完整档后随档位签名重渲染恢复。
			if (progressRow !== null && densityLevel === "full") {
				renderProgressRow(el, entry.progress);
				if (progressRow.hidden) progressRow.hidden = false;
			}
			const traceContainer = el.querySelector(".dap-trace");
			// 档位资源纪律（R-01-025/AC-05）：紧凑档不构建被隐藏的时间线内容；
			// 中间档 lastOnly 单行语义不变（R-01-021/AC-08）。切回后随档位签名重渲染恢复。
			if (traceContainer !== null && densityLevel !== "compact") renderTimelineArea(traceContainer, entry, { lastOnly: densityLevel === "medium" });
			if (densityLevel === "full") renderTokenStats(el, entry);
			return;
		}

		if (entry.kind === "job") {
			renderJobCardInto(el, entry);
			return;
		}

		if (entry.kind === "subagent") {
			const traceContainer = el.querySelector(".dap-subtrace");
			// 档位资源纪律（R-01-025/AC-05）：紧凑档不构建被隐藏的子卡时间线内容；
			// 标题行内联模型上下文（R-01-012/AC-17）不受影响。
			if (traceContainer !== null && densityLevel !== "compact") renderTimelineArea(traceContainer, entry, { lastOnly: true });
			// 运行中呈现与运行卡同构的进度行；锚点空闲（暂停等待）时整行隐藏（R-01-009/AC-15）。
			const progressRow = el.querySelector(".dap-progress");
			// 档位资源纪律（R-01-025/AC-05）：进度行与统计行在中间/紧凑档不写入。
			if (progressRow !== null && densityLevel === "full") {
				if (Number.isFinite(entry.progress)) {
					renderProgressRow(el, entry.progress);
					if (progressRow.hidden) progressRow.hidden = false;
				} else if (!progressRow.hidden) {
					progressRow.hidden = true;
				}
			}
			if (densityLevel === "full") renderTokenStats(el, entry);
			return;
		}

		if (entry.kind === "recent") {
			const lines = el.querySelectorAll(".dap-history-line");
			const previews = [entry.userPreview ?? "", entry.agentPreview ?? ""];
			for (let i = 0; i < 2; i += 1) {
				const line = lines[i];
				if (!line) continue;
				const text = line.querySelector(".dap-history-text");
				if (!text) continue;
				if (entry.loadingPreviews === true) {
					if (text.dataset.loading !== "true") {
						text.dataset.loading = "true";
						text.replaceChildren(makeEl("span", "dap-spinner"));
					}
				} else {
					restoreTextField(text, previews[i]);
				}
			}
			// 在跑后台任务标注（R-01-023/AC-01）：最近历史卡同样承载数量注（不闪，AC-11）。
			applyJobsChip(el, entry);
			// 档位资源纪律（R-01-025/AC-05）：最近卡统计行在中间/紧凑档不写入。
			if (densityLevel === "full") renderTokenStats(el, entry);
		}

		if (entry.kind === "awaiting") {
			// 在跑后台任务标注（R-01-023/AC-01、AC-11）：等待态卡片照常标注数量；非阻塞
			// 等待（回合已结束）门控闪烁，阻塞等待与无任务不闪。
			applyJobsChip(el, entry);
			const traceContainer = el.querySelector(".dap-trace");
			// 档位资源纪律（R-01-025/AC-05）：紧凑档不构建被隐藏的时间线内容；
			// 中间档 lastOnly 单行语义不变（R-01-021/AC-08）。
			if (traceContainer !== null && densityLevel !== "compact") renderTimelineArea(traceContainer, entry, { lastOnly: densityLevel === "medium" });
			removeAwaitingHeadDuration(el);
			// 档位资源纪律（R-01-025/AC-05）：等待卡统计行在中间/紧凑档不写入。
			if (densityLevel === "full") renderTokenStats(el, entry);
			const confirm = el.querySelector(".dap-confirm");
			if (confirm !== null) {
				// 激活锚点：只在结构重建时绑一次（卡片按 id 复用，kind 变化会重建骨架）。
				if (confirm.dataset.bound !== "true") {
					confirm.dataset.bound = "true";
					confirm.addEventListener("click", (event) => {
						event.preventDefault();
						event.stopPropagation(); // 阻断卡片激活（R-01-002/AC-10）
						const id = el.dataset.sessionId;
						if (id) ackCompletion(id);
					});
					// Enter/Space 由按钮原生合成 click；此处阻断其冒泡到卡片 keydown 激活。
					confirm.addEventListener("keydown", (event) => event.stopPropagation());
				}
				// 完成提醒（done）与错误提醒（error）两类卡显示确认按钮（R-01-002/AC-10，C-102）：
				// 两者共用同一枚按钮、同一文案与同一枚 ack 写回；阻塞等待卡隐藏（其解除是真正回答）。
				confirm.hidden = entry.waitClass !== "done" && entry.waitClass !== "error";
			}
			// 紧凑档标题行确认入口（R-01-021/AC-02，C-105）：陈旧骨架就地补建（同状态年龄
			// 补建惯例），显隐每帧按档位与 waitClass 双条件赋值；激活阻断卡片跳转并经
			// 同一 ack 路由写回。
			const headRow = el.querySelector(".dap-row");
			let confirmIcon = el.querySelector(".dap-confirm-icon");
			if (confirmIcon === null && headRow !== null) {
				confirmIcon = makeConfirmIconButton();
				const anchor = headRow.querySelector(".dap-total-time");
				if (anchor !== null) anchor.insertAdjacentElement("afterend", confirmIcon);
				else headRow.append(confirmIcon);
			}
			if (confirmIcon !== null) {
				// 激活锚点：只在结构重建时绑一次（卡片按 id 复用，kind 变化会重建骨架）。
				if (confirmIcon.dataset.bound !== "true") {
					confirmIcon.dataset.bound = "true";
					confirmIcon.addEventListener("click", (event) => {
						event.preventDefault();
						event.stopPropagation(); // 阻断卡片激活（R-01-002/AC-10）
						const id = el.dataset.sessionId;
						if (id) ackCompletion(id);
					});
					// Enter/Space 由按钮原生合成 click；阻断其冒泡到卡片 keydown 激活。
					confirmIcon.addEventListener("keydown", (event) => event.stopPropagation());
				}
				// 仅紧凑档完成提醒卡显示 ✓ 确认按钮；完整/中间档沿用末行文字形态。
				confirmIcon.hidden = !(densityLevel === "compact" && entry.waitClass === "done");
			}
		}

		const note = el.querySelector(".dap-note");
		if (note !== null) {
			const hasQuestionList =
				entry.kind === "awaiting" &&
				entry.waitClass === "blocked" &&
				entry.pendingKind === "question" &&
				renderQuestionPreview(note, entry.questionPreview);
			if (!hasQuestionList) {
				const next =
					entry.kind === "awaiting"
						? (entry.noteText ?? "")
						: entry.kind === "recent"
							? fmtRecentTime(entry.activityAt)
							: "";
				restoreTextField(note, next);
			}
		}
	}

	// ---- 轮内状态订阅生命周期（R-01-009、R-02-004） ----
	// dsh 0.2.0（T-170 审核发现 1）：状态订阅只借用既有引用的会话面——日志窗口
	// 豁免（高档位/当前/子代理）与外壳主视图已 retain 的会话免费获得；紧凑档
	// 非当前主会话不 retain（retain.ready 即共享初始历史打开，等价水合，
	// R-01-025/AC-01），其运行呈现降级到统一状态面 sessionStatus（running，
	// 宿主级单订阅已随 installServiceSubscriptions 建立）与 busy 记账
	// openTurnStart（回合起点，供运行卡时钟）。
	function syncLiveness(runningIds, clockWanted) {
		for (const id of runningIds) {
			const existing = livenessById.get(id);
			const face = peekSessionFace(id);
			// 幂等调和：已订阅的记录不动；降级记录（无订阅无快照）在引用出现时
			// 升级为会话订阅，引用缺席时保持降级。
			if (existing !== undefined && ((existing.unsubscribe ?? null) !== null || existing.snapshot !== null || face === null)) continue;
			if (face !== null) {
				const session = face.session;
				let unsubscribe = null;
				if (session !== null && session !== undefined) {
					try {
						unsubscribe = session.subscribe(() => {
							if (disposed) return;
							const snapshot = getSessionSnapshot(session);
							const live = livenessFromSnapshot(snapshot);
							livenessById.set(id, { unsubscribe, liveness: live, snapshot });
							const detail = sessionDetailsById.get(id) ?? {};
							detail.snapshot = snapshot;
							sessionDetailsById.set(id, detail);
							// dsh 0.1.5 起快照不再携带会话内容：时间线经 eventSource 日志窗口
							// 就地重派生（R-01-009）。
							const listSnap = getSnapshot(sessions, "list");
							captureSessionLog(id, { cwd: listSnap?.byId?.[id]?.cwd ?? "" });
							queueSync();
						});
					} catch {
						unsubscribe = null; // 订阅不可用：降级到统一状态面路径
					}
				}
				const snapshot = face.session ? getSessionSnapshot(face.session) : null;
				if (snapshot !== null) {
					livenessById.set(id, {
						unsubscribe,
						liveness: livenessFromSnapshot(snapshot),
						snapshot,
					});
					const detail = sessionDetailsById.get(id) ?? {};
					detail.snapshot = snapshot;
					sessionDetailsById.set(id, detail);
				} else {
					livenessById.set(id, { unsubscribe: null, liveness: { startTime: null }, snapshot: null });
				}
			} else {
				// 无引用（紧凑档非当前主会话）：不 retain、不订阅。运行起点由消费点
				// 逐帧从 busy 记账现取（hostStartTime 回退链既有路径），起点不落记录
				// 冻结；快照派生退回 history 补读路径（既有 fallback）。
				livenessById.set(id, {
					unsubscribe: null,
					liveness: { startTime: null },
					snapshot: null,
				});
			}
		}
		for (const [id, rec] of livenessById) {
			if (runningIds.has(id)) continue;
			try {
				rec.unsubscribe?.();
			} catch {}
			livenessById.delete(id);
		}
		// 运行卡时钟：有运行呈现卡（含委托周期母会话）且页面可见才启动，无则停。
		// 隐藏页停摆（T-181 ③a）：时长显示不可见，逐秒唤醒无观察者；回前台经
		// visibilitychange → resumeRenderPipeline 补一轮渲染并按需重启。
		// T-189：1s 时钟回调改走局部刷新通道（tickClockFrames）——随钟变化的只有
		// 叶子文本/宽度，绕过全量派生与签名；60s 时钟（syncRecentTimeClock）保持
		// queueSync 全量管线，承载分钟级字段（等待年龄、最近时间）。
		const clockEffective = clockWanted && !pageHidden();
		if (clockEffective && clockTimer === null) {
			clockTimer = setInterval(() => tickClockFrames(), CLOCK_MS);
		} else if (!clockEffective && clockTimer !== null) {
			clearInterval(clockTimer);
			clockTimer = null;
		}
	}

	/** 历史卡相对时间与等待卡状态年龄只需分钟级刷新；两者皆无或页面隐藏时停止定时器，
	 *  避免空窗格与隐藏页常驻唤醒（T-181 ③a）；回前台经渲染轮按需重启。 */
	function syncRecentTimeClock(wanted) {
		const effective = wanted && !pageHidden();
		if (effective && recentTimeTimer === null) {
			recentTimeTimer = setInterval(() => queueSync(), RECENT_TIME_REFRESH_MS);
		} else if (!effective && recentTimeTimer !== null) {
			clearInterval(recentTimeTimer);
			recentTimeTimer = null;
		}
	}

	/** 1Hz 时钟局部刷新通道（T-189）：时钟帧绕过全量派生与签名，对上一已提交帧
	 *  （lastCommittedEntries）的条目直接补写随 `Date.now()` 推进的叶子文本/样式。
	 *
	 *  随钟字段清单（勘定依据，可见面变更时同步复核）：
	 *   - 标题行累计运行时长 `.dap-total-time` ← entry.totalBusyMs = totalBusyDisplayMs(...)
	 *     （applyTotalBusy 同一封装，R-01-020/AC-01；非 subagent 条目三档同码显示）。
	 *     blocked 等待期公式自冻结（openTurnStart/openWaitStart 增量抵消，core JSDoc），
	 *     冻结期写前比对零写入；openWaitStart 未配对的推送在途瞬态随秒增长，与全量
	 *     管线同行为，故 awaiting/recent 也纳入重算。
	 *   - 统计行时长 `.dap-token-time` ← fmtElapsedMs(entry.elapsedMs)（R-01-009/AC-05）：
	 *     running/subagent 运行态 elapsedMs = now − 锚点起点（progressAnchorById 帧间
	 *     记账在上一事件帧已就绪，重算为纯函数调用）；冻结态（锚点空）不补写，
	 *     running 保持空串、暂停子代理保持冻结的最近回合耗时。
	 *   - 进度行 `.dap-pct` 文本与 `.dap-fill` 宽度 ← progressOf(...)（纯时间驱动
	 *     y = t/(t+k)，R-01-009/AC-06）；`.dap-fill` width 过渡（0.45s，client.mjs
	 *     进度条样式）连续性不受影响——写入频率与值序列和全量管线逐字节同源。
	 *   - job 子卡时长 `.dap-job-elapsed` ← setJobElapsedText 共享写入点
	 *     （R-01-023/AC-05，事件帧 renderJobCardInto 同函数同守卫；秒桶 jobsAgeSec
	 *     只进渲染签名驱动事件帧重绘，本通道直接由起点重算文本）。
	 *  分钟级字段不进本通道：awaiting `.dap-await-age`（fmtRelativeAge 分钟分级）与
	 *  recent `.dap-note`（fmtRecentTime 分钟桶缓存）由 60s 时钟的全量管线承载。
	 *  非随钟项勘定排除：统计行 token/速率列（列表投影驱动）、jobs 数量注
	 *  （jobsChipState 无时钟分量）、时间线（history 派生，无行级耗时元素）、
	 *  aria-label 与 data-* 属性、加载指示（数据在途标志）。
	 *
	 *  正确性兜底（红线）：时钟帧不写 lastSig——签名仍以上一轮全量渲染的提交值为准，
	 *  而任何数据变化路径（SSE 快照/补丁、会话订阅推送、ack、busy 回填、目录 store、
	 *  resize、可见性恢复）必经 queueSync → 全量 render 重算签名与 DOM，时钟帧跳过的
	 *  派生不会吞掉真实变化；事件帧与时钟帧交错时，事件帧全量校正覆盖全部叶子。
	 *
	 *  边界：条目对应卡片已被 pruneCards 摘除（复用表查不到）即跳过——补写永不创建/
	 *  移动/删除节点、不触碰派生与 DOM 结构；只 querySelector 与读内联样式，不读布局；
	 *  逐条目异常隔离（单卡补写抛错不冻结其余卡片，下一事件帧全量校正自愈）。渲染
	 *  失败帧（renderOk=false）的两处临时偏差、均在下一轮同步重试全量校正自愈：
	 *  锚点记账先行推进时时钟帧文本可能短暂超前（时长/进度单调趋真）；同轮渲染
	 *  成功的卡片已写入本帧最新 token/速率列，而 lastCommittedEntries 仍是上一成功
	 *  帧的旧投影值，时钟帧 renderTokenStats 的写前比对会按旧值临时覆盖 token/速率
	 *  列（时长列不受影响，仍单调趋真）。页面隐藏自查与 clockEffective 门控双保险
	 *  （回调触发瞬间可能刚转隐藏，无 rAF 挡板的同步写入须自门控，T-181 ③a 语义）。 */
	function tickClockFrames() {
		if (disposed || pageHidden()) return;
		const now = Date.now();
		for (const entry of lastCommittedEntries) {
			try {
				tickEntryClock(entry, now);
			} catch {
				// 单卡补写异常静默隔离：呈现停摆在下一事件帧全量校正自愈（R-01-013/AC-02）。
			}
		}
	}

	/** 单条目随钟补写：按 kind 重算随钟字段并经共享写入点守卫式补写叶子（写前比对，
	 *  renderProgressRow/renderTokenStats/setTotalTimeText/setJobElapsedText 与事件帧
	 *  同函数同守卫）；重算值写回条目对象保持字段与 DOM 同相——条目对象是上一提交帧
	 *  私有状态，签名在事件帧用全新派生对象计算，写回不参与签名比较。 */
	function tickEntryClock(entry, now) {
		// 标题行累计运行时长：非 subagent 条目统一重算（awaiting/recent 的冻结期恒等
		// 零写入，开放回合在飞或推送在途瞬态随秒推进，与全量管线同行为）。
		if (entry.kind !== "subagent") {
			applyTotalBusy(entry, now);
			const rec = (entry.kind === "recent" ? recentCardsById : cardsById).get(entry.id);
			if (rec !== undefined) setTotalTimeText(rec.el, entry);
		}
		if (entry.kind === "running" || entry.kind === "subagent") {
			const anchor = progressAnchorById.get(entry.id);
			// 锚点空 = 无推进锚点（委托周期未起算或暂停等待子代理）：与事件帧富化分支
			// 同判定口径，本帧不补写（进度行/统计行保持事件帧形态）。
			if (!Number.isFinite(anchor?.anchor)) return;
			const elapsedMs = Math.max(0, now - anchor.anchor);
			entry.elapsedMs = elapsedMs;
			entry.progress = progressOf({ elapsedMs, halfLifeSec: progressHalfLifeSec({ rateTokS: entry.rateTokS }) });
			// 进度行与统计行仅完整档写入（档位资源纪律 R-01-025/AC-05，与事件帧写入门
			// 控一致）；job 条目只在完整档存在（登记源已过滤），无档位分支。
			if (densityLevel !== "full") return;
			const rec = cardsById.get(entry.id);
			if (rec === undefined) return;
			renderTokenStats(rec.el, entry);
			renderProgressRow(rec.el, entry.progress);
			return;
		}
		if (entry.kind === "job") {
			const rec = cardsById.get(entry.id);
			if (rec === undefined) return;
			setJobElapsedText(rec.el, entry, now);
		}
	}

	/** jobs roster 订阅同步（R-01-023，T-170）：dsh 0.2.0 起任务 roster 经 jobs 服务
	 *  按会话 watchRows 拉取（引用计数共享流），不再随列表快照推送。对列表全会话
	 *  建立订阅（与旧 jobsBySession 全量推送同覆盖），离开列表即停流；幂等，每帧
	 *  重入只处理差集。服务缺失时整轮跳过。 */
	function syncJobsWatches(listSnapshot) {
		if (typeof jobs?.watchRows !== "function") return;
		// 快照引用短路（T-183）：订阅差集只依赖列表快照的 ids 集合——同一快照引用
		// 内 ids 恒定（宿主缓存保证两次推送间引用稳定），重复重建 4700 项 String
		// 集合纯属逐帧浪费。快照引用变化（任何列表推送）即照常重算。
		if (listSnapshot === lastJobsWatchSnapshot) return;
		lastJobsWatchSnapshot = listSnapshot;
		const ids = Array.isArray(listSnapshot?.ids) ? listSnapshot.ids : [];
		const wanted = new Set(ids.map((id) => String(id)));
		for (const [key, stop] of [...jobWatchById]) {
			if (wanted.has(key)) continue;
			jobWatchById.delete(key);
			try {
				stop?.();
			} catch {
				/* 流已断 */
			}
		}
		for (const id of wanted) {
			if (jobWatchById.has(id)) continue;
			try {
				jobWatchById.set(id, jobs.watchRows(id));
			} catch {
				/* 单会话订流失败：下帧重试 */
			}
		}
	}

	function getSessionSnapshot(session) {
		try {
			return session?.getSnapshot?.() ?? null;
		} catch {
			return null;
		}
	}

	/** 保证 list 内存在/移除空态或加载指示节点（R-01-001/AC-02、R-01-014/AC-01）。
	 *  loading=true 时显示活动图标 + 文案（列表在途，禁止空态冒充）。 */
	function ensureListStatus(list, show, text, { loading = false } = {}) {
		let node = list.querySelector(".dap-empty");
		if (show) {
			if (node === null) {
				node = makeEl("div", "dap-empty");
				list.appendChild(node);
			}
			const mode = loading ? "loading" : "empty";
			if (node.dataset.mode !== mode) {
				node.dataset.mode = mode;
				if (loading) node.replaceChildren(makeEl("span", "dap-spinner"), document.createTextNode(text));
				else node.textContent = text;
			} else if (!loading && node.textContent !== text) {
				node.textContent = text;
			}
		} else if (node !== null) {
			node.remove();
		}
	}

	/** 数量标识内容写入（R-01-014/AC-06）：加载态显示活动指示——已是指示则不重写，
	 *  避免每轮 replaceChildren 重启动画抖动；计数态恢复文本写入，textContent 赋值自动摘除指示。
	 *  计数态同时写入悬停 tips（R-01-001/AC-08）：说明分子/分母口径；加载态无计数可解释，摘除。 */
	function setCountBadgeContent(el, badge) {
		if (badge.mode === "loading") {
			const spinner = el.firstElementChild;
			if (!(el.childNodes.length === 1 && spinner !== null && spinner.classList.contains("dap-spinner")))
				el.replaceChildren(makeEl("span", "dap-spinner"));
			if (el.getAttribute("title") !== null) el.removeAttribute("title");
		} else {
			// 值未变不写文本节点：aria-live 下相同赋值也会触发替换与重复播报。
			if (el.textContent !== badge.text) el.textContent = badge.text;
			if (el.getAttribute("title") !== badge.tip) el.setAttribute("title", badge.tip);
		}
	}

	/** 层级轨道层（R-01-003/AC-04）：每个拥有可见直属子代理的母会话一条连续竖轨
	 *  加每个子卡一条接入横线（拓扑与几何由 trackRuns/trackBoxes 纯函数给出），
	 *  渲染提交后统一测量、取整到 CSS 像素后一次性写入。竖轨单元素整体绘制，
	 *  不做分段拼接（接缝在随机亚像素相位下断口与重叠并存，T-033）；横线同样
	 *  由测量值驱动——任何由 CSS 按小数坐标定位的 1px 线段都会被抗锯齿随机
	 *  摊薄，粗细不一、端点方头错位。测量集中在全部卡片写入之后，一次强制
	 *  布局完成全部读取再统一写入，避免读写交替抖动。 */
	const trackEls = new Map();
	let trackedLayer = null;
	let observedTrackList = null;
	let trackContext = null;
	let layerShiftX = 0;
	let layerShiftY = 0;
	const trackResizeObserver = new ResizeObserver(() => {
		if (trackContext !== null) syncTracks(trackContext.list, trackContext.entries, trackContext.cardsMap);
	});
	// 滚动停在任意小数相位上时重对齐轨道层（rAF 合帧，键值未变时只写 transform）。
	// 滚动帧走 alignmentOnly 通路：几何量取结果相对轨道层原点，层随内容同步滚动，
	// 滚动相位不改变任何相对量——只有「层原点的小数相位」需要重算，故滚动期强制
	// 布局读数由 O(卡片数 + 1) 降到 1（滚动卡顿的主因排查结论）。
	let trackSyncHandle = null;
	function queueTrackSync() {
		if (trackSyncHandle !== null) return;
		trackSyncHandle = requestAnimationFrame(() => {
			trackSyncHandle = null;
			if (trackContext !== null) syncTracks(trackContext.list, trackContext.entries, trackContext.cardsMap, { alignmentOnly: true });
		});
	}

	/** 对齐轨道层到设备像素网格：只需层自身的矩形（1 次读数）+ 上一次的平移量，
	 *  不触碰任何卡片——滚动帧的唯一几何工作。层原点随内容滚动，平移量取值只
	 *  依赖「层矩形 − 已应用平移」的小数部分，故与滚动相位无关地恒定可复算。 */
	function alignTrackLayer(layer) {
		const rect = layer.getBoundingClientRect();
		alignTrackLayerFrom(rect.left - layerShiftX, rect.top - layerShiftY, layer);
	}

	/** 对齐写入：入参为层「未平移原点」的浮点坐标（调用方已完成测量）。 */
	function alignTrackLayerFrom(baseLeft, baseTop, layer) {
		const dpr = window.devicePixelRatio || 1;
		const nextShiftX = Math.round(baseLeft * dpr) / dpr - baseLeft;
		const nextShiftY = Math.round(baseTop * dpr) / dpr - baseTop;
		if (nextShiftX === layerShiftX && nextShiftY === layerShiftY) return;
		layerShiftX = nextShiftX;
		layerShiftY = nextShiftY;
		layer.style.transform = `translate(${nextShiftX}px, ${nextShiftY}px)`;
	}

	// alignmentOnly：滚动帧通路——只重对齐层，不量取卡片、不重算轨道键值。
	function syncTracks(list, entries, cardsMap, options = {}) {
		const { alignmentOnly = false } = options;
		const layer = list.querySelector(".dap-tracks");
		if (layer === null) return;
		if (layer !== trackedLayer) {
			// 窗格重挂载后旧轨道元素已随旧 pane 移除，记账一并重置。
			trackEls.clear();
			trackedLayer = layer;
			layerShiftX = 0;
			layerShiftY = 0;
		}
		if (list !== observedTrackList) {
			if (observedTrackList !== null) trackResizeObserver.unobserve(observedTrackList);
			trackResizeObserver.observe(list);
			observedTrackList = list;
		}
		trackContext = { list, entries, cardsMap };
		// 滚动帧：几何量取全部作废（相对量不随滚动相位变化），只保留层重对齐。
		if (alignmentOnly) {
			alignTrackLayer(layer);
			return;
		}
		// 折叠窄条（桌面 data-collapsed="true"）只靠 CSS display:none 收起滚动区，卡片仍被
		// 写入 DOM：列表包围盒为 0 时逐卡 getBoundingClientRect 只会量到全 0，纯属浪费。
		// 列表重新可见由 ResizeObserver 触发重算（trackContext 已在本函数前段更新）。
		if (list.getBoundingClientRect().height === 0) return;
		// id 统一按字符串查（buildEntries 的 parentId 已 String 化，而卡片表按原始 id 键控）。
		const recById = new Map();
		for (const entry of entries) {
			const rec = cardsMap.get(entry.id);
			if (rec !== undefined) recById.set(String(entry.id), rec);
		}
		// 必须用浮点矩形：offsetTop/offsetHeight 是整数舍入值，而卡片横线由 CSS 按
		// 全精度小数高度定位（top:50%）——一边取整一边全精度，轨道端点会随机差
		// 1~2px（东家验收发现）。getBoundingClientRect 与 CSS 同精度，端点恒等。
		// 两个矩形同帧同参考系（相对轨道层未平移原点），滚动不影响差值。
		const layerRect = layer.getBoundingClientRect();
		const baseLeft = layerRect.left - layerShiftX;
		const baseTop = layerRect.top - layerShiftY;
		const rectOf = (id) => {
			const rec = recById.get(id);
			if (rec === undefined) return null;
			const rect = rec.el.getBoundingClientRect();
			return { top: rect.top - baseTop, height: rect.height, left: rect.left - baseLeft };
		};
		// 几何推导在纯函数 trackBoxes（可执行断言钉住）；此处只做测量与 DOM 写入。
		const wanted = new Map();
		for (const run of trackRuns(entries)) {
			const boxes = trackBoxes(run, rectOf, INDENT_PX);
			if (boxes === null) continue; // 卡片缺失或折叠/隐藏态零读数，展开后由 ResizeObserver 重算
			wanted.set(run.parentId, boxes);
		}
		// 设备像素对齐：1px 线段只有落在设备像素边界上才粗细一致。层原点随窗口
		// 布局/滚动停在任意小数相位（东家验收：竖轨 2px、横线 1px），整体平移层
		// （≤0.5px，接头随层同步、不可见）使全部线段同相位清晰渲染。写入集中在
		// 全部测量之后，不产生读写交替。此处复用层矩形与已应用的平移量，不追加读数。
		alignTrackLayerFrom(baseLeft, baseTop, layer);
		for (const [pid, rec] of trackEls) {
			if (wanted.has(pid)) continue;
			rec.trackEl.remove();
			for (const el of rec.stubEls) el.remove();
			trackEls.delete(pid);
		}
		for (const [pid, next] of wanted) {
			const key = JSON.stringify(next);
			let rec = trackEls.get(pid);
			if (rec === undefined) {
				const trackEl = document.createElement("i");
				trackEl.className = "dap-conn-track";
				layer.appendChild(trackEl);
				rec = { trackEl, stubEls: [], key: null };
				trackEls.set(pid, rec);
			}
			if (rec.key === key) continue;
			rec.key = key;
			rec.trackEl.style.top = `${next.track.top}px`;
			rec.trackEl.style.height = `${next.track.height}px`;
			rec.trackEl.style.left = `${next.track.left}px`;
			for (const el of rec.stubEls) el.remove();
			rec.stubEls = [];
			for (const stub of next.stubs) {
				const el = document.createElement("i");
				el.className = "dap-conn-stub";
				el.style.top = `${stub.top}px`;
				el.style.left = `${stub.left}px`;
				el.style.width = `${stub.width}px`;
				layer.appendChild(el);
				rec.stubEls.push(el);
			}
		}
	}

	/** 渲染某一张卡片进指定列表容器（活动/历史通用）。index 是条目在卡片序列中的
	 * 序号，offset 是容器内首个卡片前的非卡片子节点数（活动区有轨道层、历史区有段头）。 */
	function renderCardIntoList(list, entry, reuseMap, index, offset, colorByWorkspace, foreground) {
		let rec = reuseMap.get(entry.id);
		if (rec === undefined) {
			const el = document.createElement("div");
			el.className = CARD_CLASS;
			// 后台任务子卡为纯展示（R-01-023/AC-08）：不绑激活监听，job 复合 id 亦非会话
			// id，不存在可跳转目标。job 复合 id 与会话 id 空间隔离（`job:` 前缀），reuseMap
			// 按条目 id 复用，同一 card 元素不会跨 kind 复用——创建时按 entry.kind 一次性
			// 决定是否绑激活是安全的；若 id 规则变化须同步复核此处。
			const unbind = entry.kind === "job" ? null : bindCardActivation(el, (sessionId) => {
				// 「已完成」分区未读/已读（新增功能）：点击条目即已读——把该会话的已读游标
				// 推进到条目当前进入时刻，条目随即转入已读呈现（nextTurnEnd 前移会重新变未读）。
				// 只写本地游标，不触碰宿主完成确认账本——打开会话不解除完成提醒（R-01-002/AC-05）。
				markDoneRead(sessionId);
				if (typeof ctx.get("uiWorkspace")?.openSession !== "function") return;
				lastActivatedId = sessionId;
				// 新激活意图取代一切旧重试链，避免过期链条稍后把当前会话拽回旧目标；
				// 其余分支同样是最新意图，必须先取消挂起链条再分流。
				cancelStaleOpenRetries({ activatedId: sessionId });
				const currentId = currentIdOf(getSnapshot(sessions, "list"));
				const panelId = activePanelId();
				const mobile = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT})`).matches;
				// 二次激活当前会话卡片：移动断点抽屉打开且会话正在前台时收起抽屉直达会话
				//（R-01-008/AC-06），不发起会话切换。全局面板在屏时该激活是「回到会话」的
				// 真实意图，不得被收抽屉吞掉（R-01-006/AC-04）。
				if (
					shouldDismissDrawerOnActivation({
						targetId: sessionId,
						currentId,
						mobile,
						drawerOpen:
							document.querySelector(`[${PANE_ATTR}]`)?.getAttribute("data-open") === "true",
						panelId,
					})
				) {
					togglePane(false);
					return;
				}
				// 已在前台（选中且主区域显示会话视图）：桌面无操作，不重复发起导航与重试链。
				if (isSessionDisplayed({ targetId: sessionId, currentId, panelId })) {
					cancelOpenRetry(sessionId);
					return;
				}
				// 选中但全局面板在屏（R-01-006/AC-04，C-115）：宿主 openSession 的 reveal 语义
				// 在同一同步调用内 selectPanel(null) 关闭面板并显示会话，选中未变，无需到达
				// 重试链；移动端抽屉打开时同时收起，使「回到会话」直达对话。
				if (panelId !== null && currentId !== null && String(sessionId) === String(currentId)) {
					// 宿主 reveal 与 selection 同提交周期聚焦 composer：移动端先武装抑制窗，
					// 否则从面板返回会话会直接弹出软键盘（与 attemptOpen 首发同窗宽）。
					if (mobile) suppressComposerAutofocus(document, setTimeout, 1200);
					if (!openSession(ctx.get("uiWorkspace"), openTargetFor(sessionId)))
						console.warn("[dsh-activity-pane] 全局面板返回导航未受理");
					if (mobile && document.querySelector(`[${PANE_ATTR}]`)?.getAttribute("data-open") === "true")
						togglePane(false);
					return;
				}
				attemptOpen(sessionId, 0);
			});
			rec = { el, kind: null, unbind };
			reuseMap.set(entry.id, rec);
		}
		if (rec.kind !== entry.kind) {
			rec.el.dataset.kind = entry.kind;
			rec.el.dataset.sessionId = entry.id;
			rec.el.dataset.depth = String(entry.depth ?? 0);
			// 纯展示子卡（R-01-023/AC-08）不进入按钮语义与 tab 序。
			if (entry.kind === "job") {
				rec.el.removeAttribute("role");
				rec.el.removeAttribute("tabindex");
			} else {
				rec.el.setAttribute("role", "button");
				rec.el.tabIndex = 0;
			}
			rec.el.replaceChildren(...cardChildren(entry.kind));
			rec.kind = entry.kind;
		}
		rec.el.style.marginLeft = `${(entry.depth ?? 0) * INDENT_PX}px`;
		// 选中态与在屏态分离（R-01-006/AC-03、AC-06，C-115）：data-current 只表示宿主选中，
		// data-foreground 表示该会话的对话正在主区域显示——后者驱动前台/后台态的亮度差异。
		rec.el.toggleAttribute("data-current", entry.isCurrent);
		rec.el.toggleAttribute("data-foreground", entry.isCurrent && foreground === true);
		// 打开中提示（东家 2026-10-14 缺陷二「点过的卡一直在闪」）：属性改为渲染期
		// 单向执法——只属于「此刻确有未收口重试链」的会话，其余一律摘除。
		// 原先只在 attemptOpen（首次发起）与 cancelOpenRetry 两处挂摘，一旦重试链
		// 因意外路径提前退出（组件卸载、宿主快照换代、元素被换区/换停靠面重建），
		// 属性就留在元素上再无人摘，配合 CSS 的 infinite 表现为无界闪烁。
		// 渲染期写入后，任何路径造成的残留都会在下一轮渲染自愈（CSS 亦已改为限次，
		// 两道保险互不依赖）。
		rec.el.toggleAttribute("data-opening", openRetryStates.has(String(entry.id)));
		// 「已完成」分区未读/已读标识（新增功能）：属性驱动 CSS 的实心/空心状态点，
		// 语义另经 aria-label 承载（不只靠颜色）。只有落在「已完成」分区的条目携带
		// unread 字段（渲染层按分区归属注入），其余条目一律摘除该属性。
		if (entry.unread === undefined) rec.el.removeAttribute("data-unread");
		else rec.el.toggleAttribute("data-unread", entry.unread === true);
		rec.el.toggleAttribute("data-awaiting", entry.kind === "awaiting");
		// 等待三类（R-01-002/AC-08、AC-13，C-043）：blocked=阻塞等待（金色卡面、胶囊+正文闪烁），
		// done=完成提醒（绿色成功卡面、胶囊+正文闪烁、按钮不闪），error=错误提醒（红色卡面、
		// 胶囊+正文闪烁、无按钮）。
		if (entry.waitClass === "blocked" || entry.waitClass === "done" || entry.waitClass === "error")
			rec.el.setAttribute("data-wait", entry.waitClass);
		else rec.el.removeAttribute("data-wait");
		const recentTimeText = entry.kind === "recent" ? fmtRecentTime(entry.activityAt) : "";
		const jobStatusText = entry.kind === "job" ? JOB_STATUS_LABELS[entry.jobStatus] ?? "" : "";
		const jobKindText = entry.kind === "job" ? jobKindLabel(entry.jobKind) : "";
		// 完成提醒的已读/未读另以文字进入无障碍名称（R-01-026/AC-10、AC-12）：形状、色条、
		// 字重与脉冲都是视觉通道，读屏用户只能靠这里取得同一语义。其它等待类别该字段不存在。
		const unreadText = entry.waitClass === "done" && entry.unread === true ? "未读" : "";
		rec.el.setAttribute(
			"aria-label",
			`${entry.workspaceTitle ? entry.workspaceTitle + " - " : ""}${jobKindText ? jobKindText + "，" : ""}${entry.title}${
				jobStatusText ? "，" + jobStatusText : ""
			}${entry.pendingText ? "，" + entry.pendingText : ""
			}${unreadText ? "，" + unreadText : ""}${
				(entry.waitClass === "done" || entry.waitClass === "error") && entry.noteText ? "，" + entry.noteText : ""
			}${recentTimeText ? "，" + recentTimeText : ""}`,
		);
		renderCardInto(rec.el, entry, colorByWorkspace);
		// 只有顺序/归属真正变化时才移动 DOM：每次渲染无条件 appendChild 会把所有
		// 卡片瞬时移除再插回——按下/抬起之间经过的移动让浏览器取消 click；焦点卡
		// 被瞬时断开而失焦；悬停卡的 :hover 也随之丢失且不再补发。会话活跃期间
		// 渲染随推送/时钟高频发生，窗格因此整体「不响应」。
		const ref = list.children[offset + index] ?? null;
		if (ref !== rec.el) list.insertBefore(rec.el, ref);
		return true;
	}

	/** 原生侧栏切换当前会话后，只把已呈现且未完整可见的当前卡片滚入窗格；降低动效偏好时不平滑。 */
	function ensureCurrentCardVisible(scroll, currentId) {
		const id = currentId === null || currentId === undefined ? null : String(currentId);
		if (id !== lastCurrentSessionId) {
			lastCurrentSessionId = id;
			autoScrollSkipIds.clear();
		}
		if (id === null || id === "") {
			autoScrolledCurrentId = null;
			autoScrolledCurrentCard = null;
			return;
		}
		// 自动定位的候选范围是活动区与「已完成」区：完成提醒卡在新增分区后离开了活动区，
		// 但它与过去「留在活动区的完成提醒」是同一类呈现，必须继续参与定位，否则原生侧栏
		// 选中该会话后窗格不会滚到它。历史区不参与——确认过的会话不该把窗格拽到历史卡片。
		// querySelector 按文档序返回首个匹配，活动区在「已完成」区之前，天然优先。
		const card = scroll?.querySelector?.(
			`.${LIST_CLASS} .${CARD_CLASS}[data-current], .${DONE_CLASS} .${CARD_CLASS}[data-current]`,
		) ?? null;
		if (
			card === null ||
			card.dataset.sessionId !== id ||
			scroll.clientHeight <= 0 ||
			card.getBoundingClientRect().height <= 0
		)
			return;
		// 刚迁移过区的当前卡不追：它搬进新区是本帧呈现变化的结果，不是用户导航，
		// 追它会把视口从刚接棒焦点的邻居身上夺走（实测回归）。
		if (autoScrollSkipIds.has(id)) return;
		if (autoScrolledCurrentId === id && autoScrolledCurrentCard === card) return;
		if (scrollCardIntoView(scroll, card, prefersReducedMotion() ? "auto" : "smooth")) {
			autoScrolledCurrentId = id;
			autoScrolledCurrentCard = card;
			return;
		}
		const viewport = scroll.getBoundingClientRect();
		const rect = card.getBoundingClientRect();
		if (rect.height <= viewport.height && (rect.top < viewport.top || rect.bottom > viewport.bottom)) return;
		autoScrolledCurrentId = id;
		autoScrolledCurrentCard = card;
	}

	function pruneCards(reuseMap, alive) {
		for (const [id, rec] of reuseMap) {
			if (alive.has(id)) continue;
			rec.unbind?.();
			cancelShift(rec.el);
			rec.el.remove();
			reuseMap.delete(id);
		}
	}

	/** 降低动效偏好（R-01-010/AC-07）：命中时迁移直接落位，不播放动画。 */
	function prefersReducedMotion() {
		try {
			return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
		} catch {
			return false;
		}
	}

	function removeMoveGhost(id, ghost) {
		moveGhosts.delete(ghost);
		if (moveGhostsById.get(id) === ghost) moveGhostsById.delete(id);
		ghost.remove();
	}

	/** 取消元素在飞平移：移除 transitionend 监听、过渡类与内联位移（瞬时不渐变）。
	 *  平移中再次迁移时以当前视觉矩形为起点重启前调用；prune 与卸载时同步调用。 */
	function cancelShift(el) {
		const cleanup = shiftCleanups.get(el);
		if (cleanup === undefined) return;
		el.removeEventListener("transitionend", cleanup);
		el.classList.remove("dap-shift");
		el.style.transform = "";
		shiftCleanups.delete(el);
	}

	/** 迁移动画前半（DOM 写入前）：量取迁出卡矩形（换算为窗格相对坐标）并克隆
	 *  ghost；ghost 挂载于窗格元素内，卡片样式经作用域自然生效。migrations 为双向
	 *  迁移计划 [{ id, from, to }]，from/to 分别为源/目标卡池（R-01-010/AC-07）。 */
	function prepareMoveGhosts(migrations) {
		if (migrations.length === 0 || disposed || prefersReducedMotion()) return [];
		const paneRect = renderedPane?.getBoundingClientRect?.();
		if (paneRect == null) return [];
		const plans = [];
		for (const { id, from, to } of migrations) {
			const source = from.get(id)?.el;
			const rect = source?.getBoundingClientRect?.();
			if (source == null || rect == null || rect.width <= 0 || rect.height <= 0) continue;
			// 同一 id 再次迁移：先移除旧 ghost，按最新帧重新判定。
			const oldGhost = moveGhostsById.get(id);
			if (oldGhost !== undefined) removeMoveGhost(id, oldGhost);
			const ghost = source.cloneNode(true);
			ghost.classList.add("dap-move-ghost");
			ghost.removeAttribute("data-session-id");
			ghost.removeAttribute("id");
			ghost.style.marginLeft = "0";
			ghost.style.boxSizing = "border-box";
			ghost.style.left = `${rect.left - paneRect.left}px`;
			ghost.style.top = `${rect.top - paneRect.top}px`;
			ghost.style.width = `${rect.width}px`;
			ghost.style.height = `${rect.height}px`;
			// 克隆在此不挂载：其后 DOM 写入若中途抛错，未挂载克隆随 plans 自然丢弃，
			// 覆盖层不会无 transition 残留（transitionend 收口的唯一兜底）。
			plans.push({ id, to, ghost, left: rect.left - paneRect.left, top: rect.top - paneRect.top });
		}
		return plans;
	}

	/** 迁移动画后半（DOM 写入后）：量取目标区卡片矩形，rAF 内启动 FLIP 平移并形变至
	 *  目标矩形，到位后淡出、真卡淡入；目标不可量取时直接落位（克隆未挂载，无需清理）。
	 *  transitionend 收口，不引入定时器。 */
	function runMoveGhosts(plans) {
		const paneRect = renderedPane?.getBoundingClientRect?.();
		if (paneRect == null) return;
		for (const plan of plans) {
			const target = plan.to.get(plan.id)?.el;
			const rect = target?.getBoundingClientRect?.();
			if (target == null || rect == null || rect.width <= 0 || rect.height <= 0) {
				continue;
			}
			renderedPane.appendChild(plan.ghost);
			moveGhosts.add(plan.ghost);
			moveGhostsById.set(plan.id, plan.ghost);
			target.classList.add("dap-move-in");
			const dx = rect.left - paneRect.left - plan.left;
			const dy = rect.top - paneRect.top - plan.top;
			const ghost = plan.ghost;
			requestAnimationFrame(() => {
				if (!moveGhosts.has(ghost)) return;
				ghost.style.transform = `translate(${dx}px, ${dy}px)`;
				ghost.style.width = `${rect.width}px`;
				ghost.style.height = `${rect.height}px`;
				ghost.style.opacity = "0";
			});
			ghost.addEventListener(
				"transitionend",
				() => {
					removeMoveGhost(plan.id, ghost);
					target.classList.remove("dap-move-in");
				},
				{ once: true },
			);
		}
	}

	/** 受影响卡片 FLIP 前半（DOM 写入前，R-01-010/AC-10）：量取两卡池全部现存卡片与
	 *  历史区段头的当前视觉矩形（含在飞平移的 transform 位移，重启时从视觉位置续接）。
	 *  零尺寸（整段隐藏等）不量取：无从滑起的元素不做动画。 */
	function snapshotShiftRects() {
		const rects = new Map();
		for (const pool of [cardsById, doneCardsById, recentCardsById]) {
			for (const rec of pool.values()) {
				const rect = rec.el.getBoundingClientRect();
				if (rect.width > 0 && rect.height > 0) rects.set(rec.el, rect);
			}
		}
		for (const head of [renderedPane?.querySelector(".dap-recent-head"), renderedPane?.querySelector(".dap-done-head")]) {
			if (head === null || head === undefined) continue;
			const rect = head.getBoundingClientRect();
			if (rect.width > 0 && rect.height > 0) rects.set(head, rect);
		}
		return rects;
	}

	/** 受影响卡片 FLIP 后半（DOM 写入后，R-01-010/AC-10）：仍连接且位置变化的元素先
	 *  以无过渡内联 transform 钉回旧视觉位置，reflow 后挂 dap-shift 并清除内联位移，
	 *  经 transform 过渡平滑归位；transitionend（once）收口。目标零尺寸（整段转隐藏）
	 *  或位置未变时跳过。迁移卡的新元素不在量取集合内（由 ghost + 淡入承担呈现）。 */
	function runShiftAnimations(preRects) {
		for (const [el, pre] of preRects) {
			if (!el.isConnected) continue;
			// 平移中再次迁移：先取消旧平移（含监听，元素瞬回布局位），再量取新布局矩形——
			// 否则 post 会混入在飞 transform 位移，反向位移量算错。
			cancelShift(el);
			const post = el.getBoundingClientRect();
			if (post.width <= 0 || post.height <= 0) continue;
			const dx = pre.left - post.left;
			const dy = pre.top - post.top;
			if (dx === 0 && dy === 0) continue;
			// 以刚量取的旧视觉矩形为起点重启：先无过渡钉回，reflow 后挂过渡类归零。
			el.style.transform = `translate(${dx}px, ${dy}px)`;
			void el.offsetWidth;
			el.classList.add("dap-shift");
			el.style.transform = "";
			// transitionend 冒泡隔离：子元素过渡（如运行卡进度条 .dap-fill 的 width
			// 0.45s transition）的 transitionend 会冒泡到卡片，不过滤则平移中途被
			// 提前收口、卡片瞬时跳到终点（违背 R-01-010/AC-10）；只收口本元素
			// transform 过渡，命中后手动移除监听（once 会被冒泡事件空耗，不可用）。
			const cleanup = (event) => {
				if (event.target !== el || event.propertyName !== "transform") return;
				el.removeEventListener("transitionend", cleanup);
				el.classList.remove("dap-shift");
				shiftCleanups.delete(el);
			};
			shiftCleanups.set(el, cleanup);
			el.addEventListener("transitionend", cleanup);
		}
	}

	/** 卡片渲染异常上报（按会话+错误内容去重）：持续故障不刷屏，错误变化时再记。
	 *  隔离是为让其余卡片继续更新，错误本身必须保持可见、不吞错。 */
	let lastCardRenderErrorKey = "";
	function logCardRenderError(sessionId, error) {
		const key = `${sessionId}:${error instanceof Error ? error.message : String(error)}`;
		if (key === lastCardRenderErrorKey) return;
		lastCardRenderErrorKey = key;
		console.error(`[dsh-activity-pane] 卡片渲染失败（${sessionId}）:`, error);
	}

	/** 活动模型派生（窗格无关，R-01-026）：把宿主快照归一化为活动/已完成/最近三分区，
	 *  并完成明细注入、订阅与回收记账。**不读写窗格 DOM**——角标与弹窗的计数与分组
	 *  明细取自同一份结果，故窗格不可得（右侧栏 tab 被关闭、宿主布局缺失）时仍照常执行。
	 *  返回值供窗格渲染段与角标面共用（R-01-026/AC-03、AC-04）。 */
	function deriveActiveModel() {
		if (e2eListReadyAt === 0 && e2eListDelayMs > 0) e2eListReadyAt = Date.now() + e2eListDelayMs;
		let snapshot = getSnapshot(sessions, "list");
		// 原始快照引用单点（T-183）：覆盖层与 e2e pending 覆写都会更换 snapshot 对象，
		// currentId 与 jobs 订阅差集只依赖原始快照（覆盖不改 retainedBy/ids），此处
		// 留存原始引用供单点计算与引用缓存命中。
		const rawListSnapshot = snapshot;
		if (e2eListReadyAt > Date.now() && snapshot?.phase !== "error") {
			snapshot = { phase: "pending" };
			if (e2eListReleaseTimer === null) {
				e2eListReleaseTimer = setTimeout(() => {
					e2eListReleaseTimer = null;
					queueSync();
				}, Math.max(0, e2eListReadyAt - Date.now()));
			}
		}
		const listState = listLoadState(snapshot);
		// dsh 0.2.0（T-170）：统一会话状态面 sessionStatus（Map<sessionId,
		// {running, pendingInteraction, completionUnread}>）——把 pendingInteraction.kind
		// 回填到行副本上、等待卡分类（awaiting/blocked/提问中）保持既有单一口径
		// （R-01-002/AC-03）；覆盖层对象按（基快照, statusSnapshot）双引用短路 memo，
		// 引用未变帧复用同一对象不换壳（构建与键选型依据见 core 的 createStatusOverlayMemo）。
		const statusSnapshot = sessionStatusService()?.getSnapshot?.() ?? null;
		snapshot = statusOverlayMemo(snapshot, statusSnapshot);
		// 只消费上一轮追加请求；列表短暂 pending 时保留已展开页，ready 后继续从同一前缀呈现。
		recentAppendQueued = false;
		const workspaceSnapshot = getSnapshot(workspaces, "list");
		const workspaceItems = workspaceSnapshot?.items ?? [];
		const archivedSessionIds = workspaceSnapshot?.archivedSessionIds ?? [];
		const now = Date.now();

		// 委托周期集合（R-01-003/AC-05）：由上一帧 progressAnchor 记账派生——后代耗尽
		// 至 settle 处理回合启动的空窗内，母会话保持运行呈现且不入历史区（分区不变量）。
		const delegatingIds = new Set();
		for (const [id, state] of progressAnchorById) {
			if (delegationActive(state, now)) delegatingIds.add(id);
		}
		// 排序键注入（契约见 buildEntries JSDoc）：openWaitStart 已在 busy SSE 快照归一为毫秒数或 null；
		// 派生 Map 按 busy 内容版本备忘（busyById 原地变更、引用恒不变——见 createWaitingStartsMemo）。
		const waitingStarts = waitingStartsMemo(busyById, busyVersion);
		// 在跑后台任务（R-01-023，T-170）：dsh 0.2.0 起 jobsBySession 自列表快照移除，
		// 改由 jobs 服务的 state.rows（Record<sessionId, JobView[]>）注入
		// buildEntries/buildRecent——在跑任务只作卡片数量标注（活动区与历史卡），不参与
		// 活动归属与提醒判定；roster 订阅经 syncJobsWatches 对列表全会话建立。
		// currentId 单点（T-183/T-186）：覆盖层不改 retainedBy，覆盖前后 currentId 同值——
		// 对原始快照算一次，经 options.currentId 注入 buildEntries/buildRecent（两函数
		// 内部的 currentIdOf O(名册) 重扫/帧随位置参数收敛一并消除；TODO 既有登记同窗完成）。
		const currentId = currentIdOf(rawListSnapshot);
		syncJobsWatches(rawListSnapshot);
		const jobsBySession = jobs?.state?.getSnapshot?.()?.rows ?? null;
		const builtActive = buildEntries({ snapshot, workspaceItems, detailsById: sessionDetailsById, completions: completeAcksById, delegatingIds, archivedIds: archivedSessionIds, waitingStarts, jobsBySession, currentId });
		// 任务子卡档位门控（R-01-023/AC-10、R-01-025/AC-08，T-174）：中间/紧凑档不呈现
		// 后台任务子卡——剔除 job 子条目后其随钟时长不再注入渲染签名；任务视图订阅
		// （syncJobsWatches）与母会话 liveJobs（数量注）不受影响。
		const active = densityLevel === "full" ? builtActive : builtActive.filter((entry) => entry.kind !== "job");
		// 「已完成」分区（新增功能）：完成提醒条目从活动区摘出，落到位于「最近历史」之上的
		// 独立分区。分区只改变呈现分批——active 仍是 buildEntries 的完整派生结果，标题计数
		// 徽标、可见集合与订阅口径全部沿用 active（与原实现同分子分母）；只有活动区
		// 实际渲染与状态判定的那几处改用 activeRest。
		const { done, rest: activeRest } = partitionDoneEntries(active);
		// 未读/已读标识在同一处注入：游标晚于条目进入时刻即已读（判定在 core 单点，
		// 与角标弹窗、侧栏 glyph 的未读读数共用，R-01-026/AC-09、AC-12）。
		doneEntriesById.clear();
		for (const entry of done) {
			entry.unread = doneEntryUnread(entry, doneReadById.get(String(entry.id)) ?? null);
			doneEntriesById.set(String(entry.id), entry);
		}
		// 侧栏执行列表的「出错未读」沿用同一枚已读游标：错误提醒没有独立的未读面，只在
		// 侧栏列表里作为「执行完但未读」的条目保留到用户进入该会话。
		sideEntriesById.clear();
		for (const entry of done) sideEntriesById.set(String(entry.id), entry);
		const sideErrorEntries = [];
		for (const entry of active) {
			if (entry.kind !== "awaiting" || entry.waitClass !== "error" || entry.parentId !== null) continue;
			entry.unread = doneEntryUnread(entry, doneReadById.get(String(entry.id)) ?? null);
			sideEntriesById.set(String(entry.id), entry);
			sideErrorEntries.push(entry);
		}
		// 工作区联动已读（R-01-026/AC-15）：当前会话聚焦即自动已读——当前 id 每轮都加入待结算，
		// 切换、刷新/重连、从任务栏激活回前台以及停留期间产生的完成/错误提醒都覆盖。
		// 自动已读的条目先保留在左侧列表为「已读」（灰点），下一次切换会话时才清理；
		// 放在 unread 注入之后执行，条目对象即本帧要渲染的那一份。
		syncSideRunAutoReadOnSwitch(currentIdOf(snapshot));
		syncWorkspaceReadLink([...done, ...sideErrorEntries], currentIdOf(snapshot));
		// 轮内订阅仅对"运行中"会话建立（主会话 + 运行中的子代理），保持在运行中的订阅
		// 数量 == 运行中会话数量（R-02-004/AC-01）；暂停等待的子代理只显示标题。
		const runLikeIds = new Set(
			active.filter((entry) => shouldSubscribeToSession(entry, snapshot?.byId ?? {})).map((entry) => entry.id),
		);
		// 运行卡时钟：需求判定收口在 core（runningClockWanted，R-01-025/AC-08，T-174）——
		// 在跑后台任务不产生运行呈现，等待态母卡自身无逐秒推进分量，低档位不为其维持
		// 逐秒时钟；开放回合会话、委托周期母卡与运行中子代理照常驱动（R-01-009/AC-14）。
		syncLiveness(runLikeIds, runningClockWanted(active, runLikeIds));
		for (const entry of active) {
			const liveRecord = livenessById.get(entry.id);
			const live = liveRecord?.liveness ?? null;
			const detail = sessionDetailsById.get(entry.id);
			if (entry.kind === "running" && detail) detail.durationFallbackLoaded = false;
			// 累计运行时长（R-01-020/AC-01、AC-03）：主会话条目注入显示值——渲染期合成，
			// 含开放回合的实时已耗时并随时钟逐秒推进；子代理卡片不显示。
			if (entry.kind !== "subagent") applyTotalBusy(entry, now);
			const detailSnapshot = liveRecord?.snapshot ?? detail?.snapshot ?? null;
			if (detail && detail.memoHistoryAnchorOf !== (detail.history ?? null)) {
				detail.memoHistoryAnchorOf = detail.history ?? null;
				detail.memoHistoryAnchor = historyInstructionAnchor(detail.history);
			}
			// 等待/暂停呈现（pendingText 存在）且自身快照为冻结值时，残留 running 行全部落定；
			// 存在活动后代时保留尾部提升的「agent 工作中」呈现（R-01-009/AC-10 委托周期语义）。
			const entryIdle = (entry.pendingText ?? null) !== null && entry.descendantActive !== true;
			const entryCwd = snapshot?.byId?.[entry.id]?.cwd ?? "";
			// log 派生 memo：history 引用 / idle / cwd 变化才重算。落定在折叠前生效
			// （foldedHistoryTimeline 的 settleIdle），组标题由已定案成员派生——阻塞等待卡
			// 呈现「运行了命令」+「等待回答」摘要，而非「运行」蓝闪（R-01-009/AC-09）。
			const historyRef = detail?.history ?? null;
			const logReady = Array.isArray(historyRef) && historyRef.length > 0;
			if (detail && logReady && (detail.memoLogTimelineOf !== historyRef || detail.memoLogTimelineIdle !== entryIdle || detail.memoLogTimelineCwd !== entryCwd)) {
				detail.memoLogTimelineOf = historyRef;
				detail.memoLogTimelineIdle = entryIdle;
				detail.memoLogTimelineCwd = entryCwd;
				// flush 侧复用（T-181 ②）：applyLogEvents 已对同一 history 算过非 settle
				// 变体（detail.timeline 与 detail.history 同点落地、flushTimelineCwd 同点
				// 记账）——idle=false 且 cwd 未漂移时直接复用，省去 render 侧第二遍全量
				// 折叠；阻塞等待卡的 settle 变体与 cwd 漂移仍走重算。
				// 增量状态（T-185）：settle 变体优先消费增量条目（cwd 同口径时），状态
				// 缺席或 cwd 漂移回落全量折叠（foldedHistoryTimeline）。
				detail.memoLogTimeline = entryIdle === false && detail.flushTimelineCwd === entryCwd && Array.isArray(detail.timeline)
					? detail.timeline
					: detail.foldState && detail.foldState.cwd === entryCwd
						? foldedTimelineFromFoldState(detail.foldState, 4, entryIdle)
						: foldedHistoryTimeline(historyRef, 4, entryCwd, entryIdle);
			}
			if (detail && detailSnapshot) {
				// 按快照引用 memo：引用不变（时钟 tick、无关推送）时命中缓存，
				// 长会话不再每次渲染全序扫描。
				if (detail.memoTimelineOf !== detailSnapshot || detail.memoTimelineCwd !== entryCwd || detail.memoTimelineDescendantActive !== (entry.descendantActive === true) || detail.memoTimelineIdle !== entryIdle || detail.memoTimelineAnchor !== (detail.memoHistoryAnchor ?? null)) {
					detail.memoTimelineOf = detailSnapshot;
					detail.memoTimelineCwd = entryCwd;
					detail.memoTimelineDescendantActive = entry.descendantActive === true;
					detail.memoTimelineIdle = entryIdle;
					detail.memoTimelineAnchor = detail.memoHistoryAnchor ?? null;
					detail.memoTimeline = foldedConversationTimeline(detailSnapshot, 4, entryCwd, entry.descendantActive === true, entryIdle, detail.memoTimelineAnchor);
					// 冷窗口兜底触发记账（R-01-012/AC-12）：窗口内有可锚用户行时锚行机制保证其
					// 出现在输出（窗口行或锚行），反之需 history 补读。
					detail.snapshotHasAnchorableUserRow = detail.memoTimeline.some(isAnchorableUserRow);
				}
				// V3 快照不再承载 chat/partial：活动时间线以 log 派生（eventSource 窗口，含
				// live-chunk 流式行）为主源；快照派生仅在 log 未就绪时兜底（锚行回退）。
				entry.timeline = logReady ? detail.memoLogTimeline : detail.memoTimeline ?? [];
			} else if (logReady) {
				entry.timeline = detail.memoLogTimeline;
			} else {
				entry.timeline = detail?.timeline ?? entry.timeline ?? [];
			}
			if (detail) {
				// history 开放回合起点兜底（R-01-009/AC-06）。
				if (detail.memoOpenTurnStartHistoryOf !== (detail.history ?? null) || detail.memoOpenTurnStartSnapOf !== detailSnapshot) {
					detail.memoOpenTurnStartHistoryOf = detail.history ?? null;
					detail.memoOpenTurnStartSnapOf = detailSnapshot;
					// minTurn 取快照已知最晚回合号（partial/turnTimings/turnEnds）：history 拉取
					// 后若已切换新回合，旧开放回合起点判为陈旧不采用。
					const partialTurn = detailSnapshot?.partial?.turn;
					const hint = Math.max(
						0,
						Number.isFinite(partialTurn) ? partialTurn : 0,
						...mapKeys(detailSnapshot?.turnTimings),
						...mapKeys(detailSnapshot?.turnEnds),
					);
					detail.memoOpenTurnStart = openTurnStartFromEvents(detail.history, hint);
				}
			}
			if (entry.kind === "awaiting" && detail) {
				entry.elapsedMs = memoTurnDuration(detail);
			}
			// 状态年龄（R-01-002/AC-14）：帧内单点派生一次，渲染与签名共用同一文案与时钟源。
			if (entry.kind === "awaiting") entry.awaitAge = awaitAgeText(entry, now);
			if (detail?.model) {
				entry.model = detail.model.model;
				entry.reasoning = detail.model.reasoning;
			}
			// 子代理溯源得到的是 provider 模型 id：经目录分组解析为显示名，effort 缺失时
			// 以同一目录条目回退（R-01-012/AC-17）；目录未覆盖该 id 时保留原始回退（AC-18）。
			if (entry.kind === "subagent" && detail?.model) {
				const catalogEntry = catalogEntries[detail.model.model];
				if (catalogEntry?.name) entry.model = catalogEntry.name;
				if (!entry.reasoning && catalogEntry?.reasoning) entry.reasoning = catalogEntry.reasoning;
			}
			// 待回复卡列表补全（C-040、C-064）：buildEntries 运行时快照时间线可能仍为空，
			// 而上面的 memo 才在本帧算出结构化提问预览；等待卡静止后常无下一帧，因此在此
			// 立即补入 questionPreview，由 cardSignature 驱动本帧 DOM 写入。
			if (entry.kind === "awaiting" && entry.waitClass === "blocked" && entry.pendingKind === "question") {
				const question = timelineQuestionPreview(entry.timeline);
				if (question !== null) entry.questionPreview = question;
			}
			// 字段级加载指示（R-01-014/AC-02）：补充数据在途时卡片对应位置显示活动图标。
			// 主会话模型经目录 store 一次性 load 到达（modelLoads 记账），子代理模型经
			// 日志读取提取（R-01-012/AC-17）。
			entry.loadingModel = !detail?.model && (modelLoads.has(entry.id) || (entry.kind === "subagent" && historyLoads.has(entry.id)));
			entry.loadingTimeline =
				entry.timeline.length === 0 &&
				(historyLoads.has(entry.id) || sessionRefs.get(String(entry.id))?.pending === true || (runLikeIds.has(entry.id) && !liveRecord));
			// token/速率取自 sessions.list 条目的投影（tokenUsage/sessionStats），
			// 复用既有列表订阅，无新增轮询（R-01-009/AC-05、R-02-004/AC-02）。
			const projection = snapshot?.byId?.[entry.id]?.projectionValues;
			const projectionStats = statsFromProjection(projection);
			if (entry.kind === "awaiting") {
				// 等待期间冻结运行停止前的最后已知统计；刷新/无留存时回退当前列表投影。
				Object.assign(entry, mergeRuntimeStats(detail?.lastRuntimeStats, projectionStats));
			}
			// 委托周期锚点（R-01-009/AC-06）：全部活动条目逐帧记账——锚点不因呈现翻转
			// （委托期与 awaiting 互转）或瞬时不可见而丢失，仅 dispose 时整体清除；周期内
			// 进度连续（含 settle 处理回合），周期外由宿主回合起点驱动（新回合归零）。
			// 半衰期不记入锚点（C-044）：每帧按最新实测累计速率现算，进度作为对完成度
			// 的实时估计允许随速率回落而回退。
			// 冷窗口兜底：快照 turnTimings 无开放回合起点（超长回合 turn/start 在尾页窗口
			// 之外）时，取 history 深翻提取的开放回合起点。
			const anchor = progressAnchor(progressAnchorById.get(entry.id) ?? null, {
				descendantActive: entry.descendantActive === true,
				// dsh 0.1.5 起快照不再携带 turnTimings：开放回合起点由宿主侧 busy 记账兜底。
				hostStartTime: live?.startTime ?? busyById.get(entry.id)?.openTurnStart ?? detail?.memoOpenTurnStart ?? null,
				now,
			});
			progressAnchorById.set(entry.id, anchor);
			if (entry.kind === "running") {
				const elapsedMs = Number.isFinite(anchor.anchor) ? Math.max(0, now - anchor.anchor) : null;
				Object.assign(entry, projectionStats, { elapsedMs });
				if (detail) {
					// 列表投影短暂缺字段时，不覆盖此前已知的有效统计。
					detail.lastRuntimeStats = mergeRuntimeStats(projectionStats, detail.lastRuntimeStats);
				}
				// 回合进度：纯时间驱动 y = t/(t+k)，半衰期每帧按最新实测速率现算，固定
				// k 下单调性由函数本身保证；k 变化时允许进度随速率回落而回退（委托周期
				// 连续、周期外回合切换归零，R-01-009/AC-06，C-014、C-044）。
				entry.progress = progressOf({ elapsedMs: elapsedMs ?? 0, halfLifeSec: progressHalfLifeSec({ rateTokS: projectionStats.rateTokS }) });
			}
			if (entry.kind === "subagent") {
				// 运行中子代理卡与主会话运行卡同口径：同一锚点状态机与进度曲线（R-01-009/AC-14）。
				const elapsedMs = Number.isFinite(anchor.anchor) ? Math.max(0, now - anchor.anchor) : null;
				if (elapsedMs !== null) {
					Object.assign(entry, projectionStats, { elapsedMs });
					if (detail) detail.lastRuntimeStats = mergeRuntimeStats(projectionStats, detail.lastRuntimeStats);
					entry.progress = progressOf({ elapsedMs, halfLifeSec: progressHalfLifeSec({ rateTokS: projectionStats.rateTokS }) });
				} else {
					// 非运行（暂停等待）：冻结最后已知统计与最近回合耗时，progress 置空隐藏
					// 进度条（R-01-009/AC-15）；刷新/无留存时回退当前列表投影。
					Object.assign(entry, mergeRuntimeStats(detail?.lastRuntimeStats, projectionStats));
					entry.elapsedMs = detail ? memoTurnDuration(detail) : null;
					entry.progress = null;
				}
			}
		}
		// 历史区时间精化（R-01-010/AC-08、AC-09）：从保留快照的 turnTimings 与已拉取的
		// history 同批事件提取最后回合结束时刻（取两者较新者），按引用 memo；均无则不提供，
		// 由 buildRecent 回退宿主列表时间。history/快照到达后经 queueSync 重绘就地精化。
		const turnEnds = {};
		for (const [id, detail] of sessionDetailsById) {
			const detailSnapshot = livenessById.get(id)?.snapshot ?? detail.snapshot ?? null;
			if (detail.memoTurnEndSnapshotOf !== detailSnapshot || detail.memoTurnEndHistoryOf !== (detail.history ?? null)) {
				detail.memoTurnEndSnapshotOf = detailSnapshot;
				detail.memoTurnEndHistoryOf = detail.history ?? null;
				const ends = [lastTurnEndFromTimings(detailSnapshot?.turnTimings), lastTurnEndFromEvents(detail.history)].filter((v) => v !== null);
				detail.memoTurnEnd = ends.length > 0 ? Math.max(...ends) : null;
			}
			if (detail.memoTurnEnd != null) turnEnds[id] = detail.memoTurnEnd;
		}
		const recentBuilt = buildRecent({ snapshot, workspaceItems, now, detailsById: sessionDetailsById, archivedIds: archivedSessionIds, completions: completeAcksById, delegatingIds, turnEnds, jobsBySession, currentId, limit: recentVisibleCount });
		recentTotal = recentBuilt.total;
		const recent = recentBuilt;
		recentHasMore = recent.length < recentTotal;
		// 最近卡统计复用运行卡的列表投影口径；耗时从已读 history 取最近完整回合的运行
		// 过程时长（busy 口径，与标题行总耗时一致，R-01-013/AC-12），缺边界时仅为当前
		// 可见历史卡安排一次既有 history 补读。
		const recentDurationFallbackIds = new Set();
		for (const entry of recent) {
			const detail = sessionDetailsById.get(entry.id);
			const elapsedMs = lastTurnDuration({ history: detail?.history ?? null });
			// 累计运行时长（R-01-020/AC-01）：最近历史卡同为标题行右侧显示；历史卡无开放回合。
			applyTotalBusy(entry, now);
			const stats = statsFromProjection(snapshot?.byId?.[entry.id]?.projectionValues, elapsedMs);
			const retained = detail?.lastRuntimeStats;
			Object.assign(entry, stats, retained ? {
				outputTokens: retained.outputTokens ?? stats.outputTokens,
				inputTokens: retained.inputTokens ?? stats.inputTokens,
				cacheHitPct: retained.cacheHitPct ?? stats.cacheHitPct,
				rateTokS: retained.rateTokS ?? stats.rateTokS,
			} : null);
			if (elapsedMs === null) recentDurationFallbackIds.add(entry.id);
		}
		// 状态年龄（R-01-002/AC-14）与历史卡相对时间同为分钟级：任一存在即保持定时器。
		syncRecentTimeClock(recent.length > 0 || active.some((entry) => entry.kind === "awaiting" && entry.awaitAge));
		// 预览只对当前显示的 recent 卡计算（活动卡不显示预览）；快照/历史引用不变时命中缓存。
		// 完成瞬间的窗口快照可能先有用户消息、后到 agent reply；缺任一预览时补读一次 history。
		const previewFallbackIds = new Set();
		for (const entry of recent) {
			const detail = sessionDetailsById.get(entry.id);
			if (!detail) continue;
			const detailSnapshot = livenessById.get(entry.id)?.snapshot ?? detail.snapshot ?? null;
			const previewsKey = detailSnapshot ?? detail.history ?? null;
			if (detail.memoPreviewsOf !== previewsKey || detail.memoPreviewsHistoryOf !== (detail.history ?? null) || !detail.memoPreviews) {
				detail.memoPreviewsOf = previewsKey;
				detail.memoPreviewsHistoryOf = detail.history ?? null;
				detail.memoPreviews = messagePreviews({ snapshot: detailSnapshot, history: detail.history });
			}
			entry.userPreview = detail.memoPreviews.userPreview || detail.previews?.userPreview || "";
			entry.agentPreview = detail.memoPreviews.agentPreview || detail.previews?.agentPreview || "";
			if (!entry.userPreview || !entry.agentPreview) previewFallbackIds.add(entry.id);
			entry.loadingPreviews = (!entry.userPreview || !entry.agentPreview) && historyLoads.has(entry.id);
		}
		// 补充数据读取优先级：当前会话最优先，活动区先于当前已显示历史页（区内按显示顺序）。
		const durationFallbackIds = new Set([
			...active.filter((entry) => entry.kind === "awaiting").map((entry) => entry.id),
			...recentDurationFallbackIds,
		]);
		// 子代理模型溯源读取时机（R-01-012/AC-17）：运行中看快照最新助手节点是否已
		// 定案（事件已落宿主日志，尾页读取必命中；工具密集期 4 行折叠窗口可能不含
		// 助手行，故直接读快照而非折叠时间线）；不在运行中则整段日志已冻结，直接读取。
		// 开局只有流式 partial 时不读，避免早读扑空。
		const subagentModelReadIds = new Set();
		for (const entry of active) {
			if (entry.kind !== "subagent") continue;
			if (!runLikeIds.has(entry.id)) {
				subagentModelReadIds.add(entry.id);
				continue;
			}
			const detail = sessionDetailsById.get(entry.id);
			const detailSnapshot = livenessById.get(entry.id)?.snapshot ?? detail?.snapshot ?? null;
			if (chatLatestAssistantSettled(detailSnapshot)) subagentModelReadIds.add(entry.id);
		}
		const detailIds = [...active, ...recent].map((entry) => entry.id);
		detailIds.sort((a, b) => Number(String(b) === String(currentId)) - Number(String(a) === String(currentId)));
		// 档位资源纪律（R-01-025/AC-01）：渲染期持续执法——进入紧凑档即拆主会话窗口；
		// 拆窗时被豁免的当前会话在切走后的下一轮渲染照常释放。幂等：主会话拆窗后
		// 不在 logSourceSubs，重复执法为无操作。
		enforceDensityDataDiscipline();
		loadNativeDetails({ ids: detailIds, previewFallbackIds, durationFallbackIds, subagentModelReadIds });
		// 累计运行时长懒回填（R-01-020/AC-05）：对可见主会话触发宿主侧存量回合补齐；
		// 宿主侧每会话单飞，重复触发由宿主合并；完成后经 busy SSE 广播推送。
		requestBusyBackfill([...active, ...recent].filter((entry) => entry.kind !== "subagent").map((entry) => entry.id));
		const visibleIds = new Set([...active, ...recent].map((entry) => entry.id));
		// 详情与 loads 记账同生命周期：离开可见集合即放行，重回可见时允许重拉/重试。
		// 锚点记账不随可见性 prune：瞬时 loading 空帧不得误清（进度重置）；陈旧条目靠
		// 耗尽宽限与 turnStart 不匹配自校正，仅在 dispose 时整体清除。
		pruneInvisibleEntries([sessionDetailsById, modelLoads, historyLoads], visibleIds);
		// 模型目录订阅同生命周期：不可见即先 unsubscribe 再除名，监听器不残留（R-01-012/AC-16）。
		pruneSubscriptions(modelDirectorySubs, visibleIds);
		pruneSubscriptions(logSourceSubs, visibleIds);
		// 会话引用同生命周期（T-170）：离开可见集合即 release retain 引用——retain 的
		// 共享代际与流随引用计数收敛，对应旧 dispose 语义。
		for (const refId of [...sessionRefs.keys()]) {
			if (!visibleIds.has(refId)) releaseSessionRef(refId);
		}
		// 重试链目标已成为当前会话（他途到达）即取消，避免过期链条拽回会话。
		cancelStaleOpenRetries({ currentId, activatedId: lastActivatedId });
		return { snapshot, listState, workspaceItems, active, activeRest, done, recent, now };
	}

	function render() {
		installFrameObserver();
		// 全局面板订阅每轮补订（R-01-006/AC-03、AC-05，C-115）：layout 服务可能晚注册
		// 或被代际替换，缺订阅时当前卡的前台/后台态只能等下一次其它事件才刷新。
		installPanelSubscription();
		// 新增呈现配置每轮渲染前刷新一次：配置通道快照（若有）与 localStorage 记忆
		// 合并成一份生效值，随后的停靠面切换与最近历史分支都读它。
		refreshPaneOptions();
		syncSidebarEntryVisibility();
		syncPaneDock();
		// 运行期重新启用（宿主插件页把 paneEnabled 改回 true）：apply 期因停用而整段跳过的
		// 右栏接线在这里补做一次。幂等由 connectSidebarRight 内部守卫保证，paneWiringAttempted
		// 记「已经尝试过」，避免每轮渲染都去 require("react")。
		if (paneOptions.paneEnabled !== false && !paneWiringAttempted) {
			paneWiringAttempted = true;
			if (rightTabDisposer === null) {
				try {
					rightReact();
					connectSidebarRight();
					// 停用期间反复换会话攒下的清扫记录一并作废：重新注册后 tab 要能被正常打开。
					rightDockSweptFor = null;
					rightDockSweepRounds = 0;
				} catch {
					rightTabDisposer = null;
					rightSlotDisposer = null;
				}
			}
		}
		// 右栏 tab 的打开时机（东家 2026-10-14 反馈「点 X 关闭后会自动重开」的修复）：
		// 只在「本轮停靠面刚从 left 变成 right」时请求打开，绝不每轮重试——用户手动关掉
		// tab 是明确的意图，插件再打开就是把面板重新推回去。首次装配（启动即右栏）由
		// syncPaneDock 的初始转换触发；请求失败（尚无在屏会话）由下面这个有界重试兜。
		if (paneDock === "right" && rightTabNeedsRequest) {
			rightTabNeedsRequest = false;
			requestRightTabWithRetry();
		}
		// 窗格总开关关闭（含运行期关闭）：把窗格、浮动开关、遮罩一并撤出，并还原中间列
		// 布局接管——这一步必须在 ensurePane 之前，否则本轮还会先建出一个窗格。
		if (paneOptions.paneEnabled === false) {
			// 右栏入口先注销：关掉已打开的 tab、摘席位、注销 tab 类型。顺序在撤窗格之前——
			// 关 tab 会卸载正文组件，本插件的窗格此时还挂在右栏宿主里，正好由它自己的
			// cleanup 摘掉；反过来先撤窗格再关 tab 只会多走一条空跑的清理。
			releaseRightDockWiring();
			sweepRightDockTabs();
			releasePaneForDisabled();
			const disabledModel = deriveActiveModel();
			// 角标与弹窗照常推进（它们与窗格无关，停用后仍是入口）。
			syncBadgeSurface(disabledModel.active, disabledModel.done);
			if (badgeModalOpen) renderBadgeModal();
			return;
		}
		// ---- 活动模型派生（窗格无关的前段） ----
		// 角标/弹窗与窗格卡片消费同一轮派生结果（R-01-026/AC-03、AC-04）：本段只读宿主
		// 快照与模块级记账，不触碰窗格 DOM，故窗格不可得（右侧栏 tab 被关闭、宿主布局
		// 缺失、hero 无会话座）时仍照常执行；窗格专属的 DOM 写入段在其后按 pane 分流。
		const pane = ensurePane();
		if (pane !== renderedPane) {
			renderedPane = pane;
			lastSig = "";
			pulseSignature = "";
			prevRenderedActiveIds = new Set();
			prevRenderedRecentIds = new Set();
			recentVisibleCount = RECENT_PAGE_SIZE;
			recentTotal = 0;
			recentHasMore = false;
			recentAppendQueued = false;
			autoScrolledCurrentId = null;
			autoScrolledCurrentCard = null;
			lastCommittedEntries = [];
			// 旧窗格已脱离文档：其在飞平移的 transitionend 不再触发，逐元素取消避免残留。
			for (const el of [...shiftCleanups.keys()]) cancelShift(el);
		}
		const { snapshot, listState, workspaceItems, active, activeRest, done, recent, now } = deriveActiveModel();
		if (pane === null) {
			// 窗格无处挂载（右侧栏 tab 被用户关闭、宿主布局未就位、hero 无会话座）：角标与
			// 弹窗仍随会话状态推进（R-01-026/AC-03、AC-04），此处不做任何窗格 DOM 写入。
			syncBadgeSurface(active, done);
			if (badgeModalOpen) renderBadgeModal();
			return;
		}
		applyLayout(pane, toggle);
		const activeList = pane.querySelector(`.${LIST_CLASS}`);
		const recentSection = pane.querySelector(`.${RECENT_CLASS}`);
		const doneSection = pane.querySelector(`.${DONE_CLASS}`);
		if (activeList === null || recentSection === null || doneSection === null) {
			// 骨架未就位同样不得让角标停摆：与窗格缺席同一条收口路径（同样不写窗格 DOM）。
			syncBadgeSurface(active, done);
			if (badgeModalOpen) renderBadgeModal();
			return;
		}

		// 三个分区的条目并集：卡片签名、工作区配色、可见集合与卸载回收共用同一口径；
		// done 与 active 互斥（由 partitionDoneEntries 保证），不会重复计入。
		const visibleEntries = [...activeRest, ...done, ...recent];
		const pulseSurface = desktopQuery.matches
			? collapsed ? "rail" : "header"
			: pane.getAttribute("data-open") === "true" ? "drawer" : "toggle";
		// 角标面在同一轮派生结果上刷新，且**位于窗格渲染签名去重之前**：面板在屏但签名未变
		// 时角标也不得停摆（R-01-026/AC-03）。
		syncBadgeSurface(active, done);
		// 弹窗开着时跟随快照重绘（计数/条目随会话状态变化，用户不必关掉重开）。
		if (badgeModalOpen) renderBadgeModal();
		// listState 参与签名：空列表从 pending/error → ready 时卡集合不变，若只比较卡片
		// 会被提前返回冻结在「加载中」/「列表加载失败」；数量胶囊可见面变化同样需要
		// 进入渲染，以便与当前可见等待卡末行重新对相（R-01-002/AC-07）。
		// 历史卡的相对活动时间与等待卡状态年龄随分钟级时钟变化，纳入签名后只在文案实际变化时重绘。
		const recentTimeSignature = recent.map((entry) => fmtRecentTime(entry.activityAt));
		const awaitAgeSignature = active
			.filter((entry) => entry.kind === "awaiting")
			.map((entry) => entry.awaitAge ?? "");
		// job 子卡的任务行时长随 1 秒时钟推进（R-01-023/AC-01）：秒桶注入渲染签名，
		// 与运行卡 totalBusyMs 的逐秒重绘同节奏，不新增时钟。
		for (const entry of visibleEntries) {
			if (entry.kind === "job") {
				entry.jobsAgeSec = Math.floor(Date.now() / 1000);
			}
		}
		// 全局面板在屏与否参与签名（R-01-006/AC-03、AC-05，C-115）：面板切换不改其它
		// 签名分量，不并入则当前卡的前台/后台态不会随页面切换刷新。
		const panelId = activePanelId();
		const foreground = panelId === null;
		// 新增功能二/三的开关与折叠态也必须参与去重：这两个字段由段头点击直接翻转
		// （不经数据变化），不含它们时点击会被下方「签名未变」短路，收起/展开不生效。
		// 恒计入折叠态（不做「历史为空则忽略」的省略）——折叠标记是与数据无关的
		// 呈现状态，历史区为空时也必须如实落到 DOM。
		const recentFoldedNow = paneOptions.recentCollapsible && paneOptions.recentCollapsed;
		// 原有签名（列表状态、卡片签名、脉冲面、历史时间文案、状态年龄、显示档位）
		// 逐字不动；新增呈现配置另起一路去重键，两者都未变才跳过本轮渲染。
		const sig = JSON.stringify([listState, cardSignature(visibleEntries), pulseSurface, recentTimeSignature, awaitAgeSignature, densityLevel, panelId]);
		// 新增呈现配置与「已完成」分区的未读集合另起一路去重键：都不经数据变化，
		// 不含它们时点击已读 / 段头折叠会被「签名未变」短路。
		const unreadDoneSig = done.map((entry) => `${entry.id}:${entry.unread === true ? 1 : 0}`).sort();
		const optionSig = `${paneOptions.recentHidden}|${recentFoldedNow}|${JSON.stringify(unreadDoneSig)}`;
		if (sig === lastSig && optionSig === lastOptionSig) return;
		// 折叠窄条态：卡片区整体 display:none，宿主只看得见窄条上的计数与提示。此状态下
		// 仍逐卡重建 DOM、量取矩形，量的全是 0，写进去也无人可见——整段写入跳过，改由窄条
		// 自身的计数同步承担可见信息（下方 syncBadgeSurface 已在本函数前段跑过）。
		// 签名照常提交：已呈现内容与上一轮一致，展开时由 lastSig 的一致性保证不会错配。
		if (collapsed) {
			// 窄条唯一可见信息是数量标识与脉冲态：走与完整渲染同一段同步，
			// 卡片区不重建、不测量。
			pulseSignature = syncPaneCounts(pane, listState, active, pulseSurface);
			pane.toggleAttribute("data-collapsed", true);
			// 刻意不提交 lastSig：本轮没有把卡片 DOM 更新到当前数据，若把签名记成"已渲染"，
			// 展开时同签名会被短路，卡片永久停在折叠前的旧内容。不提交则每轮都会走到这里，
			// 代价只是重算一次签名与一次计数同步（数量级与折叠前一致）。
			return;
		}
		const colorByWorkspace = resolveWorkspaceColors(visibleEntries.map((entry) => entry.workspaceKey));
		// 跨区迁移（双向，R-01-010/AC-07）：DOM 写入前量取旧卡矩形并克隆 ghost。
		// 三个分区两两可达：活动 ↔ 历史（既有判定逐字保留）、活动 ↔ 已完成（新增分区）、
		// 已完成 ↔ 历史（用户点「移入历史」确认完成卡）。新增两条按「完成提醒进入分区」
		// 与「确认后离开分区」的用户路径成对给出，动画由同一 ghost/FLIP 机制承担。
		const migrations = [
			...movedToRecentIds(prevRenderedActiveIds, active, recent).map((id) => ({ id, from: cardsById, to: recentCardsById })),
			...movedToActiveIds(prevRenderedRecentIds, active, recent).map((id) => ({ id, from: recentCardsById, to: cardsById })),
			...movedToDoneIds(prevRenderedActiveIds, activeRest, done).map((id) => ({ id, from: cardsById, to: doneCardsById })),
			...movedToDoneIds(prevRenderedDoneIds, done, activeRest).map((id) => ({ id, from: doneCardsById, to: cardsById })),
			...movedToDoneIds(prevRenderedDoneIds, done, recent).map((id) => ({ id, from: doneCardsById, to: recentCardsById })),
		];
		for (const { id } of migrations) autoScrollSkipIds.add(String(id));
		// 卡带焦点迁往下一区时，把键盘焦点交给其上一个仍在「活动呈现集合」的卡片；
		// 若迁移卡已在首位，则退到下一张，避免焦点落到历史区或 body。
		// 活动呈现集合 = 活动区 + 「已完成」区（都是持焦点卡片所在的区，文档序亦然）——
		// 完成后卡片整体搬进「已完成」区，让位对象必须同口径扩展，否则活动区一空就没有
		// 可落焦的邻居（焦点掉到 body）。
		let focusAfterMigrationId = null;
		const focusedElement = document.activeElement;
		const focusableEntries = [...activeRest, ...done];
		const activeIds = new Set(focusableEntries.map((entry) => String(entry.id)));
		const focusableCards = () => [
			...activeList.querySelectorAll(`.${CARD_CLASS}`),
			...doneSection.querySelectorAll(`.${CARD_CLASS}`),
		];
		for (const { id, from } of migrations) {
			if (from !== cardsById && from !== doneCardsById) continue;
			const source = from.get(id)?.el;
			if (source === undefined || !source.contains(focusedElement)) continue;
			const activeCards = focusableCards();
			const sourceIndex = activeCards.indexOf(source);
			if (sourceIndex < 0) continue;
			const target = activeCards
				.slice(0, sourceIndex)
				.reverse()
				.find((card) => activeIds.has(String(card.dataset.sessionId)))
				?? activeCards.slice(sourceIndex + 1).find((card) => activeIds.has(String(card.dataset.sessionId)));
			focusAfterMigrationId = target?.dataset.sessionId ?? null;
			break;
		}
		const movePlans = prepareMoveGhosts(migrations);
		// 迁移帧内位置受影响的其它卡片与历史区段头：DOM 写入前量取当前视觉矩形
		// （R-01-010/AC-10）；reduced-motion 下 movePlans 为空，FLIP 量取整体跳过。
		const shiftRects = movePlans.length > 0 ? snapshotShiftRects() : null;

		// 逐卡异常隔离：一张卡渲染抛错不得冻结其余卡片（此前签名先于循环提交，
		// 故障卡及其后全部卡片永久滞留旧内容——历史卡因此停在过去的首条消息
		// fallback 标题，与左侧栏脱节）；本轮有失败则不提交签名，下一次同步整体
		// 重试——瞬时异常自愈，持续异常只滞留故障卡本身（R-01-013/AC-02）。
		let renderOk = true;
		const aliveActive = new Set();
		for (const [index, entry] of activeRest.entries()) {
			try {
				renderCardIntoList(activeList, entry, cardsById, index, 1, colorByWorkspace, foreground);
			} catch (error) {
				renderOk = false;
				logCardRenderError(entry.id, error);
			}
			// 渲染失败的卡同样计为存活：保留最后内容在位（下轮重试自愈），
			// 不得被 pruneCards 摘除后每轮重建闪烁。
			aliveActive.add(entry.id);
		}
		pruneCards(cardsById, aliveActive);
		// 全部卡片写入后统一测量绘制母会话轨道（单元素连续轨道，零拼接接缝）。
		syncTracks(activeList, activeRest, cardsById);
		ensureListStatus(activeList, activeRest.length === 0, listState === "loading" ? "加载中…" : listState === "error" ? "列表加载失败" : "暂无活动会话", { loading: listState === "loading" });
		// 「已完成」分区：位于活动区与历史区之间（DOM 序为 已完成 → 最近历史）。
		// 只在有新内容时出现（无完成条目且无卡时整段隐藏），与历史区同一语义。
		const aliveDone = new Set();
		for (const [index, entry] of done.entries()) {
			try {
				const rec = renderCardIntoList(doneSection, entry, doneCardsById, index, 1, colorByWorkspace, foreground);
				// 历史区同源用法：拿到复用记录以就地调整呈现（此处暂不需要额外写入，
				// 保留绑定形态与历史区一致，便于后续按条目追加）。
				void rec;
			} catch (error) {
				renderOk = false;
				logCardRenderError(entry.id, error);
			}
			aliveDone.add(entry.id);
		}
		pruneCards(doneCardsById, aliveDone);
		doneSection.hidden = listState === "ready" && done.length === 0;
		// 停靠面相关的控件态每轮同步一次：右栏停靠时标题行折叠退场（CSS 隐藏提示 +
		// JS 摘按钮语义），切回左列要恢复；设置弹层里的复选框也随之对齐生效配置。
		paneControlSync?.();
		// 段头文字按有无内容写入：整段隐藏时清空文字。paneRegions（e2e）用 textContent
		// 切分区域，隐藏元素的文字同样计入——「已完成」这一串在空分区时不得出现在
		// 活动区文案里，否则既有的「确认后活动区不再含『已完成』」断言会误判。
		const doneHeadText = doneSection.querySelector(".dap-done-head span");
		if (doneHeadText !== null) {
			const wantText = doneSection.hidden ? "" : "已完成";
			if (doneHeadText.textContent !== wantText) doneHeadText.textContent = wantText;
		}
		// 一键已读按钮的显隐按「本帧是否还有未读完成条目」（R-01-026/AC-13）：全部已读或
		// 分区为空时整枚隐藏——没有可标记的对象时不摆一个点了没反应的按钮。
		const readAllBtn = doneSection.querySelector(".dap-read-all");
		if (readAllBtn !== null) {
			const unreadDone = done.filter((entry) => entry.unread === true).length;
			const readAllLabel = `全部标记为已读（${unreadDone}）`;
			readAllBtn.hidden = doneSection.hidden || unreadDone === 0;
			if (readAllBtn.textContent !== "全部已读") readAllBtn.textContent = "全部已读";
			if (readAllBtn.getAttribute("aria-label") !== readAllLabel) readAllBtn.setAttribute("aria-label", readAllLabel);
			if (readAllBtn.title !== readAllLabel) readAllBtn.title = readAllLabel;
		}
		// 「全部移入历史」入口（R-01-026/AC-14）：分区里有完成提醒就显示（与未读无关——
		// 未读的卡也能被一次确认掉），可访问名称给出条数；分区为空时整枚隐藏。
		const doneAllBtn = doneSection.querySelector(".dap-done-all");
		if (doneAllBtn !== null) {
			const doneAllLabel = `全部标记为已读并移入历史（${done.length}）`;
			doneAllBtn.hidden = doneSection.hidden || done.length === 0;
			if (doneAllBtn.textContent !== "全部移入历史") doneAllBtn.textContent = "全部移入历史";
			if (doneAllBtn.getAttribute("aria-label") !== doneAllLabel) doneAllBtn.setAttribute("aria-label", doneAllLabel);
			if (doneAllBtn.title !== doneAllLabel) doneAllBtn.title = doneAllLabel;
		}
		const aliveRecent = new Set();
		// 新增功能三：收起态只停用卡片呈现，卡片逻辑与容器照旧——分页计数、
		// 迁移量取与历史卡渲染链路不变，避免折叠与分页两套状态机互相纠缠。
		const recentFolded = recentFoldedNow;
		// 历史区容器首个子节点是段头（.dap-recent-head），卡片从 offset 1 开始。
		for (const [index, entry] of recent.entries()) {
			try {
				renderCardIntoList(recentSection, entry, recentCardsById, index, 1, colorByWorkspace, foreground);
				if (rec?.el !== undefined) rec.el.hidden = recentFolded;
			} catch (error) {
				renderOk = false;
				logCardRenderError(entry.id, error);
			}
			aliveRecent.add(entry.id);
		}
		pruneCards(recentCardsById, aliveRecent);
		if (recentSection !== null) {
			// 新增功能二：隐藏最近历史——置位时整段（含分隔线与段头）不呈现；
			// 未置位时保留既有判定（列表就绪且无历史卡则整段隐藏，原行为逐字不变）。
			recentSection.hidden = paneOptions.recentHidden || (listState === "ready" && recent.length === 0);
			// 段头承载折叠开关：关闭折叠能力时不可点、无指针光标、不报展开态。
			recentSection.toggleAttribute("data-recent-folded", recentFolded);
			const recentHead = recentSection.querySelector(".dap-recent-head");
			if (recentHead !== null) {
				const foldable = paneOptions.recentCollapsible;
				recentHead.toggleAttribute("data-foldable", foldable);
				recentHead.setAttribute("role", foldable ? "button" : "presentation");
				recentHead.setAttribute("tabindex", foldable ? "0" : "-1");
				const expanded = foldable ? (recentFolded ? "false" : "true") : null;
				if (expanded === null) recentHead.removeAttribute("aria-expanded");
				else recentHead.setAttribute("aria-expanded", expanded);
			}
			ensureListStatus(recentSection, listState !== "ready" && recent.length === 0, listState === "loading" ? "加载中…" : "列表加载失败", { loading: listState === "loading" });
			const recentMore = recentSection.querySelector(".dap-recent-more");
			if (recentMore !== null) {
				recentMore.hidden = !recentHasMore;
				recentMore.disabled = recentAppendQueued;
			}
		}
		runMoveGhosts(movePlans);
		if (shiftRects !== null) runShiftAnimations(shiftRects);
		const scrollEl = pane.querySelector(".dap-scroll");
		if (focusAfterMigrationId !== null) {
			const targetCard = (cardsById.get(focusAfterMigrationId) ?? doneCardsById.get(focusAfterMigrationId))?.el ?? null;
			// 聚焦即让浏览器把目标带进视口（不传 preventScroll）——与既有行为一致：
			// 焦点从被移除的旧卡交棒时，本来就是这次隐式滚动在保证键盘用户看得见焦点。
			targetCard?.focus();
			// 焦点落位后由本插件显式把目标滚入视口：焦点从 DOM 中移除的旧卡交棒时
			// 不触发浏览器默认滚动，不补滚会让接收焦点的卡片停在视口外。
			if (targetCard !== null) {
				// 让位定位：跨区迁移后布局要数百毫秒才收敛（卡片搬进搬出、空态占位挂载、
				// 迁移动画收口，实测焦点卡在首帧可见、约 400ms 后已滑出视口 758px）。
				// 故用「墙钟截止 + 逐帧复核」：窗内只要不完全可见就重定位，超窗即止。
				// 只操作窗格自己的滚动容器（scrollCardIntoView），不波及外层滚动。
				focusHandoffId = String(focusAfterMigrationId);
				focusHandoffUntil = Date.now() + FOCUS_HANDOFF_MS;
				focusHandoffActive = true;
				const settleFocusTarget = () => {
					if (disposed || !targetCard.isConnected) {
						focusHandoffActive = false;
						return;
					}
					const viewport = scrollEl.getBoundingClientRect();
					const rect = targetCard.getBoundingClientRect();
					const fullyVisible = rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1;
					if (!fullyVisible) scrollCardIntoView(scrollEl, targetCard, "auto");
					if (Date.now() >= focusHandoffUntil) {
						// 收敛窗结束：释放自动定位并重置其记账，让下一次数据变化按新位置判定。
						focusHandoffActive = false;
						focusHandoffId = null;
						focusHandoffUntil = 0;
						autoScrolledCurrentId = null;
						autoScrolledCurrentCard = null;
						queueSync();
						return;
					}
					requestAnimationFrame(settleFocusTarget);
				};
				settleFocusTarget();
			}
		}
		// 迁移帧不做自动定位：本帧的滚动位置由焦点让位（上一段）负责，两者同时写入会
		// 互相推翻——自动定位把刚接棒的邻居推出视口，键盘用户看不到焦点（实测回归）。
		// 让位窗内每次渲染都把焦点卡滚回视口（布局仍在变化），自动定位整体让位。
		if (focusHandoffActive) {
			if (Date.now() > focusHandoffUntil || focusHandoffId === null) {
				focusHandoffActive = false;
				focusHandoffId = null;
				focusHandoffUntil = 0;
				// 释放后重置自动定位记账，让下一次数据变化按新位置重新判定。
				autoScrolledCurrentId = null;
				autoScrolledCurrentCard = null;
				queueSync();
			} else {
				const handoffCard = (cardsById.get(focusHandoffId) ?? doneCardsById.get(focusHandoffId))?.el ?? null;
				if (handoffCard === null || !handoffCard.isConnected) {
					focusHandoffActive = false;
					focusHandoffId = null;
					focusHandoffUntil = 0;
				} else {
					const viewport = scrollEl.getBoundingClientRect();
					const rect = handoffCard.getBoundingClientRect();
					if (rect.top < viewport.top - 1 || rect.bottom > viewport.bottom + 1) {
						handoffCard.scrollIntoView({ block: "nearest", behavior: "auto" });
					}
				}
			}
		} else {
			ensureCurrentCardVisible(scrollEl, currentIdOf(snapshot));
		}
		// 区域已有条目但列表仍在途时，在区头部显示行内加载指示（R-01-014/AC-01）。
		const headerEl = pane.querySelector(".dap-titlebar");
		const recentHeadEl = recentSection?.querySelector(".dap-recent-head") ?? null;
		for (const [head, hasItems] of [[headerEl, active.length > 0], [recentHeadEl, recent.length > 0]]) {
			if (head === null) continue;
			const spin = head.querySelector(".dap-spinner");
			if (listState === "loading" && hasItems) {
				if (spin === null) head.prepend(makeEl("span", "dap-spinner"));
			} else {
				spin?.remove();
			}
		}

		const nextPulseSignature = syncPaneCounts(pane, listState, active, pulseSurface);
		pane.toggleAttribute("data-collapsed", collapsed);
		const headerExpanded = collapsed ? "false" : "true";
		if (headerEl !== null && headerEl.getAttribute("aria-expanded") !== headerExpanded)
			headerEl.setAttribute("aria-expanded", headerExpanded);
		// 历史分页只由底部按钮显式触发；追加只排队一帧，避免重复点击造成重复增长
		//（R-01-019/AC-01～AC-03）。

		// 渲染签名在整轮 DOM 写入全部成功后提交：任何一步失败都保留下一轮
		// 同步重试的机会，避免故障被签名吞掉后卡片永久滞留（R-01-013/AC-02）。
		// lastCommittedEntries 同点登记（T-189）：时钟帧补写的条目快照与 lastSig
		// 同生命周期——失败帧保留上一成功帧，时钟帧据此续写上一成功帧的叶子。
		if (renderOk) {
			lastSig = sig;
			lastOptionSig = optionSig;
			lastCommittedEntries = visibleEntries;
			pulseSignature = nextPulseSignature;
			prevRenderedActiveIds = new Set(activeRest.map((entry) => String(entry.id)));
			prevRenderedDoneIds = new Set(done.map((entry) => String(entry.id)));
			prevRenderedRecentIds = new Set(recent.map((entry) => String(entry.id)));
		}
		// 锚定补偿（R-01-021/AC-01）：档位切换的渲染落地后量测当前选中卡的新位置并
		// 补偿 scrollTop，使当前卡顶部回到切换前相对视口的位置；补偿量超滚动边界时
		// 由浏览器钳制（以当前卡不滚出可视范围为准）。沉降窗内逐帧补偿：dsh 0.2.0
		// 起切回高档位的窗口经 retain→ready 异步重建，时间线内容分多帧长回，单帧
		// 补偿会漏掉后期增长（T-170 审核修复回归）；位置稳定（残差 ≤1px）或超窗
		// （1500ms）即撤，避免与用户手动滚动长期对抗。
		if (pendingDensityAnchor !== null) {
			const scrollEl = pane.querySelector(".dap-scroll");
			// 补偿按当前 DOM 的 data-current 卡实时定位：跨区迁移等渲染可能重建卡片
			// 元素，不持有旧引用（量测恒为 attached 节点）。
			const currentCard = scrollEl?.querySelector(".dap-card[data-current]") ?? null;
			if (scrollEl !== null && currentCard !== null) {
				const viewportTop = scrollEl.getBoundingClientRect().top;
				const shiftedTop = currentCard.getBoundingClientRect().top - viewportTop;
				// 仅按沉降窗超时撤除（T-170）：窗口重建分多帧长回且成簇到达，帧间
				// 空隙的「稳定帧」不可作为撤除依据——提前撤除会让后续突增失偿。
				scrollEl.scrollTop += shiftedTop - pendingDensityAnchor;
				if (Date.now() > densityAnchorDeadline) {
					pendingDensityAnchor = null;
					densityAnchorDeadline = 0;
				}
			} else {
				pendingDensityAnchor = null;
				densityAnchorDeadline = 0;
			}
		}
	}

	// ---- 打开会话（dsh 0.2.0 经 uiWorkspace.openSession 导航，currentId 驱动重试链） ----
	// 打开重试链上限（东家 2026-10-14 反馈「点击后一直闪烁」）：原为 60 次 × 500ms
	// = 30 秒，期间 data-opening（0.9s 无限闪烁动画）一直挂在卡片上；用户看到的就是
	// 「点过的卡一直在闪」。改为 6 次 × 500ms 约 2.5 秒——足够覆盖宿主切换会话的
	// 常规延迟与右栏/移动端的异步重建，又不会让失败链长时间闪下去。
	const MAX_OPEN_ATTEMPTS = 6;
	function cardElFor(sessionId) {
		return document.querySelector(`[${PANE_ATTR}] [data-session-id="${escapeCssString(sessionId)}"]`);
	}
	function cancelOpenRetry(sessionId) {
		const state = openRetryStates.get(sessionId);
		if (state !== undefined) {
			state.cancelled = true;
			if (state.timer !== null) clearTimeout(state.timer);
			openRetryStates.delete(sessionId);
		}
		cardElFor(sessionId)?.removeAttribute("data-opening");
	}
	/** 按最新意图批量取消过期重试链：目标已到达（currentId 命中）或已被新激活取代。 */
	function cancelStaleOpenRetries({ currentId = null, activatedId = null } = {}) {
		for (const id of [...openRetryStates.keys()])
			if (shouldCancelOpenRetry({ targetId: id, currentId, activatedId })) cancelOpenRetry(id);
	}
	function scheduleOpenRetry(sessionId, attempt) {
		if (disposed || openRetryStates.has(sessionId)) return;
		const state = { cancelled: false, timer: null };
		openRetryStates.set(sessionId, state);
		let refreshed;
		try {
			refreshed = sessions?.refresh?.();
		} catch {}
		Promise.resolve(refreshed)
			.catch(() => {})
			.finally(() => {
				if (
					disposed ||
					state.cancelled ||
					openRetryStates.get(sessionId) !== state
				)
					return;
				state.timer = setTimeout(() => {
					if (disposed || state.cancelled) return;
					openRetryStates.delete(sessionId);
					attemptOpen(sessionId, attempt);
				}, 500);
			});
	}
	// dsh 0.2.0 导航目标（T-170）：子代理行以持久父地址寻址（T-151 语义后继——宿主
	// 仍按地址校验子代理会话路由）；地址不可得（母会话投影未拉取）时以裸 id 发起，
	// 重试链在投影到达后自然命中。
	function openTargetFor(sessionId) {
		const listSnap = getSnapshot(sessions, "list");
		const byId = listSnap?.byId ?? {};
		if (!isSubagentRow(byId[sessionId], byId)) return sessionId;
		try {
			return sessions?.subagentAddress?.(String(sessionId)) ?? sessionId;
		} catch {
			return sessionId;
		}
	}
	function attemptOpen(sessionId, attempt) {
		// 过期链条（目标已到达 / 已被新激活意图取代）不再发起 open，防止拽回会话；
		// 到达（currentId 命中本目标）即视为导航成功并收链。
		const currentId = currentIdOf(getSnapshot(sessions, "list"));
		if (shouldCancelOpenRetry({ targetId: sessionId, currentId, activatedId: lastActivatedId })) {
			cancelOpenRetry(sessionId);
			return;
		}
		// data-opening 只在「首次发起」时挂上：重试期间重复挂/摘会让闪烁动画反复重启，
		// 视觉上更像故障。重试沿用同一个属性，直到收链（到达 / 取消 / 超限）才摘除。
		const el = cardElFor(sessionId);
		if (el !== null && attempt === 0) el.setAttribute("data-opening", "");

		// dsh 0.2.0（T-170）：导航经 uiWorkspace.openSession（内部以 source "mainView"
		// retain 并驱动外壳 selection，替代已删除的 sessions.open）。发起不等于到达：
		// 到达判定交给 currentId 驱动的取消链（同步循环每帧 cancelStaleOpenRetries
		// 与本重试链共用 shouldCancelOpenRetry），data-opening 随取消/到达摘除；
		// 未到达则 500ms 后重发导航（MAX_OPEN_ATTEMPTS 封顶）。
		// 移动端抑制（R-01-005/AC-01）：宿主 composer 聚焦 effect 与 selection 同一
		// 提交周期发生，抑制必须在发起导航时即武装（blur + 捕获期 focusin 拦截窗），
		// 不能等到达判定——0.1.5 的「成功后抑制」时序在 0.2.0 会晚于宿主聚焦。
		// 窗宽分档（T-170 审核发现 5）：首发沿用 1200ms 全窗；重试只武装 60ms
		// 窄窗——失败的尝试不触发 selection 变更、宿主不聚焦，宽窗只会在失败链
		// 期间连续吞掉用户聚焦；窄窗仍覆盖成功尝试的同一提交周期聚焦 effect。
		const suppressFocus = !desktopQuery.matches;
		openSession(ctx.get("uiWorkspace"), openTargetFor(sessionId));
		if (suppressFocus) suppressComposerAutofocus(document, setTimeout, attempt === 0 ? 1200 : 60);
		if (attempt < MAX_OPEN_ATTEMPTS) scheduleOpenRetry(sessionId, attempt + 1);
		else cancelOpenRetry(sessionId);
	}
	// ---- 观察者：只监听宿主结构与 conversation seat 的流式 DOM ----
	let bodyObserver = null;
	/** 祖先链观察者：center → body 逐级一个，任一级断裂即重装。 */
	let ancestorObservers = [];
	function disconnectAncestorObservers() {
		for (const observer of ancestorObservers) observer.disconnect();
		ancestorObservers = [];
	}
	let centerObserver = null;
	let conversationObserver = null;
	let observedCenter = null;
	let observedSeat = null;

	function installFrameObserver() {
		const seat = document.querySelector(CONVERSATION_SELECTOR);
		const center = seat?.parentElement ?? null;
		if (center === null) {
			disconnectAncestorObservers();
			centerObserver?.disconnect();
			conversationObserver?.disconnect();
			centerObserver = null;
			conversationObserver = null;
			observedCenter = null;
			observedSeat = null;
			bodyObserver?.observe(document.body, { childList: true, subtree: true });
			return false;
		}
		if (center === observedCenter && seat === observedSeat) return true;

		disconnectAncestorObservers();
		centerObserver?.disconnect();
		conversationObserver?.disconnect();

		if (center.parentElement === null) {
			bodyObserver?.observe(document.body, { childList: true, subtree: true });
			return false;
		}
		// 观察 center → body 的整条祖先链：外壳替换任一级祖先（含高于 parent 的
		// 视图级重挂载）都会命中对应观察者，断裂即重装 + 重绘（GF2 自愈）。
		for (let ancestor = center.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
			const observer = new MutationObserver(() => {
				if (
					!center.isConnected ||
					document.querySelector(CONVERSATION_SELECTOR)?.parentElement !== center
				) {
					installFrameObserver();
					queueSync();
				}
			});
			observer.observe(ancestor, { childList: true });
			ancestorObservers.push(observer);
		}

		// 观察 center 的直接子节点（seat/pane 重挂载）；不观察 pane 子树。全局面板
		// 切换由槽座子树的 entry 替换唤醒，不再依赖宿主标记做显隐判断
		// （R-01-007/AC-03，C-114）。
		centerObserver = new MutationObserver(() => {
			const nextSeat = document.querySelector(CONVERSATION_SELECTOR);
			if (nextSeat?.parentElement !== center) {
				installFrameObserver();
			} else if (nextSeat !== seat) {
				// 中间列未换但槽容器被宿主原地替换：流式观察者换绑到新节点，
				// 不整层重装（旧节点已脱离 DOM，留着会让流式 childList 更新丢失）。
				conversationObserver?.disconnect();
				conversationObserver = new MutationObserver(queueSync);
				conversationObserver.observe(nextSeat, { childList: true, subtree: true });
				observedSeat = nextSeat;
			}
			queueSync();
		});
		centerObserver.observe(center, { childList: true });

		// 流式更新只来自会话 seat；pane 自身的文字/属性写入不会再触发重绘。
		conversationObserver = new MutationObserver(queueSync);
		conversationObserver.observe(seat, { childList: true, subtree: true });
		observedCenter = center;
		observedSeat = seat;
		bodyObserver?.disconnect();
		return true;
	}

	// 槽座迟到时用 DOM 通知唤醒一次；找到宿主后立即断开 body 全树观察。
	bodyObserver = new MutationObserver(() => {
		if (installFrameObserver()) queueSync();
	});
	bodyObserver.observe(document.body, { childList: true, subtree: true });
	installFrameObserver();

	// ---- 交互：移动端抽屉开关、弹窗收起、桌面折叠 ----
	function onToggleClick() {
		let pane = document.querySelector(`[${PANE_ATTR}]`);
		if (pane === null) {
			// 宿主视图替换窗口期/绑定失败时窗格可能缺失：先补绑再开合，开关不得静默无响应
			// （真机宿主重渲染节奏与桌面不同，此窗口期在触屏上更易被命中，R-01-008/AC-01）。
			pane = ensurePane();
			if (pane === null) {
				console.warn("[dsh-activity-pane] 窗格挂载点不存在（main 槽容器未就绪），已忽略本次开关点击");
				return;
			}
		}
		const open = pane.getAttribute("data-open") !== "true";
		togglePane(open);
	}
	toggle.addEventListener("click", onToggleClick);
	// 透明遮罩位于抽屉与开关之下，能到达遮罩的点击均为抽屉外部，点击即收起。
	const unbindBackdrop = bindBackdropDismiss(backdrop, () => togglePane(false));
	const onResize = () => queueSync();
	desktopQuery.addEventListener("change", onResize);

	installPanelSubscription();
	installServiceSubscriptions();
	// 可选接线：宿主设置通道（三项新增配置的第一优先来源）与宿主右侧栏 tab
	// （面板位置=right 的呈现载体）。两者都不进 inject，缺席即整段跳过；
	// 右栏接线前置 require("react") 探测，运行时缺失时退化为仅左列呈现。
	try {
		connectHostConfig();
		// 右栏接线的两段前置（react 运行时探测 + tab/席位注册）都只在启用时做：停用态
		// 连 require("react") 都不发生，右栏成本为零而不只是「少渲染」。
		// 「已尝试」只在真的尝试过之后置位：启动即停用时不置位，留给 render 的补接线块
		// 在用户从插件页把窗格打开的那一刻补做一次（否则该项一旦置位就再没机会接线）。
		if (effectivePaneOption("paneEnabled") !== false) {
			rightReact();
			connectSidebarRight();
			paneWiringAttempted = true;
		}
		// 插件页设置卡片：无论窗格启用与否都要挂——它是停用之后唯一能把它开回来的
		// 入口（窗格本身不在屏，弹层里也就没有入口）。
		connectPaneSettingsSlot();
		// 宿主侧栏三状态角标（入口行 + 面板正文）：同样软接线，services 缺席即跳过。
		// 入口开关默认开启；关闭时不注册，后续经窗格设置或宿主插件页打开时由
		// render 里的 syncSidebarEntryVisibility 补注册。
		if (effectivePaneOption("sidebarEntryEnabled") !== false) connectStatusBadges();
	} catch {
		rightTabDisposer = null;
		rightSlotDisposer = null;
	}
	queueSync();

	const cleanup = () => {
		disposed = true;
		frameObserver?.disconnect();
		frameObserver = null;
		observedFrame = null;
		sessionUnsubscribe?.();
		workspaceUnsubscribe?.();
		pendingUnsubscribe?.();
		panelUnsubscribe?.();
		layoutService = null;
		acksSource?.close();
		acksSource = null;
		busySource?.close();
		busySource = null;
		document.removeEventListener("visibilitychange", onBusyVisibilityResume);
		window.removeEventListener("pageshow", onBusyPageShow);
		document.removeEventListener("visibilitychange", onVisibilityResume);
		window.removeEventListener("pageshow", onPageShow);
		document.removeEventListener("visibilitychange", onSyncVisibilityResume);
		window.removeEventListener("pageshow", onSyncPageShow);
		// 可选接线回收：配置控制器订阅、右栏 tab 类型与正文席位、右栏挂载点引用。
		try {
			configUnsubscribe?.();
		} catch {}
		configUnsubscribe = null;
		configController = null;
		hostConfigValue = null;
		try {
			paneSettingsDisposer?.();
		} catch {}
		paneSettingsDisposer = null;
		try {
			rightSlotDisposer?.();
		} catch {}
		rightSlotDisposer = null;
		try {
			rightTabDisposer?.();
		} catch {}
		rightTabDisposer = null;
		sidebarRightHost = null;
		// 宿主侧栏角标入口行随卸载注销（面板正文注册同样由该 disposer 一并回收）。
		try {
			badgePanelDisposer?.();
		} catch {}
		badgePanelDisposer = null;
		badgeWiringTried = false;
		lastBadgeCounts = null;
		lastBadgeSig = "";
		// 弹窗回收：摘文档级监听、关闭弹窗并移除其 DOM。入口行的 click 监听挂在
		// 宿主行按钮上，由注册它的 React effect 卸载时自行清理（badgePanelDisposer
		// 一注销，宿主即卸载 glyph 组件，effect 清理随之执行）。
		document.removeEventListener("keydown", onBadgeModalKeydown, true);
		setBadgeModalOpen(false);
		badgeModalEl?.remove();
		badgeModalEl = null;
		badgeModalGroups = null;
		badgeModalReturnFocus = null;
		// 交互提醒浮层回收：摘窗口监听并移除 DOM（条目复用单元一并丢弃）。
		window.removeEventListener("resize", onInteractionPromptResize);
		closeInteractionPrompt();
		interactionPromptEl?.remove();
		interactionPromptEl = null;
		interactionPromptItems.clear();
		interactionPromptBatch = "";
		// 内嵌执行列表回收：断开侧栏 nav 观察者并移除列表节点与条目复用单元。
		sideRunNavObserver?.disconnect();
		sideRunNavObserver = null;
		sideRunObservedNav = null;
		sideRunEl?.remove();
		sideRunEl = null;
		sideRunCountEl = null;
		sideRunListEl = null;
		sideRunItems.clear();
		sideRunSig = "";
		sideRunAutoReadIds.clear();
		sideRunAutoReadLastCurrentId = null;
		sideRunAutoReadSeen = false;
		document.removeEventListener("visibilitychange", onConnectionVisibilityResume);
		window.removeEventListener("pageshow", onConnectionPageShow);
		completeAcksById.clear();
		busyById.clear();
		busyVersion += 1;
		busyRequestedIds.clear();
		busyRetryAtById.clear();
		if (clockTimer !== null) clearInterval(clockTimer);
		if (recentTimeTimer !== null) clearInterval(recentTimeTimer);
		if (syncThrottleTimer !== null) clearTimeout(syncThrottleTimer);
		lastCommittedEntries = [];
		// 流式派生合并窗口：逐 detail 清理在途 timer（T-127）。
		for (const detail of sessionDetailsById.values()) {
			if (detail.logDeriveTimer) clearTimeout(detail.logDeriveTimer);
		}
		if (e2eListReleaseTimer !== null) clearTimeout(e2eListReleaseTimer);
		for (const [timer, resolve] of e2eModelDelayWaiters) {
			clearTimeout(timer);
			resolve(null);
		}
		e2eModelDelayWaiters.clear();
		for (const [, rec] of livenessById) {
			try {
				rec.unsubscribe?.();
			} catch {}
		}
		livenessById.clear();
		// 卸载即全量退订：空可见集合驱动 pruneSubscriptions 先 unsubscribe 再除名。
		pruneSubscriptions(modelDirectorySubs, new Set());
		pruneSubscriptions(logSourceSubs, new Set());
		// 会话引用与 jobs roster 订阅随卸载全量释放（dsh 0.2.0 retain/流语义，T-170）。
		releaseAllSessionRefs();
		stopAllJobWatches();
		jobsUnsubscribe?.();
		jobsUnsubscribe = null;
		progressAnchorById.clear();
		loadQueue.length = 0;
		loadInflight = 0;
		for (const rec of cardsById.values()) rec.unbind?.();
		for (const rec of doneCardsById.values()) rec.unbind?.();
		for (const rec of recentCardsById.values()) rec.unbind?.();
		cardsById.clear();
		doneCardsById.clear();
		prevRenderedDoneIds = new Set();
		doneEntriesById.clear();
		sideEntriesById.clear();
		linkedReadPending.clear();
		recentCardsById.clear();
		for (const sessionId of openRetryStates.keys()) cancelOpenRetry(sessionId);
		openRetryStates.clear();
		releaseDetachedPaneBinding(true);
		renderedPane = null;
		bodyObserver?.disconnect();
		disconnectAncestorObservers();
		centerObserver?.disconnect();
		conversationObserver?.disconnect();
		trackResizeObserver.disconnect();
		observedTrackList = null;
		// 卸载时取消未执行的滚动重对齐并清空轨道上下文，避免回调落到已移除列表。
		if (trackSyncHandle !== null) cancelAnimationFrame(trackSyncHandle);
		trackSyncHandle = null;
		trackContext = null;
		trackedLayer = null;
		trackEls.clear();
		for (const [id, ghost] of [...moveGhostsById]) removeMoveGhost(id, ghost);
		for (const el of [...shiftCleanups.keys()]) cancelShift(el);
		observedCenter = null;
		toggle.removeEventListener("click", onToggleClick);
		unbindBackdrop();
		backdrop.remove();
		desktopQuery.removeEventListener("change", onResize);
		const seat = document.querySelector(CONVERSATION_SELECTOR);
		if (seat !== null && seat.parentElement !== null) {
			const center = seat.parentElement;
			resetCenterColumn(center);
			resetContentFlex(mainContentFlexItem(center, seat));
		}
		toggle.remove();
		document.querySelector(`[${PANE_ATTR}]`)?.remove();
		style.remove();
		if (document[INSTANCE_KEY] === cleanup) delete document[INSTANCE_KEY];
		if (globalThis[INSTANCE_KEY] === cleanup) delete globalThis[INSTANCE_KEY];
	};
	document[INSTANCE_KEY] = cleanup;
	globalThis[INSTANCE_KEY] = cleanup;
	return cleanup;
}

module.exports = { name, inject, apply };
