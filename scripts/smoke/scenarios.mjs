import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { until } from '../performance/core.mjs'
import { exerciseEmptyEvents, exerciseEvents, holdMonitorReply } from './events-scenarios.mjs'
import { exerciseNotifications } from './notification-scenarios.mjs'
import { exerciseTopology } from './topology-scenarios.mjs'
import { exerciseMarketplace, verifyMarketplaceRestart } from './marketplace-scenarios.mjs'
import { boundedFile } from './main-probe.mjs'
import { exerciseSidebar, verifySidebarRestart } from './sidebar-scenarios.mjs'
import { exerciseScheduleManagement } from './schedule-management.mjs'
import { exerciseProjectBoard } from './project-board-scenarios.mjs'

const WAIT_MS = 8_000
const RPC_MS = 5_000
const HISTORY_SIZE = 25
const SCHEDULES = '[data-source-section="schedules"]'
const DRAWER = '#schedule-task-details[data-open="true"]'
const $ = selector => `document.querySelector(${JSON.stringify(selector)})`
const usageKeys = ['commands', 'files', 'sockets', 'stdoutBytes', 'stderrBytes', 'commandBytes', 'fileBytes', 'socketBytes', 'pluginProcesses', 'pluginProtocolBytes', 'queued']

function failureEvidence(error, depth = 0) {
  const details = { message: String(error).slice(0, 1024) }
  if (depth < 2 && error?.cause) details.cause = failureEvidence(error.cause, depth + 1)
  if (depth < 2 && error instanceof AggregateError) details.errors = error.errors.slice(0, 4).map(item => failureEvidence(item, depth + 1))
  return details
}

function controls({ main, renderer, record, capture }) {
  const evaluate = expression => renderer.evaluate(expression, RPC_MS)
  async function expect(name, predicate, timeout = WAIT_MS) {
    try { return await until(predicate, { timeout, interval: 40 }) }
    catch (error) { throw new Error(`Smoke assertion: ${name}`, { cause: error }) }
  }
  const dom = (name, expression, timeout) => expect(name, () => evaluate(expression), timeout)
  async function key(key, code, _virtualKeyCode, modifiers = 0) {
    await renderer.key(key, code, modifiers)
  }
  async function click(expression) {
    await dom(`click target exists and is enabled: ${expression}`, `(() => {
      const element = ${expression};
      return !!element && !element.disabled && element.getAttribute('aria-disabled') !== 'true' && !element.closest('[inert]');
    })()`)
    await evaluate(`(${expression}).scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})`)
    const point = await dom('click target is visible and unobstructed', `(() => {
      const element = ${expression};
      if (!element) return false;
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (!rect.width || !rect.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const hit = document.elementFromPoint(x,y);
      return hit && element.contains(hit) ? {x,y} : false;
    })()`)
    await renderer.clickAt(point.x, point.y)
  }
  async function navigate(zh, en) {
    await click(`Array.from(document.querySelectorAll('.nav-item,.topbar-tabs button,.topbar-icon')).find(element => element.getClientRects().length > 0 && [${JSON.stringify(zh)},${JSON.stringify(en)}].includes(element.querySelector('span')?.textContent ?? element.getAttribute('aria-label')))`)
    await dom(`navigation to ${en}`, `[${JSON.stringify(zh)},${JSON.stringify(en)}].includes(${$('.page-heading h1')}?.textContent)`)
  }
  async function frames() {
    // Headless stores every window hidden. The DOM does not promise animation
    // frames to hidden documents, so settle style and layout synchronously and
    // report that mode instead of waiting for a callback WebKit may suspend.
    if (await evaluate('document.visibilityState') === 'hidden') {
      await evaluate('(() => { void document.documentElement.offsetHeight; return true; })()')
      return 'hidden-layout-flush'
    }
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    return 'two-animation-frames'
  }
  async function stage(name, action) {
    record(name, { status: 'started' })
    try {
      assert.deepEqual(await evaluate('window.__ocSmokeRendererErrors'), { entries: [], dropped: 0 }, 'Document error observation is unavailable or captured a renderer exception')
      const details = await action()
      assert.deepEqual(await evaluate('window.__ocSmokeRendererErrors'), { entries: [], dropped: 0 }, 'Renderer raised an uncaught error or rejected promise')
      record(name, { status: 'passed', ...details })
      await capture(name)
      return details
    } catch (error) {
      record(name, { status: 'failed', error: failureEvidence(error) })
      const diagnosticErrors = []
      try {
        record('renderer-failure-navigation', await evaluate(`(() => ({
          sidebarCollapsed: document.querySelector('.app-shell')?.dataset.sidebarCollapsed,
          compactNavigation: document.querySelector('.app-shell')?.dataset.compactNavigation,
          controls: Array.from(document.querySelectorAll('.sidebar-toggle,.navigation-toggle,.topbar-tabs button,.topbar-icon'), element => ({
            className: element.className, label: element.getAttribute('aria-label'), disabled: element.disabled,
            ariaDisabled: element.getAttribute('aria-disabled'), inert: !!element.closest('[inert]'),
            rect: element.getBoundingClientRect().toJSON()
          })), rootText: document.getElementById('root')?.innerText.slice(0, 2048)
        }))()`))
      record('renderer-failure-state', await evaluate(`(async () => ({ errors: window.__ocSmokeRendererErrors, hidden: document.hidden, visibilityState: document.visibilityState, displayLive: document.querySelector('.app-shell')?.dataset.displayLive, rootChildren: document.getElementById('root')?.childElementCount, topology: { task: document.querySelector('.topology-3d-picker select')?.value ?? null, visibleAgents: Array.from(document.querySelectorAll('.topology-3d-label:not([hidden])'), label => label.dataset.id).slice(0, 32), canvas: (() => { const canvas = document.querySelector('.topology-3d-webgl'); return canvas ? { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight } : null; })() }, sources: Object.fromEntries(Object.entries(await window.monitor.snapshot()).map(([section, state]) => [section, state.data?.sources.map(({id, state, capabilities, diagnostics}) => ({id, state, capabilities, diagnostics}))])) }))()`))
      } catch (diagnosticError) {
        diagnosticErrors.push(diagnosticError)
        record('renderer-failure-diagnostics-error', failureEvidence(diagnosticError))
      }
      try { await capture(`${name}-failed`) }
      catch (captureError) {
        diagnosticErrors.push(captureError)
        record('renderer-failure-capture-error', failureEvidence(captureError))
      }
      if (diagnosticErrors.length) throw new AggregateError([error, ...diagnosticErrors], `${name}: ${String(error)}; failure diagnostics also failed`)
      throw error
    }
  }
  async function info() {
    const value = await main.host('info')
    assert.ok(value && Array.isArray(value.windows) && value.resources?.sources, 'smoke control diagnostics must be present')
    assert.ok(value.windows.length > 0 && value.windows.every(window => window.visible === false && window.focusable === false), 'smoke must never show or focus a native window')
    return value
  }
  return { evaluate, expect, dom, click, key, navigate, frames, stage, info }
}

// Open only files explicitly owned by this fixture, reject links, and keep the inode
// open so error injection and restoration cannot accidentally follow a replacement.
async function fixtureFile(manifest, key, maximumBytes, writable = false) {
  assert.ok(manifest && path.isAbsolute(manifest.root), 'fixture root required')
  const expected = path.join(manifest.root, 'home', '.hermes', 'cron', key === 'jobsFile' ? 'jobs.json' : 'executions.db')
  assert.equal(manifest[key], expected, 'fixture path must match its manifest root')
  assert.equal(await realpath(manifest.root), manifest.root, 'fixture root must be canonical')
  for (let directory = path.dirname(expected); directory !== manifest.root; directory = path.dirname(directory)) {
    const stat = await lstat(directory)
    assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'fixture ancestors must be real directories')
  }
  const file = await open(expected, (writable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= maximumBytes, 'fixture file must be regular, single-link and bounded')
    return { file, stat, path: expected }
  } catch (error) { await file.close(); throw error }
}

async function replaceContents(owned, contents) {
  const current = await lstat(owned.path)
  assert.equal(current.ino, owned.stat.ino, 'fixture inode changed')
  assert.equal(current.dev, owned.stat.dev, 'fixture device changed')
  assert.ok(current.isFile() && !current.isSymbolicLink() && current.nlink === 1, 'fixture file was replaced or linked')
  await owned.file.truncate(0)
  let offset = 0
  while (offset < contents.length) {
    const { bytesWritten } = await owned.file.write(contents, offset, contents.length - offset, offset)
    assert.ok(bytesWritten > 0, 'fixture write made no progress')
    offset += bytesWritten
  }
  await owned.file.sync()
}

// A real SQLite lock gives the real history subprocess a bounded 500 ms busy
// window. No provider/bridge replacement or artificial successful response.
async function lockHistory(manifest) {
  const owned = await fixtureFile(manifest, 'database', 128 * 1024 * 1024)
  await owned.file.close()
  return lockDatabase(owned.path)
}

async function lockDatabase(filename) {
  const child = spawn('/usr/bin/sqlite3', ['-batch', '-bail', filename], { stdio: ['pipe', 'pipe', 'pipe'] })
  let output = '', errors = '', failure, ready = false, finished = false
  let resolveReady, rejectReady
  const acquired = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  function fail(error) {
    failure ??= error
    rejectReady(error)
    if (!finished) child.kill('SIGKILL')
  }
  const deadline = setTimeout(() => fail(new Error('Smoke SQLite lock exceeded 6 seconds')), 6_000)
  const closed = new Promise(resolve => {
    child.once('error', fail)
    child.once('close', (code, signal) => {
      finished = true
      clearTimeout(deadline)
      if (code !== 0 || signal) failure ??= new Error(`Smoke SQLite lock exited ${code}/${signal}: ${errors.slice(0, 512)}`)
      if (!ready) rejectReady(failure ?? new Error('SQLite lock closed before acquisition'))
      resolve()
    })
  })
  child.stdin.on('error', fail)
  child.stdout.on('data', chunk => {
    output += chunk.toString('utf8')
    if (Buffer.byteLength(output) > 4096) { fail(new Error('SQLite lock stdout budget exceeded')); return }
    if (output.includes('OC_SMOKE_LOCKED\n')) { ready = true; resolveReady() }
  })
  child.stderr.on('data', chunk => {
    errors += chunk.toString('utf8')
    if (Buffer.byteLength(errors) > 4096) fail(new Error('SQLite lock stderr budget exceeded'))
  })
  child.stdout.on('error', fail)
  child.stderr.on('error', fail)
  child.stdin.write('.timeout 1000\nBEGIN EXCLUSIVE;\n.print OC_SMOKE_LOCKED\n')
  try { await acquired }
  catch (error) { child.kill('SIGKILL'); await closed; throw failure ?? error }
  return async () => {
    if (!finished) child.stdin.end('ROLLBACK;\n.quit\n')
    await closed
    if (failure) throw failure
    assert.equal(errors, '', 'SQLite lock emitted unexpected diagnostics')
  }
}

async function lockEvents(ui) {
  return lockDatabase(path.join((await ui.info()).profile, 'events', 'events.sqlite'))
}

async function withSmokeLock(acquire, action) {
  const release = await acquire()
  let failure
  try { return await action() }
  catch (error) { failure = error; throw error }
  finally {
    try { await release() }
    catch (error) { throw new AggregateError([failure, error].filter(Boolean), 'Smoke database lock release failed') }
  }
}

