<p align="center">
  <img src="resources/brand/oc-chan-icon.svg" width="112" height="112" alt="OC Chan" />
</p>

<h1 align="center">OC Chan</h1>

<p align="center">
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <strong>在 Mac 上按项目查看 Agent 工作、任务卡与交付进展。</strong>
</p>

<p align="center">macOS · Apple Silicon · Rust / Tauri / React · 本机 Agent 工作看板</p>

<p align="center">
  <a href="#功能">功能</a> ·
  <a href="#安装与体验">安装与体验</a> ·
  <a href="#支持范围">支持范围</a> ·
  <a href="#开发">开发</a> ·
  <a href="#文档">文档</a>
</p>

同时开着多个 Agent 和后台任务时，OC Chan 把本机各项目的工作进度、任务卡和会话集中到一个桌面窗口。

## 功能

### 按项目看工作进度

首页「项目看板」把本机任务卡排入不同颜色的项目泳道。左侧是待下水，中间是推进与验收，右侧是已上岸。阶段跟随任务卡更新；长列表可以分页，点击卡片在右侧查看目标、交接、产物和验收条件，并可进入完整任务卡。已采集但未匹配到当前任务卡的 Agent 会话可以单独查看。

### 看见 Agent 之间的协作关系

默认的 3D 视图中，一个项目对应一座星系，每个主会话任务及其子代理组成一个任务系统。主 Agent 是恒星，子 Agent 是行星。选择项目、任务或 Agent 可定位并查看详情。也可以切换到 2D 关系图，搜索、折叠分支和调整布局。父子关系来自实际采集证据，缺失或循环的分支会标为待归属。背景星点仅作装饰。

### 从 Agent 回到对应会话

