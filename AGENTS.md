# AGENTS

## 项目概览

- `dsh-live-sessions` 是 **DSH（DeepSeek Harness）Web 客户端插件**，不是 CLI：由宿主加载并注入客户端服务。
- 功能只保留两项：
  - 宿主左侧栏「活动会话」入口：三状态角标、明细弹窗，以及唯一的显示/隐藏开关；
  - 「自动化任务」行下方的内嵌「正在执行」会话列表。
- 包形态：`type: module`、`main: ./.dsh-plugin/index.mjs`、`exports` 暴露 `.` / `./client` / `./cordis.patch.yml` / `./package.json`；`dsh.bundle.patch = ./cordis.patch.yml`、`dsh.client.platform = web`。
- 运行时依赖：`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-storage-domain`、`zod`；`devDependencies` 只有 `playwright`。
- 当前工作目录与 GitHub 远端可能仍使用旧名 `dsh-activity-pane`；代码内的项目名、包名、插件 id/name、bundle id、API 路径与本地存储键已统一为 `dsh-live-sessions`，并保留旧键迁移。

## 目录与职责

- `src/client.mjs` — 浏览器运行时（注入 `sessions`/`workspaces`/`uiSession`/`jobs`/`uiWorkspace`）：入口/弹窗/内嵌列表、`sidebarEntryEnabled` 读取与插件页开关卡片、按会话维护 `jobs.watchRows` roster 订阅、已读游标、自清理与 DOM 自愈。
- `src/core.mjs` — 纯函数层：快照与 `jobsBySession` → 主会话条目、三组归类、后台任务/活动子代理占用与终态门禁、已读/提醒判定、ack 补丁与孤儿判定；不触碰 DOM，可 Node 单测。
- `src/host.mjs` — 宿主半：导出唯一配置 `Config.sidebarEntryEnabled`；订阅 `session/event` 维护完成/错误提醒事实；提供 `/dsh-live-sessions/api/{acks,acks/stream,ack}`；持久化 `acks` 表并对账清理孤儿记录。
- `src/navigation.mjs` — 仅转发 `uiWorkspace.openSession` 的跳转辅助。
- `.dsh-plugin/index.mjs` — 静态宿主入口，转发 `Config`/`apply`/`inject`/`name` 自 `src/host.mjs`；免构建，不要在此写实现。
- `.dsh-plugin/client.js` — **生成物且入库**：由 `scripts/build-client.mjs` 拼接 `core.mjs` + `navigation.mjs` + `client.mjs` 得到，禁止手改。
- `scripts/` — `build-client.mjs`、`watch.mjs`、`check.mjs`、`host-reconcile.test.mjs`、`perf-check.mjs`、`check-staged-client.mjs`。
- `assets/screenshots/` — README 使用的两张测试页截图，由 `scripts/perf-check.mjs` 重新生成。
- 其它：`cordis.patch.yml`（挂载 bundle 的补丁）、`README.md`、`LICENSE`、`pnpm-lock.yaml`。

## 验证策略：全手动

**本项目不挂任何自动门禁：不装 git hook、CI 不在 push 时跑、不因提交或推送被测试阻断。测试只在东家明确要求时执行。**

- 东家没要求时，改完即交付，不主动运行 `node scripts/check.mjs`、`node scripts/perf-check.mjs` 等检查。
- 需要验证时按需执行 `pnpm check`、`pnpm perf`；当前没有 `lint`、E2E 或 AgentMap 工作流。
- 旧版窗格时代的历史测试、AgentMap 文档、任务记录与状态都已删除，不要重新引入或恢复。

## 构建与验证命令

| 命令 | 作用 |
| --- | --- |
| `pnpm build:client` | 由 `src/*.mjs` 重建 `.dsh-plugin/client.js`（原子写入） |
| `pnpm check` / `pnpm test` | `node scripts/check.mjs` + `node scripts/host-reconcile.test.mjs` |
| `pnpm perf` | 5000 会话核心基准 + Playwright 加载真实 bundle 验证功能/开关/自清理，并生成 README 截图 |
| `pnpm dev:watch` | 监视 `src/*.mjs`，变化即重建 bundle（配合 dsh-client-hmr 热装） |
| `pnpm check:staged-client` | 校验 Git index 中源码与 staged bundle 字节一致 |

- 工具链：pnpm 11.5.0、Node `>=20`。
- `scripts/perf-check.mjs` 使用本机 Playwright 默认浏览器路径；可用 `PLAYWRIGHT_BROWSERS_PATH` 固定路径。

## 配置与兼容约定

- `Config` 仅含 `sidebarEntryEnabled`（默认 `true`，`volatile()`），不再有 `PANE_OPTION_DEFAULTS` 或窗格/提醒浮层开关。
- `sidebarEntryEnabled` 读取顺序：宿主 `configForms` 命名空间 `dsh-live-sessions` → `localStorage` 键 `dsh-live-sessions:sidebar-entry-enabled` → 默认开启。
- 已完成已读游标键：`dsh-live-sessions:done-read`。
- 首次启动会迁移旧项目名 `dsh-activity-pane` 的已读游标与入口开关值，并清理旧 localStorage 键、旧 DOM/样式。
- 宿主存储内部 domain 名称（`dsh_activity_pane`）与 `acks` 表保留旧标识，避免升级丢失已确认记录；不要随项目名一起改。
- `.dsh-plugin/index.mjs` 转发 `export { Config, apply, inject, name }` 的宿主入口约定。

## 代码风格约定

- 缩进统一 **tab**；文件与函数写中文注释，测试类文件头部用 `@description` / `@author` / `@date`（见 `scripts/host-reconcile.test.mjs`）。
- 无 ESLint / Prettier：风格以既有文件为准，且**同一文件内保持一致**——`src/host.mjs`、`scripts/watch.mjs`、`scripts/build-client.mjs` 是单引号 + 无分号；`src/client.mjs`、`src/core.mjs`、`scripts/check.mjs` 是双引号 + 分号。改哪个文件就沿用哪个。

## 提交规范（约定，非自动门禁）

- 标题：`emoji 中文类型(scope): 中文结果描述`，标题与正文空一行；emoji/type 固定配对（⭐ 功能、✨ 改进、🐛 修复、📝 文档、🧪 测试、📌 计划、🧹 维护、⚙️ 配置、♻️ 重构、🚀 发布）。
- 普通提交正文建议含 `## 原因` / `## 影响` / `## 取舍`。
- 修改 `src/` 后运行 `pnpm build:client` 重建并暂存 `.dsh-plugin/client.js`；`pnpm check` 只校验不重建。

## 本地开发挂载

- 以 `link:` 方式装入 profile：`dsh plugin --profile web add ./dsh-live-sessions`（当前本地目录仍为旧名时按实际路径传入），随后**重启一次 `dsh web`**。
- 之后改 `src/core.mjs`/`src/client.mjs` → `pnpm dev:watch` 重建 → 浏览器热装，无需刷新；**改 `src/host.mjs`（宿主半）必须重启 `dsh web`**。

## 安全与操作注意

- `.gitignore` 仅忽略依赖、构建缓存与本地调试残留；不要恢复已删除的旧文档/测试目录。
- 工作区可能存在的 `.dsh-ops/` 等本地目录与代码改动无关，不要顺手清理或提交。
- fork 关系：`origin` = `git@github.com:sujingkpo/dsh-activity-pane.git`，`upstream` = `https://github.com/ccll/dsh-activity-pane.git`；远端与仓库目录改名由外部另行处理，代码改动只存在本 fork。
