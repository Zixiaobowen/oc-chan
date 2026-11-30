import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validateProcess, validateReadyReceipt } from '../local-install-readiness.mjs'
import { commitId, digestId, git, isWithin, object, relativeFile, requireThat, statIfPresent, text } from './contracts.mjs'

const target = '/Applications/OC Chan.app'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const positive = value => Number.isSafeInteger(value) && value > 0
const bool = value => typeof value === 'boolean'
const hex = re => value => typeof value === 'string' && re.test(value)
const sha = hex(digestId)
const commit = hex(commitId)
const buildId = hex(uuid)
const absolute = value => text(value) && path.isAbsolute(value) && path.resolve(value) === value

function deliverySource(context, source) {
  const { snapshot, facts, proof } = context
  const head = proof('source.commit', source?.commit, value => value === snapshot.head)
  const digest = proof('source.digest', source?.digest, value => value === snapshot.sourceDigest)
  const workspace = proof('source.workspace', source?.workspace, value => isDeepStrictEqual(value, snapshot.workspace))
  if (head) facts.head = source.commit
  if (digest) facts.sourceDigest = source.digest
  if (workspace) facts.workspace = source.workspace
  return head && digest && workspace
}

function localDelivery(context) {
  const { files, snapshot, facts, proof, missing, diagnostic } = context
  requireThat(new Set(Object.values(files).map(file => path.dirname(file.artifact.path))).size <= 1, 'Delivery and build files belong to different operations')
  if (files.failure) {
    requireThat(!files.delivery && !files.build, 'Delivery success and failure must come from separate operations')
    const failure = files.failure.value
    requireThat(failure.complete === false && text(failure.error, 256 * 1024) && Array.isArray(failure.details) &&
      failure.details.length <= 64 && failure.details.every(item => typeof item === 'string'), 'Invalid local delivery failure receipt')
    facts.error = diagnostic(failure.error)
    facts.details = failure.details.map(diagnostic)
    return deliverySource(context, failure.source) ? 'failed' : 'incomplete'
  }
  const delivery = files.delivery?.value, build = files.build?.value
  if (!delivery) missing('files.delivery')
  if (!build) missing('files.build')
  if (delivery) proof('delivery.schema', delivery.schema, value => value === 2)
  if (build) proof('build.schema', build.schema, value => value === 3)
  const bound = deliverySource(context, delivery?.source)
  proof('delivery.scope', delivery?.scope, value => value === 'local-development-only')
  proof('delivery.version', delivery?.version, value => value === snapshot.version, 'version')
  proof('build.version', build?.version, value => value === snapshot.version)
  proof('delivery.architecture', delivery?.architecture, value => value === 'arm64', 'architecture')
  if (build) {
    proof('build.renderer', build.renderer, value => value === 'react')
    proof('build.mode', build.mode, value => value === 'release')
  }
  proof('build.arch', build?.arch, value => value === 'arm64')
  proof('build.buildId', build?.buildId, buildId, 'buildId')
  if (delivery?.buildId !== undefined) proof('delivery.buildId', delivery.buildId, value => buildId(value) && (!build?.buildId || value === build.buildId))
  const reference = delivery?.buildManifest
  proof('buildManifest.name', reference?.name, value => value === 'build-manifest.json')
  proof('buildManifest.bytes', reference?.bytes, value => positive(value) && (!build || value === files.build.bytes))
  proof('buildManifest.sha256', reference?.sha256, value => sha(value) && (!build || value === files.build.artifact.sha256))
  const signature = delivery?.application?.signature, validation = delivery?.validation
  proof('application.signature.verified', signature?.verified, bool, 'signatureVerified')
  proof('validation.package', validation?.package, value => ['verified', 'failed'].includes(value), 'packageValidation')
  proof('validation.dependencies', validation?.dependencies, value => ['verified', 'failed'].includes(value), 'dependenciesValidation')
  proof('validation.zip.entryCount', validation?.zip?.entryCount, positive)
  proof('validation.zip.uncompressedBytes', validation?.zip?.uncompressedBytes, positive)
  proof('validation.dmg.checksum', validation?.dmg?.checksum, value => ['verified', 'failed'].includes(value))
  proof('validation.dmg.application', validation?.dmg?.application, value => value === 'matches-directory-package')
  proof('validation.dmg.readOnly', validation?.dmg?.readOnly, bool)
  proof('publication.status', delivery?.publication?.status, value => text(value, 128), 'publicationStatus')
  if (proof('artifacts', delivery?.artifacts, value => Array.isArray(value) && value.length === 2)) {
    facts.packages = {}
    for (const extension of ['zip', 'dmg']) {
      const name = `OC-Chan-${snapshot.version}-mac-arm64.${extension}`
      const item = delivery.artifacts.find(item => item?.name === name)
      requireThat(item && positive(item.bytes) && sha(item.sha256), `Invalid delivery artifact: ${name}`)
      facts.packages[extension] = { name, bytes: item.bytes, sha256: item.sha256 }
      facts[`${extension}Sha256`] = item.sha256
    }
  }
  if (bound && (signature?.verified === false || validation?.package === 'failed' || validation?.dependencies === 'failed' ||
    validation?.dmg?.checksum === 'failed' || validation?.dmg?.readOnly === false)) return 'failed'
  return 'passed'
}

