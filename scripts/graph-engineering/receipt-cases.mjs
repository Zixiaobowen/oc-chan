import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fixture } from './test-fixtures.mjs'

const installedApp = '/Applications/OC Chan.app'
const github = 'https://github.com/Zixiaobowen/oc-chan'
const alternateHead = 'f'.repeat(40)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = value => `${JSON.stringify(value, null, 2)}\n`

function expectRecord(result, status) {
  assert.equal(result.code, status === 'passed' ? 0 : 1, result.stderr)
  assert.equal(result.value.status, status)
  return result.value
}

function expectError(result, diagnostic) {
  assert.equal(result.code, 2, JSON.stringify(result.value))
  assert.match(result.stderr, diagnostic)
}

async function planned(f, task, checks, overrides = {}, cwd = f.root) {
  const intake = await f.graph(['intake', task, '--input', '-'], f.requirement(checks, overrides), cwd)
  assert.equal(intake.code, 0, intake.stderr)
  return f.impact(task, cwd)
}

async function receipts(f, subdirectory, values) {
  const files = {}
  for (const [key, [name, content]] of Object.entries(values)) {
    const relative = path.join(subdirectory, name)
    await f.write(relative, typeof content === 'string' || Buffer.isBuffer(content) ? content : json(content), f.directory)
    files[key] = path.join(f.directory, relative)
  }
  return files
}

async function query(f, task, cwd = f.root) {
  const result = await f.graph(['query', task], undefined, cwd)
  assert.equal(result.code, 0, result.stderr)
  return result.value
}

function criteriaStatus(result) {
  return Object.fromEntries(result.criteria.map(criterion => [criterion.id, criterion.status]))
}

test('foreground rereads the Swift window and the visible Tern session, tab and pane', async t => {
  const f = await fixture(t)
  const task = 'tern-foreground'
  const criteria = [
    ['focus', 'The native window has focus', { focused: true }],
    ['other-tab', 'The other tab is selected', { tabId: 1 }],
    ['known-build', 'The build ID is present and matches', { buildId: randomUUID() }],
  ].map(([id, observable, expect]) => ({ id, observable, behavior: null, paths: ['package.json'], checks: [{ id: 'tern-foreground', expect }] }))
  const { plan, snapshot } = await planned(f, task, [], { criteria })
  const expected = { pid: 1234, windowKey: 'main-2', tabId: 0, paneId: 19, sessionId: 7 }
  const observation = { head: snapshot.head, sourceDigest: snapshot.sourceDigest, executableSha256: sha('test build'), mode: 'visible', trigger: '2d-context-menu', expected }
  const native = { pid: 1234, windowTitle: '[Tern "main-2"] Default', focused: true }
  const tern = {
    sessions: [{ id: 3, shown: false }, { id: 7, shown: true, tabs: [
      { id: 2, shown: false },
      { id: 0, shown: true, blocks: [{ id: 18, focused: false, live: true }, { id: 19, focused: true, live: true }] },
    ] }],
    panes: [{ pane: 18 }, { pane: 19 }],
  }
  const files = await receipts(f, 'foreground', { observation: ['observation.json', observation], native: ['native.json', native], tern: ['inspect.json', tern] })
  const record = overrides => f.record(task, plan, 'tern-foreground', { ...files, ...overrides })
  const accepted = expectRecord(await record(), 'passed')
  for (const [key, value] of Object.entries(expected)) assert.equal(accepted.facts[key], value)
  assert.equal(accepted.facts.focused, true)
  assert.equal(accepted.facts.live, true)
  assert.deepEqual(accepted.artifacts.find(item => item.path === files.tern), { path: files.tern, sha256: sha(json(tern)) })
  const duplicate = expectRecord(await f.record(task, plan, 'tern-foreground', files, { ref: 'same bytes read back twice' }), 'passed')
  assert.equal(duplicate.evidence, accepted.evidence)
  assert.equal(duplicate.facts.ref, accepted.facts.ref)
  assert.deepEqual(criteriaStatus(await query(f, task)), { focus: 'verified', 'other-tab': 'failed', 'known-build': 'pending' })

  for (const [field, value, diagnostic] of [
    ['pid', 1235, /native\.pid/], ['windowKey', 'other-window', /native\.windowTitle/], ['sessionId', 8, /session\.id/],
    ['tabId', 1, /tab\.id/], ['paneId', 18, /block\.id/],
  ]) {
    const mismatch = await receipts(f, 'foreground', { observation: [`wrong-${field}.json`, { ...observation, expected: { ...expected, [field]: value } }] })
    expectError(await record(mismatch), diagnostic)
  }
  const missingIdentity = structuredClone(tern)
  delete missingIdentity.sessions[1].tabs[1].blocks[1].id
  const missing = await receipts(f, 'foreground', { tern: ['missing-pane-id.json', missingIdentity] })
  assert.ok(expectRecord(await record(missing), 'incomplete').facts.missingProof.includes('focused block.id'))
  const escaped = await receipts(f, 'foreground', { native: ['unfocused.json', { ...native, focused: false }] })
  assert.equal(expectRecord(await record(escaped), 'failed').facts.focused, false)
  const exited = await receipts(f, 'foreground', { tern: ['exited.json', { ...tern, panes: [{ pane: 18 }, { pane: 19, exited: 0 }] }] })
  expectRecord(await record(exited), 'failed')
  const differentRun = await receipts(f, 'different-foreground', { tern: ['inspect.json', tern] })
  expectError(await record(differentRun), /same evidence directory/)
})

