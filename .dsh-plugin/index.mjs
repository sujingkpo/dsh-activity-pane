// dsh-live-sessions 宿主侧入口：转发到 src/host.mjs 的实现。
// 保留唯一配置项 sidebarEntryEnabled（左侧「活动会话」入口开关）。
import { Config, apply, inject, name } from '../src/host.mjs'

export { Config, apply, inject, name }
