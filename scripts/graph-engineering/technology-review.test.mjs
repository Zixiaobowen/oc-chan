import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { sha256 } from '../rust-dependencies.mjs'
import { fixture } from './test-fixtures.mjs'
import { latestTechnologyVersion } from './technology-inventory.mjs'
import { collectTechnologyReview } from './technology-review.mjs'

const npmURL = 'https://registry.npmjs.org/example-widget/latest'
const cargoURL = 'https://index.crates.io/ex/am/example'
const rustURL = 'https://static.rust-lang.org/dist/channel-rust-stable.toml'
const nodeURL = 'https://nodejs.org/dist/index.json'
const sparkleURL = 'https://api.github.com/repos/sparkle-project/Sparkle/releases/latest'

test('official version sources select stable, available releases', async () => {
  const crate = (vers, yanked = false) => JSON.stringify({ name: 'example', vers, yanked })
  const cases = [
    [{ ecosystem: 'npm', name: 'example-widget' }, npmURL, JSON.stringify({ name: 'example-widget', version: '1.2.3' }), '1.2.3'],
    [{ ecosystem: 'cargo', name: 'example' }, cargoURL, [crate('1.9.0'), crate('1.10.0'), crate('2.0.0', true), crate('3.0.0-rc.1')].join('\n'), '1.10.0'],
    [{ ecosystem: 'rust' }, rustURL, '[pkg.rust]\nversion = "1.100.0 (abc 2026-11-01)"\n\n[pkg.rust.target]\n', '1.100.0'],
    [{ ecosystem: 'node' }, nodeURL, JSON.stringify([{ version: 'v27.1.0', lts: false }, { version: 'v26.2.0', lts: 'LTS' }, { version: 'v24.20.0', lts: 'LTS' }]), '26.2.0'],
    [{ ecosystem: 'sparkle' }, sparkleURL, JSON.stringify({ tag_name: 'v2.10.1', draft: false, prerelease: false }), '2.10.1'],
  ]
  for (const [component, url, body, version] of cases) {
    const fetcher = async observed => {
      assert.equal(observed, url)
      return new Response(body)
    }
    assert.deepEqual(await latestTechnologyVersion(component, { fetcher }), { version, url })
  }
  await assert.rejects(latestTechnologyVersion({ ecosystem: 'cargo', name: 'example' }, {
    fetcher: async () => new Response(null, { status: 429 }),
  }), /HTTP 429/)
})

test('a failed Cargo inventory still produces an incomplete technology report', async t => {
  const { directory, graph, write } = await fixture(t)
  const manifest = { name: 'oc-chan-fixture', version: '0.1.0' }
  write('package-lock.json', JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { '': manifest } }))
  write('crates/fixture/Cargo.toml', '[package\n')
  const output = path.join(directory, 'review.json')

  const failed = await graph(['technology-review', '--out', output])
  assert.equal(failed.code, 1, failed.stderr)
  assert.equal(failed.value.status, 'incomplete')
  assert.match(failed.value.incomplete[0], /^Technology inventory: cargo metadata unavailable \(/)
  const report = JSON.parse(readFileSync(output, 'utf8'))
  assert.equal(report.status, 'incomplete')
  assert.deepEqual(report.errors, failed.value.incomplete)
  assert.deepEqual(report.candidates, [])
})