test('delivery validates the exact build manifest bytes and distinguishes incomplete and failed observations', async t => {
  const f = await fixture(t)
  const task = 'delivery'
  const { plan, snapshot } = await planned(f, task, ['local-delivery', 'package-size'])
  const build = { schema: 3, buildId: randomUUID(), version: snapshot.version, renderer: 'react', mode: 'release', arch: 'arm64' }
  const manifest = json(build)
  const artifacts = ['zip', 'dmg'].map(ext => ({ name: `OC-Chan-${snapshot.version}-mac-arm64.${ext}`, bytes: 41, sha256: sha(ext) }))
  const delivery = {
    schema: 2, scope: 'local-development-only', version: snapshot.version, architecture: 'arm64',
    source: { commit: snapshot.head, digest: snapshot.sourceDigest, workspace: snapshot.workspace },
    buildManifest: { name: 'build-manifest.json', bytes: Buffer.byteLength(manifest), sha256: sha(manifest) },
    application: { signature: { verified: true } }, artifacts,
    validation: { package: 'verified', dependencies: 'verified', zip: { entryCount: 6, uncompressedBytes: 345 },
      dmg: { checksum: 'verified', application: 'matches-directory-package', readOnly: true } },
    publication: { status: 'not-published', downloadUrl: null },
  }
  const files = await receipts(f, 'delivery', { delivery: ['delivery.json', delivery], build: ['build-manifest.json', manifest] })
  const record = files => f.record(task, plan, 'local-delivery', files)
  const accepted = expectRecord(await record(files), 'passed')
  assert.equal(accepted.facts.buildId, build.buildId)
  assert.equal(accepted.facts.publicationStatus, 'not-published')
  assert.equal(accepted.facts.zipSha256, artifacts[0].sha256)
  assert.equal(accepted.facts.dmgSha256, artifacts[1].sha256)
  assert.ok(expectRecord(await record({ delivery: files.delivery }), 'incomplete').facts.missingProof.includes('files.build'))

  const otherManifest = await receipts(f, 'other-build', { delivery: ['delivery.json', delivery], build: ['build-manifest.json', { ...build, buildId: randomUUID() }] })
  assert.equal((await record(otherManifest)).value.error, 'GRAPH_EVIDENCE_MISMATCH')
  const missingZIP = structuredClone(delivery)
  delete missingZIP.validation.zip.entryCount
  const noZIP = await receipts(f, 'missing-zip-proof', { delivery: ['delivery.json', missingZIP], build: ['build-manifest.json', manifest] })
  assert.ok(expectRecord(await record(noZIP), 'incomplete').facts.missingProof.includes('validation.zip.entryCount'))

  const failure = { complete: false, error: 'Error: packaging stopped', details: ['ZIP verification failed'] }
  const unbound = await receipts(f, 'unbound-failure', { failure: ['failure.json', failure] })
  assert.equal(expectRecord(await record(unbound), 'incomplete').facts.error, failure.error)
  const bound = await receipts(f, 'bound-failure', { failure: ['failure.json', { ...failure, source: delivery.source }] })
  assert.deepEqual(expectRecord(await record(bound), 'failed').facts.details, failure.details)
  const conflicting = await receipts(f, 'delivery', { failure: ['failure.json', failure] })
  expectError(await record({ ...files, ...conflicting }), /separate operations/)

  const measured = { appBytes: 400, helperBytes: 80, zipBytes: 41, dmgBytes: 41 }
  const inventory = { schema: 2, arch: 'arm64', version: snapshot.version, buildId: build.buildId, appBytes: measured.appBytes,
    executableBytes: { 'Contents/Resources/tern-navigation/present-window': measured.helperBytes },
    artifacts: { zip: { bytes: measured.zipBytes }, dmg: { bytes: measured.dmgBytes, digest: artifacts[1].sha256 } },
    frozenBudgets: { source: 'docs/package-baseline.json', limits: { appBytes: 500, helperBytes: 80, zipBytes: 50, dmgBytes: 51 }, measured } }
  const packageFiles = (subdirectory, report) => {
    const bytes = json(report)
    const packageManifest = { name: 'package-manifest-arm64.json', bytes: Buffer.byteLength(bytes), sha256: sha(bytes) }
    return receipts(f, subdirectory, {
      delivery: ['delivery.json', { ...delivery, packageManifest }], build: ['build-manifest.json', manifest], package: [packageManifest.name, bytes],
    })
  }
  const size = files => f.record(task, plan, 'package-size', files)
  const current = await packageFiles('package-size', inventory)
  const measuredReceipt = expectRecord(await size(current), 'passed')
  assert.equal(measuredReceipt.facts.buildId, build.buildId)
  for (const [key, bytes] of Object.entries(measured)) assert.equal(measuredReceipt.facts[key], bytes)
  assert.deepEqual(measuredReceipt.facts.budgetMargins, { appBytes: 100, helperBytes: 0, zipBytes: 9, dmgBytes: 10 })
  assert.ok(expectRecord(await size({ delivery: current.delivery, build: current.build }), 'incomplete').facts.missingProof.includes('files.package'))
  expectError(await size(await packageFiles('wrong-build', { ...inventory, buildId: randomUUID() })), /package\.buildId/)
  const partial = structuredClone(inventory)
  delete partial.artifacts.zip
  assert.ok(expectRecord(await size(await packageFiles('partial-size', partial)), 'incomplete').facts.missingProof.includes('package.zipBytes'))
  const exceeded = structuredClone(inventory)
  exceeded.frozenBudgets.limits.helperBytes--
  assert.equal(expectRecord(await size(await packageFiles('over-budget', exceeded)), 'failed').facts.budgetMargins.helperBytes, -1)
  await writeFile(current.package, json({ ...inventory, appBytes: 401 }))
  expectError(await size(current), /packageManifest\.(bytes|sha256)/)
})

