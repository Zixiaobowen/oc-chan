import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, opendirSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { readBounded, sha256 } from './rust-dependencies.mjs'
import { behaviorId, canonicalJSON, checks, commitId, digestId, fields, git, gitLine, isWithin, MiB, object, parseJSON, relativeFile, repoFile, requireThat, statIfPresent, taskId, text, timestamp, validateExpectation } from './graph-engineering/contracts.mjs'
import { buildImpact, captureGraphSource, graph, projectTask, readBehaviors, sourceMatches } from './graph-engineering/source.mjs'
import { checkCommand, checkInvocation, checkScope, isExecutable, isImplementationCheck, runCheck } from './graph-engineering/execution.mjs'
import { diagnostic, interpretedCheck, interpretImport } from './graph-engineering/evidence.mjs'
import { behaviorLessons, deliveryHistory, evaluateCriteria, incidentHistory, latestEvidence, taskStatus, validateIncident, validateResolution } from './graph-engineering/state.mjs'
import { collectTechnologyReview, technologyRequirement, validateTechnologyObservation } from './graph-engineering/technology-review.mjs'
import { chooseBackgroundCheck, saveBackgroundReport, validateBackgroundConfig } from './graph-engineering/background.mjs'
import { applyImplementation, editablePaths, editableSources, proposeImplementation, requireApprovedFiles } from './graph-engineering/implementation.mjs'
import { renderHandoffs } from './graph-engineering/handoffs.mjs'

const maxRecords = 512
const maxTotal = 16 * MiB
const localUser = process.getuid()
const sequenceName = /^\d{6}\.json$/
const sequence = value => Number.isSafeInteger(value) && value > 0 && value <= maxRecords
const recordTypes = ['requirement', 'assignment', 'plan', 'approval', 'implementation-start', 'implementation', 'evidence', 'incident', 'resolution']
const implementationStatuses = ['verified', 'pending', 'failed', 'incomplete', 'held']
const absolute = value => text(value) && path.isAbsolute(value) && path.resolve(value) === value

function gitDirectoryIdentity(filename) {
  const stat = lstatSync(filename, { bigint: true })
  requireThat(stat.isDirectory() && realpathSync(filename) === filename, `Invalid Git directory: ${filename}`)
  return { path: filename, device: String(stat.dev), inode: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) }
}

