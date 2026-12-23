# dsh-activity-pane

[![npm 版本](https://img.shields.io/npm/v/dsh-activity-pane)](https://www.npmjs.com/package/dsh-activity-pane)
[![GitHub 发布](https://img.shields.io/github/v/release/sujingkpo/dsh-activity-pane)](https://github.com/sujingkpo/dsh-activity-pane/releases)
[![npm 下载量](https://img.shields.io/npm/dm/dsh-activity-pane)](https://www.npmjs.com/package/dsh-activity-pane)
[![GitHub Star](https://img.shields.io/github/stars/ccll/dsh-activity-pane?style=social&label=Star)](https://github.com/ccll/dsh-activity-pane/stargazers)
[![MIT 许可](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> **项目方向与维护范围**
>
> - 本仓库是原作者项目 [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) 的个人 fork。原作者：ccll；原作者项目路径：**https://github.com/ccll/dsh-activity-pane**。
> - **后续不再合并原始项目**：本仓库不再合并原始项目（upstream）的更新，也不再以同步上游为目标。
> - **功能逐步删除**：现有功能将随迭代陆续删除，最终仅保留两项：
>   1. **左侧「活动会话」**入口；
>   2. **左侧栏内嵌「正在执行」会话列表**。
> - 其余现有能力，包括活动会话总览窗格（贴边列、右栏停靠、移动端抽屉）、交互提醒自动浮层、各类开关及其他扩展，均属于将逐步删除的范围，不再作为长期维护目标。

## 最终保留的功能

### 左侧「活动会话」

宿主左侧栏中的「活动会话」入口行。

### 左侧栏内嵌「正在执行」会话列表

内嵌在宿主左侧栏「自动化任务」入口下方，只列出主会话：

- **运行中**：蓝色状态点慢呼吸。
- **等待交互**：金色状态点快速脉冲。
- **已完成或出错未读**：状态点呼吸。
- 状态点动效只改变缩放，不改变颜色、亮度或透明度；系统开启「降低动效」时停止动画，仍保留状态区分。
- **点击条目**：立即标记为已读，并直接从列表移除。
- **当前会话聚焦自动已读**：包括从任务栏激活回前台、页面刷新或重连后落到该会话、停留期间产生完成或出错；条目自动标记已读后以灰色「已读」态保留在列表中，直到下一次切换会话时才移除，避免自动已读把列表直接清空。
- 列表为空或左侧栏折叠为图标窄栏时隐藏。

## 当前版本状态

当前代码仍包含原项目及本 fork 此前加入的旧功能（活动会话总览窗格、交互提醒自动浮层、窗格总开关等），这些能力尚未删除，将在后续迭代中逐步收敛到上述两项最终保留能力。

## 安装

本 fork：

```sh
dsh plugin --profile web add github:sujingkpo/dsh-activity-pane
```

原作者发布的 npm 包（不含本 fork 的改动，原作者项目路径见上）：

```sh
dsh plugin --profile web add dsh-activity-pane
```

仓库内置预构建产物，无需本地构建步骤。安装后如插件未出现，重启一次 `dsh web` 即可。

## 环境要求

- DSH (DeepSeek Harness) Web，经 `@deepseek-ai/dsh@0.3.0-rc.1` 实测验证；旧宿主仍可用（最初验证于 `0.2.0-rc.2`，全局面板与运行状态接口差异另经 `0.2.2-rc.1` 验证）。
- 无第三方插件依赖：插件只消费 DSH 原生会话与工作区服务，卸载可逆。

## 来源与致谢

- **原作者项目**：[`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane)（作者 [ccll](https://github.com/ccll)）——本仓库基于该项目的完整实现与文档继续演进；原作者项目路径：**https://github.com/ccll/dsh-activity-pane**。尽管后续不再合并原始项目，原作者的实现与设计仍是本仓库的基础。
- 原项目灵感来自 [`dsh-answer-pet`](https://github.com/Nanki-nn/dsh-answer-pet) 插件，借鉴了其中会话卡片的设计思路，并按自己的使用习惯与喜好做了调整与重新实现，感谢原作者的创意。
- 折叠时间线的分组语义改编自 MIT 许可的 [`dsh-auto-collapse`](https://github.com/a179-sanae/dsh-auto-collapse) 插件（数据层移植，无运行时依赖），感谢原作者。
- 时间线正文行与最近卡的 agent 角色机器人图标采用 ISC 许可的 [Lucide](https://lucide.dev) `bot` 图标几何，感谢 Lucide 贡献者。
- 本项目代码与文档 99.99% 由 AI 编写与审核，大概率存在 bug 与文档/代码不同步等问题，使用中如遇到问题请提交 issue。

## 支持原作者

如果这个插件对你有帮助，欢迎给原作者项目 [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) 点一个 ⭐。本 fork 不再合并原始项目，相关想法与问题欢迎到 [本 fork Issues](https://github.com/sujingkpo/dsh-activity-pane/issues) 反馈；原作者项目的问题可到 [原项目 Issues](https://github.com/ccll/dsh-activity-pane/issues) 或 [Discussions](https://github.com/ccll/dsh-activity-pane/discussions) 反馈。

## 许可证

MIT，完整文本见 [LICENSE](LICENSE)。
