import { execFile } from 'node:child_process'
import { openSync, closeSync, fsyncSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { promisify } from 'node:util'
import { fields, parseJSON, requireThat, taskId, text } from './contracts.mjs'

const execute = promisify(execFile)
const checks = new Set(['tern-hidden', 'local-app-gate'])

export function validateBackgroundConfig(config) {
  requireThat(fields(config, ['schema', 'omp', 'tasks']) && config.schema === 1 &&
    text(config.omp, 4096) && path.isAbsolute(config.omp) && path.resolve(config.omp) === config.omp &&
    Array.isArray(config.tasks) && config.tasks.length <= 16 && config.tasks.every(entry =>
      fields(entry, ['task', 'revision', 'check']) && typeof entry.task === 'string' && taskId.test(entry.task) &&
      Number.isSafeInteger(entry.revision) && entry.revision >= 1 && entry.revision <= 512 && checks.has(entry.check)) &&
    new Set(config.tasks.map(entry => entry.task)).size === config.tasks.length,
  'Invalid background config. Use one allowlisted check per task and bind its authorized requirement revision.')
  return config
}

export async function chooseBackgroundCheck(omp, cwd, candidates) {
  const prompt = [
    '你负责推进 OC Chan 工程图的一轮后台验收。仅使用下面的当前快照候选。',
    '选择一项可推进而尚无回执的验收。tern-hidden 验证隐藏窗口的菜单、焦点和拒绝行为。local-app-gate 核对提交门禁覆盖的临时副本。',
    '候选已按登记顺序排列。范围和风险相近时选第一项。若没有可安全推进的检查，返回 hold 并说明原因。',
    '只返回一个 JSON 对象，无 Markdown。选择执行返回 {"action":"verify","task":"…","plan":2,"check":"…","reason":"…"}，暂停返回 {"action":"hold","reason":"…"}。',
    JSON.stringify(candidates),
  ].join('\n')
  const args = ['-p', '--mode', 'text', '--no-tools', '--no-session', '--no-context-files', '--no-rules', '--no-skills',
    '--no-extensions', '--no-prewalk', '--no-title', '--no-lsp', '--max-time', '90', '--max-cost', '0.05',
    '--system-prompt', 'You are a graph verification planner. Return the requested JSON only.', prompt]
  const pending = execute(omp, args, {
    cwd, encoding: 'buffer', timeout: 100_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024,
  })
  // OMP reads piped input to EOF even when a prompt is passed in argv.
  pending.child.stdin.end()
  const { stdout } = await pending
  const decision = parseJSON(stdout, 'background OMP decision')
  requireThat(text(decision?.reason, 1024), 'Background decision requires a bounded reason', 'GRAPH_BACKGROUND_DECISION')
  if (fields(decision, ['action', 'reason']) && decision.action === 'hold') return decision
  requireThat(fields(decision, ['action', 'task', 'check', 'plan', 'reason']) && decision.action === 'verify' &&
    candidates.some(item => item.task === decision.task && item.check === decision.check && item.plan === decision.plan),
  'Background decision is outside the offered task, plan or check', 'GRAPH_BACKGROUND_DECISION')
  return decision
}

export function saveBackgroundReport(directory, report) {
  const destination = path.join(directory, 'latest.json')
  const temporary = path.join(directory, `.latest-${randomUUID()}.tmp`)
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(report, null, 2)}\n`)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temporary, destination)
  } finally {
    try { unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}
