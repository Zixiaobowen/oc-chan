import assert from 'node:assert/strict'
import { closeSync, openSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fixture } from './test-fixtures.mjs'

const cleanup = 'local-app-cleanup'
const foreground = 'tern-foreground'
const githubMain = 'github-main'

async function resultOf(call, code = 0) {
  const result = await call
  assert.equal(result.code, code, result.stderr)
  return result.value
}

function cleanupReport(f, name, removed = [true], root = f.root) {
  return { report: f.write(`receipts/${name}.json`, JSON.stringify({
    root,
    apply: true,
    applications: removed.map((value, index) => ({
      application: path.join(root, 'release', `${name}-${index}`, 'OC Chan.app'),
      removed: value,
    })),
    instances: [],
  }), f.directory) }
}

function foregroundFiles(f, snapshot) {
  const expected = { pid: 123, windowKey: 'fixture', tabId: 6, paneId: 7, sessionId: 8 }
  const write = (name, payload) => f.write(`foreground/${name}.json`, JSON.stringify(payload), f.directory)
  return {
    observation: write('observation', {
      head: snapshot.head, sourceDigest: snapshot.sourceDigest, buildId: 'demo',
      mode: 'visible', trigger: '2d-context-menu', expected,
    }),
    native: write('native', { pid: expected.pid, windowTitle: '[Tern "fixture"] Focus target', focused: true }),
    tern: write('tern', {
      sessions: [{ id: expected.sessionId, shown: true, tabs: [{
        id: expected.tabId, shown: true, blocks: [{ id: expected.paneId, focused: true, live: true }],
      }] }],
      panes: [{ pane: expected.paneId }],
    }),
  }
}

function statuses(query) {
  return Object.fromEntries(query.criteria.map(({ id, status }) => [id, status]))
}

test('graph query orders evidence by observation time, breaking ties by sequence', async t => {
  const f = await fixture(t)
  const task = 'evidence-order'
  await resultOf(f.graph(['intake', task, '--input', '-'], f.requirement([cleanup])))
  const { plan } = await f.impact(task)
  const newest = await resultOf(f.record(task, plan, cleanup, cleanupReport(f, 'newest'), {
    observedAt: '2026-11-20T00:00:00.000Z',
  }))
  const late = await resultOf(f.record(task, plan, cleanup, cleanupReport(f, 'late', [false]), {
    observedAt: '2026-11-20T08:30:00+09:00',
  }), 1)
  assert.equal(late.status, 'failed')
  assert.ok(late.evidence > newest.evidence)
  const beforeTie = await resultOf(f.graph(['query', task]))
  assert.equal(beforeTie.status, 'verified')
  assert.deepEqual(statuses(beforeTie), { accept: 'verified' })

  const tie = await resultOf(f.record(task, plan, cleanup, cleanupReport(f, 'tie', [false]), {
    observedAt: '2026-11-20T09:00:00+09:00',
  }), 1)
  assert.equal(tie.status, 'failed')
  assert.ok(tie.evidence > late.evidence)
  const afterTie = await resultOf(f.graph(['query', task]))
  assert.equal(afterTie.status, 'failed')
  assert.deepEqual(statuses(afterTie), { accept: 'failed' })
})

test('graph query distinguishes matched, mismatched, and absent expected facts on one passed receipt', async t => {
  const f = await fixture(t)
  const task = 'expectations'
  const input = f.requirement([foreground])
  const [criterion] = input.criteria
  input.criteria = [
    { ...criterion, id: 'matched', checks: [{ id: foreground, expect: { focused: true } }] },
    { ...criterion, id: 'mismatched', checks: [{ id: foreground, expect: { focused: false } }] },
    { ...criterion, id: 'missing', checks: [{ id: foreground, expect: { executableSha256: 'a'.repeat(64) } }] },
  ]
  await resultOf(f.graph(['intake', task, '--input', '-'], input))
  const { plan, snapshot } = await f.impact(task)
  const evidence = await resultOf(f.record(task, plan, foreground, foregroundFiles(f, snapshot)))
  assert.equal(evidence.status, 'passed')
  assert.equal(evidence.facts.focused, true)
  assert.equal(Object.hasOwn(evidence.facts, 'executableSha256'), false)

  const query = await resultOf(f.graph(['query', task]))
  assert.equal(query.status, 'failed')
  assert.deepEqual(statuses(query), { matched: 'verified', mismatched: 'failed', missing: 'pending' })
})

