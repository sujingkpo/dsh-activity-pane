# dsh-activity-pane

[![npm version](https://img.shields.io/npm/v/dsh-activity-pane)](https://www.npmjs.com/package/dsh-activity-pane)
[![GitHub release](https://img.shields.io/github/v/release/sujingkpo/dsh-activity-pane)](https://github.com/sujingkpo/dsh-activity-pane/releases)
[![npm downloads](https://img.shields.io/npm/dm/dsh-activity-pane)](https://www.npmjs.com/package/dsh-activity-pane)
[![GitHub stars](https://img.shields.io/github/stars/ccll/dsh-activity-pane?style=social&label=Star)](https://github.com/ccll/dsh-activity-pane/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

English | [简体中文](README.zh-CN.md)

> **Origin & original author**: This repository is a personal fork of the original [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) by [ccll](https://github.com/ccll). Original repository path: **https://github.com/ccll/dsh-activity-pane**. The fork keeps all core capabilities of the original project and adds the features listed under "Fork additions" below. Thanks to the original author and contributors.

One of the pain points of DSH (DeepSeek Harness) is the lack of management for active and historical sessions. Heavy users who run multiple sessions across multiple workspaces at the same time have no way to take in the whole picture at a glance. In particular, once sessions pile up in DSH's native left-sidebar workspaces, the information about active sessions becomes so scattered that it can no longer answer questions like:
- How many sessions are running in parallel right now?
- Which sessions have spawned sub-agents or even grandchild sub-agents, and how many are there?
- What is each session doing right now? What is its progress? How long has it been running?
- Which model and reasoning level does each session use? What are its output rate, cache hit rate, and token usage?
- Which sessions have just finished an agent round and are waiting for my action?
- Which sessions have I interacted with recently? What were the latest instructions and conclusions?
- ...

This plugin attempts to answer these questions by providing an **activity session overview pane**: running sessions, sub-sessions, sessions waiting for action after finishing a round, and recently active past sessions are brought together and presented as a whole in a single pane. On top of that, the fork adds three-state badges, an embedded execution list, and automatic interaction reminders in the host sidebar to reduce the cost of switching between sessions.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshot-desktop-dark.png">
    <img src="assets/screenshot-desktop-light.png" width="1000" alt="Activity session overview pane in an isolated demo environment at the default medium display tier: showing live session status with sub-agent hierarchy, question prompts, completion reminders, error reminders, and recent history">
  </picture>
</p>
<p align="center"><sub>Mobile <a href="assets/screenshot-mobile-dark.png">dark drawer</a> · <a href="assets/screenshot-mobile-light.png">light drawer</a> of the same clean isolated environment running a simulated coding task</sub></p>

## Install

This fork (includes the additions listed below):

```sh
dsh plugin --profile web add github:sujingkpo/dsh-activity-pane
```

The original author's npm package (does not include later fork additions; original repository path above):

```sh
dsh plugin --profile web add dsh-activity-pane
```

The repository ships prebuilt artifacts, so no local build step is needed. If the pane does not appear after installing, restart `dsh web` once.

## Requirements

- DSH (DeepSeek Harness) web, tested against `@deepseek-ai/dsh@0.3.0-rc.1`; older hosts remain supported (`0.2.0-rc.2` originally, `0.2.2-rc.1` for the global-panel and runtime-status surface differences).
- No third-party plugin dependencies: the pane only consumes DSH's native session and workspace services, and uninstalling is fully reversible.

## Fork additions

Compared with the original project [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane):

- [x] **Host-sidebar entry and three-state badge**: registers an "Activity" entry row in the host sidebar with three groups of status dots for running, needs-interaction, and completed counts. Unread completion reminders carry an unread hint; needs-interaction uses a persistent emphasis animation (no border rings). Clicking opens a three-group detail modal whose entries jump to sessions; Escape closes it and returns focus to the entry row. The entry, modal, and pane share the same activity derivation and read cursor, and keep updating while the pane is disabled or not mounted.
- [x] **Left "Activity" entry switch**: the `sidebarEntryEnabled` option (default on) controls the entry row above. Turning it off unregisters the entry and closes an open modal without affecting the pane or sidebar execution list; toggle it live from the panel settings popover or the host Plugins page settings card, with persistence.
- [x] **Embedded "Running" session list in the left sidebar**: mounted below the host sidebar's "Automation tasks" row, listing main sessions only — running (blue dot breathing), waiting for interaction (gold dot faster pulse), and completed/error unread (dot breathing). Animations only change scale, never color, brightness, or opacity; with reduced motion enabled, animations stop while grey dots and unread styling still distinguish states. Clicking an entry marks it read and removes it from the list immediately. When the current session is focused (including returning to foreground from the taskbar, landing on that session after refresh/reconnect, or completing/erroring while it stays current), the entry is auto-read but remains as a grey-dot "read" row until the next session switch — so auto-read never empties the list. The list hides when empty or when the sidebar collapses.
- [x] **Automatic interaction reminder overlay**: after a question, approval, or plan-review wait has been blocked for 30 seconds without a reply, an overlay appears at the upper-left of the central conversation area (falling back to the left-sidebar badge when unavailable). It lists the session, workspace, wait duration, waiting note, and question preview; it auto-reminds once per batch of interactions, has no backdrop, steals no focus, does not intercept the keyboard, and provides a "Go reply" jump. The panel settings provide the `interactionPrompt` switch (default on).
- [x] **Pane master switch**: the `paneEnabled` option (default on). Turning it off removes the pane from both the left and right columns, unregisters the right-dock tab, body/title seats, and guide-page entry, and restores the center-column layout. The sidebar badges, detail modal, interaction reminder overlay, and embedded execution list keep working. Toggle it live from the host "Plugins" page settings card for this plugin.
- [x] **Completion read/unread markers and batch actions**: cards in the pane's "Completed" section and entries in the badge modal share the same read cursor and distinguish unread/read through status dot, title weight, and explicit "unread/read" text. When unread reminders exist, "Mark all read" and "Move all to history" are provided. Both completion and error reminders can be explicitly acknowledged via the card's "Move to history" button and synced across clients. Focusing or switching into the current session auto-marks completion reminders read without dismissing the reminder itself.
- [x] **Background jobs are annotations only**: running background jobs no longer promote a session whose turn has ended to "running"; the session still shows as a completion/error reminder and only annotates "background ×N" in the card title row.
- [x] **Cleanup on session removal and archive**: when a session is no longer listed by the host, its pane cards and its host-side reminder records and cumulative run-time records are cleaned up together. Archived sessions only leave the pane's sections while their records are retained. The host reconciles orphaned records at startup.

## Adjustments Compared to dsh-answer-pet

> The original [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) began as a personal re-take on [`dsh-answer-pet`](https://github.com/Nanki-nn/dsh-answer-pet), so this section is phrased as a comparison against it — if you have never used that plugin, simply read it as a list of base features.

- [x] **From floating overlay to docked pane**: on desktop, a persistent edge-docked column is added to the right of the left-sidebar workspaces; on mobile, a fixed drawer hidden by default is expanded via the "Activity" button in the session header, without squeezing the main conversation layout.
- [x] **No pet icon features**: pet-related features are not supported; the UI focuses on session activity itself.
- [x] **Native data-source subscription**: directly subscribes to the push snapshots of DSH's native `sessions` / `workspaces` services; the timeline shows at most 4 collapsed work-item rows, keeping the latest user instruction and the work item actually being executed.
- [x] **Recent session list**: the pane is split into "Active sessions" and "Recent history" areas; inactive main sessions are shown in activity-time batches with both the absolute date-time and the relative activity time, and a "Load more..." button at the bottom lets users explicitly reveal older sessions.
- [x] **Stronger waiting-for-action reminders**: blocked waits, completion reminders, and error reminders are marked with gold, green, and red cards respectively; questions are previewed directly as a question list; both completion and error reminders can be explicitly acknowledged via the card's "Move to history" button; state is persisted on the host side and synced across all clients, so refreshing the page or opening another window never loses unacknowledged completion reminders or error reminders not yet overwritten by a new round. Each waiting card also shows the relative age of its current state (e.g. "5 min ago") to the right of the status pill, refreshed every minute and hidden when the entry time is unavailable.
- [x] **Sub/grandchild session hierarchy**: sub-agents are nested under their parent session with connector lines and compact cards; a parent whose own round has ended but that still has active descendants keeps rendering as running, and disappears from the active area once its sub-agents have ended and no active descendants remain; the history area keeps main sessions only. Sub-agent cards show model provenance, the reasoning effort, and round progress.
- [x] **Workspace badges with stable identity colors**: session cards show a workspace badge whose foreground/background color pair is derived from the workspace identity — adding, removing, or changing other workspaces or refreshing the page never reshuffles existing colors.
- [x] **Recency-first activity ordering**: running sessions are pinned to the top and sorted by the time of the latest user instruction (newest first); waiting-for-action sessions are sorted by when they entered their waiting state (newest first).
- [x] **Current work and run stats**: active cards show the latest instruction, thinking, and tool calls in a collapsed timeline of at most 4 rows, with the cumulative run duration on the title row; running cards in the full tier also show round progress, output rate, cache hit rate, and input/output tokens plus the current round's elapsed time, while completed, blocked, and error waits retain the previous round's duration at the end of the token stats row alongside last-known output stats; recent history cards retain the latest completed round's available stats between the reply preview and activity time.
- [x] **Three-tier display density**: the toggle in the title-bar tool area cycles every card through compact → medium → full (ascending information density), defaulting to medium — medium keeps the title, workspace badge, the latest timeline row (live for running sessions), and waiting bodies (completion reminders collapse to a single row), while compact keeps title rows only; switching anchors the selected card in place, and the choice persists across refreshes.
- [x] **Redesigned title bar**: the original author's repository entry ([`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane), hover tip: "Report issues, star & fork") sits in its own area at the far left, the collapse-hint icon appears on hover at the right end of the title area, and the display-density toggle lives in the tool area on the right — the two buttons are placed at opposite ends of the title bar to prevent touch mis-taps.
- [x] **Session navigation**: clicking or keyboard-activating a session card jumps to that session's page, the current session stays highlighted, and selecting a session from DSH's native sidebar brings its pane card fully into view without forced centering. On global panel pages (plugins, plugin market) the current session card stays marked but dimmed, and one click returns to that session and restores its brightness.
- [x] **Session metadata**: session cards show the current model name and reasoning level.
- [x] **Polished desktop & mobile interactions**: the desktop pane can collapse, be resized by dragging, and remember its width; mobile uses a fixed drawer that does not squeeze the main conversation layout; long lists get independent scrolling and a back-to-top button.

## Origin & Acknowledgments

- **Original project**: [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) by [ccll](https://github.com/ccll) — this repository continues from its complete implementation and documentation. Original repository path: **https://github.com/ccll/dsh-activity-pane**. Please consider supporting the original project and npm package first.
- The original project was inspired by the [`dsh-answer-pet`](https://github.com/Nanki-nn/dsh-answer-pet) plugin: it borrowed the session-card design idea, adjusted and re-implemented to fit personal usage habits and preferences. Many thanks to the original author for the creativity!
- The grouping semantics of the collapsed timeline are adapted from the MIT-licensed [`dsh-auto-collapse`](https://github.com/a179-sanae/dsh-auto-collapse) plugin (a data-layer port with no runtime dependency). Thanks to the original author.
- The agent-role bot icons on the timeline body rows and recent cards adopt the geometry of the ISC-licensed [Lucide](https://lucide.dev) `bot` icon. Thanks to the Lucide contributors.
- 99.99% of this project's code and documentation was written and reviewed by AI, so bugs and doc/code drift are quite likely. If you run into any problems, please open an issue.

## Support the Project

If this plugin makes managing your DSH sessions easier, please consider giving a ⭐ to the original project [`ccll/dsh-activity-pane`](https://github.com/ccll/dsh-activity-pane) and to this fork [`sujingkpo/dsh-activity-pane`](https://github.com/sujingkpo/dsh-activity-pane). Ideas and issues about this fork are welcome in [this fork's Issues](https://github.com/sujingkpo/dsh-activity-pane/issues); for the original project, use the [original Issues](https://github.com/ccll/dsh-activity-pane/issues) or [Discussions](https://github.com/ccll/dsh-activity-pane/discussions).

## License

MIT — see [LICENSE](LICENSE) for the full text.