async function exerciseSourceRetry({ ui, renderer, manifest }) {
  const source = '[data-source-section="events"] [data-source-id="hermes-events"]'
  const retry = $(`${source} .source-actions button`)
  const alert = $(`${source} .source-retry-error`)
  const successTime = `${$(`${source} .source-timing > div:nth-child(2) time`)}?.dateTime`
  const attemptTime = `${$(`${source} .source-timing > div:first-child time`)}?.dateTime`
  const refresh = () => renderer.evaluate('window.monitor.refresh("events")', 20_000)
  const rejectSource = async () => {
    await withSmokeLock(() => lockHistory(manifest), refresh)
    await ui.dom('real Hermes history read failure exposes source Retry', `!!${$(`${source} .badge-error`)} && ${retry}?.getAttribute('aria-disabled') === 'false'`)
  }
  const startRetry = async () => {
    await ui.evaluate(`(() => { ${retry}.focus(); return true; })()`)
    await ui.dom('source Retry has keyboard focus', `document.activeElement === ${retry}`)
    await ui.key('Enter', 'Enter', 13)
  }
  const assertRecovered = previous => ui.dom('same source has a newer complete successful sample and no retry error',
    `!!${$(`${source} .badge-ok`)} && ${successTime} > ${JSON.stringify(previous)} && !${alert}`)

  await ui.stage('collectors-retry-error-recovery', async () => {
    const initial = await ui.dom('Hermes source initially has a complete successful sample', successTime)
    await rejectSource()
    assert.equal(await ui.evaluate(successTime), initial, 'a failed source sample must retain its previous success time')
    assert.ok(await ui.evaluate(attemptTime) > initial, 'the failed source sample must advance its attempt time')
    await withSmokeLock(() => lockEvents(ui), async () => {
      await startRetry()
      await ui.dom('real retry rejection appears on the source row and retains Retry focus',
        `${alert}?.textContent.includes('OC_EVENT_LOCKED') && document.activeElement === ${retry} && ${retry}.getAttribute('aria-busy') === 'false'`)
    })
    await refresh()
    await assertRecovered(initial)
    await ui.dom('source recovery retains the focused action',
      `document.activeElement === ${retry} && ${retry}.getAttribute('aria-disabled') === 'true'`)
    const recoveredAt = await ui.evaluate(successTime)

    await rejectSource()
    const heldReply = await holdMonitorReply(ui, 'retrySource')
    let failure
    try {
      await withSmokeLock(() => lockEvents(ui), async () => {
        await startRetry()
        const reply = await ui.expect('the old retry actually rejects while its callback remains held', async () => {
          const observed = await heldReply.observe()
          return observed.result && observed
        })
        assert.deepEqual(reply.args, ['hermes-events'])
        assert.equal(reply.result.ok, false)
        assert.match(reply.result.error, /OC_EVENT_LOCKED/)
      })
      await refresh()
      await assertRecovered(recoveredAt)
      await ui.dom('source recovery precedes delivery of the old rejection',
        `document.activeElement === ${retry} && ${retry}.getAttribute('aria-busy') === 'true'`)
      await heldReply.release()
      await ui.dom('late rejection settles without restoring the error or losing focus',
        `document.activeElement === ${retry} && ${retry}.getAttribute('aria-busy') === 'false' && !${alert}`)
      return { errorShown: true, recovered: true, lateRejectionIgnored: true }
    } catch (error) { failure = error; throw error }
    finally {
      try { await heldReply.release() }
      catch (error) { throw new AggregateError([failure, error].filter(Boolean), 'Source retry IPC delivery restoration failed') }
    }
  })
}

async function appendEventExecutions(manifest, executions) {
  const owned = await fixtureFile(manifest, 'database', 128 * 1024 * 1024)
  let database
  try {
    database = new DatabaseSync(owned.path)
    database.exec('PRAGMA busy_timeout=500; PRAGMA hard_heap_limit=16777216')
    const insert = database.prepare('INSERT INTO executions(id,job_id,status,claimed_at,finished_at,delivery_outcome) VALUES(?,?,?,?,?,?)')
    const now = new Date().toISOString(), job = manifest.hermesJobIds[0].slice('hermes-job:'.length)
    for (const [id, delivery] of executions) insert.run(id, job, 'failed', now, now, delivery)
    return now
  } finally { try { database?.close() } finally { await owned.file.close() } }
}

const appendInitialEvents = manifest => appendEventExecutions(manifest, [['smoke-event-first', 'failed'], ['smoke-event-second', 'delivered']])

function exerciseEventScenarios({ ui, main, renderer, capture, manifest }) {
  return exerciseEvents({ ui, main, renderer, capture, lockHistory: () => lockHistory(manifest), lockEvents: () => lockEvents(ui),
    appendExecution: () => appendEventExecutions(manifest, [['smoke-f05-background', 'delivered']]) })
}

function historyResource(info) {
  const source = info.resources.sources.find(source => source.source === 'history')
  assert.ok(source, 'real Hermes history resource accounting must exist')
  for (const key of usageKeys) assert.ok(Number.isFinite(source.current[key]), `history ${key} must be known`)
  assert.ok(Number.isSafeInteger(source.cancelled), 'history cancellation count must be known')
  return source
}

async function closeTask(ui, id) {
  await ui.key('Escape', 'Escape', 27)
  await ui.dom('task drawer is closed and inert', `(() => {
    const drawer = ${$('#schedule-task-details')};
    return drawer?.dataset.open === 'false' && drawer.inert && drawer.getAttribute('aria-hidden') === 'true';
  })()`)
  await ui.frames()
  await ui.dom('task Escape returns focus to its original row', `document.activeElement === ${$(`.schedule-panel [data-job-id=${JSON.stringify(id)}] button`)}`)
}

async function historyPage(ui, start) {
  await ui.dom(`Hermes history page begins at ${start}`, `(() => {
    const history = ${$('[data-schedule-history]')};
    const list = history?.querySelector('.schedule-history-list');
    return history?.getAttribute('aria-busy') === 'false' && !history.querySelector('.schedule-history-error') && list?.start === ${start} && list.children.length === ${HISTORY_SIZE};
  })()`)
  return ui.evaluate(`Array.from(document.querySelectorAll('.schedule-history-list .schedule-execution-id'), element => element.textContent)`)
}

async function exerciseScheduleDetails({ ui, renderer, manifest, capture }) {
  await ui.stage('schedule-configuration-details', async () => {
    await ui.navigate('定时任务', 'Scheduled tasks')
    const id = manifest.hermesJobIds[0]
    const select = async jobId => {
      await ui.click('document.querySelector(".schedule-toolbar input")')
      await renderer.selectAll()
      await renderer.text(jobId === id ? 'Perf schedule 000' : 'Perf schedule 001')
      await ui.click('document.querySelector(' + JSON.stringify('[data-job-id="' + jobId + '"] button') + ')')
      await ui.dom('configuration reads the selected task', 'document.querySelector("#schedule-task-details")?.dataset.jobId === ' + JSON.stringify(jobId) + ' && document.querySelector(".schedule-configuration")?.getAttribute("aria-busy") === "false" && !!document.querySelector(".schedule-configuration-fields")')
    }
    await select(id)
    const fields = await ui.evaluate('Object.fromEntries(Array.from(document.querySelectorAll(".schedule-configuration-fields > div"), row => [row.querySelector("dt").textContent, row.querySelector("pre").textContent]))')
    for (const key of ['prompt', 'workdir', 'model']) assert.equal(fields[key], manifest.taskDetail[key])
    await historyPage(ui, 1)
    for (const [width, height] of [[1280, 860], [880, 640]]) {
      await renderer.resize(width, height)
      await ui.evaluate('document.querySelector(".schedule-configuration-fields pre").scrollIntoView({block:"center",inline:"nearest",behavior:"instant"})')
      await ui.dom('configuration is visible and unobstructed', `(() => {
        const drawer = document.querySelector('#schedule-task-details');
        const field = drawer?.querySelector('.schedule-configuration-fields pre');
        if (!field || drawer.dataset.open !== 'true' || drawer.inert) return false;
        const rect = field.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        return rect.width > 0 && rect.height > 0 && x >= 0 && x < innerWidth && y >= 0 && y < innerHeight && field.contains(document.elementFromPoint(x, y));
      })()`)
      await ui.dom('long configuration wraps within its panel', '(() => { const field = document.querySelector(".schedule-configuration-fields pre"); return field && field.clientWidth > 0 && field.scrollWidth <= field.clientWidth + 1; })()')
      await capture('schedule-configuration-' + width)
    }
    const collected = await ui.evaluate('document.querySelector(".schedule-configuration time").dateTime')
    await ui.click('document.querySelector(".schedule-configuration .schedule-history-heading button")')
    await ui.dom('configuration refresh completes', 'document.querySelector(".schedule-configuration")?.getAttribute("aria-busy") === "false" && document.querySelector(".schedule-configuration time")?.dateTime !== ' + JSON.stringify(collected))
    await historyPage(ui, 1)
    await closeTask(ui, id)
    await ui.dom('closing releases configuration DOM', '!document.querySelector(".schedule-configuration")')
    await renderer.resize(1280, 860)
    const other = manifest.hermesJobIds[1]
    await select(other)
    assert.equal(await ui.evaluate('document.querySelector(".schedule-configuration-fields").textContent.includes(' + JSON.stringify(manifest.taskDetail.prompt) + ')'), false)
    for (let cycle = 0; cycle < 8; cycle++) {
      await ui.navigate('项目看板', 'Project board')
      await ui.dom('leaving releases configuration DOM', '!document.querySelector(".schedule-configuration")')
      await ui.navigate('定时任务', 'Scheduled tasks')
      await ui.dom('return reloads selected configuration', 'document.querySelector(".schedule-configuration")?.getAttribute("aria-busy") === "false" && !!document.querySelector(".schedule-configuration-fields")')
    }
    await closeTask(ui, other)
    await ui.click('document.querySelector(".schedule-toolbar input")')
    await renderer.selectAll(); await renderer.key('Backspace', 'Backspace')
    await ui.navigate('项目看板', 'Project board')
    return { jobId: id, widths: [1280, 880], independentHistory: true, reopenCycles: 8 }
  })
}

