import { execFileSync } from 'node:child_process'
import { lstat, opendir } from 'node:fs/promises'
import path from 'node:path'

const appName = 'OC Chan.app'
const cargoBundle = ['aarch64', 'apple', 'darwin'].join('-')

async function statIfPresent(filename) {
  try { return await lstat(filename) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// Check each component so a build directory symlink cannot redirect the scan.
async function checkPath(root, relative, found) {
  let current = root
  for (const part of relative.split('/')) {
    current = path.join(current, part)
    const info = await statIfPresent(current)
    if (!info) return null
    if (part === appName && current === path.resolve(root, relative)) { found.push(current); return null }
    if (!info.isDirectory()) throw new Error(`无法安全检查构建目录：${current}`)
  }
  return current
}

async function inspectWorktree(root, found) {
  let entries = 0
  async function visit(directory, depth) {
    if (depth > 9) throw new Error(`release 扫描深度超限：${directory}`)
    for await (const entry of await opendir(directory)) {
      if (++entries > 4096) throw new Error(`release 扫描条目超限：${root}`)
      const filename = path.join(directory, entry.name)
      if (entry.name === appName) found.push(filename)
      else if (entry.name.endsWith('.app') || entry.name === 'source-snapshot') continue
      else if (depth === 1 && entry.name === 'cargo') {
        const cargo = path.relative(root, filename)
        for (const profile of ['release', 'debug']) {
          await checkPath(root, `${cargo}/${cargoBundle}/${profile}/bundle/macos/${appName}`, found)
          await checkPath(root, `${cargo}/${profile}/bundle/macos/${appName}`, found)
        }
      } else if (entry.isDirectory()) await visit(filename, depth + 1)
    }
  }

  const release = await checkPath(root, 'release', found)
  if (release) await visit(release, 0)
  const instances = await checkPath(root, '.dev-instances', found)
  if (!instances) return
  let count = 0
  for await (const entry of await opendir(instances)) {
    if (++count > 64) throw new Error(`开发实例扫描条目超限：${instances}`)
    if (!entry.name.startsWith('instance-')) continue
    await checkPath(root, `.dev-instances/${entry.name}/cargo/${cargoBundle}/debug/bundle/macos/${appName}`, found)
  }
}

try {
  const records = execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], {
    encoding: 'utf8', timeout: 8000, maxBuffer: 4 * 1024 * 1024,
  }).split('\0')
  if (records.length > 4096) throw new Error('Git worktree 列表超限')
  const found = []
  for (const record of records) {
    if (!record.startsWith('worktree ')) continue
    const root = record.slice('worktree '.length)
    if (await checkPath(path.parse(root).root, root.slice(path.parse(root).root.length), found)) {
      await inspectWorktree(root, found)
    }
  }
  if (found.length) {
    console.error('[oc-chan] 提交已拦截。工作区仍有临时应用：')
    for (const app of found) console.error(`  ${JSON.stringify(app)}`)
    console.error('结束相关测试后，在对应 worktree 运行 npm run cleanup:local 预览清理范围。')
    process.exitCode = 1
  }
} catch (error) {
  console.error('[oc-chan] 无法完成临时应用检查：', error.message)
  process.exitCode = 1
}