function packageSize(context) {
  const { files, snapshot, facts, proof, missing, complete } = context
  const delivery = files.delivery?.value, inventory = files.package?.value
  const deliveryStatus = localDelivery(context)
  if (deliveryStatus !== 'passed') return deliveryStatus
  if (!inventory) { missing('files.package'); return 'incomplete' }
  proof('packageManifest.name', delivery?.packageManifest?.name, value => value === 'package-manifest-arm64.json')
  proof('packageManifest.bytes', delivery?.packageManifest?.bytes, value => value === files.package.bytes)
  proof('packageManifest.sha256', delivery?.packageManifest?.sha256, value => value === files.package.artifact.sha256)
  proof('package.schema', inventory.schema, value => value === 2)
  proof('package.arch', inventory.arch, value => value === 'arm64')
  proof('package.version', inventory.version, value => value === snapshot.version)
  proof('package.buildId', inventory.buildId, value => buildId(value) && (!facts.buildId || value === facts.buildId))
  const budgets = inventory.frozenBudgets
  proof('frozenBudgets.source', budgets?.source, value => value === 'docs/package-baseline.json')
  const bytes = {
    appBytes: inventory.appBytes,
    helperBytes: inventory.executableBytes?.['Contents/Resources/tern-navigation/present-window'],
    zipBytes: inventory.artifacts?.zip?.bytes,
    dmgBytes: inventory.artifacts?.dmg?.bytes,
  }
  proof('package.artifacts.dmg.digest', inventory.artifacts?.dmg?.digest, value => sha(value) && (!facts.dmgSha256 || value === facts.dmgSha256))
  const margins = {}
  for (const [key, value] of Object.entries(bytes)) {
    const archived = key === 'zipBytes' ? facts.packages?.zip.bytes : key === 'dmgBytes' ? facts.packages?.dmg.bytes : undefined
    const measured = proof(`package.${key}`, value, value => positive(value) && (archived === undefined || archived === value), key)
    proof(`frozenBudgets.measured.${key}`, budgets?.measured?.[key], actual => positive(actual) && (!measured || actual === value))
    if (proof(`frozenBudgets.limits.${key}`, budgets?.limits?.[key], positive) && measured) margins[key] = budgets.limits[key] - value
  }
  facts.budgetMargins = margins
  if (!complete()) return 'incomplete'
  return Object.values(margins).some(value => value < 0) ? 'failed' : 'passed'
}

