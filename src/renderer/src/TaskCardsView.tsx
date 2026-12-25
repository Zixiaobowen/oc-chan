import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Search from 'kubai-icons-react/icons/search'
import Sync from 'kubai-icons-react/icons/sync'
import CircleX from 'kubai-icons-react/icons/circle-x'
import { taskCardStatuses, filterTaskCards, taskCardRelations, type TaskCard, type TaskCardCatalog, type TaskCardStatus, type TaskCardViewState } from '../../shared/task-cards'
import { CollectorError, Empty, NativeSelect } from './components'
import { useI18n } from './i18n'
import type { TaskCardCatalogState } from './use-task-card-catalog'
import TaskCardCanvas, { type CanvasPosition } from './TaskCardCanvas'
import './task-cards.css'

const labels: Record<TaskCardStatus, [string, string]> = {
  draft: ['草稿', 'Draft'], pending: ['待处理', 'Pending'], ready: ['就绪', 'Ready'],
  running: ['执行中', 'Running'], reviewing: ['待验收', 'Reviewing'], blocked: ['阻塞', 'Blocked'],
  paused: ['暂停', 'Paused'], failed: ['失败', 'Failed'], completed: ['已完成', 'Completed'],
  cancelled: ['已取消', 'Cancelled'], skipped: ['已跳过', 'Skipped'], expired: ['已失效', 'Expired'], archived: ['已归档', 'Archived']
}

const fieldLabels: Record<string, [string, string]> = {
  schema_version: ['协议版本', 'Schema version'], revision: ['任务修订版本', 'Task revision'],
  project_ids: ['所属项目', 'Projects'], description: ['简介', 'Description'], type: ['任务类型', 'Type'],
  key: ['任务编号', 'Key'], tags: ['标签', 'Tags'], metadata: ['扩展属性', 'Metadata'],
  primary_project_id: ['主项目', 'Primary project'], milestone_ids: ['里程碑', 'Milestones'], related_task_ids: ['关联任务', 'Related tasks'],
  dependencies: ['依赖条件', 'Dependency conditions'], definition: ['工作定义', 'Definition'],
  background: ['背景', 'Background'], context: ['上下文', 'Context'], requirements: ['执行要求', 'Requirements'],
  scope: ['范围', 'Scope'], out_of_scope: ['排除范围', 'Out of scope'], constraints: ['约束', 'Constraints'],
  assumptions: ['假设', 'Assumptions'], references: ['参考资料', 'References'], inputs: ['输入', 'Inputs'],
  deliverables: ['交付物', 'Deliverables'], assignment: ['执行者与负责人', 'Assignment'], execution: ['执行配置', 'Execution'],
  schedule: ['调度与时间', 'Schedule'], recovery: ['重试与恢复', 'Recovery'], policy: ['权限与预算', 'Policy'],
  state: ['运行状态', 'Runtime state'], result: ['结果与证据', 'Result and evidence'], provenance: ['来源与模板', 'Provenance'],
  audit: ['审计', 'Audit'], value: ['价值与风险', 'Value and risk'], autonomy: ['自主执行权限', 'Autonomy'],
  context_management: ['上下文管理', 'Context management'], strategy: ['执行策略', 'Strategy'], resources: ['资源与互斥', 'Resources'],
  validity: ['时效性', 'Validity'], verification: ['验收策略', 'Verification'], side_effects: ['外部影响与回执', 'Side effects'],
  lineage: ['演进关系', 'Lineage'], communication: ['沟通与升级', 'Communication'], observability: ['监控', 'Observability'],
  governance: ['数据治理', 'Governance'], handoff: ['交接', 'Handoff'], resolved_inputs: ['绑定的上游产物', 'Resolved inputs'],
  node_instances: ['Goal / Graph 节点实例', 'Goal / Graph node instances'], runs: ['执行记录', 'Runs'],
  graph: ['Goal / Graph', 'Goal / Graph'], goal_run_id: ['Goal 运行 ID', 'Goal run ID'], graph_revision: ['图版本', 'Graph revision'],
  node_id: ['节点 ID', 'Node ID'], iteration: ['迭代轮次', 'Iteration'], task_revision: ['任务版本', 'Task revision'],
  run_id: ['执行 ID', 'Run ID'], checkpoint_ref: ['恢复点', 'Checkpoint'], verified: ['已验证事实与证据', 'Verified evidence'],
  decisions: ['已确定的决策', 'Decisions'], remaining: ['剩余工作', 'Remaining work'], next_action: ['下一步', 'Next action'],
  waiting_on: ['等待事项', 'Waiting on'], effect_receipt_refs: ['外部操作回执', 'Effect receipts'],
  created_at: ['创建时间', 'Created at'], updated_at: ['更新时间', 'Updated at'], completed_at: ['完成时间', 'Completed at']
}
const coreFields = ['id', 'title', 'objective', 'acceptance_criteria', 'status', 'priority', 'project_ids', 'parent_id', 'depends_on']
const handoffFields = ['handoff', 'resolved_inputs', 'node_instances', 'runs']
const fieldOrder = Object.keys(fieldLabels)
const emptyCards: TaskCard[] = []

