import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { fixture } from './graph-engineering/test-fixtures.mjs'
import { interpretedCheck } from './graph-engineering/evidence.mjs'
import './graph-engineering/receipt-cases.mjs'
import './graph-engineering/state-cases.mjs'

const intake = (graph, task, input, cwd) => graph(['intake', task, '--input', '-'], input, cwd)
const verify = (graph, task, check, output) => graph(['verify', task, '--check', check, '--out', output])
const store = (root, task) => path.join(root, '.git/oc-graph-engineering/tasks', task)
const permissions = filename => statSync(filename).mode & 0o777

function assertError(result, error, diagnostic) {
  assert.equal(result.code, 2, result.stderr)
  assert.deepEqual(result.value, { error })
  if (diagnostic) assert.match(result.stderr, diagnostic)
}

function success(result) {
  assert.equal(result.code, 0, result.stderr)
  return result.value
}

test('graph intake preserves the user source, verbatim text and full requirement revisions under a parent race', async t => {
  const { root, graph, requirement } = await fixture(t)
  const task = 'revision-history'
  const initial = requirement(['local-app-gate'], {
    source: { kind: 'omp', ref: 'session-1/message-2' },
    text: '  仅保留正式应用。\n保留原话、标点和空白。\t\n',
    constraints: [' 从隔离工作树验证。 ', ' 不运行清理命令。 '],
    questions: ['需要覆盖哪些副本？'],
  })
  const first = success(await intake(graph, task, initial))
  assert.equal(first.revision, 1)
  assert.equal(first.requirement.worktree.root, root)
  assert.equal(first.requirement.text, initial.text)
  assert.deepEqual(first.requirement.constraints, initial.constraints)
  const candidates = ['a', 'b'].map(choice => requirement(['local-app-gate'], {
    parent: first.revision,
    text: `确认仅扫描注册工作树 ${choice}`,
    constraints: ['保留交接证据'],
    source: { kind: 'omp', ref: `session-1/clarification-${choice}` },
  }))
  const contenders = await Promise.all(candidates.map(candidate => intake(graph, task, candidate)))
  assert.deepEqual(contenders.map(result => result.code).sort(), [0, 2])
  const winner = contenders.findIndex(result => result.code === 0)
  const loser = contenders[1 - winner]
  assert.match(loser.value.error, /^GRAPH_(REQUIREMENT|RECORD)_CONFLICT$/)
  assertError(await intake(graph, task, candidates[1 - winner]), 'GRAPH_REQUIREMENT_CONFLICT', /Expected parent 2/)
  const query = success(await graph(['query', task]))
  assert.equal(query.revision, 2)
  assert.equal(query.status, 'pending')
  const revisions = query.requirements.map(({ schema, seq, type, at, worktree, ...input }) => input)
  assert.deepEqual(revisions, [initial, candidates[winner]])
  assert.ok(query.edges.some(edge => edge.from === `requirement:${task}:2` && edge.to === `requirement:${task}:1` &&
    edge.relation === 'revises' && edge.basis === 'task-input' && edge.source.ref === candidates[winner].source.ref))
})

test('graph intake rejects invalid inputs, unsafe paths and oversized requirements', async t => {
  const { directory, root, graph, write, requirement } = await fixture(t)
  const task = 'invalid-input'
  const external = write('external/file.txt', 'outside repository', directory)
  symlinkSync(path.dirname(external), path.join(root, 'external-directory'), 'dir')
  symlinkSync(external, path.join(root, 'external-file'))
  const base = requirement(['local-app-gate'])
  for (const filename of ['../external/file.txt', external, '.git/config', 'external-directory/file.txt', 'external-file', 'does-not-exist']) {
    const input = { ...base, criteria: [{ ...base.criteria[0], paths: [filename] }] }
    assertError(await intake(graph, task, input), 'GRAPH_INVALID_INPUT', /criterion|path/i)
  }
  for (const input of [
    '{',
    { ...base, source: { kind: 'manual', ref: '' } },
    { ...base, criteria: [base.criteria[0], base.criteria[0]] },
    requirement(['unknown-check']),
    requirement([{ id: 'local-app-gate', expect: { applications: 'unexpected' } }]),
    { ...base, text: '界'.repeat(11_000) },
  ]) assertError(await intake(graph, task, input), 'GRAPH_INVALID_INPUT')
  const largeInput = write('oversize.json', Buffer.alloc(1024 * 1024 + 1), directory)
  const oversized = await graph(['intake', task, '--input', largeInput])
  assert.equal(oversized.code, 2, oversized.stderr)
  assert.match(oversized.stderr, /exceeds|limit|budget/i)
  assert.ok(!existsSync(store(root, task)))
})

test('graph records require private directories and regular files, contiguous sequences and bounded size', async t => {
  const { directory, root, graph, requirement } = await fixture(t)
  const task = 'private-records'
  success(await intake(graph, task, requirement([])))
  const storage = store(root, task)
  const first = path.join(storage, '000001.json')
  for (const filename of [storage, path.dirname(storage), path.dirname(path.dirname(storage))]) {
    assert.equal(permissions(filename), 0o700)
  }
  assert.equal(permissions(first), 0o600)
  chmodSync(storage, 0o755)
  assertError(await graph(['query', task]), 'GRAPH_STORE_INVALID', /Unsafe private graph directory/)
  chmodSync(storage, 0o700)
  chmodSync(first, 0o644)
  assertError(await graph(['query', task]), 'GRAPH_STORE_INVALID', /Unsafe private graph file/)
  chmodSync(first, 0o600)
  const original = path.join(directory, 'saved-record.json')
  renameSync(first, original)
  symlinkSync(original, first)
  assertError(await graph(['query', task]), 'GRAPH_STORE_INVALID', /Unsafe private graph file/)
  unlinkSync(first)
  renameSync(original, first)
  success(await intake(graph, task, requirement([], { parent: 1 })))
  const second = path.join(storage, '000002.json')
  renameSync(second, path.join(storage, '000003.json'))
  assertError(await graph(['query', task]), 'GRAPH_STORE_INVALID', /sequence is broken/)
  renameSync(path.join(storage, '000003.json'), second)
  writeFileSync(second, '{')
  assertError(await graph(['query', task]), 'GRAPH_INVALID_INPUT', /Invalid UTF-8 JSON/)
  writeFileSync(second, Buffer.alloc(1024 * 1024 + 1))
  const oversized = await graph(['query', task])
  assert.equal(oversized.code, 2, oversized.stderr)
  assert.match(oversized.stderr, /exceeds|limit|budget/i)
})

