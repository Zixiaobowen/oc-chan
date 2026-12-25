import { execFileSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

export const MiB = 1024 * 1024
export const taskId = /^[a-z0-9][a-z0-9-]{0,63}$/
export const behaviorId = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/
export const commitId = /^[a-f0-9]{40}$/
export const digestId = /^[a-f0-9]{64}$/
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const present = value => value !== undefined && value !== null
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0

export function requireThat(condition, message, code = 'GRAPH_INVALID_INPUT') {
  if (!condition) throw Object.assign(new Error(message), { code })
}

export function fields(value, required, optional = []) {
  return object(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

export function text(value, bytes = 4096) {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= bytes && !value.includes('\0')
}

export function timestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value))
}

export function isWithin(root, filename) {
  const relative = path.relative(root, filename)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

export function relativeFile(value) {
  return typeof value === 'string' && Buffer.byteLength(value) <= 4096 && !/[\\\x00-\x1f\x7f]/.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}

export function statIfPresent(filename, options) {
  try { return lstatSync(filename, options) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// Check ancestors even when a file was deleted. A symlink never stands in for a repository path.
export function repoFile(root, relative) {
  requireThat(relativeFile(relative), `Invalid repository file path: ${relative}`)
  const parts = relative.split('/')
  let filename = root
  for (const [index, part] of parts.entries()) {
    filename = path.join(filename, part)
    const info = statIfPresent(filename)
    if (!info) return null
    requireThat((index === parts.length - 1 ? info.isFile() : info.isDirectory()) && realpathSync(filename) === filename,
      `Repository path is not a real file or directory: ${relative}`)
    if (index === parts.length - 1) return { filename, info }
  }
}

export function parseJSON(bytes, label) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch {
    requireThat(false, `Invalid UTF-8 JSON: ${label}`)
  }
}

export function canonicalJSON(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`
  if (!object(value)) return JSON.stringify(value)
  return `{${Object.keys(value).sort(compare).map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`
}

export function git(root, args) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[name]
  try {
    const result = execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root, env, timeout: 30_000, maxBuffer: 2 * MiB, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
    })
    return new TextDecoder('utf-8', { fatal: true }).decode(result)
  } catch (error) {
    const diagnostic = error.stderr?.toString('utf8').trim().slice(0, 4096) || error.message.slice(0, 4096)
    requireThat(false, `Git ${args[0]} failed: ${diagnostic}`, 'GRAPH_GIT_FAILED')
  }
}

export function gitLine(root, args) {
  const line = git(root, args).replace(/\n$/, '')
  requireThat(line && !/[\0\r\n]/.test(line), `Unexpected Git ${args[0]} output`, 'GRAPH_GIT_FAILED')
  return line
}

// Only these top-level scalar facts can be used in a requirement's expect object.
export const checks = Object.freeze({
  'ci-js': ['exitCode'],
  'ci-js-targeted': ['exitCode'],
  'ci-rust': ['exitCode'],
  'tern-hidden': ['exitCode', 'runtime', 'agentId', 'menuOpen', 'rejection', 'outsideClick', 'escapeRestoresAgent', 'shiftF10', 'tabDismisses', 'nativeVisibleWindowAcceptance'],
  'collectors-hidden': ['exitCode', 'sectionCount', 'sourceCount', 'errorShown', 'recovered', 'lateRejectionIgnored', 'nativeVisibleWindowAcceptance'],
  'events-hidden': ['exitCode', 'oldPageRetained', 'focusRetained', 'retrySucceeded', 'nativeVisibleWindowAcceptance'],
  'project-board-hidden': ['exitCode', 'grouped', 'boundedStages', 'focusRestored', 'liveStage', 'fitsWindow', 'nativeVisibleWindowAcceptance'],
  'task-cards-hidden': ['exitCode', 'cards', 'sharedProjectCard', 'invalidFileVisible', 'handoffUpdated', 'pauseAndAutomaticRefresh', 'rejectedRequests', 'canvasWidthsVerified', 'nativeVisibleWindowAcceptance'],
  'handoff-view': ['expandedTask', 'planLinkOpened', 'evidenceLinkOpened', 'historyLabeled'],
  'package-size': ['buildId', 'appBytes', 'helperBytes', 'zipBytes', 'dmgBytes'],
  'local-app-gate': ['exitCode', 'scanPassed', 'scanFailed', 'appCount'],
  'tern-foreground': ['pid', 'windowKey', 'tabId', 'paneId', 'sessionId', 'focused', 'live', 'mode', 'trigger', 'buildId', 'executableSha256'],
  'local-delivery': ['buildId', 'version', 'architecture', 'signatureVerified', 'packageValidation', 'dependenciesValidation', 'publicationStatus', 'zipSha256', 'dmgSha256'],
  'local-install': ['installed', 'buildId', 'version', 'reactCommit', 'ipc', 'pid', 'historyState'],
  'local-app-cleanup': ['apply', 'removedCount'],
  'github-main': ['head', 'ref'],
  'github-release': ['head', 'tag', 'isPrerelease', 'runNumber', 'conclusion'],
  'worktree-closeout': ['stage', 'removed', 'directoryPresent', 'registered', 'remoteMain', 'handoffBlob'],
})

export function validateExpectation(check) {
  requireThat(fields(check, ['id'], ['expect']) && typeof check.id === 'string' && Object.hasOwn(checks, check.id),
    `Unknown or malformed check: ${check?.id}`)
  if (!Object.hasOwn(check, 'expect')) return
  requireThat(object(check.expect) && Object.keys(check.expect).length <= 8, `Invalid expectations for ${check.id}`)
  for (const [key, value] of Object.entries(check.expect)) {
    requireThat(checks[check.id].includes(key) && (value === null || typeof value === 'boolean' || Number.isFinite(value) ||
      typeof value === 'string' && Buffer.byteLength(value) <= 4096 && !value.includes('\0')), `Invalid expectation ${check.id}.${key}`)
  }
}
