<p align="center">
  <img src="resources/brand/oc-chan-icon.svg" width="112" height="112" alt="OC Chan" />
</p>

<h1 align="center">OC Chan</h1>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <strong>Follow agent work, task cards, and deliveries by project on your Mac.</strong>
</p>

<p align="center">macOS · Apple Silicon · Rust / Tauri / React · Local agent work board</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#supported-sources">Supported sources</a> ·
  <a href="#development">Development</a> ·
  <a href="#documentation">Documentation</a>
</p>

When you run several agents and background tasks at once, OC Chan brings local project progress, task cards, and sessions into one desktop window.

## Features

### Follow work by project

The Project board opens on startup and groups local task cards into color-coded project lanes. Work starts on the left, moves through progress and review in the center, and appears on the right when complete. The board follows task-card updates. Open a stage to page through longer lists, or select a card to inspect its objective, handoff, artifacts, and acceptance criteria in the side panel. The panel links to the full task card. Observed agent sessions without a current card match can be viewed separately.

### See how agents work together

In the default 3D view, each project has a galaxy, and each main-session task and its subagents form a task system. Main agents are stars, and subagents are planets. Select a project, task, or agent to locate it and inspect details. You can also switch to a 2D relationship graph to search, collapse branches, and adjust the layout. Parent–child relationships come from collected evidence. Branches with missing parents or cycles are marked as unassigned. Background stars are decorative.

### Return to an agent's session