test('graph impact attributes worktree renames, deletions and untracked files and reports lost anchors', async t => {
  const { root, graph, git, write, requirement, impact } = await fixture(t)
  const task = 'source-impact'
  const old = 'src/renderer/src/AgentTopology old.ts'
  const renamed = 'src/renderer/src/AgentTopology new.ts'
  const retired = 'src/main/legacy old.js'
  const untracked = 'unknown space.txt'
  const marker = 'const beforeRename = true'
  const behavior = 'fixture.navigation'
  write(old, `${marker}\nexport { beforeRename }\n`)
  write(retired, '// legacy entry\n')
  write('src/index.ts', 'export { beforeRename } from "./renderer/src/AgentTopology old.js"\n')
  write('scripts/graph-engineering/behaviors.json', JSON.stringify([{
    id: behavior, anchors: [{ id: 'old', path: old, marker }, { id: 'index', path: 'src/index.ts', marker: 'export { beforeRename }' }],
    links: [{ from: 'index', to: 'old', relation: 'calls' }], checks: ['local-app-gate'],
  }]))
  git(['add', '--', '.'])
  git(['commit', '--quiet', '--no-gpg-sign', '-m', 'Navigation fixture'])
  const input = requirement(['local-app-gate'])
  input.criteria[0].paths = []
  input.criteria[0].behavior = behavior
  success(await intake(graph, task, input))
  const before = await impact(task)
  assert.deepEqual(before.ci.tests, [])
  assert.deepEqual(before.ci.rust, [])
  const [candidate] = before.requirementCi
  assert.equal(candidate.criterion, input.criteria[0].id)
  assert.ok(candidate.ci.tests.includes('src/renderer/src/agent-topology.test.ts'))
  const imported = before.edges.find(edge => edge.relation === 'imports' && edge.from === 'file:src/index.ts' && edge.to === `file:${old}`)
  assert.ok(imported)
  assert.ok(candidate.paths.some(item => item.path === old && item.sources.some(source => source.basis === 'source-anchor' && source.line === 1) &&
    item.reverse.includes(imported.id)))
  assert.ok(before.edges.some(edge => edge.relation === 'calls' && edge.to === `anchor:${behavior}:old` && edge.source.to.line === 1))
  assert.ok(before.edges.some(edge => edge.relation === 'permits' && edge.from === 'tauri-command:fixture_status' && edge.to === 'tauri-view:tray'))
  assert.ok(before.edges.some(edge => edge.relation === 'declared_in' && edge.from === 'cargo:graph-fixture'))
  assert.ok(before.edges.some(edge => edge.relation === 'invokes' && edge.from === 'npm-script:gate'))

  const unrelated = write('src/shared/independent.ts', 'export const independent = true\n')
  const withUnrelated = await impact(task)
  assert.ok(withUnrelated.ci.tests.includes('src/shared/diagnostics.test.ts'))
  assert.deepEqual(withUnrelated.requirementCi, before.requirementCi)
  unlinkSync(unrelated)

  git(['mv', '--', old, renamed])
  unlinkSync(path.join(root, retired))
  write(untracked, 'new file\n')
  const after = await impact(task)
  assert.notEqual(after.snapshot.key, before.snapshot.key)
  const changes = new Map(after.changes.map(change => [change.path, change]))
  assert.deepEqual(new Set(changes.keys()), new Set([old, renamed, retired, untracked]))
  assert.equal(changes.get(old).removed, true)
  assert.equal(changes.get(renamed).removed, false)
  assert.ok(changes.get(retired).removed && changes.get(retired).ci.tests.includes('scripts/build-app.test.mjs'))
  assert.equal(changes.get(untracked).ci, null)
  assert.equal(after.snapshot.extra[old], null)
  assert.equal(after.snapshot.extra[retired], null)
  assert.match(after.snapshot.extra[untracked].sha256, /^[a-f0-9]{64}$/)
  assert.ok(after.ci.tests.includes('src/renderer/src/agent-topology.test.ts'))
  assert.ok(after.ci.rust.includes('navigation'))
  assert.ok(after.gaps.some(gap => gap.code === 'UNMAPPED_CI_PATH' && gap.path === untracked))
  assert.ok(after.gaps.some(gap => gap.code === 'STALE_ANCHOR' && gap.path === old && gap.marker === marker))
  assert.ok(after.gaps.some(gap => gap.code === 'UNRESOLVED_IMPORT' && gap.path === 'src/index.ts'))
  assert.ok(!after.requirementCi[0].paths.some(item => item.path === old))
  assert.ok(!after.requirementCi[0].paths.some(item => item.path === renamed))
  assert.ok(after.edges.every(edge => edge.to !== `anchor:${behavior}:old`))

  const oversized = write('oversized.txt', Buffer.alloc(1024 * 1024 + 1))
  assertError(await graph(['impact', task]), 'GRAPH_BUDGET', /Snapshot file or total exceeds byte budget/)
  unlinkSync(oversized)
  const saved = success(await graph(['query', task]))
  assert.equal(saved.plan, after.plan)
  assert.equal(saved.snapshot.matches, true)
})