切到 2D 视图，右键已关联的 OMP 节点即可跳转到对应的 Tern 标签页。子代理沿已确认的父链定位主会话。跳转前重新核对目标身份，已关闭或变更的会话会明确提示。首次使用需完成 Tern 集成和 macOS 辅助功能权限设置，详见[跳转说明](docs/features.md#协作拓扑画布)。

### 管理定时任务，追查执行结果

集中查看 launchd、cron、OMP 和 Hermes 的任务，按类型、范围、状态或名称筛选。Hermes 任务可查看逐次执行历史、耗时和投递结果；确认的执行失败、投递失败，以及数据源持续不可用和恢复会进入本地事件列表。通知默认关闭，可按来源或任务订阅。

在「定时任务」点击「新增任务」，填写名称、执行计划和任务指令，默认创建为暂停。在任务详情可暂停、恢复或确认删除。写入使用本机 Hermes CLI 的默认 profile，launchd、crontab 和 OMP 继续提供只读查看。

打开任务可按需查看任务指令、脚本或命令、参数、工作目录、模型及原始调度配置（以来源实际提供的字段为准），与执行历史分别刷新。配置正文只在本机详情面板中读取，不进入周期快照、事件或脱敏诊断；不会执行任务。

### 查看跨项目任务卡与 Agent 交接

在「任务卡」查看本机任务及所属项目，根据项目、状态和内容筛选，打开详情查看目标、验收条件、父子关系、前后依赖、Goal/Graph 节点实例和交接记录。独立任务和同时属于多个项目的任务使用同一份文件协议。Plan、调研、Agent 和定时任务可以使用 [任务卡 CLI 与 v1 契约](docs/task-cards.md) 发布和更新卡片，OC Chan 定期读取并展示实际内容。

可切换到「画布」查看父子关系和前置依赖，拖动、缩放或点击节点查看详情。两个视图共用筛选与选中的任务。

在任务卡页输入项目根目录的绝对路径，可扫描 `oc-task-cards` 和 `.oc-task-cards`，也可直接填写已有的 `task-cards` 目录。OC Chan 会保存路径，并在任务卡和项目看板中合并显示读取结果。任务卡页会显示当前默认目录，开发实例使用独立目录。清除扫描路径后回到默认来源。

### 按需装上系统监控

从应用内「插件」安装官方系统监控插件，查看 CPU、内存和网络趋势，以及磁盘空间和 CPU／内存进程排行。菜单栏面板可组合展示 Agent、任务和系统摘要。

左侧仅保留一个「插件」入口：点击名称打开安装、更新与卸载管理页，旁边箭头独立展开或收起已安装插件。系统监控从「插件 → 系统监控」进入；安装后显示，停用采集仍保留，卸载后移除。侧栏收起时，顶栏保留同名「插件」管理入口和已安装插件页面。

系统监控首次运行不自动安装。应用附带的插件包可离线安装；在线检查与更新需要对应发布源可用。安装、卸载和更新的完整说明见[插件市场](docs/architecture.md#插件市场与独立插件包)。

界面支持中英文、浅色／深色和六套主题；macOS 26 及以上可使用原生 Liquid Glass，并遵循系统辅助功能设置。

顶部「导航」按钮或 **⌃⌘S** 可收起侧栏，主导航和已安装插件移到顶栏，数据来源与设置保留在右侧。拖动分隔线可调整宽度，继续向内收拢可折叠，再次展开恢复保存宽度。窄窗口使用紧凑导航，详情面板尊重系统“减少动态效果”设置。

顶栏的刷新按钮可从任意页面刷新采集数据。点击图钉可让主窗口保持在其他普通窗口上方，再点一次取消置顶。

窗口顶部显示 14px OC 单色矢量标志、字标和导航按钮；原生窗口控制由 macOS 管理。数据来源与设置固定在展开侧栏的左下方，页面内容和详情分别滚动。

## 支持范围

不同来源提供的证据不同。进程存在、正在工作和近期有调用分别显示，未知状态不会记成零。

| 来源 | 可以查看 | 主要边界 |
| --- | --- | --- |
| OMP / Tern | 会话、父子关系、主会话工作状态、近期调用及 Tern 跳转 | 暂不能准确统计正在执行的子代理总数 |
| Codex CLI / 桌面版 | 当前会话、工作目录、可确认的父子关系 | 不提供精确活动状态、近期调用或外部窗口跳转 |
| Claude Code / OpenCode CLI | 存活进程与可读取的元数据 | 只有进程证据时，不推断正在工作 |
| Hermes | 定时任务、执行状态、逐次历史及确认的异常事件 | 默认 profile 的任务可管理，运行状态取决于数据库与进程证据 |
| launchd / cron | 任务配置、执行计划及可读取的状态 | 不提供统一的逐次执行历史，不推算下次运行时间 |

Hermes 按计划执行任务。采集数据与任务配置保留在本机，应用更新与插件更新会连接对应发布源。完整覆盖和隐私边界见[功能说明](docs/features.md#已知可见性边界)。

## 安装与体验

当前面向 **Apple Silicon Mac**，Intel 不在本期支持与验收范围。源码仓库公开。

推送到 `main` 后，GitHub Actions 自动构建，并在检查通过后发布 [预览 Release](https://github.com/Zixiaobowen/oc-chan/releases)，标签为 `preview-<运行编号>-<提交短 SHA>`。下载其中的 DMG 或 ZIP，使用 `SHA256SUMS.txt` 核对摘要；预览版不进入应用内稳定更新通道。[Build macOS 构建记录](https://github.com/Zixiaobowen/oc-chan/actions/workflows/build.yml)同时保留产物和验收证据，PR 只验证、不发布。具体步骤见[本地交付与手动升级](docs/distribution.md#本地交付与手动升级)。

应用内更新改用 Sparkle 2.10.1，以 Ed25519 验证稳定版更新源与 ZIP，无需付费 Apple 开发者会员。本地和默认发布包采用 ad-hoc 签名；这不等于 Developer ID 签名或 Apple 公证，也不消除 Gatekeeper 或首次安装的用户批准。正式版使用与包版本一致的 `vX.Y.Z` 标签；真实更新安装仍需独立验收。详见[发布与更新条件](docs/distribution.md#应用内更新)。

产品版本采用 `X.Y.Z`，以根 `Cargo.toml` 为准。GitHub Actions 的 **Prepare release** 入口选择 `patch`（修复）、`minor`（功能）或 `major`（重大版本），填写发布说明后自动创建版本 PR；PR 合并后，在 **Release stable** 输入相同版本，自动创建标签并触发正式构建。CI 校验 Cargo、npm 和锁文件版本一致，发布说明随版本保存，已有 Release 不覆盖。本地可用 `npm run version:check` 和 `npm run version:bump -- patch --notes-file /path/to/notes.md`。首次启用条件、失败处理及命令见[版本管理](docs/distribution.md#版本管理)。

设置的「应用更新」提供「每个版本」（默认）和「仅 LTS」两种策略。手动检查与自动检查都遵循所选策略。「每个版本」包含普通版和 LTS 版的 `vX.Y.Z` 发布，main 的预览构建仍通过 GitHub Releases 下载。「仅 LTS」只接收维护者明确标记的长期支持版本。下载、安装与重启由 Sparkle 标准界面负责。开发与无头实例只探测更新。

## 开发

使用 **Rust 1.99、Node.js 26.15.1（仓库固定工具链）**、npm，以及包含 macOS 26 或更新 SDK 的 Xcode Command Line Tools。Rust 核心由 **Tauri 2** 承载，**React 19 / TypeScript 7** 界面运行于 macOS WKWebView，3D 使用 Three.js、2D 使用 React Flow。以下命令在仓库根目录执行；默认启动真实隐藏的 Tauri 应用，不显示桌面窗口：

```sh
npm ci
npm run dev
```

需要手动查看桌面界面时，改用：

```sh
npm run dev:window
```

开发实例使用独立配置、Cargo 构建目录和认证 Unix socket，不读取或改写正式应用的个人设置。按 Ctrl+C 退出并排空本实例。Node 仅用于构建和开发工具，生产后台由 Rust 执行。无头调试、定向验收和打包命令见[开发文档](docs/development.md)。

工程图可记录需求与验收回执，并根据改动分析影响、选择定向检查。入口和使用方法见[工程图](docs/development.md#graph-engineering)。

任务交接、审计和迁移实验记录仅保存在本地，具体范围见 `.gitignore`；公开文档、截图、迁移接口契约及构建依赖 JSON 继续入库。交接保存在 `docs/codex-handoffs/`，必要证据应保全到临时任务目录外。现有[任务收尾](docs/development.md#任务收尾)工具 `npm run closeout:task` 要求交接已进入远端 main，不能用于这些本地记录：保留工作树并报告限制，不强制添加忽略文件或绕过安全门禁。推送不包含清理授权。

## 文档

- [功能、操作与数据边界](docs/features.md)：拓扑、任务历史、本地事件、通知和设置。
- [开发与验证](docs/development.md)：环境、无头调试、定向测试和性能验证。
- [安装、构建与发布](docs/distribution.md)：交付、升级、CI、签名更新和本机清理。
- [架构与插件](docs/architecture.md)：采集生命周期、独立插件包、React 界面与品牌资源。
- [性能基准](docs/performance-baseline.md)：已测负载、结果和未覆盖项。
- [产品约定](PRODUCT.md) · [设计规范](DESIGN.md) · [工程规则](AGENTS.md)。
