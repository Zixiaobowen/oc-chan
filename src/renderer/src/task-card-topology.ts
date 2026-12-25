import { Graph, layout } from '@dagrejs/dagre'
import type { EdgeLabel, GraphLabel, NodeLabel } from '@dagrejs/dagre'
import type { TaskCard } from '../../shared/task-cards'

export const taskCanvasNodeBudget = 120
const edgeBudget = 240
export type TaskEdgeKind = 'parent' | 'dependency'

export const taskCanvasNodeSize = { width: 176, height: 94 }

export function layoutTaskCardTopology(cards: readonly TaskCard[], matching: ReadonlySet<string>) {
  const edges = new Graph<GraphLabel, NodeLabel, EdgeLabel>({ multigraph: true })
  edges.setGraph({ rankdir: 'LR', ranker: 'longest-path', ranksep: 64, nodesep: 30, edgesep: 18, marginx: 16, marginy: 16 })
  const size = taskCanvasNodeSize
  const connected = new Set<string>()
  const allIds = new Set(cards.map(card => card.id))
  function add(from: string, to: string, kind: TaskEdgeKind) {
    if ((!matching.has(from) && !matching.has(to)) || edges.hasEdge(from, to, kind)) return true
    const added = Number(!connected.has(from)) + Number(from !== to && !connected.has(to))
    if (connected.size + added > taskCanvasNodeBudget || edges.edgeCount() >= edgeBudget) return false
    for (const id of [from, to]) {
      if (connected.has(id)) continue
      connected.add(id)
      edges.setNode(id, { ...size })
    }
    edges.setEdge(from, to, {}, kind)
    return true
  }
  for (const card of cards) {
    if (card.parent_id && !add(card.parent_id, card.id, 'parent')) return null
    for (const id of card.depends_on) if (!add(id, card.id, 'dependency')) return null
  }
  if (!connected.size) return { width: 0, height: 0, nodes: [], edges: [], isolated: cards.filter(card => matching.has(card.id)), outsideCount: 0 }
  layout(edges)
  return {
    width: edges.graph().width!,
    height: edges.graph().height!,
    // Dagre assigns coordinates and edge points to every element during layout.
    nodes: edges.nodes().map(id => {
      const { x, y } = edges.node(id)
      return { id, x: x! - size.width / 2, y: y! - size.height / 2 }
    }),
    edges: edges.edges().map(edge => ({ from: edge.v, to: edge.w, kind: edge.name as TaskEdgeKind, points: edges.edge(edge).points! })),
    isolated: cards.filter(card => matching.has(card.id) && !connected.has(card.id)),
    outsideCount: edges.nodes().filter(id => !matching.has(id) && allIds.has(id)).length
  }
}
