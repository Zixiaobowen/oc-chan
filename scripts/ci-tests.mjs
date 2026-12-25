import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, globSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { readSparkleConfig } from './sparkle-sdk.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
export const suites = {
  topology: ['src/renderer/src/agent-topology.test.ts', 'src/renderer/src/agent-topology-3d-layout.test.ts'],
  views: ['src/renderer/src/view-state.test.ts', 'src/renderer/src/plugin-registry.test.ts', 'src/renderer/src/tray-selection.test.ts', 'src/renderer/src/project-board-model.test.ts'],
  navigation: ['src/shared/navigation.test.ts'],
  diagnostics: ['src/shared/diagnostics.test.ts'],

  install: ['scripts/install-local.test.mjs', 'scripts/local-app-lifecycle.test.mjs', 'scripts/local-install-readiness.test.mjs', 'scripts/push-main.test.mjs', 'scripts/develop.test.mjs'],
  closeout: ['scripts/closeout-task.test.mjs'],
  versioning: ['scripts/version.test.mjs', 'scripts/release-workflow.test.mjs'],
  updates: ['scripts/prepare-release.test.mjs', 'scripts/publish-release.test.mjs', 'scripts/sparkle-appcast.test.mjs'],
  packaging: ['scripts/build-app.test.mjs', 'scripts/check-package.test.mjs', 'scripts/dependency-review.test.mjs', 'scripts/rust-dependencies.test.mjs', 'scripts/sparkle-sdk.test.mjs'],
  marketplace: ['scripts/build-plugin-market-rust.test.mjs'],
  delivery: ['scripts/local-delivery.test.mjs', 'scripts/delivery-source.test.mjs', 'scripts/delivery-zip.test.mjs'],
  performance: ['scripts/performance/core.test.mjs', 'scripts/performance/measurement.test.mjs', 'scripts/performance/fixtures.test.mjs', 'scripts/performance/soak-scenario.test.mjs', 'scripts/performance/sampler.test.mjs', 'scripts/performance/native-harness.test.mjs'],
  graph: ['scripts/graph-engineering.test.mjs', 'scripts/graph-engineering/technology-review.test.mjs'],
  ci: ['scripts/ci-tests.test.mjs']
}
const core = filter => ({ package: 'oc-core', features: ['acceptance'], library: true, ...(filter ? { filter } : {}) })
export const rustSuites = {
  core: core(), agents: core('agents::'), schedules: core('schedules::'), events: core('events::'),
  marketplace: core('marketplace::'), plugins: core('plugins::'),
  monitor: core('monitor::'), settings: core('settings::'), diagnostics: core('diagnostics::'),
  navigation: core('navigation::'), tern: core('tern::'),
  installer: { package: 'oc-installer', library: true }, sdk: { package: 'oc-plugin-sdk', library: true },
  system: { package: 'oc-system-monitor' }, native: { package: 'oc-native-bridge', library: true },
  host: { package: 'oc-chan', features: ['acceptance'] }
}
const all = Object.keys(suites), allRust = ['core', 'installer', 'sdk', 'system', 'native', 'host']
const rules = [
  [/^src-tauri\//, ['views', 'diagnostics', 'install'], ['host'], 'Tauri宿主与真实WebKit入口'],
  [/^src\/renderer\/src\/(?:AgentTopology|agent-topology|agent-office|AgentsView)/, ['topology', 'views'], ['navigation'], '拓扑交互及定位'],
  [/^src\/renderer\//, ['topology', 'views'], [], '渲染与视图状态'],
  [/^src\/plugins\//, ['views', 'marketplace'], ['system', 'plugins'], '插件界面贡献与原生插件契约'],
  [/^src\/shared\//, ['diagnostics', 'views', 'navigation'], ['core', 'host'], '前后端DTO契约'],
  [/^scripts\/probes\/wk\//, ['performance', 'install'], ['host'], '独立WKWebView探针与原生验收驱动'],
  [/^scripts\/bundled-licenses\.ts$/, ['packaging'], [], '前端打包许可证'],
  [/^(?:\.node-version|package(?:-lock)?\.json|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|tsconfig\.json|vite\.config\.ts)$/, all, allRust, '依赖与跨语言构建契约变更'],
  [/^crates\/oc-core\/src\/(?:io(?:\/|\.rs)|http(?:\/|\.rs)|resources\.rs|error\.rs|lib\.rs|worker(?:\/|\.rs)|bin\/|model\/|process\.rs)/, [], ['core', 'host'], '共享IO、worker与DTO及直接宿主调用方'],
  [/^crates\/oc-core\/src\/agents\//, [], ['agents', 'monitor', 'tern'], 'Agent采集及调度、导航调用方'],
  [/^crates\/oc-core\/src\/schedules\//, [], ['schedules', 'events', 'monitor'], '任务采集及事件、调度调用方'],
  [/^crates\/oc-core\/src\/events\//, [], ['events', 'monitor', 'host'], '事件、通知和持久worker链路'],
  [/^crates\/oc-core\/src\/marketplace\//, ['marketplace'], ['marketplace', 'plugins'], '原生市场与插件生命周期'],
  [/^crates\/oc-core\/src\/plugins\//, ['marketplace'], ['plugins', 'marketplace', 'monitor'], '原生插件宿主及直接调用方'],
  [/^crates\/oc-core\/src\/monitor(?:\/|\.rs)/, [], ['monitor', 'host'], '调度、快照与宿主退出'],
  [/^crates\/oc-core\/src\/settings\//, [], ['settings', 'events', 'monitor'], '偏好持久化及调用方'],
  [/^crates\/oc-core\/src\/diagnostics\//, [], ['diagnostics', 'host'], '脱敏诊断与导出'],
  [/^crates\/oc-core\/src\/navigation\//, [], ['navigation', 'host'], '对象导航及宿主边界'],
  [/^crates\/oc-core\/src\/tern\//, [], ['tern', 'host'], 'Tern实例与真实出生身份'],
  [/^crates\/oc-core\//, ['performance'], ['core'], '核心包的其余行为与资源测量'],
  [/^crates\/oc-installer\//, ['install'], ['installer', 'host'], '本地安装授权与就绪回执及宿主调用方'],
  [/^crates\/oc-plugin-sdk\//, ['marketplace'], ['sdk', 'plugins', 'marketplace', 'system'], '原生插件协议及消费者'],
  [/^plugins\/system-monitor\//, ['marketplace'], ['system', 'plugins'], '系统插件与宿主协议'],
  [/^native\//, ['install', 'packaging'], ['native', 'host'], '原生窗口、权限、材质和输入桥接'],
  [/^scripts\/local-install-lock\.test\.c$/, ['install'], [], '本机安装锁的原生测试观察器'],
  [/^scripts\/(?:graph-engineering(?:\.mjs|\/.*)|check-local-apps\.mjs)$|^\.agents\/skills\/oc-chan-graph-engineering\//, ['graph'], [], '需求图、源码计划与实际回执合同'],
  [/^\.github\/workflows\/technology-review\.yml$/, ['graph', 'ci'], [], '月度技术栈检查、产物与图任务录入'],
  [/^scripts\/closeout-task\.mjs$/, ['closeout'], [], '任务工作树收尾与远端交接门禁'],
  [/^scripts\/push-main\.mjs$/, ['install', 'delivery', 'closeout'], ['installer'], 'GitHub推送确认及其收尾消费者'],
  [/^scripts\/(?:install-(?:local|validation)|local-install-(?:readiness|process)|local-app-lifecycle|develop)\.(?:mjs|m)$|^\.githooks\//, ['install', 'delivery'], ['installer'], '本机安装、真实就绪与实例归属'],
  [/^scripts\/(?:version|release-workflow)\.mjs$|^\.github\/workflows\/release-(?:prepare|stable)\.yml$|^releases\//, ['versioning', 'updates'], [], '版本一致性与发布准备、正式发布入口'],
  [/^scripts\/release-config\.mjs$/, ['versioning', 'updates', 'packaging'], [], '版本校验、发布与打包共用配置'],
  [/^scripts\/(?:prepare-release|publish-release|dist|sparkle-appcast|sparkle-test-fixture)\.mjs$/, ['updates', 'packaging'], [], 'Sparkle签名发布与打包'],
  [/^scripts\/(?:build-app|check-package|dependency-review|rust-dependencies|sparkle-sdk)\.mjs$|^docs\/(?:package-baseline|dependency-review-policy)\.json$|^resources\/(?:rust-license-supplements\/|sparkle(?:-sdk-manifest)?\.json$)/, ['packaging', 'delivery'], [], 'Rust和Sparkle产物、锁绑定审计与完整许可证'],
  [/^scripts\/build-plugin-market-rust\.mjs$|^plugin-market\//, ['marketplace', 'packaging'], ['marketplace', 'system'], '原生插件发布目录'],
  [/^scripts\/build-marketplace-fixtures\.mjs$/, ['marketplace', 'performance', 'install'], ['marketplace', 'plugins', 'system'], '原生市场验收夹具与真实宿主场景'],
  [/^scripts\/(?:local-delivery|delivery-source|delivery-zip)\.mjs$/, ['delivery', 'packaging', 'install'], [], '交付快照与归档完整性'],
  [/^scripts\/performance\//, ['performance'], [], '资源性能测量工具'],
  [/^scripts\/smoke-renderer\.mjs$|^scripts\/smoke\//, ['performance', 'install'], ['host'], '真实WKWebView验收与隔离夹具'],
  [/^scripts\/task-cards(?:\.test)?\.py$/, ['ci'], [], '任务卡发布工具与路径分类'],
  [/^scripts\/ci-tests\.mjs$|^\.github\/workflows\//, ['ci', 'versioning'], [], 'CI行为选择与执行门禁'],
  [/^resources\//, ['packaging'], ['host'], '生产原生资源'],
  [/\.md$|^docs\/|^\.impeccable\/|^\.gitignore$|^LICENSE(?:\..*)?$/, [], [], '文档与开发说明']
]
// Retired entry points are accepted only as deletions, with their replacement modules.
const retiredRules = [
  [/^crates\/oc-core\/src\/updates\//, ['updates'], ['host'], '移除旧更新器，由Sparkle宿主与签名发布接管'],
  [/^(?:crates\/oc-desktop\/|scripts\/smoke\/gpui-scenarios\.mjs$)/, ['packaging', 'install'], ['host'], '移除GPUI宿主，验证React与Rust交付'],
  [/^(?:src\/main\/|electron\.vite\.config\.ts$)/, ['packaging', 'install'], ['host'], '移除旧Electron入口']
]
export function selectTests(files, fullReason, removedFiles = []) {
  if (fullReason) return { tests: Object.values(suites).flat().sort(), rust: [...allRust], reasons: [fullReason], rendererSmoke: true }
  if (!Array.isArray(files) || files.length > 4096) throw new Error('改动文件清单无效或超过4096项')
  const selected = new Set(), rust = new Set(), reasons = new Set(), known = new Set(Object.values(suites).flat()), removed = new Set(removedFiles)
  for (const file of files) {
    if (typeof file !== 'string' || !file || file.length > 4096 || file.startsWith('/') || file.split('/').includes('..') || /[\0\r\n]/.test(file)) throw new Error('改动路径必须是有界的仓库相对路径')
    const deletedTest = removed.has(file) && /\.test\.(?:ts|mjs)$/.test(file)
    if (known.has(file)) { selected.add(file); reasons.add('直接变更的行为测试'); continue }
    const rule = rules.find(([pattern]) => pattern.test(file)) ?? (removed.has(file) ? retiredRules.find(([pattern]) => pattern.test(file)) : undefined)
    if (!rule) throw new Error(`未配置测试映射：${file}；请更新scripts/ci-tests.mjs`)
    if (deletedTest) { suites.ci.forEach(item => selected.add(item)); reasons.add('删除测试时验证完整映射') }
    rule[1].forEach(group => suites[group].forEach(item => selected.add(item))); rule[2].forEach(item => rust.add(item)); reasons.add(rule[3])
  }
  if (rust.has('core')) for (const key of [...rust]) if (key !== 'core' && rustSuites[key].package === 'oc-core') rust.delete(key)
  const rendererSmoke = files.some(file => removed.has(file) && retiredRules.some(([pattern]) => pattern.test(file)) || !/\.test\.(?:ts|mjs)$/.test(file) && /^(?:src\/|src-tauri\/|native\/|crates\/|plugins\/|plugin-market\/|resources\/|scripts\/(?:smoke|develop|build-app|build-plugin-market-rust|build-marketplace-fixtures|rust-dependencies\.mjs$|probes\/wk\/)|(?:\.node-version|package(?:-lock)?\.json|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|tsconfig\.json|vite\.config\.ts)$|\.github\/workflows\/)/.test(file))
  return { tests: [...selected].sort(), rust: [...rust].sort(), reasons: [...reasons].sort(), rendererSmoke }
}
export function validateTestCoverage(files) {
  const expected = new Set(Object.values(suites).flat()), actual = new Set(files)
  const missing = [...expected].filter(file => !actual.has(file)), unmapped = [...actual].filter(file => !expected.has(file))
  if (missing.length || unmapped.length) throw new Error(`测试映射与当前仓库不一致；缺失：${missing.join(', ')}；未映射：${unmapped.join(', ')}`)
}
export function changeRange(environment) {
  const event = environment.GITHUB_EVENT_NAME
  if (event === 'workflow_dispatch') return { fullReason: '手动构建完整版本：全部确定性行为测试' }
  if (event === 'push' && environment.GITHUB_REF_TYPE === 'tag') return { fullReason: '版本标签：全部确定性行为测试' }
  if (!['push', 'pull_request'].includes(event)) throw new Error('缺少支持的CI事件；本地请显式传入改动路径')
  const base = environment.OC_CHAN_CI_BASE
  if (event === 'push' && base === '0'.repeat(40)) return { fullReason: '新分支没有前序提交：检查完整版本' }
  if (!/^[0-9a-f]{40}$/.test(base ?? '')) throw new Error('CI比较基准必须是完整的提交SHA')
  return { base }
}
export function changedFiles(base, cwd = root) {
  if (!/^[0-9a-f]{40}$/.test(base ?? '')) throw new Error('比较基准不是完整提交SHA')
  const output = execFileSync('git', ['diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', base, 'HEAD', '--'], { cwd, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 30000 })
  return parseChangedFiles(output)
}

export function parseChangedFiles(output) {
  if (typeof output !== 'string' || output && !output.endsWith('\0')) throw new Error('Git改动清单不完整')
  const entries = output ? output.slice(0, -1).split('\0') : []
  if (entries.length % 2) throw new Error('Git改动清单不完整')
  const files = [], removed = []
  for (let index = 0; index < entries.length; index += 2) {
    const status = entries[index], file = entries[index + 1]
    if (!/^[ADMT]$/.test(status)) throw new Error(`无法识别Git变更类型：${status}`)
    if (!file) throw new Error('Git改动清单不完整')
    files.push(file)
    if (status === 'D') removed.push(file)
  }
  return { files, removed }
}
function exitStatus(result) { if (result.error) throw result.error; if (result.signal) throw new Error(`行为测试被信号终止：${result.signal}`); return result.status }
export function runTests(files, { cwd = root, stdio = 'inherit' } = {}) {
  return files.length ? exitStatus(spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=2', ...files], { cwd, stdio, timeout: 10 * 60 * 1000, maxBuffer: 256 * 1024 })) : 0
}
export function rustCommands(groups, { cwd = root, environment = process.env, hostDirectory = path.join(path.resolve(cwd, environment.CARGO_TARGET_DIR ?? 'target'), 'ci-host') } = {}) {
  if (!Array.isArray(groups) || groups.some(group => !Object.hasOwn(rustSuites, group))) throw new Error('未知Rust测试组')
  const commands = [], prerequisites = [], env = { ...environment }
  if (groups.some(group => ['host', 'native'].includes(group))) {
    const sdk = path.join(cwd, 'out/sparkle-sdk', readSparkleConfig().version)
    env.SPARKLE_FRAMEWORK_DIR = sdk; env.DYLD_FRAMEWORK_PATH = sdk
    prerequisites.push([process.execPath, [path.join(cwd, 'scripts/sparkle-sdk.mjs')]])
  }
  if (groups.includes('host')) {
    const target = path.resolve(cwd, environment.CARGO_TARGET_DIR ?? 'target')
    const resources = path.join(hostDirectory, 'resources'), frontend = path.join(hostDirectory, 'frontend')
    env.OC_CHAN_RESOURCE_DIR = resources
    env.TAURI_CONFIG = JSON.stringify({ build: { frontendDist: frontend } })
    prerequisites.push(
      ['cargo', ['build', '--locked', '--release', '--target', 'aarch64-apple-darwin', '--target-dir', target, '-p', 'oc-system-monitor', '--bin', 'collector']],
      [process.execPath, [path.join(cwd, 'scripts/build-plugin-market-rust.mjs'), '--collector', path.join(target, 'aarch64-apple-darwin/release/collector'), '--manifest', path.join(cwd, 'plugins/system-monitor/manifest.json'), '--out', path.join(resources, 'plugin-market'), '--sign', '-']],
      [process.execPath, [path.join(cwd, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', frontend, '--emptyOutDir']]
    )
  }
  if (groups.some(group => ['oc-core', 'oc-chan'].includes(rustSuites[group].package))) {
    commands.push(['build', '--locked', '-p', 'oc-core', '--bin', 'oc-data-worker', '--features', 'acceptance'])
    const worker = path.join(path.resolve(cwd, environment.CARGO_TARGET_DIR ?? 'target'), 'debug/oc-data-worker')
    env.OC_DATA_WORKER_TEST_EXECUTABLE = worker; env.OC_DATA_WORKER = worker
  }
  for (const group of groups) {
    const item = rustSuites[group], args = ['test', '--locked', '-p', item.package]
    if (item.features) args.push('--features', item.features.join(','))
    if (item.library) args.push('--lib')
    if (item.filter) args.push(item.filter)
    args.push('--', '--test-threads=1'); commands.push(args)
  }
  return { commands, prerequisites, env }
}
export function runRustTests(groups, { cwd = root, stdio = 'inherit', environment = process.env, spawn = spawnSync } = {}) {
  const hostDirectory = groups.includes('host') ? mkdtempSync(path.join(tmpdir(), 'oc-ci-host-')) : undefined
  try {
    const plan = rustCommands(groups, { cwd, environment, hostDirectory })
    for (const [command, args] of [...plan.prerequisites, ...plan.commands.map(args => ['cargo', args])]) {
      const status = exitStatus(spawn(command, args, { cwd, env: plan.env, stdio, timeout: 20 * 60 * 1000, maxBuffer: 512 * 1024, killSignal: 'SIGKILL' }))
      if (status !== 0) return status
    }
    return 0
  } finally {
    if (hostDirectory) rmSync(hostDirectory, { recursive: true })
  }
}
function main() {
  const args = process.argv.slice(2), planOnly = args[0] === '--plan'; if (planOnly) args.shift()
  if (args.some(arg => arg.startsWith('-'))) throw new Error('Usage: npm run test:ci -- [--plan] [changed/path ...]')
  validateTestCoverage(globSync(['src/**/*.test.ts', 'plugins/**/*.test.ts', 'scripts/**/*.test.mjs'], { cwd: root }))
  const range = args.length ? {} : changeRange(process.env), changes = args.length || range.fullReason ? { files: args, removed: [] } : changedFiles(range.base)
  const plan = selectTests(changes.files, range.fullReason, changes.removed); console.log(JSON.stringify(plan, null, 2))
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `renderer_smoke=${plan.rendererSmoke}\n`)
  if (!planOnly) { const status = runTests(plan.tests); process.exitCode = status === 0 ? runRustTests(plan.rust) : status }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { try { main() } catch (error) { console.error(error); process.exitCode = 1 } }