function installationReceipts(snapshot, buildId, historyState) {
  const transaction = randomUUID()
  const subdirectory = `oc-local-install-${transaction}`
  const request = {
    schema: 1, transaction, bundle: installedApp, version: snapshot.version, issued_at_ms: 1000, expires_at_ms: 61000,
    process: { pid: 1234, birth_seconds: 1, birth_fraction: 8, executable: `${installedApp}/Contents/MacOS/oc-chan` },
  }
  const ready = { enabled: true, installed: true, state: 'ready', reason: null }
  const readyReceipt = {
    request, checked_at_ms: 2000,
    evidence: {
      host_version: snapshot.version, renderer_entry: 'main:index.html:react-commit', renderer_committed: true, action_round_trip: true,
      partitions: { agents: ready, schedules: ready, events: ready, system: { enabled: false, installed: false, state: 'not-installed', reason: null } },
      history_entries: historyState === 'available' ? 2 : 0,
      history_reason: historyState === 'available' ? null : 'No history source is installed',
      ...(historyState ? { hermes_history: historyState } : {}),
    },
  }
  return {
    installation: ['installation.json', { schema: 2, source: { version: snapshot.version, digest: snapshot.sourceDigest }, target: installedApp, buildId }],
    installed: ['installed.json', { schema: 2, target: installedApp, version: snapshot.version, at: 2500, installed: true }],
    authorization: [path.join(subdirectory, 'authorization.json'), { schema: 1, request }],
    readiness: [path.join(subdirectory, 'receipt.json'), readyReceipt],
  }
}