test('graph app gate scans registered worktrees and can recover a private receipt with intact digests', async t => {
  const { directory, root, graph, git, write, requirement, impact } = await fixture(t)
  const task = 'worktree-gate'
  const sibling = path.join(directory, 'linked with spaces')
  git(['worktree', 'add', '--quiet', '--detach', sibling])
  const excluded = path.join(sibling, 'release/fixture/source-snapshot/OC Chan.app')
  const unregistered = path.join(directory, 'not registered/release/OC Chan.app')
  const app = path.join(sibling, '.dev-instances/instance-fixture/cargo/aarch64-apple-darwin/debug/bundle/macos/OC Chan.app')
  for (const filename of [excluded, unregistered, app]) mkdirSync(filename, { recursive: true })
  success(await intake(graph, task, requirement(['local-app-gate', 'local-app-cleanup'])))
  const plan = await impact(task)
  const failedOut = path.join(directory, 'failed check'), passedOut = path.join(directory, 'passed check')
  assertError(await verify(graph, task, 'ci-js', path.join(directory, 'undeclared')), 'GRAPH_CHECK_NOT_APPLICABLE')
  assertError(await verify(graph, task, 'local-app-gate', path.join(root, 'inside')), 'GRAPH_INVALID_INPUT', /outside the task worktree/)
  const failed = await verify(graph, task, 'local-app-gate', failedOut)
  assert.equal(failed.code, 1, failed.stderr)
  assert.equal(failed.value.status, 'failed')
  assert.equal(failed.value.plan, plan.plan)
  assert.equal(failed.value.facts.scanPassed, false)
  assert.equal(failed.value.facts.scanFailed, false)
  assert.deepEqual(failed.value.facts.applications, [app])
  assert.deepEqual(JSON.parse(failed.stderr), {
    task, plan: plan.plan, check: 'local-app-gate', cwd: root,
    command: [process.execPath, path.join(root, 'scripts/check-local-apps.mjs')],
  })
  assert.equal(permissions(failedOut), 0o700)
  assert.equal(permissions(failed.value.result), 0o600)
  for (const { path: artifactPath, sha256 } of failed.value.artifacts) {
    assert.equal(path.dirname(artifactPath), failedOut)
    assert.equal(permissions(artifactPath), 0o600)
    assert.match(sha256, /^[a-f0-9]{64}$/)
  }
  const recovery = ['record', task, '--result', failed.value.result]
  const archiveRecord = path.join(store(root, task), `${String(failed.value.evidence).padStart(6, '0')}.json`)
  unlinkSync(archiveRecord)
  const restored = await graph(recovery)
  assert.equal(restored.code, 1, restored.stderr)
  assert.deepEqual(restored.value, failed.value)
  assert.ok(existsSync(archiveRecord))
  const duplicate = await graph(recovery)
  assert.equal(duplicate.code, 1, duplicate.stderr)
  assert.equal(duplicate.value.evidence, restored.value.evidence)
  const failedLog = path.join(failedOut, 'stderr.log')
  const bytes = readFileSync(failedLog)
  assert.ok(bytes.includes('fixture'))
  writeFileSync(failedLog, bytes.toString('utf8').replace('instance-fixture', 'instance-fixturE'))
  assertError(await graph(recovery), 'GRAPH_EVIDENCE_MISMATCH', /original evidence has changed/)

  rmSync(app, { recursive: true })
  const passed = success(await verify(graph, task, 'local-app-gate', passedOut))
  assert.equal(passed.status, 'passed')
  assert.equal(passed.plan, plan.plan)
  assert.equal(passed.facts.scanPassed, true)
  assert.deepEqual(passed.facts.applications, [])
  assert.equal(passed.facts.appCount, 0)
  assert.ok(existsSync(excluded) && existsSync(unregistered))
  assertError(await verify(graph, task, 'local-app-gate', passedOut), 'GRAPH_READ_FAILED', /EEXIST/)
  const query = success(await graph(['query', task]))
  assert.equal(query.status, 'pending')
  assert.equal(query.criteria.find(criterion => criterion.id === 'accept')?.status, 'pending')

  const scanTarget = path.join(sibling, '.dev-instances')
  rmSync(scanTarget, { recursive: true })
  symlinkSync(directory, scanTarget, 'dir')
  const blockedScan = await verify(graph, task, 'local-app-gate', path.join(directory, 'scan error'))
  assert.equal(blockedScan.code, 1, blockedScan.stderr)
  assert.equal(blockedScan.value.facts.scanFailed, true)
  assert.ok(blockedScan.value.facts.scanError.endsWith(scanTarget))
  assert.deepEqual(blockedScan.value.facts.applications, [])

  write('package.json', '{"version":"0.1.0","scripts":{}}\n')
  assertError(await verify(graph, task, 'local-app-gate', path.join(directory, 'stale check')), 'GRAPH_PLAN_STALE')
  assert.equal(success(await graph(['query', task])).status, 'stale')
})

