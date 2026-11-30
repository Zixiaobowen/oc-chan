---
name: oc-chan-graph-engineering
description: 接手 OC Chan 的实现、缺陷、验收和交付任务。AI 维护需求和源码关系、判断影响、执行定向检查与修复、登记交付回执和复盘故障。
---

从任务工作树运行以下子命令。CLI 使用保留工作树中 `scripts/graph-engineering.mjs` 的绝对路径。

实现、修复、实测验收或交付请求先接续已有任务，或用 `intake` 登记需求，然后用 `impact` 生成计划。仅实测的请求也执行这两步，工作树内的操作遵照用户给定的范围。图的需求与回执是保存在 Git 私有目录里的验收记录。子命令向 stdout 返回一个 JSON 对象。任务 ID 使用小写字母、数字和连字符，接续时沿用同一 ID。查询既有任务用 `query <task>`。查看项目交接用 `handoffs`，需要离线查阅时加 `--out <工作树外的新 HTML>`。需要刷新本地计划时用 `run`，根据 `next` 接手本轮请求涉及的任务。

技术栈月报由 GitHub Actions 的 `Monthly technology review` 提供。收到 `technology-review.json` 后，核对 `status`、失败原因及官方来源，按安全、维护和兼容性筛选候选。对采用的 `candidates[].id`，在对应任务工作树运行 `technology-intake <id> --input <报告绝对路径>`，再用 `impact <id>` 判断实际影响和验收范围。保留原始报告及 `query <id>` 返回的摘要，澄清后继续既有验证流程。

1. **图谱更新。** 从用户消息提取获准的原话、约束和可观察的条件。用 `intake <task> --input <file|->` 写入 `{parent,source:{kind,ref},text,constraints,criteria,questions}`，`ref` 指到具体消息。澄清后以最新需求序号为 `parent` 追加完整条件清单，沿用含义相同的条件 ID。工作树源码变更后刷新计划，以同一源码快照关联后续回执。
2. **影响分析。** 用 `impact <task>` 找出改动、反向引用、行为锚点、候选检查和缺口。`requirementCi` 按验收关联推荐检查，计划的 `ci` 由实际改动决定。需要特定差异范围时传 `--base <完整提交 SHA>`。核对源码与条件，补充已确认的 `paths` 和覆盖该条件的 `checks`，明确要求的事实写入 `expect`。根据结果决定实施范围与验证入口。仍影响任务的疑问写入 `questions`，按现有证据继续推进可独立完成的部分。
3. **验证与修复。** 已有图检查覆盖请求时，经 `run <task> --plan <当前计划序号> --out <工作树外的新目录>` 或单项 `verify <task> --check <id> --out <工作树外的新目录>` 执行，让工程图保存回执。实测请求在计划就绪后执行，涉及实现的任务在实现就绪后执行。回复前用 `query <task>` 核对条件、快照和有效回执。遇到失败先记录现场，定位根因并在任务范围内修正。源码或需求变化后重做 `impact`，用新计划复验，再回读结果。缺少验证入口或观察时说明具体条件与缺口。
4. **交付与收尾。** 依据当前计划和验收回执推进已授权的操作。可见窗口操作、推送、安装、发布和清理沿用对应工作流的授权。取得实际交付或原生观察后用 `record <task> --plan <序号> --check <id> --input <清单>` 登记，再用 `query` 核对。用 `record <task> --result <绝对路径>` 恢复中断的登记。交接写明任务 ID、最新需求版、计划序号、每项实测结论和原始回执路径。移除工作树前按既有门禁保全原件。
5. **故障复盘。** 用户报告故障或验证失败时，用 `incident <task> --input <文件>` 登记来源、实际现象与已有失败回执。修正并通过同一条件的当前复验后，用 `resolve <task> <事件序号> --input <文件>` 把根因出处、修正路径和通过回执连回事件。后续任务可用 `query --behavior <行为 ID>` 回读同类故障及相应的验证入口。

自动实施需要用户明确批准。先准备同仓独立的干净 Git 工作树，从任务当前工作树运行 `assign <task> --worktree <独立工作树>`。在独立工作树执行 `impact`，核对计划、无未决问题的验收条件、定向检查及已核验的可编辑文件。取得授权后运行 `approve <task> --plan <序号> --input <清单>`，清单用 `source:{kind,ref}` 指向授权，并列出 `paths`。用 `implement <task> --approval <序号> --omp <绝对路径> --out <外部新目录>` 派发，或交给已启用的后台入口。回读 `query` 核对实际变更、计划、检查和实施回执。用户更新需求后刷新计划和授权。实施中断且进程已退出时，用 `recover-implementation <task>` 登记结果，再检查保留的工作树和回执。

`background --state <工作树外的私有目录>` 每轮先接手一项匹配当前快照的已批准实施。没有可派发的实施时，从用户已授权登记的需求版本中选一项 `tern-hidden` 或 `local-app-gate`，核对计划并执行。接手时读 `latest.json` 和原始回执，再用 `query` 查当前任务。提交、推送、安装、发布、可见交互及清理各有授权和回执。

参数、检查范围和状态语义见 [开发与验证](../../../docs/development.md#graph-engineering)。
