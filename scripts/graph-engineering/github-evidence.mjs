import { gitLine, requireThat, text } from './contracts.mjs'
import { publicationInfo, releaseInfo, releaseRepository } from '../release-config.mjs'

const remote = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)Zixiaobowen\/oc-chan(?:\.git)?\/?$/i
const digest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const runNumber = value => Number.isSafeInteger(value) && value > 0
const repoURL = `https://github.com/${releaseRepository}/`

function refs(output) {
  requireThat(typeof output === 'string' && output.endsWith('\n'), 'Git remote readback is missing its terminating newline')
  const rows = output.slice(0, -1).split('\n')
  requireThat(rows.length <= 2, 'Unexpected number of Git remote refs')
  const found = new Map()
  for (const row of rows) {
    const entry = /^([a-f0-9]{40})\t(refs\/[a-zA-Z0-9./_-]+(?:\^\{\})?)$/.exec(row)
    requireThat(entry && !found.has(entry[2]), 'Invalid or duplicate Git remote ref')
    found.set(entry[2], entry[1])
  }
  return found
}

function githubSnapshot(repo, snapshot, facts) {
  requireThat(snapshot.workspace.dirty === false, 'GitHub readback requires a clean plan snapshot')
  requireThat(remote.test(gitLine(repo.root, ['remote', 'get-url', '--all', 'origin'])) &&
    remote.test(gitLine(repo.root, ['remote', 'get-url', '--push', '--all', 'origin'])), 'origin does not name the OC Chan GitHub repository')
  facts.repository = releaseRepository
}

function githubMain({ repo, snapshot, files, facts, missing }) {
  githubSnapshot(repo, snapshot, facts)
  if (!files.remote) { missing('files.remote'); return 'incomplete' }
  const remote = refs(files.remote.value), ref = 'refs/heads/main', head = remote.get(ref)
  requireThat(remote.size === 1 && head, 'Git remote readback is not refs/heads/main')
  Object.assign(facts, { head, ref })
  requireThat(head === snapshot.head, 'GitHub main does not match the plan HEAD', 'GRAPH_EVIDENCE_MISMATCH')
  return 'passed'
}

function indexedAssets(entries, label) {
  requireThat(Array.isArray(entries) && entries.length <= 128, `Invalid ${label} assets`)
  const items = new Map()
  for (const item of entries) {
    requireThat(text(item?.name, 256) && !items.has(item.name), `Invalid or duplicate ${label} asset`)
    if (item.digest !== undefined && item.digest !== null) requireThat(digest(item.digest), `Invalid asset digest: ${item.name}`)
    items.set(item.name, item)
  }
  return items
}

function githubRelease({ repo, snapshot, files, facts, proof, missing }) {
  githubSnapshot(repo, snapshot, facts)
  const run = files.run?.value, release = files.release?.value, rec = files.assets?.value
  for (const key of ['run', 'release', 'tag']) if (!files[key]) missing(`files.${key}`)
  const head = proof('run.headSha', run?.headSha, value => value === snapshot.head, 'head')
  const number = proof('run.number', run?.number, runNumber, 'runNumber')
  proof('run.conclusion', run?.conclusion, value => text(value, 64), 'conclusion')
  proof('run.url', run?.url, value => text(value) && value.startsWith(`${repoURL}actions/runs/`) && /^\d+$/.test(value.slice(`${repoURL}actions/runs/`.length)), 'runURL')
  const stable = releaseInfo(snapshot.version)
  const preview = number ? publicationInfo(snapshot.version, { GITHUB_REPOSITORY: releaseRepository, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_RUN_NUMBER: String(run.number), GITHUB_SHA: snapshot.head }) : null
  const tag = proof('release.tagName', release?.tagName, value => value === stable.tag || value === preview?.tag || (!number && text(value, 128) && /^preview-[1-9]\d*-[a-f0-9]{7}$/.test(value)), 'tag')
  const prerelease = tag && release.tagName !== stable.tag
  proof('release.isPrerelease', release?.isPrerelease, value => typeof value === 'boolean' && (!tag || value === prerelease), 'isPrerelease')
  proof('release.isDraft', release?.isDraft, value => typeof value === 'boolean', 'isDraft')
  proof('release.url', release?.url, value => text(value) && value.startsWith(`${repoURL}releases/tag/`) && (!tag || value === `${repoURL}releases/tag/${release.tagName}`), 'releaseURL')
  if (files.tag && tag) {
    const remote = refs(files.tag.value), ref = `refs/tags/${release.tagName}`, objectID = remote.get(ref), peeled = remote.get(`${ref}^{}`)
    requireThat(objectID && remote.size === (peeled ? 2 : 1) && (peeled ?? objectID) === snapshot.head, 'Git release tag does not match the plan HEAD', 'GRAPH_EVIDENCE_MISMATCH')
    facts.ref = ref
    facts.tagObject = objectID
  } else if (files.tag) missing('release tag identity')
  let job
  if (proof('run.jobs', run?.jobs, value => Array.isArray(value) && value.length <= 128 && value.every(item => text(item?.name, 256)))) {
    const matches = run.jobs.filter(item => item.name === 'Publish checked macOS installers')
    requireThat(matches.length <= 1, 'Run has ambiguous publish jobs')
    job = matches[0]
    proof('publish job conclusion', job?.conclusion, value => text(value, 64), 'publishConclusion')
  }
  if (rec) {
    proof('assets.tag_name', rec.tag_name, value => text(value, 128) && (!tag || value === release.tagName))
    if (!tag) missing('release tag identity for assets')
  }
  let uploadFailed = false
  if (tag && proof('release.assets', release.assets, value => Array.isArray(value))) {
    const listed = indexedAssets(release.assets, 'release')
    const detailed = rec && proof('assets.assets', rec.assets, value => Array.isArray(value)) ? indexedAssets(rec.assets, 'API release') : new Map()
    const names = [`OC-Chan-${snapshot.version}-mac-arm64.zip`, `OC-Chan-${snapshot.version}-mac-arm64.dmg`, 'SHA256SUMS.txt', ...(prerelease ? [] : [stable.metadataName])]
    facts.assets = []
    for (const name of names) {
      const item = listed.get(name), detail = detailed.get(name)
      if (!item) { missing(`release.assets.${name}`); continue }
      requireThat(!detail || ((!item.state || !detail.state || item.state === detail.state) && (!item.digest || !detail.digest || item.digest === detail.digest)),
        `Asset reads disagree: ${name}`)
      const state = item.state ?? detail?.state, hash = item.digest ?? detail?.digest
      proof(`${name}.state`, state, value => text(value, 64))
      proof(`${name}.digest`, hash, digest)
      if (state !== undefined && state !== null && state !== 'uploaded') uploadFailed = true
      facts.assets.push({ name, ...(state != null ? { state } : {}), ...(hash != null ? { sha256: hash.slice(7) } : {}) })
    }
  }
  if (head && (run.conclusion && run.conclusion !== 'success' || job?.conclusion && job.conclusion !== 'success' ||
    facts.ref && (release.isDraft === true || uploadFailed))) return 'failed'
  return 'passed'
}

export const githubAdapters = {
  'github-main': { files: { remote: 'text' }, origin: 'observed', interpret: githubMain },
  'github-release': { files: { run: true, release: true, tag: 'text', assets: true }, origin: 'observed', interpret: githubRelease },
}