test('graph query retains stale evidence and requires fresh evidence after replanning', async t => {
  const f = await fixture(t)
  const task = 'source-change'
  await resultOf(f.graph(['intake', task, '--input', '-'], f.requirement([cleanup])))
  const original = await f.impact(task)
  const evidence = await resultOf(f.record(task, original.plan, cleanup, cleanupReport(f, 'source-change')))
  const verified = await resultOf(f.graph(['query', task]))
  assert.equal(verified.status, 'verified')

  f.write('src/index.ts', 'export const fixture = false\n')
  const stale = await resultOf(f.graph(['query', task]))
  assert.equal(stale.status, 'stale')
  assert.equal(stale.plan, original.plan)
  assert.equal(stale.snapshot.key, original.snapshot.key)
  assert.notEqual(stale.snapshot.currentKey, stale.snapshot.key)
  assert.deepEqual(statuses(stale), { accept: 'stale' })
  assert.ok(stale.nodes.some(node => node.id === `evidence:${task}:${evidence.evidence}`))

  const fresh = await f.impact(task)
  assert.notEqual(fresh.plan, original.plan)
  assert.notEqual(fresh.snapshot.key, original.snapshot.key)
  const pending = await resultOf(f.graph(['query', task]))
  assert.equal(pending.status, 'pending')
  assert.equal(pending.plan, fresh.plan)
  assert.equal(pending.snapshot.key, fresh.snapshot.key)
  assert.deepEqual(statuses(pending), { accept: 'pending' })
  assert.ok(pending.nodes.some(node => node.id === `evidence:${task}:${evidence.evidence}`))
})

test('graph query keeps unobserved and incomplete checks, empty criteria, and open questions pending', async t => {
  const f = await fixture(t)
  const task = 'pending-checks'
  const input = f.requirement([cleanup])
  const [criterion] = input.criteria
  input.criteria = [
    { ...criterion, id: 'incomplete' },
    { ...criterion, id: 'no-evidence', checks: [{ id: githubMain }] },
    { ...criterion, id: 'no-check', checks: [] },
  ]
  await resultOf(f.graph(['intake', task, '--input', '-'], input))
  const { plan } = await f.impact(task)
  const incomplete = await resultOf(f.record(task, plan, cleanup, cleanupReport(f, 'empty', [])), 1)
  assert.equal(incomplete.status, 'incomplete')
  const pending = await resultOf(f.graph(['query', task]))
  assert.equal(pending.status, 'pending')
  assert.deepEqual(statuses(pending), { incomplete: 'pending', 'no-evidence': 'pending', 'no-check': 'pending' })

  const questionTask = 'open-question'
  await resultOf(f.graph(['intake', questionTask, '--input', '-'], f.requirement([cleanup], {
    questions: ['Which application copy should be retained?'],
  })))
  const questionPlan = await f.impact(questionTask)
  await resultOf(f.record(questionTask, questionPlan.plan, cleanup, cleanupReport(f, 'open-question')))
  const open = await resultOf(f.graph(['query', questionTask]))
  assert.equal(open.status, 'pending')
  assert.deepEqual(statuses(open), { accept: 'verified' })

  const emptyTask = 'empty-criteria'
  await resultOf(f.graph(['intake', emptyTask, '--input', '-'], f.requirement([], { criteria: [] })))
  await f.impact(emptyTask)
  const empty = await resultOf(f.graph(['query', emptyTask]))
  assert.equal(empty.status, 'pending')
  assert.deepEqual(empty.criteria, [])
})

test('graph intake rejects duplicate criteria and a repeated revision without appending', async t => {
  const f = await fixture(t)
  const task = 'duplicate-intake'
  const input = f.requirement([cleanup])
  const duplicate = { ...input, criteria: [...input.criteria, ...input.criteria] }
  await resultOf(f.graph(['intake', task, '--input', '-'], duplicate), 2)
  const first = await resultOf(f.graph(['intake', task, '--input', '-'], input))
  assert.equal(first.revision, 1)

  const repeated = await resultOf(f.graph(['intake', task, '--input', '-'], input), 2)
  assert.equal(repeated.error, 'GRAPH_REQUIREMENT_CONFLICT')
  const query = await resultOf(f.graph(['query', task]))
  assert.equal(query.revision, first.revision)
  assert.deepEqual(query.requirements.map(record => record.seq), [first.revision])
})

