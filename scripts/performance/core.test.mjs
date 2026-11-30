import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { EvidenceLog, Distribution, until } from './core.mjs'
import { gunzipSync } from 'node:zlib'

test('gzip evidence round trips ordered JSONL across chunks and accounts actual disk bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'occhan-gzip-test-'))
  t.after(() => rm(root, { recursive: true }))
  const log = new EvidenceLog(path.join(root, 'evidence'), { gzip: true, chunkBytes: 256 })
  await log.initialize()
  const expected = Array.from({ length: 100 }, (_, sequence) => ({ sequence, message: 'bounded evidence' }))
  for (const row of expected) await log.append(row)
  await log.close()
  let disk = 0, raw = 0
  const rows = []
  for (const file of (await readdir(log.directory)).sort()) {
    assert.match(file, /\.jsonl\.gz$/)
    const compressed = await readFile(path.join(log.directory, file))
    const text = gunzipSync(compressed).toString()
    disk += compressed.length; raw += Buffer.byteLength(text)
    rows.push(...text.trim().split('\n').map(JSON.parse))
  }
  assert.deepEqual(rows, expected)
  assert.equal(log.bytes, disk)
  assert.equal(log.rawBytes, raw)
  assert.equal(log.queued, 0)
})

test('gzip rejects compressed disk overflow and a real destination creation failure', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'occhan-gzip-failure-'))
  t.after(() => rm(root, { recursive: true }))
  const capped = new EvidenceLog(path.join(root, 'capped'), { gzip: true, maxBytes: 16, chunkBytes: 16 })
  await capped.initialize()
  await capped.append([1])
  await assert.rejects(capped.close(), /budget exceeded/)
  assert.ok(capped.bytes <= 16)
  assert.equal(capped.file, undefined)
  const broken = new EvidenceLog(path.join(root, 'removed'), { gzip: true })
  await broken.initialize()
  await rm(broken.directory, { recursive: true })
  await assert.rejects(broken.append([1]), /ENOENT/)
  await assert.rejects(broken.close(), /ENOENT/)
  assert.equal(broken.queued, 0)
})

test('gzip propagates a real file-descriptor write failure and releases its compressor', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'occhan-gzip-write-failure-'))
  t.after(() => rm(root, { recursive: true }))
  const log = new EvidenceLog(path.join(root, 'evidence'), { gzip: true })
  await log.initialize()
  await log.append({ sequence: 1 })
  await log.file.close()
  await assert.rejects(log.close(), /closed|EBADF/i)
  assert.equal(log.file, undefined)
  assert.equal(log.compressor, undefined)
  assert.equal(log.queued, 0)
})

test('evidence rotates without overwriting and rejects a record before exceeding the total budget', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'occhan-evidence-test-'))
  try {
    const log = new EvidenceLog(path.join(root, 'evidence'), { maxBytes: 60, chunkBytes: 30 })
    await log.initialize()
    await Promise.all([log.append({ sequence: 1 }), log.append({ sequence: 2 }), log.append({ sequence: 3 })])
    await assert.rejects(log.append({ sequence: 4, rejected: true }), /budget exceeded/)
    await assert.rejects(log.close(), /budget exceeded/)
    const rows = []
    let size = 0
    for (const file of (await readdir(log.directory)).sort()) {
      const text = await readFile(path.join(log.directory, file), 'utf8')
      size += Buffer.byteLength(text)
      assert.ok(Buffer.byteLength(text) <= 30)
      rows.push(...text.trim().split('\n').map(JSON.parse))
    }
    assert.deepEqual(rows, [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }])
    assert.ok(size <= 60)
  } finally { await rm(root, { recursive: true }) }
})

test('latency quantiles preserve overflow and reject invalid clocks', () => {
  const values = new Distribution()
  for (let index = 1; index <= 100; index++) values.add(index)
  assert.deepEqual([values.percentile(.5), values.percentile(.95), values.percentile(.99)], [50, 95, 99])
  values.add(60001)
  assert.equal(values.result().overflow, 1)
  assert.equal(values.percentile(1), null)
  assert.throws(() => values.add(-1), /Invalid duration/)
})


test('cancelled waits stop before evaluating another condition', async () => {
  const controller = new AbortController()
  let calls = 0
  const waiting = until(() => { calls++; controller.abort(new Error('cancelled measurement')); return false }, { signal: controller.signal, interval: 1 })
  await assert.rejects(waiting, /cancelled measurement/)
  assert.equal(calls, 1)
})

