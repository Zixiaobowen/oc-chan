# 开发与验证

[返回首页](../README.md)

命令和路径均相对仓库根目录。后台与桌面宿主使用 Rust，唯一宿主为 `src-tauri`。React / TypeScript 界面经 Vite 打包，在 macOS 系统 WKWebView 中运行。2D 拓扑使用 ReactFlow，3D 星系使用 Three.js。Node 用于前端构建、开发与验收工具，生产应用无需 Node。

## 运行

需要 Apple Silicon Mac、Rust 1.99（`rust-toolchain.toml` 固定）、Node.js 26.15.1（`.node-version` 固定）、npm，以及包含 macOS 26+ SDK 的 Xcode Command Line Tools。原生玻璃和验收驱动的系统要求不等于较旧 macOS 已验收；WKWebView 使用系统 WebKit，不打包 Chromium。

```sh
npm ci
npm run dev
```

启动器构建真实 Rust worker、原生系统插件、Swift Tern helper、Vite 页面和 Tauri 宿主，生成并 ad-hoc 签名实例内 `.app`，直接运行 `Contents/MacOS/oc-chan`。每次启动创建独立 `.dev-instances/instance-*`，隔离 profile、Cargo 产物和资源；bundle ID 由实例路径派生，同路径恢复保持一致。开发 plist 设置 `LSUIElement=true`，默认隐藏原生窗口，不显示 Dock/托盘，不允许激活外部应用、修改登录项或申请通知权限；不使用正式应用的个人设置或数据库。通知权限只读查询使用真实应用身份。

非默认 `acceptance` feature 提供认证驱动、真实 WKWebView 探针与截图，绑定实例、UID、令牌和有界请求。生产 features 为 `["custom-protocol"]`，不包含验收驱动、探针或测试信任根。构建回执使用 schema 3、`renderer: "react"`；开发 features 为 `["acceptance", "custom-protocol"]`，页面通过受控 custom protocol 加载。

按 Ctrl+C 先撤销新工作，再等待本实例宿主、插件、worker 及已确认后代退出，成功后回收临时目录。进程枚举单次最多 10 秒。收到退出请求或监测出错后，启动器按出生身份重新核对并排空本实例，排空阶段最多 25 秒。监测错误仍会报告，只有确认排空才写入停止回执。无法确认进程身份、排空或清理时明确失败并保留现场。需要保留本轮隔离配置以检查重启行为时：

```sh
npm run dev -- --no-cleanup
# 用上一条输出的实际绝对路径重新打开同一实例：
npm run dev -- --resume-instance /absolute/path/to/.dev-instances/instance-XXXX --no-cleanup
```

恢复实例复验 owner、排空凭证及构建记录；启动前核验 bundle 路径、Info.plist 身份、程序与资源摘要、代码签名，复用原 profile 和产物。旧裸 executable 记录明确拒绝；恢复不是源码修改后的自动重建入口。省略 `--no-cleanup` 时，正常退出会回收该实例及其中的 `.app`。不得手动改写 owner 文件绕过身份检查。

只有用户明确要求原生窗口交互时才使用 `npm run dev:window`。无头结果不能证明 Dock、物理托盘、可见焦点、系统授权框、VoiceOver或可见动效已通过。

### 本机提交检查

在主工作区执行一次 `git config --local core.hooksPath "$(git rev-parse --show-toplevel)/.githooks"`。同仓库的 linked worktree 共用该配置，主工作区需保有 `.githooks/` 和对应脚本。

`pre-commit` 检查已登记工作区的 `release/` 和开发实例应用路径，发现 `OC Chan.app` 时列出路径并阻止提交。可执行 `node scripts/check-local-apps.mjs` 在测试结束后立即检查。正常退出会回收本轮开发实例。遗留包先运行 `npm run cleanup:local` 预览，确认对应工作区的清理范围后再执行 `npm run cleanup:local -- --apply`。检查是只读的，正式安装路径 `/Applications/OC Chan.app` 在扫描范围之外。

## 真实应用场景

```sh
npm run smoke:renderer
npm run smoke:renderer -- --scenario collectors --out /tmp/oc-chan-collectors-new
npm run smoke:renderer -- --scenario marketplace --out /tmp/oc-chan-marketplace-new
npm run smoke:renderer -- --scenario notifications --out /tmp/oc-chan-notifications-new
npm run smoke:renderer -- --scenario topology --out /tmp/oc-chan-topology-new
npm run smoke:renderer -- --scenario sidebar --out /tmp/oc-chan-sidebar-new
npm run smoke:renderer -- --scenario schedules --out /tmp/oc-chan-schedules-new
npm run smoke:renderer -- --scenario task-cards --out /tmp/oc-chan-task-cards-new
npm run smoke:renderer -- --scenario project-board --out /tmp/oc-chan-project-board-new
```

