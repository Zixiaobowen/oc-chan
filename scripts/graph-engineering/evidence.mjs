import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { readBounded, sha256 } from '../rust-dependencies.mjs'
import { commitId, compare, digestId, fields, MiB, object, parseJSON, requireThat, statIfPresent, text, timestamp } from './contracts.mjs'
import { localAdapters } from './delivery-evidence.mjs'
import { githubAdapters } from './github-evidence.mjs'
import { hiddenScenarios } from './execution.mjs'

const logLimit = 256 * 1024
const sampleLimit = 8 * MiB
const menuOpen = 'topology-2D-context-menu-open'
const menuActions = 'topology-2D-context-menu-actions'
const menuKeys = ['outsideClick', 'escapeRestoresAgent', 'shiftF10', 'tabDismisses']
const collectorsSections = ['agents', 'events', 'schedules', 'system']
const collectorsRecovery = ['errorShown', 'recovered', 'lateRejectionIgnored']
const eventsRecovery = ['oldPageRetained', 'focusRetained', 'retrySucceeded']
const boardObservations = ['grouped', 'boundedStages', 'focusRestored', 'liveStage', 'fitsWindow']
const taskCardObservations = ['sharedProjectCard', 'invalidFileVisible', 'handoffUpdated', 'pauseAndAutomaticRefresh']
const smokeStages = {
  'tern-hidden': [menuOpen, menuActions],
  'collectors-hidden': ['sections-and-sources', 'collectors-retry-error-recovery'],
  'events-hidden': ['events-real-ipc-failure-retry-and-cancellation'],
  'project-board-hidden': ['project-board-navigation-and-progress'],
  'task-cards-hidden': ['task-cards-real-files-and-handoff', 'task-card-canvas', 'task-cards-ipc-boundaries'],
}

export function diagnostic(error) {
  return Buffer.from(error?.message ?? String(error)).subarray(0, 4096).toString('utf8')
}

export function absolutePath(value) {
  return text(value) && path.isAbsolute(value) && path.normalize(value) === value
}

export function artifactPath(file) {
  requireThat(absolutePath(file), 'Evidence file must be an absolute normalized path')
  const real = path.join(realpathSync(path.dirname(file)), path.basename(file))
  requireThat(lstatSync(real).isFile(), `Evidence is not a regular file: ${file}`)
  return real
}

// A digest always describes the exact bytes consumed by the adapter.
export function readArtifact(file, limit) {
  const filename = artifactPath(file)
  const bytes = readBounded(filename, limit)
  return { bytes, artifact: { path: filename, sha256: sha256(bytes) } }
}

function samples(directory, retain) {
  if (!statIfPresent(directory)) return
  requireThat(realpathSync(directory) === directory, 'Smoke sample directory is a symlink')
  const files = [], handle = opendirSync(directory)
  try {
    for (let entry; (entry = handle.readSync());) {
      requireThat(files.length < 256 && /^samples-\d{3}\.jsonl$/.test(entry.name) && entry.isFile(), `Unexpected smoke sample file: ${entry.name}`)
      files.push(entry.name)
    }
  } finally { handle.closeSync() }
  const line = Buffer.allocUnsafe(logLimit), chunk = Buffer.allocUnsafe(64 * 1024)
  let total = 0, count = 0
  for (const [index, file] of files.sort(compare).entries()) {
    requireThat(file === `samples-${String(index).padStart(3, '0')}.jsonl`, `Missing smoke sample segment before ${file}`)
    const filename = path.join(directory, file), hash = createHash('sha256')
    const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = fstatSync(fd)
      requireThat(before.isFile() && total + before.size <= sampleLimit, 'Smoke samples exceed 8 MiB', 'GRAPH_BUDGET')
      let used = 0, bytes = 0
      for (let length; (length = readSync(fd, chunk, 0, chunk.length, null));) {
        bytes += length
        requireThat(bytes <= before.size, 'Smoke sample file grew while reading')
        hash.update(chunk.subarray(0, length))
        let offset = 0
        while (offset < length) {
          const newline = chunk.subarray(offset, length).indexOf(10)
          const end = newline < 0 ? length : offset + newline
          requireThat(used + end - offset <= logLimit, 'Smoke sample exceeds 256 KiB', 'GRAPH_BUDGET')
          used += chunk.copy(line, used, offset, end)
          if (newline >= 0) {
            requireThat(++count <= 16384, 'Smoke samples exceed 16384 rows', 'GRAPH_BUDGET')
            const row = parseJSON(line.subarray(0, used), file)
            requireThat(object(row) && typeof row.name === 'string', `Invalid smoke sample in ${file}`)
            retain(row)
            used = 0
          }
          offset = end + (newline >= 0 ? 1 : 0)
        }
      }
      const after = fstatSync(fd), leaf = lstatSync(filename)
      requireThat(!used && bytes === before.size && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => before[key] === after[key] && before[key] === leaf[key]),
        `Smoke sample is truncated or changed: ${file}`)
      total += bytes
    } finally { closeSync(fd) }
    retain(null, { path: filename, sha256: hash.digest('hex') })
  }
}