function localInstall({ files, snapshot, facts, proof, missing, complete }) {
  const installation = files.installation?.value, installed = files.installed?.value
  const authorization = files.authorization?.value, readiness = files.readiness?.value
  const top = [files.installation, files.installed].filter(Boolean).map(file => path.dirname(file.artifact.path))
  const transactionDirs = [files.authorization, files.readiness].filter(Boolean).map(file => path.dirname(file.artifact.path))
  requireThat(new Set(top).size <= 1 && new Set(transactionDirs).size <= 1 && (!top.length || !transactionDirs.length || path.dirname(transactionDirs[0]) === top[0]),
    'Installation and readiness files belong to different operations')
  for (const key of ['installation', 'installed', 'authorization', 'readiness']) if (!files[key]) missing(`files.${key}`)
  if (installation) proof('installation.schema', installation.schema, value => value === 2)
  if (installed) proof('installed.schema', installed.schema, value => value === 2)
  if (authorization) proof('authorization.schema', authorization.schema, value => value === 1)
  const digest = proof('installation.source.digest', installation?.source?.digest, value => value === snapshot.sourceDigest, 'sourceDigest')
  proof('installation.source.version', installation?.source?.version, value => value === snapshot.version)
  const plannedTarget = proof('installation.target', installation?.target, value => value === target, 'target')
  const actualTarget = proof('installed.target', installed?.target, value => value === target)
  const version = proof('installed.version', installed?.version, value => value === snapshot.version, 'version')
  const build = proof('installation.buildId', installation?.buildId, buildId, 'buildId')
  if (installed?.buildId !== undefined) proof('installed.buildId', installed.buildId, value => buildId(value) && (!build || value === facts.buildId))
  proof('installed.installed', installed?.installed, bool, 'installed')
  proof('installed.at', installed?.at, positive, 'installedAtMs')
  const request = authorization?.request
  if (request) {
    requireThat(object(request), 'Invalid readiness authorization request')
    proof('request.schema', request.schema, value => value === 1)
    proof('request.bundle', request.bundle, value => value === target)
    proof('request.version', request.version, value => value === snapshot.version)
    proof('request.transaction', request.transaction, value => buildId(value) && path.basename(transactionDirs[0]) === `oc-local-install-${value}`, 'transaction')
    proof('request.issued_at_ms', request.issued_at_ms, positive)
    proof('request.expires_at_ms', request.expires_at_ms, value => positive(value) && (!request.issued_at_ms || value > request.issued_at_ms))
    if (proof('request.process', request.process, object)) {
      validateProcess(request.process)
      requireThat(request.process.executable === `${target}/Contents/MacOS/oc-chan`, 'Readiness process is outside the installed application')
    }
  } else missing('authorization.request')
  if (readiness) {
    proof('receipt.request', readiness.request, value => object(value) && (!request || isDeepStrictEqual(value, request)))
    const checkedAt = proof('receipt.checked_at_ms', readiness.checked_at_ms, positive, 'readinessAtMs')
    if (checkedAt && installed?.at !== undefined) requireThat(installed.at >= readiness.checked_at_ms, 'Installation was committed before readiness')
    const actual = readiness.evidence
    const keys = ['host_version', 'renderer_entry', 'renderer_committed', 'action_round_trip', 'partitions', 'hermes_history', 'history_entries', 'history_reason']
    if (proof('receipt.evidence', actual, object)) {
      for (const key of keys) if (!Object.hasOwn(actual, key)) missing(`receipt.evidence.${key}`)
      if (object(actual.partitions)) for (const name of ['agents', 'schedules', 'events', 'system']) {
        const item = actual.partitions[name]
        for (const key of ['enabled', 'installed', 'state', 'reason']) if (!Object.hasOwn(item ?? {}, key)) missing(`receipt.evidence.partitions.${name}.${key}`)
      }
    }
    if (request && checkedAt && actual && complete()) {
      validateReadyReceipt(readiness, request, readiness.checked_at_ms)
      const { pid, birth_seconds, birth_fraction, executable } = request.process
      Object.assign(facts, { pid, process: { pid, birth_seconds, birth_fraction, executable }, reactCommit: actual.renderer_committed,
        ipc: actual.action_round_trip, rendererEntry: actual.renderer_entry, partitions: actual.partitions,
        historyState: actual.hermes_history, historyEntries: actual.history_entries, historyReason: actual.history_reason })
    }
  }
  return digest && plannedTarget && actualTarget && version && build && installed.installed === false ? 'failed' : 'passed'
}

function localCleanup({ files, worktree, facts, proof, missing }) {
  const report = files.report?.value
  facts.worktree = worktree.root
  facts.sourceBound = false
  facts.excluded = ['source-snapshot']
  if (!report) { missing('files.report'); return 'incomplete' }
  proof('report.root', report.root, value => value === worktree.root)
  proof('report.apply', report.apply, bool, 'apply')
  const seen = new Set(), items = []
  for (const [key, field, container] of [['applications', 'application', 'release'], ['instances', 'instance', '.dev-instances']]) {
    if (!proof(`report.${key}`, report[key], value => Array.isArray(value) && value.length <= 256)) continue
    const inside = path.join(worktree.root, container)
    for (const item of report[key]) {
      const filename = item?.[field]
      requireThat(absolute(filename) && filename !== inside && isWithin(inside, filename) && !seen.has(filename), `Invalid cleanup ${field} path`)
      const parts = path.relative(inside, filename).split(path.sep)
      requireThat(field === 'application' ? path.basename(filename) === 'OC Chan.app' && !parts.includes('source-snapshot') :
        parts.length === 1 && /^instance-.+$/.test(parts[0]), `Cleanup ${field} is outside its scan scope`)
      seen.add(filename)
      proof(`${field}.removed`, item.removed, bool)
      items.push({ [field]: filename, ...(typeof item.removed === 'boolean' ? { removed: item.removed } : {}) })
    }
  }
  facts.items = items
  facts.removedCount = items.filter(item => item.removed).length
  requireThat(report.apply !== false || !facts.removedCount, 'Cleanup preview claims it removed an item')
  if (report.apply !== true || !items.length) return 'incomplete'
  if (report.root === worktree.root && items.some(item => item.removed === false)) return 'failed'
  return 'passed'
}