test('hidden topology reads one completed observation per menu action after its start event', async t => {
  const { directory, write } = await fixture(t)
  const output = path.join(directory, 'hidden')
  const instance = path.join(directory, 'instance-test')
  const empty = { bytes: 0, kept: 0, truncated: false }
  const execution = { check: 'tern-hidden', exitCode: 0, groupDrained: true, stdout: empty, stderr: empty }
  write('execution.json', JSON.stringify(execution), output)
  for (const name of ['stdout.log', 'stderr.log']) write(name, '', output)
  write('renderer/result.json', JSON.stringify({ schema: 2, scenario: 'topology', complete: true, errors: [],
    scope: { nativeVisibleWindowAcceptance: false }, runs: [{ label: 'first', instance, cleanup: {
      launcherExited: true, applicationExited: true, driverRemoved: true, profileRemoved: true,
    } }], cleanup: { retainedInstances: [], fixtureProcessesStopped: true, fixtureDirectoryRemoved: true },
  }), output)
  const menu = 'topology-2D-context-menu-open', actions = 'topology-2D-context-menu-actions'
  const opened = { name: menu, details: { status: 'passed', runtime: 'OMP', agentId: 'process:8184', menuOpen: true } }
  const completed = { name: actions, details: { status: 'passed', rejection: 'OC_TERN_UNAVAILABLE', outsideClick: true,
    escapeRestoresAgent: true, shiftF10: true, tabDismisses: true } }
  const observe = rows => {
    write('renderer/evidence/samples-000.jsonl', rows.map(row => JSON.stringify(row)).join('\n') + '\n', output)
    return interpretedCheck(output, execution)
  }
  const started = name => ({ name, details: { status: 'started' } })
  const rows = [started(menu), opened, started(actions), completed]
  const result = observe(rows)
  assert.equal(result.status, 'passed')
  assert.equal(result.facts.escapeRestoresAgent, true)
  assert.ok(result.artifacts.some(item => item.path.endsWith('/samples-000.jsonl')))
  assert.equal(observe(rows.slice(0, -1)).status, 'incomplete')
  assert.equal(observe([...rows, completed]).status, 'incomplete')
  assert.equal(observe([opened, started(actions), { name: actions, details: { status: 'failed' } }]).status, 'failed')
})

test('hidden recovery checks preserve distinct scenario, exact section coverage and instance cleanup', async t => {
  const { directory, write } = await fixture(t)
  const empty = { bytes: 0, kept: 0, truncated: false }
  const cases = [
    ['collectors-hidden', 'collectors', [
      { name: 'sections-and-sources', details: { sections: ['system', 'events', 'agents', 'schedules'], sourceCount: 32 } },
      { name: 'collectors-retry-error-recovery', details: { errorShown: true, recovered: true, lateRejectionIgnored: true } },
    ], 'lateRejectionIgnored'],
    ['events-hidden', 'events', [
      { name: 'events-real-ipc-failure-retry-and-cancellation', details: { oldPageRetained: true, focusRetained: true, retrySucceeded: true } },
    ], 'focusRetained'],
  ]
  for (const [check, scenario, samples, fact] of cases) {
    const output = path.join(directory, check), instance = path.join(output, 'instance')
    const result = { schema: 2, scenario, complete: true, errors: [], scope: { nativeVisibleWindowAcceptance: false },
      runs: [{ label: 'first', instance, cleanup: { launcherExited: true, applicationExited: true, driverRemoved: true, profileRemoved: true } }],
      cleanup: { retainedInstances: [], fixtureProcessesStopped: true, fixtureDirectoryRemoved: true } }
    const execution = { check, exitCode: 0, groupDrained: true, stdout: empty, stderr: empty }
    write('execution.json', JSON.stringify(execution), output)
    for (const name of ['stdout.log', 'stderr.log']) write(name, '', output)
    const completed = samples.map(({ name, details }) => ({ name, details: { status: 'passed', ...details } }))
    const observe = (rows, receipt = result) => {
      write('renderer/result.json', JSON.stringify(receipt), output)
      write('renderer/evidence/samples-000.jsonl', rows.map(row => JSON.stringify(row)).join('\n') + '\n', output)
      return interpretedCheck(output, execution)
    }
    const accepted = observe(completed)
    assert.equal(accepted.status, 'passed', JSON.stringify(accepted.facts))
    assert.equal(accepted.facts[fact], true)
    assert.equal(observe([{ name: completed[0].name, details: { status: 'started' } }, ...completed.slice(1)]).status, 'incomplete')
    if (scenario === 'collectors') {
      assert.deepEqual(accepted.facts.sections, ['agents', 'events', 'schedules', 'system'])
      assert.equal(accepted.facts.sourceCount, 32)
      const wrong = structuredClone(completed)
      wrong[0].details.sections[0] = 'agents'
      assert.equal(observe(wrong).status, 'failed')
    }
    const wrongFact = structuredClone(completed)
    wrongFact.at(-1).details[fact] = false
    assert.equal(observe(wrongFact).status, 'failed')
    assert.equal(observe(completed, { ...result, scenario: 'topology' }).status, 'incomplete')
    assert.equal(observe(completed, { ...result, runs: [{ label: 'first', instance, cleanup: {} }] }).status, 'incomplete')
  }
})

test('read-only project handoffs show current and historical evidence with private artifact links', async t => {
  const { root, directory, graph, requirement, impact, write } = await fixture(t)
  const task = 'handoff-fixture', out = path.join(directory, 'handoff report.html')
  const input = requirement(['local-app-gate'])
  input.text = 'private <original> user request'
  success(await intake(graph, task, input))
  for (const other of ['without-plan', 'awaiting-proof', 'changed-snapshot']) success(await intake(graph, other, input))
  await impact('changed-snapshot')
  await impact(task)
  const first = success(await verify(graph, task, 'local-app-gate', path.join(directory, 'first proof')))
  write('src/index.ts', 'export const fixture = false\n')
  const changed = await impact(task)
  await impact('awaiting-proof')
  const second = success(await verify(graph, task, 'local-app-gate', path.join(directory, 'second proof')))
  const result = success(await graph(['handoffs', '--out', out]))
  const row = result.tasks.find(item => item.task === task)
  assert.equal(result.total, 4)
  assert.deepEqual(result.tasks.filter(item => item !== row).map(item => [item.task, item.status, item.next]), [
    ['awaiting-proof', 'pending', 'verify'],
    ['changed-snapshot', 'stale', 'impact'],
    ['without-plan', 'pending', 'impact'],
  ])
  assert.equal(row.status, 'verified')
  assert.equal(row.next, 'done')
  assert.equal(row.plan, changed.plan)
  assert.equal(row.planFile, path.join(store(root, task), `${String(changed.plan).padStart(6, '0')}.json`))
  assert.deepEqual(row.evidence.map(item => [item.seq, item.current]), [[first.evidence, false], [second.evidence, true]])
  assert.equal(permissions(out), 0o600)
  const html = readFileSync(out, 'utf8')
  assert.match(html, /<details id="handoff-fixture"/)
  assert.match(html, /当前回执/)
  assert.match(html, /历史回执/)
  assert.match(html, /first%20proof/)
  assert.ok(!html.includes(input.text))
  assertError(await graph(['handoffs', '--out', out]), 'GRAPH_INVALID_INPUT', /new HTML output file/)
  assert.equal(success(await graph(['query', task])).deliveries.length, 2)
})

