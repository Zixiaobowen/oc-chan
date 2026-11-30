import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { inspectReleasePublication, publishRelease } from './publish-release.mjs'
import { publicationInfo, releaseRepository } from './release-config.mjs'
import { prepareRelease } from './prepare-release.mjs'
import { appcast, publicKey } from './sparkle-test-fixture.mjs'

const fixtureToken = ['isolated', 'test', 'token'].join('-')
const previewEnv = { GITHUB_REPOSITORY: releaseRepository, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: `abcdef0${'1'.repeat(33)}`, GITHUB_RUN_NUMBER: '42' }
const defaultCommit = '1'.repeat(40)
const isReadOnly = event => event.startsWith('GET ') || event.startsWith('QUERY ')
const success = () => ({ status: 0, stdout: '', stderr: '' })
const failure = message => ({ status: 1, stdout: '', stderr: message })
const response = (status, data) => ({
  status: status >= 400 ? 1 : 0,
  stdout: `HTTP/2.0 ${status} ${status === 404 ? 'Not Found' : 'Response'}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(data)}`,
  stderr: status >= 400 ? `gh: ${data?.message} (HTTP ${status})` : '',
})

// Stateful, isolated GitHub transport. Uploads consume the actual local files;
// public visibility, existing tags and Latest are independent server state.
function github(options = {}) {
  const releases = new Map()
  const tags = new Map((options.tags ?? []).map(tag => [tag, { type: 'commit', sha: defaultCommit }]))
  const annotatedTags = new Map()
  const events = []
  let nextId = 1
  let latestId = null
  let latestReads = 0
  let releaseQueries = 0
  function seed(tag, { draft = false, prerelease = false, latest = false, commit = defaultCommit } = {}) {
    const release = { id: nextId++, tag_name: tag, draft, prerelease, target_commitish: commit, assets: [] }
    releases.set(tag, release)
    if (!draft && !tags.has(tag)) tags.set(tag, { type: 'commit', sha: commit })
    if (latest) latestId = release.id
    return release
  }
  if (options.latest) seed(options.latest, { latest: true })
  const state = { releases, tags, annotatedTags, events, seed, get latest() { return [...releases.values()].find(release => release.id === latestId) ?? null } }
  state.run = (command, args, config) => {
    assert.equal(command, 'gh')
    assert.equal(config.env.GH_HOST, 'github.com')
    assert.equal(config.env.GH_REPO, releaseRepository)
    assert.equal(config.env.GH_TOKEN, fixtureToken)
    assert.ok(config.maxBuffer <= 1024 * 1024)
    assert.ok(config.timeout > 0)
    const [kind, action, tag] = args
    if (kind === 'api') {
      assert.ok(args.includes('--include'))
      assert.equal(args[args.indexOf('--hostname') + 1], 'github.com')
      if (action === 'graphql') {
        assert.ok(args.some(value => value.startsWith('query=query(')))
        assert.ok(!args.includes('--method'))
        const name = args.find(value => value.startsWith('tag='))?.slice(4)
        events.push(`QUERY release ${name}`)
        releaseQueries += 1
        const override = options.releaseQueryResponse?.(releaseQueries, state)
        if (override) return override
        const release = releases.get(name)
        return response(200, { data: { repository: { release: release ? { databaseId: release.id, tagName: release.tag_name, isDraft: release.draft, isPrerelease: release.prerelease } : null } } })
      }
      assert.equal(args[args.indexOf('--method') + 1], 'GET')
      assert.ok(action.startsWith(`repos/${releaseRepository}`))
      const path = action.replace(`repos/${releaseRepository}`, '')
      events.push(`GET ${path}`)
      if (path === '') return response(200, { full_name: options.repositoryName ?? releaseRepository, private: options.private ?? false })
      if (path === '/releases/latest') {
        latestReads += 1
        const override = options.latestResponse?.(latestReads, state)
        if (override) return override
        return state.latest ? response(200, state.latest) : response(404, { message: 'Not Found' })
      }
      if (path.startsWith('/git/ref/tags/')) {
        const name = decodeURIComponent(path.slice('/git/ref/tags/'.length))
        return tags.has(name) ? response(200, { ref: `refs/tags/${name}`, object: tags.get(name) }) : response(404, { message: 'Not Found' })
      }
      if (path.startsWith('/git/tags/')) {
        const sha = path.slice('/git/tags/'.length)
        return annotatedTags.has(sha) ? response(200, { sha, object: annotatedTags.get(sha) }) : response(404, { message: 'Not Found' })
      }
      const release = path.startsWith('/releases/tags/')
        ? releases.get(decodeURIComponent(path.slice('/releases/tags/'.length)))
        : [...releases.values()].find(item => path === `/releases/${item.id}`)
      if (!release || (path.startsWith('/releases/tags/') && release.draft)) return response(404, { message: 'Not Found' })
      const snapshot = structuredClone(release)
      if (!release.draft) options.publishedReadback?.(snapshot)
      return response(200, snapshot)
    }
    assert.equal(kind, 'release')
    events.push(`${action} ${tag}`)
    if (action === 'create') {
      if (releases.has(tag)) return failure('Release already exists')
      if (args.includes('--verify-tag') && !tags.has(tag)) return failure('Release tag does not exist')
      assert.ok(args.includes('--draft'))
      assert.ok(args.includes('--latest=false'))
      const target = args.includes('--target') ? args[args.indexOf('--target') + 1] : defaultCommit
      const draft = seed(tag, { draft: true, prerelease: args.includes('--prerelease'), commit: target })
      draft.name = args[args.indexOf('--title') + 1]
      assert.equal(args[args.indexOf('--notes-file') + 1], '-')
      draft.body = config.input
      return success()
    }
    const release = releases.get(tag)
    assert.ok(release, `unknown release ${tag}`)
    if (action === 'upload') {
      assert.equal(release.draft, true)
      assert.ok(!args.includes('--clobber'))
      for (const path of args.slice(3)) {
        const name = basename(path)
        if (release.assets.some(asset => asset.name === name)) return failure('Asset already exists')
        const content = readFileSync(path)
        release.assets.push({ name, size: content.length, state: 'uploaded', digest: `sha256:${createHash('sha256').update(content).digest('hex')}` })
        if (options.uploadFailure) return failure('Upload interrupted by network failure')
      }
      options.uploaded?.(release, state)
      return success()
    }
    assert.equal(action, 'edit')
    assert.ok(args.includes('--draft=false'))
    // Publishing mutates server state before responding, even if the response
    // is subsequently lost. This models the ambiguous outcome case.
    release.draft = false
    release.prerelease = args.includes('--prerelease=true')
    if (!tags.has(tag)) tags.set(tag, { type: 'commit', sha: release.target_commitish })
    if (args.includes('--latest=true') && !options.ignoreLatest) {
      assert.equal(release.prerelease, false)
      latestId = release.id
    }
    options.published?.(release, state)
    return options.publishResponseLost ? failure('Connection reset after request was sent') : success()
  }
  return state
}

