# dsh-live-sessions

DeepSeek Harness Web 侧栏插件：用左侧「活动会话」入口与内嵌「正在执行」列表，集中查看运行中、需要交互、已完成未读和出错未读的主会话。

## 界面预览

> 截图来自隔离测试页：页面加载本仓库构建出的真实 `.dsh-plugin/client.js`，宿主侧栏、主题与测试会话数据为页面模拟。

内嵌「正在执行」列表：

![侧栏内嵌正在执行列表](assets/screenshots/sidebar-execution-list.png)

点击左侧「活动会话」入口后打开的三状态明细弹窗：

![活动会话明细弹窗](assets/screenshots/activity-modal.png)

## 功能

### 左侧「活动会话」入口

- 入口行显示三枚状态点：运行中（蓝）、需要交互（金）、已完成（绿）；点击打开明细弹窗，不切换主面板。
- 弹窗按「运行中 / 需要交互 / 已完成」三组列出主会话，点击条目跳转到对应会话并关闭弹窗。
- 「已完成」条目区分未读/已读，可点「全部已读」或「全部移入历史」；错误提醒在列表中呈现为红色「出错未读」。
- 支持 `Esc` 关闭与弹窗内 `Tab` 焦点循环。
- **入口显示开关**：插件页提供「显示左侧『活动会话』入口」复选框，配置键为 `sidebarEntryEnabled`（默认开启，`volatile` 热更新）。关闭时只注销入口行并收起已打开的弹窗，内嵌列表保持显示。

### 左侧栏内嵌「正在执行」列表

列表内嵌在宿主左侧栏「自动化任务」行之后，只收主会话：

- **运行中**：蓝色状态点慢呼吸。
- **等待交互**：金色状态点快速脉冲。
- **后台任务与活动子代理占用**：主会话自己的回合已结束，但只要自身或其后代子代理仍持有 `running`/`stopping` 后台任务，或存在运行/待交互的活动子代理，就继续留在运行中，不进入已完成或出错终态，也不推进已读；副标题标明来源，如「运行中 · 后台任务 2」「运行中 · 子代理 1」。
- **子代理待交互**：任意活动子代理等待交互时，主会话归入需要交互并显示金色「子代理待交互」；全部后台任务收尾、活动子代理退出后，才按主会话原回合结果进入已完成或出错。
- **已完成或出错未读**：状态点呼吸；点击条目即标记已读并移除。
- **当前会话聚焦自动已读**：刷新/重连落到当前会话，或停留期间产生完成/出错时自动标记已读，但以灰色「已读」态保留到下一次切换会话。
- 列表为空或侧栏折叠为图标窄栏时隐藏。
- 状态点动效只改变缩放；系统开启「降低动效」时停止动画，仍保留未读点的放大与状态区分。

## 配置与数据

- 宿主 `Config` 仅保留 `sidebarEntryEnabled`；入口开关读取顺序为宿主配置 → `localStorage` → 默认开启。
- `localStorage` 兜底键：`dsh-live-sessions:sidebar-entry-enabled`。
- 已完成已读游标：`dsh-live-sessions:done-read`。
- 升级自旧项目名 `dsh-activity-pane` 时，首次启动会把旧键的已读游标与入口开关值迁移到新键，并清理其余旧键与遗留 DOM/样式。
- 宿主确认记录使用 `dsh-storage-domain` 的 `acks` 表；内部持久化 domain 名称沿用旧标识，以保留升级后的确认记录。消息通道为 `/dsh-live-sessions/api/{acks,acks/stream,ack}`。
- 卸载时注销侧栏入口与设置卡片，解除宿主配置订阅、SSE、观察者与全部定时器。

## 安装

```sh
# 本地仓库（目录改名为 dsh-live-sessions 后；当前目录仍为旧名时请按实际路径）
dsh plugin --profile web add ./dsh-live-sessions

# 或 GitHub 远端仓库改名为 dsh-live-sessions 后
dsh plugin --profile web add github:sujingkpo/dsh-live-sessions
```

仓库内置预构建产物，无需本地构建步骤。安装后如插件未出现，重启一次 `dsh web`。旧项目名时代的安装需移除旧插件条目后重新安装。

## 环境要求

- DeepSeek Harness Web。
- 无第三方插件依赖：仅消费宿主原生的会话、工作区、界面会话、后台任务（`jobs`）与侧栏插槽服务。

## 构建与检查

```sh
node scripts/build-client.mjs
node scripts/check.mjs
node scripts/host-reconcile.test.mjs
node scripts/perf-check.mjs
```

`scripts/perf-check.mjs` 会运行 5000 会话核心基准、在 Playwright 中加载真实 bundle 验证入口/弹窗/列表/已读/开关/后台任务与子代理占用/自清理行为，并重新生成上面两张测试页截图。

## 来源与许可

本仓库最初 fork 自 [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane)（作者 [ccll](https://github.com/ccll)），现已收敛为 `dsh-live-sessions` 的侧栏功能集，不再合并上游。感谢原作者的实现与设计。

MIT，完整文本见 [LICENSE](LICENSE)。