test('graph CI refuses empty scopes and runs only the mapped JS test and Rust group', async t => {
  const { directory, root, graph, write, requirement, impact } = await fixture(t)
  const task = 'ci-scope'
  const filename = 'scripts/ci-tests.test.mjs'
  success(await intake(graph, task, requirement(['ci-js', 'ci-rust'])))
  const emptyPlan = await impact(task)
  assert.deepEqual(emptyPlan.ci.tests, [])
  assert.deepEqual(emptyPlan.ci.rust, [])
  for (const check of ['ci-js', 'ci-rust']) {
    const out = path.join(directory, `empty-${check}`)
    assertError(await verify(graph, task, check, out), 'GRAPH_CHECK_EMPTY')
    assert.ok(!existsSync(out))
  }
  const dependencies = fileURLToPath(new URL('../node_modules', import.meta.url))
  symlinkSync(dependencies, path.join(directory, 'node_modules'), 'dir')
  write(filename, 'import assert from "node:assert/strict"\nimport test from "node:test"\ntest("selected fixture test", () => assert.equal(2 + 2, 4))\n')
  const jsPlan = await impact(task)
  assert.deepEqual(jsPlan.ci.tests, [filename])
  assert.deepEqual(jsPlan.ci.rust, [])
  const run = success(await verify(graph, task, 'ci-js', path.join(directory, 'js check')))
  assert.deepEqual(run.facts.files, [filename])
  assert.equal(run.facts.exitCode, 0)
  assert.match(readFileSync(path.join(directory, 'js check/stdout.log'), 'utf8'), /selected fixture test/)
  write(filename, 'import test from "node:test"\ntest("selected failing fixture test", () => { throw new Error("fixture failure") })\n')
  const failurePlan = await impact(task)
  const failure = await verify(graph, task, 'ci-js', path.join(directory, 'failed JS check'))
  assert.equal(failure.code, 1, failure.stderr)
  assert.equal(failure.value.status, 'failed')
  assert.equal(failure.value.plan, failurePlan.plan)
  assert.deepEqual(failure.value.facts.files, [filename])
  assert.equal(failure.value.facts.exitCode, 1)

  write('scripts/push-main.mjs', '// Select the installer group by its direct caller.\n')
  const rustPlan = await impact(task)
  assert.deepEqual(rustPlan.ci.rust, ['installer'])
  const rust = success(await verify(graph, task, 'ci-rust', path.join(directory, 'rust check')))
  assert.equal(rust.plan, rustPlan.plan)
  assert.deepEqual(rust.facts.groups, ['installer'])
  assert.equal(rust.facts.exitCode, 0)
  assert.match(readFileSync(path.join(directory, 'rust check/stdout.log'), 'utf8'), /test selected_fixture_test \.\.\. ok/)

  write('package.json', '{"version":"0.1.0","scripts":{}}\n')
  await impact(task)
  for (const check of ['ci-js', 'ci-rust']) {
    const out = path.join(directory, `full-${check}`)
    assertError(await verify(graph, task, check, out), 'GRAPH_FULL_CHECK', /supply --allow-full with a reason/)
    assert.ok(!existsSync(out))
  }
})

test('graph targeted JS runs only the declared suite files and restores the same evidence', async t => {
  const { directory, graph, write, requirement, impact } = await fixture(t)
  const task = 'declared-js-scope'
  const selected = 'scripts/ci-tests.test.mjs'
  const unrelated = 'scripts/check-package.test.mjs'
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), path.join(directory, 'node_modules'), 'dir')
  write(selected, 'import assert from "node:assert/strict"\nimport test from "node:test"\ntest("declared fixture test", () => assert.equal(2 + 2, 4))\n')
  write(unrelated, 'throw new Error("unrelated suite must not run")\n')
  const input = requirement(['ci-js-targeted'])
  input.criteria[0].paths = ['package.json', selected]
  success(await intake(graph, task, input))
  const plan = await impact(task)
  assert.ok(plan.ci.tests.includes(unrelated))
  const output = path.join(directory, 'declared JS proof')
  const run = success(await verify(graph, task, 'ci-js-targeted', output))
  assert.equal(run.plan, plan.plan)
  assert.equal(run.status, 'passed')
  assert.deepEqual(run.facts.files, [selected])
  assert.match(readFileSync(path.join(output, 'stdout.log'), 'utf8'), /declared fixture test/)
  assert.equal(success(await graph(['record', task, '--result', run.result])).evidence, run.evidence)

  const missing = 'declared-js-missing'
  success(await intake(graph, missing, requirement(['ci-js-targeted'], {
    criteria: [...input.criteria, { ...input.criteria[0], id: 'without-test', paths: ['package.json'] }],
  })))
  await impact(missing)
  const empty = path.join(directory, 'missing declared JS proof')
  assertError(await verify(graph, missing, 'ci-js-targeted', empty), 'GRAPH_CHECK_EMPTY', /without-test/)
  assert.ok(!existsSync(empty))
})

