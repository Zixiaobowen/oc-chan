# OC Chan 任务卡 v1

任务卡让计划、研究和跨项目交接在 OC Chan 中可读。每张卡记录一个工作目标、验收条件、项目归属、依赖和当前状态。卡片由外部生产者维护，OC Chan 读取本机目录并展示卡片。Graph/Goal 的执行、调度、授权、重试和证据校验由外部流程负责。

## 文件契约

默认目录是 `~/Library/Application Support/OC Chan/task-cards`。每张卡是一个 UTF-8 JSON 对象，文件名为 `<id>.json`，位于该目录的第一层。跨项目工作使用同一张卡，在 `project_ids` 中记录多个项目标识。图边由生产者提供，即使相关卡尚未入库，依赖引用也可保留。

在「任务卡」中可另外保存一个扫描路径。填写项目根目录时，会查找根目录自身和下级目录中的 `oc-task-cards`、`.oc-task-cards`。也可显式填写名为 `task-cards` 的现有目录。开发实例在界面显示自己的默认目录。每个来源沿用相同的 JSON 契约，卡片 ID 应跨来源唯一。清除扫描路径只移除读取配置。

同一 ID 优先保留默认目录的有效卡，后续重名卡会显示读取问题。项目扫描跳过符号链接、`.git`、`node_modules`、`target`、`.venv`、Nx 缓存 `.nx`、备用工作树 `.worktree` / `.worktrees` 和项目根目录下的 `output`，最多检查 16,384 个项目条目。可显式选择备用工作树或其中的任务卡目录。范围仍受限时可改选更具体的子目录。