test('installation history and build identity remain independent of temporary application cleanup', async t => {
  const f = await fixture(t)
  const task = 'install-cleanup'
  const buildId = randomUUID()
  const criteria = [
    ['ready', 'Application passes readiness', [{ id: 'local-install' }]],
    ['history', 'History loads', [{ id: 'local-install', expect: { historyState: 'available' } }]],
    ['specific-build', 'Requested build is installed', [{ id: 'local-install', expect: { buildId } }]],
    ['cleaned', 'Temporary copies are removed', [{ id: 'local-app-cleanup' }]],
  ].map(([id, observable, checks]) => ({ id, observable, checks, behavior: null, paths: ['package.json'] }))
  const { plan, snapshot } = await planned(f, task, [], { criteria })
  const validate = (subdirectory, id, history) => receipts(f, subdirectory, installationReceipts(snapshot, id, history))
  const recordInstall = files => f.record(task, plan, 'local-install', files)
  const status = async () => criteriaStatus(await query(f, task))
  let files = await validate('install-missing-history', buildId)
  assert.ok(expectRecord(await recordInstall(files), 'incomplete').facts.missingProof.includes('receipt.evidence.hermes_history'))
  assert.deepEqual(await status(), { ready: 'pending', history: 'pending', 'specific-build': 'pending', cleaned: 'pending' })

  files = await validate('install-unavailable-history', buildId, 'unavailable')
  assert.equal(expectRecord(await recordInstall(files), 'passed').facts.historyState, 'unavailable')
  assert.deepEqual(await status(), { ready: 'verified', history: 'failed', 'specific-build': 'verified', cleaned: 'pending' })

  const otherBuild = randomUUID()
  const other = await validate('install-other-build', otherBuild, 'available')
  const passed = expectRecord(await recordInstall(other), 'passed')
  assert.equal(passed.facts.version, snapshot.version)
  assert.equal(passed.facts.buildId, otherBuild)
  assert.equal(passed.facts.historyState, 'available')
  assert.equal(passed.facts.reactCommit, true)
  assert.equal(passed.facts.ipc, true)
  assert.deepEqual(await status(), { ready: 'verified', history: 'verified', 'specific-build': 'failed', cleaned: 'pending' })
  expectError(await recordInstall({ ...other, readiness: files.readiness }), /different operations/)
  const premature = installationReceipts(snapshot, buildId, 'available')
  premature.installed[1].at = premature.readiness[1].checked_at_ms - 1
  expectError(await recordInstall(await receipts(f, 'install-before-readiness', premature)), /committed before readiness/)
  const rejected = installationReceipts(snapshot, buildId, 'available')
  rejected.installed[1].installed = false
  expectRecord(await recordInstall(await receipts(f, 'install-rejected', rejected)), 'failed')
  assert.equal((await status()).ready, 'failed')

  const desired = await validate('install-specific-build', buildId, 'available')
  expectRecord(await recordInstall(desired), 'passed')
  const report = { root: f.root, apply: true, applications: [], instances: [] }
  const app = path.join(f.root, 'release/test build/OC Chan.app')
  const instance = path.join(f.root, '.dev-instances/instance-001')
  const recordCleanup = async (name, overrides) => f.record(task, plan, 'local-app-cleanup', await receipts(f, 'cleanup', { report: [name, { ...report, ...overrides }] }))
  const preview = expectRecord(await recordCleanup('preview.json', { apply: false, applications: [{ application: app, removed: false }] }), 'incomplete')
  assert.equal(preview.facts.apply, false)
  expectRecord(await recordCleanup('empty.json', {}), 'incomplete')
  expectRecord(await recordCleanup('retained-copy.json', { applications: [{ application: app, removed: false }] }), 'failed')
  expectError(await recordCleanup('snapshot.json', { applications: [{ application: path.join(f.root, 'release/test build/source-snapshot/release/OC Chan.app'), removed: true }] }), /outside its scan scope/)
  expectError(await recordCleanup('formal-app.json', { applications: [{ application: installedApp, removed: true }] }), /Invalid cleanup application path/)
  const otherWorktreeApp = path.join(f.directory, 'other worktree/release/OC Chan.app')
  expectError(await recordCleanup('foreign-worktree.json', { applications: [{ application: otherWorktreeApp, removed: true }] }), /Invalid cleanup application path/)
  const cleaned = expectRecord(await recordCleanup('applied.json', { applications: [{ application: app, removed: true }], instances: [{ instance, removed: true }] }), 'passed')
  assert.equal(cleaned.facts.sourceBound, false)
  assert.deepEqual(cleaned.facts.excluded, ['source-snapshot'])
  assert.deepEqual(cleaned.facts.items, [{ application: app, removed: true }, { instance, removed: true }])
  assert.equal(cleaned.facts.removedCount, 2)
  assert.deepEqual(await status(), { ready: 'verified', history: 'verified', 'specific-build': 'verified', cleaned: 'verified' })
})