test('graph project pass creates, reuses and refreshes plans in its worktree and reports sibling tasks', async t => {
  const { directory, root, graph, git, write, requirement, impact } = await fixture(t)
  const sibling = path.join(directory, 'sibling worktree')
  git(['worktree', 'add', '--quiet', '--detach', sibling])
  success(await intake(graph, 'awaiting-check', requirement([])))
  success(await intake(graph, 'local-gate', requirement(['local-app-gate'])))
  success(await intake(graph, 'sibling-task', requirement(['local-app-gate']), sibling))
  const original = await impact('local-gate')

  const project = result => {
    assert.equal(result.mode, 'project')
    assert.equal(result.worktree, root)
    return result.tasks.map(({ task, plan, planning, next }) => [task, plan, planning, next])
  }
  assert.deepEqual(project(success(await graph(['run']))), [
    ['awaiting-check', 2, 'created', 'define-acceptance'],
    ['local-gate', original.plan, 'reused', 'verify'],
    ['sibling-task', null, 'other-worktree', 'impact'],
  ])
  assert.deepEqual(success(await graph(['query', 'local-gate'])).deliveries, [])

  write('crates/fixture/src/lib.rs', 'pub fn updated() {}\n')
  assert.deepEqual(project(success(await graph(['run']))), [
    ['awaiting-check', 3, 'refreshed', 'define-acceptance'],
    ['local-gate', original.plan + 1, 'refreshed', 'verify'],
    ['sibling-task', null, 'other-worktree', 'impact'],
  ])
  const current = success(await graph(['query', 'local-gate']))
  assert.equal(current.snapshot.matches, true)
  assert.notEqual(current.snapshot.key, original.snapshot.key)
  assert.equal(success(await graph(['query', 'sibling-task'], undefined, sibling)).plan, null)

  git(['worktree', 'remove', sibling])
  assert.deepEqual(project(success(await graph(['run']))), [
    ['awaiting-check', 3, 'reused', 'define-acceptance'],
    ['local-gate', original.plan + 1, 'reused', 'verify'],
    ['sibling-task', null, 'archived', 'archived'],
  ])
})

test('graph check run retries a failed gate once per plan and leaves observations for recording', async t => {
  const { directory, graph, git, write, requirement, impact } = await fixture(t)
  const task = 'gate-run', sibling = path.join(directory, 'registered worktree')
  git(['worktree', 'add', '--quiet', '--detach', sibling])
  const app = path.join(sibling, 'release/fixture/OC Chan.app')
  mkdirSync(app, { recursive: true })
  const input = requirement([{ id: 'local-app-gate', expect: { scanPassed: true } }])
  input.criteria.push({ ...input.criteria[0], id: 'cleanup', checks: [
    { id: 'local-app-gate', expect: { appCount: 0 } }, { id: 'local-app-cleanup' },
  ] })
  success(await intake(graph, task, input))
  const plan = await impact(task)
  const run = (out, seq = plan.plan) => graph(['run', task, '--plan', String(seq), '--out', out])

  const invalidOut = path.join(directory, 'wrong plan')
  assertError(await run(invalidOut, plan.plan + 1), 'GRAPH_PLAN_STALE')
  assert.ok(!existsSync(invalidOut))
  const failedOut = path.join(directory, 'blocked gate run')
  const failed = await run(failedOut)
  assert.equal(failed.code, 1, failed.stderr)
  assert.equal(failed.value.handoff.next, 'fix')
  assert.deepEqual(failed.value.checks.map(({ check, action }) => [check, action]), [
    ['local-app-gate', 'executed'], ['local-app-cleanup', 'awaiting-observation'],
  ])
  const failedProof = JSON.parse(readFileSync(failed.value.checks[0].result, 'utf8')).evidence
  assert.equal(failedProof.plan, plan.plan)
  assert.equal(failedProof.status, 'failed')
  assert.deepEqual(failedProof.facts.applications, [app])
  assert.equal(permissions(failedOut), 0o700)

  rmSync(app, { recursive: true })
  const passed = success(await run(path.join(directory, 'clear gate run')))
  assert.equal(passed.handoff.next, 'record')
  assert.equal(passed.handoff.status, 'pending')
  assert.equal(passed.checks[0].status, 'passed')
  const unusedOut = path.join(directory, 'no repeat run')
  const reused = success(await run(unusedOut))
  assert.deepEqual(reused.checks.map(({ action, evidence }) => [action, evidence]), [
    ['reused', passed.checks[0].evidence], ['awaiting-observation', null],
  ])
  assert.ok(!existsSync(unusedOut))
  const query = success(await graph(['query', task]))
  assert.equal(query.deliveries.length, 2)
  assert.deepEqual(query.criteria.map(({ status }) => status), ['verified', 'pending'])

  write('crates/fixture/src/lib.rs', 'pub fn later_source() {}\n')
  assertError(await run(unusedOut), 'GRAPH_PLAN_STALE')
  assert.ok(!existsSync(unusedOut))
})