当前 `scripts/smoke-renderer.mjs` 复用真实开发启动器，驱动隐藏且非 key 的 WKWebView 窗口，操作实际 React 页面、保存截图，并验证退出与实例清理。`--out` 必须指向全新证据目录。`all` 覆盖完整场景，各专项按实际脚本选择行为；不能用场景名称代替行为证据。报告保留 `nativeVisibleWindowAcceptance: false`，是否通过以实际运行证据为准。

`schedules` 验收定时任务页及配置详情：读取隔离 Hermes 配置中的长正文、工作目录和模型，检查 1280×860 / 880×640 的正文宽度、配置与历史独立刷新、任务切换、关闭与离页释放。传入 `--hermes-cli <启动器绝对路径>` 时，也通过真实界面新增、恢复、暂停并删除任务，同时读取隔离任务库核对结果。提供能在独立 `HOME` 和 `HERMES_HOME` 中运行的 Hermes CLI。验收不启动该任务库的调度器。退出时核对本次实例已回收。

`task-cards` 验收在独立 profile 发布真实 JSON 任务卡，检查空目录、无效文件提示、跨项目与独立任务筛选、父子关系跳转、缺失依赖、节点实例交接、扩展字段、原子替换后的刷新、画布在 1280 和 880 两档窗口宽度的交互，以及 IPC 权限边界。Graph Engineering 使用 `task-cards-hidden` 读取同次文件与交接、画布及 IPC 拒绝三个阶段的实测证据，并核对独立实例回收。任务卡发布方式及字段见[任务卡 v1 契约](task-cards.md)。

`project-board` 使用独立目录里的真实任务卡，检查项目泳道、阶段长列表、详情焦点、完整任务卡直达和状态刷新，在默认与最小宽度保存截图。Graph Engineering 使用 `project-board-hidden` 读取同次实测与回收证据。

验收 driver 使用真实 WKWebView 的 DOM、JavaScript 与 React 提交探针，截图及输入仍走实际宿主。总截止20分钟、构建10分钟、启动5分钟、场景6分钟、重启1分钟；其他分阶段预算以当前脚本为准。`--fault fixture|ipc` 仅用于 `all` 的故障验收。失败保存 `result.json`、日志与已捕获截图并返回非零。

功能验收范围继续包括历史分页/取消/锁库恢复、事件筛选与分页、来源停用恢复、通知设置与权限、设置写入失败及回滚、脱敏诊断、窗口授权、ReactFlow 2D/Three.js 星系视图交互、同 profile 重启、独立启动恢复、插件市场安装/升级/取消/摘要拒绝/失败恢复，以及侧栏布局持久化。脚本恢复不等于本次验证已通过，任何缺少的行为证据都应明确记录。

真实输入夹具应使用独立存活进程、FD、JSONL、JSON、plist与SQLite，由生产 Rust 采集器读取，不能播种假快照或借用个人数据。性能夹具现位于 `scripts/performance/agent-fixtures.mjs`，通过 `stopAgents` 排空真实进程。市场签名夹具入口仍为 `OC_CHAN_ACCEPTANCE_MARKET_FIXTURES`，只允许 acceptance 无头开发实例；同 profile 重启须复用信任根，不能从可写安装目录建立信任。正式构建不读取该入口。

资源断言应使用 Rust 资源池的 `history`、`events` 等固定标签；业务来源 `hermes-events` 与分页来源 `hermes` 不同。缺少资源记录必须失败。暂停显示只取消视图查询，后台事件采集继续；停用事件后才要求对应资源归零。诊断未知资源标签须脱敏并标明无效字段。

设置持久性应回读完整磁盘字节，并与带明确运行时覆盖的状态区分。登录/无头模式临时关闭 Dock 与防休眠不能覆盖保存偏好。侧栏继续使用 `sidebarCollapsed`、`sidebarWidth`，保留单在途与最新待提交、失败回滚和重试；188px再向左64px收起、恢复原宽度、⌃⌘S、紧凑导航、三档文字和焦点要求仍需定向验收。

