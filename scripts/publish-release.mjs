import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packageReleaseInfo, publicationInfo, releaseInfo, releaseRepository } from './release-config.mjs'
import { inspectReleaseAssets } from './prepare-release.mjs'
import { readBounded } from './rust-dependencies.mjs'

function githubReleaseClient({ info, env, run }) {
  const { tag } = info
  function gh(args, input) {
    if (args[0] === 'api') args = [...args, '--hostname', 'github.com', ...(args[1] === 'graphql' ? [] : ['--method', 'GET'])]
    const result = run('gh', args, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      timeout: 10 * 60 * 1000,
      env: { ...env, GH_HOST: 'github.com', GH_REPO: releaseRepository, GH_PROMPT_DISABLED: '1' },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(input === undefined ? {} : { input }),
    })
    if (result.error) throw result.error
    if (args[0] === 'api') {
      const response = /^HTTP\/[\d.]+ (\d{3})[^\r\n]*\r?\n[\s\S]*?\r?\n\r?\n([\s\S]*)$/.exec(result.stdout)
      if (!response) throw new Error(`Invalid API response for ${args[1]}: ${result.stderr.trim()}`)
      let data
      try {
        data = JSON.parse(response[2])
      } catch (cause) {
        throw new Error(`Invalid API JSON for ${args[1]}`, { cause })
      }
      const status = Number(response[1])
      if (result.status !== 0 || status < 200 || status >= 300) {
        const error = new Error(`gh api ${args[1]} failed (HTTP ${status}): ${result.stderr.trim() || data?.message || 'unknown error'}`)
        // A failed process alone, stderr text, or an invalid body is not a 404.
        error.notFound = result.status === 1 && status === 404 && data?.message === 'Not Found'
        throw error
      }
      return data
    }
    if (result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim()}`)
    return result.stdout
  }

  const api = path => gh(['api', `repos/${releaseRepository}/${path}`, '--include'])
  function optionalApi(path) {
    try {
      const data = api(path)
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Invalid API object for ${path}`)
      return data
    } catch (error) {
      if (error.notFound === true) return null
      throw error
    }
  }
  function releaseByTag() {
    const [owner, name] = releaseRepository.split('/')
    // REST releases/tags only resolves published releases; GraphQL includes drafts.
    const result = gh(['api', 'graphql', '--include', '-f', 'query=query($owner:String!,$name:String!,$tag:String!){repository(owner:$owner,name:$name){release(tagName:$tag){databaseId tagName isDraft isPrerelease}}}', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `tag=${tag}`])
    if (result?.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length !== 0)) throw new Error(`GraphQL release lookup failed: ${JSON.stringify(result.errors)}`)
    const repository = result?.data?.repository
    if (!repository || typeof repository !== 'object' || !Object.hasOwn(repository, 'release')) throw new Error('Invalid GraphQL release lookup response')
    const release = repository.release
    if (release === null) return null
    if (!release || !Number.isSafeInteger(release.databaseId) || release.databaseId <= 0 || release.tagName !== tag || typeof release.isDraft !== 'boolean' || typeof release.isPrerelease !== 'boolean') throw new Error('Invalid GraphQL release identity')
    return release
  }
  function latestRelease() {
    const release = optionalApi('releases/latest')
    if (release === null) return null
    if (!Number.isSafeInteger(release.id) || release.id <= 0 || release.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string' || release.tag_name.length === 0 || (!info.prerelease && !release.tag_name.startsWith('v'))) {
      throw new Error('Invalid current Latest release state')
    }
    if (info.prerelease) return { id: release.id, tag: release.tag_name }
    const latest = releaseInfo(release.tag_name.slice(1))
    if (latest.tag !== release.tag_name) throw new Error('Invalid current Latest release version')
    return { id: release.id, tag: latest.tag, version: latest.version }
  }
  function repository() {
    const value = gh(['api', `repos/${releaseRepository}`, '--include'])
    if (value?.full_name !== releaseRepository) throw new Error(`Unexpected GitHub release repository: ${value?.full_name ?? 'unknown'}`)
    if (typeof value?.private !== 'boolean') throw new Error('Invalid release repository visibility')
    if (!info.prerelease && value.private) throw new Error('Update release repository must be public')
    return value
  }
  return { gh, api, optionalApi, releaseByTag, latestRelease, repository }
}