test('background graph records a real gate failure, waits for a new snapshot, and respects a revised requirement', async t => {
  const { directory, graph, write, requirement } = await fixture(t)
  const task = 'scheduled-gate'
  const input = requirement([{ id: 'local-app-gate', expect: { scanPassed: true } }])
  const revision = success(await intake(graph, task, input)).revision
  const app = path.join(directory, 'repo/release/temporary/OC Chan.app')
  mkdirSync(app, { recursive: true })
  const state = path.join(directory, 'background state')
  mkdirSync(state, { mode: 0o700 })
  const omp = write('fixture-omp', `#!${process.execPath}\nconst [candidate] = JSON.parse(process.argv.at(-1).split('\\n').at(-1));\n` +
    `require('node:fs').readFileSync(0);\nconst { task, plan, check } = candidate;\nconsole.log(JSON.stringify({ action: 'verify', task, plan, check, reason: 'exercise the gate' }));\n`, directory)
  chmodSync(omp, 0o700)
  const config = write('config.json', JSON.stringify({ schema: 1, omp, tasks: [{ task, revision, check: 'local-app-gate' }] }), state)
  chmodSync(config, 0o600)
  const run = () => graph(['background', '--state', state])

  const blocked = await run()
  assert.equal(blocked.code, 1, blocked.stderr)
  assert.equal(blocked.value.status, 'failed')
  assert.equal(blocked.value.handoff.next, 'fix')
  const recorded = success(await graph(['query', task]))
  assert.deepEqual(recorded.deliveries[0].facts.applications, [app])
  assert.equal(recorded.incidents[0].evidence, blocked.value.evidence)
  assert.equal(recorded.incidents[0].seq, blocked.value.incident)
  assert.equal(success(await run()).status, 'idle')
  assert.equal(success(await graph(['query', task])).deliveries.length, 1)

  rmSync(app, { recursive: true })
  write('src/index.ts', 'export const fixture = false\n')
  const passed = success(await run())
  assert.equal(passed.status, 'passed')
  assert.equal(passed.tasks[0].planning, 'refreshed')
  assert.equal(passed.handoff.status, 'verified')
  const action = JSON.parse(readFileSync(path.join(passed.output, 'background-decision.json'), 'utf8'))
  assert.equal(action.evidence, passed.evidence)
  assert.equal(permissions(path.join(state, 'latest.json')), 0o600)
  assert.equal(success(await run()).status, 'idle')

  const revised = success(await intake(graph, task, { ...input, parent: revision, text: 'Reconsider the gate scope.' }))
  const waiting = success(await run())
  assert.equal(waiting.status, 'idle')
  assert.equal(waiting.tasks[0].revision, revised.revision)
  assert.equal(waiting.tasks[0].authorizedRevision, revision)
  assert.equal(waiting.tasks[0].eligible, false)
  assert.equal(success(await graph(['query', task])).plan, null)
})

test('background graph refuses a model-selected check outside the approved candidates', async t => {
  const { directory, graph, write, requirement } = await fixture(t)
  const task = 'unoffered-check'
  const input = requirement(['local-app-gate', 'ci-js'])
  const revision = success(await intake(graph, task, input)).revision
  const state = path.join(directory, 'background')
  mkdirSync(state, { mode: 0o700 })
  const omp = write('fixture-omp', `#!${process.execPath}\nconst [{ task, plan }] = JSON.parse(process.argv.at(-1).split('\\n').at(-1));\n` +
    `console.log(JSON.stringify({ action: 'verify', task, plan, check: 'ci-js', reason: 'outside the offered scope' }));\n`, directory)
  chmodSync(omp, 0o700)
  const config = write('config.json', JSON.stringify({ schema: 1, omp, tasks: [{ task, revision, check: 'local-app-gate' }] }), state)
  chmodSync(config, 0o600)
  const denied = await graph(['background', '--state', state])
  assert.equal(denied.code, 2, denied.stderr)
  assert.equal(denied.value.error.code, 'GRAPH_BACKGROUND_DECISION')
  assert.equal(denied.value.output, undefined)
  assert.deepEqual(success(await graph(['query', task])).deliveries, [])
})

async function assignedImplementation(t, task) {
  const repo = await fixture(t)
  const { directory, root, graph, git, write, requirement, impact } = repo
  const file = 'scripts/closeout-task.mjs', testFile = 'scripts/closeout-task.test.mjs'
  const original = 'export const mayClose = ({ removed }) => removed === true\n'
  const changed = 'export const mayClose = ({ removed, registered }) => removed === true && registered === false\n'
  const forbidden = path.join(root, 'unexpected-check-write')
  write(file, original)
  write(testFile, `import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import test from 'node:test'
import { mayClose } from './closeout-task.mjs'
test('removal must be confirmed in Git', () => {
  assert.equal(mayClose({ removed: true, registered: false }), true)
  assert.equal(mayClose({ removed: true, registered: true }), false)
  assert.equal(mayClose({ removed: false, registered: false }), false)
  assert.throws(() => writeFileSync(${JSON.stringify(forbidden)}, 'unexpected'), { code: 'EPERM' })
})
`)
  git(['add', '--', file, testFile])
  git(['commit', '--quiet', '--no-gpg-sign', '-m', 'Add implementation fixture'])
  const worktree = path.join(directory, 'assigned checkout')
  git(['worktree', 'add', '--quiet', '-b', 'assigned-implementation', worktree])
  const input = requirement(['ci-js'], { text: 'Allow closeout only if removal is confirmed and Git no longer registers the checkout.' })
  input.criteria[0].paths = [file]
  const { revision } = success(await intake(graph, task, input))
  const { assignment } = success(await graph(['assign', task, '--worktree', worktree]))
  const plan = (await impact(task, worktree)).plan
  const approvalInput = { source: { kind: 'manual', ref: 'fixture/approval' }, paths: [file] }
  const approve = (cwd = worktree) => graph(['approve', task, '--plan', String(plan), '--input', '-'], approvalInput, cwd)
  const executable = (source) => {
    const omp = write('fixture-omp', `#!${process.execPath}\nrequire('node:fs').readFileSync(0);\n${source}\n`, directory)
    chmodSync(omp, 0o700)
    return omp
  }
  const read = (cwd = worktree) => readFileSync(path.join(cwd, file), 'utf8')
  const replace = (content, cwd = worktree) => write(file, content, cwd)
  return { ...repo, worktree, revision, assignment, plan, file, testFile, original, changed, approve, executable, read, replace, forbidden }
}

