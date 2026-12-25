import assert from 'node:assert/strict'
import test from 'node:test'
import type { TaskCard, TaskCardStatus } from '../../shared/task-cards'
import type { AgentInfo } from '../../shared/types'
import { buildProjectBoard, cardStage, linkProjectBoardAgents } from './project-board-model'

function card(id: string, status: TaskCardStatus, extra: Partial<TaskCard> = {}): TaskCard {
  return { schema_version: 1, id, status, title: id, objective: 'Inspect the project', acceptance_criteria: ['Verify output'], project_ids: ['console'], depends_on: [], ...extra }
}

function agent(id: string, sessionId: string): AgentInfo {
  return { id, name: id, runtime: 'OMP', kind: 'main', state: 'running', source: 'session fixture', pid: 100, sessionId }
}

test('groups shared cards by producer project and keeps terminal states outside completed work', () => {
  const cards = [
    card('shared', 'reviewing', { project_ids: ['console', 'platform', 'console'] }),
    card('independent', 'blocked', { project_ids: [] }),
    card('finished', 'completed'), card('cancelled', 'cancelled'), card('archived', 'archived'),
    card('skipped', 'skipped'), card('expired', 'expired'),
  ]
  const board = buildProjectBoard(cards)
  assert.equal(board.projectCount, 2)
  assert.equal(board.inProgress, 2)
  assert.deepEqual(board.projects.map(lane => lane.id), ['console', 'platform', null])
  assert.deepEqual(board.lanes.get('console')?.stages.review, [cards[0]])
  assert.deepEqual(board.lanes.get('platform')?.stages.review, [cards[0]])
  assert.deepEqual(board.lanes.get(null)?.stages.progress, [cards[1]])
  assert.deepEqual(board.lanes.get('console')?.stages.done, [cards[2]])
  assert.deepEqual(board.lanes.get('console')?.stages.other.map(item => item.id), ['archived', 'cancelled', 'expired', 'skipped'])
  assert.equal(board.byCard.get('shared'), cards[0])
  for (const status of ['draft', 'pending', 'ready'] as const) assert.equal(cardStage(card(status, status)), 'queued')
  for (const status of ['running', 'blocked', 'paused', 'failed'] as const) assert.equal(cardStage(card(status, status)), 'progress')
})

test('shows priority backlog first and ranks completed work by observed completion time', () => {
  const board = buildProjectBoard([
    card('found', 'completed', { audit: { updated_at: '2026-12-23T12:00:00Z' } }),
    card('new', 'completed', { audit: { completed_at: '2026-12-22T12:00:00Z' } }),
    card('old', 'completed', { audit: { completed_at: '2026-12-01T12:00:00Z' } }),
    card('first', 'ready', { priority: 'P1', audit: { created_at: '2026-12-20T12:00:00Z' } }),
    card('urgent', 'pending', { priority: 'P0', audit: { created_at: '2026-12-22T12:00:00Z' } }),
    card('later', 'pending', { priority: 'P1', audit: { created_at: '2026-12-21T12:00:00Z' } }),
  ])
  const lane = board.lanes.get('console')!
  assert.deepEqual(lane.stages.queued.map(item => item.id), ['urgent', 'first', 'later'])
  assert.deepEqual(lane.stages.done.map(item => item.id), ['new', 'old', 'found'])
  assert.equal(buildProjectBoard([card('other', 'running'), ...lane.stages.done]).lanes.get('console')?.hue, lane.hue)
})

test('links only unique observed session IDs for running card executions', () => {
  const agents = ['active', 'historical', 'collision-one', 'collision-two', 'nested'].map(id => agent(id, id.replace(/collision-.*/, 'collision')))
  const observed = linkProjectBoardAgents([
    card('active-card', 'running', { runs: [
      { status: 'running', session_ref: 'active' }, { status: 'running', session_ref: 'active' },
      { status: 'completed', session_ref: 'historical' }, { status: 'running', session_ref: 'collision' },
    ] }),
    card('review', 'reviewing', { node_instances: [null, { runs: [{ status: 'running', session_ref: 'nested' }] }] }),
    card('finished', 'completed', { runs: [{ status: 'running', session_ref: 'historical' }] }),
    card('partial-name', 'running', { runs: [{ status: 'running', session_ref: 'hist' }] }),
  ], agents)
  assert.deepEqual([...observed.byCard], [['active-card', [agents[0]]], ['review', [agents[4]]]])
  assert.deepEqual(observed.unlinked, agents.slice(1, 4))
})
