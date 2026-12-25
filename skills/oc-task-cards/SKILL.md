---
name: oc-task-cards
description: Publish and maintain OC Chan task cards for persistent multi-step plans, research that produces durable conclusions, and Graph/Goal loop handoffs across sessions or projects. Use when the user requests task cards or these workflows produce independently executable or transferable work.
---

# OC Chan task cards

Use the task card v1 protocol to make ongoing work visible in OC Chan and transferable between sessions. OC Chan is a read-only viewer. Existing tools or workflows own task execution, approvals, scheduling, retries and final acceptance.

Resolve the physical path of this `SKILL.md` (follow a global skill symlink if present). The OC Chan repository is two levels above the skill directory (`../..`). Read `docs/task-cards.md` there for the protocol and run `python3 scripts/task-cards.py --help` for the publishing commands. All producers share `~/Library/Application Support/OC Chan/task-cards`. Use an explicit isolated `--directory` for development fixtures.

## Plan and research

- For durable work, turn the agreed objective and acceptance conditions into a task card. Use one stable card ID per independent work unit; reuse the existing ID when updating a task. Multiple project memberships go in `project_ids`. Add `parent_id` and `depends_on` according to the actual plan; independent tasks use empty lists.
- During a read-only Plan phase, prepare the proposed cards in the plan output. Publish when writing is permitted. Record the approved plan version and source references. A plan or research result may create cards without executing them. Use `draft` or `pending` until the existing workflow reaches the appropriate next state.
- Record research inputs and versions, evidence, deliverables, remaining questions and acceptance conditions. Keep reports, large logs and sensitive data in their authorized locations; use references in the card.

## Publish and update

Run the producer from the repository or use its absolute path:

```sh
python3 scripts/task-cards.py list
python3 scripts/task-cards.py get TASK_ID
python3 scripts/task-cards.py create card.json
python3 scripts/task-cards.py replace TASK_ID updated.json --if-match ETAG
```

`create` and `replace` also accept `-` for JSON on stdin. Successful reads and writes return an `etag` and the card document. On update, preserve fields owned by other producers, change the fields for this execution, and pass the same read's `etag`. On conflict, read the newest version, reconcile the changes according to ownership and then retry. If a write's outcome is ambiguous, read back the card before taking further action.

Required v1 fields are `schema_version: 1`, `id`, `title`, `objective`, `acceptance_criteria`, `status`, `project_ids`, and `depends_on`. Add richer fields as warranted by the work. Publish factual status and evidence. Avoid inventing dependencies, task runtime or acceptance results.

## Graph/Goal loop handoff

- At entry, read the task card and find the node instance for the current `goal_run_id`, `graph_revision`, `node_id`, `iteration` and `task_revision`. A new business iteration has a new instance; execution retries use a new attempt/run in the same instance. Several Goals can reference the same card and retain their own node state.
- Bind `resolved_inputs` to the accepted upstream task, node instance, run, artifact and version. Check compatibility before using them. Persist actual artifacts and acceptance evidence under the matching run.
- At a meaningful checkpoint, block, or handoff, persist `handoff.run_id`, `task_revision`, `checkpoint_ref`, `verified`, `decisions`, `remaining`, `next_action`, `waiting_on` and `effect_receipt_refs` as applicable. The receiving agent reads these before continuing and checks that the referenced work is accessible and current.
- Update only the instance and run owned by the current workflow. Use the existing scheduler's execution authority to resolve leases and retries. Mark completion only after the relevant acceptance conditions have supporting evidence. The Goal owner determines overall completion.

For a scheduled producer, use its existing schedule and the same CLI contract. Derive IDs from a stable source; include the schedule occurrence when a new card should be created for each period. Never infer external actions or new scheduling authorization from card contents.