const run = promisify(execFile)
const compare = fileURLToPath(new URL('./compare.mjs', import.meta.url))

async function comparisonFixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'occhan-frozen-comparison-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const candidate = path.join(root, 'candidate'), baseline = path.join(root, 'baseline')
  const output = path.join(root, 'result'), launches = path.join(root, 'launches')
  const shared = 'scripts/performance/shared.ts', original = 'export const workload = 32\n'
  const git = async (cwd, ...args) => (await run('git', args, { cwd, timeout: 10_000 })).stdout.trim()
  await mkdir(path.join(candidate, 'scripts/performance'), { recursive: true })
  await git(candidate, 'init', '--quiet')
  await writeFile(path.join(candidate, '.gitattributes'), `${shared} text eol=lf\n`)
  await writeFile(path.join(candidate, shared), original)
  await writeFile(path.join(candidate, 'scripts/performance/run.mjs'), `
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
const options = Object.fromEntries(process.argv.slice(2).flatMap((value, index, args) => index % 2 ? [] : [[value.slice(2), args[index + 1]]]))
const label = path.basename(process.cwd())
await appendFile(process.env.OC_TEST_COMPARE_LAUNCHES, label + '\\n')
const source = await readFile(path.join(process.env.OC_CHAN_COMPARE_CANDIDATE, ${JSON.stringify(shared)}))
const sha256 = createHash('sha256').update(source).digest('hex')
const run = {
  viewport: { width: 800, height: 600, devicePixelRatio: 1 }, settingsObserved: { theme: 'light' },
  workload: { measuredSeconds: 1, sources: [{ file: 'shared.ts', sha256 }] }, workloadExecuted: { written: 32 },
  fixtureDiscovery: { sessions: 32, processes: 4 }, counters: { expected: 32, read: 32, published: 32, received: 32, committed: 32 },
  latencyMs: { eventToCommit: {} }, collectionMs: {}, traffic: {}, inputToNextCommitMs: {}, interactionRoundTripMs: {}
}
await mkdir(options.out)
await writeFile(path.join(options.out, 'result.json'), JSON.stringify({ complete: true, host: { arch: process.arch, memoryBytes: 1 }, options, runs: [run] }))
if (label === process.env.OC_TEST_COMPARE_MUTATE_AT) {
  const baseline = process.env.OC_TEST_COMPARE_BASELINE
  if (process.env.OC_TEST_COMPARE_REWRITE_EOL === '1') {
    const filename = path.join(baseline, ${JSON.stringify(shared)})
    await writeFile(filename, (await readFile(filename, 'utf8')).replaceAll('\\n', '\\r\\n'))
    // Normalize the index entry and refresh its stat cache without changing the working bytes.
    execFileSync('git', ['add', '--', ${JSON.stringify(shared)}], { cwd: baseline })
    execFileSync('git', ['--no-optional-locks', 'diff-files', '--quiet'], { cwd: baseline })
    execFileSync('git', ['--no-optional-locks', 'diff-index', '--cached', '--quiet', 'HEAD'], { cwd: baseline })
  } else {
    const commit = process.env.OC_TEST_COMPARE_SWITCH_COMMIT
    if (commit) execFileSync('git', ['checkout', '--quiet', '--detach', commit], { cwd: baseline })
    else await writeFile(path.join(baseline, 'scripts/performance/new source.ts'), 'untracked')
  }
}
`)
  await git(candidate, 'add', '.')
  const author = ['-c', 'user.name=Comparison Test', '-c', 'user.email=compare@example.invalid']
  await git(candidate, ...author, 'commit', '--quiet', '--no-gpg-sign', '-m', 'reviewed source')
  const commit = await git(candidate, 'rev-parse', 'HEAD')
  await git(candidate, ...author, 'commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', 'same files, different commit')
  const sameTreeCommit = await git(candidate, 'rev-parse', 'HEAD')
  await git(candidate, 'worktree', 'add', '--quiet', '--detach', baseline, commit)
  const launch = (env = {}) => run(process.execPath, [compare, '--baseline-root', baseline, '--baseline-commit', commit,
    '--candidate-root', candidate, '--out', output], {
    cwd: root, timeout: 30_000, env: { ...process.env, OC_TEST_COMPARE_LAUNCHES: launches, OC_TEST_COMPARE_BASELINE: baseline, ...env }
  })
  return { baseline, candidate, output, launches, shared, original, git, launch, commit, sameTreeCommit }
}