function FieldName({ name }: { name: string }) {
  const { t } = useI18n()
  const label = Object.hasOwn(fieldLabels, name) ? fieldLabels[name] : undefined
  return label ? <><span>{t(...label)}</span><code>{name}</code></> : <span>{name}</span>
}

export function CardStatus({ status }: { status: TaskCardStatus }) {
  const { t } = useI18n()
  const tone = status === 'failed' ? 'error' : ['blocked', 'paused', 'expired'].includes(status) ? 'partial'
    : ['running', 'reviewing', 'completed'].includes(status) ? 'ok' : ['pending', 'ready'].includes(status) ? 'waiting' : 'disabled'
  return <span className={`badge badge-${tone}`}><span className="status-dot" aria-hidden="true" />{t(...labels[status])}</span>
}

// A bounded producer document may contain new fields. Keep their actual keys and
// values inspectable, including when the viewer predates a producer extension.
function FieldValue({ value }: { value: unknown }) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return <code>{String(value)}</code>
  if (typeof value === 'string') return <span className="card-field-text">{value || '""'}</span>
  if (Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string')) {
    return <ul className="card-field-list">{value.map((item, index) => <li key={index}>{item}</li>)}</ul>
  }
  return <pre className="card-field-json">{JSON.stringify(value, null, 2)}</pre>
}

function FieldGroup({ name, value, expanded = false }: { name: string; value: unknown; expanded?: boolean }) {
  const [open, setOpen] = useState(expanded)
  const entries = open && value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : []
  if (name === 'handoff') {
    const order = ['next_action', 'waiting_on', 'remaining', 'checkpoint_ref', 'verified', 'decisions', 'effect_receipt_refs', 'run_id', 'task_revision']
    const rank = (key: string) => order.includes(key) ? order.indexOf(key) : order.length
    entries.sort(([left], [right]) => rank(left) - rank(right))
  }
  return <details className="card-field-group" data-task-field={name} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><FieldName name={name} /></summary>
    {open && <div className="card-field-content">{entries.length ? <dl className="card-fields">
      {entries.map(([key, item]) => <div key={key}><dt><FieldName name={key} /></dt><dd><FieldValue value={item} /></dd></div>)}
    </dl> : <FieldValue value={value} />}</div>}
  </details>
}

function NodeInstances({ value }: { value: unknown }) {
  const { t } = useI18n()
  if (!Array.isArray(value) || value.length === 0) return <FieldGroup name="node_instances" value={value} />
  const instances = value.map((instance: unknown) => {
    const node = instance !== null && typeof instance === 'object' && !Array.isArray(instance) ? instance as Record<string, unknown> : null
    const parts = node ? [node.goal_run_id, node.graph_revision, node.node_id, node.iteration, node.task_revision] : []
    const identity = typeof node?.id === 'string' && node.id ? JSON.stringify(['id', node.id])
      : parts.length === 5 && parts.every(part => typeof part === 'number' || typeof part === 'string' && part.length > 0) ? JSON.stringify(['instance', ...parts]) : null
    return { instance, node, identity }
  })
  const counts = new Map<string, number>()
  for (const { identity } of instances) if (identity) counts.set(identity, (counts.get(identity) ?? 0) + 1)
  return <section className="card-nodes"><h3>{t('Goal / Graph 节点实例', 'Goal / Graph node instances')} <small>{value.length}</small></h3>
    {instances.map(({ instance, node, identity }, index) => {
      // Only an unambiguous producer identity can retain expansion across updates.
      const key = identity && counts.get(identity) === 1 ? identity : `unidentified:${index}:${JSON.stringify(instance)}`
      if (!node) return <FieldGroup key={key} name={`${index + 1}`} value={instance} />
      const iteration = typeof node.iteration === 'number' || typeof node.iteration === 'string' ? node.iteration : undefined
      const name = [node.goal_run_id, node.node_id, iteration !== undefined ? t(`第 ${iteration} 轮`, `Iteration ${iteration}`) : undefined]
        .filter(part => typeof part === 'string' && part.length > 0).join(' / ')
      const fields = Object.entries(node).filter(([key]) => key !== 'handoff' && key !== 'runs' && key !== 'resolved_inputs')
      return <div className="card-node-instance" key={key} data-node-identity={identity ?? undefined}><h4>{name || t(`节点实例 ${index + 1}`, `Node instance ${index + 1}`)}</h4>
        <dl className="card-fields">{fields.map(([key, item]) => <div key={key}><dt><FieldName name={key} /></dt><dd><FieldValue value={item} /></dd></div>)}</dl>
        {['handoff', 'resolved_inputs', 'runs'].filter(key => Object.hasOwn(node, key)).map(key => <FieldGroup key={key} name={key} value={node[key]} expanded={key === 'handoff'} />)}
      </div>
    })}
  </section>
}