鼠标、文本、按键与窗口坐标按 WKWebView/AppKit 实际路径验收；CSS像素、页面缩放、窗口边框、内容区和物理像素分开记录。880×640、1280×860、200%文字及长内容仍是要求。WKPreferences [`tabFocusesLinks`](https://developer.apple.com/documentation/webkit/wkpreferences/tabfocuseslinks) 与 DOM 焦点行为须按真实页面核验。隐藏截图和动作回执不能证明 VoiceOver、物理 Tab、可见缩放或60/120Hz呈现通过。

拓扑菜单仍须覆盖右键、键盘、外部关闭、Escape及焦点归还；Tern导航必须走真实宿主命令，无头拒绝不等于前台切换验收成功。Three.js 按需绘制及 ReactFlow 动效须覆盖隐藏/暂停/离页取消、有界缓存和 WebGL 资源释放；`requestAnimationFrame`、WebGL draw 返回及驱动往返不能当作可见帧率或GPU完成证据。

## 定向检查

按影响范围选择已有测试，普通局部修改不默认跑全仓。全量宿主迁移属于跨模块变更，需要覆盖全部新核心及桥接。

```sh
npm run typecheck
npm run test:desktop
cargo build -p oc-core --bin oc-data-worker --features acceptance
OC_DATA_WORKER_TEST_EXECUTABLE="$PWD/target/debug/oc-data-worker" cargo test -p oc-core --features acceptance --lib -- --test-threads=1
node --input-type=module -e "import { runRustTests } from './scripts/ci-tests.mjs'; process.exitCode = runRustTests(['host'])"
cargo test -p oc-installer --lib -- --test-threads=1
node --test scripts/develop.test.mjs
node --test scripts/performance/*.test.mjs
npm run test:release
```

需要实际 worker 或签名 fixture 的显式忽略测试必须单独配置环境执行，不能把默认忽略当通过。CI 根据变更路径映射 Rust 包、前端与脚本行为测试，未映射代码或测试明确报错。查看计划：`npm run test:ci -- --plan src-tauri/src/host.rs`。

宿主测试构建实际资源及 Vite 页面，并通过 Tauri 构建配置传入资源；优先使用已有 CI 宿主组编排。直接执行 Cargo 测试同样必须满足前端输出、系统 collector、签名市场夹具及资源配置要求，不能用空目录代替真实资源。

应用更新使用独立场景 `npm run smoke:renderer -- --scenario updates`。开发与无头实例只执行更新探测，不启动 Sparkle 下载/安装界面；正常安装版的自动检查由 Sparkle 管理。场景通过不代表真实安装、重启或可见标准更新界面已通过，相关证据须分别记录。

React 页面、Tauri 入口、WKWebView 探针及构建变更按选择器映射到真实 renderer smoke。删除路径必须保留删除状态，重命名展开两侧路径，不能把未知删除当作全量测试；下面仅输出计划：

```sh
node --input-type=module -e "import { execFileSync } from 'node:child_process'; import { changedFiles, selectTests } from './scripts/ci-tests.mjs'; const base = execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], { encoding: 'utf8' }).trim(); const changes = changedFiles(base); console.log(JSON.stringify({ files: changes.files.length, removed: changes.removed.length, plan: selectTests(changes.files, undefined, changes.removed) }, null, 2))"
```

## 资源与性能

```sh
node scripts/performance/run.mjs --mode smoke --scenario startup
node scripts/performance/run.mjs --mode smoke --scenario daily
node scripts/performance/run.mjs --mode smoke --scenario stress
node scripts/performance/run.mjs --mode smoke --scenario topology
node scripts/performance/run.mjs --mode smoke --scenario soak
# 单独安排的24小时常驻测量：
node scripts/performance/run.mjs --mode baseline --scenario soak --out /tmp/oc-chan-rust-soak-new
```

入口仅接受普通用户 `--sampler user`，不申请新系统权限，也不接受 root 采样。`run.mjs` 报告 schema 3，记录构建/启动阶段、实际核心发布、事件投递和 React commit、分通道消息与JSON字节、WebGL draw和原生rAF桶，以及RSS、单核CPU、FD和进程数；缺少文件事件专属watch时间与各采集分区span，不把JSON载荷字节当作传输封装字节。

C/libproc 采样核验出生身份的宿主和可观察后代，并单独记录启动器。acceptance-only WebKit实例关联提供出生身份核对后的XPC记录，共享身份去重；不可用角色、关联租约到期、不完整CPU区间与亚采样周期生命周期缺口均显式保留，不填零。XPC可能共享，因此不能声称独占应用总内存或自动推导改善幅度。WebGL draw只证明原始方法返回；隐藏WK可能暂停rAF，均不证明GPU完成或物理显示帧率。

startup baseline运行10轮；idle覆盖主窗、托盘及均隐藏；daily baseline运行5轮，每轮预热120秒、测量600秒，smoke预热2秒、测量8秒。真实夹具包含32会话，L2与soak使用128会话；stress覆盖资源边界，soak baseline为24小时。真实进程发现、文件写入、事件频率、历史查询、变更与交互计数写入workload证据；源码变化、采样失败、排空或清理失败均失败。具体负载与阈值以 `scenarios.mjs`、`soak-scenario.mjs` 和共享 workload 为准，不将所有场景概括为8秒。

`topology` 只运行拓扑渲染压力场景。脚本从 128 个真实采集会话扩展出 128、500、1200、2000 个渲染节点，检查绘制、超限拒绝及恢复。扩展节点只计入渲染负载，采集样本始终为 128 个会话。

`scripts/performance/compare.mjs` 对冻结基线与候选执行对照，生成schema 2比较报告，并断言共享夹具、实际负载、视口与计数一致；构建管线、驱动开销、watch及进程归属覆盖差异仍须说明，不自动宣称性能提升。[历史性能基准](performance-baseline.md)与本地 `docs/codex-handoffs/2026-11-10-rust-migration-integration.md` 仅证明当时实现，旧Electron、Tauri和GPUI证据均不能当作本次恢复成绩。当前实现尚未验证；短测不证明24小时、睡眠/网络切换或16GiB硬件通过。

## 构建与打包

```sh
npm run build
npm run package
npm run dist
```

`build`执行 Vite 前端打包和 Rust/Tauri release 构建；`typecheck` 检查前端类型。`package`生成目录应用，`dist`生成DMG和ZIP，稳定发布另生成签名的 `appcast.xml`，不再生成 `latest.json`。产物位于`release/tauri/`，实际路径以schema 3的`build.json`和对应`distribution.json`为准；回执标记`renderer: "react"`，生产features为`["custom-protocol"]`。构建验证Rust与renderer依赖许可及 Sparkle 2.10.1 官方归档 SHA-256/逐文件 pin，保留完整 framework 和上游签名 helpers（包括封印内的 Headers/Modules）；包内不分发Node/Electron/Chromium，WKWebView由系统提供。Sparkle 的生产体积增量须以实际产物测量，不能以历史预算证明已达标。

本地默认ad-hoc签名，不代表Developer ID、公证或正式安装验收。打包不替换`/Applications/OC Chan.app`；安装、发布和推送的授权与回执分别处理。完整门禁和清理要求见[安装、构建与发布](distribution.md)。

## Graph Engineering

在 OC Chan 会话里直接提出需求、缺陷、验收或交付请求。项目 `AGENTS.md` 指引 AI 接手工程图，按 [工程图 Skill](../.agents/skills/oc-chan-graph-engineering/SKILL.md) 更新图谱、分析影响、执行定向验收和修复、登记交付回执、复盘故障。AI 调用下列命令，根据当前任务状态推进并汇报回执。用户通过对话补充需求或授予相应操作权限。

图命令 `node scripts/graph-engineering.mjs` 从任务工作树的 Git 根目录解析路径。`impact` 需要项目已安装的 TypeScript 和可在 PATH 中找到的 Cargo。任务首次录入时绑定工作树真实路径和 Git 目录的设备、inode、出生时间。需求、计划、证据和故障记录只追加到 `$(git rev-parse --path-format=absolute --git-common-dir)/oc-graph-engineering/tasks/<task>/`。目录权限为 `0700`，记录为 `0600`。每个任务最多 512 条，每条 1 MiB，累计 16 MiB。

下面是一份可直接录入的需求。实际使用时将 `ref` 换成本次用户消息的位置，把待回答的问题保留在 `questions`。

```json
{"parent":null,"source":{"kind":"manual","ref":"docs/development.md#graph-engineering"},"text":"2D OMP 节点可通过右键跳到对应 Tern 标签页","constraints":[],"criteria":[{"id":"menu","observable":"2D OMP 节点可以打开菜单并用 Escape 恢复焦点","behavior":"tern.2d-navigation","paths":[],"checks":[{"id":"tern-hidden","expect":{"escapeRestoresAgent":true}}]},{"id":"target","observable":"选择菜单项后对应 Tern 窗口、标签和分屏获得焦点","behavior":"tern.2d-navigation","paths":[],"checks":[{"id":"tern-foreground"}]}],"questions":[]}
```

```sh
node scripts/graph-engineering.mjs intake tern-navigation --input /absolute/path/requirement.json
node scripts/graph-engineering.mjs impact tern-navigation
node scripts/graph-engineering.mjs verify tern-navigation --check tern-hidden --out /absolute/outside/worktree/new-run
node scripts/graph-engineering.mjs query tern-navigation
node scripts/graph-engineering.mjs handoffs --out /absolute/outside/worktree/new-handoffs.html
node scripts/graph-engineering.mjs query --behavior tern.2d-navigation
```

`node scripts/graph-engineering.mjs run` 执行一轮项目扫描。它复用当前工作树仍有效的计划，为缺失或过期的计划生成新记录，按任务返回 `planning`、`status` 和下一步 `next`。同仓其他工作树及已归档任务只读。刷新时保留与原计划 HEAD 不同的比较基准，其余以当前 HEAD 为基准。每轮最多读取 64 个任务、16 MiB。`next` 可指向补充需求或关系、派发已批准的实施、开始验证、登记观察、修复、关闭事件或完成。

`handoffs` 读取同仓私有任务存档，按当前快照计算每项所处的交接阶段。加 `--out` 可以生成私有的离线 HTML，目标必须是工作树外尚未存在的文件。展开任务可查看缺少的检查、事实和源码关联，并打开计划、当前回执或历史回执。报告只显示任务 ID 和验收状态，生成报告无需刷新计划。

实现就绪后，用 `node scripts/graph-engineering.mjs run <task> --plan <序号> --out <工作树外的新目录>` 执行该计划声明的固定检查。每个检查至多执行一次，当前计划中已经满足所有相关条件的回执会复用。每个实际检查使用输出目录下以检查 ID 命名的子目录。需原生或交付观察的项目留在 `awaiting-observation`，取得原始回执后用 `record` 登记。重跑单项检查仍用 `verify`。

项目扫描返回 `0` 表示扫描完成。计划验证返回 `0` 表示所声明的可执行检查均满足其条件，`1` 表示这部分尚未通过或运行中发生变更。两种模式均用 `2` 表示参数、读取、预算、范围或计划错误。任务是否通过验收以 `query` 或 `run` 的任务状态为准。

`intake` 也接受 `--input -`。澄清时 `parent` 填上一版需求的记录序号，再提交完整的当前条件清单。每条条件声明可观察结果、行为或已核验的仓库文件和检查 ID。`checks[].expect` 可要求该检查公开的标量事实，例如 `local-install` 的 `historyState:"available"`。实际键见 [检查合同](../scripts/graph-engineering/contracts.mjs)。

`impact` 默认比较 HEAD 和磁盘，也接受 `--base <40 位提交 SHA>`。`changes` 和 `ci` 按实际改动给出受影响路径、反向引用、行为锚点与执行范围。`requirementCi` 依据每条条件的有效路径和行为锚点提供静态候选，即使工作树干净也有选择依据。候选的反向引用 ID 可在 `edges` 中定位来源。找不到测试映射、导入或唯一锚点时查看 `gaps`、`requirementCi[].unmapped` 与 `unavailable`。可在新一版需求中补充已确认的 `paths`，可复用行为则维护 [行为目录](../scripts/graph-engineering/behaviors.json)。每份计划记录需求版、比较基准、交付源摘要、额外文件摘要及工作区状态。

| 检查 ID | 通过回执覆盖的范围 |
| --- | --- |
| `ci-js`、`ci-rust` | 本计划实际运行的测试文件或 Rust 组及退出码。空组无法执行；覆盖完整套件时显式传 `--allow-full '理由'`。 |
| `ci-js-targeted` | 每条声明该检查的条件须在 `paths` 中列出至少一个已有 CI 映射的 JS 测试文件。回执保存实际运行的合并去重文件列表及退出码。 |
| `tern-hidden` | 真实隐藏 WKWebView 的 OMP 菜单、外部点击、键盘焦点、无头跳转拒绝和实例回收。 |
| `collectors-hidden` | 真实隐藏 WKWebView 中的来源清单、四个分区、重试失败和恢复，并回读本次实例与夹具回收。 |
| `events-hidden` | 真实分页失败后按 Enter 重试，等待时保留原页和焦点，完成原请求后将焦点移到刷新操作。 |
| `task-cards-hidden` | 真实隐藏 WKWebView 中的任务卡文件及交接、刷新、画布两档宽度交互、IPC 权限拒绝及实例回收。`canvasWidthsVerified:true` 表示画布阶段通过且记录了 1280 和 880 两档宽度。 |
| `tern-foreground` | 同次授权可见操作的 observation、Swift verify 和指定 Tern 窗口 inspect，核对前台 PID、窗口、会话、标签及分屏。 |
| `local-app-gate` | 扫描时已登记工作树内门禁覆盖的副本，保留路径或扫描错误。 |
| `local-app-cleanup` | `cleanup:local` 应用模式报告中实际移除的具体项。该生产者按工作树标识操作，跳过 `source-snapshot`。 |
| `local-delivery` | 本地交付及构建清单的版本、构建 ID、签名、ZIP/DMG 验证声明和摘要。需要检查实际包时使用 `npm run install:local -- --check-delivery`。 |
| `package-size` | 同一 arm64 `buildId` 的交付、构建和包清单，保存 `.app`、Tern helper、ZIP、DMG 字节数和各自预算余量。 |
| `local-install` | 正式目标的安装事务、进程出生身份、React 提交、IPC 往返、各分区及历史状态。依据源码摘要和构建 ID 与交付关联。 |
| `github-main`、`github-release` | 干净计划下回读的 main 提交，或匹配工作流、标签、上传附件及摘要的预览／稳定发布。 |
| `worktree-closeout` | 预检和各项阻塞，或含门禁依据、目录与 Git 登记均消失的终态回执。可从同仓保留的工作树登记。 |
| `handoff-view` | 当前计划生成的 HTML 及实际浏览回执，核对任务展开、计划与回执打开、历史状态和需求原话的可见范围。 |

`verify` 每次执行一个固定入口，`--out` 的父目录须存在，目标目录由本次执行独占创建。退出码 `0` 表示检查通过，`1` 表示明确失败或证明不完整，`2` 表示参数、读取、预算、并发或身份错误。stdout 输出一个 JSON 对象，诊断和实际执行范围写入 stderr。执行后的 `graph-result.json` 可用 `record <task> --result <绝对路径>` 恢复登记，工具会核对原始回执与摘要。

已有操作用 `record <task> --plan <序号> --check <id> --input <清单>` 登记。清单格式为 `{"ref":"实际操作来源","observedAt":"2026-11-20T00:00:00Z","files":{...}}`。`files` 的键按上表对应的入口固定，路径必须为绝对路径。前台用 `observation/native/tern`，清理或收尾用 `report`，交付用 `delivery/build` 或 `failure`，体积用同次交付的 `delivery/build/package`，交接视图用 `html/observation`，安装用 `installation/installed/authorization/readiness`，远端用 `remote` 或 `run/release/tag` 加可选 `assets`。每个原件最多 8 MiB，每次导入合计 16 MiB。需要在工作树移除后复核的原件先保全到外部，收尾终态回执保存在 Git common dir 的 `task-closeouts/`。

`query` 对当前计划按观察时间选取每项检查的最新结果。检查通过且 `expect` 全部相符才可验证该条件。失败或值不符显示 `failed`，缺关系、检查、当前回执或事实字段显示 `pending`。所有条件通过且未决问题为空时任务为 `verified`。源码变化显示 `stale`，重新 `impact` 后执行相应检查。工作树移除或身份变化显示 `archived` 和 `snapshot.live:false`。原始文件不可见时仍保留当时的摘要和观察，并报告 `MISSING_ARTIFACT`。

故障用 `incident <task> --input <文件>` 记录 `revision`、`plan`、`criterion`、`behavior`、失败的 `evidence` 序号、消息 `source` 和现场 `observed`。用户直接报告的现场观察可用 `evidence:null`。修正并复验后，`resolve <task> <事件序号> --input <文件>` 记录 `cause`、`source:{path,line}`、`fixPaths` 和最新通过回执的 `verification` 序号。`query --behavior <id>` 返回已定位并复验的故障、原因出处和回执引用，最多查 64 个任务、16 MiB。

定向回归使用 `node --test scripts/graph-engineering.test.mjs scripts/graph-engineering/technology-review.test.mjs scripts/ci-tests.test.mjs`。交付和安装适配器通过隔离样本验证，实际交付、正式安装、可见跳转、发布及项目清理分别保留各自的操作回执。

### 批准并派发实施

需要自动实施时，AI 从当前任务工作树把任务分派到同仓独立的干净 Git 工作树，在该工作树生成以 HEAD 为基准的计划。审批记录绑定需求版本、计划、工作树、明确授予实施权的消息和允许替换的文件。待答问题须关闭，每条验收条件须声明检查，并至少包含一项可隔离运行的 `ci-js`、`ci-rust` 或 `local-app-gate`。审批文件最多 16 个，均须为计划已捕获的现有 Git 跟踪文件。

```sh
graph_cli=/absolute/path/to/oc-chan/scripts/graph-engineering.mjs
node "$graph_cli" assign <task> --worktree "<独立工作树>"
cd "<独立工作树>"
node "$graph_cli" impact <task>
node "$graph_cli" approve <task> --plan <计划序号> --input <授权清单>
node "$graph_cli" implement <task> --approval <审批序号> --omp <OMP绝对路径> --out "<工作树外的新目录>"
node "$graph_cli" query <task>
```

`graph_cli` 指向保留工作树中的已知入口。切换目录后仍可为较早提交创建的独立工作树生成计划和执行检查。

审批清单格式为 `{"source":{"kind":"omp","ref":"会话/授权消息"},"paths":["scripts/closeout-task.mjs"]}`。`implement` 在 macOS 上让无工具的 OMP 根据完整需求与获准文件提出替换，重新校验工作树后应用。单文件最多 32 KiB，输入和输出各最多 128 KiB。修改后重新计算 CI 范围，只运行需求声明的可隔离检查。检查在 macOS 沙箱中运行，写入限于回执目录的 `runtime` 和 `/dev/null`，外部网络与 Apple Events 被禁止。依赖须从本机现有工作树及缓存可用。全量套件、隐藏或可见窗口验收及交付操作走各自的授权和入口。

`query` 的 `implementations` 保留审批、实际改动摘要、检查证据和 `implementation-result.json` 所在目录。实施退出码 `0` 对应 `verified`，`1` 对应 `pending`、`held`、`failed` 或 `incomplete`，`2` 对应审批、范围或记录错误。检查结论仍按需求条件和实际回执读取。一次审批只派发一次。若任务进程已退出而结果尚未登记，在同一工作树运行 `recover-implementation <task>`，回填已保留的结果或登记为 `incomplete`，保留工作树供检查。修订需求或更换计划后须重新批准。

### 后台验收

macOS 上可由用户级 LaunchAgent 在登录期间定时执行 `node scripts/graph-engineering.mjs background --state <工作树外的私有目录>`。`ProgramArguments` 使用 Node 和 CLI 的绝对路径。设置 `WorkingDirectory` 为保留的工作树，`PATH` 包含当前 Node、npm、Cargo 和系统工具，`RunAtLoad` 及 `StartInterval` 控制启动与周期。用户级任务的状态可用 `launchctl print gui/$(id -u)/<label>` 查看。

`ProcessType` 使用 `Standard`（默认值）。隐藏验收会构建独立应用，并在构建期间以固定时限检查进程归属。一次实测中，使用 `Background` 资源分类的构建因进程检查超时中止。

状态目录权限为 `0700`，下列 `config.json` 权限为 `0600`。`revision` 使用已登记的需求版本。每个任务登记一项检查，最多登记 16 个任务。

```json
{"schema":1,"omp":"/absolute/path/to/omp","tasks":[{"task":"tern-navigation","revision":1,"check":"tern-hidden"}]}
```

每轮先从同仓任务中选取至多一个当前已批准、快照仍匹配且尚未派发的实施，在专属工作树运行。没有可派发的实施时，刷新保留工作树中已登记检查的计划。OMP 从尚无回执的 `tern-hidden` 或 `local-app-gate` 中选择至多一项，工具执行前再次核对计划和快照。验证结果关联到当前需求，明确失败会形成故障记录。当前计划已有回执时保留其结论，源码变更后才自动复验。需求修订后按新授权更新验收任务登记，实施按新计划单独审批。

`latest.json` 原子更新本轮状态、证据编号和交接。验收保留 `check-*` 下的 `background-decision.json` 和 `graph-result.json`，实施保留 `implementation-*` 下的模型回复、实施结果和各项检查回执。无可运行项目为 `idle`，OMP 主动暂缓为 `held`，验收记录 `passed`、`failed` 或 `incomplete`，实施沿用上文状态，配置和执行流程错误为 `error`。退出码 `0` 表示空闲、验收暂缓、复用或通过，`1` 表示失败、待补实施证明或不完整，`2` 表示配置、范围、读取或执行流程错误。

### 月度技术栈检查

[Monthly technology review](../.github/workflows/technology-review.yml) 在默认分支启用后，于每月 1 日 02:23 UTC（北京时间 10:23）由 GitHub Actions 触发，也可从 Actions 手动运行。它查询 npm 直接依赖、Cargo 工作区在 Apple Silicon macOS 上的直接运行和构建依赖、Rust 工具链、CI 的 Node.js LTS 主版本及 Sparkle，并用 npm audit 和 RustSec 核对两个锁文件。CI 的 Node.js 配置固定完整版本，候选记录 LTS 主线变化。

每次生成 `technology-review.json`，保存源码提交、已核对的输入 SHA-256、各来源的实际结果和 `candidates`。每项候选包含当前值、目标版本或公告 ID、官方来源、关联清单和稳定 ID。报告依次列出安全公告、维护公告、兼容版本更新和跨兼容版本更新。`0.x` 的次版本变化按跨兼容版本处理。上游查询失败时，报告保留可用候选和失败原因。输入盘点失败时，报告记录失败原因，候选为空。两种情况均返回 `incomplete` 和退出码 `1`。输入在扫描期间变化时，本轮候选失效。无效的输出路径或写入错误返回 `2`。Actions 产物保留 90 天，需要后续查证的报告应随任务回执保全。

在 OC Chan 会话中把报告交给 AI。它先确认候选的版本路线、平台影响和所需验收，采用后在对应任务工作树中录入并生成影响计划。已有候选按 ID 复用，首次录入会核对关联输入的摘要。`query` 可沿任务追到报告摘要、上游版本或公告和仓库清单。选用候选后，再按工程图的验证和回执流程推进。

```sh
# 本地按需生成报告，输出文件须尚未存在。需要 Node.js、Cargo 和 cargo-audit 0.22.2。
node scripts/graph-engineering.mjs technology-review --out /absolute/path/technology-review.json

# 使用报告 candidates 中的实际 ID，在对应任务工作树中运行。
node scripts/graph-engineering.mjs technology-intake <candidate-id> --input /absolute/path/technology-review.json
node scripts/graph-engineering.mjs impact <candidate-id>
node scripts/graph-engineering.mjs query <candidate-id>
```

## 任务收尾

并行任务交付分别记录源码、证据保全和临时 worktree 状态。新建临时目录使用唯一命名的任务/集成分支，通过 `HEAD:main` 推送；main/master 只检出在保留工作区。创建时在本地交接中记录绝对路径、用途及清理授权；已有目录、其他任务、长期工作区和用户要求保留的目录不自动纳入。推送不包含清理授权。

实现及公开文档按授权提交并推送 GitHub main。交接放在本地 `docs/codex-handoffs/`，列明本任务目录、实际检查结果、安装/发布的独立状态、原始证据位置和保留方式；交接、审计与迁移实验记录按 `.gitignore` 排除，不再随任务推送。原始日志、截图、安装回执、源码快照、ZIP/DMG 应在目标 worktree 之外保存并核对内容。公开文档、截图、迁移接口契约和构建依赖 JSON 继续入库。

**当前限制：**现有 `closeout:task` 仍要求交接在远端 main 和入口 HEAD 中具有一致 blob，不能用于上述本地交接。此时保留工作树并明确报告“本地交接不满足远端门禁”；不得强制添加忽略记录、借用无关交接或绕过安全检查。以下仅说明工具现有契约，不授权执行清理；只有另行明确的清理授权和全部原有前提均满足时才适用。

从同仓一个保留的工作区运行，替换为本任务实际路径：

```sh
npm run closeout:task -- --worktree /absolute/path/to/oc-chan-task --handoff docs/codex-handoffs/YYYY-MM-DD-topic.md
```

默认输出 JSON 报告，不删除工作树材料；为核验实时远端会执行 `ls-remote` 和 `fetch`。目标 HEAD 必须在 GitHub main 的祖先链中；交接必须已提交，保留工作区中的版本与远端 main 的常规 blob 一致。工具不以旧 `origin/main` 缓存、相似补丁或文件内容大致相同替代合入证明。

所有暂存、未暂存和未跟踪内容都会阻止删除，包括文档、技能和未入库交接。ignored 清单单独报告，默认也阻止删除。逐项检查其内容后，只有可重建产物、或必要材料已在目标外保存且核验的条目，才能显式传入可重复的 `--discard <精确相对路径>`，例如确认后添加 `--discard node_modules`。参数只匹配报告中的精确条目，不接受通配符或父目录泛匹配；不能将报告全部自动转成 `--discard`。`out/`、`release/` 或 `.dev-instances/` 的名字本身不是可丢弃证明。

`assume-unchanged` 和 `skip-worktree` 可能隐藏本地改动；发现这些索引标记也会拒绝收尾，工具不会自动取消标记或重置文件。报告中的 `dirty` 列出状态与路径，不读取或公开文件正文。

本任务会话及进程退出、预检无阻塞后，对同一目标和已审阅参数加 `--apply`：

```sh
npm run closeout:task -- --worktree /absolute/path/to/oc-chan-task --handoff docs/codex-handoffs/YYYY-MM-DD-topic.md --apply
```

执行前重新核验路径身份、HEAD、全部改动、ignored 清单、实时远端及交接，并通过 macOS `lsof` 检查目标中的打开文件和工作目录。主仓、执行者所在树、main/master、锁定或失效登记、外仓、符号链接祖先和在用目录均拒绝；不发送停止信号，不删除分支，不使用 `--force`、`reset`、`stash` 或 `clean` 绕过。

收尾使用普通 `git worktree remove`，随后核对目录不存在且注册记录消失。`--apply` 将本地计划及结果保存在 Git common dir 的私有 `task-closeouts/` 下，报告返回 `receiptPath`，目标移除后仍能读取；原始证据仍位于事先保全的位置，工具不会自动移动或归档它们。阻塞与错误返回非零；最终交付须区分“已推送、收尾完成”和“已推送、收尾阻塞”，记录剩余目录及具体原因。

这些检查不能对不合作的外部并发写入提供原子保证。收尾期间不得在目标中新启动会话或构建；已检测到的远端/进程查询失败（包括权限报错）会保留目录。成功的 `lsof` 查询仅覆盖当前用户可观察的进程，不能独立证明所有会话和进程均已退出，退出确认仍是操作者前置责任。该入口的进程门禁针对 macOS；其他平台不执行删除。

定向回归使用隔离的临时 Git 仓库与本地 bare remote，不访问真实 GitHub、不删除工程工作树：

```sh
node --test scripts/closeout-task.test.mjs scripts/push-main.test.mjs scripts/ci-tests.test.mjs
```
