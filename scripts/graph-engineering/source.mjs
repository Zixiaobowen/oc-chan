import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { parseChangedFiles, selectTests } from '../ci-tests.mjs'
import { captureDeliverySource } from '../delivery-source.mjs'
import { readBounded, sha256 } from '../rust-dependencies.mjs'
import { behaviorId, canonicalJSON, checks, commitId, compare, fields, git, gitLine, MiB, object, parseJSON, relativeFile, repoFile, requireThat, taskId, text } from './contracts.mjs'

export const behaviorPath = 'scripts/graph-engineering/behaviors.json'
export const maxSourceBytes = 512 * 1024

export function readBehaviors(root) {
  const file = repoFile(root, behaviorPath)
  requireThat(file, `Missing behavior catalog: ${behaviorPath}`)
  const behaviors = parseJSON(readBounded(file.filename, maxSourceBytes), behaviorPath)
  requireThat(Array.isArray(behaviors) && behaviors.length <= 64, 'Invalid behavior catalog')
  const ids = new Set()
  for (const behavior of behaviors) {
    requireThat(fields(behavior, ['id', 'anchors', 'links', 'checks']) && text(behavior.id, 64) && behaviorId.test(behavior.id) && !ids.has(behavior.id) &&
      Array.isArray(behavior.anchors) && behavior.anchors.length <= 32 && Array.isArray(behavior.links) && behavior.links.length <= 64 &&
      Array.isArray(behavior.checks) && behavior.checks.length <= 8, 'Invalid or duplicate behavior')
    ids.add(behavior.id)
    const anchors = new Set()
    for (const anchor of behavior.anchors) {
      requireThat(fields(anchor, ['id', 'path', 'marker']) && typeof anchor.id === 'string' && taskId.test(anchor.id) && !anchors.has(anchor.id) &&
        relativeFile(anchor.path) && text(anchor.marker, 1024) && !/[\r\n]/.test(anchor.marker), `Invalid or duplicate anchor in ${behavior.id}`)
      anchors.add(anchor.id)
    }
    for (const link of behavior.links) {
      requireThat(fields(link, ['from', 'to', 'relation']) && anchors.has(link.from) && anchors.has(link.to) && link.from !== link.to &&
        ['calls', 'dispatches', 'executes'].includes(link.relation), `Invalid link in ${behavior.id}`)
    }
    requireThat(behavior.checks.every(check => typeof check === 'string' && Object.hasOwn(checks, check)) &&
      new Set(behavior.checks).size === behavior.checks.length, `Invalid checks in ${behavior.id}`)
  }
  return behaviors
}

export function graph() {
  const nodes = new Map(), edges = new Map()
  return {
    node(id, data = {}) {
      if (!nodes.has(id)) {
        requireThat(nodes.size < 4096, 'Graph exceeds 4096 nodes', 'GRAPH_BUDGET')
        nodes.set(id, { id, ...data })
      }
      return id
    },
    edge(from, to, relation, basis, source, data = {}) {
      requireThat(nodes.has(from) && nodes.has(to), `Graph edge has a missing endpoint: ${from} → ${to}`)
      const id = `edge:${sha256(canonicalJSON([from, relation, to, basis, source, data]))}`
      if (!edges.has(id)) {
        requireThat(edges.size < 8192, 'Graph exceeds 8192 edges', 'GRAPH_BUDGET')
        edges.set(id, { id, from, to, relation, basis, source, ...data })
      }
    },
    merge(snapshot) {
      for (const { id, ...data } of snapshot.nodes) this.node(id, data)
      for (const { from, to, relation, basis, source, id, ...data } of snapshot.edges) this.edge(from, to, relation, basis, source, data)
    },
    sorted() {
      const byId = (a, b) => compare(a.id, b.id)
      return { nodes: [...nodes.values()].sort(byId), edges: [...edges.values()].sort(byId) }
    },
  }
}