function matchGate(exitCode, log, truncated, facts) {
  const blocked = '[oc-chan] 提交已拦截。工作区仍有临时应用：'
  const scanError = '[oc-chan] 无法完成临时应用检查：'
  const lines = log.toString('utf8').split('\n')
  const failure = lines.find(line => line.startsWith(scanError))
  const header = lines.indexOf(blocked), apps = []
  if (header >= 0) {
    for (const line of lines.slice(header + 1)) {
      if (!line.startsWith('  ')) break
      try {
        const app = JSON.parse(line.slice(2))
        if (!absolutePath(app) || path.basename(app) !== 'OC Chan.app') return 'incomplete'
        apps.push(app)
      } catch {
        if (!truncated) return 'incomplete'
        break
      }
    }
  }
  Object.assign(facts, { scanPassed: exitCode === 0 && !truncated && !failure && header < 0, scanFailed: Boolean(failure), appCount: apps.length, applications: apps })
  if (failure) facts.scanError = diagnostic(failure.slice(scanError.length).trim())
  if (facts.scanPassed) return 'passed'
  return !truncated && exitCode === 1 && (Boolean(failure) !== (apps.length > 0)) ? 'failed' : 'incomplete'
}

function smokeCleanup(check, result, facts) {
  requireThat(result.schema === 2 && result.scenario === hiddenScenarios[check] && typeof result.complete === 'boolean' && Array.isArray(result.errors) &&
    result.scope?.nativeVisibleWindowAcceptance === false && Array.isArray(result.runs) && result.runs.length <= 8 && result.runs.every(object) &&
    result.errors.length <= 64, `Result does not match the ${check} scenario contract`)
  const retained = result.cleanup?.retainedInstances
  const recovered = Array.isArray(retained) && retained.length <= 8 && retained.every(item => absolutePath(item?.instance) && item.removed === true &&
    item.receipt?.instance === item.instance && item.receipt.removed === true)
  const removed = new Set(recovered ? retained.map(item => item.instance) : [])
  const confirmed = result.runs.length > 0 && result.runs.every(run => {
    const cleanup = run.cleanup
    return cleanup?.launcherExited === true && cleanup.applicationExited === true && cleanup.driverRemoved === true &&
      (cleanup.profileRemoved === true || cleanup.profileRetainedForRestart === true && removed.has(run.instance))
  })
  const cleanupConfirmed = confirmed && recovered && result.cleanup.fixtureProcessesStopped === true && result.cleanup.fixtureDirectoryRemoved === true
  Object.assign(facts, { nativeVisibleWindowAcceptance: false, complete: result.complete, errors: result.errors.map(diagnostic),
    cleanup: { confirmed: cleanupConfirmed, runs: result.runs.map(run => ({
      ...(text(run.label, 64) ? { label: run.label } : {}), ...(absolutePath(run.instance) ? { instance: run.instance } : {}),
      launcherExited: run.cleanup?.launcherExited === true, applicationExited: run.cleanup?.applicationExited === true,
      driverRemoved: run.cleanup?.driverRemoved === true, profileRemoved: run.cleanup?.profileRemoved === true,
      profileRetainedForRestart: run.cleanup?.profileRetainedForRestart === true,
    })), retainedInstances: [...removed] } })
  return cleanupConfirmed
}