test('a partial review preserves advisory tasks and imports each update once with source evidence', async t => {
  const { root, directory, graph, write, git } = await fixture(t)
  const manifest = { name: 'oc-chan-fixture', version: '0.1.0', dependencies: { 'example-widget': '1.2.0', 'example-zero': '0.22.1' } }
  const lock = { name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: {
    '': manifest, 'node_modules/example-widget': { version: '1.2.0' }, 'node_modules/example-zero': { version: '0.22.1' },
  } }
  write('package.json', JSON.stringify(manifest))
  write('package-lock.json', JSON.stringify(lock))
  write('.github/workflows/build.yml', "        node-version: '24.1.2'\n")
  write('resources/sparkle.json', '{"version":"2.10.1"}\n')
  git(['add', '--', 'package.json', 'package-lock.json', '.github/workflows/build.yml', 'resources/sparkle.json'])
  git(['commit', '--quiet', '--no-gpg-sign', '-m', 'Technology review fixture'])
  const advisoryURL = 'https://github.com/advisories/GHSA-xxxx-yyyy-zzzz'
  const report = await collectTechnologyReview(root, {
    async latestVersion(component) {
      switch (component.ecosystem) {
        case 'npm': return component.name === 'example-zero'
          ? { version: '0.23.0', url: 'https://registry.npmjs.org/example-zero/latest' }
          : { version: '1.2.1', url: npmURL }
        case 'node': return { version: '26.2.0', url: nodeURL }
        case 'sparkle': return { version: component.current, url: sparkleURL }
        case 'rust': throw new Error('Rust manifest unavailable')
        default: throw new Error(`Unexpected component ${component.ecosystem}`)
      }
    },
    npmAudit() {
      return { audit: { metadata: { vulnerabilities: { total: 1 } }, vulnerabilities: {
        'example-widget': { nodes: ['node_modules/example-widget'], via: [{ url: advisoryURL, severity: 'high' }] },
      } } }
    },
    rustAudit() {
      return { raw: { vulnerabilities: { list: [], count: 0 }, warnings: { unmaintained: [{
        advisory: { id: 'RUSTSEC-2026-9999' }, package: { name: 'example', version: '1.0.0' },
      }] }, database: { 'last-commit': 'a'.repeat(40) } } }
    },
  })
  assert.equal(report.status, 'incomplete')
  assert.equal(report.components.find(item => item.ecosystem === 'rust').error, 'Rust manifest unavailable')
  assert.deepEqual(report.candidates.map(item => [item.kind, item.target]), [
    ['security', 'GHSA-xxxx-yyyy-zzzz'], ['maintenance', 'RUSTSEC-2026-9999'], ['update', '1.2.1'],
    ['breaking-update', '26.2.0'], ['breaking-update', '0.23.0'],
  ])
  const file = write('review.json', JSON.stringify(report), directory)
  const security = report.candidates[0], update = report.candidates[2]
  const intake = item => graph(['technology-intake', item.id, '--input', file])

  write('package-lock.json', `${JSON.stringify(lock)}\n`)
  const stale = await intake(security)
  assert.equal(stale.code, 2)
  assert.equal(stale.value.error, 'GRAPH_SOURCE_CHANGED')
  assert.equal((await graph(['query', security.id])).value.error, 'GRAPH_TASK_NOT_FOUND')
  git(['restore', '--worktree', '--', 'package-lock.json'])

  const accepted = await intake(security)
  assert.equal(accepted.code, 0, accepted.stderr)
  assert.equal(accepted.value.reused, false)
  assert.equal(accepted.value.revision, 1)
  assert.equal(accepted.value.requirement.source.ref, advisoryURL)
  assert.deepEqual(accepted.value.requirement.criteria[0].checks, [
    { id: 'ci-js', expect: { exitCode: 0 } },
    { id: 'local-delivery', expect: { dependenciesValidation: 'verified' } },
  ])
  const secondFile = write('second-review.json', `${JSON.stringify(report, null, 2)}\n`, directory)
  const duplicate = await graph(['technology-intake', security.id, '--input', secondFile])
  assert.equal(duplicate.code, 0, duplicate.stderr)
  assert.equal(duplicate.value.reused, true)
  assert.equal(duplicate.value.revision, 1)
  assert.equal((await intake(update)).code, 0)

  const query = await graph(['query', security.id])
  assert.equal(query.code, 0, query.stderr)
  assert.equal(query.value.requirements.length, 1)
  const digest = sha256(readFileSync(file))
  const observation = `technology-observation:${digest}:${security.id}`
  const component = 'technology:npm:example-widget'
  const hasEdge = (from, relation, to) => query.value.edges.some(edge => edge.from === from && edge.relation === relation && edge.to === to)
  assert.equal(query.value.nodes.find(node => node.id === observation).status, 'incomplete')
  assert.ok(hasEdge(`task:${security.id}`, 'has_requirement', `requirement:${security.id}:1`))
  assert.ok(hasEdge(`requirement:${security.id}:1`, 'derived_from', observation))
  assert.ok(hasEdge(observation, 'concerns', component))
  assert.ok(hasEdge(component, 'tracked_in', 'file:package-lock.json'))
  assert.equal(query.value.requirements[0].source.review.reportSha256, digest)
})