function repositoryAt(cwd) {
  const root = realpathSync(gitLine(cwd, ['rev-parse', '--show-toplevel']))
  const common = realpathSync(gitLine(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  const gitDir = gitDirectoryIdentity(realpathSync(gitLine(root, ['rev-parse', '--absolute-git-dir'])))
  return { root, common, worktree: { root, gitDir } }
}

function liveWorktree(repo, identity) {
  const { root } = identity
  if (!statIfPresent(root)?.isDirectory() || realpathSync(root) !== root || !statIfPresent(path.join(root, '.git'))) return false
  const actual = repositoryAt(root)
  return actual.common === repo.common && sameWorktree(actual.worktree, identity)
}

function validIdentity(identity) {
  return fields(identity, ['root', 'gitDir']) && absolute(identity.root) &&
    fields(identity.gitDir, ['path', 'device', 'inode', 'birthtimeNs']) && absolute(identity.gitDir.path) &&
    ['device', 'inode', 'birthtimeNs'].every(key => typeof identity.gitDir[key] === 'string' && /^\d{1,32}$/.test(identity.gitDir[key]))
}

function sameWorktree(left, right) {
  return left.root === right.root && ['path', 'device', 'inode', 'birthtimeNs'].every(key => left.gitDir[key] === right.gitDir[key])
}

function privateDirectory(filename, create) {
  if (create) {
    try { mkdirSync(filename, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const info = statIfPresent(filename)
  if (!info) return false
  requireThat(info.isDirectory() && info.uid === localUser && (info.mode & 0o7777) === 0o700 && realpathSync(filename) === filename,
    `Unsafe private graph directory: ${filename}`, 'GRAPH_STORE_INVALID')
  return true
}

function tasksDirectory(repo, create = false) {
  let filename = repo.common
  for (const name of ['oc-graph-engineering', 'tasks']) {
    filename = path.join(filename, name)
    if (!privateDirectory(filename, create)) return null
  }
  return filename
}

function taskDirectory(repo, task, create = false) {
  const directory = tasksDirectory(repo, create)
  if (!directory) return null
  const filename = path.join(directory, task)
  return privateDirectory(filename, create) ? filename : null
}

function privateFile(filename, limit) {
  const before = lstatSync(filename)
  const valid = info => info.isFile() && info.uid === localUser && (info.mode & 0o7777) === 0o600
  requireThat(valid(before) && realpathSync(filename) === filename, `Unsafe private graph file: ${filename}`, 'GRAPH_STORE_INVALID')
  const bytes = readBounded(filename, limit)
  const after = lstatSync(filename)
  requireThat(valid(after) && before.dev === after.dev && before.ino === after.ino && before.mtimeMs === after.mtimeMs && before.size === after.size,
    `Graph file changed while reading: ${filename}`, 'GRAPH_STORE_INVALID')
  return bytes
}

function validateRequirement(data) {
  const source = data?.source, technology = source?.kind === 'technology-review'
  requireThat(fields(data, ['parent', 'source', 'text', 'constraints', 'criteria', 'questions']) && (data.parent === null || sequence(data.parent)) &&
    fields(source, ['kind', 'ref'], technology ? ['review'] : []) && ['omp', 'manual', 'technology-review'].includes(source.kind) &&
    text(source.ref) && text(data.text, 32 * 1024), 'Invalid requirement or missing source')
  if (technology) {
    const review = validateTechnologyObservation(source.review)
    requireThat(source.ref === review.candidate.url, 'Technology requirement source differs from its upstream evidence')
  }
  for (const key of ['constraints', 'questions']) {
    requireThat(Array.isArray(data[key]) && data[key].length <= 16 && data[key].every(item => text(item)), `Invalid requirement ${key}`)
  }
  requireThat(Array.isArray(data.criteria) && data.criteria.length <= 32, 'Invalid requirement criteria')
  const seen = new Set()
  for (const item of data.criteria) {
    requireThat(fields(item, ['id', 'observable', 'behavior', 'paths', 'checks']) && typeof item.id === 'string' && taskId.test(item.id) && !seen.has(item.id) &&
      text(item.observable) && (item.behavior === null || text(item.behavior, 64) && behaviorId.test(item.behavior)) && Array.isArray(item.paths) &&
      item.paths.length <= 16 && item.paths.every(relativeFile) && new Set(item.paths).size === item.paths.length && Array.isArray(item.checks) && item.checks.length <= 8,
    `Invalid or duplicate criterion: ${item?.id}`)
    seen.add(item.id)
    item.checks.forEach(validateExpectation)
    requireThat(new Set(item.checks.map(check => check.id)).size === item.checks.length, `Duplicate check in criterion: ${item.id}`)
  }
  return data
}

function validatePlan(data, state, task, seq) {
  const { snapshot, inputPaths, changes, impacts, ci, implementation, gaps, graph: relations } = data
  const bounded = (value, limit) => Array.isArray(value) && value.length <= limit
  const paths = list => bounded(list, 4096) && list.every(relativeFile) && new Set(list).size === list.length
  const error = `Invalid source plan for ${task} at ${seq}`
  requireThat(fields(data, ['revision', 'base', 'inputPaths', 'snapshot', 'changes', 'impacts', 'ci', 'implementation', 'gaps', 'graph']) &&
    data.revision === state.requirement?.seq && commitId.test(data.base) && paths(inputPaths) &&
    fields(changes, ['files', 'removed']) && paths(changes.files) && paths(changes.removed) && bounded(impacts, 4096) &&
    fields(ci, ['tests', 'rust', 'reasons', 'rendererSmoke']) && paths(ci.tests) && bounded(ci.rust, 4096) && ci.rust.every(group => typeof group === 'string' && taskId.test(group)) &&
    bounded(ci.reasons, 4096) && ci.reasons.every(reason => text(reason)) && typeof ci.rendererSmoke === 'boolean' &&
    bounded(implementation, 32) && bounded(gaps, 8192) && fields(relations, ['nodes', 'edges']) && bounded(relations.nodes, 4096) && bounded(relations.edges, 8192),
  error, 'GRAPH_STORE_INVALID')
  requireThat(fields(snapshot, ['head', 'version', 'sourceDigest', 'workspace', 'extra', 'key']) && commitId.test(snapshot.head) && text(snapshot.version, 256) &&
    digestId.test(snapshot.sourceDigest) && fields(snapshot.workspace, ['dirty', 'statusSha256']) && typeof snapshot.workspace.dirty === 'boolean' &&
    digestId.test(snapshot.workspace.statusSha256) && object(snapshot.extra) && Object.keys(snapshot.extra).length <= 4096 &&
    Object.entries(snapshot.extra).every(([file, value]) => relativeFile(file) && (value === null || fields(value, ['mode', 'sha256']) &&
      Number.isInteger(value.mode) && value.mode >= 0 && value.mode <= 0o7777 && digestId.test(value.sha256))), error, 'GRAPH_STORE_INVALID')
  const { key, ...identity } = snapshot
  requireThat(key === sha256(canonicalJSON(identity)), error, 'GRAPH_STORE_INVALID')
}

function validateImplementationRecord(type, data, state) {
  const { records, requirement } = state
  const recordAt = seq => sequence(seq) ? records[seq - 1] : undefined
  const invalid = 'Invalid implementation history'
  if (type === 'assignment') {
    requireThat(fields(data, ['revision', 'worktree']) && data.revision === requirement.seq &&
      validIdentity(data.worktree) && !sameWorktree(data.worktree, state.worktree), invalid, 'GRAPH_STORE_INVALID')
  } else if (type === 'approval') {
    const { plan, revision, paths, source } = data
    const current = currentPlan(state)
    requireThat(fields(data, ['revision', 'plan', 'paths', 'source']) && revision === requirement.seq && current?.seq === plan &&
      !current.snapshot.workspace.dirty && editablePaths(paths) && fields(source, ['kind', 'ref']) &&
      ['manual', 'omp'].includes(source.kind) && text(source.ref, 4096) &&
      !records.some(record => record.type === 'approval' && record.plan === plan), invalid, 'GRAPH_STORE_INVALID')
  } else if (type === 'implementation-start') {
    const approval = recordAt(data.approval)
    requireThat(fields(data, ['approval', 'output', 'pid']) && approval?.type === 'approval' && approval.plan === currentPlan(state)?.seq &&
      Number.isSafeInteger(data.pid) && data.pid > 1 &&
      absolute(data.output) && !isWithin(state.worktree.root, data.output) &&
      !records.some(record => record.type === 'implementation-start' && record.approval === data.approval), invalid, 'GRAPH_STORE_INVALID')
  } else {
    const start = recordAt(data.start), plan = recordAt(data.plan)
    const approval = start?.type === 'implementation-start' ? recordAt(start.approval) : null
    requireThat(fields(data, ['start', 'plan', 'status', 'summary', 'edits', 'evidence']) && approval &&
      implementationStatuses.includes(data.status) && text(data.summary, 4096) &&
      !records.some(record => record.type === 'implementation' && record.start === data.start) &&
      (data.plan === null || plan?.type === 'plan' && plan.seq > start.seq && plan.revision === approval.revision &&
        sameWorktree(planWorktree(state, plan), planWorktree(state, recordAt(approval.plan)))) &&
      Array.isArray(data.edits) && data.edits.length <= approval.paths.length &&
      new Set(data.edits.map(edit => edit?.path)).size === data.edits.length &&
      data.edits.every(edit => fields(edit, ['path', 'before', 'after']) && approval.paths.includes(edit.path) &&
        digestId.test(edit.before) && digestId.test(edit.after) && edit.before !== edit.after) &&
      Array.isArray(data.evidence) && data.evidence.length <= 8 && new Set(data.evidence).size === data.evidence.length &&
      data.evidence.every(seq => {
        const evidence = recordAt(seq)
        return seq > start.seq && evidence?.type === 'evidence' && evidence.plan === plan?.seq && isImplementationCheck(evidence.check)
      }), invalid, 'GRAPH_STORE_INVALID')
    if (data.status === 'verified') {
      const plannedRequirement = plan ? recordAt(plan.revision) : null
      requireThat(plannedRequirement?.type === 'requirement' && data.edits.length && data.evidence.length &&
        evaluateCriteria(plannedRequirement, plan, latestEvidence(records, plan), { live: true, matches: true })
          .every(item => item.status === 'verified'), invalid, 'GRAPH_STORE_INVALID')
    }
  }
}

function readTask(repo, task, limit = maxTotal) {
  requireThat(typeof task === 'string' && taskId.test(task), 'Invalid task ID')
  const directory = taskDirectory(repo, task)
  const state = { records: [], bytes: 0, worktree: null, assignedAt: 0, requirement: null }
  if (!directory) return state
  const files = []
  const handle = opendirSync(directory)
  try {
    let entries = 0
    for (let entry; (entry = handle.readSync());) {
      requireThat(++entries <= 2048, `Too many directory entries for ${task}`, 'GRAPH_BUDGET')
      if (sequenceName.test(entry.name)) files.push(entry.name)
      requireThat(files.length <= maxRecords, `Too many records for ${task}`, 'GRAPH_BUDGET')
    }
  } finally { handle.closeSync() }
  for (const [index, name] of files.sort().entries()) {
    const seq = index + 1
    requireThat(name === recordName(seq), `Record sequence is broken for ${task} at ${seq}`, 'GRAPH_STORE_INVALID')
    if (limit < maxTotal) requireThat(lstatSync(path.join(directory, name)).size <= limit - state.bytes,
      'Project lookup exceeds 16 MiB. Use query <task> for a narrower lookup.', 'GRAPH_BUDGET')
    const bytes = privateFile(path.join(directory, name), Math.min(MiB, limit - state.bytes))
    state.bytes += bytes.length
    const { schema, seq: number, type, at, ...data } = parseJSON(bytes, `${task}/${name}`) ?? {}
    requireThat(schema === 1 && number === seq && timestamp(at) && recordTypes.includes(type) &&
      (seq > 1 || type === 'requirement'), `Invalid graph record ${task}/${name}`, 'GRAPH_STORE_INVALID')
    if (type === 'requirement') {
      const { worktree, ...requirement } = data
      validateRequirement(requirement)
      requireThat(!requirement.source.review || requirement.source.review.candidate.id === task,
        `Technology candidate does not match its task: ${task}`, 'GRAPH_STORE_INVALID')
      requireThat(requirement.parent === (state.requirement?.seq ?? null) && (seq === 1 ? validIdentity(worktree) : !Object.hasOwn(data, 'worktree')),
        `Invalid requirement history for ${task} at ${seq}`, 'GRAPH_STORE_INVALID')
      if (seq === 1) state.worktree = worktree
    }
    if (type === 'plan') validatePlan(data, state, task, seq)
    if (type === 'evidence') validateEvidence(data, state, task)
    if (type === 'incident') validateIncident(data, state)
    if (type === 'resolution') validateResolution(data, state, currentPlan(state))
    if (['assignment', 'approval', 'implementation-start', 'implementation'].includes(type)) validateImplementationRecord(type, data, state)
    const record = { schema, seq, type, at, ...data }
    state.records.push(record)
    if (type === 'requirement') state.requirement = record
    if (type === 'assignment') {
      state.worktree = record.worktree
      state.assignedAt = seq
    }
  }
  return state
}

function recordName(seq) { return `${String(seq).padStart(6, '0')}.json` }
function publishPrivate(filename, bytes, conflict) {
  const temporary = path.join(path.dirname(filename), `.writing-${randomUUID()}`)
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
    try { linkSync(temporary, filename) } catch (error) {
      if (error.code !== 'EEXIST') throw error
      requireThat(false, conflict, 'GRAPH_RECORD_CONFLICT')
    }
  } finally { unlinkSync(temporary) }
}


function append(repo, task, state, type, data) {
  const seq = state.records.length + 1
  requireThat(seq <= maxRecords, `Task ${task} reached ${maxRecords} records`, 'GRAPH_BUDGET')
  const record = { schema: 1, seq, type, at: new Date().toISOString(), ...data }
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`)
  requireThat(bytes.length <= MiB && state.bytes + bytes.length <= maxTotal, `Record budget exceeded for ${task}`, 'GRAPH_BUDGET')
  const directory = taskDirectory(repo, task, true)
  publishPrivate(path.join(directory, recordName(seq)), bytes, `Concurrent graph write for ${task} at ${seq}`)
  return record
}

function options(args, required, optional = []) {
  const result = Object.create(null)
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index].startsWith('--') ? args[index].slice(2) : ''
    const value = args[index + 1]
    requireThat((required.includes(key) || optional.includes(key)) && !Object.hasOwn(result, key) && text(value, 8192) && !value.startsWith('--'),
      `Invalid option: ${args[index]}`)
    result[key] = value
  }
  requireThat(required.every(key => Object.hasOwn(result, key)), `Required options: ${required.map(key => `--${key}`).join(' ')}`)
  return result
}

async function inputJSON(filename) {
  if (filename !== '-') return parseJSON(readBounded(path.resolve(filename), MiB), filename)
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    requireThat(bytes <= MiB, 'Graph input exceeds 1 MiB', 'GRAPH_BUDGET')
    chunks.push(chunk)
  }
  return parseJSON(Buffer.concat(chunks, bytes), 'stdin')
}

function requireBound(repo, state) {
  requireThat(sameWorktree(repo.worktree, state.worktree), 'Task belongs to another worktree identity', 'GRAPH_WORKTREE_MISMATCH')
}

function uncompletedStart(state) {
  const completed = new Set(state.records.filter(record => record.type === 'implementation').map(record => record.start))
  return state.records.findLast(record => record.type === 'implementation-start' && !completed.has(record.seq))
}

function implementationProcessPresent(pid) {
  try { process.kill(pid, 0); return true } catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code === 'EPERM') return true
    throw error
  }
}

function assignmentMarker(repo) {
  return path.join(repo.worktree.gitDir.path, 'oc-graph-engineering-task')
}

function requireAssignment(repo, task, state) {
  requireBound(repo, state)
  requireThat(state.assignedAt && privateFile(assignmentMarker(repo), 128).toString('utf8') === `${task}\n`,
    'Assign a dedicated linked worktree before implementing', 'GRAPH_IMPLEMENTATION_WORKTREE')
}

function requireUnusedCheckout(repo) {
  requireThat(!git(repo.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']),
    'Implementation requires a clean worktree index and files', 'GRAPH_IMPLEMENTATION_SCOPE')
}

async function approvedCapture(repo, state, plan, files) {
  requireUnusedCheckout(repo)
  const capture = await captureGraphSource(repo.root, plan.base, plan.inputPaths)
  requireThat(sourceMatches(plan, capture) && liveWorktree(repo, state.worktree), 'Plan or worktree changed since approval', 'GRAPH_PLAN_STALE')
  requireUnusedCheckout(repo)
  requireApprovedFiles(capture, files)
  return capture
}

function requireImplementationChanges(repo, before, after, files, edits) {
  const changed = new Map(edits.map(edit => [edit.path, edit.after]))
  requireThat(after.snapshot.head === before.snapshot.head && after.changes.removed.length === 0 &&
    after.changes.files.length === changed.size && after.changes.files.every(file => changed.has(file)) &&
    !git(repo.root, ['diff', '--cached', '--no-ext-diff', '--name-only', '-z', before.snapshot.head, '--']),
  'Working tree contains changes beyond the approved edits', 'GRAPH_IMPLEMENTATION_SCOPE')
  requireApprovedFiles(after, files.map(file => ({ ...file, sha256: changed.get(file.path) ?? file.sha256 })))
  for (const [file, expected] of [...before.manifest, ...Object.entries(before.snapshot.extra)]) {
    if (changed.has(file)) continue
    const actual = after.manifest.get(file) ?? after.snapshot.extra[file]
    requireThat(actual?.sha256 === expected?.sha256 && actual?.mode === expected?.mode,
      `Unapproved source changed: ${file}`, 'GRAPH_IMPLEMENTATION_SCOPE')
  }
}

async function assignWorktree(repo, task, args) {
  const { worktree: target } = options(args, ['worktree'])
  const state = existingTask(repo, task)
  requireBound(repo, state)
  requireThat(!uncompletedStart(state), 'The task has an unfinished implementation', 'GRAPH_IMPLEMENTATION_RUNNING')
  const root = realpathSync(path.resolve(target))
  const assigned = repositoryAt(root)
  requireThat(assigned.root === root && assigned.common === repo.common &&
    isWithin(path.join(repo.common, 'worktrees'), assigned.worktree.gitDir.path) &&
    !isWithin(repo.root, root) && !isWithin(root, repo.root),
  'Use a separate linked worktree from this repository', 'GRAPH_IMPLEMENTATION_WORKTREE')
  requireUnusedCheckout(assigned)
  const marker = assignmentMarker(assigned)
  if (!statIfPresent(marker)) publishPrivate(marker, Buffer.from(`${task}\n`), 'Worktree was reserved concurrently')
  requireThat(privateFile(marker, 128).toString('utf8') === `${task}\n`, 'Worktree is reserved for another graph task', 'GRAPH_IMPLEMENTATION_WORKTREE')
  const data = { revision: state.requirement.seq, worktree: assigned.worktree }
  validateImplementationRecord('assignment', data, state)
  const record = append(repo, task, state, 'assignment', data)
  return { task, revision: record.revision, assignment: record.seq, worktree: record.worktree }
}

function approvalFor(state, plan) {
  return plan && state.records.findLast(record => record.type === 'approval' && record.plan === plan.seq)
}

function startFor(state, approval) {
  return approval && state.records.find(record => record.type === 'implementation-start' && record.approval === approval.seq)
}

function implementationChecks(requirement) {
  return [...new Set(requirement.criteria.flatMap(criterion => criterion.checks.filter(check => isImplementationCheck(check.id)).map(check => check.id)))].sort()
}

async function approveImplementation(repo, task, args) {
  const { plan: number, input } = options(args, ['plan', 'input'])
  requireThat(/^[1-9]\d{0,2}$/.test(number) && sequence(Number(number)), 'Invalid plan sequence')
  const data = await inputJSON(input)
  requireThat(fields(data, ['source', 'paths']) && fields(data.source, ['kind', 'ref']) &&
    ['manual', 'omp'].includes(data.source.kind) && text(data.source.ref, 4096) && editablePaths(data.paths), 'Invalid implementation approval')
  const state = existingTask(repo, task), plan = currentPlan(state)
  requireAssignment(repo, task, state)
  requireThat(plan?.seq === Number(number) && !plan.snapshot.workspace.dirty && plan.base === plan.snapshot.head && !plan.changes.files.length,
    'Approve a current clean plan based on the assigned HEAD', 'GRAPH_PLAN_STALE')
  requireThat(!approvalFor(state, plan) && !uncompletedStart(state), 'This plan is already approved or an implementation is unfinished', 'GRAPH_IMPLEMENTATION_RUNNING')
  requireThat(state.requirement.questions.length === 0 && state.requirement.criteria.length > 0 &&
    state.requirement.criteria.every(item => item.checks.length > 0) && implementationChecks(state.requirement).length > 0,
    'Implementation requires settled criteria and at least one isolated CI or local-app-gate check', 'GRAPH_IMPLEMENTATION_SCOPE')
  const files = await editableSources(repo.root, data.paths)
  await approvedCapture(repo, state, plan, files)
  requireThat(existingTask(repo, task).records.length === state.records.length, 'Task changed during approval', 'GRAPH_RECORD_CONFLICT')
  const record = append(repo, task, state, 'approval', { revision: plan.revision, plan: plan.seq, ...data })
  return { task, revision: record.revision, plan: record.plan, approval: record.seq, paths: record.paths }
}

function registerRequirement(repo, task, input, state) {
  const data = validateRequirement(input)
  if (state.worktree) requireBound(repo, state)
  requireThat(data.parent === (state.requirement?.seq ?? null), `Expected parent ${state.requirement?.seq ?? 'null'} for ${task}`, 'GRAPH_REQUIREMENT_CONFLICT')
  const behaviors = data.criteria.some(item => item.behavior !== null) ? new Set(readBehaviors(repo.root).map(item => item.id)) : new Set()
  for (const item of data.criteria) {
    requireThat(item.behavior === null || behaviors.has(item.behavior), `Unknown behavior: ${item.behavior}`)
    for (const filename of item.paths) requireThat(repoFile(repo.root, filename), `Requirement path does not exist: ${filename}`)
  }
  const record = append(repo, task, state, 'requirement', state.worktree ? data : { ...data, worktree: repo.worktree })
  return { task, revision: record.seq, requirement: record }
}

async function intake(repo, task, args) {
  const data = await inputJSON(options(args, ['input']).input)
  requireThat(data?.source?.kind !== 'technology-review', 'Use technology-intake to register a report candidate')
  return registerRequirement(repo, task, data, readTask(repo, task))
}

async function technologyReview(repo, args) {
  const output = path.resolve(options(args, ['out']).out)
  requireThat(path.extname(output) === '.json' && !statIfPresent(output), 'Technology review requires a new JSON output file')
  const report = await collectTechnologyReview(repo.root)
  const bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`)
  requireThat(bytes.length <= MiB, 'Technology review report exceeds 1 MiB', 'GRAPH_BUDGET')
  publishPrivate(output, bytes, `Technology report already exists: ${output}`)
  return { output, sha256: sha256(bytes), period: report.period, head: report.head, status: report.status,
    components: report.components.length, candidates: report.candidates.length,
    incomplete: [...report.errors, ...report.components.filter(item => item.error).map(item => `${item.ecosystem}/${item.name}: ${item.error}`),
      ...Object.entries(report.audits).filter(([, audit]) => audit.error).map(([name, audit]) => `${name} audit: ${audit.error}`)] }
}

function technologyIntake(repo, task, args) {
  const { requirement, assertInputs } = technologyRequirement(repo.root, task, options(args, ['input']).input)
  const state = readTask(repo, task)
  if (state.requirement) {
    requireBound(repo, state)
    requireThat(state.records.some(record => record.type === 'requirement' && record.source.review?.candidate.id === task),
      `Task ID is already in use: ${task}`, 'GRAPH_REQUIREMENT_CONFLICT')
    return { task, revision: state.requirement.seq, requirement: state.requirement, reused: true }
  }
  assertInputs()
  return { ...registerRequirement(repo, task, requirement, state), reused: false }
}

function existingTask(repo, task) {
  const state = readTask(repo, task)
  requireThat(state.requirement, `Task does not exist: ${task}`, 'GRAPH_TASK_NOT_FOUND')
  return state
}

function currentPlan(state) {
  return state.records.findLast(record => record.type === 'plan' && record.seq > state.assignedAt && record.revision === state.requirement.seq)
}

function planWorktree(state, plan) {
  return state.records.findLast(record => record.type === 'assignment' && record.seq < plan.seq)?.worktree ?? state.records[0].worktree
}

async function planSnapshot(repo, state, plan) {
  const worktree = planWorktree(state, plan)
  if (!liveWorktree(repo, worktree)) return { ...plan.snapshot, live: false }
  const capture = await captureGraphSource(worktree.root, plan.base, plan.inputPaths)
  if (!liveWorktree(repo, worktree)) return { ...plan.snapshot, live: false }
  return { ...plan.snapshot, live: true, currentKey: capture.snapshot.key, matches: sourceMatches(plan, capture) }
}

function taskGraph(task, state, plan) {
  const target = projectTask(graph(), task, state.records)
  if (plan) {
    target.merge(plan.graph)
    target.node(`snapshot:${plan.snapshot.key}`, { head: plan.snapshot.head, sourceDigest: plan.snapshot.sourceDigest })
  }
  return target.sorted()
}

async function publishPlan(repo, task, state, base, guard) {
  requireBound(repo, state)
  const { requirementCi, ...data } = await buildImpact(repo.root, base, state.requirement, guard)
  requireThat(liveWorktree(repo, state.worktree), 'Task worktree changed while planning', 'GRAPH_WORKTREE_MISMATCH')
  const fresh = existingTask(repo, task)
  requireThat(fresh.requirement.seq === state.requirement.seq && fresh.records.length === state.records.length,
    'Task changed while planning; rerun impact', 'GRAPH_RECORD_CONFLICT')
  const projected = taskGraph(task, state, data)
  return { plan: append(repo, task, state, 'plan', { revision: state.requirement.seq, ...data }), projected, requirementCi }
}

async function impact(repo, task, args) {
  const { base } = options(args, [], ['base'])
  const { plan, projected, requirementCi } = await publishPlan(repo, task, existingTask(repo, task), base)
  return { task, revision: plan.revision, plan: plan.seq, snapshot: plan.snapshot, changes: plan.impacts,
    ci: plan.ci, requirementCi, gaps: plan.gaps, ...projected }
}

function planRequirement(state, plan, check) {
  const requirement = plan?.type === 'plan' ? state.records[plan.revision - 1] : null
  requireThat(requirement?.type === 'requirement' && requirement.criteria.some(item => item.checks.some(item => item.id === check)),
    `Check ${check} is absent from the recorded plan's requirement`, 'GRAPH_CHECK_NOT_APPLICABLE')
  return requirement
}

function validateEvidence(data, state, task) {
  requireThat(fields(data, ['task', 'revision', 'plan', 'snapshotKey', 'check', 'origin', 'status', 'startedAt', 'finishedAt', 'artifacts', 'facts']) &&
    data.task === task && sequence(data.plan) && sequence(data.revision) && Object.hasOwn(checks, data.check) &&
    ['executed', 'imported', 'observed'].includes(data.origin) && ['passed', 'failed', 'incomplete'].includes(data.status) &&
    timestamp(data.startedAt) && timestamp(data.finishedAt) && Date.parse(data.startedAt) <= Date.parse(data.finishedAt) && object(data.facts) &&
    Array.isArray(data.artifacts) && data.artifacts.length <= 259 && new Set(data.artifacts.map(item => item?.path)).size === data.artifacts.length &&
    data.artifacts.every(item => fields(item, ['path', 'sha256']) && absolute(item.path) && digestId.test(item.sha256)),
  `Invalid evidence for ${task}`, 'GRAPH_EVIDENCE_INVALID')
  const plan = state.records[data.plan - 1]
  const requirement = planRequirement(state, plan, data.check)
  requireThat(requirement.seq === data.revision && plan.snapshot.key === data.snapshotKey &&
    (data.origin === 'executed') === isExecutable(data.check), 'Evidence and plan identity mismatch', 'GRAPH_EVIDENCE_INVALID')
  return plan
}

function appendEvidence(repo, task, data) {
  const hashes = canonicalJSON(data.artifacts.map(item => item.sha256).sort())
  for (let attempt = 0; ; attempt++) {
    const state = existingTask(repo, task)
    validateEvidence(data, state, task)
    const duplicate = data.artifacts.length && state.records.find(record => record.type === 'evidence' && record.plan === data.plan &&
      record.check === data.check && canonicalJSON(record.artifacts.map(item => item.sha256).sort()) === hashes)
    if (duplicate) return duplicate
    try { return append(repo, task, state, 'evidence', data) } catch (error) {
      if (attempt || error.code !== 'GRAPH_RECORD_CONFLICT') throw error
    }
  }
}

function evidenceResponse(task, record, resultPath) {
  return { task, revision: record.revision, plan: record.plan, evidence: record.seq, status: record.status,
    ...(resultPath ? { result: resultPath } : {}), artifacts: record.artifacts, facts: record.facts }
}

async function verify(repo, task, args) {
  const { check, out, 'allow-full': fullReason } = options(args, ['check', 'out'], ['allow-full'])
  return verifyCheck(repo, task, check, out, fullReason)
}

function outputLocation(repo, out) {
  const requested = path.resolve(out)
  const output = path.join(realpathSync(path.dirname(requested)), path.basename(requested))
  requireThat(absolute(output) && !isWithin(repo.root, output), 'Output directory must be outside the task worktree')
  return output
}

async function requireCurrentSnapshot(repo, task, state, plan) {
  const snapshot = await planSnapshot(repo, state, plan)
  requireThat(snapshot.matches && currentPlan(existingTask(repo, task))?.seq === plan.seq, 'Plan is stale; rerun impact', 'GRAPH_PLAN_STALE')
  return snapshot
}

async function verifyCheck(repo, task, check, out, fullReason, expectedPlan, isolated = false, signal) {
  requireThat(isExecutable(check), `Check ${check} requires observed evidence`, 'GRAPH_CHECK_NOT_APPLICABLE')
  requireThat(!fullReason || check === 'ci-js' || check === 'ci-rust', '--allow-full applies only to CI checks')
  const state = existingTask(repo, task)
  requireBound(repo, state)
  const plan = currentPlan(state)
  requireThat(plan, 'Run impact for the current requirement before verify', 'GRAPH_PLAN_REQUIRED')
  requireThat(expectedPlan === undefined || plan.seq === expectedPlan, 'Plan is stale; rerun impact', 'GRAPH_PLAN_STALE')
  const requirement = planRequirement(state, plan, check)
  const scope = checkScope(plan, check, fullReason, requirement)
  await requireCurrentSnapshot(repo, task, state, plan)
  signal?.throwIfAborted()
  const output = outputLocation(repo, out)
  const command = checkCommand(repo.root, check, output, scope)
  requireThat(lstatSync(command[0]).isFile(), `Missing check entry: ${command[0]}`)
  mkdirSync(output, { mode: 0o700 })
  privateDirectory(output, false)
  const invocation = checkInvocation(command, output, isolated)
  console.error(JSON.stringify({ task, plan: plan.seq, check, cwd: repo.root, command: invocation, ...(fullReason ? { fullReason } : {}) }))
  const execution = await runCheck(repo.root, check, invocation, output, fullReason, isolated)
  const observation = interpretedCheck(output, execution, scope)
  try {
    requireThat((await planSnapshot(repo, state, plan)).matches, 'Source snapshot changed during verification', 'GRAPH_SOURCE_CHANGED')
  } catch (error) {
    observation.status = 'incomplete'
    observation.facts.snapshotError = diagnostic(error)
  }
  const data = { task, revision: plan.revision, plan: plan.seq, snapshotKey: plan.snapshot.key, check, origin: 'executed',
    startedAt: execution.startedAt, finishedAt: execution.finishedAt, ...observation }
  const resultPath = path.join(output, 'graph-result.json')
  const bytes = Buffer.from(`${canonicalJSON({ schema: 1, worktree: state.worktree, evidence: data })}\n`)
  requireThat(bytes.length <= MiB, `Graph result exceeds 1 MiB: ${output}`, 'GRAPH_BUDGET')
  publishPrivate(resultPath, bytes, `Result already exists: ${resultPath}`)
  try { return evidenceResponse(task, appendEvidence(repo, task, data), resultPath) } catch (error) {
    console.error(`Graph result preserved: ${resultPath}`)
    throw error
  }
}

function validStream(stream) {
  return fields(stream, ['bytes', 'kept', 'truncated']) && Number.isSafeInteger(stream.bytes) && stream.bytes >= 0 &&
    stream.kept === Math.min(stream.bytes, 256 * 1024) && stream.truncated === (stream.bytes > stream.kept)
}

function restoreResult(repo, task, filename) {
  requireThat(absolute(filename) && path.basename(filename) === 'graph-result.json', 'Use the absolute path to graph-result.json')
  const state = existingTask(repo, task)
  const result = parseJSON(privateFile(filename, MiB), filename)
  const data = result?.evidence, plan = validateEvidence(data, state, task)
  const worktree = planWorktree(state, plan)
  requireBound(repo, { worktree })
  const output = path.dirname(filename)
  requireThat(!isWithin(repo.root, output) && privateDirectory(output, false), 'Result must be in a private directory outside the task worktree')
  requireThat(fields(result, ['schema', 'worktree', 'evidence']) && result.schema === 1 && validIdentity(result.worktree) &&
    sameWorktree(worktree, result.worktree) && data.origin === 'executed', 'Invalid executed result or worktree mismatch')
  const rawPath = path.join(output, 'execution.json')
  const execution = parseJSON(privateFile(rawPath, MiB), rawPath)
  const requirement = planRequirement(state, plan, data.check)
  const scope = checkScope(plan, data.check, execution?.fullReason, requirement)
  requireThat(fields(execution, ['schema', 'check', 'command', 'startedAt', 'finishedAt', 'exitCode', 'signal', 'interruption', 'error', 'forced', 'groupDrained', 'fullReason', 'stdout', 'stderr']) &&
    execution.schema === 1 && execution.check === data.check && execution.startedAt === data.startedAt && execution.finishedAt === data.finishedAt &&
    canonicalJSON(execution.command) === canonicalJSON(checkInvocation(checkCommand(repo.root, data.check, output, scope), output,
      execution.command?.[0] === '/usr/bin/sandbox-exec' && isImplementationCheck(data.check))) &&
    (execution.exitCode === null || Number.isInteger(execution.exitCode) && execution.exitCode >= 0 && execution.exitCode <= 255) &&
    ['signal', 'interruption', 'error', 'fullReason'].every(key => execution[key] === null || text(execution[key], 8192)) &&
    typeof execution.forced === 'boolean' && typeof execution.groupDrained === 'boolean' && validStream(execution.stdout) && validStream(execution.stderr),
  'Execution receipt conflicts with the graph result')
  const observation = interpretedCheck(output, execution, scope)
  if (Object.hasOwn(data.facts, 'snapshotError')) {
    requireThat(text(data.facts.snapshotError, 4096), 'Invalid snapshot diagnostic')
    observation.facts.snapshotError = data.facts.snapshotError
    observation.status = 'incomplete'
  }
  requireThat(canonicalJSON(observation) === canonicalJSON({ facts: data.facts, artifacts: data.artifacts, status: data.status }),
    'Graph result or original evidence has changed', 'GRAPH_EVIDENCE_MISMATCH')
  return evidenceResponse(task, appendEvidence(repo, task, data), filename)
}

async function recordObservation(repo, task, args) {
  if (args.includes('--result')) return restoreResult(repo, task, options(args, ['result']).result)
  const options_ = options(args, ['plan', 'check', 'input'])
  requireThat(/^[1-9]\d{0,2}$/.test(options_.plan) && sequence(Number(options_.plan)), 'Invalid plan sequence')
  const state = existingTask(repo, task), plan = state.records[Number(options_.plan) - 1], check = options_.check
  planRequirement(state, plan, check)
  const worktree = planWorktree(state, plan)
  if (check !== 'worktree-closeout') requireBound(repo, { worktree })
  const result = interpretImport(check, await inputJSON(options_.input), {
    repo, task, plan: plan.seq, worktree, snapshot: plan.snapshot,
  })
  return evidenceResponse(task, appendEvidence(repo, task, { task, revision: plan.revision, plan: plan.seq,
    snapshotKey: plan.snapshot.key, check, ...result }))
}

async function incident(repo, task, args) {
  const data = await inputJSON(options(args, ['input']).input)
  const state = existingTask(repo, task)
  requireBound(repo, state)
  validateIncident(data, state)
  const record = append(repo, task, state, 'incident', data)
  return { task, incident: record.seq, revision: record.revision, plan: record.plan }
}

async function resolveIncident(repo, task, args) {
  const [number, ...rest] = args
  requireThat(/^[1-9]\d{0,2}$/.test(number), 'Expected incident sequence')
  const input = await inputJSON(options(rest, ['input']).input)
  requireThat(fields(input, ['cause', 'source', 'fixPaths', 'verification']), 'Invalid resolution fields')
  const data = { incident: Number(number), ...input }, state = existingTask(repo, task)
  requireBound(repo, state)
  const plan = currentPlan(state)
  validateResolution(data, state, plan)
  const file = repoFile(repo.root, data.source.path)
  requireThat(file && data.source.line <= readBounded(file.filename, MiB).toString('utf8').split('\n').length, 'Resolution source line does not exist')
  for (const file of data.fixPaths) requireThat(repoFile(repo.root, file) || plan.changes.removed.includes(file), `Unknown fix path: ${file}`)
  requireThat((await planSnapshot(repo, state, plan)).matches, 'Resolution requires the current source snapshot', 'GRAPH_PLAN_STALE')
  const record = append(repo, task, state, 'resolution', data)
  return { task, incident: record.incident, resolution: record.seq, verification: record.verification }
}

function missingArtifacts(deliveries) {
  const gaps = []
  for (const delivery of deliveries) for (const artifact of delivery.artifacts) {
    try {
      if (statIfPresent(artifact.path)?.isFile() && realpathSync(artifact.path) === artifact.path) continue
    } catch (error) {
      if (!['EACCES', 'EPERM', 'ENOTDIR', 'ENOENT'].includes(error.code)) throw error
    }
    gaps.push({ code: 'MISSING_ARTIFACT', evidence: delivery.seq, ...artifact })
  }
  return gaps
}

function projectTasks(repo) {
  const tasks = [], directory = tasksDirectory(repo)
  if (directory) {
    const handle = opendirSync(directory)
    try {
      for (let entry; (entry = handle.readSync());) {
        requireThat(taskId.test(entry.name) && entry.isDirectory(), 'Unsafe entry in private tasks directory', 'GRAPH_STORE_INVALID')
        requireThat(tasks.length < 64, 'Project lookup exceeds 64 tasks. Use query <task> for a narrower lookup.', 'GRAPH_BUDGET')
        tasks.push(entry.name)
      }
    } finally { handle.closeSync() }
  }
  return tasks.sort()
}

function queryBehavior(repo, args) {
  requireThat(args.length === 1 && text(args[0], 64) && behaviorId.test(args[0]), 'Expected query --behavior <id>')
  const behavior = args[0], incidents = [], tasks = projectTasks(repo)
  let remaining = maxTotal
  for (const task of tasks) {
    const state = readTask(repo, task, remaining)
    remaining -= state.bytes
    incidents.push(...behaviorLessons(task, state.records, behavior))
  }
  return { behavior, incidents, tasksRead: tasks.length }
}

async function progress(repo, state, plan) {
  const snapshot = plan ? await planSnapshot(repo, state, plan) : liveWorktree(repo, state.worktree) ? null : { live: false }
  const latest = latestEvidence(state.records, plan)
  const criteria = evaluateCriteria(state.requirement, plan, latest, snapshot)
  return { snapshot, latest, criteria, status: taskStatus(state.requirement, criteria, snapshot) }
}

function implementationHistory(state) {
  const starts = new Map(state.records.filter(record => record.type === 'implementation-start').map(record => [record.approval, record]))
  const outcomes = new Map(state.records.filter(record => record.type === 'implementation').map(record => [record.start, record]))
  return state.records.filter(record => record.type === 'approval').map(record => {
    const start = starts.get(record.seq), outcome = outcomes.get(start?.seq)
    return { ...record, worktree: planWorktree(state, state.records[record.plan - 1]),
      status: outcome?.status ?? (start ? implementationProcessPresent(start.pid) ? 'running' : 'interrupted'
        : record.plan === currentPlan(state)?.seq ? 'approved' : 'superseded'),
      start: start?.seq ?? null, output: start?.output ?? null, outcome: outcome ?? null }
  })
}

async function query(repo, task, args) {
  options(args, [])
  const state = existingTask(repo, task)
  const plan = currentPlan(state)
  const { snapshot, latest, criteria, status } = await progress(repo, state, plan)
  const deliveries = deliveryHistory(state.records, latest, snapshot)
  return {
    task, worktree: state.worktree, revision: state.requirement.seq,
    requirements: state.records.filter(record => record.type === 'requirement'),
    plan: plan?.seq ?? null, snapshot, status,
    criteria, deliveries, incidents: incidentHistory(state.records),
    implementations: implementationHistory(state),
    gaps: [...(plan?.gaps ?? []), ...missingArtifacts(deliveries)], ...taskGraph(task, state, plan),
  }
}

function graphError(error) {
  const code = typeof error.code === 'string' && error.code.startsWith('GRAPH_') ? error.code : 'GRAPH_READ_FAILED'
  const message = diagnostic(error)
  console.error(`${code}: ${message}`)
  return { code, message }
}

function handoff(task, state, plan, { snapshot, criteria, status }) {
  const { questions } = state.requirement
  const openIncidents = incidentHistory(state.records).filter(item => item.status === 'open').map(item => item.seq)
  const approval = approvalFor(state, plan), start = startFor(state, approval), active = uncompletedStart(state)
  const outcome = plan && state.records.findLast(record => record.type === 'implementation' &&
    (record.plan === plan.seq || record.start === start?.seq))
  let next
  if (status === 'archived') next = 'archived'
  else if (active) next = implementationProcessPresent(active.pid) ? 'implementation-running' : 'recover-implementation'
  else if (!plan || status === 'stale') next = 'impact'
  else if (questions.length) next = 'clarify'
  else if (approval && !start) next = 'implement'
  else if (outcome?.status === 'held' || outcome?.status === 'incomplete') next = 'review-implementation'
  else if (status === 'failed') next = 'fix'
  else if (!criteria.length || criteria.some(item => !item.checks.length)) next = 'define-acceptance'
  else if (criteria.some(item => !item.implementation?.available)) next = 'link-implementation'
  else if (criteria.some(item => item.checks.some(check => isExecutable(check.id) && check.status !== 'verified'))) next = 'verify'
  else if (status !== 'verified') next = 'record'
  else next = openIncidents.length ? 'resolve' : 'done'
  return {
    task, worktree: state.worktree.root, revision: state.requirement.seq, plan: plan?.seq ?? null,
    snapshotKey: snapshot?.key ?? null, status, next, questions, openIncidents, gapCount: plan?.gaps.length ?? 0,
    approval: approval?.seq ?? null, implementation: active?.seq ?? outcome?.start ?? start?.seq ?? null,
    criteria: criteria.map(({ id, status, implementation, checks }) => ({ id, status,
      implementation: implementation?.available ?? false, checks })),
  }
}

async function listHandoffs(repo, args) {
  const { out } = options(args, [], ['out'])
  const output = out === undefined ? null : outputLocation(repo, out)
  requireThat(!output || path.extname(output) === '.html' && !statIfPresent(output), 'Handoffs require a new HTML output file')
  const tasks = []
  let remaining = maxTotal, exitCode = 0
  for (const task of projectTasks(repo)) {
    const state = readTask(repo, task, remaining)
    remaining -= state.bytes
    requireThat(state.requirement, `Task does not exist: ${task}`, 'GRAPH_TASK_NOT_FOUND')
    const plan = currentPlan(state), directory = taskDirectory(repo, task)
    const entry = { task, worktree: state.worktree.root, revision: state.requirement.seq, plan: plan?.seq ?? null,
      planFile: plan ? path.join(directory, recordName(plan.seq)) : null }
    try {
      const current = await progress(repo, state, plan)
      const evidence = deliveryHistory(state.records, current.latest, current.snapshot)
      const missing = new Set(missingArtifacts(evidence).map(item => item.path))
      const { questions, ...decision } = handoff(task, state, plan, current)
      tasks.push({ ...entry, ...decision, questionCount: questions.length, evidence: evidence.map(({ seq, check, status, current, observedAt, artifacts }) => ({
        seq, check, status, current, observedAt, file: path.join(directory, recordName(seq)),
        artifacts: artifacts.map(({ path }) => ({ path, available: !missing.has(path) })),
      })) })
    } catch (error) {
      exitCode = 2
      tasks.push({ ...entry, status: 'error', error: graphError(error) })
    }
  }
  const result = { mode: 'handoffs', worktree: repo.root, generatedAt: new Date().toISOString(), total: tasks.length, tasks }
  if (output) {
    const bytes = Buffer.from(renderHandoffs(result))
    requireThat(bytes.length <= 8 * MiB, 'Handoff view exceeds 8 MiB', 'GRAPH_BUDGET')
    publishPrivate(output, bytes, `Handoff view already exists: ${output}`)
    Object.assign(result, { output, sha256: sha256(bytes) })
  }
  return { result, exitCode }
}

async function refreshPlan(repo, task, state) {
  const previous = state.records.findLast(record => record.type === 'plan' && record.seq > state.assignedAt)
  const base = previous && previous.base !== previous.snapshot.head ? previous.base : undefined
  return (await publishPlan(repo, task, state, base)).plan
}

async function runProject(repo) {
  const tasks = []
  let remaining = maxTotal, exitCode = 0
  for (const task of projectTasks(repo)) {
    const state = readTask(repo, task, remaining)
    remaining -= state.bytes
    requireThat(state.requirement, `Task does not exist: ${task}`, 'GRAPH_TASK_NOT_FOUND')
    let plan = currentPlan(state)
    try {
      let current = await progress(repo, state, plan), planning = 'reused'
      if (current.status === 'archived') planning = 'archived'
      else if (!sameWorktree(repo.worktree, state.worktree)) planning = 'other-worktree'
      else if ((!plan || current.status === 'stale') && !uncompletedStart(state)) {
        planning = plan ? 'refreshed' : 'created'
        plan = await refreshPlan(repo, task, state)
        current = await progress(repo, state, plan)
      }
      tasks.push({ ...handoff(task, state, plan, current), planning })
    } catch (error) {
      exitCode = 2
      tasks.push({ task, worktree: state.worktree.root, revision: state.requirement.seq, plan: plan?.seq ?? null,
        status: 'error', error: graphError(error) })
    }
  }
  return { result: { mode: 'project', worktree: repo.root, tasks }, exitCode }
}

async function runVerification(repo, task, args) {
  const { plan: number, out, 'allow-full': fullReason } = options(args, ['plan', 'out'], ['allow-full'])
  requireThat(/^[1-9]\d{0,2}$/.test(number) && sequence(Number(number)), 'Invalid plan sequence')
  const state = existingTask(repo, task)
  requireBound(repo, state)
  const plan = currentPlan(state)
  requireThat(plan?.seq === Number(number), 'Plan is stale; rerun impact', 'GRAPH_PLAN_STALE')
  const snapshot = await requireCurrentSnapshot(repo, task, state, plan)
  const latest = latestEvidence(state.records, plan), criteria = evaluateCriteria(state.requirement, plan, latest, snapshot)
  const byCheck = new Map()
  for (const item of criteria) for (const check of item.checks) {
    const action = check.status === 'verified' ? 'reused' : isExecutable(check.id) ? 'verify' : 'awaiting-observation'
    if (!byCheck.has(check.id) || action !== 'reused') byCheck.set(check.id, { check: check.id, action, evidence: check.evidence })
  }
  const checks = [...byCheck.values()], pending = checks.filter(check => check.action === 'verify')
  const reasonFor = id => id === 'ci-js' || id === 'ci-rust' ? fullReason : undefined
  for (const { check } of pending) checkScope(plan, check, reasonFor(check), state.requirement)
  const output = outputLocation(repo, out)
  if (pending.length) {
    mkdirSync(output, { mode: 0o700 })
    privateDirectory(output, false)
  } else requireThat(!statIfPresent(output), `Output directory already exists: ${output}`)

  const result = { mode: 'checks', task, revision: plan.revision, plan: plan.seq, output: pending.length ? output : null, checks }
  let exitCode = 0
  try {
    for (const entry of pending) {
      const { check } = entry
      const evidence = await verifyCheck(repo, task, check, path.join(output, check), reasonFor(check), plan.seq)
      Object.assign(entry, { action: 'executed', evidence: evidence.evidence, status: evidence.status, result: evidence.result })
      if (evidence.status !== 'passed') exitCode = 1
      const stopped = evidence.facts.snapshotError ?? evidence.facts.process?.interruption ??
        (evidence.facts.process?.groupDrained === false ? 'undrained-process-group' : null)
      if (stopped) {
        result.stopped = { check, reason: stopped }
        break
      }
    }
    const fresh = existingTask(repo, task), freshPlan = currentPlan(fresh)
    const current = await progress(repo, fresh, freshPlan)
    result.handoff = handoff(task, fresh, freshPlan, current)
    if (freshPlan?.seq !== plan.seq || current.snapshot?.matches !== true) {
      result.stopped ??= { reason: 'Plan or source snapshot changed during verification' }
      exitCode = 1
    } else if (current.criteria.some(item => item.checks.some(check => isExecutable(check.id) && check.status !== 'verified'))) {
      exitCode = 1
    }
  } catch (error) {
    result.error = graphError(error)
    exitCode = 2
  }
  return { result, exitCode }
}

async function executeImplementation(repo, task, number, out, omp) {
  const state = existingTask(repo, task), plan = currentPlan(state)
  requireAssignment(repo, task, state)
  const approval = approvalFor(state, plan)
  requireThat(approval?.seq === number, 'No approval for the current plan', 'GRAPH_IMPLEMENTATION_APPROVAL')
  requireThat(!uncompletedStart(state) && !startFor(state, approval), 'This approval has already been dispatched', 'GRAPH_IMPLEMENTATION_RUNNING')
  requireThat(process.platform === 'darwin', 'Isolated implementation verification requires macOS', 'GRAPH_IMPLEMENTATION_PLATFORM')
  const output = outputLocation(repo, out)
  const files = await editableSources(repo.root, approval.paths)
  await approvedCapture(repo, state, plan, files)
  mkdirSync(output, { mode: 0o700 })
  privateDirectory(output, false)
  const start = append(repo, task, state, 'implementation-start', { approval: number, output, pid: process.pid })
  const outcome = { start: start.seq, plan: null, status: 'incomplete', summary: '', edits: [], evidence: [] }
  let error
  const controller = new AbortController()
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => {
    controller.abort(Object.assign(new Error(`Implementation interrupted by ${signal}`), { code: 'GRAPH_IMPLEMENTATION_INTERRUPTED' }))
  }])
  for (const [signal, handler] of handlers) process.on(signal, handler)
  try {
    const { text, constraints, criteria } = state.requirement
    const proposal = await proposeImplementation(omp, repo.root, { task, revision: plan.revision, text, constraints, criteria, files }, output, controller.signal)
    controller.signal.throwIfAborted()
    outcome.summary = proposal.summary
    if (proposal.action === 'hold') outcome.status = 'held'
    else {
      const fresh = existingTask(repo, task)
      requireThat(fresh.records.length === start.seq && liveWorktree(repo, state.worktree),
        'Task or worktree changed during implementation', 'GRAPH_IMPLEMENTATION_STALE')
      const before = await approvedCapture(repo, fresh, plan, files)
      controller.signal.throwIfAborted()
      requireThat(existingTask(repo, task).records.length === start.seq, 'Task changed during implementation', 'GRAPH_IMPLEMENTATION_STALE')
      outcome.edits = applyImplementation(repo.root, files, proposal.edits)
      const { plan: revised } = await publishPlan(repo, task, fresh, plan.snapshot.head, {
        inputPaths: plan.inputPaths,
        inspect: after => requireImplementationChanges(repo, before, after, files, outcome.edits),
      })
      outcome.plan = revised.seq
      const scoped = implementationChecks(state.requirement)
      for (const check of scoped) checkScope(revised, check)
      for (const check of scoped) {
        const evidence = await verifyCheck(repo, task, check, path.join(output, check), undefined, revised.seq, true, controller.signal)
        outcome.evidence.push(evidence.evidence)
        controller.signal.throwIfAborted()
        requireThat(!evidence.facts.snapshotError && !evidence.facts.process?.interruption && evidence.facts.process?.groupDrained !== false,
          'Isolated verification did not complete', 'GRAPH_IMPLEMENTATION_VERIFY')
      }
      const checked = existingTask(repo, task)
      const current = await progress(repo, checked, revised)
      controller.signal.throwIfAborted()
      requireThat(currentPlan(checked)?.seq === revised.seq && current.snapshot?.matches === true,
        'Plan or source changed during implementation verification', 'GRAPH_IMPLEMENTATION_STALE')
      outcome.status = current.status
    }
  } catch (failure) {
    error = graphError(failure)
    outcome.edits = failure.appliedEdits ?? outcome.edits
    outcome.summary = error.message
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
  const receipt = path.join(output, 'implementation-result.json')
  publishPrivate(receipt, Buffer.from(`${canonicalJSON({ schema: 1, task, approval: number, worktree: state.worktree, ...outcome, error: error ?? null })}\n`),
    'Implementation result already exists')
  let record
  try { record = appendImplementation(repo, task, outcome) } catch (failure) {
    console.error(`Implementation result preserved: ${receipt}`)
    throw failure
  }
  return implementationResult(repo, task, start, record, receipt, error ?? null)
}

function appendImplementation(repo, task, outcome) {
  for (let attempt = 0; ; attempt++) {
    const fresh = existingTask(repo, task)
    validateImplementationRecord('implementation', outcome, fresh)
    try { return append(repo, task, fresh, 'implementation', outcome) } catch (error) {
      if (attempt || error.code !== 'GRAPH_RECORD_CONFLICT') throw error
    }
  }
}

async function implementationResult(repo, task, start, record, receipt, error) {
  const state = existingTask(repo, task), current = currentPlan(state)
  const result = { task, approval: start.approval, implementation: record, result: receipt, error,
    handoff: handoff(task, state, current, await progress(repo, state, current)) }
  return { result, exitCode: record.status === 'verified' ? 0 : 1 }
}

async function recoverImplementation(repo, task, args) {
  options(args, [])
  const state = existingTask(repo, task), start = uncompletedStart(state)
  requireAssignment(repo, task, state)
  requireThat(start && !implementationProcessPresent(start.pid), 'An interrupted implementation is required', 'GRAPH_IMPLEMENTATION_RUNNING')
  const receipt = path.join(start.output, 'implementation-result.json')
  requireThat(privateDirectory(start.output, false), 'Implementation output directory is missing')
  let outcome, error
  if (statIfPresent(receipt)) {
    const data = parseJSON(privateFile(receipt, MiB), receipt)
    requireThat(object(data), 'Invalid implementation result', 'GRAPH_EVIDENCE_INVALID')
    const { schema, task: recordedTask, approval, worktree, error: problem, ...fields } = data
    requireThat(schema === 1 && recordedTask === task && approval === start.approval && fields.start === start.seq &&
      validIdentity(worktree) && sameWorktree(worktree, state.worktree) &&
      (problem === null || text(problem?.code, 128) && text(problem?.message, 4096)),
    'Implementation result identity mismatch', 'GRAPH_EVIDENCE_INVALID')
    outcome = fields
    error = problem
  } else {
    error = { code: 'GRAPH_IMPLEMENTATION_INTERRUPTED', message: 'Implementation exited without a result. Inspect the checkout and retained output.' }
    outcome = { start: start.seq, plan: null, status: 'incomplete', summary: error.message, edits: [], evidence: [] }
    publishPrivate(receipt, Buffer.from(`${canonicalJSON({ schema: 1, task, approval: start.approval, worktree: state.worktree, ...outcome, error })}\n`),
      'Implementation result already exists')
  }
  return implementationResult(repo, task, start, appendImplementation(repo, task, outcome), receipt, error)
}

function implement(repo, task, args) {
  const { approval, out, omp } = options(args, ['approval', 'out', 'omp'])
  requireThat(/^[1-9]\d{0,2}$/.test(approval) && sequence(Number(approval)), 'Invalid approval sequence')
  return executeImplementation(repo, task, Number(approval), out, omp)
}

async function run(repo, task, args) {
  return task === undefined ? runProject(repo) : runVerification(repo, task, args)
}

async function nextBackgroundImplementation(repo) {
  let remaining = maxTotal
  for (const task of projectTasks(repo)) {
    const state = readTask(repo, task, remaining)
    remaining -= state.bytes
    const plan = currentPlan(state), approval = approvalFor(state, plan)
    if (!approval || startFor(state, approval) || uncompletedStart(state)) continue
    const snapshot = await planSnapshot(repo, state, plan)
    if (snapshot.matches) return { repo: repositoryAt(state.worktree.root), task, approval: approval.seq }
  }
}

async function runBackground(repo, args) {
  const { state: directory } = options(args, ['state'])
  requireThat(absolute(directory) && !isWithin(repo.root, directory) && privateDirectory(directory, false),
    'Background state must be a private absolute directory outside the worktree')
  const report = { schema: 1, mode: 'background', worktree: repo.root, startedAt: new Date().toISOString(), status: 'idle', tasks: [] }
  let exitCode = 0
  try {
    const configFile = path.join(directory, 'config.json')
    const config = validateBackgroundConfig(parseJSON(privateFile(configFile, 16 * 1024), configFile))
    const implementation = await nextBackgroundImplementation(repo)
    if (implementation) {
      const { repo: assigned, task, approval } = implementation
      const output = path.join(directory, `implementation-${randomUUID()}`)
      Object.assign(report, { status: 'running', decision: { action: 'implement', task, approval }, output })
      saveBackgroundReport(directory, report)
      const executed = await executeImplementation(assigned, task, approval, output, config.omp)
      const { implementation: outcome, result, error, handoff: next } = executed.result
      Object.assign(report, { status: outcome.status, implementation: outcome, result, error, handoff: next })
      return { result: report, exitCode: executed.exitCode }
    }
    const candidates = []
    let remaining = maxTotal
    for (const entry of config.tasks) {
      const { task, check, revision } = entry
      const state = readTask(repo, task, remaining)
      remaining -= state.bytes
      requireThat(state.requirement, `Task does not exist: ${task}`, 'GRAPH_TASK_NOT_FOUND')
      requireBound(repo, state)
      let plan = currentPlan(state), current = await progress(repo, state, plan), planning = 'reused'
      if (state.requirement.seq === revision && (!plan || current.status === 'stale')) {
        planning = plan ? 'refreshed' : 'created'
        plan = await refreshPlan(repo, task, state)
        current = await progress(repo, state, plan)
      }
      const summary = handoff(task, state, plan, current)
      const eligible = state.requirement.seq === revision && summary.next === 'verify' && current.snapshot?.matches === true &&
        !current.latest.has(check) && current.criteria.some(item => item.checks.some(item => item.id === check))
      report.tasks.push({ ...summary, planning, check, authorizedRevision: revision, eligible })
      if (eligible) candidates.push({ task, revision, plan: plan.seq, check })
    }

    if (candidates.length) {
      const decision = await chooseBackgroundCheck(config.omp, repo.root, candidates)
      report.decision = decision
      report.status = 'held'
      if (decision.action === 'verify') {
        const { task, plan: number, check } = decision
        const state = existingTask(repo, task), plan = currentPlan(state)
        requireBound(repo, state)
        requireThat(plan?.seq === number, 'Plan changed during background selection', 'GRAPH_PLAN_STALE')
        const latest = latestEvidence(state.records, plan).get(check)
        if (latest) {
          report.status = 'reused'
          report.evidence = latest.seq
        } else {
          const output = path.join(directory, `check-${randomUUID()}`)
          report.status = 'running'
          report.output = output
          saveBackgroundReport(directory, report)
          const result = await verifyCheck(repo, task, check, output, undefined, number)
          publishPrivate(path.join(output, 'background-decision.json'), Buffer.from(`${JSON.stringify({ decision, evidence: result.evidence })}\n`),
            'Background decision already exists')
          report.status = result.status
          report.evidence = result.evidence
          report.result = result.result
          const fresh = existingTask(repo, task), freshPlan = currentPlan(fresh)
          const current = await progress(repo, fresh, freshPlan)
          const criterion = current.criteria.find(item => item.checks.some(checkResult =>
            checkResult.id === check && checkResult.evidence === result.evidence && checkResult.status === 'failed'))
          if (criterion) {
            const { mismatches } = criterion.checks.find(item => item.id === check)
            const observed = mismatches.length ? `检查 ${check} 的实测值不符合条件：${canonicalJSON(mismatches)}` :
              `检查 ${check} 返回 ${result.status}，见原始回执。`
            const data = { revision: result.revision, plan: result.plan, criterion: criterion.id, behavior: criterion.behavior,
              evidence: result.evidence, source: { kind: 'omp', ref: result.result }, observed: observed.slice(0, 4096) }
            validateIncident(data, fresh)
            const event = append(repo, task, fresh, 'incident', data)
            fresh.records.push(event)
            report.incident = event.seq
          }
          report.handoff = handoff(task, fresh, freshPlan, current)
          const checked = current.criteria.flatMap(item => item.checks).filter(item => item.id === check)
          if (criterion) report.status = 'failed'
          else if (result.status === 'passed' && (freshPlan?.seq !== number || current.snapshot?.matches !== true ||
            !checked.length || checked.some(item => item.status !== 'verified'))) report.status = 'incomplete'
          if (report.status !== 'passed') exitCode = 1
        }
      }
    }
  } catch (error) {
    report.status = 'error'
    report.error = graphError(error)
    exitCode = 2
  } finally {
    report.finishedAt = new Date().toISOString()
    saveBackgroundReport(directory, report)
  }
  return { result: report, exitCode }
}

try {
  const [command, task, ...args] = process.argv.slice(2)
  const behaviorQuery = command === 'query' && task === '--behavior'
  requireThat(behaviorQuery || ['technology-review', 'background', 'handoffs'].includes(command) || command === 'run' && task === undefined || typeof task === 'string' && taskId.test(task),
    'Usage: node scripts/graph-engineering.mjs run | handoffs [--out FILE] | background --state DIR | technology-review --out FILE | <command> <task> [options]')
  const repo = repositoryAt(process.cwd())
  process.chdir(repo.root)
  let result
  switch (command) {
    case 'intake': result = await intake(repo, task, args); break
    case 'assign': result = await assignWorktree(repo, task, args); break
    case 'approve': result = await approveImplementation(repo, task, args); break
    case 'implement':
    case 'recover-implementation': {
      const executed = await (command === 'implement' ? implement(repo, task, args) : recoverImplementation(repo, task, args))
      result = executed.result
      process.exitCode = executed.exitCode
      break
    }
    case 'technology-review': {
      result = await technologyReview(repo, process.argv.slice(3))
      process.exitCode = result.status === 'complete' ? 0 : 1
      break
    }
    case 'technology-intake': result = technologyIntake(repo, task, args); break
    case 'background': {
      const backgroundResult = await runBackground(repo, process.argv.slice(3))
      result = backgroundResult.result
      process.exitCode = backgroundResult.exitCode
      break
    }
    case 'handoffs': {
      const report = await listHandoffs(repo, process.argv.slice(3))
      result = report.result
      process.exitCode = report.exitCode
      break
    }
    case 'impact': result = await impact(repo, task, args); break
    case 'verify': result = await verify(repo, task, args); break
    case 'run': {
      const runResult = await run(repo, task, args)
      result = runResult.result
      process.exitCode = runResult.exitCode
      break
    }
    case 'record': result = await recordObservation(repo, task, args); break
    case 'incident': result = await incident(repo, task, args); break
    case 'resolve': result = await resolveIncident(repo, task, args); break
    case 'query': result = behaviorQuery ? queryBehavior(repo, args) : await query(repo, task, args); break
    default: requireThat(false, `Unknown graph command: ${command}`)
  }
  console.log(JSON.stringify(result))
  if (command === 'verify' || command === 'record') process.exitCode = result.status === 'passed' ? 0 : 1
} catch (error) {
  console.log(JSON.stringify({ error: graphError(error).code }))
  process.exitCode = 2
}