function compareVersions(left, right) {
  const current = left.split('.').map(BigInt), previous = right.split('.').map(BigInt)
  const differing = current.findIndex((part, index) => part !== previous[index])
  if (differing < 0) return 0
  return current[differing] > previous[differing] ? 1 : -1
}

async function releaseDistributionNames(directory) {
  const actual = []
  for await (const entry of await opendir(directory)) {
    actual.push(entry.name)
    if (actual.length > 4) throw new Error('Unexpected or missing release assets')
  }
  return actual.sort()
}

async function verifiedReleaseDistribution(directory, info, publicKey, actual) {
  const names = ['SHA256SUMS.txt', ...(!info.prerelease ? [info.metadataName] : []), ...['dmg', 'zip'].map(extension => `OC-Chan-${info.version}-mac-arm64.${extension}`)].sort()
  if (JSON.stringify(actual ?? await releaseDistributionNames(directory)) !== JSON.stringify(names)) throw new Error('Unexpected or missing release assets')
  const { assets, documents } = await inspectReleaseAssets({ directory, version: info.version, metadataName: info.prerelease ? undefined : info.metadataName, publicKey })
  const expected = new Map(assets.map(asset => [asset.name, { size: asset.size, digest: `sha256:${asset.sha256}` }]))
  for (const [name, content] of documents) expected.set(name, { size: content.length, digest: `sha256:${createHash('sha256').update(content).digest('hex')}` })
  return { names, expected }
}

function releaseAssetComparisons(assets, expected) {
  const remaining = new Map(expected)
  const comparisons = assets.map(asset => {
    const name = typeof asset?.name === 'string' ? asset.name : null
    const local = remaining.get(name)
    remaining.delete(name)
    const remote = { size: Number.isSafeInteger(asset?.size) ? asset.size : null, state: typeof asset?.state === 'string' ? asset.state : null, digest: typeof asset?.digest === 'string' ? asset.digest : null }
    const issues = []
    if (!local) issues.push(expected.has(name) ? 'duplicate' : 'unexpected')
    else {
      if (remote.size !== local.size) issues.push('size-mismatch')
      if (remote.state !== 'uploaded') issues.push('upload-state-mismatch')
      if (!remote.digest) issues.push('missing-digest')
      else if (remote.digest !== local.digest) issues.push('digest-mismatch')
    }
    return { name, expected: local ?? null, observed: remote, issues }
  })
  for (const [name, local] of remaining) comparisons.push({ name, expected: local, observed: null, issues: ['missing'] })
  return comparisons
}