export function projectTask(target, task, records) {
  const taskNode = target.node(`task:${task}`)
  const requirementNode = revision => `requirement:${task}:${revision}`
  const criterionNode = (revision, id) => `criterion:${task}:${revision}:${id}`
  const planNode = seq => `plan:${task}:${seq}`
  const approvalNode = seq => `approval:${task}:${seq}`
  const startNode = seq => `implementation-start:${task}:${seq}`
  for (const record of records) {
    if (record.type === 'requirement') {
      const { review, ...source } = record.source
      const version = target.node(requirementNode(record.seq))
      target.edge(taskNode, version, 'has_requirement', 'task-input', source)
      if (record.parent !== null) target.edge(version, requirementNode(record.parent), 'revises', 'task-input', source)
      if (review) {
        const { candidate, reportSha256, period, observedAt, head, status } = review
        const { id, ecosystem, name, paths } = candidate
        const observation = target.node(`technology-observation:${reportSha256}:${id}`, { candidate, reportSha256, period, observedAt, head, status })
        const component = target.node(`technology:${ecosystem}:${name}`, { ecosystem, name })
        target.edge(version, observation, 'derived_from', 'manifest', source)
        target.edge(observation, component, 'concerns', 'manifest', source)
        for (const file of paths) target.edge(component, target.node(`file:${file}`), 'tracked_in', 'manifest', { head, reportSha256 })
      }
      for (const criterion of record.criteria) {
        const node = target.node(criterionNode(record.seq, criterion.id), { observable: criterion.observable })
        target.edge(version, node, 'requires', 'task-input', source)
        if (criterion.behavior !== null) target.edge(node, target.node(`behavior:${criterion.behavior}`), 'targets', 'task-input', source)
        for (const file of criterion.paths) target.edge(node, target.node(`file:${file}`), 'targets', 'task-input', source)
        for (const check of criterion.checks) {
          const data = check.expect ? { expect: check.expect } : {}
          target.edge(node, target.node(`check:${check.id}`), 'requires_check', 'task-input', source, data)
        }
      }
    } else if (record.type === 'assignment') {
      const node = target.node(`assignment:${task}:${record.seq}`, { worktree: record.worktree.root })
      target.edge(node, requirementNode(record.revision), 'assigns', 'manifest', { task, record: record.seq })
    } else if (record.type === 'plan') {
      const node = target.node(planNode(record.seq))
      const source = { task, record: record.seq }
      target.edge(node, requirementNode(record.revision), 'plans', 'manifest', source)
      target.edge(node, target.node(`snapshot:${record.snapshot.key}`), 'at_snapshot', 'manifest', source)
    } else if (record.type === 'approval') {
      const node = target.node(approvalNode(record.seq))
      target.edge(node, planNode(record.plan), 'approves', 'task-input', record.source)
      for (const file of record.paths) target.edge(node, target.node(`file:${file}`), 'authorizes_edit', 'task-input', record.source)
    } else if (record.type === 'implementation-start') {
      const node = target.node(startNode(record.seq), { output: record.output })
      target.edge(node, approvalNode(record.approval), 'implements', 'manifest', { task, record: record.seq })
    } else if (record.type === 'implementation') {
      const node = target.node(`implementation:${task}:${record.seq}`, { status: record.status })
      const source = { task, record: record.seq }
      target.edge(node, startNode(record.start), 'concludes', 'manifest', source)
      if (record.plan) target.edge(node, planNode(record.plan), 'replanned_as', 'manifest', source)
      for (const { path: file, before, after } of record.edits) target.edge(node, target.node(`file:${file}`), 'changed', 'manifest', source, { before, after })
      for (const seq of record.evidence) target.edge(node, `evidence:${task}:${seq}`, 'verified_by', 'manifest', source)
    } else if (record.type === 'evidence') {
      const node = target.node(`evidence:${task}:${record.seq}`, { status: record.status, origin: record.origin, finishedAt: record.finishedAt })
      const source = { task, record: record.seq, ...(record.facts.ref ? { ref: record.facts.ref } : {}) }
      target.edge(node, target.node(`check:${record.check}`), 'runs', 'manifest', source)
      target.edge(node, target.node(`snapshot:${record.snapshotKey}`), 'at_snapshot', 'manifest', source)
      target.edge(node, requirementNode(record.revision), 'for_requirement', 'manifest', source)
    } else if (record.type === 'incident') {
      const node = target.node(`incident:${task}:${record.seq}`)
      target.edge(node, criterionNode(record.revision, record.criterion), 'observed_for', 'task-input', record.source)
      if (record.evidence !== null) target.edge(node, `evidence:${task}:${record.evidence}`, 'observed_in', 'manifest', { record: record.seq })
      if (record.behavior !== null) target.edge(node, target.node(`behavior:${record.behavior}`), 'targets', 'task-input', record.source)
    } else if (record.type === 'resolution') {
      const node = `incident:${task}:${record.incident}`, source = { ...record.source, record: record.seq }
      target.edge(`evidence:${task}:${record.verification}`, node, 'regression_for', 'source-anchor', source)
      for (const file of record.fixPaths) target.edge(node, target.node(`file:${file}`), 'changed', 'source-anchor', source)
    }
  }
  return target
}