async function exerciseTaskCardCanvas({ ui, renderer, capture }) {
  const canvas = $('[data-task-view="canvas"]')
  const list = $('[data-task-view="list"]')
  const card = id => $(`button[data-task-graph-card="${id}"]`)
  const edge = (kind, from, to) => $(`path[data-task-edge="${kind}"][data-from="${from}"][data-to="${to}"]`)
  const parent = edge('parent', 'release', 'research')
  const dependency = edge('dependency', 'collect', 'research')
  const unresolved = edge('dependency', 'missing-input', 'research')
  const missing = $('[data-task-graph-missing="missing-input"]')
  const isolated = $('[data-task-graph-isolated]')
  const viewport = $('[data-task-graph-viewport]')
  const zoom = direction => $(`[data-task-zoom="${direction}"]`)
  const zoomValue = `parseFloat(${$('[data-task-graph-zoom]')}?.textContent ?? '')`
  const setSearch = async query => {
    await ui.click($('.task-card-toolbar input[type="search"]'))
    await renderer.selectAll()
    await renderer.text(query)
  }
  const clearSearch = async () => {
    await ui.evaluate(`${$('.task-card-caption .text-button')}.focus()`)
    await ui.key('Enter', 'Enter', 36)
    await ui.dom('clearing the shared search restores the relationship graph', `${$('.task-card-toolbar input[type="search"]')}?.value === '' && !!${parent} && !!${dependency}`)
  }
  await ui.stage('task-card-canvas', async () => {
    await renderer.resize(1280, 860)
    await ui.click($('[data-task-card=research]'))
    await ui.dom('existing list selection opens research', '!!document.querySelector("[data-task-detail=research]")')
    await ui.click(canvas)
    await ui.dom('canvas preserves the selected card and uses graph buttons', `${canvas}?.getAttribute('aria-pressed') === 'true' && !!${card('research')} && !!${card('collect')} && !!${card('release')} && !!document.querySelector('[data-task-detail=research]')`)
    await ui.dom('three directed real fixture edges, including unresolved dependency', `document.querySelectorAll('path[data-task-edge]').length === 3 && [${parent}, ${dependency}, ${unresolved}].every(path => path?.getAttribute('d') && path.getAttribute('marker-end')) && !!${missing}`)
    await ui.dom('selected research highlights its incident edges', `[${parent}, ${dependency}, ${unresolved}].every(path => path?.getAttribute('data-active') === 'true')`)
    await ui.dom('long task titles fit their canvas nodes and inspector', `(() => {
      const node = ${card('research')}; const detail = document.querySelector('[data-task-detail=research]');
      return node.querySelector('strong').textContent.length > 80 && node.scrollHeight <= node.clientHeight + 1 && detail.scrollWidth <= detail.clientWidth + 1;
    })()`)
    await capture('task-card-canvas-1280')
    await ui.click(list)
    await ui.dom('returning to list preserves selection', `${list}?.getAttribute('aria-pressed') === 'true' && document.querySelector('[data-task-card=research]')?.getAttribute('aria-expanded') === 'true' && !!document.querySelector('[data-task-detail=research]')`)
    await ui.click(canvas)
    await ui.key('Escape', 'Escape', 53)
    await ui.dom('Escape closes the existing selection and focuses its canvas button', `!document.querySelector('.task-card-detail') && document.activeElement === ${card('research')}`)
    await ui.dom('isolated task hidden by default while edges exist', `${isolated}?.type === 'checkbox' && !${isolated}.checked && !${card('independent')}`)
    await ui.click(isolated)
    await ui.dom('isolated task becomes a selectable graph button', `${isolated}.checked && !!${card('independent')} && document.querySelectorAll('path[data-task-edge]').length === 3`)
    await ui.click(isolated)
    await ui.dom('isolated task can be hidden again', `!${isolated}.checked && !${card('independent')}`)
    await setSearch('Collect samples')
    await ui.dom('filtered canvas contains direct neighbors only', `document.querySelectorAll('button[data-task-graph-card]').length === 2 && !!${card('collect')} && !!${card('research')} && !${card('release')} && !${card('independent')} && !${missing} && document.querySelectorAll('path[data-task-edge]').length === 1 && !!${dependency}`)
    await ui.evaluate(`${card('research')}.focus()`)
    await ui.key('Enter', 'Enter', 36)
    await ui.dom('keyboard opens a direct neighbor outside the filter', `!!document.querySelector('[data-task-detail=research] .task-card-note') && ${dependency}?.getAttribute('data-active') === 'true'`)
    await ui.key('Escape', 'Escape', 53)
    await ui.dom('closing the inspector returns keyboard focus to its graph button', `!document.querySelector('.task-card-detail') && document.activeElement === ${card('research')}`)
    await clearSearch()
    await setSearch('Independent task')
    await ui.dom('isolated matching card remains discoverable when no edges match', `document.querySelectorAll('button[data-task-graph-card]').length === 1 && !!${card('independent')} && !document.querySelector('path[data-task-edge]')`)
    await clearSearch()
    await renderer.resize(880, 640)
    await ui.dom('native viewport has settled at the narrow size', 'Math.abs(innerWidth - 880) <= 2 && Math.abs(innerHeight - 640) <= 2')
    await ui.frames()
    await ui.click(zoom('fit'))
    await ui.dom('fit sets a positive zoom and the graph viewport stays inside the narrow page', `(() => {
      const viewport = ${viewport};
      const main = document.querySelector('.main-content');
      const rect = viewport?.getBoundingClientRect();
      return ${zoomValue} > 0 && Math.abs(innerWidth - 880) <= 2 && rect?.width > 0 && rect.right <= innerWidth + 1 && main.scrollWidth <= main.clientWidth + 1;
    })()`)
    const fitted = await ui.evaluate(zoomValue)
    const fittedWidth = await ui.evaluate(`${card('collect')}.getBoundingClientRect().width`)
    await ui.dom('fit starts at the viewport origin', `${viewport}.scrollLeft === 0 && ${viewport}.scrollTop === 0`)
    await ui.click(zoom('in'))
    await ui.dom('zooming in enlarges the actual graph nodes', `${zoomValue} > ${fitted} && ${card('collect')}.getBoundingClientRect().width > ${fittedWidth}`)
    const enlarged = await ui.evaluate(zoomValue)
    await ui.click(zoom('out'))
    await ui.dom('zooming out reduces the displayed zoom', `${zoomValue} < ${enlarged}`)
    await ui.click(isolated)
    await ui.dom('isolated task available at narrow width', `!!${card('independent')}`)
    for (let step = 0; step < 12 && await ui.evaluate(`!${zoom('in')}.disabled`); step++) {
      await ui.click(zoom('in'))
    }
    await ui.dom('enlarged graph overflows its own native scrolling viewport', `(() => {
      const element = ${viewport};
      return element.clientWidth > 0 && element.clientHeight > 0 && (element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight);
    })()`)
    await ui.evaluate(`(() => {
      const element = ${viewport};
      element.scrollIntoView({ block: 'center', behavior: 'instant' }); element.scrollTo(0, 0);
      return true;
    })()`)
    const dragPoint = await ui.dom('a visible canvas background can start a drag', `(() => {
      const element = ${viewport}; const rect = element.getBoundingClientRect();
      const x = rect.left + 8, y = rect.top + 100;
      const hit = document.elementFromPoint(x, y);
      return hit && element.contains(hit) && !hit.closest('button') ? { x, y } : false;
    })()`)
    await renderer.mouse('down', dragPoint.x, dragPoint.y)
    try {
      await renderer.mouse('drag', dragPoint.x, dragPoint.y - 55)
      await ui.dom('native mouse drag pans the oversized graph', `${viewport}.hasAttribute('data-dragging') && ${viewport}.scrollTop > 0`)
    } finally {
      await renderer.mouse('up', dragPoint.x, dragPoint.y - 55)
    }
    await ui.dom('releasing the pointer ends panning', `!${viewport}.hasAttribute('data-dragging')`)
    await ui.click(isolated)
    await ui.click(zoom('fit'))
    await ui.dom(`fit restores ${fitted}% zoom`, `${zoomValue} === ${fitted}`)
    await ui.dom('fit resets the viewport scroll', `${viewport}.scrollLeft === 0 && ${viewport}.scrollTop === 0`)
    await capture('task-card-canvas-880')
    await renderer.resize(1280, 860)
    return { widths: [1280, 880], directedEdges: 3, unresolvedNode: true, filteredDirectNeighbors: true, isolation: true, keyboardFocusReturn: true, preservedSelection: true, zoomAndScroll: true }
  })
  await ui.click(list)
  await ui.dom('list restored for remaining smoke assertions', 'document.querySelectorAll("[data-task-card]").length === 4 && !document.querySelector(".task-card-detail")')
}