test('GitHub main and preview or stable releases bind the remote ref, workflow and uploaded assets', async t => {
  const f = await fixture(t)
  const task = 'github-readback'
  const { plan, snapshot } = await planned(f, task, ['github-main', 'github-release'])
  assert.equal(snapshot.workspace.dirty, false)
  await f.write('uncommitted.txt', 'Uncommitted work cannot be asserted on GitHub main.\n')
  const dirty = await f.impact(task)
  assert.equal(dirty.snapshot.workspace.dirty, true)
  const main = await receipts(f, 'remote', { remote: ['main.txt', `${snapshot.head}\trefs/heads/main\n`] })
  assert.equal(expectRecord(await f.record(task, plan, 'github-main', main), 'passed').facts.head, snapshot.head)
  expectError(await f.record(task, dirty.plan, 'github-main', main), /requires a clean plan snapshot/)
  const wrongMain = await receipts(f, 'remote', { remote: ['wrong-main.txt', `${alternateHead}\trefs/heads/main\n`] })
  expectError(await f.record(task, plan, 'github-main', wrongMain), /main does not match the plan HEAD/)

  const number = 44
  const run = { headSha: snapshot.head, number, conclusion: 'success', url: `${github}/actions/runs/102`, jobs: [{ name: 'Publish checked macOS installers', conclusion: 'success' }] }
  const packageAssets = [`OC-Chan-${snapshot.version}-mac-arm64.zip`, `OC-Chan-${snapshot.version}-mac-arm64.dmg`, 'SHA256SUMS.txt']
    .map(name => ({ name, state: 'uploaded', digest: `sha256:${sha(name)}` }))
  const previewTag = `preview-${number}-${snapshot.head.slice(0, 7)}`
  const preview = { tagName: previewTag, isDraft: false, isPrerelease: true, url: `${github}/releases/tag/${previewTag}`, assets: packageAssets }
  const previewRef = `refs/tags/${previewTag}`
  const previewFiles = await receipts(f, 'preview', { run: ['run.json', run], release: ['release.json', preview], tag: ['tag.txt', `${snapshot.head}\t${previewRef}\n`] })
  const record = files => f.record(task, plan, 'github-release', files)
  const published = expectRecord(await record(previewFiles), 'passed')
  assert.equal(published.facts.tag, previewTag)
  assert.deepEqual(published.facts.assets.map(item => item.name), packageAssets.map(item => item.name))
  const wrongHead = await receipts(f, 'preview', { run: ['wrong-run.json', { ...run, headSha: alternateHead }] })
  expectError(await record({ ...previewFiles, ...wrongHead }), /run\.headSha/)
  const failedRun = await receipts(f, 'preview', { run: ['failed-run.json', { ...run, conclusion: 'failure', jobs: [{ ...run.jobs[0], conclusion: 'failure' }] }] })
  expectRecord(await record({ ...previewFiles, ...failedRun }), 'failed')

  const tag = `v${snapshot.version}`
  const ref = `refs/tags/${tag}`
  const appcast = { name: 'appcast.xml', state: 'uploaded', digest: `sha256:${sha('appcast.xml')}` }
  const stable = { tagName: tag, isDraft: false, isPrerelease: false, url: `${github}/releases/tag/${tag}`, assets: [...packageAssets, { ...appcast, digest: null }] }
  const annotatedTag = `${alternateHead}\t${ref}\n${snapshot.head}\t${ref}^{}\n`
  const stableFiles = await receipts(f, 'stable', { run: ['run.json', run], release: ['release.json', stable], tag: ['tag.txt', annotatedTag] })
  assert.ok(expectRecord(await record(stableFiles), 'incomplete').facts.missingProof.includes('appcast.xml.digest'))
  const api = await receipts(f, 'stable', { assets: ['api-release.json', { tag_name: tag, assets: [...packageAssets, appcast] }] })
  const stableReceipt = expectRecord(await record({ ...stableFiles, ...api }), 'passed')
  assert.equal(stableReceipt.facts.tag, tag)
  assert.equal(stableReceipt.facts.tagObject, alternateHead)
  assert.deepEqual(stableReceipt.facts.assets.at(-1), { name: 'appcast.xml', state: 'uploaded', sha256: sha('appcast.xml') })
  const wrongTag = await receipts(f, 'stable', { tag: ['wrong-tag.txt', `${alternateHead}\t${ref}\n`] })
  expectError(await record({ ...stableFiles, ...api, ...wrongTag }), /tag does not match the plan HEAD/)
  const badDigest = await receipts(f, 'stable', { assets: ['bad-api-release.json', { tag_name: tag, assets: [{ ...appcast, digest: 'sha256:bad' }] }] })
  expectError(await record({ ...stableFiles, ...badDigest }), /Invalid asset digest/)
})