const extraInputs = ['.githooks/pre-commit', '.github/workflows/build.yml', 'docs/features.md', 'AGENTS.md']
const commandPath = 'src-tauri/src/commands.rs'

function comparisonBase(root, requested) {
  if (requested === undefined) return gitLine(root, ['rev-parse', '--verify', 'HEAD^{commit}'])
  requireThat(commitId.test(requested), 'Comparison base must be a 40-character commit SHA')
  return gitLine(root, ['rev-parse', '--verify', `${requested}^{commit}`])
}

function nulPaths(output) {
  requireThat(!output || output.endsWith('\0'), 'Incomplete Git path list')
  return output ? output.slice(0, -1).split('\0') : []
}

function workingChanges(root, base) {
  const tracked = parseChangedFiles(git(root, ['diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', base, '--']))
  const untracked = nulPaths(git(root, ['ls-files', '--others', '--exclude-standard', '-z']))
  const files = new Set(tracked.files), removed = new Set(tracked.removed)
  for (const file of untracked) { files.add(file); removed.delete(file) }
  requireThat(files.size <= 4096 && [...files].every(relativeFile), 'Working-tree change list is invalid or exceeds 4096 paths', 'GRAPH_BUDGET')
  return { files: [...files].sort(compare), removed: [...removed].sort(compare) }
}

export async function captureGraphSource(root, base, inputPaths) {
  const changes = workingChanges(root, base)
  let source
  try { source = await captureDeliverySource(root) } catch (error) {
    if (/changed during capture/.test(error.message)) requireThat(false, error.message, 'GRAPH_SOURCE_CHANGED')
    throw error
  }
  const manifest = new Map(source.files.map(file => [file.path, file]))
  const paths = [...new Set([...extraInputs, ...inputPaths, ...changes.files])].filter(file => !manifest.has(file)).sort(compare)
  requireThat(paths.length <= 4096, 'Graph snapshot exceeds 4096 additional paths', 'GRAPH_BUDGET')
  let budget = 16 * MiB
  const extra = Object.create(null)
  for (const file of paths) {
    const reference = repoFile(root, file)
    if (!reference) { extra[file] = null; continue }
    requireThat(reference.info.size <= MiB && reference.info.size <= budget, `Snapshot file or total exceeds byte budget: ${file}`, 'GRAPH_BUDGET')
    const bytes = readBounded(reference.filename, Math.min(MiB, budget))
    budget -= bytes.length
    const actual = repoFile(root, file)?.info
    requireThat(actual && ['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs'].every(key => actual[key] === reference.info[key]),
      `Snapshot file changed during capture: ${file}`, 'GRAPH_SOURCE_CHANGED')
    extra[file] = { mode: actual.mode & 0o7777, sha256: sha256(bytes) }
  }
  const fields = { head: source.commit, version: source.version, sourceDigest: source.digest, workspace: source.workspace, extra }
  return { changes, manifest, snapshot: { ...fields, key: sha256(canonicalJSON(fields)) } }
}