async function exerciseTaskCards({ ui, renderer, capture }) {
  await ui.navigate('任务卡', 'Task cards')
  await ui.stage('task-cards-real-files-and-handoff', async () => {
    const directory = path.join((await ui.info()).profile, 'task-cards')
    await ui.dom('missing directory is an observed empty catalog', `document.querySelector('.task-card-directory')?.textContent.includes(${JSON.stringify(directory)}) && !!document.querySelector('.task-cards-empty')`)
    await mkdir(directory, { mode: 0o700 })
    const card = (id, title, project_ids, depends_on, extra = {}) => ({ schema_version: 1, id, title, objective: `Goal for ${title}`, acceptance_criteria: ['Verify the actual artifact'], status: 'pending', project_ids, depends_on, ...extra })
    const research = card('research', '跨项目研究：' + '跨项目任务验收与执行交接'.repeat(10), ['console', 'platform'], ['collect', 'missing-input'], {
      parent_id: 'release', priority: 'P1', status: 'reviewing', revision: 2,
      node_instances: [{ id: 'goal.research.1', goal_run_id: 'goal-2026', graph_revision: 3, node_id: 'review', iteration: 1, task_revision: 2,
        handoff: { run_id: 'run-a', task_revision: 2, verified: ['sample v3 verified'], next_action: '核对版本 abc123', checkpoint_ref: 'artifact:review-v3' }, resolved_inputs: [{ task_id: 'collect', run_id: 'run-collect', artifact_id: 'samples', version: 'v3' }] },
        { goal_run_id: 'other-goal', graph_revision: 1, node_id: 'verify', iteration: 2, task_revision: 2, handoff: { next_action: 'Other goal check' }, resolved_inputs: [] }],
      metadata: { unknown_future_field: { value: 'preserved' }, exact_integer: 'EXACT_INT', exact_decimal: 'EXACT_DECIMAL' }
    })
    const serialize = item => JSON.stringify(item).replace('"EXACT_INT"', '9007199254740993').replace('"EXACT_DECIMAL"', '0.100000000000000001')
    for (const item of [research, card('collect', 'Collect samples with a long title for cross-project verification of independently gathered evidence', ['console'], [], { status: 'completed' }), card('release', 'Release goal', ['platform'], []), card('independent', 'Independent task', [], [])]) {
      await writeFile(path.join(directory, `${item.id}.json`), serialize(item), { flag: 'wx', mode: 0o600 })
    }
    await writeFile(path.join(directory, 'invalid.json'), '{broken', { flag: 'wx', mode: 0o600 })
    await ui.click('document.querySelector(".task-card-refresh")')
    await ui.dom('four real cards and invalid-file warning', 'document.querySelectorAll("[data-task-card]").length === 4 && !!document.querySelector(".task-card-issues")')
    await capture('task-cards-collection')
    const root = path.join(path.dirname(directory), 'project workspace')
    const source = path.join(root, '示例项目', 'output', 'oc-task-cards')
    await mkdir(source, { recursive: true, mode: 0o700 })
    await writeFile(path.join(source, 'local.json'), serialize(card('local', 'Project entry', ['console'], ['collect'])), { flag: 'wx', mode: 0o600 })
    await writeFile(path.join(source, 'collect.json'), serialize(card('collect', 'Duplicate project copy', [], [])), { flag: 'wx', mode: 0o600 })
    for (const [id, ...segments] of [['cached', '.nx', 'cache'], ['checkout', '.worktree', 'branch'], ['nightly', 'output', 'nightly']]) {
      const artifactSource = path.join(root, ...segments, 'oc-task-cards')
      await mkdir(artifactSource, { recursive: true, mode: 0o700 })
      await writeFile(path.join(artifactSource, `${id}.json`), serialize(card(id, 'Generated project copy', [], [])), { flag: 'wx', mode: 0o600 })
    }
    const projectInput = 'document.querySelector("[data-task-project-path]")'
    const applyPath = async value => {
      await ui.evaluate(`(() => {
        const input = ${projectInput};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`)
      await ui.click('document.querySelector("[data-task-project-apply]")')
    }
    await applyPath(root)
    await ui.dom('nested project source joins global cards without generated copies', `document.querySelectorAll('[data-task-card]').length === 5 && !!document.querySelector('[data-task-card=local]') && !document.querySelector('[data-task-card=cached], [data-task-card=checkout], [data-task-card=nightly]') && document.querySelector('[data-task-directories]')?.textContent.includes(${JSON.stringify(source)})`)
    await ui.dom('project root is stored locally', `localStorage.getItem('oc.taskCards.projectPath') === ${JSON.stringify(root)}`)
    await ui.dom('duplicate ID reported and global card retained', `document.querySelector('.task-card-issues')?.textContent.includes('Duplicate task ID') && document.querySelector('[data-task-card=collect]')?.textContent.includes('Collect samples')`)
    await ui.click('document.querySelector("[data-task-directories] summary")')
    await capture('task-project-source')
    const directSource = path.join(root, '.worktree', 'published tasks', 'task-cards')
    await mkdir(directSource, { recursive: true, mode: 0o700 })
    await writeFile(path.join(directSource, 'published.json'), serialize(card('published', 'Shared publisher card', ['console'], [])), { flag: 'wx', mode: 0o600 })
    await applyPath(directSource)
    await ui.dom('explicit task-cards directory is read alongside the isolated default', `document.querySelectorAll('[data-task-card]').length === 5 && !!document.querySelector('[data-task-card=published]') && document.querySelector('[data-task-directories]')?.textContent.includes(${JSON.stringify(directSource)}) && document.querySelector('.task-card-directory code')?.textContent === ${JSON.stringify(directory)}`)
    await ui.click('document.querySelector("[data-task-directories] summary")')
    await ui.dom('direct source path is visible when expanded', `document.querySelector('[data-task-directories]').open && document.querySelector('[data-task-directory]').textContent === ${JSON.stringify(directSource)}`)
    await capture('task-cards-direct-source')
    await applyPath(path.dirname(directSource))
    await ui.dom('an unmatched project path explains the empty scan', `document.querySelectorAll('[data-task-card]').length === 4 && !document.querySelector('[data-task-directories]') && [...document.querySelectorAll('.task-card-directory')].some(node => /没有找到任务卡目录|No task card directories found/.test(node.textContent))`)
    await ui.click('document.querySelector("[data-task-project-reset]")')
    await ui.dom('clearing project removes only project cards', `${projectInput}.value === '' && !localStorage.getItem('oc.taskCards.projectPath') && document.querySelectorAll('[data-task-card]').length === 4 && !document.querySelector('[data-task-card=local]')`)
    await exerciseTaskCardCanvas({ ui, renderer, capture })
    const setProject = async value => ui.evaluate(`(() => { const select = document.querySelector('.task-card-filter select'); select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`)
    await setProject('project:platform')
    await ui.dom('cross-project card appears once in platform filter', 'document.querySelectorAll("[data-task-card]").length === 2 && !!document.querySelector("[data-task-card=research]")')
    await setProject('unassigned')
    await ui.dom('independent card is filterable', 'document.querySelectorAll("[data-task-card]").length === 1 && !!document.querySelector("[data-task-card=independent]")')
    await setProject('project:console')
    await ui.dom('shared card appears in console filter', 'document.querySelectorAll("[data-task-card]").length === 2 && !!document.querySelector("[data-task-card=research]")')
    await ui.click('document.querySelector("[data-task-card=research]")')
    await ui.dom('research details show missing reference and handoff', 'document.querySelector("[data-task-detail=research] .card-nodes")?.textContent.includes("abc123") && document.querySelector(".card-unavailable-ref")?.textContent.includes("missing-input")')
    for (const [width, height] of [[1280, 860], [880, 640]]) {
      await renderer.resize(width, height)
      await ui.dom('task card detail fits available width', `(() => { const main = document.querySelector('.main-content'); const detail = document.querySelector('.task-card-detail'); return Math.abs(innerWidth - ${width}) <= 2 && main.scrollWidth <= main.clientWidth + 1 && detail.scrollWidth <= detail.clientWidth + 1; })()`)
      await ui.evaluate('document.querySelector(".card-nodes").scrollIntoView({block:"start",behavior:"instant"})')
      await capture(`task-card-handoff-${width}`)
    }
    await ui.click('document.querySelector("[data-task-field=metadata] summary")')
    await ui.dom('unrecognized extension fields retain exact integer and decimal values', `(() => { const text = document.querySelector('[data-task-field=metadata] .card-field-content')?.textContent ?? ''; return ['preserved','9007199254740993','0.100000000000000001'].every(value => text.includes(value)); })()`)
    await ui.click('document.querySelector("[data-task-field=original-json] summary")')
    await ui.dom('original JSON preserves every source literal', `document.querySelector('[data-task-field=original-json] pre')?.textContent === ${JSON.stringify(serialize(research))}`)
    await ui.click('document.querySelector("[data-task-field=original-json] summary")')
    await ui.click('Array.from(document.querySelectorAll(".card-relation-link")).find(el => el.textContent.includes("Release goal"))')
    await ui.dom('cross-project parent outside filter opens by ID', '!!document.querySelector("[data-task-detail=release] .task-card-note")')
    await ui.click('Array.from(document.querySelectorAll(".card-relation-link")).find(el => el.textContent.includes("跨项目研究"))')
    await ui.dom('reverse child relation returns to selected card', '!!document.querySelector("[data-task-detail=research]")')
    const firstNode = `Array.from(document.querySelectorAll('.card-node-instance')).find(node => node.querySelector('h4').textContent.includes('goal-2026 / review'))`
    const otherNode = `Array.from(document.querySelectorAll('.card-node-instance')).find(node => node.querySelector('h4').textContent.includes('other-goal / verify'))`
    await ui.click(`(${firstNode}).querySelector('[data-task-field=resolved_inputs] summary')`)
    await ui.click(`(${otherNode}).querySelector('[data-task-field=handoff] summary')`)
    await ui.dom('distinct node instances have independent expansion state', `(${firstNode}).querySelector('[data-task-field=resolved_inputs]').open && !(${otherNode}).querySelector('[data-task-field=handoff]').open`)
    const updated = { ...research, status: 'completed', node_instances: [research.node_instances[1], { ...research.node_instances[0], handoff: { ...research.node_instances[0].handoff, next_action: '交接完成 abc123' } }] }
    const temp = path.join(directory, '.update')
    await writeFile(temp, serialize(updated), { flag: 'wx', mode: 0o600 })
    await rename(temp, path.join(directory, 'research.json'))
    await ui.click('document.querySelector(".task-card-refresh")')
    await ui.dom('atomic producer replacement refreshes same selected card', 'document.querySelector("[data-task-detail=research] .card-nodes")?.textContent.includes("交接完成 abc123")')
    await ui.dom('reordered nodes preserve expansion by ID or instance tuple', `(${firstNode}).querySelector('[data-task-field=resolved_inputs]').open && !(${otherNode}).querySelector('[data-task-field=handoff]').open && document.querySelector('.card-node-instance h4').textContent.includes('other-goal / verify')`)
    await ui.key('Escape', 'Escape', 53)
    await ui.dom('Escape closes details', '!document.querySelector(".task-card-detail")')
    await ui.click('document.querySelector(".task-card-toolbar input")')
    await renderer.text('Independent task')
    await ui.dom('combined filters show empty results', '!!document.querySelector(".task-cards-empty") && !document.querySelector("[data-task-card]")')
    await ui.click('document.querySelector(".task-card-caption .text-button")')
    await ui.dom('clear filters restores all four cards', 'document.querySelectorAll("[data-task-card]").length === 4')
    const setStatus = async value => ui.evaluate(`(() => { const select = document.querySelectorAll('.task-card-filter select')[1]; select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`)
    await setStatus('completed')
    await ui.dom('status filter shows completed cards', 'document.querySelectorAll("[data-task-card]").length === 2')
    await setStatus('')
    await ui.click('document.querySelector("[data-task-card=research]")')
    await ui.click('document.querySelector(".page-actions button")')
    await ui.dom('display pause disables task-card refresh', 'document.querySelector(".task-card-refresh").getAttribute("aria-disabled") === "true" && !!document.querySelector(".pause-note")')
    const extra = card('scheduled', 'New scheduled research', ['platform'], [])
    await writeFile(path.join(directory, 'scheduled.json'), JSON.stringify(extra), { flag: 'wx', mode: 0o600 })
    await ui.dom('paused catalog stays unchanged', 'document.querySelectorAll("[data-task-card]").length === 4')
    await ui.navigate('项目看板', 'Project board')
    await ui.navigate('任务卡', 'Task cards')
    await ui.dom('paused catalog and selection survive navigation', 'document.querySelectorAll("[data-task-card]").length === 4 && !!document.querySelector("[data-task-detail=research]")')
    await ui.click('document.querySelector(".page-actions button")')
    await ui.dom('resume reads new card', 'document.querySelectorAll("[data-task-card]").length === 5 && !!document.querySelector("[data-task-card=scheduled]")')
    const revised = { ...extra, title: 'Scheduled research updated' }
    await writeFile(temp, JSON.stringify(revised), { flag: 'wx', mode: 0o600 })
    await rename(temp, path.join(directory, 'scheduled.json'))
    await ui.dom('polling reads external changes without manual refresh', 'document.querySelector("[data-task-card=scheduled]")?.textContent.includes("Scheduled research updated")')
    await ui.key('Escape', 'Escape', 53)
    await ui.dom('selected card closes after navigation', '!document.querySelector(".task-card-detail")')
    // Delay one real IPC reply to make a refresh overlap deterministic. The
    // second refresh must read a newly published document before the poll interval.
    await ui.evaluate(`(() => {
      const api = window.taskCards;
      let release; const gate = new Promise(resolve => { release = resolve; });
      const state = { entered: false, ready: false, release() { window.taskCards = api; delete window.__ocHeldCardReply; release(); } };
      window.__ocHeldCardReply = state;
      window.taskCards = Object.freeze({ list: async () => {
        if (state.entered) return api.list();
        state.entered = true; const value = await api.list(); state.ready = true; await gate; return value;
      } });
      return true;
    })()`)
    try {
      const globalRefresh = 'document.querySelector(\'[aria-label="全局刷新"], [aria-label="Refresh all"]\')'
      await ui.click(globalRefresh)
      await ui.dom('genuine older read completed but delivery is held', 'window.__ocHeldCardReply?.ready === true')
      const latest = { ...revised, title: 'Scheduled research explicitly refreshed' }
      await writeFile(temp, JSON.stringify(latest), { flag: 'wx', mode: 0o600 })
      await rename(temp, path.join(directory, 'scheduled.json'))
      await ui.click(globalRefresh)
      await ui.evaluate('window.__ocHeldCardReply.release()')
      await ui.dom('explicit refresh rereads after held older response', 'document.querySelector("[data-task-card=scheduled]")?.textContent.includes("Scheduled research explicitly refreshed")', 3000)
    } finally {
      await ui.evaluate('window.__ocHeldCardReply?.release()')
    }
    await renderer.resize(1280, 860)
    return { cards: 5, widths: [1280, 880], sharedProjectCard: true, invalidFileVisible: true, handoffUpdated: true, pauseAndAutomaticRefresh: true }
  })
}

