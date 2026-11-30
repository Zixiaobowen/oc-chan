import path from 'node:path'
import { limits, queryAudit } from '../dependency-review.mjs'
import { queryCargoAudit, readBounded, sha256 } from '../rust-dependencies.mjs'
import { canonicalJSON, commitId, compare, digestId, fields, gitLine, MiB, object, parseJSON, relativeFile, repoFile, requireThat, taskId, text, timestamp } from './contracts.mjs'
import { compareTechnologyVersions, latestTechnologyVersion, technologyInputs } from './technology-inventory.mjs'

const registry = 'https://registry.npmjs.org/'
const advisoryDatabase = 'https://github.com/RustSec/advisory-db'
const kinds = ['security', 'maintenance', 'update', 'breaking-update']
const ecosystems = ['npm', 'cargo', 'node', 'rust', 'sparkle']
const packageName = /^(?:@[a-z\d_.-]+\/)?[a-z\d][a-z\d_.-]*$/i
const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i
const rustsec = /^RUSTSEC-\d{4}-\d{4}$/
const periodPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/
const maxCandidates = 256
const inputsRequired = ['package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', '.github/workflows/build.yml', 'resources/sparkle.json']

function diagnostic(error) {
  return String(error?.message ?? error).split(/\r?\n/, 1)[0].replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 384) || 'Unknown source error'
}

function evidenceURL(value) {
  if (!text(value, 2048) || !/^https:\/\/[^\s\\]+$/.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch {
    return false
  }
}

function candidateId({ ecosystem, name, current, kind, target }) {
  const identity = [ecosystem, name, current, kind, target]
  const label = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32)
  return `tech-${ecosystem}-${label}-${sha256(canonicalJSON(identity)).slice(0, 16)}`
}

function makeCandidate(component, kind, target, url, detail = null) {
  const { ecosystem, name, current, paths } = component
  const result = { ecosystem, name, current, kind, target, url, detail, paths }
  return { id: candidateId(result), ...result }
}

function validCandidate(candidate) {
  if (!fields(candidate, ['id', 'ecosystem', 'name', 'current', 'kind', 'target', 'url', 'detail', 'paths']) ||
    !ecosystems.includes(candidate.ecosystem) || !kinds.includes(candidate.kind) || !text(candidate.name, 214) || !packageName.test(candidate.name) ||
    !text(candidate.current, 128) || !text(candidate.target, 128) || !evidenceURL(candidate.url) ||
    !(candidate.detail === null || text(candidate.detail, 64)) || !Array.isArray(candidate.paths) || !candidate.paths.length ||
    candidate.paths.length > 16 || !candidate.paths.every(relativeFile) || new Set(candidate.paths).size !== candidate.paths.length) return false
  const { ecosystem, current, kind, target, paths } = candidate
  if (!paths.includes({ npm: 'package-lock.json', cargo: 'Cargo.lock', node: '.github/workflows/build.yml', rust: 'rust-toolchain.toml', sparkle: 'resources/sparkle.json' }[ecosystem])) return false
  const advisory = kind === 'security' || kind === 'maintenance'
  if (advisory && !['npm', 'cargo'].includes(ecosystem)) return false
  if (ecosystem === 'node' ? !/^[1-9]\d{0,3}$/.test(current) : !version.test(current)) return false
  if (advisory) {
    if (!(ecosystem === 'cargo' ? rustsec.test(target) : /^(?:GHSA-[a-z\d-]+|\d+)$/.test(target))) return false
  } else if (!version.test(target)) return false
  return typeof candidate.id === 'string' && taskId.test(candidate.id) && candidate.id === candidateId(candidate)
}

function addCandidate(target, item) {
  requireThat(validCandidate(item), `Invalid update candidate: ${item.ecosystem}/${item.name}`)
  requireThat(target.has(item.id) || target.size < maxCandidates, `Technology review exceeds ${maxCandidates} candidates`, 'GRAPH_BUDGET')
  target.set(item.id, item)
}

function compatibilityLine(version) {
  const [major, minor, patch] = version.split('+', 1)[0].split('.')
  if (major !== '0') return major
  return minor !== '0' ? `0.${minor}` : `0.0.${patch}`
}

