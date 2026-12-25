import assert from 'node:assert/strict'
import { mkdir, rename, unlink, rmdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const $ = selector => `document.querySelector(${JSON.stringify(selector)})`
const lane = project => `.board-lane[data-board-project=${JSON.stringify(project)}]`
const stage = (project, name) => `${lane(project)} [data-board-stage=${JSON.stringify(name)}]`
const cardButton = (project, id) => $(`${lane(project)} [data-board-card=${JSON.stringify(id)}]`)
const listRow = id => $(`[data-board-list-card=${JSON.stringify(id)}]`)
const panel = '#project-board-inspector'
const next = $(`${panel} .board-pager button:last-child`)
const pagerStatus = $(`${panel} .board-pager [role=status]`)
const search = $('.board-actions input')
const empty = `${$('.project-board')}?.textContent.match(/暂无任务卡|No task cards yet/) !== null && !!${$('.project-board .panel')} && !${$('.board-lane')}`

export async function exerciseProjectBoard({ ui, renderer, capture, manifest }) {
  await ui.navigate('项目看板', 'Project board')
  const directory = path.join((await ui.info()).profile, 'task-cards')
  await ui.dom('initial project board shows an empty real catalog', empty)
  const agent = await ui.dom('fixture main session is present in the real agent snapshot', `window.monitor.snapshot().then(snapshot => {
    const agents = snapshot.agents.data?.agents ?? [];
    return agents.find(agent => ${JSON.stringify(manifest.agentIds)}.includes(agent.id) && agent.kind === 'main' && agent.sessionId && agents.filter(item => item.sessionId === agent.sessionId).length === 1) ?? false;
  })`, 35000)
  const card = (id, status, project_ids, extra = {}) => ({ schema_version: 1, id, title: `Board ${id}`, objective: `Goal for ${id}`,
    acceptance_criteria: ['Verify the published artifact'], status, project_ids, depends_on: [], ...extra })
  const queued = Array.from({ length: 24 }, (_, index) => card(`queued-${String(index).padStart(2, '0')}`, 'pending', ['console'], { priority: 'P2' }))
  const completed = Array.from({ length: 23 }, (_, index) => card(`done-${String(index).padStart(2, '0')}`, 'completed', ['console'], {
    audit: { completed_at: new Date(Date.UTC(2026, 0, index + 1)).toISOString() }, result: { summary: `Accepted output ${index}` }
  }))
  const active = card('active', 'running', ['console', 'platform'], {
    priority: 'P1', state: { progress_message: 'Processing actual sample' }, handoff: { next_action: 'Publish receipt', waiting_on: ['Sample validation'] },
    runs: [{ status: 'running', session_ref: agent.sessionId }]
  })
  const cards = [...queued, ...completed, active,
    card('review', 'reviewing', ['console', 'platform']), card('blocked', 'blocked', ['platform']),
    card('cancelled', 'cancelled', ['platform']), card('unassigned', 'draft', []), card('blank-project', 'draft', [' '])]
  await mkdir(directory, { mode: 0o700 })
  const write = (filename, item) => writeFile(path.join(directory, filename), JSON.stringify(item), { flag: 'wx', mode: 0o600 })
  const matchesStage = (project, name, count, preview) => `(() => {
    const stage = ${$(stage(project, name))};
    return stage?.querySelector('.board-stage-count')?.textContent === '${count}' && stage.querySelectorAll('[data-board-card]').length === ${preview};
  })()`
  const listIds = () => ui.evaluate('Array.from(document.querySelectorAll("[data-board-list-card]"), row => row.dataset.boardListCard)')
  const openList = async (name, ids) => {
    const more = $(`${stage('console', name)} .board-stage-more`)
    await ui.click(more)
    await ui.dom(`${name} detail focuses heading and has a bounded first page`, `document.activeElement === ${$('#board-inspector-title')} && ${pagerStatus}?.textContent === '1 / 2' && document.querySelectorAll('[data-board-list-card]').length === 20`)
    assert.deepEqual(await listIds(), ids.slice(0, 20))
    await ui.click(next)
    await ui.dom(`${name} second page contains the remaining cards`, `${pagerStatus}?.textContent === '2 / 2' && document.querySelectorAll('[data-board-list-card]').length === ${ids.length - 20}`)
    assert.deepEqual(await listIds(), ids.slice(20))
    assert.equal(await ui.evaluate(`${next}.getAttribute('aria-disabled')`), 'true')
    const id = ids.at(-1)
    await ui.click(listRow(id))
    await ui.dom('list row opens the exact quick detail', `!!${$(`[data-board-detail=${JSON.stringify(id)}]`)} && document.activeElement === ${$('#board-inspector-title')}`)
    await ui.key('Escape', 'Escape', 27)
    await ui.dom('Escape restores the same list page and row focus', `${pagerStatus}?.textContent === '2 / 2' && document.activeElement === ${listRow(id)}`)
    assert.deepEqual(await listIds(), ids.slice(20))
    if (name === 'queued') {
      const stageSearch = $('.board-stage-search input')
      await ui.click(stageSearch)
      await renderer.text(id)
      await ui.dom('long stage search resolves a unique card by ID beyond the first page', `document.querySelectorAll('[data-board-list-card]').length === 1 && !!${listRow(id)}`)
      await ui.click(listRow(id))
      await ui.dom('searched list row opens the exact card', `!!${$(`[data-board-detail=${JSON.stringify(id)}]`)}`)
      await ui.click($('.board-detail-back'))
      await ui.dom('Back restores the stage filter, matching row and its focus', `${stageSearch}?.value === ${JSON.stringify(id)} && document.querySelectorAll('[data-board-list-card]').length === 1 && document.activeElement === ${listRow(id)}`)
    }
    await ui.key('Escape', 'Escape', 27)
    await ui.dom('Escape closes the list and restores its originating stage button', `!${$(panel)} && document.activeElement === ${more}`)
  }
  async function fits(width, height, inspector) {
    await ui.dom(`project board fits ${width}x${height}${inspector ? ' with inspector' : ''}`, `(() => {
      if (innerWidth !== ${width} || innerHeight !== ${height}) return false;
      const selectors = ['.main-content', '.project-board', '.board-lane'${inspector ? ", '.board-inspector', '.board-inspector-scroll'" : ''}];
      return document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && selectors.every(selector => {
        const elements = Array.from(document.querySelectorAll(selector));
        return elements.length > 0 && elements.every(element => {
          const rect = element.getBoundingClientRect();
          return element.clientWidth > 0 && element.scrollWidth <= element.clientWidth + 1 && rect.left >= -1 && rect.right <= innerWidth + 1;
        });
      })${inspector ? ` && (() => { const rect = ${$(panel)}.getBoundingClientRect(); return rect.top >= 0 && rect.bottom <= innerHeight + 1; })()` : ''};
    })()`)
  }
  try {
    await ui.stage('project-board-navigation-and-progress', async () => {
      for (const item of cards) await write(`${item.id}.json`, item)
      await ui.dom('projects, cross-project cards, and invalid blank project are observed from disk', `(() => {
        const ids = Array.from(document.querySelectorAll('.board-lane'), element => element.dataset.boardProject);
        return JSON.stringify(ids) === JSON.stringify(['console','platform','']) && ${$(lane(''))}?.dataset.unassigned === 'true' && !!${$('.board-coverage')} && !!${cardButton('', 'unassigned')};
      })()`)
      await ui.dom('stage totals and visible previews match exact real cards', [
        matchesStage('console', 'queued', 24, 2), matchesStage('console', 'done', 23, 2),
        matchesStage('console', 'progress', 1, 1), matchesStage('platform', 'progress', 2, 2),
        matchesStage('console', 'review', 1, 1), matchesStage('platform', 'review', 1, 1), matchesStage('', 'queued', 1, 1),
        `!!${cardButton('console', 'active')}`, `!!${cardButton('platform', 'active')}`, `!!${cardButton('console', 'review')}`, `!!${cardButton('platform', 'review')}`,
        `!!${$('[data-board-card=done-22]')}`, `!!${$('[data-board-card=queued-00]')}`
      ].join(' && '))
      await ui.dom('project bands have distinct continuous backgrounds with no stage dividers', `(() => {
        const lanes = [...document.querySelectorAll('.board-lane')];
        const colors = lanes.map(lane => getComputedStyle(lane).backgroundColor);
        return new Set(colors).size === lanes.length && lanes.every(lane => [...lane.querySelectorAll('.board-stage')].every(stage => {
          const style = getComputedStyle(stage);
          return style.backgroundColor === 'rgba(0, 0, 0, 0)' && [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].every(width => width === '0px');
        }));
      })()`)
      await capture('project-board-grouped-1280')
      await ui.click($('.board-coverage button'))
      await ui.dom('coverage opens the real invalid-file list', `!!${$('.task-card-issues')} && ${$('.task-card-issues')}?.textContent.includes('blank-project.json')`)
      await ui.navigate('项目看板', 'Project board')
      await openList('queued', queued.map(item => item.id))
      await openList('done', completed.map(item => item.id).reverse())
      await ui.click($(`${lane('platform')} .board-other`))
      await ui.dom('other statuses retain their actual card', `document.querySelectorAll('[data-board-list-card]').length === 1 && !!${listRow('cancelled')}`)
      await ui.key('Escape', 'Escape', 27)
      await ui.dom('other status list closes', `!${$(panel)}`)
      await ui.click(search)
      await renderer.text('console')
      await ui.dom('project search filters lanes', `document.querySelectorAll('.board-lane').length === 1 && !!${$(lane('console'))}`)
      await ui.click(cardButton('console', 'active'))
      const detail = $('[data-board-detail=active]')
      await ui.dom('active card detail shows actual objective, progress, handoff and linked agent', `(() => {
        const detail = ${detail};
        return document.activeElement === ${$('#board-inspector-title')} && ['Goal for active','Processing actual sample','Publish receipt','Sample validation','Verify the published artifact'].every(text => detail?.textContent.includes(text)) && !!detail.querySelector(${JSON.stringify(`[data-board-agent=${JSON.stringify(agent.id)}]`)});
      })()`)
      await ui.click($(`[data-board-detail=active] [data-board-agent=${JSON.stringify(agent.id)}]`))
      await ui.dom('linked fixture opens the exact Agent inspector', `${$('.agent-inspector')}?.dataset.agentId === ${JSON.stringify(agent.id)}`)
      await ui.key('Escape', 'Escape', 27)
      await ui.navigate('项目看板', 'Project board')
      await ui.dom('project search survives Agent navigation', `${search}?.value === 'console' && document.querySelectorAll('.board-lane').length === 1`)
      await ui.click(cardButton('console', 'active'))
      await ui.click($('.board-open-full'))
      await ui.dom('full task card opens by ID and focuses its exact heading', `!!${$('[data-task-detail=active]')} && document.activeElement === ${$('#task-card-detail-title')} && ${$('#task-card-detail-title')}.textContent === 'Board active'`)
      await ui.key('Escape', 'Escape', 27)
      await ui.dom('Escape restores full task list focus to the exact card', `!${$('.task-card-detail')} && document.activeElement === ${$('[data-task-card=active]')}`)
      await ui.navigate('项目看板', 'Project board')
      await ui.dom('project search survives full card navigation', `${search}?.value === 'console' && document.querySelectorAll('.board-lane').length === 1`)
      await ui.click(search)
      await renderer.selectAll()
      await renderer.key('Backspace', 'Backspace')
      await ui.dom('clearing project search restores all lanes', `document.querySelectorAll('.board-lane').length === 3 && ${search}.value === ''`)
      for (const [width, height] of [[1280, 860], [880, 640]]) {
        await renderer.resize(width, height)
        await fits(width, height, false)
        await capture(`project-board-${width}`)
        await ui.click(cardButton('console', 'active'))
        await fits(width, height, true)
        await capture(`project-board-detail-${width}`)
        await ui.key('Escape', 'Escape', 27)
        await ui.dom('quick detail closes and restores its card focus', `!${$(panel)} && document.activeElement === ${cardButton('console', 'active')}`)
      }
      await renderer.resize(1280, 860)
      await ui.click(cardButton('console', 'active'))
      const revised = { ...active, status: 'completed', project_ids: ['platform'], audit: { completed_at: '2026-02-01T00:00:00Z' }, result: { summary: 'Actual completion receipt', artifact_ids: ['board-artifact'] } }
      await write('.board-update', revised)
      await rename(path.join(directory, '.board-update'), path.join(directory, 'active.json'))
      await ui.dom('automatic read relocates the changed card and preserves its detail by ID', [
        matchesStage('console', 'progress', 0, 0), matchesStage('platform', 'progress', 1, 1), matchesStage('platform', 'done', 1, 1),
        `!${cardButton('console', 'active')}`, `!!${cardButton('platform', 'active')}`, `${detail}?.textContent.includes('Actual completion receipt')`, `${detail}?.textContent.includes('board-artifact')`, `!!${detail}?.querySelector('time')`,
        `${$('.board-inspector-header p')}?.textContent.startsWith('platform ·')`
      ].join(' && '), 12000)
      await capture('project-board-live-stage')
      await ui.key('Escape', 'Escape', 27)
      await ui.dom('focus returns to the card in its new project and stage', `!${$(panel)} && document.activeElement === ${cardButton('platform', 'active')}`)
      return { grouped: true, boundedStages: true, focusRestored: true, liveStage: true, fitsWindow: true }
    })
  } finally {
    for (const item of cards) await unlink(path.join(directory, `${item.id}.json`)).catch(error => { if (error.code !== 'ENOENT') throw error })
    await unlink(path.join(directory, '.board-update')).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rmdir(directory)
  }
  // The all scenario starts the independent task card test with a genuinely empty directory.
  await ui.dom('project fixture cleanup is visible in the real catalog', empty, 12000)
}