test('comparison rejects an unfrozen baseline before either measurement launches', async t => {
  const cases = [
    ['staged with restored working bytes', /Baseline index or worktree contains tracked changes/, async f => {
      await writeFile(path.join(f.baseline, f.shared), 'staged change')
      await f.git(f.baseline, 'add', f.shared)
      await writeFile(path.join(f.baseline, f.shared), f.original)
    }],
    ['unstaged', /Baseline index or worktree contains tracked changes/, async f => {
      await writeFile(path.join(f.baseline, f.shared), 'working change')
    }],
    ['assume-unchanged with a working change', /Baseline index hides worktree changes/, async f => {
      await f.git(f.baseline, 'update-index', '--assume-unchanged', f.shared)
      await writeFile(path.join(f.baseline, f.shared), 'hidden working change')
    }],
    ['untracked source', /Baseline contains relevant untracked source files/, async f => {
      await writeFile(path.join(f.baseline, 'scripts/performance/new source.ts'), 'untracked')
    }],
    ['attached branch at the expected commit', /separately prepared detached worktree/, async f => {
      await f.git(f.baseline, 'checkout', '--quiet', '-b', 'attached-baseline')
    }],
    ['same tree at the wrong commit', /Reviewed baseline commit changed/, async f => {
      await f.git(f.baseline, 'checkout', '--quiet', '--detach', f.sameTreeCommit)
    }]
  ]
  for (const [name, failure, mutate] of cases) await t.test(name, async t => {
    const f = await comparisonFixture(t)
    await mutate(f)
    await assert.rejects(f.launch(), failure)
    await assert.rejects(lstat(f.launches), { code: 'ENOENT' })
    await assert.rejects(lstat(f.output), { code: 'ENOENT' })
  })
})

test('comparison rechecks baseline commit and cleanliness after each stage', async t => {
  for (const stage of ['baseline', 'candidate']) await t.test(stage, async t => {
    const f = await comparisonFixture(t)
    const env = { OC_TEST_COMPARE_MUTATE_AT: stage }
    if (stage === 'baseline') env.OC_TEST_COMPARE_SWITCH_COMMIT = f.sameTreeCommit
    await assert.rejects(f.launch(env), stage === 'baseline' ? /Reviewed baseline commit changed/ : /Baseline contains relevant untracked source files/)
    assert.equal(await readFile(f.launches, 'utf8'), stage === 'baseline' ? 'baseline\n' : 'baseline\ncandidate\n')
    await assert.rejects(lstat(path.join(f.output, 'comparison.json')), { code: 'ENOENT' })
  })
})

test('comparison detects a byte change in baseline source even when Git treats its line endings as clean', async t => {
  const f = await comparisonFixture(t)
  await assert.rejects(f.launch({ OC_TEST_COMPARE_MUTATE_AT: 'baseline', OC_TEST_COMPARE_REWRITE_EOL: '1' }), /Baseline source changed after the baseline stage/)
  assert.equal(await readFile(path.join(f.baseline, f.shared), 'utf8'), f.original.replaceAll('\n', '\r\n'))
  assert.equal(await readFile(f.launches, 'utf8'), 'baseline\n')
})

test('comparison accepts a dirty candidate and records its actual shared source and workload', async t => {
  const f = await comparisonFixture(t)
  const modified = `${f.original}// candidate change\n`
  await writeFile(path.join(f.candidate, f.shared), modified)
  await mkdir(path.join(f.baseline, 'out'))
  await writeFile(path.join(f.baseline, 'out', 'generated.sample'), 'generated')
  await f.launch()
  assert.equal(await readFile(f.launches, 'utf8'), 'baseline\ncandidate\n')
  const report = JSON.parse(await readFile(path.join(f.output, 'comparison.json'), 'utf8'))
  assert.equal(report.baselineProvenance.commit, f.commit)
  assert.match(report.candidateProvenance.status, / M scripts\/performance\/shared\.ts/)
  const sha256 = createHash('sha256').update(modified).digest('hex')
  assert.equal(report.candidateProvenance.files.find(file => file.path === f.shared).sha256, sha256)
  assert.deepEqual(report.alignedRuns.map(({ expectedEvents, workload }) => [expectedEvents, workload.sources[0].sha256]), [[32, sha256]])
  assert.deepEqual(report.order, ['baseline', 'candidate'])
})