test('background implements an approved revision in its dedicated checkout and records the actual changed-source check', { skip: process.platform !== 'darwin' }, async t => {
  const task = 'automatic-implementation'
  const { root, directory, graph, git, write, worktree, revision, assignment, plan, file, testFile, original, changed,
    approve, executable, read, forbidden } = await assignedImplementation(t, task)
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), path.join(directory, 'node_modules'), 'dir')
  const proposal = { action: 'edit', summary: 'Use the Git registration result.', edits: [{ path: file, content: changed }] }
  const omp = path.join(directory, 'omp')
  symlinkSync(path.basename(executable(`console.log(${JSON.stringify(JSON.stringify(proposal))})`)), omp)
  const state = path.join(directory, 'background state')
  mkdirSync(state, { mode: 0o700 })
  chmodSync(write('config.json', JSON.stringify({ schema: 1, omp, tasks: [] }), state), 0o600)
  const run = () => graph(['background', '--state', state])

  assert.equal(success(await run()).status, 'idle')
  assert.equal(read(), original)
  const wrongCheckout = await approve(root)
  assert.equal(wrongCheckout.code, 2)
  assert.match(wrongCheckout.stderr, /worktree/i)
  const { approval } = success(await approve())
  const dispatched = success(await run())
  assert.deepEqual(dispatched.decision, { action: 'implement', task, approval })
  assert.equal(dispatched.status, 'verified')
  assert.equal(dispatched.handoff.next, 'done')
  assert.equal(dispatched.handoff.revision, revision)
  assert.ok(dispatched.implementation.start > approval && approval > plan && plan > assignment)
  assert.deepEqual(dispatched.implementation.edits.map(edit => edit.path), [file])
  assert.equal(read(), changed)
  assert.equal(read(root), original)
  assert.ok(!existsSync(forbidden))
  assert.equal(git(['rev-parse', 'HEAD'], worktree), git(['rev-parse', 'HEAD']))

  const query = success(await graph(['query', task]))
  assert.equal(query.worktree.root, worktree)
  assert.equal(query.plan, dispatched.implementation.plan)
  assert.equal(query.status, 'verified')
  assert.deepEqual(query.criteria.map(item => item.status), ['verified'])
  assert.deepEqual(query.deliveries.map(item => [item.seq, item.check, item.status]), [[dispatched.implementation.evidence[0], 'ci-js', 'passed']])
  assert.equal(query.implementations[0].status, 'verified')
  const output = path.join(dispatched.output, 'ci-js')
  const proof = JSON.parse(readFileSync(path.join(output, 'graph-result.json'), 'utf8'))
  assert.equal(proof.evidence.status, 'passed')
  assert.match(readFileSync(path.join(output, 'stdout.log'), 'utf8'), /removal must be confirmed in Git/)
  assert.ok(JSON.parse(readFileSync(path.join(output, 'execution.json'), 'utf8')).command.includes(testFile))
  assert.equal(success(await run()).status, 'idle')
  assert.equal(success(await graph(['query', task])).implementations.length, 1)
})

test('implementation fences stale approvals and rejects a model edit outside the approved paths', { skip: process.platform !== 'darwin' }, async t => {
  const task = 'implementation-fences'
  const { directory, graph, worktree, plan, original, changed, approve, executable, read, replace } = await assignedImplementation(t, task)
  const { approval } = success(await approve())
  const proposal = { action: 'edit', summary: 'Edit an unapproved file.', edits: [{ path: 'src/index.ts', content: 'export const denied = true\n' }] }
  const omp = executable(`console.log(${JSON.stringify(JSON.stringify(proposal))})`)
  const out = path.join(directory, 'implementation output')
  const implement = () => graph(['implement', task, '--approval', String(approval), '--omp', omp, '--out', out], undefined, worktree)
  replace(changed)
  const stale = await implement()
  assert.equal(stale.code, 2)
  assert.match(stale.value.error, /^GRAPH_(PLAN_STALE|IMPLEMENTATION_SCOPE)$/)
  assert.ok(!existsSync(out))
  replace(original)
  const denied = await implement()
  assert.equal(denied.code, 1, denied.stderr)
  assert.equal(denied.value.error.code, 'GRAPH_IMPLEMENTATION_SCOPE')
  assert.equal(denied.value.implementation.status, 'incomplete')
  assert.equal(denied.value.handoff.next, 'review-implementation')
  assert.equal(read(), original)
  assert.equal(readFileSync(path.join(worktree, 'src/index.ts'), 'utf8'), 'export const fixture = true\n')
  const query = success(await graph(['query', task]))
  assert.equal(query.plan, plan)
  assert.equal(query.status, 'pending')
  assert.deepEqual(query.deliveries, [])
  assert.equal(permissions(denied.value.result), 0o600)
  assertError(await implement(), 'GRAPH_IMPLEMENTATION_RUNNING')
})

test('an interrupted implementation can be recovered without rerunning its approval or claiming a check', { skip: process.platform !== 'darwin' }, async t => {
  const task = 'interrupted-implementation'
  const { directory, graph, worktree, original, approve, executable, read } = await assignedImplementation(t, task)
  const { approval } = success(await approve())
  const omp = executable("process.kill(process.ppid, 'SIGKILL')")
  const out = path.join(directory, 'interrupted output')
  await assert.rejects(graph(['implement', task, '--approval', String(approval), '--omp', omp, '--out', out], undefined, worktree),
    error => /terminated/.test(error.cause?.message))
  assert.equal(success(await graph(['query', task])).implementations[0].status, 'interrupted')
  const recovered = await graph(['recover-implementation', task], undefined, worktree)
  assert.equal(recovered.code, 1, recovered.stderr)
  assert.equal(recovered.value.implementation.status, 'incomplete')
  assert.equal(recovered.value.error.code, 'GRAPH_IMPLEMENTATION_INTERRUPTED')
  assert.equal(read(), original)
  assert.deepEqual(success(await graph(['query', task])).deliveries, [])
  assertError(await graph(['recover-implementation', task], undefined, worktree), 'GRAPH_IMPLEMENTATION_RUNNING')
})
