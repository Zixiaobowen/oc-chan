import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import ArrowUpRight from 'kubai-icons-react/icons/arrow-up-right'
import ChevronRight from 'kubai-icons-react/icons/chevron-right'
import CircleX from 'kubai-icons-react/icons/circle-x'
import Search from 'kubai-icons-react/icons/search'
import type { TaskCard } from '../../shared/task-cards'
import type { AgentInfo, AgentSnapshot } from '../../shared/types'
import { Badge, CollectorError, Empty } from './components'
import { useI18n } from './i18n'
import { boardStages, buildProjectBoard, cardDate, cardRecord, cardStage, cardText, linkProjectBoardAgents, type BoardStage } from './project-board-model'
import { CardStatus } from './TaskCardsView'
import type { TaskCardCatalogState } from './use-task-card-catalog'
import { MAX_VIEW_QUERY_LENGTH } from './view-state'
import './project-board.css'

const labels: Record<BoardStage, [string, string]> = {
  queued: ['待下水', 'Up next'], progress: ['推进中', 'In progress'], review: ['待验收', 'In review'],
  done: ['已上岸', 'Completed'], other: ['其他状态', 'Other statuses'],
}
const previewCount = { queued: 2, progress: 3, review: 2, done: 2 }
const lanesPerPage = 8
const itemsPerPage = 20
const detailPreviewLimit = 12
const noCards: readonly TaskCard[] = []
const noAgents: readonly AgentInfo[] = []

export interface ProjectBoardView { query: string; page: number }
interface StagePanel { kind: 'stage'; project: string | null; stage: BoardStage }
type Panel = StagePanel | { kind: 'card'; project: string | null; id: string; from?: StagePanel } | { kind: 'agents' }

function Pager({ page, pageCount, onPage, label }: { page: number; pageCount: number; onPage: (page: number) => void; label: string }) {
  const { t } = useI18n()
  if (pageCount < 2) return null
  return <nav className="board-pager" aria-label={label}>
    <button type="button" className="button secondary" aria-disabled={page === 0} onClick={() => { if (page > 0) onPage(page - 1) }}>{t('上一页', 'Previous')}</button>
    <span role="status">{page + 1} / {pageCount}</span>
    <button type="button" className="button secondary" aria-disabled={page === pageCount - 1} onClick={() => { if (page < pageCount - 1) onPage(page + 1) }}>{t('下一页', 'Next')}</button>
  </nav>
}

function BoardCard({ card, agents, selected, onClick }: { card: TaskCard; agents?: readonly AgentInfo[]; selected: boolean; onClick: (event: MouseEvent<HTMLButtonElement>) => void }) {
  const { t, language } = useI18n()
  const completedAt = card.status === 'completed' ? cardDate(card, 'completed_at') : undefined
  const state = cardRecord(card.state)
  const note = card.status === 'completed' ? cardText(cardRecord(card.result)?.summary) : cardText(state?.blocked_reason) ?? cardText(state?.progress_message)
  return <button type="button" className="board-card" data-board-card={card.id} aria-expanded={selected}
    aria-controls={selected ? 'project-board-inspector' : undefined} onClick={onClick}>
    <span className="board-card-meta"><CardStatus status={card.status} />{card.priority && <span>{card.priority}</span>}</span>
    <strong>{card.title}</strong>
    {note && <span className="board-card-note">{note}</span>}
    {(agents?.length || completedAt !== undefined) ? <span className="board-card-meta board-card-foot">
      {agents?.length ? t(`${agents.length} 个关联 Agent`, `${agents.length} linked ${agents.length === 1 ? 'agent' : 'agents'}`) : null}
      {completedAt !== undefined && <time dateTime={new Date(completedAt).toISOString()}>{new Date(completedAt).toLocaleDateString(language, { month: 'short', day: 'numeric' })}</time>}
    </span> : null}
  </button>
}