test('worktree closeout records preflight, blockers and historical removal from the retained worktree', async t => {
  const f = await fixture(t)
  const handoffPath = 'docs/codex-handoffs/receipt-fixture.md'
  await f.write(handoffPath, '# Receipt fixture\n')
  f.git(['add', '--', handoffPath])
  f.git(['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Add closeout fixture handoff'])
  const remoteMain = f.git(['rev-parse', 'HEAD'])
  const blob = f.git(['rev-parse', `${remoteMain}:${handoffPath}`])
  const requested = path.join(f.directory, 'temporary worktree')
  f.git(['worktree', 'add', '--detach', requested, remoteMain])
  const target = await realpath(requested)
  const task = 'closeout'
  const { plan, snapshot } = await planned(f, task, ['worktree-closeout'], {}, target)
  const base = { root: f.root, target, head: snapshot.head, remoteMain, handoff: { path: handoffPath, blob }, blockers: [] }
  const record = report => f.record(task, plan, 'worktree-closeout', { report }, { cwd: f.root })
  const preflight = await receipts(f, 'closeout', { report: ['checked.json', { ...base, stage: 'checked', removed: false, removalState: null, receiptPath: null }] })
  expectRecord(await record(preflight.report), 'incomplete')
  const blockers = [{ code: 'handoff', message: 'Remote main has no matching handoff' }]
  const blocked = await receipts(f, 'closeout', { report: ['blocked.json', { ...base, stage: 'checked', removed: false, blockers }] })
  assert.deepEqual(expectRecord(await record(blocked.report), 'failed').facts.blockers, blockers)

  const common = await realpath(f.git(['rev-parse', '--path-format=absolute', '--git-common-dir']))
  const directory = path.join(common, 'task-closeouts')
  await mkdir(directory, { mode: 0o700 })
  const terminalReport = async fields => {
    const receiptPath = path.join(directory, `${randomUUID()}.json`)
    await writeFile(receiptPath, json({ ...base, stage: 'removed', removed: true,
      removalState: { directoryPresent: false, registered: false }, receiptPath, ...fields }), { mode: 0o600 })
    return receiptPath
  }
  assert.equal((await record(await terminalReport({}))).value.error, 'GRAPH_EVIDENCE_MISMATCH')
  const parked = path.join(f.directory, 'parked worktree')
  await rename(target, parked)
  try {
    assert.ok(f.git(['worktree', 'list', '--porcelain', '-z']).split('\0').includes(`worktree ${target}`))
    const partial = await receipts(f, 'closeout', { report: ['partial.json', { ...base, stage: 'remove-partial', removed: false,
      removalState: { directoryPresent: false, registered: true } }] })
    assert.equal(expectRecord(await record(partial.report), 'incomplete').facts.registered, true)
    expectError(await record(await terminalReport({})), /register|worktree/i)
  } finally {
    await rename(parked, target)
  }
  f.git(['worktree', 'remove', '--', target])
  assert.ok(!f.git(['worktree', 'list', '--porcelain', '-z']).split('\0').includes(`worktree ${target}`))
  expectError(await record(await terminalReport({ handoff: { path: handoffPath, blob: alternateHead } })), /handoff blob differs/)
  const closed = expectRecord(await record(await terminalReport({})), 'passed')
  assert.equal(closed.facts.handoffBlob, blob)
  assert.equal(closed.facts.registered, false)
  assert.equal(closed.facts.directoryPresent, false)
  const archived = await query(f, task)
  assert.equal(archived.snapshot.live, false)
  assert.ok(archived.deliveries.some(item => item.check === 'worktree-closeout' && item.status === 'passed'))
})

