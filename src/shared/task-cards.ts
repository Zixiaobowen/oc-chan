export const taskCardStatuses = [
  'draft', 'pending', 'ready', 'running', 'reviewing', 'blocked', 'paused',
  'failed', 'completed', 'cancelled', 'skipped', 'expired', 'archived'
] as const

export type TaskCardStatus = typeof taskCardStatuses[number]

/** The producer owns this document. Extra fields are part of the card and remain visible. */
export interface TaskCard extends Record<string, unknown> {
  schema_version: 1
  id: string
  title: string
  objective: string
  acceptance_criteria: string[]
  status: TaskCardStatus
  project_ids: string[]
  depends_on: string[]
  parent_id?: string | null
  priority?: 'P0' | 'P1' | 'P2' | 'P3' | 'P4'
}

export interface TaskCardListResponse {
  directory: string
  directories?: string[]
  cards: string[]
  issues: { file: string; message: string }[]
  truncated: boolean
}

export interface TaskCardCatalog extends Omit<TaskCardListResponse, 'cards'> {
  cards: TaskCard[]
  documents: ReadonlyMap<string, string>
}

/** The Rust reader already validates the core shape and JSON budget. Keep the
 * original text for evidence and preserve otherwise rounded numeric literals in
 * the formatted view on engines providing source text to the reviver. */
export function decodeTaskCardCatalog(response: TaskCardListResponse): TaskCardCatalog {
  const documents = new Map<string, string>()
  const cards = response.cards.map(document => {
    const card = JSON.parse(document, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number' && context?.source && context.source !== String(value)) return context.source
      return value
    }) as TaskCard
    documents.set(card.id, document)
    return card
  })
  return { ...response, cards, documents }
}

export interface TaskCardsApi {
  list(projectPath?: string): Promise<TaskCardCatalog>
}

export interface TaskCardViewState {
  query: string
  project: string
  status: TaskCardStatus | ''
  selectedId: string | null
}

export function initialTaskCardView(): TaskCardViewState {
  return { query: '', project: '', status: '', selectedId: null }
}

export function filterTaskCards(cards: readonly TaskCard[], view: Pick<TaskCardViewState, 'query' | 'project' | 'status'>): TaskCard[] {
  const query = view.query.trim().toLowerCase()
  return cards.filter(card => {
    if (view.status && card.status !== view.status) return false
    if (view.project === 'unassigned' && card.project_ids.length) return false
    if (view.project.startsWith('project:') && !card.project_ids.includes(view.project.slice('project:'.length))) return false
    return !query || JSON.stringify(card).toLowerCase().includes(query)
  })
}

export function taskCardRelations(cards: readonly TaskCard[], card: TaskCard) {
  return {
    parent: card.parent_id ? [card.parent_id] : [],
    children: cards.filter(other => other.parent_id === card.id).map(other => other.id),
    upstream: card.depends_on,
    downstream: cards.filter(other => other.depends_on.includes(card.id)).map(other => other.id)
  }
}