// The workflow must serialize every writer to this repository from Latest read
// through publication and readback. GitHub has no conditional Latest update API.
export async function publishRelease({ directory, version, tag, notesFile, env = process.env, publicKey }, run = spawnSync) {
  const info = publicationInfo(version, env)
  if (!directory || tag !== info.tag) throw new Error(`Release tag must match package version and publication source: ${info.tag}`)
  if (!env.GH_TOKEN?.trim()) throw new Error('Missing required release environment: GH_TOKEN')
  const stableNotes = info.prerelease ? undefined : readBounded(notesFile, 64 * 1024).toString('utf8')
  if (!info.prerelease && !stableNotes.trim()) throw new Error('Stable release notes must not be empty')
  const { gh, api, optionalApi, releaseByTag, latestRelease, repository } = githubReleaseClient({ info, env, run })
  const { names, expected } = await verifiedReleaseDistribution(directory, info, publicKey)
  function assertDifferentVersion(latest) {
    if (!info.prerelease && latest && info.version === latest.version) throw new Error(`Release version already exists as Latest: ${latest.tag}`)
  }

  repository()
  assertDifferentVersion(latestRelease())
  if (releaseByTag() !== null) {
    throw new Error(`Release already exists: ${tag}`)
  }
  const existingTag = optionalApi(`git/ref/tags/${encodeURIComponent(tag)}`)
  if (info.prerelease && existingTag !== null) throw new Error(`Preview tag already exists: ${tag}`)
  if (!info.prerelease && existingTag === null) throw new Error(`Release tag does not exist: ${tag}`)

  function verifyRelease(release, draft, id) {
    if (!release || !Number.isSafeInteger(release.id) || release.id <= 0 || (id !== undefined && release.id !== id) || release.tag_name !== tag || release.draft !== draft || release.prerelease !== info.prerelease || !Array.isArray(release.assets) || release.assets.length !== expected.size) {
      throw new Error(`${draft ? 'Draft' : 'Published'} release state or asset count mismatch`)
    }
    for (const { name, issues } of releaseAssetComparisons(release.assets, expected)) {
      if (issues.includes('missing')) throw new Error('Release is missing assets')
      if (issues.some(issue => issue !== 'missing-digest' && issue !== 'digest-mismatch')) throw new Error(`Incomplete release upload: ${name}`)
      if (issues.length) throw new Error(`Release asset SHA256 digest mismatch: ${name}`)
    }
  }

  let stage = 'creating draft'
  let releaseId
  const url = `https://github.com/${releaseRepository}/releases/tag/${encodeURIComponent(tag)}`
  try {
    const title = info.prerelease ? `OC Chan preview #${env.GITHUB_RUN_NUMBER} (${info.commit.slice(0, 7)})` : `OC Chan ${tag}`
    const notes = info.prerelease
      ? `OC Chan main preview\n\nBuilt from main commit ${info.commit}.\n\nApple Silicon macOS installers are ad-hoc signed, not Developer ID signed, and not Apple notarized. Download and install manually. This prerelease does not enter the application's stable update channel.`
      : `${stableNotes}\n\nUpdates and the appcast are authenticated with Sparkle Ed25519 signatures. The application is ad-hoc signed, not Developer ID signed or Apple notarized. Ed25519 authenticates update integrity; it does not grant Gatekeeper approval. Initial installation remains manual.`
    gh(['release', 'create', tag, ...(info.prerelease ? ['--target', info.commit, '--prerelease'] : ['--verify-tag']), '--draft', '--title', title, '--notes-file', '-', '--latest=false'], notes)
    stage = 'resolving created draft'
    const created = releaseByTag()
    if (!created || !created.isDraft || created.isPrerelease !== info.prerelease) throw new Error('Created draft identity or state mismatch')
    releaseId = created.databaseId
    stage = 'uploading assets'
    // No --clobber: any collision fails and leaves the draft for inspection.
    gh(['release', 'upload', tag, ...names.map(name => join(directory, name))])
    stage = 'verifying draft'
    verifyRelease(api(`releases/${releaseId}`), true, releaseId)
    // Re-read after upload to minimize the read/write window. All publishers
    // still require the shared workflow lock, including manual publishers.
    stage = 'reading current Latest before publication'
    const previousLatest = latestRelease()
    assertDifferentVersion(previousLatest)
    const makeLatest = !info.prerelease && (!previousLatest || compareVersions(info.version, previousLatest.version) > 0)
    stage = 'publishing release (outcome may be unknown)'
    gh(['release', 'edit', tag, '--draft=false', `--prerelease=${info.prerelease}`, `--latest=${makeLatest}`])
    stage = 'verifying published release'
    verifyRelease(api(`releases/${releaseId}`), false, releaseId)
    if (info.prerelease) {
      const publishedTag = api(`git/ref/tags/${encodeURIComponent(tag)}`)
      if (publishedTag?.ref !== `refs/tags/${tag}` || publishedTag.object?.type !== 'commit' || publishedTag.object.sha !== info.commit) throw new Error(`Published preview tag commit mismatch: expected ${info.commit}`)
    }
    const observedLatest = latestRelease()
    const expectedLatest = makeLatest ? { id: releaseId, tag } : previousLatest
    if (observedLatest?.id !== expectedLatest?.id || observedLatest?.tag !== expectedLatest?.tag) {
      throw new Error(`Latest readback mismatch: expected ${expectedLatest?.tag ?? 'none'}, observed ${observedLatest?.tag ?? 'none'}`)
    }
    return { version: info.version, tag, url, latest: makeLatest, prerelease: info.prerelease }
  } catch (cause) {
    const endpoint = `https://api.github.com/repos/${releaseRepository}/releases/${releaseId ?? `tags/${encodeURIComponent(tag)}`}`
    throw new Error(`Release ${tag} failed while ${stage}: ${cause.message}. Remote state was not rolled back; inspect ${url} and ${endpoint}`, { cause })
  }
}