export function sourceMatches(left, right) {
  return left.snapshot.key === right.snapshot.key && canonicalJSON(left.changes) === canonicalJSON(right.changes)
}

function readSource(root, capture, file) {
  const expected = capture.manifest.get(file) ?? capture.snapshot.extra[file]
  const reference = repoFile(root, file)
  requireThat(Boolean(reference) === Boolean(expected), `Source changed: ${file}`, 'GRAPH_SOURCE_CHANGED')
  if (!reference) return null
  requireThat(reference.info.size <= maxSourceBytes, `Source parser exceeds 512 KiB: ${file}`, 'GRAPH_BUDGET')
  const bytes = readBounded(reference.filename, maxSourceBytes)
  requireThat(sha256(bytes) === expected.sha256 && (reference.info.mode & 0o7777) === expected.mode, `Source changed: ${file}`, 'GRAPH_SOURCE_CHANGED')
  return bytes
}

function addNpmScripts(target, root, capture, gap) {
  const manifest = parseJSON(readSource(root, capture, 'package.json'), 'package.json')
  requireThat(object(manifest?.scripts), 'Invalid package.json scripts')
  for (const [name, command] of Object.entries(manifest.scripts)) {
    requireThat(text(name, 256) && text(command, 8192), `Invalid npm script: ${name}`)
    const script = target.node(`npm-script:${name}`, { command })
    const match = /^node[ \t]+(scripts\/[a-zA-Z0-9_./-]+)(?:[ \t]+[a-zA-Z0-9_./:@=+-]+)*[ \t]*$/.exec(command)
    if (!match) continue
    const [, entry] = match
    const source = { path: 'package.json', key: `scripts.${name}` }
    if (!repoFile(root, entry)) { gap({ code: 'MISSING_NPM_SCRIPT_ENTRY', path: entry, source }); continue }
    target.edge(script, target.node(`file:${entry}`), 'invokes', 'manifest', source)
  }
}

