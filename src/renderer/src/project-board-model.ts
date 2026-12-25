import type { TaskCard, TaskCardStatus } from '../../shared/task-cards'
import type { AgentInfo } from '../../shared/types'

export const boardStages = ['queued', 'progress', 'review', 'done'] as const
export type BoardStage = typeof boardStages[number] | 'other'

const stageForStatus: Record<TaskCardStatus, BoardStage> = {
  draft: 'queued', pending: 'queued', ready: 'queued', running: 'progress',
  reviewing: 'review', blocked: 'progress', paused: 'progress', failed: 'progress',
  completed: 'done', cancelled: 'other', skipped: 'other', expired: 'other', archived: 'other',
}
export const cardStage = (card: TaskCard): BoardStage => stageForStatus[card.status]

export interface ProjectLane {
  id: string | null
  hue: number
  stages: Record<BoardStage, TaskCard[]>
}

export function cardRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function cardText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

// Dates are optional producer evidence. A missing completion date sorts after known dates.
export function cardDate(card: TaskCard, field: 'completed_at' | 'created_at' | 'updated_at'): number | undefined {
  const value = cardRecord(card.audit)?.[field]
  if (typeof value !== 'string' || value.length > 64) return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : undefined
}

function sortOrder(card: TaskCard, stage: BoardStage): number {
  if (stage === 'queued') return cardDate(card, 'created_at') ?? Infinity
  const time = cardDate(card, stage === 'done' ? 'completed_at' : 'updated_at')
  return time === undefined ? Infinity : -time
}

function projectHue(id: string | null): number {
  if (id === null) return 220
  let hash = 2166136261
  for (let index = 0; index < id.length; index++) hash = Math.imul(hash ^ id.charCodeAt(index), 16777619)
  return (hash >>> 0) % 360
}

export function buildProjectBoard(cards: readonly TaskCard[]) {
  const ordered: Record<BoardStage, TaskCard[]> = { queued: [], progress: [], review: [], done: [], other: [] }
  const byCard = new Map<string, TaskCard>()
  for (const card of cards) {
    byCard.set(card.id, card)
    ordered[cardStage(card)].push(card)
  }
  const lanes = new Map<string | null, ProjectLane>()
  for (const stage of [...boardStages, 'other'] as const) {
    const entries = ordered[stage].map(card => ({ card, time: sortOrder(card, stage) }))
    entries.sort((a, b) => (stage === 'queued' ? (a.card.priority ?? 'P5').localeCompare(b.card.priority ?? 'P5') : 0)
      || a.time - b.time || a.card.id.localeCompare(b.card.id))
    for (const { card } of entries) {
      const projects = card.project_ids.length ? new Set(card.project_ids) : [null]
      for (const id of projects) {
        let lane = lanes.get(id)
        if (!lane) {
          lane = { id, hue: projectHue(id), stages: { queued: [], progress: [], review: [], done: [], other: [] } }
          lanes.set(id, lane)
        }
        lane.stages[stage].push(card)
      }
    }
  }
  const projects = [...lanes.values()].sort((a, b) => a.id === null ? 1 : b.id === null ? -1 : a.id.localeCompare(b.id))
  return { projects, lanes, byCard, projectCount: lanes.size - Number(lanes.has(null)), inProgress: ordered.progress.length + ordered.review.length }
}

export function linkProjectBoardAgents(cards: readonly TaskCard[], agents: readonly AgentInfo[]) {
  const sessions = new Map<string, AgentInfo | null>()
  const byCard = new Map<string, AgentInfo[]>()
  const linked = new Set<string>()
  for (const agent of agents) {
    if (agent.sessionId) sessions.set(agent.sessionId, sessions.has(agent.sessionId) ? null : agent)
  }
  if (sessions.size) {
    for (const card of cards) {
      if (card.status !== 'running' && card.status !== 'reviewing') continue
      const matches = new Map<string, AgentInfo>()
      const matchRuns = (runs: unknown) => {
        if (!Array.isArray(runs)) return
        for (const value of runs) {
          const run = cardRecord(value)
          if (run?.status !== 'running' || typeof run.session_ref !== 'string') continue
          const agent = sessions.get(run.session_ref)
          if (agent) matches.set(agent.id, agent)
        }
      }
      matchRuns(card.runs)
      if (Array.isArray(card.node_instances)) {
        for (const node of card.node_instances) matchRuns(cardRecord(node)?.runs)
      }
      if (matches.size) {
        byCard.set(card.id, [...matches.values()])
        for (const id of matches.keys()) linked.add(id)
      }
    }
  }
  return { byCard, unlinked: linked.size ? agents.filter(agent => !linked.has(agent.id)) : agents }
}