const commitPattern = /^[a-f0-9]{40}$/

function inspectionReleaseInfo(files, tag, expectedCommit) {
  if (typeof expectedCommit !== 'string' || !commitPattern.test(expectedCommit)) throw new Error('Expected a full 40-character lowercase Git commit SHA')
  if (tag.startsWith('v')) {
    return { ...releaseInfo(tag.slice(1)), prerelease: false }
  }
  const preview = /^preview-([1-9][0-9]{0,15})-([a-f0-9]{7})$/.exec(tag)
  if (!preview || preview[2] !== expectedCommit.slice(0, 7)) throw new Error('Preview tag must match the run number and expected commit prefix')
  const archive = files.find(name => /^OC-Chan-.*-mac-arm64\.zip$/.test(name))
  if (!archive) throw new Error('Expected the verified arm64 preview ZIP in the distribution')
  const version = archive.slice('OC-Chan-'.length, -'-mac-arm64.zip'.length)
  return publicationInfo(version, { GITHUB_REPOSITORY: releaseRepository, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_RUN_NUMBER: preview[1], GITHUB_SHA: expectedCommit })
}

function inspectTagRef(optionalApi, tag, expectedCommit) {
  const ref = optionalApi(`git/ref/tags/${encodeURIComponent(tag)}`)
  const observation = { status: 'missing', ref: `refs/tags/${tag}`, expectedCommit, commit: null, annotated: [] }
  if (!ref) return observation
  if (ref.ref !== observation.ref) return { ...observation, status: 'invalid-ref' }
  let object = ref.object
  while (object?.type === 'tag') {
    const { sha } = object
    if (typeof sha !== 'string' || !commitPattern.test(sha) || observation.annotated.length === 8 || observation.annotated.includes(sha)) return { ...observation, status: 'invalid-tag-chain' }
    observation.annotated.push(sha)
    const annotated = optionalApi(`git/tags/${sha}`)
    if (!annotated || annotated.sha !== sha) return { ...observation, status: 'invalid-tag-chain' }
    object = annotated.object
  }
  if (object?.type !== 'commit' || typeof object.sha !== 'string' || !commitPattern.test(object.sha)) return { ...observation, status: 'invalid-ref' }
  return { ...observation, status: object.sha === expectedCommit ? 'matched' : 'commit-mismatch', commit: object.sha }
}

