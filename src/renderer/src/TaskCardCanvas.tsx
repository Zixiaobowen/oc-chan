import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import ZoomIn from 'kubai-icons-react/icons/zoom-in'
import ZoomOut from 'kubai-icons-react/icons/zoom-out'
import type { TaskCard } from '../../shared/task-cards'
import { Empty } from './components'
import { useI18n } from './i18n'
import { layoutTaskCardTopology, taskCanvasNodeSize } from './task-card-topology'

const minZoom = .6
const maxZoom = 1.5
const isolatedPageSize = 24
const clampZoom = (scale: number) => Math.max(minZoom, Math.min(maxZoom, Math.round(scale * 100) / 100))

export interface CanvasPosition { zoom: number; left: number; top: number }

export default function TaskCardCanvas({ cards, matching, selectedId, onSelect, status, position, showIsolated, setShowIsolated }: {
  cards: readonly TaskCard[]; matching: ReadonlySet<string>; selectedId: string | null; onSelect: (id: string) => void
  status: (card: TaskCard) => React.ReactNode; position: React.RefObject<CanvasPosition | null>
  showIsolated: boolean; setShowIsolated: (show: boolean) => void
}) {
  const { t } = useI18n()
  const viewport = useRef<HTMLDivElement>(null)
  const pendingScroll = useRef<{ left: number; top: number } | null>(null)
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null)
  const svgId = useId()
  const summaryId = useId()
  const [zoom, setZoom] = useState(() => position.current?.zoom ?? 1)
  const [page, setPage] = useState(0)
  const byId = useMemo(() => new Map(cards.map(card => [card.id, card])), [cards])
  const graph = useMemo(() => layoutTaskCardTopology(cards, matching), [cards, matching])

  function move(scale: number, left: number, top: number) {
    position.current = { zoom: scale, left, top }
    if (scale === zoom) viewport.current?.scrollTo(left, top)
    else {
      pendingScroll.current = { left, top }
      setZoom(scale)
    }
  }
  function fit() {
    const host = viewport.current
    if (!host) return
    // Use the viewport box so fit does not depend on scrollbars from the previous zoom.
    const scale = graph?.nodes.length ? Math.min(1, host.offsetWidth / graph.width, host.offsetHeight / (graph.height + 36)) : 1
    move(clampZoom(Math.floor(scale * 100) / 100), 0, 0)
  }
  function zoomBy(delta: number) {
    const host = viewport.current
    if (!host) return
    const next = clampZoom(zoom + delta)
    const ratio = next / zoom
    move(next, (host.scrollLeft + host.clientWidth / 2) * ratio - host.clientWidth / 2,
      (host.scrollTop + host.clientHeight / 2) * ratio - host.clientHeight / 2)
  }
  useLayoutEffect(() => {
    const host = viewport.current
    if (!host) return
    if (position.current) host.scrollTo(position.current.left, position.current.top)
    else if (graph?.nodes.length) fit()
  }, [Boolean(graph?.nodes.length)])
  useLayoutEffect(() => {
    if (pendingScroll.current) {
      viewport.current?.scrollTo(pendingScroll.current.left, pendingScroll.current.top)
      pendingScroll.current = null
    }
  }, [zoom])

  if (!graph) return <div className="panel task-cards-empty"><Empty title={t('当前筛选的关系过多', 'Too many relationships for the current filter')}>
    {t('缩小项目、状态或搜索范围后查看画布。完整任务卡仍可在列表查看。', 'Narrow the project, status or search filter. All loaded cards remain available in the list.')}
  </Empty></div>
  if (!matching.size) return <div className="panel task-cards-empty"><Empty title={t('没有匹配的任务卡', 'No matching task cards')}>
    {t('调整项目、状态或搜索条件。', 'Adjust the project, status or search filter.')}
  </Empty></div>

  const hasEdges = graph.edges.length > 0
  const pageCount = Math.ceil(graph.isolated.length / isolatedPageSize)
  const currentPage = Math.min(page, Math.max(0, pageCount - 1))
  const isolated = showIsolated || !hasEdges ? graph.isolated.slice(currentPage * isolatedPageSize, (currentPage + 1) * isolatedPageSize)
    : graph.isolated.filter(card => card.id === selectedId)
  const summary = t(`${graph.nodes.length + isolated.length} 个节点 · ${graph.edges.length} 条关系`, `${graph.nodes.length + isolated.length} nodes · ${graph.edges.length} relationships`)
  function node(id: string, x?: number, y?: number) {
    const card = byId.get(id)
    const style = x === undefined ? undefined : { left: x, top: y, ...taskCanvasNodeSize }
    if (!card) return <div key={id} className="task-graph-node" data-task-graph-missing={id} style={style} title={id}>
      <code className="card-id">{id}</code><strong>{t('引用未读到', 'Referenced card unavailable')}</strong>
    </div>
    const outside = !matching.has(id)
    return <button key={id} className="task-graph-node" type="button" data-task-graph-card={id} data-outside={outside}
      aria-expanded={id === selectedId} aria-controls={id === selectedId ? 'task-card-inspector' : undefined} style={style} onClick={() => onSelect(id)} title={card.title}>
      <code className="card-id">{id}</code><strong>{card.title}</strong><span className="task-graph-node-status">{status(card)}{outside && <small>{t('筛选外关联', 'Outside filter')}</small>}</span>
    </button>
  }
  return <section className="panel task-card-graph" aria-label={t('任务关系画布', 'Task relationship canvas')}>
    <div className="task-graph-toolbar">
      <div className="task-graph-legend">
        <span><svg viewBox="0 0 24 14" aria-hidden="true"><path d="M2 7h19m-5-4 5 4-5 4" /></svg>{t('前置 → 后续', 'Prerequisite → dependent')}</span>
        <span><svg viewBox="0 0 24 14" className="parent" aria-hidden="true"><path d="M2 7h16" strokeDasharray="3 3"/><path d="m16 3 5 4-5 4"/></svg>{t('父任务 → 子任务', 'Parent → child')}</span>
        {hasEdges && graph.isolated.length > 0 && <label><input type="checkbox" data-task-graph-isolated checked={showIsolated} onChange={event => { setPage(0); setShowIsolated(event.target.checked) }} />
          {t('显示无连线任务', 'Show unconnected tasks')} ({graph.isolated.length})</label>}
      </div>
      {hasEdges && <div className="task-graph-zoom" role="group" aria-label={t('画布缩放', 'Canvas zoom')}>
        <button className="button secondary" type="button" data-task-zoom="out" disabled={zoom <= minZoom} aria-label={t('缩小画布', 'Zoom out')} onClick={() => zoomBy(-.15)}><ZoomOut size={15} trigger="none" aria-hidden="true" /></button>
        <output data-task-graph-zoom aria-label={t('缩放比例', 'Zoom level')}>{Math.round(zoom * 100)}%</output>
        <button className="button secondary" type="button" data-task-zoom="in" disabled={zoom >= maxZoom} aria-label={t('放大画布', 'Zoom in')} onClick={() => zoomBy(.15)}><ZoomIn size={15} trigger="none" aria-hidden="true" /></button>
        <button className="button secondary" type="button" data-task-zoom="fit" onClick={fit}>{t('适应画布', 'Fit canvas')}</button>
      </div>}
    </div>
    <div ref={viewport} className="task-graph-viewport" data-task-graph-viewport tabIndex={0} role="region"
      aria-label={t('可平移的任务拓扑', 'Pannable task topology')} aria-describedby={summaryId}
      onScroll={event => {
        const { scrollLeft, scrollTop } = event.currentTarget
        position.current = { zoom, left: scrollLeft, top: scrollTop }
      }}
      onPointerDown={event => {
        if (event.pointerType === 'touch' || event.button !== 0 || (event.target as Element).closest('button, input, label')) return
        const { scrollLeft, scrollTop } = event.currentTarget
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: scrollLeft, top: scrollTop }
      }}
      onPointerMove={event => {
        const start = drag.current
        const host = event.currentTarget
        if (start?.id !== event.pointerId) return
        const x = event.clientX - start.x, y = event.clientY - start.y
        if (!host.hasPointerCapture(event.pointerId)) {
          if (Math.hypot(x, y) < 4) return
          host.setPointerCapture(event.pointerId)
          host.dataset.dragging = ''
        }
        host.scrollTo(start.left - x, start.top - y)
      }}
      onPointerUp={stopDrag} onPointerCancel={stopDrag} onLostPointerCapture={stopDrag}
      onPointerLeave={event => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) stopDrag(event) }}>
      <div className="task-graph-sheet" style={{ zoom: hasEdges ? zoom : 1 }}>
        {hasEdges && <div className="task-graph-map" style={{ width: graph.width, height: graph.height }}>
          <svg viewBox={`0 0 ${graph.width} ${graph.height}`} aria-hidden="true">
            <defs>{(['parent', 'dependency'] as const).map(kind => <marker key={kind} id={`${svgId}-${kind}`} markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse">
              <path className={`task-graph-arrow ${kind}`} d="M1 1l6 3-6 3" />
            </marker>)}</defs>
            {graph.edges.map(edge => <path key={JSON.stringify([edge.kind, edge.from, edge.to])} data-task-edge={edge.kind} data-from={edge.from} data-to={edge.to}
              data-active={edge.from === selectedId || edge.to === selectedId} className={`task-graph-edge ${edge.kind}`} markerEnd={`url(#${svgId}-${edge.kind})`}
              d={edge.points.map(({ x, y }, index) => `${index ? 'L' : 'M'}${x} ${y}`).join(' ')} />)}
          </svg>
          {graph.nodes.map(({ id, x, y }) => node(id, x, y))}
        </div>}
        {isolated.length > 0 && <section className="task-graph-isolated"><h3>{t('无连线任务', 'Unconnected tasks')}</h3><div>{isolated.map(card => node(card.id))}</div></section>}
      </div>
    </div>
    <div className="task-graph-footer">
      <span id={summaryId} role="status">{summary}{graph.outsideCount > 0 && t(` · ${graph.outsideCount} 张筛选外关联`, ` · ${graph.outsideCount} outside the filter`)}</span>
      {isolated.length > 0 && (showIsolated || !hasEdges) && pageCount > 1 && <div className="task-graph-pagination">
        <button className="button secondary" type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t('上一页', 'Previous')}</button>
        <span>{currentPage + 1} / {pageCount}</span>
        <button className="button secondary" type="button" disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}>{t('下一页', 'Next')}</button>
      </div>}
      {hasEdges && <span>{t('拖动空白处平移', 'Drag the background to pan')}</span>}
    </div>
  </section>

  function stopDrag(event: React.PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    delete event.currentTarget.dataset.dragging
  }
}