function npmFindings(audit, lock, candidates) {
  let edges = 0
  for (const [name, finding] of Object.entries(audit.vulnerabilities)) {
    requireThat(Array.isArray(finding?.via) && finding.via.length > 0 && finding.via.length <= limits.packages &&
      Array.isArray(finding.nodes) && finding.nodes.length > 0 && finding.nodes.length <= limits.packages, `Invalid npm advisory inventory: ${name}`)
    for (const advisory of finding.via) {
      requireThat(++edges <= limits.auditEdges, 'npm advisory traversal exceeds budget', 'GRAPH_BUDGET')
      if (typeof advisory === 'string') continue // npm also reports propagation through dependents.
      const id = /^https:\/\/github\.com\/advisories\/(GHSA-[a-z\d-]+)$/.exec(advisory?.url)?.[1] ??
        (Number.isSafeInteger(advisory?.source) ? String(advisory.source) : null)
      requireThat(id && evidenceURL(advisory.url) && text(advisory.severity, 64), `Invalid npm advisory for ${name}`)
      for (const location of finding.nodes) {
        requireThat(++edges <= limits.auditEdges, 'npm advisory traversal exceeds budget', 'GRAPH_BUDGET')
        const current = typeof location === 'string' && Object.hasOwn(lock.packages, location) ? lock.packages[location].version : null
        requireThat(typeof current === 'string', `npm advisory references a missing lock entry: ${name}`)
        const component = { ecosystem: 'npm', name, current, paths: ['package.json', 'package-lock.json'] }
        addCandidate(candidates, makeCandidate(component, 'security', id, advisory.url, advisory.severity))
      }
    }
  }
  requireThat(audit.metadata.vulnerabilities.total === 0 || candidates.size > 0, 'npm audit reported vulnerabilities without an advisory origin')
}

function cargoFindings(raw, candidates) {
  function add(finding, kind, detail) {
    const id = finding?.advisory?.id
    requireThat(typeof id === 'string' && rustsec.test(id), 'RustSec finding has no advisory identity')
    const component = { ecosystem: 'cargo', name: finding.package?.name, current: finding.package?.version, paths: ['Cargo.toml', 'Cargo.lock'] }
    addCandidate(candidates, makeCandidate(component, kind, id, `https://rustsec.org/advisories/${id}.html`, detail))
  }
  for (const finding of raw.vulnerabilities.list) add(finding, 'security', null)
  for (const [kind, items] of Object.entries(raw.warnings)) {
    for (const finding of items) add(finding, 'maintenance', kind)
  }
}

function inputDigestsMatch(root, inputs, paths = Object.keys(inputs)) {
  return paths.every(filename => {
    const file = repoFile(root, filename)
    return file && Object.hasOwn(inputs, filename) && sha256(readBounded(file.filename)) === inputs[filename]
  })
}