export async function inspectReleasePublication({ directory, tag, expectedCommit, env = process.env, publicKey }, run = spawnSync) {
  if (typeof directory !== 'string' || !directory || typeof tag !== 'string' || !tag) throw new Error('Inspection requires a verified distribution directory and an exact tag')
  const files = await releaseDistributionNames(directory)
  const info = inspectionReleaseInfo(files, tag, expectedCommit)
  if (tag !== info.tag) throw new Error(`Release tag must exactly match ${info.tag}`)
  const { expected } = await verifiedReleaseDistribution(directory, info, publicKey, files)
  const { optionalApi, releaseByTag, latestRelease, repository } = githubReleaseClient({ info, env, run })
  const report = {
    status: 'query-failed', stage: 'repository', repository: releaseRepository, repositoryPrivate: null,
    version: info.version, tag, expectedCommit, prerelease: info.prerelease, release: null, tagRef: null,
    assets: null, latest: null, appcast: info.prerelease ? null : { localSignatureVerified: true, remoteAssetVerified: null }, issues: [],
  }
  try {
    report.repositoryPrivate = repository().private
    report.stage = 'release-by-tag'
    const found = releaseByTag()
    if (found) report.release = { id: found.databaseId, tag: found.tagName, draft: found.isDraft, prerelease: found.isPrerelease }
    report.stage = 'tag-ref'
    report.tagRef = inspectTagRef(optionalApi, tag, expectedCommit)
    if (report.tagRef.status !== 'matched') report.issues.push(`tag-${report.tagRef.status}`)
    if (!found) { report.status = 'missing'; return report }

    report.stage = 'release-assets'
    const release = optionalApi(`releases/${found.databaseId}`)
    if (!release || release.id !== found.databaseId || release.tag_name !== tag || release.draft !== found.isDraft || release.prerelease !== info.prerelease || found.isPrerelease !== info.prerelease) report.issues.push('release-identity-mismatch')
    if (Array.isArray(release?.assets)) {
      report.assets = releaseAssetComparisons(release.assets, expected)
      if (report.assets.some(asset => asset.issues.length)) report.issues.push('asset-mismatch')
      if (report.appcast) report.appcast.remoteAssetVerified = report.assets.filter(asset => asset.name === info.metadataName).every(asset => asset.issues.length === 0)
    } else report.issues.push('assets-unavailable')
    if (found.isDraft) { report.status = 'draft'; return report }

    report.stage = 'latest'
    const latest = latestRelease()
    const candidateIsLatest = latest?.id === found.databaseId && latest.tag === tag
    const validLatest = info.prerelease ? latest?.id !== found.databaseId && latest?.tag !== tag : Boolean(latest && (candidateIsLatest || (latest.id !== found.databaseId && compareVersions(latest.version, info.version) > 0)))
    report.latest = { observed: latest, candidateIsLatest, matchesPolicy: validLatest }
    if (!validLatest) report.issues.push('latest-mismatch')
    report.status = report.issues.length ? 'public-mismatch' : 'public-verified'
    report.stage = 'complete'
  } catch (error) {
    report.error = error.message
  }
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  if (args[0] === '--inspect') {
    try {
      if (args.length !== 4) throw new Error('Usage: node scripts/publish-release.mjs --inspect <verified-assets-dir> <tag> <expected-commit-sha>')
      const [, directory, tag, expectedCommit] = args
      const result = await inspectReleasePublication({ directory, tag, expectedCommit })
      console.log(JSON.stringify(result))
      if (result.status !== 'public-verified') process.exitCode = result.status === 'query-failed' ? 2 : 1
    } catch (error) { console.error(`[oc-chan] Release inspection failed: ${error.message}`); process.exitCode = 2 }
  } else {
    const [directory, tag] = args
    const info = publicationInfo(packageReleaseInfo().version)
    if (!directory || tag !== info.tag || args.length !== 2) throw new Error(`Usage: node scripts/publish-release.mjs <verified-assets-dir> ${info.tag}`)
    const notesFile = fileURLToPath(new URL(`../releases/${info.version}.md`, import.meta.url))
    const result = await publishRelease({ directory, version: info.version, tag, notesFile, env: process.env })
    console.log(`Published ${releaseRepository} ${result.tag} (Prerelease: ${result.prerelease}, Latest: ${result.latest}) ${result.url}`)
  }
}