async function fixture(t, version = '1.2.3', serverOptions = {}, previewEvent) {
  const root = await mkdtemp(join(tmpdir(), 'oc-chan-publish-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = join(root, 'input'), directory = join(root, 'prepared')
  await mkdir(input)
  const env = { GH_TOKEN: fixtureToken, ...(previewEvent ? { ...previewEnv, GITHUB_EVENT_NAME: previewEvent } : { GITHUB_REPOSITORY: releaseRepository, GITHUB_EVENT_NAME: 'push', GITHUB_REF: `refs/tags/v${version}` }) }
  const info = publicationInfo(version, env)
  const names = ['SHA256SUMS.txt', ...(!info.prerelease ? [info.metadataName] : []), `OC-Chan-${version}-mac-arm64.dmg`, `OC-Chan-${version}-mac-arm64.zip`]
  const manifest = { schema: 2, arch: 'arm64', version, artifacts: {} }, sums = []
  for (const extension of ['zip', 'dmg']) {
    const name = `OC-Chan-${version}-mac-arm64.${extension}`, content = Buffer.from(`release fixture ${version} ${name}\n`)
    await writeFile(join(input, name), content)
    const sha256 = createHash('sha256').update(content).digest('hex')
    const sha512 = createHash('sha512').update(content).digest('base64')
    sums.push(`${sha256}  ${name}\n`)
    manifest.artifacts[extension] = { path: name, bytes: content.length, digest: extension === 'zip' ? sha512 : sha256 }
    if (extension === 'zip' && !info.prerelease) await writeFile(join(input, info.metadataName), appcast(content, version))
  }
  await writeFile(join(input, 'SHA256SUMS.txt'), sums.join(''))
  await writeFile(join(input, 'package-manifest-arm64.json'), JSON.stringify(manifest))
  await prepareRelease({ version, tag: info.tag, env, inputs: { arm64: input }, output: directory, publicKey })
  const sizes = new Map(), digests = new Map()
  for (const name of names) {
    const content = await readFile(join(directory, name))
    sizes.set(name, content.length)
    digests.set(name, `sha256:${createHash('sha256').update(content).digest('hex')}`)
  }
  const remote = github({ tags: info.prerelease ? [] : [info.tag], ...serverOptions })
  const notesFile = join(root, 'release-notes.md')
  await writeFile(notesFile, `# OC Chan ${version}\n\n修复更新检查；保留用户的设置。\n`)
  const options = { directory, version, tag: info.tag, notesFile, env, publicKey }
  const inspect = async (overrides = {}) => {
    const before = remote.events.length
    const snapshot = () => structuredClone({ releases: [...remote.releases], tags: [...remote.tags], annotatedTags: [...remote.annotatedTags], latest: remote.latest })
    const remoteBefore = snapshot()
    try {
      return await inspectReleasePublication({ directory, tag: info.tag, expectedCommit: info.commit ?? defaultCommit, env, publicKey, ...overrides }, (command, args, config) => {
        assert.equal(args[0], 'api', 'inspection must only use read-only queries')
        return remote.run(command, args, config)
      })
    } finally {
      assert.deepEqual(snapshot(), remoteBefore)
      assert.ok(remote.events.slice(before).every(isReadOnly))
    }
  }
  return { remote, options, info, sizes, digests, inspect, publish: () => publishRelease(options, remote.run) }
}

test('stable publication preserves reviewed notes and explains Ed25519 versus Gatekeeper', async t => {
  const f = await fixture(t)
  const notes = '# Release\n\n修复路径处理：`$(touch should-not-exist)` 和 $HOME。\n'
  await writeFile(f.options.notesFile, notes)
  f.options.env.GITHUB_EVENT_NAME = 'workflow_dispatch'
  await f.publish()
  assert.ok(f.remote.releases.get(f.info.tag).body.startsWith(notes))
  assert.match(f.remote.releases.get(f.info.tag).body, /Ed25519.*Gatekeeper/s)
  assertPublic(f, f.info.tag)
})

for (const [name, change] of [
  ['missing', file => rm(file)],
  ['empty', file => writeFile(file, ' \n')],
  ['oversized', file => writeFile(file, 'x'.repeat(64 * 1024 + 1))],
]) test(`stable refuses ${name} release notes before remote writes`, async t => {
  const f = await fixture(t)
  await change(f.options.notesFile)
  await assert.rejects(f.publish())
  assert.deepEqual(f.remote.events, [])
})

for (const preview of [false, true]) {
  for (const [name, mutate, expected] of [
    ['ZIP changed after preparation', async directory => {
      const path = join(directory, 'OC-Chan-1.2.3-mac-arm64.zip'), content = await readFile(path)
      content[0] ^= 1
      await writeFile(path, content)
    }, /SHA256 mismatch|Ed25519 signature mismatch/],
    ['wrong checksum', async directory => {
      const path = join(directory, 'SHA256SUMS.txt')
      await writeFile(path, (await readFile(path, 'utf8')).replace(/^[a-f0-9]{64}/, '0'.repeat(64)))
    }, /SHA256 mismatch/],
    ['missing checksum entry', async directory => {
      const path = join(directory, 'SHA256SUMS.txt')
      await writeFile(path, `${(await readFile(path, 'utf8')).split('\n')[0]}\n`)
    }, /Missing SHA256SUMS/],
    ['duplicate checksum entry', async directory => {
      const path = join(directory, 'SHA256SUMS.txt'), text = await readFile(path, 'utf8')
      await writeFile(path, text + text.split('\n')[0] + '\n')
    }, /duplicate SHA256SUMS/],
    ['oversized checksums', directory => writeFile(join(directory, 'SHA256SUMS.txt'), ' '.repeat(64 * 1024 + 1)), /budget/],
    ...['zip', 'dmg'].map(extension => [`oversized ${extension}`, directory => truncate(join(directory, `OC-Chan-1.2.3-mac-arm64.${extension}`), 512 * 1024 * 1024 + 1), /512MiB|budget/]),
  ]) test(`${preview ? 'preview' : 'stable'} rejects ${name} before any external call`, async t => {
    const f = await fixture(t, '1.2.3', {}, preview ? 'push' : undefined)
    await mutate(f.options.directory)
    await assert.rejects(f.publish(), expected)
    assert.deepEqual(f.remote.events, [])
    assert.equal(f.remote.releases.size, 0)
  })
}

test('stable rejects tampered appcast before any external call', async t => {
  const f = await fixture(t), path = join(f.options.directory, 'appcast.xml')
  await writeFile(path, (await readFile(path, 'utf8')).replace('更新说明', '篡改说明'))
  await assert.rejects(f.publish(), /signature/)
  assert.deepEqual(f.remote.events, [])
})

test('stable rejects oversized appcast before any external call', async t => {
  const f = await fixture(t)
  await writeFile(join(f.options.directory, 'appcast.xml'), ' '.repeat(256 * 1024 + 1))
  await assert.rejects(f.publish(), /budget/)
  assert.deepEqual(f.remote.events, [])
})

function assertPublic(fixture, latestTag) {
  const release = fixture.remote.releases.get(fixture.info.tag)
  assert.equal(release.draft, false)
  assert.equal(release.prerelease, fixture.info.prerelease)
  assert.equal(release.tag_name, fixture.info.tag)
  assert.deepEqual(new Map(release.assets.map(asset => [asset.name, asset.size])), fixture.sizes)
  assert.deepEqual(new Map(release.assets.map(asset => [asset.name, asset.digest])), fixture.digests)
  assert.ok(release.assets.every(asset => asset.state === 'uploaded'))
  assert.equal(fixture.remote.latest?.tag_name ?? null, latestTag)
  const events = fixture.remote.events
  const upload = events.indexOf(`upload ${fixture.info.tag}`)
  const draftCheck = events.indexOf(`GET /releases/${release.id}`, upload + 1)
  const latestCheck = events.indexOf('GET /releases/latest', draftCheck + 1)
  const publish = events.indexOf(`edit ${fixture.info.tag}`)
  const publicCheck = events.indexOf(`GET /releases/${release.id}`, publish + 1)
  const latestReadback = events.indexOf('GET /releases/latest', publicCheck + 1)
  assert.ok(upload >= 0 && draftCheck > upload && latestCheck > draftCheck && publish > latestCheck && publicCheck > publish && latestReadback > publicCheck)
}

for (const preview of [false, true]) test(`${preview ? 'preview' : 'stable'} resolves private draft by ID when REST tags cannot see it`, async t => {
  const f = await fixture(t, '1.2.3', {}, preview ? 'push' : undefined)
  await f.publish()
  assertPublic(f, preview ? null : f.info.tag)
  const release = f.remote.releases.get(f.info.tag), events = f.remote.events
  assert.equal(events.filter(event => event === `QUERY release ${f.info.tag}`).length, 2)
  assert.ok(events.includes(`GET /releases/${release.id}`))
  assert.ok(!events.includes(`GET /releases/tags/${f.info.tag}`))
})

for (const preview of [false, true]) for (const stage of ['draft', 'published']) for (const corruption of ['same-size content', 'missing digest']) {
  test(`${preview ? 'preview' : 'stable'} ${stage} rejects ${corruption} digest without rollback`, async t => {
    const corrupt = release => {
      const asset = release.assets[0]
      if (corruption === 'missing digest') delete asset.digest
      else asset.digest = `sha256:${createHash('sha256').update(Buffer.alloc(asset.size)).digest('hex')}`
    }
    const f = await fixture(t, '1.2.3', stage === 'draft' ? { uploaded: corrupt } : { publishedReadback: corrupt }, preview ? 'push' : undefined)
    await assert.rejects(f.publish(), error => {
      assert.match(error.message, new RegExp(`verifying ${stage}.*SHA256 digest mismatch.*Remote state was not rolled back`))
      return true
    })
    const release = f.remote.releases.get(f.info.tag)
    assert.deepEqual(new Map(release.assets.map(asset => [asset.name, asset.size])), f.sizes)
    assert.equal(release.draft, stage === 'draft')
    assert.equal(f.remote.events.filter(event => event === `edit ${f.info.tag}`).length, stage === 'draft' ? 0 : 1)
    assert.ok(f.remote.events.every(event => !event.startsWith('delete ')))
  })
}

for (const [name, payload, message] of [
  ['resolver errors with null data', { data: { repository: { release: null } }, errors: [{ message: 'Forbidden' }] }, /GraphQL release lookup failed/],
  ['partial resolver errors', { data: { repository: { release: { databaseId: 1, tagName: 'v1.2.3', isDraft: true, isPrerelease: false } } }, errors: [{ message: 'Unavailable' }] }, /GraphQL release lookup failed/],
  ['missing repository', { data: { repository: null } }, /Invalid GraphQL release lookup/],
  ['missing release field', { data: { repository: {} } }, /Invalid GraphQL release lookup/],
  ['invalid release identity', { data: { repository: { release: { databaseId: 0, tagName: 'v1.2.3', isDraft: true, isPrerelease: false } } } }, /Invalid GraphQL release identity/],
]) test(`release lookup rejects ${name} without creating a draft`, async t => {
  const f = await fixture(t, '1.2.3', { releaseQueryResponse: () => response(200, payload) })
  await assert.rejects(f.publish(), message)
  assert.equal(f.remote.releases.size, 0)
  assert.ok(f.remote.events.every(isReadOnly))
})

test('failure to resolve the created draft retains it privately without upload', async t => {
  const f = await fixture(t, '1.2.3', { releaseQueryResponse: count => count === 2 ? response(200, { data: { repository: { release: null } } }) : undefined }, 'push')
  await assert.rejects(f.publish(), /resolving created draft.*identity or state mismatch.*Remote state was not rolled back/)
  const draft = f.remote.releases.get(f.info.tag)
  assert.equal(draft.draft, true)
  assert.equal(draft.assets.length, 0)
  assert.ok(!f.remote.events.includes(`upload ${f.info.tag}`))
  assert.equal(f.remote.latest, null)
})

for (const event of ['push', 'workflow_dispatch']) for (const isPrivate of [false, true]) {
  test(`${event} main preview publishes three assets in ${isPrivate ? 'private' : 'public'} repository without changing same-version Latest`, async t => {
    const f = await fixture(t, '1.2.3', { latest: 'v1.2.3', private: isPrivate }, event)
    const previous = structuredClone(f.remote.latest)
    const result = await f.publish()
    assertPublic(f, 'v1.2.3')
    assert.deepEqual(f.remote.latest, previous)
    assert.equal(result.latest, false)
    assert.equal(result.prerelease, true)
    assert.equal(result.url, `https://github.com/${releaseRepository}/releases/tag/${f.info.tag}`)
    assert.deepEqual(f.remote.tags.get(f.info.tag), { type: 'commit', sha: previewEnv.GITHUB_SHA })
    const release = f.remote.releases.get(f.info.tag)
    assert.equal(release.assets.length, 3)
    assert.ok(!release.assets.some(asset => asset.name === 'appcast.xml'))
    assert.equal(release.name, 'OC Chan preview #42 (abcdef0)')
    assert.ok(release.body.includes(previewEnv.GITHUB_SHA))
    assert.match(release.body, /ad-hoc signed, not Developer ID signed, and not Apple notarized/)
    assert.match(release.body, /install manually/)
    assert.match(release.body, /does not enter the application's stable update channel/)
  })
}

for (const latest of [undefined, 'v1.0.0', 'v9.0.0', 'historical-release']) test(`preview preserves Latest ${latest ?? 'none'}`, async t => {
  const f = await fixture(t, '1.2.3', { latest }, 'push')
  assert.equal((await f.publish()).latest, false)
  assertPublic(f, latest ?? null)
})

test('preview re-reads a changed Latest after upload and preserves it', async t => {
  const f = await fixture(t, '1.2.3', { latest: 'v1.0.0', uploaded: (_release, remote) => remote.seed('v9.0.0', { latest: true }) }, 'push')
  await f.publish()
  assertPublic(f, 'v9.0.0')
})

for (const [name, overrides, expected] of [
  ['fork', { GITHUB_REPOSITORY: 'fork/oc-chan' }, /source repository/],
  ['pull request', { GITHUB_EVENT_NAME: 'pull_request' }, /Publishing requires/],
  ['pull request target', { GITHUB_EVENT_NAME: 'pull_request_target' }, /Publishing requires/],
  ['other branch', { GITHUB_REF: 'refs/heads/feature' }, /Publishing requires/],
  ['manual other branch', { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/feature' }, /Publishing requires/],
  ['missing token', { GH_TOKEN: '' }, /GH_TOKEN/],
]) test(`preview refuses ${name} before any remote action`, async t => {
  const f = await fixture(t, '1.2.3', {}, 'push')
  Object.assign(f.options.env, overrides)
  await assert.rejects(f.publish(), expected)
  assert.deepEqual(f.remote.events, [])
  assert.equal(f.remote.releases.size, 0)
  assert.equal(f.remote.tags.size, 0)
})

test('stable releases still require a public repository and token', async t => {
  const f = await fixture(t, '1.2.3', { private: true })
  f.options.env.GH_TOKEN = ''
  await assert.rejects(f.publish(), /GH_TOKEN/)
  assert.deepEqual(f.remote.events, [])
  f.options.env.GH_TOKEN = fixtureToken
  await assert.rejects(f.publish(), /must be public/)
  assert.equal(f.remote.releases.size, 0)
})

for (const existing of ['draft', 'published', 'tag', 'rerun']) test(`preview refuses existing ${existing} without overwriting`, async t => {
  const f = await fixture(t, '1.2.3', {}, 'push')
  if (existing === 'rerun') await f.publish()
  else if (existing === 'tag') f.remote.tags.set(f.info.tag, { type: 'commit', sha: previewEnv.GITHUB_SHA })
  else f.remote.seed(f.info.tag, { draft: existing === 'draft', prerelease: true })
  const releases = structuredClone([...f.remote.releases]), tags = structuredClone([...f.remote.tags]), before = f.remote.events.length
  await assert.rejects(f.publish(), /already exists/)
  assert.deepEqual([...f.remote.releases], releases)
  assert.deepEqual([...f.remote.tags], tags)
  assert.ok(f.remote.events.slice(before).every(isReadOnly))
})

for (const extraMetadata of [false, true]) test(`preview rejects ${extraMetadata ? 'stable update metadata' : 'missing local attachment'} before remote mutation`, async t => {
  const f = await fixture(t, '1.2.3', {}, 'push')
  if (extraMetadata) await writeFile(join(f.options.directory, 'appcast.xml'), '<rss/>')
  else await rm(join(f.options.directory, 'OC-Chan-1.2.3-mac-arm64.zip'))
  await assert.rejects(f.publish(), /Unexpected or missing release assets/)
  assert.deepEqual(f.remote.events, [])
})

test('preview upload interruption leaves an incomplete private draft and existing Latest intact', async t => {
  const f = await fixture(t, '1.2.3', { latest: 'v1.2.3', uploadFailure: true }, 'push')
  await assert.rejects(f.publish(), /uploading assets.*Upload interrupted.*Remote state was not rolled back/)
  const draft = f.remote.releases.get(f.info.tag)
  assert.equal(draft.draft, true)
  assert.equal(draft.assets.length, 1)
  assert.equal(f.remote.latest.tag_name, 'v1.2.3')
  assert.equal(f.remote.tags.has(f.info.tag), false)
  assert.ok(!f.remote.events.includes(`edit ${f.info.tag}`))
})

for (const [name, corrupt] of [
  ['missing asset', release => release.assets.pop()],
  ['unfinished asset', release => { release.assets[0].state = 'new' }],
  ['wrong prerelease', release => { release.prerelease = false }],
]) test(`preview draft ${name} prevents publication`, async t => {
  const f = await fixture(t, '1.2.3', { uploaded: corrupt }, 'push')
  await assert.rejects(f.publish(), /verifying draft/)
  assert.equal(f.remote.releases.get(f.info.tag).draft, true)
  assert.equal(f.remote.latest, null)
  assert.equal(f.remote.tags.has(f.info.tag), false)
})

for (const [name, serverOptions, expected] of [
  ['wrong commit', { published: (release, remote) => remote.tags.set(release.tag_name, { type: 'commit', sha: 'f'.repeat(40) }) }, /commit mismatch/],
  ['annotated tag', { published: (release, remote) => remote.tags.set(release.tag_name, { type: 'tag', sha: previewEnv.GITHUB_SHA }) }, /commit mismatch/],
  ['missing tag', { published: (release, remote) => remote.tags.delete(release.tag_name) }, /HTTP 404/],
  ['wrong release identity', { publishedReadback: release => { release.id += 10 } }, /Published release state/],
  ['wrong prerelease state', { published: release => { release.prerelease = false } }, /Published release state/],
  ['missing attachment', { published: release => { release.assets.pop() } }, /Published release state/],
  ['Latest drift', { published: (_release, remote) => remote.seed('v9.0.0', { latest: true }) }, /Latest readback mismatch/],
  ['Latest lookup failure', { latestResponse: count => count === 3 ? response(502, { message: 'Bad gateway' }) : undefined }, /HTTP 502/],
]) test(`preview public readback detects ${name} without rollback`, async t => {
  const f = await fixture(t, '1.2.3', { latest: 'v1.2.3', ...serverOptions }, 'push')
  await assert.rejects(f.publish(), error => {
    assert.match(error.message, /verifying published release/)
    assert.match(error.message, expected)
    assert.match(error.message, /Remote state was not rolled back/)
    return true
  })
  assert.equal(f.remote.releases.get(f.info.tag).draft, false)
  assert.equal(f.remote.events.filter(event => event === `edit ${f.info.tag}`).length, 1)
  assert.ok(f.remote.events.every(event => !event.startsWith('delete ')))
})

test('preview lost publication response retains actual public prerelease without changing Latest', async t => {
  const f = await fixture(t, '1.2.3', { latest: 'v1.2.3', publishResponseLost: true }, 'push')
  await assert.rejects(f.publish(), /outcome may be unknown.*Remote state was not rolled back/)
  const release = f.remote.releases.get(f.info.tag)
  assert.equal(release.draft, false)
  assert.equal(release.prerelease, true)
  assert.equal(f.remote.latest.tag_name, 'v1.2.3')
  assert.deepEqual(f.remote.tags.get(f.info.tag), { type: 'commit', sha: previewEnv.GITHUB_SHA })
  const report = await f.inspect()
  assert.equal(report.status, 'public-verified')
  assert.deepEqual(report.release, { id: release.id, tag: f.info.tag, draft: false, prerelease: true })
  assert.equal(report.tagRef.commit, previewEnv.GITHUB_SHA)
  assert.equal(report.latest.observed.tag, 'v1.2.3')
  assert.equal(report.latest.candidateIsLatest, false)
  assert.equal(report.appcast, null)
  assert.equal(report.assets.length, 3)
})

for (const [version, latest, expected] of [
  ['1.9.0', 'v1.10.0', 'v1.10.0'],
  ['1.10.0', 'v1.9.0', 'v1.10.0'],
  ['2.0.0', 'v1.99.99', 'v2.0.0'],
  ['1.2.3', undefined, 'v1.2.3'],
]) {
  test(`publishes ${version} with existing Latest ${latest ?? 'none'} as Latest ${expected ?? 'none'}`, async t => {
    const f = await fixture(t, version, { latest })
    const result = await f.publish()
    assert.equal(result.latest, expected === f.info.tag)
    assertPublic(f, expected)
  })
}

test('re-reads Latest after upload before deciding whether to promote', async t => {
  const f = await fixture(t, '2.0.0', { latest: 'v1.0.0', uploaded: (_release, remote) => remote.seed('v3.0.0', { latest: true }) })
  await f.publish()
  assertPublic(f, 'v3.0.0')
})

for (const [name, serverOptions] of [
  ['same Latest version', { latest: 'v1.2.3' }],
  ['existing release', {}],
]) {
  test(`rejects ${name} without overwriting`, async t => {
    const f = await fixture(t, '1.2.3', serverOptions)
    if (name === 'existing release') f.remote.seed('v1.2.3', { draft: true })
    const before = structuredClone([...f.remote.releases])
    await assert.rejects(f.publish(), /already exists/)
    assert.deepEqual([...f.remote.releases], before)
    assert.ok(f.remote.events.every(isReadOnly))
  })
}

test('rejects a missing source tag without creating a release or tag', async t => {
  const f = await fixture(t, '1.2.3', { tags: [] })
  await assert.rejects(f.publish(), /Release tag does not exist/)
  assert.equal(f.remote.releases.size, 0)
  assert.equal(f.remote.tags.size, 0)
  assert.ok(f.remote.events.every(isReadOnly))
})

for (const [name, invalidResponse, message] of [
  ['invalid JSON', { status: 0, stdout: 'HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n{', stderr: '' }, /Invalid API JSON/],
  ['null JSON', response(200, null), /Invalid API object/],
  ['unauthorized', response(401, { message: 'Bad credentials' }), /HTTP 401.*Bad credentials/],
  ['server failure', response(503, { message: 'Service unavailable' }), /HTTP 503/],
  ['network failure mentioning 404', failure('Network connection failed, previous HTTP 404'), /Invalid API response.*Network connection/],
  ['404 with unexpected body', response(404, { message: 'Authorization failed' }), /HTTP 404.*Authorization failed/],
  ['404 with malformed JSON', { status: 1, stdout: 'HTTP/2.0 404 Not Found\r\nContent-Type: application/json\r\n\r\n{', stderr: 'gh: HTTP 404' }, /Invalid API JSON/],
]) {
  test(`propagates current Latest ${name} without creating a release`, async t => {
    const f = await fixture(t, '1.2.3', { latestResponse: () => invalidResponse })
    await assert.rejects(f.publish(), message)
    assert.equal(f.remote.releases.size, 0)
    assert.ok(f.remote.events.every(isReadOnly))
  })
}

for (const tag of ['v1.02.3', '1.2.3', 'v1.2', 'v1.2.3+build.7', 'v1.2.3-beta.1']) {
  test(`rejects noncanonical or unstable current Latest ${tag}`, async t => {
    const f = await fixture(t, '2.0.0', { latest: tag })
    await assert.rejects(f.publish(), /Invalid|build metadata/)
    assert.equal(f.remote.releases.size, 1)
    assert.ok(f.remote.events.every(isReadOnly))
  })
}

test('upload failure keeps the incomplete release private and preserves Latest', async t => {
  const f = await fixture(t, '2.0.0', { latest: 'v1.0.0', uploadFailure: true })
  await assert.rejects(f.publish(), error => {
    assert.match(error.message, /uploading assets.*Upload interrupted/)
    assert.match(error.message, /https:\/\/github.com\/Zixiaobowen\/oc-chan\/releases\/tag\/v2.0.0/)
    assert.match(error.message, /Remote state was not rolled back/)
    return true
  })
  const draft = f.remote.releases.get(f.info.tag)
  assert.equal(draft.draft, true)
  assert.equal(draft.assets.length, 1)
  assert.equal(f.remote.latest.tag_name, 'v1.0.0')
  assert.ok(!f.remote.events.includes(`edit ${f.info.tag}`))
})

for (const [name, corrupt] of [
  ['size', release => { release.assets[0].size += 1 }],
  ['state', release => { release.assets[0].state = 'new' }],
  ['duplicate name', release => { release.assets[1] = { ...release.assets[0] } }],
  ['missing attachment', release => { release.assets.pop() }],
  ['wrong tag', release => { release.tag_name = 'v9.9.9' }],
]) {
  test(`server draft ${name} mismatch prevents public visibility`, async t => {
    const f = await fixture(t, '1.2.3', { uploaded: corrupt })
    await assert.rejects(f.publish(), /verifying draft/)
    assert.equal(f.remote.releases.get(f.info.tag).draft, true)
    assert.equal(f.remote.latest, null)
    assert.ok(!f.remote.events.includes(`edit ${f.info.tag}`))
  })
}

test('a Latest lookup failure after upload leaves the verified draft private', async t => {
  const f = await fixture(t, '1.2.3', { latestResponse: count => count === 2 ? response(403, { message: 'Forbidden' }) : undefined })
  await assert.rejects(f.publish(), /reading current Latest before publication.*HTTP 403/)
  assert.equal(f.remote.releases.get(f.info.tag).draft, true)
  assert.ok(!f.remote.events.includes(`edit ${f.info.tag}`))
})

for (const [name, serverOptions, message] of [
  ['draft state', { published: release => { release.draft = true } }, /Published release state/],
  ['asset count', { published: release => { release.assets.pop() } }, /Published release state or asset count/],
  ['release identity', { publishedReadback: release => { release.id += 100 } }, /Published release state/],
  ['Latest not promoted', { ignoreLatest: true }, /Latest readback mismatch/],
  ['Latest changes after publication', { published: (_release, remote) => remote.seed('v9.0.0', { latest: true }) }, /Latest readback mismatch/],
  ['Latest lookup fails', { latestResponse: count => count === 3 ? response(502, { message: 'Bad gateway' }) : undefined }, /HTTP 502/],
]) {
  test(`public readback rejects ${name} without deletion or overwrite`, async t => {
    const f = await fixture(t, '2.0.0', { latest: 'v1.0.0', ...serverOptions })
    await assert.rejects(f.publish(), error => {
      assert.match(error.message, /verifying published release/)
      assert.match(error.message, message)
      assert.match(error.message, /https:\/\/api.github.com\/repos\/Zixiaobowen\/oc-chan\/releases\/2/)
      return true
    })
    assert.ok(f.remote.releases.has(f.info.tag))
    assert.equal(f.remote.events.filter(event => event === `edit ${f.info.tag}`).length, 1)
    assert.ok(f.remote.events.every(event => !event.startsWith('delete ')))
  })
}

test('lost publication response retains the actual public release with a diagnostic location', async t => {
  const f = await fixture(t, '2.0.0', { latest: 'v1.0.0', publishResponseLost: true })
  await assert.rejects(f.publish(), /outcome may be unknown.*Connection reset.*Remote state was not rolled back.*https:\/\//)
  assert.equal(f.remote.releases.get(f.info.tag).draft, false)
  assert.equal(f.remote.latest.tag_name, f.info.tag)
  assert.equal(f.remote.events.filter(event => event === `edit ${f.info.tag}`).length, 1)
  const report = await f.inspect()
  assert.equal(report.status, 'public-verified')
  assert.deepEqual(report.latest, { observed: { id: f.remote.latest.id, tag: f.info.tag, version: '2.0.0' }, candidateIsLatest: true, matchesPolicy: true })
  assert.deepEqual(report.appcast, { localSignatureVerified: true, remoteAssetVerified: true })
  assert.deepEqual(new Map(report.assets.map(asset => [asset.name, asset.observed.digest])), f.digests)
})

test('release inspection distinguishes absent, incomplete draft and failed query', async t => {
  const f = await fixture(t, '1.2.3', { uploadFailure: true }, 'push')
  const missing = await f.inspect()
  assert.equal(missing.status, 'missing')
  assert.equal(missing.release, null)
  assert.equal(missing.tagRef.status, 'missing')
  await assert.rejects(f.publish(), /uploading assets/)
  const draft = await f.inspect()
  assert.equal(draft.status, 'draft')
  assert.equal(draft.release.draft, true)
  assert.equal(draft.assets.filter(asset => asset.issues.includes('missing')).length, 2)
  assert.equal(draft.latest, null)

  const offline = await fixture(t, '1.2.3', { releaseQueryResponse: () => response(403, { message: 'Forbidden' }) }, 'push')
  const failed = await offline.inspect()
  assert.equal(failed.status, 'query-failed')
  assert.equal(failed.stage, 'release-by-tag')
  assert.match(failed.error, /HTTP 403/)

  const published = await fixture(t, '1.2.3', { latestResponse: count => count === 4 ? response(503, { message: 'Unavailable' }) : undefined })
  await published.publish()
  const partial = await published.inspect()
  assert.equal(partial.status, 'query-failed')
  assert.equal(partial.stage, 'latest')
  assert.equal(partial.tagRef.status, 'matched')
  assert.equal(partial.appcast.remoteAssetVerified, true)
  assert.equal(partial.latest, null)
  assert.match(partial.error, /HTTP 503/)
})

test('release inspection peels annotated tag commits with bounded identity checks', async t => {
  const f = await fixture(t)
  await f.publish()
  const tagObject = '2'.repeat(40), nested = '3'.repeat(40)
  f.remote.tags.set(f.info.tag, { type: 'tag', sha: tagObject })
  f.remote.annotatedTags.set(tagObject, { type: 'tag', sha: nested })
  f.remote.annotatedTags.set(nested, { type: 'commit', sha: defaultCommit })
  const verified = await f.inspect()
  assert.equal(verified.status, 'public-verified')
  assert.deepEqual(verified.tagRef.annotated, [tagObject, nested])
  assert.equal(verified.tagRef.commit, defaultCommit)

  const mismatch = await f.inspect({ expectedCommit: 'f'.repeat(40) })
  assert.equal(mismatch.status, 'public-mismatch')
  assert.equal(mismatch.tagRef.status, 'commit-mismatch')
  f.remote.annotatedTags.set(nested, { type: 'tag', sha: tagObject })
  const cycle = await f.inspect()
  assert.equal(cycle.status, 'public-mismatch')
  assert.equal(cycle.tagRef.status, 'invalid-tag-chain')
  f.remote.tags.delete(f.info.tag)
  const absent = await f.inspect()
  assert.equal(absent.status, 'public-mismatch')
  assert.equal(absent.tagRef.status, 'missing')
})

test('release inspection reports every asset discrepancy including an appcast digest mismatch', async t => {
  const f = await fixture(t, '1.2.3', { latest: 'v2.0.0' })
  await f.publish()
  const release = f.remote.releases.get(f.info.tag)
  const archive = release.assets.find(asset => asset.name.endsWith('.zip'))
  archive.state = 'new'
  archive.size += 1
  delete archive.digest
  release.assets.find(asset => asset.name === 'appcast.xml').digest = `sha256:${'0'.repeat(64)}`
  release.assets = release.assets.filter(asset => !asset.name.endsWith('.dmg'))
  release.assets.push({ ...archive }, { name: 'unexpected', state: 'uploaded' })
  const report = await f.inspect()
  assert.equal(report.status, 'public-mismatch')
  assert.deepEqual(report.appcast, { localSignatureVerified: true, remoteAssetVerified: false })
  const assetIssues = report.assets.filter(asset => asset.issues.length).map(asset => asset.issues)
  for (const expected of [['size-mismatch', 'upload-state-mismatch', 'missing-digest'], ['digest-mismatch'], ['missing'], ['duplicate'], ['unexpected']]) assert.ok(assetIssues.some(issues => JSON.stringify(issues) === JSON.stringify(expected)))
  release.prerelease = true
  const wrongType = await f.inspect()
  assert.equal(wrongType.status, 'public-mismatch')
  assert.ok(wrongType.issues.includes('release-identity-mismatch'))
})

test('release inspection accepts a newer stable Latest and detects a missing promotion', async t => {
  const older = await fixture(t, '1.2.3', { latest: 'v2.0.0' })
  await older.publish()
  const verified = await older.inspect()
  assert.equal(verified.status, 'public-verified')
  assert.deepEqual(verified.latest, { observed: { id: older.remote.latest.id, tag: 'v2.0.0', version: '2.0.0' }, candidateIsLatest: false, matchesPolicy: true })

  const newer = await fixture(t, '2.0.0', { latest: 'v1.2.3', ignoreLatest: true })
  await assert.rejects(newer.publish(), /Latest readback mismatch/)
  const mismatch = await newer.inspect()
  assert.equal(mismatch.status, 'public-mismatch')
  assert.ok(mismatch.issues.includes('latest-mismatch'))
})

test('release inspection validates exact input, signed feed and repository before confirming publication', async t => {
  const stable = await fixture(t, '1.2.3', { private: true })
  const visibility = await stable.inspect()
  assert.equal(visibility.status, 'query-failed')
  assert.equal(visibility.stage, 'repository')
  assert.match(visibility.error, /must be public/)
  const redirected = await fixture(t, '1.2.3', { repositoryName: 'other/oc-chan' })
  const foreign = await redirected.inspect()
  assert.equal(foreign.status, 'query-failed')
  assert.equal(foreign.stage, 'repository')
  assert.match(foreign.error, /Unexpected GitHub release repository/)
  assert.equal(redirected.remote.events.length, 1)
  const before = stable.remote.events.length
  await assert.rejects(stable.inspect({ expectedCommit: 'abc' }), /40-character/)
  await assert.rejects(stable.inspect({ tag: 'v1.02.3' }), /Invalid strict stable release version/)
  const metadata = join(stable.options.directory, 'appcast.xml')
  await writeFile(metadata, (await readFile(metadata, 'utf8')).replace('更新说明', '篡改说明'))
  await assert.rejects(stable.inspect(), /signature/)
  assert.equal(stable.remote.events.length, before)

  const preview = await fixture(t, '1.2.3', {}, 'push')
  await assert.rejects(preview.inspect({ expectedCommit: defaultCommit }), /expected commit prefix/)
  assert.deepEqual(preview.remote.events, [])
})