function collectTopology(matching, facts) {
  const open = matching.get(menuOpen), actions = matching.get(menuActions)
  for (const key of ['runtime', 'agentId']) if (text(open?.[key])) facts[key] = open[key]
  if (typeof open?.menuOpen === 'boolean') facts.menuOpen = open.menuOpen
  if (text(actions?.rejection)) facts.rejection = actions.rejection
  for (const key of menuKeys) if (typeof actions?.[key] === 'boolean') facts[key] = actions[key]
  if (['runtime', 'agentId', 'menuOpen', 'rejection', ...menuKeys].some(key => !Object.hasOwn(facts, key))) return 'incomplete'
  return facts.runtime === 'OMP' && facts.menuOpen && facts.rejection.includes('OC_TERN_UNAVAILABLE') && menuKeys.every(key => facts[key]) ? 'passed' : 'failed'
}

function collectRecovery(check, matching, facts) {
  const [sectionStage, recoveryStage] = smokeStages[check]
  const collectors = check === 'collectors-hidden'
  const recovery = matching.get(collectors ? recoveryStage : sectionStage)
  const keys = collectors ? collectorsRecovery : eventsRecovery
  for (const key of keys) if (typeof recovery?.[key] === 'boolean') facts[key] = recovery[key]
  if (collectors) {
    const source = matching.get(sectionStage)
    if (Array.isArray(source?.sections) && source.sections.length <= 16 && source.sections.every(value => text(value, 32))) {
      facts.sections = [...source.sections].sort(compare)
      facts.sectionCount = facts.sections.length
    }
    if (Number.isSafeInteger(source?.sourceCount) && source.sourceCount >= 0) facts.sourceCount = source.sourceCount
    if (facts.sectionCount === undefined || facts.sourceCount === undefined) return 'incomplete'
    if (facts.sectionCount !== collectorsSections.length || !collectorsSections.every((name, index) => facts.sections[index] === name) ||
      facts.sourceCount < facts.sectionCount) return 'failed'
  }
  if (keys.some(key => !Object.hasOwn(facts, key))) return 'incomplete'
  return keys.every(key => facts[key]) ? 'passed' : 'failed'
}

function collectTaskCards(matching, facts) {
  const [filesStage, canvasStage, ipcStage] = smokeStages['task-cards-hidden']
  const files = matching.get(filesStage), canvas = matching.get(canvasStage), ipc = matching.get(ipcStage)
  for (const key of taskCardObservations) if (typeof files?.[key] === 'boolean') facts[key] = files[key]
  if (Number.isSafeInteger(files?.cards) && files.cards >= 0) facts.cards = files.cards
  if (Number.isSafeInteger(ipc?.rejectedRequests) && ipc.rejectedRequests >= 0) facts.rejectedRequests = ipc.rejectedRequests
  if (Array.isArray(canvas?.widths) && canvas.widths.length <= 16 && canvas.widths.every(Number.isSafeInteger)) {
    facts.canvasWidths = canvas.widths
    facts.canvasWidthsVerified = canvas.status === 'passed' && canvas.widths.length === 2 && canvas.widths[0] === 1280 && canvas.widths[1] === 880
  }
  if (['cards', 'rejectedRequests', 'canvasWidthsVerified', ...taskCardObservations].some(key => !Object.hasOwn(facts, key))) return 'incomplete'
  return facts.cards === 5 && facts.rejectedRequests === 4 && facts.canvasWidthsVerified && taskCardObservations.every(key => facts[key]) ? 'passed' : 'failed'
}