function addCargo(target, root, gap) {
  const args = ['metadata', '--no-deps', '--offline', '--locked', '--format-version', '1']
  let output
  try {
    output = execFileSync('cargo', args, { cwd: root, timeout: 60_000, maxBuffer: 16 * MiB, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    requireThat(false, `Cargo metadata failed: ${error.stderr?.toString('utf8').trim().slice(0, 4096) || error.message}`, 'GRAPH_CARGO_FAILED')
  }
  const metadata = parseJSON(output, 'cargo metadata')
  requireThat(metadata?.version === 1 && metadata.workspace_root === root && Array.isArray(metadata.workspace_members) && Array.isArray(metadata.packages) &&
    metadata.packages.length <= 4096 && metadata.workspace_members.length <= 4096, 'Invalid Cargo workspace metadata', 'GRAPH_CARGO_FAILED')
  const packages = new Map(), members = new Map(), names = new Set()
  for (const item of metadata.packages) {
    requireThat(object(item) && text(item.id, 8192) && !packages.has(item.id), 'Invalid or duplicate package metadata', 'GRAPH_CARGO_FAILED')
    packages.set(item.id, item)
  }
  for (const id of metadata.workspace_members) {
    const item = packages.get(id)
    requireThat(item?.source === null && text(item.name, 128) && /^[a-zA-Z0-9_-]+$/.test(item.name) && !names.has(item.name) &&
      typeof item.manifest_path === 'string' && path.isAbsolute(item.manifest_path) && Array.isArray(item.dependencies), 'Invalid or duplicate Cargo member', 'GRAPH_CARGO_FAILED')
    const relative = path.relative(root, item.manifest_path)
    const filename = repoFile(root, relative)?.filename
    const directory = path.dirname(item.manifest_path)
    requireThat(filename === item.manifest_path && path.basename(filename) === 'Cargo.toml' && !members.has(directory),
      'Cargo member manifest is not a unique real repository path', 'GRAPH_CARGO_FAILED')
    names.add(item.name)
    members.set(directory, { item, relative })
    const node = target.node(`cargo:${item.name}`, { manifest: relative })
    target.edge(node, target.node(`file:${relative}`), 'declared_in', 'manifest', { path: relative })
  }
  for (const { item, relative } of members.values()) {
    for (const dependency of item.dependencies) {
      requireThat(object(dependency), 'Invalid Cargo dependency metadata', 'GRAPH_CARGO_FAILED')
      if (dependency.path === undefined || dependency.path === null) continue
      requireThat(text(dependency.name, 128) && typeof dependency.path === 'string' && path.isAbsolute(dependency.path) &&
        [null, 'normal', 'dev', 'build'].includes(dependency.kind) && (dependency.target === null || text(dependency.target)) && typeof dependency.optional === 'boolean',
      'Invalid Cargo path dependency', 'GRAPH_CARGO_FAILED')
      const directory = realpathSync(dependency.path)
      const member = members.get(directory)
      const source = { path: relative, dependency: dependency.name }
      if (!member) { gap({ code: 'UNMAPPED_CARGO_PATH', source }); continue }
      requireThat(member.item.name === dependency.name, 'Cargo path dependency name differs from member', 'GRAPH_CARGO_FAILED')
      const { kind, target: platform, optional } = dependency
      target.edge(`cargo:${item.name}`, `cargo:${member.item.name}`, 'depends_on', 'manifest', source, { kind, target: platform, optional })
    }
  }
}

async function addTypeScript(target, root, capture, gap) {
  const { default: ts } = await import('typescript')
  const candidates = new Set(nulPaths(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])))
  const exists = file => relativeFile(file) && (capture.manifest.has(file) || candidates.has(file) && Boolean(repoFile(root, file)))
  for (const file of capture.manifest.keys()) {
    if (!/\.tsx?$/.test(file)) continue
    const contents = new TextDecoder('utf-8', { fatal: true }).decode(readSource(root, capture, file))
    const ast = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest, false)
    for (const statement of ast.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
      const literal = statement.moduleSpecifier
      if (!literal || !ts.isStringLiteral(literal) || !/^\.{1,2}(?:\/|$)/.test(literal.text)) continue
      const specifier = literal.text
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)).replace(/\/$/, '')
      let matches = []
      if (exists(resolved)) matches = [resolved]
      else if (resolved.endsWith('.js')) matches = ['.ts', '.tsx'].map(extension => resolved.slice(0, -3) + extension).filter(exists)
      else if (!path.posix.extname(resolved)) matches = ['.ts', '.tsx', '/index.ts', '/index.tsx'].map(suffix => resolved + suffix).filter(exists)
      const { line } = ast.getLineAndCharacterOfPosition(literal.getStart(ast))
      const source = { path: file, line: line + 1, specifier }
      if (matches.length !== 1) { gap({ code: 'UNRESOLVED_IMPORT', ...source, candidates: matches }); continue }
      target.edge(target.node(`file:${file}`), target.node(`file:${matches[0]}`), 'imports', 'source-anchor', source)
    }
  }
}

function addTauri(target, root, capture) {
  const bytes = readSource(root, capture, commandPath)
  requireThat(bytes, `Missing Tauri command table: ${commandPath}`)
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const tables = [...source.matchAll(/\bconst\s+COMMANDS\s*:\s*&\s*\[\s*\(\s*&str\s*,\s*u8\s*\)\s*\]\s*=\s*&\s*\[([\s\S]*?)\]\s*;/g)]
  requireThat(tables.length === 1, `Missing or ambiguous Tauri command table: ${commandPath}`)
  const table = tables[0], commands = new Set()
  const opener = source.indexOf('[', source.indexOf('=', table.index)) + 1
  // Sticky parsing refuses any unparsed member, including a malformed trailing tuple.
  const entry = /\s*\(\s*"([a-zA-Z0-9_]+)"\s*,\s*(\d+)\s*\)\s*(,|(?=\s*$))/y
  const body = table[1].replace(/\/\/[^\r\n]*/g, comment => ' '.repeat(comment.length)).trimEnd()
  let previous = opener, line = source.slice(0, opener).split('\n').length
  while (entry.lastIndex < body.length) {
    const match = entry.exec(body)
    requireThat(match, `Unparsed Tauri command table entry: ${commandPath}`)
    const [, name, maskText] = match, mask = Number(maskText)
    requireThat(mask >= 1 && mask <= 7 && !commands.has(name), `Invalid mask or duplicate Tauri command: ${name}`)
    commands.add(name)
    const position = opener + match.index + match[0].indexOf('(')
    line += source.slice(previous, position).split('\n').length - 1
    previous = position
    const origin = { path: commandPath, line, mask }
    const node = target.node(`tauri-command:${name}`)
    for (const [view, bit] of [['main', 1], ['tray', 2], ['recovery', 4]]) {
      if (mask & bit) target.edge(node, target.node(`tauri-view:${view}`), 'permits', 'source-anchor', origin)
    }
  }
  requireThat(commands.size, `Empty Tauri command table: ${commandPath}`)
  return commands
}