export async function exerciseSmoke({ main, renderer, manifest, record, capture, fault, scenario = 'all', feed, sparkle, scheduleStores }) {
  assert.ok(fault == null || fault === 'fixture' || fault === 'ipc', 'unknown smoke fault')
  const ui = controls({ main, renderer, record, capture })
  if (['all', 'project-board'].includes(scenario)) {
    await exerciseProjectBoard({ ui, renderer, capture, manifest })
    if (scenario === 'project-board') return {}
  }
  if (scenario === 'task-cards') {
    await exerciseTaskCards({ ui, renderer, capture })
    await ui.stage('task-cards-ipc-boundaries', async () => {
      const owner = (await ui.info()).windows.find(item => item.view === 'main').owner
      const failures = [await denied(renderer, 'task_cards_list', 0), await denied(renderer, 'task_cards_list', owner, { directory: '/tmp' })]
      failures.push(await denied(renderer, 'task_cards_list', owner, {}, JSON.stringify('00000000-0000-4000-8000-000000000000')))
      await main.host('ensure-tray')
      const tray = main.view('tray')
      const trayState = await ui.expect('tray receives its own committed owner', async () => {
        const value = (await ui.info()).windows.find(item => item.view === 'tray')
        return value?.committed ? value : false
      }, 20000)
      failures.push(await denied(tray, 'task_cards_list', trayState.owner))
      return { rejectedRequests: failures.length, failures }
    })
    return {}
  }
  if (scenario === 'all') {
    await exerciseTaskCards({ ui, renderer, capture })
    await ui.navigate('项目看板', 'Project board')
  }
  if (scenario === 'updates') {
    assert(sparkle && ['available', 'no-update', 'error'].includes(sparkle.expectedPhase), 'Expected Sparkle feed phase is required')
    await ui.navigate('设置', 'Settings')
    await ui.stage('sparkle-information-probe', async () => {
      const initial = await ui.evaluate('window.appUpdates.snapshot()')
      assert.equal(initial.probeOnly, true)
      assert.equal(initial.automaticChecks, false)
      assert.equal(initial.sessionInProgress, false)
      await ui.click('Array.from(document.querySelectorAll(".update-actions button")).find(button => ["检查更新", "Check for updates"].includes(button.textContent))')
      let snapshot
      await ui.expect('real Sparkle feed result reaches the React view', async () => {
        snapshot = await ui.evaluate('window.appUpdates.snapshot()')
        return snapshot.checkedAt !== initial.checkedAt && snapshot.phase === sparkle.expectedPhase && !snapshot.sessionInProgress
      }, 60000)
      assert.equal(snapshot.probeOnly, true)
      assert.equal(snapshot.automaticChecks, false)
      assert.equal(snapshot.canCheck, true)
      if (sparkle.expectedVersion) assert.equal(snapshot.availableVersion, sparkle.expectedVersion)
      if (sparkle.expectedPhase === 'error') {
        assert(snapshot.error?.length > 0)
        await ui.dom('update failure is visible', 'document.querySelector(".update-error")?.textContent.length > 0')
      } else assert.equal(snapshot.error, null)
      return { snapshot, nativeClicks: 1 }
    })
    if (sparkle.ltsVersion) await ui.stage('sparkle-lts-policy', async () => {
      await ui.evaluate(`(() => { const select = document.getElementById('update-policy'); select.value = 'lts'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`)
      await ui.dom('LTS preference reaches the native updater', `window.appUpdates.snapshot().then(s => s.policy === 'lts' && s.canCheck)`)
      await ui.click('Array.from(document.querySelectorAll(".update-actions button")).find(button => ["检查更新", "Check for updates"].includes(button.textContent))')
      await ui.dom('Sparkle selects the LTS item despite the newer regular item', `window.appUpdates.snapshot().then(s => s.phase === 'available' && s.availableVersion === ${JSON.stringify(sparkle.ltsVersion)} && !s.sessionInProgress)`, 60000)
      return { snapshot: await ui.evaluate('window.appUpdates.snapshot()') }
    })
    return {}
  }
  if (['all', 'schedules'].includes(scenario)) await exerciseScheduleDetails({ ui, renderer, manifest, capture })
  if (scenario === 'schedules') {
    if (scheduleStores) await exerciseScheduleManagement({ ui, renderer, stores: scheduleStores, capture })
    return {}
  }
  if (scenario === 'all') await exerciseBoundaries({ ui, main, renderer, record })
  const market = await exerciseMarketplace({ ui, main, renderer, feed, thorough: scenario === 'marketplace' || scenario === 'all' })
  if (scenario === 'marketplace') return market
  if (scenario === 'sidebar') return exerciseSidebar({ ui, main, renderer })
  if (scenario === 'all') {
    await exerciseSidebar({ ui, main, renderer })
    await ui.click('document.querySelector(".sidebar-toggle")')
    await ui.dom('restore sidebar for remaining scenarios', 'document.querySelector(".app-shell").dataset.sidebarCollapsed === "false"')
    await ui.expect('sidebar restoration saved', async () => (await ui.evaluate('window.desktopSettings.snapshot()')).settings.sidebarCollapsed === false)
  }
  let initial
  await ui.stage('sections-and-sources', async () => {
    await ui.dom('real desktop APIs and mounted DOM', `!!window.monitor && !!window.desktopSettings && !!${$('.app-shell')}`)
    await ui.info()
    record('document-presentation', await ui.evaluate(`({ hidden: document.hidden, visibilityState: document.visibilityState, displayLive: ${$('.app-shell')}?.dataset.displayLive })`))
    await ui.dom('headless presentation receives live data', `${$('.app-shell')}?.dataset.displayLive === 'true'`)
    initial = await ui.expect('all four real IPC sections contain fixture/system data', () => ui.evaluate(`window.monitor.snapshot().then(snapshot => {
      const failed = Object.entries(snapshot).filter(([,state]) => state.error).map(([section,state]) => [section,state.error]);
      if (failed.length) throw new Error(JSON.stringify(failed));
      if (!['agents','schedules','system','events'].every(section => snapshot[section].data && !snapshot[section].refreshing)) return false;
      const fixtureAgent = snapshot.agents.data.agents.find(agent => ${JSON.stringify(manifest.agentIds)}.includes(agent.id) && agent.kind === 'main');
      if (!fixtureAgent) return false;
      return {
        sections: Object.fromEntries(['agents','schedules','system','events'].map(section => [section, {error:snapshot[section].error, lastSuccessAt:snapshot[section].lastSuccessAt, sources:snapshot[section].data.sources.map(source => ({id:source.id,state:source.state}))}])),
        agent: fixtureAgent, fixtureAgent, agentCount: snapshot.agents.data.agents.length,
        fixtureAgentCount: snapshot.agents.data.agents.filter(agent => ${JSON.stringify(manifest.agentIds)}.includes(agent.id)).length,
        activeSubagentCount: snapshot.agents.data.activeSubagentCount,
        taskCount: snapshot.schedules.data.jobs.length,
        hermesIds: snapshot.schedules.data.jobs.filter(job => job.id.startsWith('hermes-job:')).map(job => job.id),
        cpuCores: snapshot.system.data.cpuCores, memoryTotal:snapshot.system.data.memoryTotal
      };
    })`), 35_000)
    for (const [section, value] of Object.entries(initial.sections)) {
      assert.equal(value.error, null, `${section} collection failed`)
      assert.ok(value.sources.length > 0, `${section} must expose sources`)
      assert.ok(value.lastSuccessAt, `${section} must have a completed successful collection`)
      assert.ok(value.sources.some(source => source.id !== 'collection-resources' && ['ok', 'empty', 'partial'].includes(source.state)), `${section} must expose an available collector source`)
    }
    assert.equal(initial.fixtureAgentCount, 32, 'All 32 live descriptor-backed fixture agents must be discovered')
    assert.equal(initial.activeSubagentCount, null, 'unknown active subagent count must remain null')
    assert.ok(initial.taskCount >= manifest.plistCount + manifest.hermesJobIds.length, 'Fixture jobs must coexist with real system launchd sources')
    assert.deepEqual([...initial.hermesIds].sort(), [...manifest.hermesJobIds].sort())
    assert.ok(initial.cpuCores > 0 && initial.memoryTotal > 0, 'system values must come from a successful real collection')
    await ui.navigate('项目看板', 'Project board')
    await ui.dom('project board preserves unknown active count', `${$('[data-board-subagents]')}?.textContent === '—'`)
    await ui.navigate('数据来源', 'Data sources')
    const sections = Object.keys(initial.sections)
    let sourceCount = 0
    for (const section of sections) {
      await ui.dom(`${section} sources rendered`, `${$(`[data-source-section="${section}"]`)}?.querySelectorAll('[data-source-id]').length > 0`)
      for (const source of initial.sections[section].sources) {
        await ui.dom(`${section}/${source.id} source row`, `!!${$(`[data-source-section="${section}"] [data-source-id=${JSON.stringify(source.id)}]`)}`)
        sourceCount++
      }
    }
    await ui.dom('real descriptor provenance is visible', `!!${$('[data-source-id="omp-ownership"]')}`)
    return { sections, sourceCount, evidence: { agents: 'real ps/lsof over 32 owned fixture sessions', schedules: 'fixture files and SQLite through production collectors', system: 'real Rust macOS collector' }, agents: initial.agentCount, fixtureAgents: initial.fixtureAgentCount, tasks: initial.taskCount, activeSubagents: null }
  })
  if (scenario === 'collectors') {
    await exerciseSourceRetry({ ui, renderer, manifest })
    return { collectors: initial }
  }
  if (scenario === 'events') {
    await exerciseEmptyEvents(ui)
    await appendInitialEvents(manifest)
    await renderer.evaluate('window.monitor.refresh("events")', 20_000)
    await exerciseEventScenarios({ ui, main, renderer, capture, manifest })
    return {}
  }
  if (scenario === 'notifications') {
    const notifications = await exerciseNotifications({ ui, main, renderer, manifest, capture })
    return { settings: { notifications } }
  }
  const topology = await exerciseTopology({ ui, renderer, record, agent: initial.fixtureAgent, overviewAgent: initial.agent, fixtureAgentIds: manifest.agentIds })
  if (scenario === 'topology') return topology

  await exerciseEmptyEvents(ui)


  await ui.stage('overview-task-and-unsupported-history', async () => {
    await ui.navigate('定时任务', 'Scheduled tasks')
    const row = $(`.schedule-panel [data-job-id=${JSON.stringify(manifest.hermesJobIds[0])}]`)
    const preview = await ui.dom('fixture schedule row is present', `(() => { const row = ${row}; return row && { id:row.dataset.jobId, name:row.querySelector('strong')?.textContent }; })()`)
    await ui.click(`${row}.querySelector('button')`)
    await ui.dom('scheduled tasks opens the exact task', `${$(DRAWER)}?.dataset.jobId === ${JSON.stringify(preview.id)} && ${$('.schedule-drawer-name')}?.textContent === ${JSON.stringify(preview.name)}`)
    await historyPage(ui, 1)
    await closeTask(ui, preview.id)
    const unsupportedId = await ui.evaluate(`${$('.schedule-panel [data-job-id^="launchd:"]')}?.dataset.jobId`)
    assert.ok(unsupportedId?.startsWith('launchd:'), 'fixture must expose launchd history limitations')
    await ui.click($(`.schedule-panel [data-job-id=${JSON.stringify(unsupportedId)}] button`))
    await ui.dom('unsupported task details identity', `${$(DRAWER)}?.dataset.jobId === ${JSON.stringify(unsupportedId)}`)
    await ui.dom('unsupported history is explicit, not an empty success', `(() => {
      const history = ${$('[data-schedule-history]')};
      return history?.getAttribute('aria-busy') === 'false' && /不提供逐次执行历史|does not provide per-run execution history/.test(history.textContent) && !history.querySelector('.schedule-history-list');
    })()`)
    const unavailable = await ui.evaluate(`window.monitor.scheduleHistory(${JSON.stringify(unsupportedId)},0)`)
    assert.equal(unavailable.source, 'unavailable')
    assert.deepEqual(unavailable.entries, [])
    assert.equal(unavailable.hasMore, false)
    await closeTask(ui, unsupportedId)
    return { overviewJobId: preview.id, unsupportedJobId: unsupportedId, source: unavailable.source, taskFocusRestored: true }
  })

  const hermesId = manifest.hermesJobIds[0]
  await ui.stage('hermes-history-pagination', async () => {
    await ui.click($('.schedule-toolbar input'))
    await renderer.text('Perf schedule 000')
    await ui.dom('Hermes fixture search resolves one task', `document.querySelectorAll('.schedule-panel tbody tr').length === 1 && !!${$(`.schedule-panel [data-job-id=${JSON.stringify(hermesId)}]`)}`)
    await ui.click($(`.schedule-panel [data-job-id=${JSON.stringify(hermesId)}] button`))
    await ui.dom('Hermes details identity', `${$(DRAWER)}?.dataset.jobId === ${JSON.stringify(hermesId)}`)
    const first = await historyPage(ui, 1)
    assert.equal(new Set(first).size, HISTORY_SIZE)
    assert.ok(first.every(id => /^perf-execution-\d{5}$/.test(id)), 'history must come from synthetic SQLite rows')
    await ui.click($('.schedule-history-pagination button:last-child'))
    const second = await historyPage(ui, 26)
    assert.equal(new Set([...first, ...second]).size, HISTORY_SIZE * 2, 'history pages must not overlap')
    assert.equal(await ui.evaluate(`document.activeElement === ${$('#schedule-history-title')}`), true, 'history pagination focus')
    await ui.click($('.schedule-history-pagination button:first-child'))
    assert.deepEqual(await historyPage(ui, 1), first, 'previous page must restore the same real history rows')
    return { jobId: hermesId, pageSize: HISTORY_SIZE, firstPage: [first[0], first.at(-1)], secondPage: [second[0], second.at(-1)] }
  })

  await ui.stage('history-cancellation-and-release', async () => {
    await closeTask(ui, hermesId)
    const before = historyResource(await ui.info())
    const release = await lockHistory(manifest)
    let failure, pending
    try {
      // Start the real request without occupying the driver's single request slot.
      // The page retains exactly one settled-or-pending promise until cleanup.
      pending = await renderer.evaluate(`(() => { if (window.__ocAcceptancePending) throw new Error('Pending request already exists'); window.__ocAcceptancePending = window.monitor.scheduleHistory(${JSON.stringify(hermesId)},0).then(() => ({resolved:true}), error => ({resolved:false,error:String(error)})); return true; })()`, RPC_MS)
      await ui.expect('real history subprocess admitted before cancellation', async () => historyResource(await ui.info()).current.commands === 1, 2_000)
      await ui.evaluate('window.monitor.cancelScheduleHistory().then(() => true)')
      const result = await renderer.evaluate('window.__ocAcceptancePending', RPC_MS)
      assert.equal(result.resolved, false, 'cancelled IPC history must reject')
      assert.match(result.error, /cancelled|取消|abort/i)
      await ui.expect('cancelled history releases every reserved resource', async () => {
        const source = historyResource(await ui.info())
        return source.cancelled > before.cancelled && usageKeys.every(key => source.current[key] === 0)
      }, 2_000)
      const afterBridge = historyResource(await ui.info())
      await ui.click($(`.schedule-panel [data-job-id=${JSON.stringify(hermesId)}] button`))
      await ui.expect('drawer starts a real history read', async () => historyResource(await ui.info()).current.commands === 1, 2_000)
      await closeTask(ui, hermesId)
      await ui.expect('closing the drawer cancels and drains history', async () => {
        const source = historyResource(await ui.info())
        return source.cancelled > afterBridge.cancelled && usageKeys.every(key => source.current[key] === 0)
      }, 2_000)
    } catch (error) { failure = error }
    finally {
      const cleanup = await Promise.allSettled([ui.evaluate('window.monitor.cancelScheduleHistory().then(() => true)'), release()])
      if (pending) {
        try { await renderer.evaluate('window.__ocAcceptancePending.then(() => {delete window.__ocAcceptancePending; return true;})', RPC_MS) }
        catch (error) { cleanup.push({ status: 'rejected', reason: error }) }
      }
      const errors = [failure, ...cleanup.filter(result => result.status === 'rejected').map(result => result.reason)].filter(Boolean)
      if (errors.length) throw new AggregateError(errors, 'History cancellation or SQLite lock cleanup failed')
    }
    await ui.click($(`.schedule-panel [data-job-id=${JSON.stringify(hermesId)}] button`))
    await historyPage(ui, 1)
    await closeTask(ui, hermesId)
    const after = historyResource(await ui.info())
    assert.ok(usageKeys.every(key => after.current[key] === 0), 'successful recovery history must release resources')
    return { cancellations: after.cancelled - before.cancelled, current: after.current, recovery: 'real SQLite read after lock release' }
  })

  await ui.stage('fixture-source-failure-and-recovery', async () => {
    await ui.navigate('数据来源', 'Data sources')
    const owned = await fixtureFile(manifest, 'jobsFile', 128 * 1024, true)
    let original, dirty = false, failure
    try {
      const previous = await ui.evaluate('window.monitor.snapshot().then(value => ({at:value.schedules.data.collectedAt,count:value.schedules.data.jobs.length}))')
      original = await owned.file.readFile()
      dirty = true
      await replaceContents(owned, Buffer.from('{"jobs": [invalid smoke fixture\n'))
      const refresh = await renderer.evaluate('window.monitor.refresh("schedules").then(() => ({rejected:false}), error => ({rejected:true,error:String(error)}))', 35_000)
      assert.equal(refresh.rejected, true, 'invalid schedule configuration must reject the refresh request')
      assert.match(refresh.error, /OC_SCHEDULE_CONFIGURATION/, 'refresh must retain its configuration failure code')
      const broken = await ui.evaluate(`window.monitor.snapshot().then(value => ({error:value.schedules.error, at:value.schedules.data.collectedAt, count:value.schedules.data.jobs.length, agents:value.agents.data.agents.map(agent => agent.id), system:!!value.system.data}))`)
      assert.match(broken.error, /Hermes/, 'malformed metadata must expose its section collection error')
      assert.equal(broken.at, previous.at, 'configuration failure must retain the last complete snapshot')
      assert.equal(broken.count, previous.count, 'configuration failure must not replace known tasks with a partial list')
      await ui.dom('broken fixture reports its retained snapshot error', `${$(`${SCHEDULES} .source-section-error[role="alert"]`)}?.textContent.includes('Hermes')`)
      assert.deepEqual(broken.agents.filter(id => manifest.agentIds.includes(id)).sort(), [...manifest.agentIds].sort(), 'fixture failure must not stop real Agent collection')
      assert.equal(broken.system, true, 'fixture failure must not remove system data')
      record('fixture-error-observed', { status: 'observed', source: 'hermes-cron', error: broken.error, retainedTasks: broken.count, synthetic: true })
      await ui.evaluate(`${$(`${SCHEDULES} .source-section-error`)}.scrollIntoView({block:'center',behavior:'instant'})`)
      await capture('fixture-source-error')
      if (fault !== 'fixture') {
        await replaceContents(owned, original)
        dirty = false
      }
      await ui.click($(`${SCHEDULES} .source-section-error button`))
      await ui.dom('critical fixture recovery: section error must clear', `!${$(`${SCHEDULES} .source-section-error`)}`, 20_000)
      const restored = await ui.evaluate(`window.monitor.snapshot().then(value => ({error:value.schedules.error, source:value.schedules.data.sources.find(source => source.id === 'hermes-cron').state, count:value.schedules.data.jobs.filter(job => job.id.startsWith('hermes-job:')).length}))`)
      assert.equal(restored.error, null)
      assert.equal(restored.source, 'ok')
      assert.equal(restored.count, manifest.hermesJobIds.length)
      return { source: 'hermes-cron', state: restored.source, recoveredTasks: restored.count }
    } catch (error) { failure = error; throw error }
    finally {
      const errors = []
      if (dirty && original) {
        try { await replaceContents(owned, original) }
        catch (error) { errors.push(error) }
      }
      try { await owned.file.close() }
      catch (error) { errors.push(error) }
      if (errors.length) throw new AggregateError([failure, ...errors].filter(Boolean), 'Fixture restore/close failed')
    }
  })

  await ui.stage('ipc-command-rejection-and-recovery', async () => {
    await ui.navigate('项目看板', 'Project board')
    let failure
    try {
      await main.host('fault-command', { targetCommand: 'monitor_snapshot', enabled: true })
      const rejected = await ui.evaluate('window.monitor.snapshot().then(() => ({rejected:false}), error => ({rejected:true,error:String(error)}))')
      assert.equal(rejected.rejected, true, 'the faulted native snapshot request must reject')
      assert.match(rejected.error, /OC_ACCEPTANCE_REJECTION/)
      await ui.navigate('数据来源', 'Data sources')
      await ui.dom('real snapshot IPC error reaches the source UI', `Array.from(document.querySelectorAll('.error-notice[role="alert"]')).some(element => element.textContent.includes('OC_ACCEPTANCE_REJECTION'))`)
      record('ipc-error-observed', { status: 'observed', channel: 'monitor_snapshot', error: rejected.error.slice(0, 512) })
      await capture('ipc-rejected')
      if (fault !== 'ipc') await main.host('fault-command', { targetCommand: 'monitor_snapshot', enabled: false })
      await ui.click(`Array.from(document.querySelectorAll('.error-notice')).find(element => element.textContent.includes('OC_ACCEPTANCE_REJECTION')).querySelector('button')`)
      await ui.dom('critical IPC recovery: source error must clear', `!Array.from(document.querySelectorAll('.error-notice')).some(element => element.textContent.includes('OC_ACCEPTANCE_REJECTION'))`)
      const recovered = await ui.evaluate('window.monitor.snapshot().then(value => ["agents","schedules","system"].every(section => !!value[section].data))')
      assert.equal(recovered, true, 'restored handler must return the actual three-section snapshot')
      return { channel: 'monitor_snapshot', rejectedDuringFault: true, recovered: true }
    } catch (error) { failure = error; throw error }
    finally {
      try { await main.host('fault-command', { targetCommand: 'monitor_snapshot', enabled: false }) }
      catch (error) { throw new AggregateError([failure, error].filter(Boolean), 'Snapshot IPC handler restoration failed') }
    }
  })

  await ui.stage('events-deduplication-and-plugin-restart', async () => {
    await ui.navigate('数据来源', 'Data sources')
    const before = await ui.evaluate('window.monitor.events({sourceId:"hermes-events"})')
    assert.deepEqual(before.entries, [], 'the initial execution history must only establish a baseline')
    await appendInitialEvents(manifest)
    const started = performance.now()
    for (let sample = 0; sample < 100; sample++) {
      const sampleStarted = performance.now()
      record('events-deduplication-sample', { sample, phase: 'refresh-started' })
      await renderer.evaluate('window.monitor.refresh("events")', 20_000)
      const refreshedAt = performance.now()
      record('events-deduplication-sample', { sample, phase: 'snapshot-started', refreshMs: refreshedAt - sampleStarted })
      const error = await ui.evaluate('window.monitor.snapshot().then(value => value.events.error)')
      assert.equal(error, null, `event sample ${sample} failed`)
      record('events-deduplication-sample', { sample, phase: 'passed', snapshotMs: performance.now() - refreshedAt })
    }
    const page = await ui.evaluate('window.monitor.events({sourceId:"hermes-events"})')
    assert.deepEqual(page.entries.map(event => event.type).sort(), ['delivery-failed', 'execution-failed', 'execution-failed'])
    assert.equal(new Set(page.entries.map(event => event.id)).size, 3)
    assert.ok(page.entries.every(event => event.target?.kind === 'schedule' && event.target.id === manifest.hermesJobIds[0]))
    await ui.click($('[data-source-section="events"] [role="switch"]'))
    await ui.dom('event plugin is disabled', `${$('[data-source-section="events"] [role="switch"]')}?.getAttribute('aria-checked') === 'false'`)
    const disabled = await ui.evaluate('window.monitor.events().then(() => false, () => true)')
    assert.equal(disabled, true, 'disabled event plugin must reject new queries')
    const info = await ui.info()
    const events = info.resources.sources.find(source => source.source === 'events')
    assert.ok(events, 'real event resource accounting must exist')
    for (const key of usageKeys) assert.equal(events.current[key], 0, 'disabled event plugin must drain its resources')
    await ui.click($('[data-source-section="events"] [role="switch"]'))
    await ui.dom('event plugin is enabled', `${$('[data-source-section="events"] [role="switch"]')}?.getAttribute('aria-checked') === 'true'`)
    await renderer.evaluate('window.monitor.refresh("events")', 20_000)
    const restarted = await ui.evaluate('window.monitor.events({sourceId:"hermes-events"})')
    assert.deepEqual(restarted.entries.map(event => event.id), page.entries.map(event => event.id), 'new plugin instance must restore durable deduplication')
    assert.ok(restarted.retention.diskBytes <= 20 * 1024 * 1024)
    await ui.dom('event range is actually rendered', `${$('[data-source-section="events"]')}?.textContent.includes('10000')`)
    return { samples: 100, durationMs: performance.now() - started, types: page.entries.map(event => event.type), retention: restarted.retention, coverage: restarted.coverage }
  })

  await exerciseEventScenarios({ ui, main, renderer, capture, manifest })
  const notifications = await exerciseNotifications({ ui, main, renderer, manifest, capture })

  const settings = { appearance: 'dark', darkTheme: 'nord', notifications }
  await ui.stage('theme-ui-save', async () => {
    await ui.navigate('设置', 'Settings')
    await ui.click($('input[type="radio"][name="appearance"][value="dark"]'))
    await ui.dom('dark appearance saved by real settings IPC', `${$('.settings-list')}?.getAttribute('aria-busy') === 'false' && document.documentElement.dataset.theme === 'dark'`)
    await ui.click($('input[type="radio"][name="darkTheme"][value="nord"]'))
    await ui.dom('Nord theme save settled', `${$('.settings-list')}?.getAttribute('aria-busy') === 'false' && ${$('input[name="darkTheme"][value="nord"]')}?.checked === true`)
    await ui.key('Escape', 'Escape', 27)
    await ui.navigate('项目看板', 'Project board')
    const saved = await ui.evaluate('window.desktopSettings.snapshot()')
    for (const [key, value] of Object.entries(settings)) assert.deepEqual(saved.settings[key], value, `${key} must be genuinely saved, not previewed`)
    assert.equal(saved.resolvedTheme, 'dark')
    assert.equal(await ui.evaluate('document.documentElement.dataset.palette'), 'nord')
    await ui.info()
    return { settings, persistence: 'UI radio -> real Tauri settings IPC; runner compares actual settings.json and restarts' }
  })
  return { settings }
}