function matchSmoke(check, result, matching, facts) {
  if (!result) return 'incomplete'
  const cleanup = smokeCleanup(check, result, facts)
  let stages
  if (check === 'project-board-hidden') {
    const board = matching.get(smokeStages[check][0])
    for (const key of boardObservations) if (typeof board?.[key] === 'boolean') facts[key] = board[key]
    stages = boardObservations.some(key => !Object.hasOwn(facts, key)) ? 'incomplete'
      : boardObservations.every(key => facts[key]) ? 'passed' : 'failed'
  } else if (check === 'task-cards-hidden') stages = collectTaskCards(matching, facts)
  else stages = check === 'tern-hidden' ? collectTopology(matching, facts) : collectRecovery(check, matching, facts)
  if (!cleanup) return 'incomplete'
  if (facts.exitCode !== 0 || !result.complete || result.errors.length || [...matching.values()].some(stage => stage.status === 'failed')) return 'failed'
  return matching.size === smokeStages[check].length ? stages : 'incomplete'
}

export function interpretedCheck(output, receipt, scope) {
  const { check, exitCode, signal, interruption, error, forced, groupDrained, stdout, stderr } = receipt
  const facts = { exitCode, process: { signal, interruption, error, forced, groupDrained, stdout, stderr } }, artifacts = []
  if (scope) facts[check === 'ci-rust' ? 'groups' : 'files'] = scope
  const read = (file, limit) => {
    const loaded = readArtifact(path.join(output, file), limit)
    artifacts.push(loaded.artifact)
    return loaded.bytes
  }
  let status = 'incomplete'
  try {
    read('execution.json', MiB)
    requireThat(read('stdout.log', logLimit).length === stdout.kept, 'Unexpected retained stdout size')
    const errors = read('stderr.log', logLimit)
    requireThat(errors.length === stderr.kept, 'Unexpected retained stderr size')
    if (check === 'local-app-gate') status = matchGate(exitCode, errors, stderr.truncated, facts)
    else if (Object.hasOwn(smokeStages, check)) {
      const resultPath = 'renderer/result.json'
      const result = statIfPresent(path.join(output, resultPath)) ? parseJSON(read(resultPath, sampleLimit), resultPath) : null
      const matching = new Map()
      let sampleFailure
      try {
        samples(path.join(output, 'renderer/evidence'), (row, artifact) => {
          if (artifact) artifacts.push(artifact)
          else if (smokeStages[check].includes(row.name) && ['passed', 'failed'].includes(row.details?.status)) {
            requireThat(!matching.has(row.name), `Duplicate ${check} evidence: ${row.name}`)
            matching.set(row.name, row.details)
          }
        })
      } catch (error) { sampleFailure = error }
      status = matchSmoke(check, result, matching, facts)
      if (sampleFailure) throw sampleFailure
    } else status = exitCode === 0 ? 'passed' : 'failed'
    if (signal || interruption || error || !groupDrained || exitCode === null) status = 'incomplete'
  } catch (error) {
    facts.evidenceError = diagnostic(error)
    status = 'incomplete'
  }
  return { status, artifacts, facts }
}

const frontendID = value => Number.isSafeInteger(value) && value >= 0
const paneID = value => frontendID(value) && value > 0
const nativePID = value => paneID(value) && value <= 0x7fffffff
const windowKey = value => typeof value === 'string' && /^[A-Za-z0-9._-]{0,128}$/.test(value)
const actualList = value => Array.isArray(value) && value.length <= 10_000 && value.every(object)

