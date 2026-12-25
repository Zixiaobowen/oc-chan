import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rustSuites, selectTests, suites } from '../ci-tests.mjs'
import { requireThat } from './contracts.mjs'

const runner = fileURLToPath(new URL('./ci-runner.mjs', import.meta.url))
const logLimit = 256 * 1024
export const hiddenScenarios = Object.freeze({ 'tern-hidden': 'topology', 'collectors-hidden': 'collectors', 'events-hidden': 'events', 'project-board-hidden': 'project-board', 'task-cards-hidden': 'task-cards' })
const jsTests = new Set(Object.values(suites).flat())
const deadlines = { 'ci-js': 11 * 60_000, 'ci-js-targeted': 11 * 60_000, 'ci-rust': 30 * 60_000, 'tern-hidden': 21 * 60_000,
  'collectors-hidden': 21 * 60_000, 'events-hidden': 21 * 60_000, 'project-board-hidden': 21 * 60_000, 'task-cards-hidden': 21 * 60_000, 'local-app-gate': 30_000 }
export const isExecutable = check => Object.hasOwn(deadlines, check)
export const isImplementationCheck = check => ['ci-js', 'ci-rust', 'local-app-gate'].includes(check)

const localCheckProfile = `
(version 1)
(allow default)
(deny network*)
(allow network* (local unix-socket (subpath (param "RUNTIME"))) (remote unix-socket (subpath (param "RUNTIME"))))
(deny file-write* (require-all (require-not (subpath (param "RUNTIME"))) (require-not (literal "/dev/null"))))
(deny appleevent-send)
`

export function checkInvocation(command, output, isolated) {
  if (!isolated) return [process.execPath, ...command]
  return ['/usr/bin/sandbox-exec', '-D', `RUNTIME=${path.join(output, 'runtime')}`, '-p', localCheckProfile, process.execPath, ...command]
}

export function checkCommand(root, check, output, scope) {
  switch (check) {
    case 'ci-js':
    case 'ci-js-targeted': return [runner, 'ci-js', ...scope]
    case 'ci-rust': return [runner, check, ...scope]
    case 'tern-hidden':
    case 'collectors-hidden':
    case 'events-hidden':
    case 'project-board-hidden':
    case 'task-cards-hidden': return [path.join(root, 'scripts/smoke-renderer.mjs'), '--scenario', hiddenScenarios[check], '--out', path.join(output, 'renderer')]
    case 'local-app-gate': return [path.join(root, 'scripts/check-local-apps.mjs')]
  }
}

export function checkScope(plan, check, fullReason, requirement) {
  if (check === 'ci-js-targeted') {
    const criteria = requirement.criteria.filter(criterion => criterion.checks.some(entry => entry.id === check))
    const selected = new Set()
    for (const criterion of criteria) {
      const tests = criterion.paths.filter(file => jsTests.has(file))
      requireThat(tests.length > 0, `Criterion ${criterion.id} must declare a mapped JS test path for ${check}`, 'GRAPH_CHECK_EMPTY')
      for (const file of tests) selected.add(file)
    }
    requireThat(selected.size > 0, `${check} has an empty declared scope`, 'GRAPH_CHECK_EMPTY')
    requireThat(selected.size < jsTests.size, `${check} covers the full suite; use ci-js with a full-suite reason`, 'GRAPH_FULL_CHECK')
    return [...selected].sort()
  }
  if (check !== 'ci-js' && check !== 'ci-rust') return
  const scope = check === 'ci-js' ? plan.ci.tests : plan.ci.rust
  const full = selectTests([], 'Full CI scope')
  const valid = check === 'ci-js' ? jsTests : new Set(Object.keys(rustSuites))
  const fullScope = check === 'ci-js' ? full.tests : full.rust
  requireThat(scope.length > 0, `${check} has an empty planned scope`, 'GRAPH_CHECK_EMPTY')
  requireThat(scope.every(entry => valid.has(entry)), `${check} includes an unsupported CI entry`, 'GRAPH_STORE_INVALID')
  requireThat(!fullScope.every(entry => scope.includes(entry)) || fullReason, `${check} covers the full suite; supply --allow-full with a reason`, 'GRAPH_FULL_CHECK')
  return scope
}