export async function verifyRestart({ main, renderer, savedSettings, record, capture, scenario = 'all' }) {
  const ui = controls({ main, renderer, record, capture })
  if (scenario === 'sidebar') return verifySidebarRestart({ ui, savedSettings })
  if (scenario === 'marketplace') return verifyMarketplaceRestart(ui)
  if (scenario === 'notifications') {
    await ui.stage('restart-notification-settings', async () => {
      await ui.dom('restarted real renderer is ready', `!!window.desktopSettings && !!${$('.app-shell')}`)
      await ui.info()
      const snapshot = await ui.evaluate('window.desktopSettings.snapshot()')
      assert.deepEqual(snapshot.settings.notifications, savedSettings.notifications)
      assert.equal(snapshot.notifications.phase, 'off')
      await ui.navigate('设置', 'Settings')
      await ui.dom('notification preferences are rendered after restart', `${$('#setting-notifications [role="switch"]')}?.getAttribute('aria-checked') === 'false' && ${$('#setting-notifications .notification-status')}?.dataset.phase === 'off'`)
      return { notifications: snapshot.settings.notifications, nativeNotificationAcceptance: false }
    })
    return
  }
  if (scenario === 'topology') {
    await ui.stage('restart-galaxy-and-theme', async () => {
      await ui.dom('restarted real renderer is ready', `!!window.desktopSettings && !!${$('.app-shell')}`)
      await ui.info()
      const snapshot = await ui.evaluate('window.desktopSettings.snapshot()')
      assert.equal(snapshot.settings.appearance, savedSettings.appearance)
      assert.equal(snapshot.resolvedTheme, 'dark')
      await ui.navigate('协作拓扑', 'Agent topology')
      await ui.dom('restart opens the galaxy with the saved appearance', `!!${$('.topology-3d-webgl')} && !${$('.topology-3d-message')} && document.documentElement.dataset.theme === 'dark'`)
      return { appearance: snapshot.settings.appearance, topology: '3D', nativeWindowAcceptance: false }
    })
    return
  }
  await ui.stage('restart-settings-persistence', async () => {
    assert.ok(savedSettings && savedSettings.appearance === 'dark' && savedSettings.darkTheme === 'nord', 'restart must receive the actual saved first-process settings')
    await ui.dom('restarted real renderer is ready', `!!window.desktopSettings && !!${$('.app-shell')}`)
    await ui.info()
    const snapshot = await ui.evaluate('window.desktopSettings.snapshot()')
    assert.equal(snapshot.settings.appearance, savedSettings.appearance)
    assert.equal(snapshot.settings.darkTheme, savedSettings.darkTheme)
    assert.deepEqual(snapshot.settings.notifications, savedSettings.notifications)
    assert.equal(snapshot.resolvedTheme, 'dark')
    await ui.dom('saved theme applied without a preview', `document.documentElement.dataset.theme === 'dark' && document.documentElement.dataset.palette === 'nord'`)
    await ui.navigate('设置', 'Settings')
    await ui.dom('saved radio choices restored on restart', `${$('input[name="appearance"][value="dark"]')}?.checked === true && ${$('input[name="darkTheme"][value="nord"]')}?.checked === true`)
    return { settings: { appearance: snapshot.settings.appearance, darkTheme: snapshot.settings.darkTheme }, persistence: 'new owned process reopens the identical profile and installed plugin files', nativeWindowAcceptance: false }
  })
  if (scenario === 'all') await verifyMarketplaceRestart(ui)
}