function AgentRow({ agent, onOpen }: { agent: AgentInfo; onOpen: (agent: AgentInfo) => void }) {
  return <button type="button" className="board-list-row" data-board-agent={agent.id} onClick={() => onOpen(agent)}>
    <span><strong>{agent.summary || agent.name}</strong><small>{agent.runtime}{agent.cwd ? ` · ${agent.cwd}` : ''}</small></span>
    <Badge state={agent.state} /><ChevronRight trigger="none" size={15} aria-hidden="true" />
  </button>
}

function QuickCardDetail({ card, agents, onOpenAgent, onOpenCard }: { card: TaskCard; agents?: readonly AgentInfo[]; onOpenAgent: (agent: AgentInfo) => void; onOpenCard: (id: string) => void }) {
  const { t, language } = useI18n()
  const state = cardRecord(card.state), handoff = cardRecord(card.handoff), result = cardRecord(card.result)
  const progress = cardText(state?.progress_message)
  const blocked = cardText(state?.blocked_reason)
  const next = cardText(handoff?.next_action)
  const waiting = Array.isArray(handoff?.waiting_on) ? handoff.waiting_on.filter((item): item is string => Boolean(cardText(item))) : []
  const summary = cardText(result?.summary), output = cardText(result?.output)
  const artifacts = Array.isArray(result?.artifact_ids) ? result.artifact_ids.filter((item): item is string => Boolean(cardText(item))) : []
  const overflow = [waiting, artifacts, card.acceptance_criteria, agents ?? noAgents].some(items => items.length > detailPreviewLimit)
  const completedAt = card.status === 'completed' ? cardDate(card, 'completed_at') : undefined
  return <div className="board-detail-body" data-board-detail={card.id}>
    <div className="board-detail-meta"><CardStatus status={card.status} />{card.priority && <strong>{card.priority}</strong>}<code>{card.id}</code>
      {completedAt !== undefined && <time dateTime={new Date(completedAt).toISOString()}>{new Date(completedAt).toLocaleString(language)}</time>}
    </div>
    <section><h3>{t('工作目标', 'Objective')}</h3><p>{card.objective}</p></section>
    {(progress || blocked || next || waiting.length > 0) && <section><h3>{t('进展与交接', 'Progress and handoff')}</h3>
      {progress && <p>{progress}</p>}{blocked && <p className="board-detail-blocked">{blocked}</p>}
      {next && <p><strong>{t('下一步', 'Next step')}</strong> · {next}</p>}
      {waiting.length > 0 && <><h4>{t('等待事项', 'Waiting on')}</h4><ul>{waiting.slice(0, detailPreviewLimit).map((item, index) => <li key={index}>{item}</li>)}</ul></>}
    </section>}
    {agents?.length ? <section><h3>{t('关联 Agent', 'Linked agents')} · {agents.length}</h3><ul className="board-list">{agents.slice(0, detailPreviewLimit).map(agent => <li key={agent.id}><AgentRow agent={agent} onOpen={onOpenAgent} /></li>)}</ul></section> : null}
    {(summary || output || artifacts.length > 0) && <section><h3>{t('结果与产物', 'Results and artifacts')}</h3>
      {summary && <p>{summary}</p>}{output && <p>{output}</p>}
      {artifacts.length > 0 && <ul>{artifacts.slice(0, detailPreviewLimit).map((id, index) => <li key={index}><code>{id}</code></li>)}</ul>}
    </section>}
    <section><h3>{t('验收条件', 'Acceptance criteria')}</h3><ol>{card.acceptance_criteria.slice(0, detailPreviewLimit).map((item, index) => <li key={index}>{item}</li>)}</ol></section>
    {overflow && <p className="footnote">{t('面板列出各部分的前 12 项，完整记录见任务卡。', 'This panel previews the first 12 items per section. Open the card for full records.')}</p>}
    <button type="button" className="button secondary board-open-full" onClick={() => onOpenCard(card.id)}>{t('打开完整任务卡', 'Open full task card')}<ArrowUpRight trigger="none" size={15} aria-hidden="true" /></button>
  </div>
}