test('graph query archives a removed worktree even when another identity reuses its path', async t => {
  const f = await fixture(t)
  const task = 'archived-worktree'
  const worktree = path.join(f.directory, 'task worktree')
  const input = f.requirement([cleanup])
  f.git(['worktree', 'add', '--detach', worktree])
  const gitDir = f.git(['rev-parse', '--absolute-git-dir'], worktree)
  // Keep the original directory inode allocated even if Git reuses its name.
  const directoryFD = openSync(gitDir, 'r')
  t.after(() => closeSync(directoryFD))
  const { revision } = await resultOf(f.graph(['intake', task, '--input', '-'], input, worktree))
  const { plan, snapshot } = await f.impact(task, worktree)
  const evidence = await resultOf(f.record(task, plan, cleanup, cleanupReport(f, 'worktree', [true], worktree), { cwd: worktree }))
  const before = await resultOf(f.graph(['query', task]))
  assert.equal(before.snapshot.live, true)
  assert.equal(before.status, 'verified')

  f.git(['worktree', 'remove', worktree])
  const removed = await resultOf(f.graph(['query', task]))
  assert.equal(removed.snapshot.live, false)
  assert.equal(removed.status, 'archived')
  assert.ok(removed.nodes.some(node => node.id === `evidence:${task}:${evidence.evidence}`))

  f.git(['worktree', 'add', '--detach', worktree, snapshot.head])
  const recreated = await resultOf(f.graph(['query', task]))
  assert.equal(recreated.snapshot.live, false)
  assert.equal(recreated.status, 'archived')
  assert.equal(recreated.plan, plan)
  assert.deepEqual(recreated.worktree, before.worktree)
  const refused = await resultOf(f.graph(['intake', task, '--input', '-'], { ...input, parent: revision }, worktree), 2)
  assert.equal(refused.error, 'GRAPH_WORKTREE_MISMATCH')
})

