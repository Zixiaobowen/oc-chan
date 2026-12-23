import { realpathSync } from 'node:fs'
import path from 'node:path'
import { assertManifestLock } from '../dependency-review.mjs'
import { readBounded, readLockedCargoMetadata, RUST_LIMITS, sha256 } from '../rust-dependencies.mjs'
import { object, relativeFile, requireThat } from './contracts.mjs'

const KiB = 1024
const MiB = 1024 * KiB
const maxComponents = 128
const maxPaths = 16
const cargoSource = 'registry+https://github.com/rust-lang/crates.io-index'
const npmName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const cargoName = /^[a-zA-Z0-9_-]{1,64}$/
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function parsedVersion(version) {
  if (typeof version !== 'string' || version.length > 128) return null
  const parts = semver.exec(version)
  if (!parts || parts[0] !== version || parts[4]?.split('.').some(part => /^0\d+$/.test(part))) return null
  return parts
}

function stableParts(version, source) {
  const parts = parsedVersion(version)
  if (!parts || parts[4]) throw new Error(`${source} requires an exact stable SemVer`)
  return parts
}

export function compareTechnologyVersions(left, right) {
  const a = stableParts(left, 'Left version')
  const b = stableParts(right, 'Right version')
  for (let i = 1; i <= 3; i += 1) {
    if (a[i].length !== b[i].length) return a[i].length < b[i].length ? -1 : 1
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

function parseJson(text, source) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${source} returned invalid JSON`)
  }
}

function addCargoComponents(root, read, hashes, add) {
  const { metadata, lock, manifest } = readLockedCargoMetadata(root, { allFeatures: true })
  const { packages, resolve, workspace_members: members } = metadata
  requireThat(metadata.version === 1 && Array.isArray(packages) && packages.length <= RUST_LIMITS.packages &&
    Array.isArray(resolve?.nodes) && resolve.nodes.length <= RUST_LIMITS.packages && Array.isArray(members) && members.length <= 64,
  'Invalid or oversized Cargo metadata for technology review')
  hashes['Cargo.toml'] = sha256(manifest)
  hashes['Cargo.lock'] = sha256(lock)
  const packageById = new Map(packages.map(item => [item.id, item]))
  const nodeById = new Map(resolve.nodes.map(node => [node.id, node]))
  let edges = 0
  for (const member of members) {
    const owner = packageById.get(member), node = nodeById.get(member)
    requireThat(owner?.source === null && typeof owner.manifest_path === 'string' && Array.isArray(node?.deps), 'Unresolved Cargo workspace member')
    const filename = path.relative(root, owner.manifest_path)
    requireThat(relativeFile(filename) && !path.isAbsolute(filename), 'Cargo member manifest escapes source root')
    if (!Object.hasOwn(hashes, filename)) read(filename)
    for (const edge of node.deps) {
      const item = packageById.get(edge.pkg)
      requireThat(++edges <= RUST_LIMITS.edges && item && Array.isArray(edge.dep_kinds) && edge.dep_kinds.length <= 64,
        'Invalid or oversized Cargo member dependencies')
      if (item.source !== cargoSource || !edge.dep_kinds.some(kind => kind.kind === null || kind.kind === 'normal' || kind.kind === 'build')) continue
      requireThat(typeof item.name === 'string' && cargoName.test(item.name), 'Invalid crates.io dependency name')
      add('cargo', item.name, item.version, [filename, 'Cargo.toml', 'Cargo.lock'])
    }
  }
}

export function technologyInputs(root) {
  root = realpathSync(root)
  const hashes = {}
  const components = new Map()
  function read(filename, limit = 128 * KiB) {
    const file = path.join(root, filename)
    if (realpathSync(file) !== file) throw new Error(`Technology input must be an in-tree regular file: ${filename}`)
    const bytes = readBounded(file, limit)
    hashes[filename] = sha256(bytes)
    return bytes
  }
  function add(ecosystem, name, current, paths) {
    if (ecosystem !== 'node') stableParts(current, `Local ${ecosystem} version`)
    const key = `${ecosystem}\0${name}\0${current}`
    const combinedPaths = [...new Set([...(components.get(key)?.paths ?? []), ...paths])].sort()
    if (combinedPaths.length > maxPaths) throw new Error('Technology component exceeds path limit')
    components.set(key, { ecosystem, name, current, paths: combinedPaths })
    if (components.size > maxComponents) throw new Error('Technology inventory exceeds component limit')
  }

  const manifest = parseJson(read('package.json').toString('utf8'), 'package.json')
  const lock = parseJson(read('package-lock.json', 2 * MiB).toString('utf8'), 'package-lock.json')
  assertManifestLock(manifest, lock)
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const declarations = manifest[group] ?? {}
    if (!object(declarations)) throw new Error(`Invalid npm dependency group: ${group}`)
    for (const [alias, spec] of Object.entries(declarations)) {
      if (alias.length > 214 || !npmName.test(alias) || typeof spec !== 'string') throw new Error('Invalid direct npm dependency')
      const entry = lock.packages[`node_modules/${alias}`]
      const resolved = entry?.resolved
      if (!entry || entry.link || (resolved !== undefined && (typeof resolved !== 'string' || !resolved.startsWith('https://registry.npmjs.org/')))) {
        throw new Error(`Expected public registry lock entry for ${alias}`)
      }
      const name = entry.name ?? alias
      if (typeof name !== 'string' || name.length > 214 || !npmName.test(name)) throw new Error('Invalid locked npm package name')
      add('npm', name, entry.version, ['package.json', 'package-lock.json'])
    }
  }

  addCargoComponents(root, read, hashes, add)
  const toolchainFile = 'rust-toolchain.toml'
  const section = /^\[toolchain\][ \t]*(?:#[^\r\n]*)?\r?\n([^\[]*)/m.exec(read(toolchainFile).toString('utf8'))?.[1] ?? ''
  const channel = /^[ \t]*channel[ \t]*=[ \t]*(["'])([^"' \t\r\n]+)\1[ \t]*(?:#[^\r\n]*)?\r?$/m.exec(section)?.[2]
  add('rust', 'rust', channel, [toolchainFile])
  const sparkleFile = 'resources/sparkle.json'
  add('sparkle', 'sparkle', parseJson(read(sparkleFile).toString('utf8'), sparkleFile)?.version, [sparkleFile])
  const buildFile = '.github/workflows/build.yml'
  const nodeLines = [...read(buildFile).toString('utf8').matchAll(/^[ \t]+node-version:[ \t]*([^\r\n#]+?)[ \t]*(?:#[^\r\n]*)?\r?$/gm)]
  const nodeVersions = new Set(nodeLines.map(([, value]) => {
    const version = /^(['"]?)([1-9]\d{0,2}(?:\.\d+\.\d+)?)\1$/.exec(value)?.[2]
    if (!version) throw new Error('Build workflow must pin Node.js to a numeric major or exact version')
    return version
  }))
  if (nodeVersions.size !== 1) throw new Error('Build workflow must configure one consistent Node.js version')
  add('node', 'node', [...nodeVersions][0].split('.')[0], [buildFile])

  return { components: [...components.keys()].sort().map(key => components.get(key)), hashes }
}

async function officialText(url, fetcher, limit, accept) {
  const signal = AbortSignal.timeout(15_000)
  let response
  try {
    response = await fetcher(url, { redirect: 'error', signal, headers: { Accept: accept, 'User-Agent': 'OC-Chan-Technology-Review' } })
  } catch (error) {
    const reason = signal.aborted ? 'request timed out' : error?.cause?.message === 'unexpected redirect' ? 'redirect rejected' : 'request failed'
    throw new Error(`${url}: ${reason}`)
  }
  if (response.redirected || !response.ok) {
    void response.body?.cancel().catch(() => {})
    const status = Number.isInteger(response.status) ? response.status : 'unknown'
    throw new Error(`${url}: ${response.redirected ? 'redirect rejected' : `HTTP ${status}`}`)
  }
  if (Number(response.headers.get('content-length')) > limit) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`${url}: response exceeds ${limit} bytes`)
  }
  if (!response.body) throw new Error(`${url}: response has no body`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let bytes = 0
  let complete = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > limit) break
      text += decoder.decode(value, { stream: true })
    }
    if (bytes <= limit) {
      text += decoder.decode()
      complete = true
    }
  } catch {
    throw new Error(`${url}: ${signal.aborted ? 'response timed out' : 'could not read UTF-8 response'}`)
  } finally {
    if (!complete) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (!complete) throw new Error(`${url}: response exceeds ${limit} bytes`)
  return text
}

function sparseCrateUrl(name) {
  if (typeof name !== 'string' || !cargoName.test(name) || !name.length) throw new Error('Invalid crates.io package name')
  const key = name.toLowerCase()
  const prefix = key.length <= 2 ? `${key.length}` : key.length === 3 ? `3/${key[0]}` : `${key.slice(0, 2)}/${key.slice(2, 4)}`
  return `https://index.crates.io/${prefix}/${key}`
}

function newestStable(current, candidate, source) {
  const parts = parsedVersion(candidate)
  if (!parts) throw new Error(`${source}: invalid release version`)
  if (parts[4]) return current
  return !current || compareTechnologyVersions(candidate, current) > 0 ? candidate : current
}

export async function latestTechnologyVersion(component, { fetcher = fetch } = {}) {
  let url
  let version
  switch (component?.ecosystem) {
    case 'npm': {
      const name = component.name
      if (typeof name !== 'string' || name.length > 214 || !npmName.test(name)) throw new Error('Invalid npm package name')
      url = `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`
      const entry = parseJson(await officialText(url, fetcher, 1 * MiB, 'application/json'), url)
      if (entry?.name !== name) throw new Error(`${url}: unexpected package name`)
      version = entry.version
      break
    }
    case 'cargo': {
      url = sparseCrateUrl(component.name)
      const content = await officialText(url, fetcher, 16 * MiB, 'text/plain')
      const records = content.trimEnd()
      let rows = 0
      for (let start = 0; start < records.length;) {
        const newline = records.indexOf('\n', start)
        const end = newline === -1 ? records.length : newline
        if (++rows > 20_000 || end - start > 256 * KiB) throw new Error(`${url}: crate index exceeds record limit`)
        const entry = parseJson(records.slice(start, end), url)
        if (entry?.name !== component.name || typeof entry.yanked !== 'boolean' || !parsedVersion(entry.vers)) {
          throw new Error(`${url}: invalid crate index entry`)
        }
        if (!entry.yanked) version = newestStable(version, entry.vers, url)
        start = end + 1
      }
      break
    }
    case 'rust': {
      url = 'https://static.rust-lang.org/dist/channel-rust-stable.toml'
      const text = await officialText(url, fetcher, 4 * MiB, 'text/plain')
      const section = /^\[pkg\.rust\][ \t]*\r?\n([^\[]*)/m.exec(text)?.[1]
      version = /^version = "([^" \t]+)(?: [^"\r\n]+)?"[ \t]*\r?$/m.exec(section ?? '')?.[1]
      break
    }
    case 'node': {
      url = 'https://nodejs.org/dist/index.json'
      const releases = parseJson(await officialText(url, fetcher, 4 * MiB, 'application/json'), url)
      if (!Array.isArray(releases) || !releases.length) throw new Error(`${url}: invalid Node.js release index`)
      for (const release of releases) {
        if (release?.lts === false) continue
        if (typeof release?.lts !== 'string' || !release.lts.trim() || typeof release.version !== 'string' || !release.version.startsWith('v')) {
          throw new Error(`${url}: invalid Node.js LTS release entry`)
        }
        version = newestStable(version, release.version.slice(1), url)
      }
      break
    }
    case 'sparkle': {
      url = 'https://api.github.com/repos/sparkle-project/Sparkle/releases/latest'
      const release = parseJson(await officialText(url, fetcher, 1 * MiB, 'application/vnd.github+json'), url)
      if (release?.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string') {
        throw new Error(`${url}: expected a published stable Sparkle release`)
      }
      version = release.tag_name.replace(/^v/, '')
      break
    }
    default:
      throw new Error('Unknown technology ecosystem')
  }
  stableParts(version, url)
  return { version, url }
}
