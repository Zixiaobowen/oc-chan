import { fields, relativeFile, requireThat, taskId, text } from './contracts.mjs'

const scope = {
  'ci-js': '计划选定的 JavaScript 测试文件', 'ci-rust': '计划选定的 Rust 测试组',
  'tern-hidden': '隐藏 WKWebView 内的 2D 菜单、键盘焦点、无头拒绝与实例回收', 'tern-foreground': '同次可见交互的 Tern 前台窗口、会话、标签和分屏身份',
  'collectors-hidden': '隐藏 WKWebView 实测采集来源、分区、重试恢复及实例回收',
  'events-hidden': '隐藏 WKWebView 实测事件分页重试、键盘焦点及实例回收',
  'project-board-hidden': '隐藏 WKWebView 实测项目泳道、分页、详情焦点、状态刷新及实例回收',
  'task-cards-hidden': '隐藏 WKWebView 实测任务卡文件、交接与刷新、画布双宽度、IPC 拒绝及实例回收',
  'handoff-view': '实际任务交接页面中的展开、状态及本地引用',
  'package-size': '同一已核对 arm64 构建的应用、Tern helper、ZIP 和 DMG 大小',
  'local-app-gate': '检查当时各已登记工作树中提交门禁扫描的副本', 'local-app-cleanup': '该工作树本次操作列出的应用和实例，生产者未提供源码摘要',
  'local-delivery': '本地 arm64 交付清单、构建身份及声明的包验证', 'local-install': '该构建安装到 /Applications/OC Chan.app 后的就绪事务',
  'github-main': '读取时 GitHub main 的提交', 'github-release': '对应工作流、标签与已上传发布附件的摘要',
  'worktree-closeout': '该工作树的门禁及目录、Git 登记移除回执',
}

export function latestEvidence(records, plan) {
  const byCheck = new Map()
  if (plan) for (const record of records) {
    if (record.type !== 'evidence' || record.plan !== plan.seq || record.revision !== plan.revision || record.snapshotKey !== plan.snapshot.key) continue
    const previous = byCheck.get(record.check)
    if (!previous || Date.parse(record.finishedAt) >= Date.parse(previous.finishedAt)) byCheck.set(record.check, record)
  }
  return byCheck
}

function checkResult(check, record) {
  const missingFacts = [], mismatches = []
  for (const [key, expected] of Object.entries(check.expect ?? {})) {
    if (!record || !Object.hasOwn(record.facts, key)) missingFacts.push(key)
    else if (record.facts[key] !== expected) mismatches.push({ key, expected, actual: record.facts[key] })
  }
  let status = 'pending'
  if (record?.status === 'failed' || mismatches.length) status = 'failed'
  else if (record?.status === 'passed' && !missingFacts.length) status = 'verified'
  return { ...check, status, evidence: record?.seq ?? null, missingFacts, mismatches }
}

export function evaluateCriteria(requirement, plan, latest, snapshot) {
  const links = new Map(plan?.implementation.map(item => [item.id, item]) ?? [])
  return requirement.criteria.map(item => {
    const implementation = links.get(item.id), checks = item.checks.map(check => {
      let record = latest.get(check.id)
      if (snapshot?.matches === false || snapshot?.live === false && !(check.id === 'worktree-closeout' && record?.status === 'passed')) record = null
      return checkResult(check, record)
    })
    let status = 'pending'
    if (snapshot?.matches === false) status = 'stale'
    else if (checks.some(check => check.status === 'failed')) status = 'failed'
    else if (implementation?.available && checks.length && checks.every(check => check.status === 'verified')) status = 'verified'
    return { ...item, implementation: implementation ?? null, checks, status }
  })
}

export function taskStatus(requirement, criteria, snapshot) {
  if (snapshot?.live === false) return 'archived'
  if (snapshot?.matches === false) return 'stale'
  if (criteria.some(item => item.status === 'failed')) return 'failed'
  return !requirement.questions.length && criteria.length && criteria.every(item => item.status === 'verified') ? 'verified' : 'pending'
}