function TaskCardDetail({ card, catalog, outsideFilter, close, select, headingRef }: {
  card: TaskCard; catalog: TaskCardCatalog; outsideFilter: boolean; close: () => void; select: (id: string) => void; headingRef: React.RefObject<HTMLHeadingElement | null>
}) {
  const { t } = useI18n()
  const byId = useMemo(() => new Map(catalog.cards.map(item => [item.id, item])), [catalog.cards])
  const relationships = useMemo(() => taskCardRelations(catalog.cards, card), [catalog.cards, card])
  const groups = [
    [t('父任务', 'Parent'), relationships.parent], [t('子任务', 'Children'), relationships.children],
    [t('前置依赖', 'Prerequisites'), relationships.upstream], [t('后续依赖', 'Dependents'), relationships.downstream]
  ] as const
  const presentHandoffFields = handoffFields.filter(name => Object.hasOwn(card, name))
  const extraFields = [...new Set([...fieldOrder, ...Object.keys(card)])]
    .filter(name => !coreFields.includes(name) && !handoffFields.includes(name) && Object.hasOwn(card, name))
  const [showDocument, setShowDocument] = useState(false)
  return <section className="panel task-card-detail" id="task-card-inspector" aria-labelledby="task-card-detail-title" data-task-detail={card.id}>
    <header className="task-detail-header"><div><div className="card-id">{card.id}</div><h2 id="task-card-detail-title" ref={headingRef} tabIndex={-1}>{card.title}</h2></div>
      <button type="button" className="button secondary" onClick={close} aria-label={t('关闭任务卡详情', 'Close task card details')} aria-keyshortcuts="Escape"><CircleX size={16} trigger="none" aria-hidden="true" /></button>
    </header>
    <div className="task-detail-body">
      <div className="card-status-row"><CardStatus status={card.status} />{card.priority && <strong>{card.priority}</strong>}</div>
      {outsideFilter && <p className="task-card-note">{t('当前任务卡在筛选结果之外。', 'This card lies outside the current filter.')}</p>}
      <section><h3>{t('目标', 'Objective')}</h3><p className="card-field-text">{card.objective}</p></section>
      <section><h3>{t('验收条件', 'Acceptance criteria')}</h3><ol className="card-field-list">{card.acceptance_criteria.map((item, index) => <li key={index}>{item}</li>)}</ol></section>
      {presentHandoffFields.length > 0 && <section className="card-field-groups" aria-label={t('交接与执行', 'Handoff and execution')}><h3>{t('交接与执行', 'Handoff and execution')}</h3>
        {presentHandoffFields.map(name => name === 'node_instances' ? <NodeInstances key={name} value={card[name]} />
          : <FieldGroup key={name} name={name} value={card[name]} expanded={name === 'handoff'} />)}
      </section>}
      <section><h3>{t('所属项目', 'Projects')}</h3><div className="card-projects">{card.project_ids.length ? card.project_ids.map((id, index) => <span key={`${id}:${index}`}>{id}</span>) : <span>{t('未归属项目', 'No project')}</span>}</div></section>
      <section><h3>{t('任务关系', 'Task relationships')}</h3><div className="card-relations">
        {groups.map(([label, ids]) => <div key={label}><h4>{label} <small>{ids.length}</small></h4>{ids.length ? <ul>{ids.map((id, index) => {
          const target = byId.get(id)
          return <li key={`${id}:${index}`}>{target ? <button type="button" className="card-relation-link" onClick={() => select(id)}><span>{target.title}</span><code>{id}</code><CardStatus status={target.status} /></button>
            : <span className="card-unavailable-ref"><code>{id}</code>{t('当前目录内未读到此卡', 'Card unavailable in this catalog')}</span>}</li>
        })}</ul> : <p>{t('无已读取关联', 'No recorded relationships')}</p>}</div>)}
      </div>{(catalog.truncated || catalog.issues.length > 0) && <p className="task-card-note">{t('读取范围不完整，反向关系可能缺失。', 'Coverage is incomplete; reverse relationships may be missing.')}</p>}</section>
      {extraFields.length > 0 && <section className="card-field-groups" aria-label={t('任务完整字段', 'Full task fields')}><h3>{t('任务完整字段', 'Full task fields')}</h3>
        {extraFields.map(name => <FieldGroup key={name} name={name} value={card[name]} />)}
      </section>}
      <details className="card-field-group" data-task-field="original-json" open={showDocument} onToggle={event => setShowDocument(event.currentTarget.open)}><summary>{t('原始 JSON', 'Original JSON')}</summary>{showDocument && <pre className="card-field-json">{catalog.documents.get(card.id)}</pre>}</details>
    </div>
  </section>
}