Switch to 2D and right-click a linked OMP node to jump to its Tern tab. For subagents, OC Chan follows the confirmed parent chain to the main session. It verifies the destination again before navigating and reports sessions that have closed or changed. First-time setup requires Tern integration and macOS Accessibility permission. See the [navigation guide (Chinese)](docs/features.md#协作拓扑画布).

### Manage scheduled tasks and inspect their results

View launchd, cron, OMP, and Hermes tasks together, filtering by type, scope, status, or name. Hermes tasks include per-run history, duration, and delivery results. Confirmed execution and delivery failures, sustained data-source outages, and recoveries appear in the local event list. Notifications are off by default; you can subscribe by source or task.

In Scheduled tasks, choose New task and enter its name, schedule, and instructions. New tasks start paused by default. Open a task to pause, resume, or confirm deletion. Changes use the installed Hermes CLI and its default profile. launchd, crontab, and OMP tasks are available for read-only inspection.

Open a task to read its instructions, script or command, arguments, working directory, model, and raw schedule configuration, where supplied by its source. Configuration and execution history refresh independently. Task bodies are read locally on demand, excluded from periodic snapshots, events, and redacted diagnostics, and never executed.

### Inspect cross-project task cards and agent handoffs

Task cards shows locally published tasks, with project, status and content filters. Open a card to inspect its objective, acceptance criteria, parent and child tasks, dependencies, Goal/Graph node instances and handoffs. Plans, research, agents and scheduled jobs can publish and update independent or shared tasks through the [task card CLI and v1 contract (Chinese)](docs/task-cards.md). OC Chan periodically reads the actual documents.

Switch to Canvas to explore parent-child relationships and prerequisites. Pan, zoom, or select a node to open its details. Both views share filters and the selected task.

Enter an absolute project root on the Task cards page to find `oc-task-cards` and `.oc-task-cards`, or enter an existing `task-cards` directory directly. OC Chan saves the path and combines the results in Task cards and Project board. The Task cards page shows the current default directory. Development instances use isolated directories. Clear the scan path to return to the default source.

### Add system monitoring when you need it

Install the official system-monitor plugin from **Plugins** in the app to view CPU, memory, and network trends, disk space, and processes ranked by CPU or memory usage. The menu-bar panel can combine agent, task, and system summaries.

The sidebar has one **Plugins** entry: click its name to manage installation, updates, and removal; use the separate arrow to expand or collapse installed plugins. Open Plugins → System monitor to access system monitoring. Entries appear after installation, remain visible when collection is disabled, and disappear after uninstallation. When the sidebar is hidden, the top bar retains the same Plugins management entry and installed plugin pages.

System monitoring is not installed automatically on first launch. The bundled plugin package supports offline installation; online checks and updates require its release source to be available. See the [Plugin Marketplace guide (Chinese)](docs/architecture.md#插件市场与独立插件包) for installation, removal, and updates.

The interface supports Chinese and English, light and dark modes, and six themes. Native Liquid Glass is available on macOS 26 and later and respects system accessibility settings.

Use the top **Navigation** button or **⌃⌘S** to hide the sidebar. Main navigation and installed plugins move to the top bar, with Data sources and Settings on the right. Drag the divider to resize it, or pull farther inward to collapse it; reopening restores the saved width. Narrow windows use compact navigation, and detail panels respect the system's Reduce Motion setting.

Use Refresh in the top bar to refresh collected data from any page. Click the pin to keep the main window above other normal windows. Click it again to unpin.

The top of the window contains a 14px monochrome OC vector mark, wordmark, and navigation button; macOS manages the native window controls. Data sources and Settings remain at the bottom of the expanded sidebar. Page content and detail panels scroll independently.

## Supported sources

Each source provides different evidence. A running process, active work, and recent calls are shown separately; unknown states are never reported as zero.

| Source | Available information | Main limitations |
| --- | --- | --- |
| OMP / Tern | Sessions, parent–child relationships, main-session activity, recent calls, and navigation to Tern | The exact number of actively executing subagents is not yet available |
| Codex CLI / desktop | Current sessions, working directories, and relationships that can be confirmed | No precise activity status, recent calls, or navigation to external windows |
| Claude Code / OpenCode CLI | Running processes and readable metadata | Process evidence alone does not imply active work |
| Hermes | Scheduled tasks, execution status, per-run history, and confirmed exception events | Tasks in the default profile can be managed. Runtime status depends on database and process evidence. |
| launchd / cron | Task configuration, schedules, and readable status | No unified per-run history or prediction of the next run time |

Hermes executes tasks on schedule. Collected data and task configuration stay on your Mac. App and plugin updates connect to their respective release sources. See [coverage and privacy boundaries (Chinese)](docs/features.md#已知可见性边界).

## Installation

Currently intended for **Apple Silicon Macs**. Intel Macs are outside the current support and validation scope. The source repository is public.

Each push to `main` starts a GitHub Actions build. After the checks pass, it publishes a [preview Release](https://github.com/Zixiaobowen/oc-chan/releases) tagged `preview-<run-number>-<short-commit-SHA>`. Download its DMG or ZIP and verify it against `SHA256SUMS.txt`. Previews do not enter the in-app stable update channel. [Build macOS runs](https://github.com/Zixiaobowen/oc-chan/actions/workflows/build.yml) also retain artifacts and validation evidence; pull requests run checks without publishing. See [local delivery and manual upgrades (Chinese)](docs/distribution.md#本地交付与手动升级).

In-app updates now use Sparkle 2.10.1 with Ed25519 verification of the stable feed and ZIP, without requiring a paid Apple Developer membership. Local and default release packages use ad-hoc signing; this is not Developer ID signing or Apple notarization, and does not remove Gatekeeper or first-install user approval. Stable releases use a `vX.Y.Z` tag matching the package version; real update installation still requires separate validation. See [release and update requirements (Chinese)](docs/distribution.md#应用内更新).

Product versions follow `X.Y.Z`, with the root `Cargo.toml` as the source of truth. In GitHub Actions, run **Prepare release**, choose `patch` (fixes), `minor` (features), or `major` (a major release), and supply release notes to create a version PR automatically. After merging it, run **Release stable** with the same version to create the tag and start the signed build. CI checks Cargo, npm, and lockfile versions; notes are retained per version, and existing Releases are never overwritten. Local commands are `npm run version:check` and `npm run version:bump -- patch --notes-file /path/to/notes.md`. See [version management (Chinese)](docs/distribution.md#版本管理) for setup requirements, failure handling, and commands.

Settings → App updates offers **Every release** (default) and **LTS only**. Both manual and automatic checks use the selected policy. Every release includes regular and LTS `vX.Y.Z` releases. Main preview builds remain available for download on GitHub Releases. LTS only selects releases explicitly designated for long-term support. Sparkle's standard interface handles download, installation, and relaunch. Development and headless instances only probe for updates.

## Development

Use **Rust 1.99 and Node.js 26.15.1 (pinned by the repository)**, npm, and Xcode Command Line Tools with the macOS 26 SDK or later. **Tauri 2** hosts the Rust core and the **React 19 / TypeScript 7** interface in macOS WKWebView; Three.js renders 3D and React Flow renders 2D topology. Run these commands from the repository root. The default starts a real hidden Tauri application without displaying a desktop window:

```sh
npm ci
npm run dev
```

To inspect the desktop interface manually, use:

```sh
npm run dev:window
```

Development instances use isolated settings, Cargo build directories, and authenticated Unix sockets. They do not read or overwrite the installed app's personal settings. Press Ctrl+C to exit and drain the instance. Node is used only for build and development tools; the production backend runs in Rust. See the [development guide (Chinese)](docs/development.md) for headless debugging, targeted validation, and packaging commands.

Graph Engineering records requirements and validation results, and recommends targeted checks for the affected code. See [Graph Engineering (Chinese)](docs/development.md#graph-engineering) for commands and usage.

Task handoffs, audits, and migration experiment records stay local; `.gitignore` defines their exact scope. Public documentation, screenshots, migration interface contracts, and build-input JSON files remain tracked. Store handoffs in `docs/codex-handoffs/` and preserve required evidence outside temporary task directories. The existing [task closeout tool (Chinese)](docs/development.md#任务收尾), `npm run closeout:task`, requires a handoff already committed to remote main and cannot be used for these local records. Retain the worktree and report this limitation; do not force-add ignored files or bypass safety checks. Permission to push does not authorize cleanup.

## Documentation

The following documents are currently in Chinese:

- [Features, controls, and data boundaries](docs/features.md): topology, task history, local events, notifications, and settings.
- [Development and validation](docs/development.md): environment setup, headless debugging, targeted tests, and performance validation.
- [Installation, builds, and releases](docs/distribution.md): delivery, upgrades, CI, signed updates, and local cleanup.
- [Architecture and plugins](docs/architecture.md): collector lifecycle, standalone plugin packages, React views, and brand assets.
- [Performance baseline](docs/performance-baseline.md): measured workloads, results, and untested scenarios.
- [Product scope](PRODUCT.md) · [Design guidelines](DESIGN.md) · [Engineering rules](AGENTS.md).