export function deliveryHistory(records, latest, snapshot) {
  const evidence = records.filter(item => item.type === 'evidence'), builds = new Map()
  for (const record of evidence) if (record.check === 'local-delivery' && record.status === 'passed') {
    const key = `${record.facts.sourceDigest}/${record.facts.buildId}`
    if (!builds.has(key)) builds.set(key, [])
    builds.get(key).push(record.seq)
  }
  return evidence.map(record => ({ ...record, scope: scope[record.check], observedAt: record.finishedAt,
    current: latest.get(record.check)?.seq === record.seq && (snapshot?.matches === true ||
      snapshot?.live === false && record.check === 'worktree-closeout' && record.status === 'passed'),
    ...(record.check === 'local-install' ? { deliveryEvidence: builds.get(`${record.facts.sourceDigest}/${record.facts.buildId}`) ?? [] } : {}),
  }))
}

export function incidentHistory(records) {
  const resolutions = new Map(records.filter(item => item.type === 'resolution').map(item => [item.incident, item]))
  return records.filter(item => item.type === 'incident').map(item => ({ ...item,
    status: resolutions.has(item.seq) ? 'resolved' : 'open', resolution: resolutions.get(item.seq) ?? null }))
}

function at(records, seq, type) {
  requireThat(Number.isSafeInteger(seq) && seq > 0 && records[seq - 1]?.type === type, `Expected ${type} record at ${seq}`)
  return records[seq - 1]
}

export function validateIncident(data, state) {
  requireThat(fields(data, ['revision', 'plan', 'criterion', 'behavior', 'evidence', 'source', 'observed']) &&
    typeof data.criterion === 'string' && taskId.test(data.criterion) && fields(data.source, ['kind', 'ref']) &&
    ['omp', 'manual'].includes(data.source.kind) && text(data.source.ref) && text(data.observed, 32 * 1024), 'Invalid incident input or observation source')
  const plan = at(state.records, data.plan, 'plan'), requirement = at(state.records, data.revision, 'requirement')
  const criterion = requirement.criteria.find(item => item.id === data.criterion)
  requireThat(plan.revision === data.revision && criterion && data.behavior === criterion.behavior, 'Incident criterion, behavior or plan differs')
  if (data.evidence !== null) {
    const evidence = at(state.records, data.evidence, 'evidence'), check = criterion.checks.find(check => check.id === evidence.check)
    requireThat(check && evidence.plan === plan.seq && checkResult(check, evidence).status === 'failed', 'Incident needs a failed observation for its criterion and plan')
  }
}

export function validateResolution(data, state, plan) {
  requireThat(fields(data, ['incident', 'cause', 'source', 'fixPaths', 'verification']) && text(data.cause, 32 * 1024) &&
    fields(data.source, ['path', 'line']) && relativeFile(data.source.path) && Number.isSafeInteger(data.source.line) && data.source.line > 0 &&
    Array.isArray(data.fixPaths) && data.fixPaths.length > 0 && data.fixPaths.length <= 16 && data.fixPaths.every(relativeFile) &&
    new Set(data.fixPaths).size === data.fixPaths.length, 'Invalid resolution or cause source')
  const incident = at(state.records, data.incident, 'incident'), evidence = at(state.records, data.verification, 'evidence')
  requireThat(!state.records.some(record => record.type === 'resolution' && record.incident === incident.seq), 'Incident already resolved')
  const latest = latestEvidence(state.records, plan)
  const criterion = evaluateCriteria(state.requirement, plan, latest, { live: true, matches: true }).find(item => item.id === incident.criterion)
  const previous = incident.evidence === null ? null : state.records[incident.evidence - 1]
  requireThat(plan && evidence.plan === plan.seq && evidence.seq > incident.seq && evidence.status === 'passed' &&
    (!previous || previous.check === evidence.check && Date.parse(evidence.finishedAt) >= Date.parse(previous.finishedAt)) &&
    criterion?.behavior === incident.behavior && criterion.status === 'verified' && criterion.checks.some(check => check.evidence === evidence.seq),
  'Resolution needs the latest passing verification of the same criterion at the current plan')
  return { incident, evidence }
}

export function behaviorLessons(task, records, behavior) {
  const results = []
  for (const incident of incidentHistory(records)) {
    if (incident.behavior !== behavior || !incident.resolution) continue
    const resolution = incident.resolution, proof = records[resolution.verification - 1]
    results.push({ task, incident: incident.seq, criterion: incident.criterion, cause: resolution.cause, source: resolution.source,
      fixPaths: resolution.fixPaths, revision: proof.revision, plan: proof.plan, verification: proof.seq, check: proof.check,
      snapshotKey: proof.snapshotKey, artifacts: proof.artifacts, observationSource: incident.source })
  }
  return results
}