async function denied(renderer, command, owner, args = {}, keyExpression = 'window.__OC_DESKTOP_DOCUMENT__') {
  const outcome = await renderer.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, {owner:${JSON.stringify(owner)},args:${JSON.stringify(args)}}, {headers:{'X-OC-Document':${keyExpression}}}).then(() => ({rejected:false}), error => ({rejected:true,error:JSON.stringify(error)}))`)
  assert.equal(outcome.rejected, true, `Unauthorized ${command} was accepted`)
  assert(outcome.error?.length, 'Rejection must contain diagnostic evidence')
  return outcome
}

async function exerciseBoundaries({ ui, main, renderer, record }) {
  await ui.stage('ipc-owner-document-and-argument-boundaries', async () => {
    const initial = await ui.expect('main document commits and subscribes', async () => {
      const value = (await ui.info()).windows.find(item => item.view === 'main')
      return value?.committed && value.subscribed.monitor ? value : false
    })
    const descriptor = await renderer.evaluate('(() => {const d=Object.getOwnPropertyDescriptor(window,"__OC_DESKTOP_DOCUMENT__"); return {readonly:!d.writable,permanent:!d.configurable,key:d.value};})()')
    assert.equal(descriptor.readonly, true); assert.equal(descriptor.permanent, true)
    assert.match(descriptor.key, /^[a-f0-9-]{36}$/)
    const failures = []
    failures.push(await denied(renderer, 'monitor_snapshot', 0))
    failures.push(await denied(renderer, 'monitor_snapshot', initial.owner, {}, JSON.stringify('00000000-0000-4000-8000-000000000000')))
    failures.push(await denied(renderer, 'task_cards_list', 0))
    failures.push(await denied(renderer, 'task_cards_list', initial.owner, {}, JSON.stringify('00000000-0000-4000-8000-000000000000')))
    failures.push(await denied(renderer, 'task_cards_list', initial.owner, { directory: '/tmp' }))
    const cards = await renderer.evaluate(`window.__TAURI_INTERNALS__.invoke('task_cards_list', {owner:${initial.owner},args:{}}, {headers:{'X-OC-Document':window.__OC_DESKTOP_DOCUMENT__}})`)
    assert.match(cards.directory, /\/task-cards$/)
    assert(Array.isArray(cards.cards))
    assert(Array.isArray(cards.issues))
    assert.equal(typeof cards.truncated, 'boolean')
    failures.push(await denied(renderer, 'settings_update', initial.owner, { impossibleSetting: true }))
    failures.push(await denied(renderer, 'settings_update', initial.owner, { oversized: 'x'.repeat(128 * 1024 + 1) }))
    const accessibility = await renderer.evaluate('window.desktopSettings.accessibilityState()')
    assert.equal(accessibility.availability, 'headless')
    assert.equal(accessibility.status, 'unknown')
    for (const target of ['accessibility', 'notifications']) {
      const outcome = await denied(renderer, 'settings_open_permission_settings', initial.owner, { target })
      assert.match(outcome.error, /OC_HEADLESS/)
      failures.push(outcome)
    }
    failures.push(await denied(renderer, 'settings_open_permission_settings', initial.owner, { target: 'invalid' }))
    const unknown = await renderer.evaluate('window.__TAURI_INTERNALS__.invoke("oc_unlisted_acceptance_command",{}).then(()=>false,()=>true)')
    assert.equal(unknown, true)
    const owners = [initial.owner]
    for (let index = 0; index < 3; index++) {
      const old = owners.at(-1)
      assert.deepEqual(await renderer.evaluate('window.__ocSmokeRendererErrors'), { entries: [], dropped: 0 }, 'Renderer error before document reload')
      await renderer.reload()
      const next = await ui.expect('reload revokes owner and completes a fresh handshake', async () => {
        const value = (await main.host('info')).windows.find(item => item.view === 'main')
        return value?.committed && value.subscribed.monitor && value.owner !== old ? value : false
      }, 20000)
      owners.push(next.owner)
      failures.push(await denied(renderer, 'monitor_snapshot', old))
      failures.push(await denied(renderer, 'task_cards_list', old))
      assert((await renderer.evaluate('window.monitor.snapshot()')).agents)
      assert.deepEqual(await renderer.evaluate('window.__ocSmokeRendererErrors'), { entries: [], dropped: 0 }, 'Reloaded document error observation is unavailable or captured a renderer exception')
    }
    assert.equal(new Set(owners).size, owners.length)
    await main.host('ensure-tray')
    const tray = main.view('tray')
    const trayState = await ui.expect('tray has its own committed owner', async () => {
      const value = (await main.host('info')).windows.find(item => item.view === 'tray')
      return value?.committed ? value : false
    }, 20000)
    assert.notEqual(trayState.owner, owners.at(-1))
    failures.push(await denied(tray, 'monitor_snapshot', owners.at(-1)))
    failures.push(await denied(tray, 'settings_update', trayState.owner, { patch: { appearance: 'dark' } }))
    failures.push(await denied(tray, 'settings_accessibility_state', trayState.owner))
    failures.push(await denied(tray, 'task_cards_list', trayState.owner))
    failures.push(await denied(tray, 'settings_open_permission_settings', trayState.owner, { target: 'accessibility' }))
    failures.push(await denied(renderer, 'recovery_snapshot', owners.at(-1)))
    for (const view of [renderer, tray]) {
      const native = await view.inspect()
      assert.equal(native.visible, false); assert.equal(native.key, false); assert.equal(native.appActive, false); assert.equal(native.activationPolicy, 2)
    }
    return { owners, trayOwner: trayState.owner, rejectedRequests: failures.length, failures }
  })
  await ui.stage('ipc-duplicate-callback-subscriptions', async () => {
    const appearance = (await renderer.evaluate('window.desktopSettings.snapshot()')).settings.appearance
    const changed = appearance === 'dark' ? 'light' : 'dark'
    await renderer.evaluate(`(() => {
      if (window.__ocSmokeDuplicateSubscription) throw new Error('Subscription check already active');
      const state = { count: 0, expected: ${JSON.stringify(changed)} };
      const listener = snapshot => { if (snapshot.settings.appearance === state.expected) state.count++; };
      state.first = window.desktopSettings.subscribe(listener); state.second = window.desktopSettings.subscribe(listener);
      window.__ocSmokeDuplicateSubscription = state; return true;
    })()`)
    try {
      await renderer.evaluate(`window.desktopSettings.update({appearance:${JSON.stringify(changed)}})`)
      await ui.dom('both registrations receive a real settings change', 'window.__ocSmokeDuplicateSubscription.count >= 2')
      await renderer.evaluate(`(() => { const state=window.__ocSmokeDuplicateSubscription; state.first(); state.first(); state.count=0; state.expected=${JSON.stringify(appearance)}; return true; })()`)
      await renderer.evaluate(`window.desktopSettings.update({appearance:${JSON.stringify(appearance)}})`)
      await ui.dom('unsubscribing one registration preserves the other', 'window.__ocSmokeDuplicateSubscription.count >= 1')
      await renderer.evaluate(`(() => { const state=window.__ocSmokeDuplicateSubscription; state.second(); state.count=0; state.expected=${JSON.stringify(changed)}; return true; })()`)
      await renderer.evaluate(`window.desktopSettings.update({appearance:${JSON.stringify(changed)}})`)
      await ui.expect('settings event is delivered and acknowledged after both unsubscribe', async () => {
        const state = (await main.host('info')).windows.find(item => item.view === 'main').push
        return state.inFlight === 0 && state.pending === 0
      })
      assert.equal(await renderer.evaluate('window.__ocSmokeDuplicateSubscription.count'), 0)
    } finally {
      await renderer.evaluate('(() => { const state=window.__ocSmokeDuplicateSubscription; state.first(); state.second(); delete window.__ocSmokeDuplicateSubscription; return true; })()')
      await renderer.evaluate(`window.desktopSettings.update({appearance:${JSON.stringify(appearance)}})`)
    }
    return { sameCallback: true, remainingRegistrationReceivesChanges: true, callbacksAfterBothUnsubscribe: 0 }
  })
  await ui.stage('ipc-slow-consumer-coalesces-and-drains', async () => {
    const appearance = (await renderer.evaluate('window.desktopSettings.snapshot()')).settings.appearance
    let failure, held = false, peakPending = 0, peakBytes = 0
    try {
      await renderer.evaluate(`(() => {
        if (!window.__ocSmokeAck) throw new Error('Smoke ACK control is unavailable');
        window.__ocSmokeAck.hold();
        return true;
      })()`)
      held = true
      for (let index = 0; index < 16; index++) {
        await renderer.evaluate(`window.desktopSettings.update({appearance:${JSON.stringify(index % 2 ? 'light' : 'dark')}})`)
        const state = (await main.host('info')).windows.find(item => item.view === 'main').push
        assert(state.inFlight <= 1 && state.pending <= 13 && state.bytes <= 16 * 1024 * 1024)
        peakPending = Math.max(peakPending, state.pending); peakBytes = Math.max(peakBytes, state.bytes)
      }
      assert(peakPending > 0, 'Repeated real pushes must wait behind the withheld acknowledgement')
      assert((await renderer.evaluate('window.monitor.snapshot()')).agents, 'Independent IPC remains responsive under push backpressure')
      const acknowledgement = await renderer.evaluate('window.__ocSmokeAck.state()')
      assert.equal(acknowledgement.pending, 1, 'One real acknowledgement must be withheld')
      assert.equal(acknowledgement.duplicate, 0)
    } catch (error) { failure = error; throw error }
    finally {
      const cleanup = []
      if (held) {
        try {
          await renderer.evaluate('window.__ocSmokeAck.release().then(() => true)')
        } catch (error) { cleanup.push(error) }
      }
      try { await renderer.evaluate(`window.desktopSettings.update({appearance:${JSON.stringify(appearance)}})`) } catch (error) { cleanup.push(error) }
      if (cleanup.length) throw new AggregateError([failure,...cleanup].filter(Boolean), 'Ack/appearance restoration failed')
    }
    await ui.expect('real acknowledgement drains coalesced push messages', async () => {
      const state = (await main.host('info')).windows.find(item => item.view === 'main').push
      return state.inFlight === 0 && state.pending === 0 && state.bytes === 0
    })
    const restored = await renderer.evaluate('window.desktopSettings.snapshot()')
    assert.equal(restored.settings.appearance, appearance, 'Appearance must be restored after ACK release')
    const acknowledgement = await renderer.evaluate('window.__ocSmokeAck.state()')
    assert.equal(acknowledgement.held, false)
    assert.equal(acknowledgement.pending, 0)
    assert.equal(acknowledgement.releasing, false)
    assert.equal(acknowledgement.duplicate, 0)
    return { withheldAcks: 1, actualSettingsUpdates: 16, peakPending, peakBytes, pendingLimit: 13, bytesLimit: 16 * 1024 * 1024 }
  })
  await ui.stage('navigation-frame-popup-and-download-boundaries', async () => {
    // Persist each action before awaiting WK: a timed-out driver socket cannot
    // supply renderer diagnostics afterward. Only this fixed sequence is logged.
    async function checkpoint(step, action) {
      const started = performance.now()
      record('navigation-boundary-checkpoint', { step, status: 'started' })
      try {
        const value = await action()
        record('navigation-boundary-checkpoint', { step, status: 'completed', elapsedMs: performance.now() - started, value })
        return value
      } catch (error) {
        record('navigation-boundary-checkpoint', { step, status: 'failed', elapsedMs: performance.now() - started, error: failureEvidence(error) })
        throw error
      }
    }
    const before = await checkpoint('initial-main-url', () => renderer.evaluate('location.href'))
    const blockedFrame = await checkpoint('iframe-csp-rejection', () => renderer.evaluate(`new Promise((resolve,reject) => {
      const frame=document.createElement('iframe'); let timer;
      const cleanup=()=>{clearTimeout(timer);document.removeEventListener('securitypolicyviolation',observed);frame.remove();};
      const observed=event=>{if(event.effectiveDirective==='frame-src'){cleanup();resolve({directive:event.effectiveDirective,blocked:event.blockedURI});}};
      document.addEventListener('securitypolicyviolation',observed);
      timer=setTimeout(()=>{cleanup();reject(new Error('No CSP frame rejection observed'));},3000);
      frame.src=location.href;document.body.append(frame);
    })`))
    assert.equal(blockedFrame.directive, 'frame-src')
    await checkpoint('main-navigation-request', () => renderer.evaluate('(() => {location.assign("https://invalid.example/oc-acceptance-denied");return true;})()'))
    await checkpoint('main-navigation-two-animation-frames', () => ui.frames())
    assert.equal(await checkpoint('main-url-after-navigation', () => renderer.evaluate('location.href')), before)
    const windowsBefore = await checkpoint('window-count-before-popup', async () => (await ui.info()).windows.length)
    await checkpoint('popup-request', () => renderer.evaluate('(() => {window.open("https://invalid.example/oc-acceptance-popup", "_blank");return true;})()'))
    await checkpoint('download-request', () => renderer.evaluate('(() => {const a=document.createElement("a");a.href="data:text/plain,oc-acceptance-denied";a.download="oc-acceptance-denied.txt";a.click();return true;})()'))
    await checkpoint('popup-download-two-animation-frames', () => ui.frames())
    assert.equal(await checkpoint('window-count-after-popup-download', async () => (await ui.info()).windows.length), windowsBefore)
    assert.equal(await checkpoint('main-url-after-popup-download', () => renderer.evaluate('location.href')), before)
    return { blockedFrame, unchangedMainUrl: before, windowCount: windowsBefore, visibleWindowAcceptance: false }
  })
}

export async function exerciseRecovery({ driver, profile, bytes, capture }) {
  const recovery = driver.view('recovery')
  const snapshot = await recovery.evaluate('window.startupRecovery.snapshot()')
  assert.equal(snapshot.failure.reason, 'invalid-json')
  assert.equal(snapshot.failure.filePath, path.join(profile, 'settings.json'))
  assert.equal(await recovery.evaluate('Boolean(window.monitor || window.desktopSettings || window.pluginMarketplace || window.appUpdates)'), false)
  await denied(recovery, 'monitor_snapshot', 0)
  const stillBroken = await recovery.evaluate('window.startupRecovery.retry()')
  assert.equal(stillBroken.ready, false)
  await capture('invalid-settings', 'recovery')
  assert.equal(path.basename(profile), 'profile')
  assert.equal(path.basename(path.dirname(path.dirname(profile))), '.dev-instances')
  const file = await open(path.join(profile, 'settings.json'), constants.O_RDWR | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    assert(stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && stat.size < 65536)
    await replaceContents({ file, stat, path: path.join(profile, 'settings.json') }, bytes)
  } finally { await file.close() }
  // A real native click starts retry; completion closes this very WKWebView.
  const point = await recovery.evaluate('(() => {const r=document.querySelector(".startup-recovery-actions .primary").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()')
  await recovery.clickAt(point.x, point.y)
  await until(async () => {
    const info = await driver.host('info')
    return info.windows.some(item => item.view === 'main' && item.committed) && info.windows.every(item => item.view !== 'recovery')
  }, { timeout: 20000 })
  await assert.rejects(recovery.inspect(), /window|窗口|live/i)
  const main = driver.view('main')
  const native = await main.inspect()
  assert.equal(native.visible, false); assert.equal(native.key, false); assert.equal(native.appActive, false)
  const savedSettings = JSON.parse(bytes.toString('utf8'))
  assert.deepEqual(await boundedFile(path.join(profile, 'settings.json'), 65536), bytes, 'Recovery must retain the stored Dock and sleep preferences')
  // The public snapshot exposes native runtime switches; headless mode keeps both off.
  assert.deepEqual((await main.evaluate('window.desktopSettings.snapshot()')).settings, { ...savedSettings, showDock: false, preventSleep: false })
  await capture('recovered-main')
}