function collect(stream, onError) {
  const buffer = Buffer.allocUnsafe(logLimit)
  let kept = 0, seen = 0
  stream.on('data', chunk => {
    seen += chunk.length
    const count = Math.min(chunk.length, logLimit - kept)
    kept += chunk.copy(buffer, kept, 0, count)
  })
  stream.on('error', onError)
  return (output, name) => {
    writeFileSync(path.join(output, `${name}.log`), buffer.subarray(0, kept), { flag: 'wx', mode: 0o600 })
    return { bytes: seen, kept, truncated: seen > kept }
  }
}

function processGroupExists(pid) {
  if (!pid) return false
  try { process.kill(-pid, 0); return true } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

export async function runCheck(root, check, invocation, output, fullReason, isolated) {
  const startedAt = new Date().toISOString()
  const env = { GIT_OPTIONAL_LOCKS: '0' }
  if (isolated) {
    const runtime = path.join(output, 'runtime')
    mkdirSync(runtime, { mode: 0o700 })
    for (const key of ['PATH', 'HOME', 'RUSTUP_HOME', 'DEVELOPER_DIR', 'LANG', 'LC_ALL']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    Object.assign(env, { TMPDIR: runtime, CARGO_TARGET_DIR: path.join(runtime, 'target'), CARGO_NET_OFFLINE: 'true',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' })
  } else {
    Object.assign(env, process.env, { GIT_OPTIONAL_LOCKS: '0' })
    if (check === 'ci-js' || check === 'ci-js-targeted') delete env.NODE_TEST_CONTEXT
    for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[key]
  }
  const [command, ...args] = invocation
  const child = spawn(command, args, { cwd: root, env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
  let error, interruption, forced = false, close, deadline, grace, drain
  const note = failure => { error ??= failure.message.slice(0, 4096) }
  const stdout = collect(child.stdout, note), stderr = collect(child.stderr, note)
  try {
    await new Promise(resolve => {
      function groupAlive() {
        try { return processGroupExists(child.pid) } catch (failure) { note(failure); return true }
      }
      function finish() {
        clearTimeout(deadline); clearTimeout(grace); clearTimeout(drain)
        for (const [signal, handler] of handlers) process.off(signal, handler)
        resolve()
      }
      function stop(reason) {
        if (interruption) return
        interruption = reason
        try { if (!close) child.kill('SIGTERM') } catch (failure) { note(failure) }
        grace = setTimeout(() => {
          if (groupAlive()) {
            forced = true
            try { process.kill(-child.pid, 'SIGKILL') } catch (failure) { if (failure.code !== 'ESRCH') note(failure) }
          }
          if (close && !groupAlive()) { finish(); return }
          drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); child.unref(); finish() }, 3000)
        }, 30_000)
      }
      const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => stop(signal)])
      for (const [signal, handler] of handlers) process.on(signal, handler)
      child.once('error', note)
      child.once('close', (code, signal) => {
        close = { code, signal }
        if (!groupAlive()) { finish(); return }
        stop('undrained-process-group')
      })
      deadline = setTimeout(() => stop('timeout'), deadlines[check])
    })
  } finally {
    clearTimeout(deadline); clearTimeout(grace); clearTimeout(drain)
  }
  let groupDrained = false
  try { groupDrained = !processGroupExists(child.pid) } catch (failure) { note(failure) }
  const receipt = {
    schema: 1, check, command: invocation, startedAt, finishedAt: new Date().toISOString(),
    exitCode: close?.code ?? null, signal: close?.signal ?? null, interruption: interruption ?? null, error: error ?? null,
    forced, groupDrained, fullReason: fullReason ?? null, stdout: stdout(output, 'stdout'), stderr: stderr(output, 'stderr'),
  }
  writeFileSync(path.join(output, 'execution.json'), `${JSON.stringify(receipt)}\n`, { flag: 'wx', mode: 0o600 })
  return receipt
}