export default function ProjectBoard({ data, active, agents, agentCurrent, view, onViewChange, onOpenAgent, onOpenAgents, onOpenCard, onOpenCards }: {
  data: TaskCardCatalogState; active: boolean; agents: AgentSnapshot | null; agentCurrent: boolean
  view: ProjectBoardView; onViewChange: (view: ProjectBoardView) => void
  onOpenAgent: (agent: AgentInfo) => void; onOpenAgents: () => void; onOpenCard: (id: string) => void; onOpenCards: () => void
}) {
  const { t, language } = useI18n()
  const { catalog, fetchedAt, error, loading, requestRefresh } = data
  const cards = catalog?.cards ?? noCards
  const board = useMemo(() => buildProjectBoard(cards), [cards])
  const observedAgents = agents?.agents ?? noAgents
  const links = useMemo(() => linkProjectBoardAgents(cards, observedAgents), [cards, observedAgents])
  const projectName = (id: string | null) => id ?? t('未归属项目', 'No project')
  const query = view.query.trim().toLowerCase()
  const projects = useMemo(() => query ? board.projects.filter(lane => (lane.id ?? '未归属项目 no project').toLowerCase().includes(query)) : board.projects, [board, query])
  const pageCount = Math.max(1, Math.ceil(projects.length / lanesPerPage))
  const page = Math.min(view.page, pageCount - 1)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [requestedListPage, setListPage] = useState(0)
  const [stageQuery, setStageQuery] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ button: HTMLButtonElement; card?: { project: string | null; id: string } } | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const closeTarget = useRef(false)
  const listReturn = useRef<{ id: string; top: number } | null>(null)
  const selected = panel?.kind === 'card' ? board.byCard.get(panel.id) : undefined
  const panelProject = panel && panel.kind !== 'agents' ? panel.project : null
  const detailProject = selected && (panelProject === null ? selected.project_ids.length > 0 : !selected.project_ids.includes(panelProject))
    ? selected.project_ids[0] ?? null : panelProject
  const stageCards = panel?.kind === 'stage' ? board.lanes.get(panel.project)?.stages[panel.stage] ?? noCards : noCards
  const stageNeedle = stageQuery.trim().toLowerCase()
  const filteredCards = useMemo(() => stageNeedle ? stageCards.filter(card => card.title.toLowerCase().includes(stageNeedle) || card.id.toLowerCase().includes(stageNeedle)) : stageCards, [stageCards, stageNeedle])
  const listSize = panel?.kind === 'agents' ? links.unlinked.length : filteredCards.length
  const listPageCount = Math.max(1, Math.ceil(listSize / itemsPerPage))
  const listPage = Math.min(requestedListPage, listPageCount - 1)
  const start = listPage * itemsPerPage

  function open(event: MouseEvent<HTMLButtonElement>, next: Panel) {
    anchor.current = { button: event.currentTarget, card: next.kind === 'card' ? next : undefined }
    listReturn.current = null
    setListPage(0)
    setStageQuery('')
    setPanel(next)
  }
  function back() {
    if (panel?.kind === 'card' && panel.from) setPanel(panel.from)
  }
  function close(restoreFocus = true) {
    closeTarget.current = restoreFocus
    listReturn.current = null
    setPanel(null)
  }
  useEffect(() => {
    if (!panel) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('#main-navigation:popover-open')) return
      event.preventDefault()
      if (panel.kind === 'card' && panel.from) setPanel(panel.from)
      else {
        closeTarget.current = true
        listReturn.current = null
        setPanel(null)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [panel])
  useLayoutEffect(() => {
    if (panel) {
      const body = scroll.current
      if (panel.kind === 'stage' && listReturn.current) {
        const { id, top } = listReturn.current
        listReturn.current = null
        if (body) body.scrollTop = top
        const row = body?.querySelector<HTMLButtonElement>(`[data-board-list-card="${CSS.escape(id)}"]`)
        if (row) { row.focus({ preventScroll: true }); return }
      } else if (body) body.scrollTop = 0
      heading.current?.focus({ preventScroll: true })
    } else if (closeTarget.current) {
      closeTarget.current = false
      const origin = anchor.current
      const card = origin?.card
      const selector = card && `[data-board-card="${CSS.escape(card.id)}"]`
      const relocated = card && selector && origin?.button.isConnected === false ? root.current?.querySelector<HTMLButtonElement>(
        `[data-board-project="${CSS.escape(card.project ?? '')}"] ${selector}`) ?? root.current?.querySelector<HTMLButtonElement>(selector)
        : null
      const target = origin?.button.isConnected ? origin.button : relocated ?? search.current ?? root.current?.querySelector<HTMLButtonElement>('.board-all-cards')
      target?.focus({ preventScroll: true })
    }
  }, [panel])

  function closeIfObscured(event: FocusEvent<HTMLElement>) {
    const target = event.relatedTarget
    if (!(target instanceof HTMLElement) || event.currentTarget.contains(target) || !target.closest('.main-content')) return
    const drawer = event.currentTarget.getBoundingClientRect(), item = target.getBoundingClientRect()
    if (item.right > drawer.left && item.left < drawer.right && item.bottom > drawer.top && item.top < drawer.bottom) close(false)
  }

  const inspectorTitle = panel?.kind === 'stage' ? t(...labels[panel.stage]) : panel?.kind === 'agents' ? t('未关联会话', 'Unlinked sessions') : selected?.title ?? t('任务卡已不可用', 'Task card unavailable')
  const coverage = catalog && (catalog.truncated || catalog.issues.length) ? catalog : null
  const workspace = panel ? root.current?.closest('.workspace') : null
  return <div className="project-board" ref={root}>
    <div className="board-toolbar">
      <div className="board-overview">
        <span className="board-scope">{t('本机 · 只读', 'This Mac · Read only')}</span>
        {catalog && <span>{t(`${board.projectCount} 个项目 · ${cards.length} 张卡 · ${board.inProgress} 项推进中或待验收`, `${board.projectCount} projects · ${cards.length} cards · ${board.inProgress} in progress or review`)}</span>}
        {fetchedAt && <time dateTime={fetchedAt.toISOString()}>{t('最近读取', 'Last read')} {fetchedAt.toLocaleTimeString(language, { hour12: false })}</time>}
      </div>
      <div className="board-actions">
        {board.projects.length > 0 && <label className="search-field"><Search trigger="none" size={15} aria-hidden="true" /><input ref={search} type="search" value={view.query} maxLength={MAX_VIEW_QUERY_LENGTH}
          aria-label={t('搜索项目', 'Search projects')} placeholder={t('搜索项目…', 'Search projects…')} onChange={event => onViewChange({ query: event.target.value, page: 0 })} /></label>}
        <button type="button" className="button secondary board-all-cards" onClick={onOpenCards}>{t('全部任务卡', 'All task cards')}<ChevronRight trigger="none" size={14} aria-hidden="true" /></button>
      </div>
    </div>
    <CollectorError error={error} onRetry={() => { if (active && !loading) requestRefresh() }} />
    {coverage && <p className="board-coverage" role="status">{t(`任务卡读取不完整 · ${coverage.issues.length} 个文件问题${coverage.truncated ? ' · 达到读取额度' : ''}`, `Incomplete task card coverage · ${coverage.issues.length} file issues${coverage.truncated ? ' · Read limit reached' : ''}`)} <button type="button" className="text-button" onClick={onOpenCards}>{t('查看读取范围', 'View coverage')}</button></p>}
    <div className="board-agents" aria-label={t('本机 Agent', 'Local agents')}>
      <button type="button" className="text-button" onClick={onOpenAgents}>{t('查看 Agent', 'View agents')}{agentCurrent && agents ? ` · ${observedAgents.length}` : ''}<ChevronRight trigger="none" size={14} aria-hidden="true" /></button>
      {agents && <span>{t('活动子代理', 'Active subagents')} <strong data-board-subagents>{agentCurrent ? agents.activeSubagentCount ?? '—' : '—'}</strong></span>}
      {agents && !agentCurrent && <span>{t('Agent 数据未更新', 'Agent data is out of date')}</span>}
      {links.unlinked.length > 0 && <button type="button" className="text-button board-unlinked" aria-expanded={panel?.kind === 'agents'} onClick={event => open(event, { kind: 'agents' })}>{t(`未关联会话 · ${links.unlinked.length}`, `Unlinked sessions · ${links.unlinked.length}`)}<ChevronRight trigger="none" size={14} aria-hidden="true" /></button>}
    </div>
    {!catalog && !error && <div className="panel"><Empty title={active ? t('正在读取任务卡…', 'Loading task cards…') : t('继续显示后读取任务卡', 'Resume display to load task cards')} /></div>}
    {catalog && projects.length === 0 && <div className="panel"><Empty title={cards.length ? t('没有匹配的项目', 'No matching projects') : t('暂无任务卡', 'No task cards yet')}>
      {cards.length ? t('试试其他项目名称。', 'Try a different project name.') : t('任务卡发布到本机目录后，会按项目和阶段出现在这里。', 'Published local task cards appear here by project and stage.')}
    </Empty></div>}
    {projects.length > 0 && <>
      <div className="board-axis" aria-hidden="true"><span>{t('项目', 'Project')}</span>{boardStages.map(stage => <span key={stage}>{t(...labels[stage])}</span>)}</div>
      <div className="board-lanes">
        {projects.slice(page * lanesPerPage, (page + 1) * lanesPerPage).map(lane => <section className="board-lane" key={lane.id ?? ''} data-board-project={lane.id ?? ''}
          aria-label={projectName(lane.id)} data-unassigned={lane.id === null} style={{ '--project-hue': lane.hue } as CSSProperties}>
          <header className="board-project"><h2>{projectName(lane.id)}</h2>
            {lane.stages.other.length > 0 && <button type="button" className="text-button board-other" aria-expanded={panel?.kind === 'stage' && panel.project === lane.id && panel.stage === 'other'}
              onClick={event => open(event, { kind: 'stage', project: lane.id, stage: 'other' })}>{t(...labels.other)} · {lane.stages.other.length}</button>}
          </header>
          {boardStages.map(stage => {
            const items = lane.stages[stage], limit = previewCount[stage]
            return <section className="board-stage" key={stage} data-board-stage={stage} aria-label={t(...labels[stage])}>
              <div className="board-stage-heading"><h3>{t(...labels[stage])}</h3><span className="board-stage-count">{items.length}</span></div>
              {items.slice(0, limit).map(card => <BoardCard key={card.id} card={card} agents={links.byCard.get(card.id)} selected={panel?.kind === 'card' && panel.id === card.id && panel.project === lane.id}
                onClick={event => open(event, { kind: 'card', project: lane.id, id: card.id })} />)}
              {items.length > limit && <button type="button" className="text-button board-stage-more" aria-label={t(`查看 ${projectName(lane.id)} 的全部 ${items.length} 张${t(...labels[stage])}卡`, `View all ${items.length} ${t(...labels[stage]).toLowerCase()} cards in ${projectName(lane.id)}`)}
                aria-expanded={panel?.kind === 'stage' && panel.project === lane.id && panel.stage === stage} onClick={event => open(event, { kind: 'stage', project: lane.id, stage })}>
                {t(`查看全部 ${items.length} 张`, `All ${items.length} cards`)}<ChevronRight trigger="none" size={14} aria-hidden="true" /></button>}
            </section>
          })}
        </section>)}
      </div>
      <Pager page={page} pageCount={pageCount} label={t('项目分页', 'Project pages')} onPage={value => onViewChange({ ...view, page: value })} />
    </>}
    {panel && workspace && createPortal(<aside id="project-board-inspector" className="board-inspector" role="dialog" aria-modal="false" aria-labelledby="board-inspector-title" onBlur={closeIfObscured}>
      <header className="board-inspector-header">
        <div>
          {panel.kind === 'card' && panel.from && <button type="button" className="text-button board-detail-back" onClick={back}>{t('返回', 'Back to')} {t(...labels[panel.from.stage])}</button>}
          <h2 ref={heading} tabIndex={-1} id="board-inspector-title" title={inspectorTitle}>{inspectorTitle}</h2>
          {panel.kind !== 'agents' && <p>{projectName(detailProject)}{panel.kind === 'stage' ? t(` · ${stageCards.length} 张卡`, ` · ${stageCards.length} cards`) : selected ? ` · ${t(...labels[cardStage(selected)])}` : ''}</p>}
        </div>
        <button type="button" className="button secondary board-inspector-close" aria-label={t('关闭看板面板', 'Close board panel')} onClick={() => close()}><CircleX trigger="none" size={18} aria-hidden="true" /></button>
      </header>
      {panel.kind === 'stage' && (stageCards.length > itemsPerPage || stageQuery) && <div className="board-stage-search">
        <label className="search-field"><Search trigger="none" size={15} aria-hidden="true" /><input type="search" value={stageQuery} maxLength={MAX_VIEW_QUERY_LENGTH}
          aria-label={t('搜索此阶段', 'Search this stage')} placeholder={t('按标题或 ID 搜索…', 'Search titles or IDs…')} onChange={event => {
            setStageQuery(event.target.value)
            setListPage(0)
            if (scroll.current) scroll.current.scrollTop = 0
          }} /></label>
        {stageNeedle && <span role="status">{filteredCards.length} / {stageCards.length}</span>}
      </div>}
      <div className="board-inspector-scroll" ref={scroll}>
        {panel.kind === 'stage' && (filteredCards.length ? <ul className="board-list">
          {filteredCards.slice(start, start + itemsPerPage).map(card => <li key={card.id}><button type="button" className="board-list-row" data-board-list-card={card.id} onClick={() => {
            listReturn.current = { id: card.id, top: scroll.current?.scrollTop ?? 0 }
            setPanel({ kind: 'card', id: card.id, project: panel.project, from: panel })
          }}><span><strong>{card.title}</strong><small>{card.id}{card.priority ? ` · ${card.priority}` : ''}</small></span><CardStatus status={card.status} /><ChevronRight trigger="none" size={15} aria-hidden="true" /></button></li>)}
        </ul> : <Empty title={stageNeedle ? t('没有匹配的任务卡', 'No matching cards') : t('这个阶段暂无任务卡', 'No cards in this stage')} />)}
        {panel.kind === 'agents' && (links.unlinked.length ? <ul className="board-list">{links.unlinked.slice(start, start + itemsPerPage).map(agent => <li key={agent.id}><AgentRow agent={agent} onOpen={onOpenAgent} /></li>)}</ul> : <Empty title={t('当前没有未关联的会话', 'No unlinked sessions in the snapshot')} />)}
        {panel.kind === 'card' && (selected ? <QuickCardDetail card={selected} agents={links.byCard.get(selected.id)} onOpenAgent={onOpenAgent} onOpenCard={onOpenCard} />
          : <p role="status">{t('当前读取结果中未找到这张卡。', 'This card is absent from the current catalog.')} <code>{panel.id}</code></p>)}
      </div>
      {panel.kind !== 'card' && <Pager page={listPage} pageCount={listPageCount} label={t('面板列表分页', 'Panel list pages')} onPage={value => { setListPage(value); if (scroll.current) scroll.current.scrollTop = 0 }} />}
    </aside>, workspace)}
  </div>
}