function selected(items, flag, label, { proof, missing }) {
  if (!proof(label, items, actualList)) return
  const active = items.filter(item => item[flag] === true)
  requireThat(active.length <= 1, `Tern returned multiple selected ${label}`)
  if (items.some(item => !proof(`${label}.${flag}`, item[flag], value => typeof value === 'boolean'))) missing(`${label}.${flag}`)
  return { item: active[0], absent: active.length === 0 && items.every(item => item[flag] === false) }
}

function ternForeground(context) {
  const { snapshot, files, facts, proof, missing } = context
  const observation = files.observation?.value, native = files.native?.value, tern = files.tern?.value
  requireThat(new Set(Object.values(files).map(file => path.dirname(file.artifact.path))).size <= 1,
    'Foreground observation, native verification and Tern inspect must be from the same evidence directory')
  for (const key of ['observation', 'native', 'tern']) if (!files[key]) missing(`files.${key}`)
  const head = proof('observation.head', observation?.head, value => typeof value === 'string' && commitId.test(value) && value === snapshot.head, 'head')
  const source = proof('observation.sourceDigest', observation?.sourceDigest, value => typeof value === 'string' && digestId.test(value) && value === snapshot.sourceDigest, 'sourceDigest')
  if (observation?.buildId != null) proof('observation.buildId', observation.buildId, value => text(value, 128), 'buildId')
  if (observation?.executableSha256 != null) proof('observation.executableSha256', observation.executableSha256, value => typeof value === 'string' && digestId.test(value), 'executableSha256')
  const built = Object.hasOwn(facts, 'buildId') || Object.hasOwn(facts, 'executableSha256')
  if (!built) missing('observation.buildId or executableSha256')
  const visible = proof('observation.mode', observation?.mode, value => value === 'visible', 'mode')
  const trigger = proof('observation.trigger', observation?.trigger, value => value === '2d-context-menu', 'trigger')
  const expected = observation?.expected
  if (expected != null) requireThat(object(expected), 'Invalid foreground expected identity')
  for (const [key, validate] of [['pid', nativePID], ['windowKey', windowKey], ['tabId', frontendID], ['paneId', paneID], ['sessionId', frontendID]]) {
    proof(`observation.expected.${key}`, expected?.[key], validate)
  }
  proof('native.pid', native?.pid, value => nativePID(value) && (expected?.pid == null || value === expected.pid), 'pid')
  proof('native.windowTitle', native?.windowTitle, value => text(value) && !/[\x00-\x1f\x7f]/.test(value) &&
    (expected?.windowKey == null || value.startsWith(`[Tern "${expected.windowKey}"] `)))
  if (native?.windowTitle != null && expected?.windowKey != null) facts.windowKey = expected.windowKey
  proof('native.focused', native?.focused, value => typeof value === 'boolean', 'focused')
  const session = selected(tern?.sessions, 'shown', 'sessions', context)
  const tab = session?.item && selected(session.item.tabs, 'shown', 'tabs', context)
  const block = tab?.item && selected(tab.item.blocks, 'focused', 'blocks', context)
  if (session?.item) proof('shown session.id', session.item.id, value => frontendID(value) && (expected?.sessionId == null || value === expected.sessionId), 'sessionId')
  if (tab?.item) proof('shown tab.id', tab.item.id, value => frontendID(value) && (expected?.tabId == null || value === expected.tabId), 'tabId')
  if (block?.item) {
    proof('focused block.id', block.item.id, value => paneID(value) && (expected?.paneId == null || value === expected.paneId), 'paneId')
    proof('focused block.live', block.item.live, value => typeof value === 'boolean', 'live')
  }
  let pane
  if (proof('tern.panes', tern?.panes, actualList) && expected?.paneId != null) {
    const matches = tern.panes.filter(item => item.pane === expected.paneId)
    requireThat(matches.length <= 1, 'Tern returned duplicate pane identities')
    if (matches.length) pane = matches[0]
    else if (block?.item) missing('expected pane in tern.panes')
  }
  if (head && source && built && visible && trigger && (native?.focused === false || session?.absent || tab?.absent || block?.absent ||
    block?.item?.live === false || block?.item?.exited != null || pane?.exited != null)) return 'failed'
  return 'passed'
}

