# dsh-activity-pane

[![npm version](https://img.shields.io/npm/v/dsh-activity-pane)](https://www.npmjs.com/package/dsh-activity-pane)
[![GitHub release](https://img.shields.io/github/v/release/sujingkpo/dsh-activity-pane)](https://github.com/sujingkpo/dsh-activity-pane/releases)
[![npm downloads](https://img.shields.io/npm/dm/dsh-activity-pane)](https://www.npmjs.com/package/dsh-activity-pane)
[![GitHub stars](https://img.shields.io/github/stars/ccll/dsh-activity-pane?style=social&label=Star)](https://github.com/ccll/dsh-activity-pane/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) | 简体中文

> **来源与原作者**：本仓库是原作者项目 [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) 的个人 fork，原作者为 [ccll](https://github.com/ccll)，原作者项目路径：**https://github.com/ccll/dsh-activity-pane**。本 fork 保留原项目的基础能力，并增加了下方「本 fork 新增能力」；感谢原作者与贡献者。

DSH (DeepSeek Harness) 一大痛点是缺少活动会话与历史会话的管理，重度用户在同时运行跨越多个工作区的多个会话时，无法一目了然的掌控全局，尤其当 DSH 原生左边栏工作区的会话积累过多之后，活动会话的信息过于分散，无法解答以下问题：
- 现在有多少个会话在并行跑？
- 哪些会话启动了子代理甚至孙代理会话？它们有多少？
- 每个会话现在正在做什么？它们的进度如何？跑了多长时间？
- 每个会话使用什么模型？什么推理级别？输出速率、缓存命中率和 token 使用情况如何？
- 哪些会话的 agent 轮次最近刚结束，需要我行动？
- 过去一段时间我在哪些会话里交互过？最近的指令与结论是什么？
- ...

本插件试图解决这些问题，提供了一个**活动会话总览窗格**：将正在运行的会话、子会话、轮次完成后等待行动的会话、近期活跃过的历史会话，集中在一个窗格内进行整体展示；并在宿主左侧栏提供三状态角标、内嵌执行列表与自动交互提醒，进一步减少在多个会话间切换查看的成本。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshot-desktop-dark.png">
    <img src="assets/screenshot-desktop-light.png" width="1000" alt="隔离演示环境中的活动会话总览窗格（默认中间显示档）：展示实时会话状态、子代理层级、提问等待、完成提醒、错误提醒和最近历史">
  </picture>
</p>
<p align="center"><sub>同一干净隔离环境中模拟编程任务的 <a href="assets/screenshot-mobile-dark.png">移动端深色抽屉</a> · <a href="assets/screenshot-mobile-light.png">移动端浅色抽屉</a></sub></p>

## 安装

本 fork（含下方「本 fork 新增能力」）：

```sh
dsh plugin --profile web add github:sujingkpo/dsh-activity-pane
```

原作者发布的 npm 包（不含本 fork 的后续增强，原作者项目路径见上方）：

```sh
dsh plugin --profile web add dsh-activity-pane
```

仓库内置预构建产物，无需本地构建步骤。安装后如窗格未出现，重启一次 `dsh web` 即可。

## 环境要求

- DSH (DeepSeek Harness) Web，经 `@deepseek-ai/dsh@0.3.0-rc.1` 实测验证；旧宿主仍可用（最初验证于 `0.2.0-rc.2`，全局面板与运行状态接口差异另经 `0.2.2-rc.1` 验证）。
- 无第三方插件依赖：窗格只消费 DSH 原生会话与工作区服务，卸载可逆。

## 本 fork 新增能力

以下为相对原作者项目 [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) 的增量能力：

- [x] **宿主侧栏入口与三状态角标**：在宿主左侧栏注册「活动会话」入口行，以三组状态点展示运行中、需要交互与已完成数量；未读完成提醒带未读提示，需要交互带强调动效（均不使用边框环）；点击打开按三类分组的明细弹窗并直达会话，Escape 关闭并把焦点归还入口行。入口、弹窗与窗格共用同一份会话派生与已读口径，窗格停用或未挂载时照常更新。
- [x] **左侧「活动会话」入口开关**：配置项 `sidebarEntryEnabled`（默认开启）控制上述入口行；关闭后注销入口并关闭已打开弹窗，窗格与侧栏执行列表不受影响；可在面板设置弹层与宿主「插件」页设置卡片中即时切换并持久化。
- [x] **左侧栏内嵌「正在执行」会话列表**：内嵌在宿主侧栏「自动化任务」入口下方，只列主会话——运行中（蓝点慢呼吸）、等待交互（金点快速脉冲）、完成或出错未读（状态点呼吸）。动效只做缩放，不改变颜色、亮度或透明度；系统开启「降低动效」时停止动画，仍以灰点与未读样式区分。点击条目即自动已读并直接从列表移除；当前会话聚焦时（含从任务栏激活回前台、页面刷新/重连后落到该会话、停留期间产生完成或出错）自动已读，但条目以「已读」态（中性灰点、停止呼吸）保留在列表中，直到下一次切换会话时才移除，避免自动已读把列表清空；列表为空或侧栏折叠时隐藏。
- [x] **交互提醒自动浮层**：提问、审批或计划审查等阻塞等待满 30 秒仍无人应答时，在中间会话区左上角（不可得时退回左侧栏角标旁）自动浮出提醒，列出会话、工作区、已等待时长、等待说明与提问预览；同一批交互只自动提醒一次，不遮罩、不抢焦点、不拦截键盘，提供「去回复」直达会话；面板设置提供 `interactionPrompt` 开关（默认开启）。
- [x] **窗格总开关**：配置项 `paneEnabled`（默认开启）；关闭后左右两列都不再呈现窗格，撤除宿主右栏 tab、正文与标题席位及引导页入口，并还原中间列布局；侧栏角标、明细弹窗、交互提醒浮层与内嵌执行列表照常工作；在宿主「插件」页本插件设置卡片中可即时停用或重新启用。
- [x] **完成提醒的已读/未读与批量处理**：窗格「已完成」分区卡片与角标弹窗条目按同一已读游标区分已读/未读（状态点、标题字重与「未读/已读」文字区分）；存在未读时提供「全部已读」与「全部移入历史」。完成提醒与错误提醒均可经卡片上的「移入历史」按钮显式确认并跨客户端同步；当前会话聚焦或切换进入时自动把完成提醒标为已读，只清未读、不解除提醒。
- [x] **后台任务只作卡片标注**：在跑的后台任务不会把回合已结束的会话抬为「运行中」，回合结束后仍按完成/错误提醒呈现，只在卡片标题行标注「后台 ×N」。
- [x] **会话移除与归档清理**：会话不再被宿主列出时，窗格卡片以及宿主侧提醒登记、累计运行时长记录同步清理；归档会话只退出窗格各分区并保留记录；宿主启动时会对账清理孤儿记录。

## 相比 dsh-answer-pet 的调整

> 原项目 [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) 始于对 [`dsh-answer-pet`](https://github.com/Nanki-nn/dsh-answer-pet) 的个人再造；下表以该插件为对照写成，如果您没用过它，直接当作基础功能清单阅读即可。

- [x] **从浮层改为固定窗格**：桌面端在左边栏工作区的右侧增加常驻贴边列；移动端使用默认隐藏的固定抽屉，通过会话头部的「活动」按钮展开，不挤压主会话布局。
- [x] **去除宠物图标功能**：不支持宠物相关功能，界面聚焦于会话活动本身。
- [x] **原生数据源订阅**：直接订阅 DSH 原生 `sessions` / `workspaces` 服务的推送式快照；时间线最多显示 4 个折叠工作项行，保留最近用户指令与真实执行中的工作项。
- [x] **增加历史会话列表**：窗格分为「活动会话」和「最近历史」两个区域，非活动主会话按最近活动时间分批呈现；历史区底部提供「加载更多...」按钮，点击后才继续找回更早会话；卡片同时显示绝对日期时间与相对活动时间。
- [x] **强化等待行动提醒**：阻塞等待、完成提醒与错误提醒分别以金色、绿色和红色卡片标识；提问直接预览问题列表；完成与错误提醒均可经卡片上的「移入历史」按钮显式确认；状态由宿主侧持久化并在所有客户端间同步，刷新页面或另开窗口不会丢失未确认的完成提醒和尚未被新回合覆盖的错误提醒。状态胶囊右侧还会显示进入当前状态的相对时间（如「5 分钟前」），随分钟级时钟更新，进入时刻不可得时不显示。
- [x] **显示子/孙会话层级**：子代理以连接线和紧凑卡片嵌套在母会话下；母会话自身回合结束但仍有活动后代时继续按运行中呈现，子代理结束且没有活动后代后从活动区消失；历史区只保留主会话。子代理卡显示模型溯源、reasoning effort 与回合进度。
- [x] **工作区徽标稳定配色**：会话卡片显示工作区徽标，前景/背景颜色按工作区身份稳定派生——增删或变更其它工作区、页面刷新均不改变既有配色。
- [x] **活动会话新近度排序**：运行中会话置顶并按最后用户指令时间从新到旧排列；等待行动会话按进入等待状态的时刻从新到旧排列。
- [x] **展示当前工作与运行统计**：活动卡以最多 4 行折叠时间线展示最近指令、思考与工具调用，标题行显示累计运行时长（超一小时按时分秒显示）；完整呈现档的运行中卡片还显示回合进度、输出速率、缓存命中率、输入/输出 token 与本回合运行时长，进入完成、阻塞或错误等待后在统计行末尾与 tok/s 等内容并列保留上一轮耗时及最后已知统计；迁入最近历史后，历史卡在助手预览与活动时间之间继续保留最后一轮的可用统计。
- [x] **三档显示密度一键切换**：标题行工具区的切换按钮按紧凑→中间→完整循环切换全部卡片的呈现密度，默认中间档——中间档保留标题、工作区徽标、时间线最新一行（运行中实时更新）与等待正文（完成提醒收合为单行），紧凑档仅保留标题行；切换时滚动锚定当前卡片，档位持久化、刷新后恢复。
- [x] **标题行三区布局**：最左独立区常显原作者仓库入口（[`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane)，悬停提示「报告问题，点赞收藏」），中部标题区悬停显现收起方向图标，右侧工具区常显档位切换按钮——两按钮分处标题行两端，消除触屏误触。
- [x] **加入会话导航跳转**：点击或键盘激活会话卡片可跳转到对应会话页面，当前会话保持高亮；从 DSH 原生左侧栏选择会话时，对应窗格卡片会滚动到完整可见，不强制居中。切到插件等全局面板页后，当前会话卡片仍显示蓝色但变暗（后台态），点击它一次即回到该会话并恢复亮度。
- [x] **增加会话元信息**：会话卡片中显示当前使用的模型名称和推理级别。
- [x] **完善桌面与移动交互**：桌面窗格可折叠、拖拽调宽并记忆宽度；移动端使用不挤压主会话布局的固定抽屉；长列表提供独立滚动与回到顶部按钮。

## 来源与致谢

- **原作者项目**：[`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane)（作者 [ccll](https://github.com/ccll)）——本仓库基于该项目的完整实现与文档继续演进；原作者项目路径：**https://github.com/ccll/dsh-activity-pane**。欢迎优先支持原作者项目和 npm 包。
- 原项目灵感来自 [`dsh-answer-pet`](https://github.com/Nanki-nn/dsh-answer-pet) 插件，借鉴了其中会话卡片的设计思路，并按自己的使用习惯与喜好做了调整与重新实现，感谢原作者的创意！
- 折叠时间线的分组语义改编自 MIT 许可的 [`dsh-auto-collapse`](https://github.com/a179-sanae/dsh-auto-collapse) 插件（数据层移植，无运行时依赖），感谢原作者。
- 时间线正文行与最近卡的 agent 角色机器人图标采用 ISC 许可的 [Lucide](https://lucide.dev) `bot` 图标几何，感谢 Lucide 贡献者。
- 本项目代码与文档 99.99% 由 AI 编写与审核，大概率存在 bug 与文档/代码不同步等问题，使用中如遇到问题请提交 issue。

## 支持本项目

如果这个插件让您的 DSH 会话管理更顺手，欢迎给原作者项目 [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) 与本 fork [`sujingkpo/dsh-activity-pane`](https://github.com/sujingkpo/dsh-activity-pane) 点一个 ⭐。本 fork 相关的想法与问题欢迎到 [本 fork Issues](https://github.com/sujingkpo/dsh-activity-pane/issues) 提交；原作者项目的问题可到 [原项目 Issues](https://github.com/ccll/dsh-activity-pane/issues) 或 [Discussions](https://github.com/ccll/dsh-activity-pane/discussions) 反馈。

## 许可证

MIT，完整文本见 [LICENSE](LICENSE)。