function worktreeCloseout({ files, repo, worktree, snapshot, facts, proof, missing, diagnostic }) {
  const report = files.report?.value
  if (!report) { missing('files.report'); return 'incomplete' }
  const root = proof('report.target', report.target, value => value === worktree.root, 'target')
  const head = proof('report.head', report.head, value => value === snapshot.head, 'head')
  proof('report.stage', report.stage, value => text(value, 64), 'stage')
  proof('report.removed', report.removed, bool, 'removed')
  if (proof('report.blockers', report.blockers, value => Array.isArray(value) && value.length <= 256)) {
    facts.blockers = report.blockers.map(item => {
      requireThat(object(item) && text(item.code, 128) && typeof item.message === 'string', 'Invalid closeout blocker')
      return { code: item.code, message: diagnostic(item.message) }
    })
  }
  if (facts.blockers?.length) return root && head ? 'failed' : 'incomplete'
  if (report.stage !== 'removed') {
    if (report.removalState) {
      proof('removalState.directoryPresent', report.removalState.directoryPresent, bool, 'directoryPresent')
      proof('removalState.registered', report.removalState.registered, bool, 'registered')
    }
    return 'incomplete'
  }
  requireThat(report.removed !== false, 'Removed closeout reports removed:false')
  proof('removalState.directoryPresent', report.removalState?.directoryPresent, value => value === false, 'directoryPresent')
  proof('removalState.registered', report.removalState?.registered, value => value === false, 'registered')
  const remote = proof('report.remoteMain', report.remoteMain, commit, 'remoteMain')
  const handoff = proof('handoff.path', report.handoff?.path, value => relativeFile(value) && /^docs\/codex-handoffs\/.+\.md$/.test(value) && !/[*?\[\]]/.test(value), 'handoffPath')
  const blob = proof('handoff.blob', report.handoff?.blob, commit, 'handoffBlob')
  const filename = files.report.artifact.path, directory = path.join(repo.common, 'task-closeouts')
  if (proof('report.receiptPath', report.receiptPath, value => value === filename)) {
    requireThat(path.dirname(filename) === directory && path.extname(filename) === '.json' && uuid.test(path.basename(filename, '.json')),
      'Terminal closeout requires its Git common-dir task-closeouts receipt')
    for (const item of [directory, filename]) {
      const info = lstatSync(item)
      requireThat(info.uid === process.getuid() && !(info.mode & 0o077) && realpathSync(item) === item, 'Closeout receipt is not private and owned')
    }
    const registered = git(repo.root, ['worktree', 'list', '--porcelain', '-z']).split('\0').includes(`worktree ${worktree.root}`)
    requireThat(!registered && !statIfPresent(worktree.root), 'Terminal closeout target is still registered or present', 'GRAPH_EVIDENCE_MISMATCH')
  }
  if (head && remote) git(repo.root, ['merge-base', '--is-ancestor', report.head, report.remoteMain])
  if (remote && handoff && blob) {
    const row = git(repo.root, ['ls-tree', '-z', report.remoteMain, '--', report.handoff.path])
    requireThat(row === `100644 blob ${report.handoff.blob}\t${report.handoff.path}\0` || row === `100755 blob ${report.handoff.blob}\t${report.handoff.path}\0`,
      'Closeout handoff blob differs from remote main')
  }
  return 'passed'
}

export const localAdapters = {
  'local-delivery': { files: { delivery: 'delivery.json', build: 'build-manifest.json', failure: 'failure.json' }, interpret: localDelivery },
  'package-size': { files: { delivery: 'delivery.json', build: 'build-manifest.json', package: 'package-manifest-arm64.json' }, interpret: packageSize },
  'local-install': { files: { installation: 'installation.json', installed: 'installed.json', authorization: 'authorization.json', readiness: 'receipt.json' }, interpret: localInstall },
  'local-app-cleanup': { files: { report: true }, origin: 'observed', interpret: localCleanup },
  'worktree-closeout': { files: { report: true }, origin: 'observed', interpret: worktreeCloseout },
}