function handoffView({ files, task, plan, snapshot, proof, missing }) {
  const observation = files.observation?.value
  if (!observation) missing('files.observation')
  if (!files.html) missing('files.html')
  if (files.html) requireThat(path.extname(files.html.artifact.path) === '.html', 'Handoff artifact must be an HTML file')
  proof('observation.schema', observation?.schema, value => value === 1)
  proof('observation.task', observation?.task, value => value === task)
  proof('observation.plan', observation?.plan, value => value === plan)
  proof('observation.snapshotKey', observation?.snapshotKey, value => value === snapshot.key)
  proof('observation.htmlSha256', observation?.htmlSha256, value => digestId.test(value) && (!files.html || value === files.html.artifact.sha256))
  const checks = ['expandedTask', 'planLinkOpened', 'evidenceLinkOpened', 'historyLabeled']
  for (const key of checks) proof(`observation.${key}`, observation?.[key], value => typeof value === 'boolean', key)
  return checks.some(key => observation?.[key] === false) ? 'failed' : 'passed'
}

const adapters = {
  'tern-foreground': { files: { observation: true, native: true, tern: true }, origin: 'observed', interpret: ternForeground },
  'handoff-view': { files: { observation: true, html: 'text' }, origin: 'observed', interpret: handoffView },
  ...localAdapters,
  ...githubAdapters,
}

export function interpretImport(check, input, context) {
  requireThat(Object.hasOwn(adapters, check), `Check ${check} requires verify or record --result`, 'GRAPH_CHECK_NOT_APPLICABLE')
  const adapter = adapters[check]
  requireThat(fields(input, ['ref', 'observedAt', 'files']) && text(input.ref) && timestamp(input.observedAt) &&
    fields(input.files, [], Object.keys(adapter.files)) && Object.values(input.files).every(absolutePath), 'Invalid evidence source, observation time or file paths')
  const artifacts = [], files = Object.create(null), seen = new Set()
  let total = 0
  for (const key of Object.keys(adapter.files)) {
    if (!Object.hasOwn(input.files, key)) continue
    const { bytes, artifact } = readArtifact(input.files[key], Math.min(8 * MiB, 16 * MiB - total))
    total += bytes.length
    const format = adapter.files[key]
    requireThat(total <= 16 * MiB && !seen.has(artifact.path), 'Duplicate receipt file or import evidence exceeds 16 MiB', 'GRAPH_BUDGET')
    if (format !== 'text' && format !== true) requireThat(path.basename(artifact.path) === format, `Expected ${format} for files.${key}`)
    const value = format === 'text' ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : parseJSON(bytes, key)
    requireThat(format === 'text' || object(value), `Receipt ${key} must be a JSON object`)
    seen.add(artifact.path)
    artifacts.push(artifact)
    files[key] = { artifact, bytes: bytes.length, value }
  }
  const facts = { ref: input.ref }, missing = new Set()
  const status = adapter.interpret({ ...context, files, facts, diagnostic, missing: label => missing.add(label), complete: () => !missing.size,
    proof(label, value, valid, fact) {
      if (value === undefined || value === null) { missing.add(label); return false }
      requireThat(valid(value), `Invalid or mismatched ${check} field: ${label}`, 'GRAPH_EVIDENCE_MISMATCH')
      if (fact) facts[fact] = value
      return true
    },
  })
  facts.missingProof = [...missing]
  return { origin: adapter.origin ?? 'imported', status: status === 'passed' && missing.size ? 'incomplete' : status,
    startedAt: input.observedAt, finishedAt: input.observedAt, artifacts, facts }
}