export default function TaskCardsView({ active, data, view, onViewChange, revealId, onRevealed }: {
  active: boolean; data: TaskCardCatalogState; view: TaskCardViewState; onViewChange: React.Dispatch<React.SetStateAction<TaskCardViewState>>
  revealId: string | null; onRevealed: () => void
}) {
  const { t, language } = useI18n()
  const { catalog, fetchedAt, error, loading, requestRefresh, projectPath, setProjectPath } = data
  const [draft, setDraft] = useState(projectPath)
  const path = draft.trim()
  const invalidPath = path !== '' && !path.startsWith('/')
  function changeSource(next: string) {
    setDraft(next)
    if (next === projectPath) return
    setProjectPath(next)
    onViewChange(current => ({ ...current, project: '', selectedId: null }))
  }
  const cards = catalog?.cards ?? emptyCards
  const projects = useMemo(() => Array.from(new Set(cards.flatMap(card => card.project_ids))).sort(), [cards])
  const { query, project, status } = view
  const filtered = useMemo(() => filterTaskCards(cards, { query, project, status }), [cards, query, project, status])
  const [mode, setMode] = useState<'list' | 'canvas'>('list')
  const [showIsolated, setShowIsolated] = useState(false)
  const canvasPosition = useRef<CanvasPosition | null>(null)
  const matching = useMemo(() => mode === 'canvas' ? new Set(filtered.map(card => card.id)) : null, [mode, filtered])
  const selected = cards.find(card => card.id === view.selectedId)
  const root = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const focusTarget = useRef<'detail' | 'list' | null>(null)
  const previousId = useRef<string | null>(null)
  function select(id: string) {
    previousId.current = id
    if (id === view.selectedId && headingRef.current) {
      headingRef.current.focus({ preventScroll: true }); headingRef.current.scrollIntoView({ block: 'nearest' })
      return
    }
    focusTarget.current = 'detail'
    onViewChange(current => ({ ...current, selectedId: id }))
  }
  const close = useCallback(() => {
    previousId.current = view.selectedId
    focusTarget.current = 'list'
    onViewChange(current => ({ ...current, selectedId: null }))
  }, [view.selectedId, onViewChange])
  useEffect(() => {
    if (!view.selectedId) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      close()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [view.selectedId, close])
  useLayoutEffect(() => {
    if (revealId === null || !catalog || revealId !== view.selectedId) return
    const target = headingRef.current ?? searchRef.current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
    onRevealed()
  }, [revealId, selected?.id, view.selectedId, catalog, onRevealed])
  useLayoutEffect(() => {
    if (focusTarget.current === 'detail' && headingRef.current) {
      headingRef.current.focus({ preventScroll: true }); headingRef.current.scrollIntoView({ block: 'nearest' })
    } else if (focusTarget.current === 'list') {
      const attribute = mode === 'canvas' ? 'data-task-graph-card' : 'data-task-card'
      const card = previousId.current && root.current?.querySelector<HTMLButtonElement>(`[${attribute}="${CSS.escape(previousId.current)}"]`)
      if (card) card.focus(); else searchRef.current?.focus()
    }
    focusTarget.current = null
  }, [mode, view.selectedId, selected?.id])
  const filtering = Boolean(view.query || view.project || view.status)
  return <div ref={root} className="task-cards-view">
    <form className="task-card-path" onSubmit={event => {
      event.preventDefault()
      if (!active || invalidPath) return
      if (path === projectPath && !loading) requestRefresh()
      changeSource(path)
    }}>
      <label htmlFor="task-project-path">{t('扫描路径', 'Scan path')}</label>
      <input id="task-project-path" data-task-project-path="" value={draft} onChange={event => setDraft(event.currentTarget.value)}
        spellCheck={false} autoCapitalize="off" autoComplete="off" aria-invalid={invalidPath} aria-describedby="task-path-hint"
        placeholder={t('项目根目录或任务卡目录的绝对路径', 'Absolute path to a project or task card directory')} />
      <button className="button secondary" type="submit" data-task-project-apply="" disabled={!active || invalidPath || (loading && path === projectPath)}>
        {path === projectPath ? t('重新扫描', 'Rescan') : t('应用', 'Apply')}
      </button>
      <button className="text-button" type="button" data-task-project-reset="" disabled={!active || (!draft && !projectPath)}
        onClick={() => changeSource('')}>{t('恢复默认', 'Reset to default')}</button>
      <span id="task-path-hint" role="status">{invalidPath ? t('请输入以 / 开头的绝对路径。', 'Enter an absolute path starting with /.')
        : t('可扫描项目中的 oc-task-cards、.oc-task-cards，也可直接填写 task-cards 目录。', 'Scan a project for oc-task-cards or .oc-task-cards, or enter a task-cards directory directly.')}</span>
    </form>
    {catalog && <p className="task-card-directory">{t('当前默认目录', 'Current default directory')} <code>{catalog.directory}</code></p>}
    {projectPath && catalog?.directories && (catalog.directories.length ? <details className="task-card-directories" data-task-directories="">
      <summary>{t(`已发现的任务卡目录（${catalog.directories.length}）`, `Task card directories found (${catalog.directories.length})`)}</summary>
      <ul>{catalog.directories.map(directory => <li key={directory}><code data-task-directory={directory}>{directory}</code></li>)}</ul>
    </details> : <p className="task-card-directory" role="status">{t('在已扫描范围内没有找到任务卡目录。', 'No task card directories found in the scanned area.')}</p>)}
    <div className="task-card-toolbar">
      <label className="search-field"><Search size={15} trigger="none" aria-hidden="true" /><input ref={searchRef} type="search" value={view.query} onChange={event => { const query = event.currentTarget.value; onViewChange(current => ({ ...current, query })) }} placeholder={t('搜索标题、ID、内容…', 'Search titles, IDs, content…')} aria-label={t('搜索任务卡', 'Search task cards')} /></label>
      <label className="task-card-filter"><span>{t('项目', 'Project')}</span><NativeSelect value={view.project} onChange={event => onViewChange(current => ({ ...current, project: event.target.value }))}>
        <option value="">{t('全部项目', 'All projects')}</option><option value="unassigned">{t('未归属项目', 'No project')}</option>
        {view.project.startsWith('project:') && !projects.includes(view.project.slice(8)) && <option value={view.project}>{view.project.slice(8)}</option>}
        {projects.map(id => <option key={id} value={`project:${id}`}>{id}</option>)}
      </NativeSelect></label>
      <label className="task-card-filter"><span>{t('状态', 'Status')}</span><NativeSelect value={view.status} onChange={event => onViewChange(current => ({ ...current, status: event.target.value as TaskCardViewState['status'] }))}>
        <option value="">{t('全部状态', 'All statuses')}</option>{taskCardStatuses.map(status => <option key={status} value={status}>{t(...labels[status])}</option>)}
      </NativeSelect></label>
      <button type="button" className="button secondary task-card-refresh" onClick={() => { if (active && !loading) requestRefresh() }} aria-disabled={!active || loading} aria-busy={loading && active}><Sync size={15} trigger="none" aria-hidden="true" className={loading && active ? 'spinning' : ''} />{t('刷新任务卡', 'Refresh cards')}</button>
      <div className="segmented" role="group" aria-label={t('任务卡视图', 'Task card view')}>
        {(['list', 'canvas'] as const).map(next => <button className={mode === next ? 'active' : undefined} key={next} type="button"
          data-task-view={next} aria-pressed={mode === next} onClick={() => setMode(next)}>{next === 'list' ? t('列表', 'List') : t('画布', 'Canvas')}</button>)}
      </div>
    </div>
    <div className="task-card-caption">
      <span role="status">{catalog ? t(`${filtered.length} / ${cards.length} 张已读取任务卡`, `${filtered.length} / ${cards.length} loaded cards`) : active ? t('等待任务卡数据', 'Waiting for task cards') : t('显示已暂停', 'Display paused')}{catalog?.truncated ? t(' · 读取范围受限', ' · Limited coverage') : ''}</span>
      {filtering && <button type="button" className="text-button" onClick={() => { onViewChange(current => ({ ...current, query: '', project: '', status: '' })); searchRef.current?.focus() }}>{t('清除筛选', 'Clear filters')}</button>}
      {fetchedAt && <time dateTime={fetchedAt.toISOString()}>{t('最近读取', 'Last read')} {fetchedAt.toLocaleTimeString(language, { hour12: false })}</time>}
    </div>
    <CollectorError error={error} onRetry={() => { if (active) requestRefresh() }} />
    {catalog && (catalog.truncated || catalog.issues.length > 0) && <details className="task-card-issues"><summary>{t(`任务卡读取不完整 · ${catalog.issues.length} 个文件问题`, `Incomplete task card coverage · ${catalog.issues.length} file issues`)}</summary>
      {catalog.truncated && <p>{t('超出本次读取额度，显示已成功读取的任务卡。', 'The read budget was reached; successfully loaded cards are shown.')}</p>}
      <ul>{catalog.issues.map((issue, index) => <li key={index}><code>{issue.file}</code><span>{issue.message}</span></li>)}</ul>
    </details>}
    <div className="task-card-layout" data-selected={Boolean(selected)} data-mode={mode}>
      {catalog && matching && cards.length > 0 ? <TaskCardCanvas cards={cards} matching={matching} selectedId={view.selectedId} onSelect={select}
        status={card => <CardStatus status={card.status} />} position={canvasPosition} showIsolated={showIsolated} setShowIsolated={setShowIsolated} /> : <div className="task-card-grid">
        {filtered.map(card => <button type="button" className="task-card" key={card.id} data-task-card={card.id} aria-expanded={card.id === view.selectedId} onClick={() => select(card.id)}>
          <span className="task-card-top"><code className="card-id">{card.id}</code><CardStatus status={card.status} /></span>
          <strong className="task-card-title">{card.title}</strong><span className="task-card-objective">{card.objective}</span>
          <span className="card-projects">{card.project_ids.length > 0 ? <>{card.project_ids.slice(0, 4).map((id, index) => <span key={`${id}:${index}`}>{id}</span>)}{card.project_ids.length > 4 && <span>+{card.project_ids.length - 4}</span>}</> : <span>{t('未归属项目', 'No project')}</span>}</span>
          <span className="task-card-bottom">{card.priority && <strong>{card.priority}</strong>}{card.parent_id && <span>{t('子任务', 'Subtask')}</span>}<span>{t(`${card.depends_on.length} 项前置依赖`, `${card.depends_on.length} prerequisites`)}</span>{(card.handoff || card.node_instances) != null && <span>{t('交接 / 节点', 'Handoff / Nodes')}</span>}</span>
        </button>)}
        {catalog && filtered.length === 0 && <div className="panel task-cards-empty"><Empty title={cards.length ? t('没有匹配的任务卡', 'No matching task cards') : t('暂无任务卡', 'No task cards yet')}>
          {cards.length ? t('调整项目、状态或搜索条件。', 'Adjust the project, status or search filter.') : t('填写已有任务卡目录，或将 JSON 任务卡发布到当前默认目录。', 'Enter an existing task card directory or publish JSON task cards to the current default directory.')}
        </Empty></div>}
        {!catalog && !error && <div className="panel task-cards-empty"><Empty title={active ? t('正在读取任务卡…', 'Loading task cards…') : t('继续显示后读取任务卡', 'Resume display to load task cards')} /></div>}
      </div>}
      {selected && catalog && <TaskCardDetail key={selected.id} card={selected} catalog={catalog} outsideFilter={!filtered.includes(selected)} close={close} select={select} headingRef={headingRef} />}
    </div>
    {view.selectedId && !selected && catalog && <div className="task-card-issues" role="status">{t('当前读取结果中未找到选中的任务卡。', 'The selected card is absent from the current catalog.')} <code>{view.selectedId}</code> <button type="button" className="text-button" onClick={close}>{t('关闭详情', 'Close details')}</button></div>}
  </div>
}