test('record rejects malformed input and enforces per-file and cumulative evidence budgets', async t => {
  const f = await fixture(t)
  const task = 'bad-receipts'
  const { plan } = await planned(f, task, ['tern-foreground'])
  const record = files => f.record(task, plan, 'tern-foreground', files)
  expectError(await record({ unexpected: path.join(f.directory, 'receipt.json') }), /Invalid evidence source/)
  expectError(await record({ native: 'relative.json' }), /Invalid evidence source/)
  expectError(await f.record(task, plan, 'tern-foreground', {}, { observedAt: 'invalid date' }), /observation time/)
  expectError(await f.graph(['record', task, '--plan', String(plan), '--check', 'tern-foreground', '--input', '-'], '{'), /Invalid UTF-8 JSON/)
  expectError(await record({ native: path.join(f.directory, 'missing.json') }), /ENOENT|missing/i)
  const malformed = await receipts(f, 'bad', { native: ['malformed.json', '{'] })
  expectError(await record(malformed), /JSON/i)
  const list = await receipts(f, 'bad', { native: ['list.json', '[]'] })
  expectError(await record(list), /must be a JSON object/)
  const maxFile = 8 * 1024 * 1024
  const oversized = await receipts(f, 'bad', { native: ['oversized.json', Buffer.alloc(maxFile + 1, 32)] })
  expectError(await record(oversized), /budget/i)
  const padded = Buffer.alloc(maxFile, 32)
  padded.write('{}')
  const total = await receipts(f, 'bad', { observation: ['observation.json', padded], native: ['native.json', padded], tern: ['inspect.json', {}] })
  expectError(await record(total), /budget/i)
})