export async function collectTechnologyReview(root, {
  latestVersion = latestTechnologyVersion,
  npmAudit = queryAudit,
  rustAudit = queryCargoAudit,
} = {}) {
  const head = gitLine(root, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const observedAt = new Date().toISOString()
  const snapshot = { schema: 1, period: observedAt.slice(0, 7), observedAt, head }
  let inventory
  try {
    inventory = technologyInputs(root)
  } catch (error) {
    return { ...snapshot, inputs: {}, status: 'incomplete', errors: [`Technology inventory: ${diagnostic(error)}`],
      components: [], audits: {}, candidates: [] }
  }
  const { components: observedComponents, hashes: inputs } = inventory
  const candidates = new Map(), errors = [], components = []
  // All queries share the same deadline policy, with at most two requests in flight.
  async function observe(component) {
    try {
      const latest = await latestVersion(component)
      const { current, ecosystem } = component
      const latestLine = compatibilityLine(latest.version)
      const comparison = ecosystem === 'node' ? compare(Number(latestLine), Number(current)) : compareTechnologyVersions(latest.version, current)
      if (comparison > 0) {
        const kind = latestLine === compatibilityLine(current) ? 'update' : 'breaking-update'
        addCandidate(candidates, makeCandidate(component, kind, latest.version, latest.url))
      }
      return { ...component, latest, error: null }
    } catch (error) {
      return { ...component, latest: null, error: diagnostic(error) }
    }
  }
  for (let index = 0; index < observedComponents.length; index += 2) {
    components.push(...await Promise.all(observedComponents.slice(index, index + 2).map(observe)))
  }
  function audit(source, run) {
    const findings = new Map()
    try {
      const facts = run(findings)
      requireThat(candidates.size + findings.size <= maxCandidates, `Technology review exceeds ${maxCandidates} candidates`, 'GRAPH_BUDGET')
      for (const [id, item] of findings) candidates.set(id, item)
      return { source, status: 'complete', ...facts }
    } catch (error) {
      return { source, status: 'incomplete', error: diagnostic(error) }
    }
  }
  const audits = {
    npm: audit(registry, findings => {
      const { audit } = npmAudit(root, { registry })
      const lock = parseJSON(readBounded(path.join(root, 'package-lock.json')), 'package-lock.json')
      npmFindings(audit, lock, findings)
      return { vulnerabilities: audit.metadata.vulnerabilities.total }
    }),
    cargo: audit(advisoryDatabase, findings => {
      const { raw } = rustAudit(root)
      cargoFindings(raw, findings)
      return { vulnerabilities: raw.vulnerabilities.count, warnings: Object.values(raw.warnings).reduce((sum, items) => sum + items.length, 0), database: raw.database }
    }),
  }
  if (!inputDigestsMatch(root, inputs) || gitLine(root, ['rev-parse', '--verify', 'HEAD^{commit}']) !== head) {
    errors.push('Repository inputs changed during the review. Run again on a stable snapshot.')
    candidates.clear()
  }
  const complete = !errors.length && components.every(item => !item.error) && Object.values(audits).every(item => item.status === 'complete')
  const updates = [...candidates.values()].sort((a, b) => compare(kinds.indexOf(a.kind), kinds.indexOf(b.kind)) || compare(a.id, b.id))
  return { ...snapshot, inputs, status: complete ? 'complete' : 'incomplete', errors, components, audits, candidates: updates }
}

export function validateTechnologyObservation(review) {
  requireThat(fields(review, ['period', 'observedAt', 'head', 'reportSha256', 'status', 'candidate']) &&
    typeof review.period === 'string' && periodPattern.test(review.period) && timestamp(review.observedAt) && review.observedAt.startsWith(review.period) &&
    typeof review.head === 'string' && commitId.test(review.head) && typeof review.reportSha256 === 'string' && digestId.test(review.reportSha256) &&
    ['complete', 'incomplete'].includes(review.status) && validCandidate(review.candidate), 'Invalid technology review observation')
  return review
}

export function technologyRequirement(root, task, filename) {
  const bytes = readBounded(path.resolve(filename), MiB)
  const report = parseJSON(bytes, filename)
  requireThat(report?.schema === 1 && object(report.inputs) && Object.keys(report.inputs).length <= 128 &&
    inputsRequired.every(key => Object.hasOwn(report.inputs, key)) && Object.entries(report.inputs).every(([file, hash]) => relativeFile(file) && typeof hash === 'string' && digestId.test(hash)) &&
    Array.isArray(report.errors) && !report.errors.length && Array.isArray(report.candidates) && report.candidates.length <= maxCandidates &&
    report.candidates.every(validCandidate) && new Set(report.candidates.map(candidate => candidate.id)).size === report.candidates.length,
  'Invalid technology review report or its source snapshot changed')
  const candidate = report.candidates.find(item => item.id === task)
  requireThat(candidate, `Candidate is absent from the report: ${task}`, 'GRAPH_TASK_NOT_FOUND')
  const { ecosystem, name, current, kind, target, url, paths } = candidate
  const review = validateTechnologyObservation({ period: report.period, observedAt: report.observedAt, head: report.head,
    reportSha256: sha256(bytes), status: report.status, candidate })
  const advisory = kind === 'security' || kind === 'maintenance'
  const checks = (['cargo', 'rust'].includes(ecosystem) ? ['ci-rust'] : ['ci-js']).map(id => ({ id, expect: { exitCode: 0 } }))
  if (kind === 'security') checks.push({ id: 'local-delivery', expect: { dependenciesValidation: 'verified' } })
  const requirement = {
    parent: null,
    source: { kind: 'technology-review', ref: url, review },
    text: advisory ? `评估 ${ecosystem} ${name}@${current} 对应的公告 ${target}。` : `评估并更新 ${ecosystem} ${name}，当前 ${current}，上游候选 ${target}。`,
    constraints: ['依据上游发布说明或公告确认影响、支持平台和兼容性。', '实施后用当前工作树的工程图计划登记实际回执。'],
    criteria: [{ id: 'technology-acceptance', behavior: null, paths, checks,
      observable: advisory ? `确认 ${target} 在当前依赖闭包中的影响，修复受影响路径并复核审计结果。` : `确认 ${name} 的目标版本适用，更新相关清单并验证直接受影响的功能。` }],
    questions: [advisory ? '公告是否影响 arm64 成品或构建工具，适用的处置和复验范围是什么？' : '本次采用哪个版本，哪些兼容性和运行行为需要单独验证？'],
  }
  return { requirement, assertInputs() {
    requireThat(inputDigestsMatch(root, report.inputs, paths), 'Technology candidate inputs differ from this worktree. Generate a fresh report.', 'GRAPH_SOURCE_CHANGED')
  } }
}