test('graph incidents require a current verification of the same criterion and publish behavior lessons', async t => {
  const f = await fixture(t)
  const task = 'cleanup-regression'
  const behavior = 'fixture.cleanup'
  const causePath = 'src/index.ts'
  const catalog = 'scripts/graph-engineering/behaviors.json'
  f.write(catalog, JSON.stringify([{
    id: behavior, anchors: [{ id: 'source', path: causePath, marker: 'export const fixture' }], links: [], checks: [cleanup],
  }]))
  f.git(['add', '--', catalog])
  f.git(['commit', '--quiet', '--no-gpg-sign', '-m', 'Describe fixture behavior'])

  const originalText = 'The original cleanup request contains wording specific to this task.'
  const input = f.requirement([cleanup], { text: originalText })
  const [criterion] = input.criteria
  input.criteria = [
    { ...criterion, behavior, checks: [{ id: cleanup, expect: { removedCount: 1 } }] },
    { ...criterion, id: 'remote', checks: [{ id: githubMain }] },
  ]
  const { revision } = await resultOf(f.graph(['intake', task, '--input', '-'], input))
  const original = await f.impact(task)
  const failed = await resultOf(f.record(task, original.plan, cleanup, cleanupReport(f, 'cleanup-failed', [false])), 1)
  assert.equal(failed.status, 'failed')
  const observation = {
    revision, plan: original.plan, criterion: 'accept', behavior, evidence: failed.evidence,
    source: { kind: 'omp', ref: 'session-fixture/message-1' }, observed: 'The temporary app was left on disk.',
  }
  const addIncident = data => f.graph(['incident', task, '--input', '-'], data)
  await resultOf(addIncident({ ...observation, criterion: 'remote', behavior: null }), 2)
  const { incident } = await resultOf(addIncident(observation))
  const open = await resultOf(f.graph(['query', task]))
  assert.equal(open.incidents.length, 1)
  assert.equal(open.incidents[0].seq, incident)
  assert.equal(open.incidents[0].evidence, failed.evidence)
  assert.equal(open.incidents[0].status, 'open')
  assert.equal(open.incidents[0].resolution, null)

  const priorPass = await resultOf(f.record(task, original.plan, cleanup, cleanupReport(f, 'prior-pass'), {
    observedAt: '2026-11-20T00:01:00Z',
  }))
  const resolution = { cause: 'A stale fixture flag prevented removal.', source: { path: causePath, line: 1 }, fixPaths: [causePath] }
  const resolve = verification => f.graph(['resolve', task, String(incident), '--input', '-'], { ...resolution, verification })
  f.write(causePath, 'export const fixture = false\n')
  await resultOf(resolve(priorPass.evidence), 2)
  f.git(['add', '--', causePath])
  f.git(['commit', '--quiet', '--no-gpg-sign', '-m', 'Correct fixture flag'])
  const corrected = await f.impact(task)
  assert.notEqual(corrected.snapshot.key, original.snapshot.key)
  await resultOf(resolve(priorPass.evidence), 2)

  const mismatched = await resultOf(f.record(task, corrected.plan, cleanup, cleanupReport(f, 'removed-two', [true, true])))
  assert.equal(mismatched.status, 'passed')
  assert.equal(mismatched.facts.removedCount, 2)
  await resultOf(resolve(mismatched.evidence), 2)

  const passing = await resultOf(f.record(task, corrected.plan, cleanup, cleanupReport(f, 'removed-one'), {
    observedAt: '2026-11-20T00:02:00Z',
  }))
  const remote = f.write('receipts/remote.txt', `${corrected.snapshot.head}\trefs/heads/main\n`, f.directory)
  const wrongCheck = await resultOf(f.record(task, corrected.plan, githubMain, { remote }))
  await resultOf(resolve(wrongCheck.evidence), 2)
  const closed = await resultOf(resolve(passing.evidence))
  assert.equal(closed.incident, incident)
  assert.equal(closed.verification, passing.evidence)
  await resultOf(resolve(passing.evidence), 2)

  const query = await resultOf(f.graph(['query', task]))
  assert.equal(query.status, 'verified')
  assert.equal(query.incidents.length, 1)
  assert.equal(query.incidents[0].status, 'resolved')
  assert.equal(query.incidents[0].resolution.seq, closed.resolution)
  const incidentNode = `incident:${task}:${incident}`
  const evidenceNode = `evidence:${task}:${passing.evidence}`
  assert.ok(query.edges.some(edge => edge.relation === 'regression_for' && edge.from === evidenceNode && edge.to === incidentNode))
  assert.ok(query.edges.some(edge => edge.relation === 'changed' && edge.from === incidentNode && edge.to === `file:${causePath}`))

  const openTask = 'another-cleanup-observation'
  const openText = 'Private wording for a second task using the cleanup behavior.'
  const openIntake = await resultOf(f.graph(['intake', openTask, '--input', '-'], { ...input, text: openText }))
  const openPlan = await f.impact(openTask)
  await resultOf(f.graph(['incident', openTask, '--input', '-'], {
    ...observation, revision: openIntake.revision, plan: openPlan.plan, evidence: null,
    source: { kind: 'manual', ref: 'fixture user observation' },
  }))

  const lessons = await resultOf(f.graph(['query', '--behavior', behavior]))
  assert.equal(lessons.behavior, behavior)
  assert.equal(lessons.incidents.length, 1)
  const [lesson] = lessons.incidents
  assert.equal(lesson.task, task)
  assert.equal(lesson.incident, incident)
  assert.equal(lesson.criterion, 'accept')
  assert.equal(lesson.cause, resolution.cause)
  assert.deepEqual(lesson.source, resolution.source)
  assert.deepEqual(lesson.fixPaths, resolution.fixPaths)
  assert.equal(lesson.check, cleanup)
  assert.equal(lesson.plan, corrected.plan)
  assert.equal(lesson.verification, passing.evidence)
  assert.equal(lesson.snapshotKey, corrected.snapshot.key)
  assert.deepEqual(lesson.observationSource, observation.source)
  const payload = JSON.stringify(lessons)
  assert.ok(!payload.includes(originalText) && !payload.includes(openText))
})

test('graph query reports a missing raw artifact and retains the recorded conclusion and digest', async t => {
  const f = await fixture(t)
  const task = 'missing-artifact'
  await resultOf(f.graph(['intake', task, '--input', '-'], f.requirement([cleanup])))
  const { plan } = await f.impact(task)
  const files = cleanupReport(f, 'removed-artifact')
  const recorded = await resultOf(f.record(task, plan, cleanup, files))
  assert.equal(recorded.artifacts.length, 1)
  const [artifact] = recorded.artifacts
  assert.equal(artifact.path, files.report)
  unlinkSync(artifact.path)

  const query = await resultOf(f.graph(['query', task]))
  assert.equal(query.status, 'verified')
  assert.deepEqual(statuses(query), { accept: 'verified' })
  const delivery = query.deliveries.find(entry => entry.seq === recorded.evidence)
  assert.equal(delivery?.status, 'passed')
  assert.deepEqual(delivery.artifacts, [artifact])
  assert.ok(query.gaps.some(gap => gap.code === 'MISSING_ARTIFACT' && gap.evidence === recorded.evidence &&
    gap.path === artifact.path && gap.sha256 === artifact.sha256))
})