function addBehaviors(target, root, capture, behaviors, commands, gap) {
  const byPath = new Map(), byBehavior = new Map()
  for (const behavior of behaviors) {
    const node = target.node(`behavior:${behavior.id}`), anchors = new Map()
    byBehavior.set(behavior.id, anchors)
    for (const item of behavior.anchors) {
      const { id, path: file, marker } = item
      const bytes = readSource(root, capture, file)
      const contents = bytes ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : ''
      const index = contents.indexOf(marker)
      if (index === -1 || contents.indexOf(marker, index + 1) !== -1) {
        gap({ code: 'STALE_ANCHOR', behavior: behavior.id, path: file, marker }); continue
      }
      const source = { path: file, line: contents.slice(0, index).split('\n').length, marker }
      const anchor = target.node(`anchor:${behavior.id}:${id}`, source)
      const hit = { anchor, behavior: behavior.id, ...source, basis: 'source-anchor' }
      anchors.set(id, hit)
      if (!byPath.has(file)) byPath.set(file, [])
      byPath.get(file).push(hit)
      target.edge(node, anchor, 'has_anchor', 'source-anchor', source)
      target.edge(anchor, target.node(`file:${file}`), 'located_in', 'source-anchor', source)
      const command = file === commandPath ? /\("([a-zA-Z0-9_]+)",/.exec(marker)?.[1] : null
      if (commands.has(command)) target.edge(anchor, `tauri-command:${command}`, 'declares', 'source-anchor', source)
    }
    for (const link of behavior.links) {
      const from = anchors.get(link.from), to = anchors.get(link.to)
      if (from && to) target.edge(from.anchor, to.anchor, link.relation, 'source-anchor', {
        path: behaviorPath, behavior: behavior.id, from: { path: from.path, line: from.line }, to: { path: to.path, line: to.line },
      })
    }
    for (const check of behavior.checks) target.edge(node, target.node(`check:${check}`), 'suggests_check', 'manifest', { path: behaviorPath, behavior: behavior.id })
  }
  return { byPath, byBehavior }
}

function selectCI(changes, gap) {
  const removed = new Set(changes.removed), matched = [], perPath = new Map()
  for (const file of changes.files) {
    try {
      perPath.set(file, selectTests([file], undefined, removed.has(file) ? [file] : []))
      matched.push(file)
    } catch (error) {
      if (error.message !== `未配置测试映射：${file}；请更新scripts/ci-tests.mjs`) throw error
      gap({ code: 'UNMAPPED_CI_PATH', path: file, message: error.message })
    }
  }
  return { ci: selectTests(matched, undefined, changes.removed), perPath }
}

export async function buildImpact(root, requestedBase, requirement, { inputPaths: priorPaths = [], inspect } = {}) {
  const base = comparisonBase(root, requestedBase)
  const behaviors = readBehaviors(root)
  const inputPaths = [...new Set([behaviorPath, ...priorPaths, ...requirement.criteria.flatMap(item => item.paths),
    ...behaviors.flatMap(item => item.anchors.map(anchor => anchor.path))])].sort(compare)
  const capture = await captureGraphSource(root, base, inputPaths)
  requireThat(requestedBase !== undefined || base === capture.snapshot.head, 'HEAD changed while planning', 'GRAPH_SOURCE_CHANGED')
  requireThat(canonicalJSON(parseJSON(readSource(root, capture, behaviorPath), behaviorPath)) === canonicalJSON(behaviors),
    'Behavior catalog changed while planning', 'GRAPH_SOURCE_CHANGED')
  const gaps = [], target = graph()
  function gap(item) {
    requireThat(gaps.length < 8192, 'Graph exceeds 8192 source gaps', 'GRAPH_BUDGET')
    gaps.push(item)
  }
  for (const path of capture.manifest.keys()) target.node(`file:${path}`)
  for (const path of capture.changes.files) target.node(`file:${path}`)
  addNpmScripts(target, root, capture, gap)
  addCargo(target, root, gap)
  await addTypeScript(target, root, capture, gap)
  const commands = addTauri(target, root, capture)
  const anchors = addBehaviors(target, root, capture, behaviors, commands, gap)
  const implementation = requirement.criteria.map(item => {
    const paths = item.paths.filter(file => Boolean(capture.manifest.get(file) ?? capture.snapshot.extra[file]))
    const hits = [...(anchors.byBehavior.get(item.behavior)?.values() ?? [])]
    const available = paths.length > 0 || hits.length > 0
    if (!available) gap({ code: 'MISSING_IMPLEMENTATION_LINK', criterion: item.id, behavior: item.behavior, paths: item.paths })
    return { id: item.id, available, paths, anchors: hits.map(hit => hit.anchor) }
  })
  const { ci, perPath } = selectCI(capture.changes, gap)
  const relations = target.sorted(), incoming = new Map(), cargoByManifest = new Map()
  for (const edge of relations.edges) {
    if (!incoming.has(edge.to)) incoming.set(edge.to, [])
    incoming.get(edge.to).push(edge.id)
  }
  for (const node of relations.nodes) if (node.manifest) cargoByManifest.set(node.manifest, node.id)
  function reverse(file, hits) {
    const references = [`file:${file}`, cargoByManifest.get(file), ...hits.map(hit => hit.anchor)]
    return [...new Set(references.flatMap(id => incoming.get(id) ?? []))].sort(compare)
  }
  const requirementCi = requirement.criteria.map((item, index) => {
    const paths = new Map()
    for (const file of implementation[index].paths) paths.set(file, [{ basis: 'task-input', source: requirement.source.ref }])
    for (const hit of anchors.byBehavior.get(item.behavior)?.values() ?? []) {
      if (!paths.has(hit.path)) paths.set(hit.path, [])
      paths.get(hit.path).push(hit)
    }
    const files = [...paths.keys()].sort(compare), unmapped = []
    const { ci, perPath } = selectCI({ files, removed: [] }, item => unmapped.push(item))
    return { criterion: item.id, ci, unavailable: item.paths.filter(file => !implementation[index].paths.includes(file)), unmapped,
      paths: files.map(path => ({ path, sources: paths.get(path), ci: perPath.get(path) ?? null,
        reverse: reverse(path, anchors.byPath.get(path) ?? []) })) }
  })
  const removed = new Set(capture.changes.removed)
  const changes = capture.changes.files.map(path => {
    const hits = anchors.byPath.get(path) ?? []
    return { path, removed: removed.has(path), ci: perPath.get(path) ?? null, anchors: hits, reverse: reverse(path, hits) }
  })
  let after
  try { after = await captureGraphSource(root, base, inputPaths) } catch (error) {
    requireThat(false, `Unable to recheck planned graph source: ${error.message}`, 'GRAPH_SOURCE_CHANGED')
  }
  requireThat(sourceMatches(capture, after), 'Working-tree paths or snapshot changed while building graph', 'GRAPH_SOURCE_CHANGED')
  if (inspect) inspect(after)
  return { base, inputPaths, snapshot: capture.snapshot, changes: capture.changes, impacts: changes, ci, requirementCi, implementation, gaps, graph: relations }
}