| 字段 | v1 约束 |
| --- | --- |
| `schema_version` | 必填，整数 `1` |
| `id` | 必填，匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`，与文件名去掉 `.json` 后完全一致 |
| `title`、`objective` | 必填，去除首尾空白后非空的字符串 |
| `acceptance_criteria` | 必填，至少包含一条去除首尾空白后非空的字符串 |
| `project_ids`、`depends_on` | 必填，合法 ID 数组，可为 `[]` |
| `status` | 必填，取 `draft`、`pending`、`ready`、`running`、`reviewing`、`blocked`、`paused`、`failed`、`completed`、`cancelled`、`skipped`、`expired`、`archived` 之一 |
| `parent_id` | 可省略，或写 `null` 或合法 ID |
| `priority` | 可省略，或写 `P0`、`P1`、`P2`、`P3`、`P4` 之一 |

扩展字段接受 JSON，存储和 CLI 回执保留原始内容。每卡最多 256 KiB、16,384 个 JSON 值，最大深度 32（根为 0，键名不计为值，每个对象、数组和标量各计一个值）。对象键必须唯一，字符串使用合法 Unicode，数值必须有限。大报告、原始数据和日志放在来源位置，卡内保留可访问的引用和版本。

OC Chan 读取目录最多扫描 512 个条目（含非 JSON 文件），最多读取 8 MiB 文件内容，返回给界面的原始 JSON 文本数组合计至多 2 MiB 序列化数据（包含字符串转义）、65,536 个 JSON 值。触及聚合上限时，界面可能只显示部分卡。生产脚本校验单卡，生产者管理目录规模和聚合预算。给隐藏锁文件和写入时的临时文件预留目录条目。详情中的「原始 JSON」保留原始文本和数字精度；格式化视图也会展示可能被 JavaScript 舍入的数字原文。任务 ID、版本标识和需要跨运行时精确比较的值宜使用字符串。

## Graph/Goal 与接班字段

核心字段之外，生产者可按下面的约定逐项补充。`revision` 是任务定义版本，目标、范围或验收条件变化时由维护者递增。`schema_version` 是文件格式版本。CLI 返回的 `etag` 是整份文件内容的 SHA-256，用于并发写入。状态、进度或交接变化会改变 `etag`，业务定义版本可以保持原值。

| 用途 | 建议字段 |
| --- | --- |
| 标识与元数据 | `key` 记录上游稳定键，`revision` 记录定义版本，`description`、`type`、`tags`、`metadata` 补充分类和项目约定。 |
| 归属与关系 | `project_ids` 记录各项目，`primary_project_id` 可用于指定主项目，`parent_id` 用于父任务，`milestone_ids` 和 `related_task_ids` 用于关联里程碑和其他任务。 |
| 依赖条件 | `depends_on` 枚举所有涉及的上游任务 ID。`dependencies` 记录生产流程自己的条件，可用 `match: "all"` 或 `"any"` 表明 AND/OR，`items` 可记录上游任务、所需状态、产物 ID 和版本。用 `on_failure`、`timeout_seconds`、`on_timeout` 记录上游失败或超时后的处理方式。 |
| 工作定义 | `objective`、`background`、`context`、`requirements`、`scope`、`out_of_scope`、`constraints`、`assumptions`、`references`、`inputs`、`deliverables`、`acceptance_criteria`。计划描述边界和验收，研究保留研究问题、来源和交付位置。 |
| 负责人与执行 | `assignment` 记录维护者或执行者，`execution` 记录允许的执行环境和预算，`schedule` 记录触发条件，`recovery` 记录恢复和重试条件，`policy`、`autonomy` 和 `governance` 引用权限与审批来源。 |
| 进展与结论 | `state` 记录进度与错误，`result` 和 `evidence` 记录结论、产物和证据，`verification` 记录逐项验收，`validity` 记录结论适用范围或有效期。 |
| 来源与变更 | `provenance` 记录来源、模板和去重键，`audit` 记录动作人、时间和回执，`lineage` 记录派生关系，`side_effects` 记录外部副作用及回执。 |
| 跨会话协作 | `handoff`、`resolved_inputs`、`node_instances` 和 `runs` 记录接班状态。`context_management` 记录上下文或回放引用，`strategy`、`value`、`resources`、`communication` 和 `observability` 可记录执行策略、价值、资源、沟通记录和观测引用。 |

`resolved_inputs` 用于固定执行实际使用的上游任务、节点实例、运行和产物版本。`handoff` 用 `run_id` 与 `task_revision` 锚定进度，用 `checkpoint_ref` 指向检查点。`verified` 每项记录已核验的输入版本及证据，`decisions` 记录已有决策，`remaining`、`next_action`、`waiting_on` 分别记录余项、下一步和等待条件。`effect_receipt_refs` 指向已经发生的外部动作回执。接班方先核对任务定义范围、输入版本和回执，再根据 `next_action` 继续。

同一任务卡可被多次 Goal 运行或多个 Graph 节点复用。每次 `node_instances` 条目用 `goal_run_id`、`graph_revision`、`node_id`、`iteration` 和 `task_revision` 区分，建议为实例提供可引用的稳定 `id`。实例记录自己的 `status`、`resolved_inputs`、`handoff` 和 `runs`。每次运行记录 `run_id`、`attempt`、`executor`、`session_ref` 和可选租约或失效时间，运行中的实例由外部执行端管理。卡片顶层 `status` 由维护者汇总，实例间的结果和证据各自随运行记录保存。

卡片字段描述任务事实和已有授权来源。分派、租约、审批引用以及建议的下一步均需由对应的生产或执行系统核验。通过卡片写入某个状态只会更新该卡的记录。

### 全量可选字段索引

下面是任务卡的完整推荐词汇。核心字段位于 JSON 顶层。带字段组名称的行表示嵌套对象，各子字段可按任务需要省略。涉及时间的字段采用带时区的 ISO 8601 时间或明确单位的时长，ID 和资源引用使用字符串。对象的进一步扩展可以通过 `metadata` 或相应字段组表示。动态状态和期望配置分别记录，生产者应在同一次更新中保存相关证据和回执。

| 字段组 | 可选字段 |
| --- | --- |
| 顶层标识 | `key`, `revision`, `description`, `type`, `priority`, `tags`, `metadata` |
| 顶层组织关系 | `primary_project_id`, `parent_id`, `milestone_ids`, `related_task_ids` |
| `dependencies` | `match`, `items`, `expression`, `timeout_seconds`, `on_failure`, `on_timeout`。每个 `items` 项记录 `task_id`, `status`, `required_revision`, `required_artifacts`, `artifact_id`, `version`, `expression`。实际解析结果见 `resolved_inputs`。 |
| 顶层工作定义 | `background`, `context`, `requirements`, `scope`, `out_of_scope`, `constraints`, `assumptions`, `references`, `inputs`, `deliverables` |
| `assignment` | `created_by`, `owner`, `assignee`, `candidate_executors`, `reviewers`, `approvers`, `watchers`, `delegation_policy` |
| `execution` | `mode`, `trigger`, `executor_type`, `executor_selector`, `provider`, `model`, `reasoning_effort`, `required_skills`, `required_capabilities`, `required_tools`, `working_directory`, `environment_ref`, `timeout`, `resumable`, `concurrency_key`, `max_parallel_runs` |
| `schedule` | `not_before`, `scheduled_at`, `due_at`, `expires_at`, `timezone`, `execution_window`, `schedule_id`, `scheduled_occurrence`, `estimated_duration`, `next_eligible_at` |
| `recovery` | `max_attempts`, `retry_delay`, `retry_backoff`, `max_retry_delay`, `retry_on`, `on_failure`, `on_timeout`, `checkpoint_ref`, `compensation_task_id` |
| `policy` | `permission_profile`, `allowed_resources`, `allowed_actions`, `approval_required`, `approval_rules`, `credential_refs`, `isolation_mode`, `token_budget`, `cost_budget`, `cost_currency`, `time_budget` |
| `state` | `progress`, `progress_message`, `blocked_reason`, `blocked_by`, `attempt_count`, `current_run_id`, `latest_run_id`, `last_error`, `completion_mode`, `completion_reason`, `readiness`（注明计算时刻及依据） |
| `result` | `summary`, `outcome`, `output`, `artifact_ids`, `acceptance_status`, `acceptance_results`, `evidence`, `accepted_by`, `accepted_at`, `remaining_issues`, `follow_up_task_ids` |
| `provenance` | `source_type`, `source_id`, `source_ref`, `source_task_id`, `template_id`, `template_version`, `template_parameters`, `external_refs`, `dedup_key`, `correlation_id` |
| `audit` | `created_at`, `updated_at`, `started_at`, `last_started_at`, `completed_at`, `cancelled_at`, `archived_at`, `updated_by`, `total_duration`, `total_tokens`, `total_cost` |
| `value` | `business_value`, `urgency`, `impact`, `effort_estimate`, `delay_cost`, `risk_level`, `priority_reason` |
| `autonomy` | `autonomy_level`, `decision_authority`, `escalation_conditions`, `clarification_policy`, `planning_required`, `stop_conditions` |
| `context_management` | `context_refs`, `memory_refs`, `handoff_ref`, `context_snapshot_id`, `decisions`, `open_questions`, `known_facts` |
| `strategy` | `execution_strategy`, `decomposition_policy`, `aggregation_policy`, `max_subtasks`, `max_delegation_depth`, `consensus_policy` |
| `resources` | `required_resources`, `resource_claims`, `resource_limits`, `required_environment`, `data_locality` |
| `validity` | `preconditions`, `validity_checks`, `input_version_constraints`, `freshness_requirement`, `invalidated_by`, `on_invalidation`, `superseded_by` |
| `verification` | `verification_mode`, `verification_methods`, `required_evidence`, `independent_verification`, `approval_quorum`, `on_verification_failure`, `max_rework_attempts` |
| `side_effects` | `side_effects`, `reversibility`, `rollback_plan`, `rollback_task_id`, `idempotency_key`, `effect_receipts` |
| `lineage` | `derived_from`, `supersedes`, `duplicate_of`, `merged_from`, `split_from`, `workflow_instance_id` |
| `communication` | `notification_rules`, `notification_targets`, `escalation_targets`, `escalation_timeout`, `reporting_interval`, `human_input_requests` |
| `observability` | `sla`, `expected_start_latency`, `heartbeat_interval`, `stall_timeout`, `health_checks`, `metrics`, `trace_id` |
| `governance` | `visibility`, `access_policy`, `data_classification`, `retention_policy`, `artifact_retention_policy` |
| `handoff` | `run_id`, `task_revision`, `checkpoint_ref`, `verified`, `decisions`, `remaining`, `next_action`, `waiting_on`, `effect_receipt_refs` |
| `resolved_inputs`（数组） | 每项 `task_id`, `node_instance_id`, `run_id`, `artifact_id`, `version`, `ref`，可附摘要及验收证据引用 |
| `node_instances`（数组） | 每项 `id`, `goal_run_id`, `graph_revision`, `node_id`, `iteration`, `task_revision`, `status`, `resolved_inputs`, `handoff`, `runs` |
| `runs`（数组） | 每项 `run_id`, `task_revision`, `attempt`, `executor`, `executor_config`, `session_ref`, `triggered_by`, `status`, `claimed_at`, `lease_until`, `heartbeat_at`, `started_at`, `finished_at`, `exit_code`, `checkpoint_ref`, `log_ref`, `summary`, `error`, `artifact_ids`, `acceptance_results`, `input_tokens`, `output_tokens`, `cached_tokens`, `cost`, `duration` |

`inputs`、`deliverables` 和实际产物记录可包含 `id`, `name`, `description`, `kind`, `required`, `schema`, `source_task_id`, `source_artifact_id`, `ref`, `checksum`, `version`。凭据字段仅保存授权资源的引用。OC Chan 保留并显示扩展字段，执行端根据具体工作流解释它们。跨项目关联使用统一 ID，父子和依赖关系由已读取的卡反向查询。

## 发布与更新

使用 Python 3.8+ 和本地 macOS 或 Linux 文件系统。脚本只用 Python 标准库。`--directory` 放在子命令前，可指定开发用隔离目录。省略时使用 OC Chan 的默认目录。以下命令从仓库根目录运行，`store` 是目标目录，`id` 是卡 ID，`etag` 取自同一张卡最近一次 `get` 的回执。

```sh
python3 scripts/task-cards.py --help
python3 scripts/task-cards.py --directory "$store" list
python3 scripts/task-cards.py --directory "$store" get "$id"
python3 scripts/task-cards.py --directory "$store" create card.json
python3 scripts/task-cards.py --directory "$store" replace "$id" updated.json --if-match "$etag"
```

`create`、`replace` 的输入文件可以用 `-` 表示标准输入。成功的 `create`、`get`、`replace` 在标准输出返回 `{"etag":"sha256:…","card":{…}}`。`list` 返回按 ID 排序的 JSON 字符串数组，根据规则命名的常规文件列出 ID，`get` 会校验实际文件内容。目录尚未建立时，`list` 返回 `[]`。

- `create` 只在目标不存在时成功，避免重复触发覆盖已有卡片。用稳定 ID 实现去重，遇到重复后读取现有卡并核对来源和内容。
- `replace` 要求当前 `etag` 并提交完整文档，卡 ID 必须与命令指定的 ID 一致。省略的扩展字段会从替换后的卡中消失。先用 `get` 取一份快照，在其 `card` 上修改本次拥有的字段，再用同一次读取的 `etag` 提交。
- 写入方通过目录里的 `.task-cards.lock` 串行写入。脚本先在同目录写完并同步临时文件，`create` 以不覆盖的方式原子发布，`replace` 在持锁比对内容后原子替换，随后同步目录。读取者打开每个文件时看到一份完整版本。即使打开旧文件后发生原子替换，仍可读完该完整旧版本；下一次读取获得新版本。并发协议依赖本目录所有写入方使用本 CLI（或同一锁及比较写入协议），运行期间保留锁文件。此协议按字节比较，格式变化也会生成新令牌，完全相同的内容生成相同令牌。
- 退出码 `0` 表示成功，`1` 表示文档无效或 I/O 失败，`2` 表示参数用法错误，`3` 表示已存在或 `etag` 冲突，`4` 表示请求的卡不存在。失败信息在标准错误。遇到 `3` 时，重新读取和核对改动再决定是否提交。若进程在发布时中断，或报告目录同步等 I/O 错误，先 `get` 核对结果，再重试。

建议为每个卡 ID 指定一位生产维护者。多个流程共用一张卡时，对定义、运行、交接等字段约定各自的写入范围，更新时保留其他流程已写入的内容。文件级原子操作涵盖单卡，跨卡状态推进由生产者根据快照和证据判断。

## 例子：跨项目研究交接

下面是一个示例 Goal 中的研究节点。它复用一个已版本化的上游采样包，结论交给人评审。这段命令只写临时目录，用来演练发布和读取。

```sh
demo=$(mktemp -d)
store="$demo/task-cards"
id=console-refresh-research
cat > "$demo/research.json" <<'JSON'
{
  "schema_version": 1,
  "id": "console-refresh-research",
  "key": "console-refresh/research",
  "revision": 2,
  "title": "比较 Console 与 Platform 共用的空状态方案",
  "type": "research",
  "priority": "P2",
  "tags": ["ux", "cross-project"],
  "project_ids": ["console", "platform"],
  "primary_project_id": "console",
  "parent_id": "console-refresh",
  "depends_on": ["collect-empty-state-samples"],
  "dependencies": {
    "match": "all",
    "items": [{"task_id": "collect-empty-state-samples", "status": "completed", "artifact_id": "samples", "version": "3"}],
    "on_failure": "block",
    "timeout_seconds": 3600,
    "on_timeout": "request_review"
  },
  "objective": "选择一套同时满足两个产品入口要求的空状态内容和布局。",
  "scope": ["首次使用", "筛选无结果", "权限不足"],
  "out_of_scope": ["实现和发布"],
  "deliverables": [{"kind": "markdown", "ref": "notes/empty-state-comparison.md"}],
  "acceptance_criteria": ["逐项比较两个项目的三类空状态，并引用对应采样。", "记录推荐方案、取舍和待确认的权限文案。"],
  "assignment": {"owner": "console-design"},
  "status": "reviewing",
  "provenance": {"source_ref": "plans/console-refresh.md", "dedup_key": "console-refresh/research"},
  "node_instances": [{
    "id": "refresh-2026-12-18.research.1",
    "goal_run_id": "refresh-2026-12-18",
    "graph_revision": 4,
    "node_id": "research",
    "iteration": 1,
    "task_revision": 2,
    "status": "reviewing",
    "runs": [{"run_id": "research-run-01", "attempt": 1, "executor": "research-agent", "session_ref": "research-session-01", "status": "completed"}],
    "resolved_inputs": [{"task_id": "collect-empty-state-samples", "node_instance_id": "refresh-2026-12-18.collect.1", "run_id": "collect-run-01", "artifact_id": "samples", "version": "3", "ref": "artifacts/samples-v3.json"}],
    "handoff": {
      "run_id": "research-run-01",
      "task_revision": 2,
      "checkpoint_ref": "notes/empty-state-comparison.md",
      "verified": [{"input": "samples", "version": "3", "evidence_refs": ["evidence/sample-coverage-v3.json"]}],
      "decisions": ["首次使用和筛选无结果可共用布局，权限不足保留独立文案。"],
      "remaining": ["确认权限不足提示的产品术语"],
      "next_action": "请两个项目负责人评审对比表。",
      "waiting_on": ["console-design", "platform-design"],
      "effect_receipt_refs": []
    }
  }]
}
JSON
python3 scripts/task-cards.py --directory "$store" create "$demo/research.json"
python3 scripts/task-cards.py --directory "$store" get "$id"
```

### 计划、研究与全局 Skill

编写计划时先决定任务粒度、项目 ID、依赖和可观察的验收条件。计划有多个工作项时可以给每项一张卡，用 `parent_id` 指向目标卡，用 `depends_on` 记录执行先后。研究开始时把问题、资料范围、可比较的输入和交付物写入卡片。结束时把已验证的输入和证据、结论、待确认事项和接班人写回同一张卡。

仓库提供可复用的 [`oc-task-cards` Skill](../skills/oc-task-cards/SKILL.md)。例如在任意 OMP 工作目录使用 `omp --skill /absolute/path/to/oc-chan/skills/oc-task-cards` 启动会话，在任务指令中要求生成或更新任务卡。也可以将该 Skill 注册到 Agent 的全局 Skill 发现目录。只读计划阶段将卡片草案纳入计划输出，允许写入后再发布。

在使用其它 Agent 或已有 Skill 时，可以加入这段提示：

> 用户要求把计划或研究交给 OC Chan 时，按任务卡 v1 生成完整 JSON。计划阶段使用 `draft`，项目 ID、目标、依赖和可验收条件来自当前任务。引用已有任务时复用原 ID。发布前核对环境与目标目录，用仓库 `scripts/task-cards.py` 发布。更新时先 `get`，保留其他生产者字段，并用同一份回执的 `etag` 执行 `replace`。研究交接写入可定位的产物版本、验证证据和下一步。有歧义或冲突时保留并报告源材料与实际状态。

### 已有 cron 的生产流程

在已有、获授权的 cron 或其他定时任务中，用绝对路径调用 `python3`、`scripts/task-cards.py` 和输入文件，并明确 `--directory`，避免依赖定时任务的工作目录或 `HOME`。使用目标、项目和节点组成稳定的 `id`。周期性工作如需保留各期记录，可在 ID 中加入周期键，也可由同一张卡记录不同 Goal 运行实例。

每轮先 `get`。返回 `4` 时用 `create`，找到卡时基于 `card` 生成完整文档，用 `etag` 调用 `replace`。示例命令如下，其中输入文件是本轮更新后的 `card` 对象，`etag` 来自本轮成功读取的回执。

```sh
"$python" "$repo/scripts/task-cards.py" --directory "$store" \
  replace "$id" "$updated_card" --if-match "$etag"
```

收到 `3` 时记录冲突，根据最新快照重新计算，或交给下一轮处理。上游尚未满足时记录 `blocked` 与等待条件，只有拿到实际结果和证据才更新相应状态。定时任务的读写和授权继续由原调度入口管理，任务卡仅作为交接记录。上线前可以用隔离目录跑一轮，验证输入和状态是否符合预期。

## 定向回归测试

```sh
python3 scripts/task-cards.test.py -v
```
