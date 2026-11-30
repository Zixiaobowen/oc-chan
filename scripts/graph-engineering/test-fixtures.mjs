import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('../../', import.meta.url))
const entry = path.join(project, 'scripts/graph-engineering.mjs')

export async function fixture(t) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'oc-graph-test-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'repo')
  mkdirSync(root)

  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  env.CARGO_TARGET_DIR = path.join(directory, 'cargo-target')
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' })

  const git = (args, cwd = root) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env, encoding: 'utf8', timeout: 15_000,
  }).trim()
  const write = (relative, text, cwd = root) => {
    const filename = path.join(cwd, relative)
    mkdirSync(path.dirname(filename), { recursive: true })
    writeFileSync(filename, text)
    return filename
  }

  git(['init', '--quiet', '--initial-branch=main', '--object-format=sha1'])
  git(['config', 'user.name', 'Graph Fixture'])
  git(['config', 'user.email', 'graph-fixture@example.invalid'])
  git(['remote', 'add', 'origin', 'https://github.com/Zixiaobowen/oc-chan.git'])
  write('.gitignore', '/release/\n/.dev-instances/\n/node_modules/\n/target/\n')
  write('package.json', '{"name":"oc-chan-fixture","version":"0.1.0","scripts":{"gate":"node scripts/check-local-apps.mjs"}}\n')
  write('Cargo.toml', '[workspace]\nmembers = ["crates/fixture", "crates/oc-installer"]\nresolver = "2"\n')
  write('Cargo.lock', 'version = 3\n\n[[package]]\nname = "graph-fixture"\nversion = "0.1.0"\n\n[[package]]\nname = "oc-installer"\nversion = "0.1.0"\n')
  write('package-lock.json', '{"name":"oc-chan-fixture","version":"0.1.0","lockfileVersion":3,"packages":{}}\n')
  write('crates/oc-installer/Cargo.toml', '[package]\nname = "oc-installer"\nversion = "0.1.0"\nedition = "2021"\n')
  write('crates/oc-installer/src/lib.rs', '#[test]\nfn selected_fixture_test() { assert_eq!(2 + 2, 4); }\n')
  write('crates/fixture/Cargo.toml', '[package]\nname = "graph-fixture"\nversion = "0.1.0"\nedition = "2021"\n')
  write('crates/fixture/src/lib.rs', 'pub fn fixture() {}\n')
  write('rust-toolchain.toml', readFileSync(path.join(project, 'rust-toolchain.toml')))
  write('vite.config.ts', 'export default {}\n')
  write('tsconfig.json', '{}\n')
  write('docs/package-baseline.json', '{}\n')
  write('docs/dependency-review-policy.json', '{}\n')
  write('src/index.ts', 'export const fixture = true\n')
  write('src-tauri/src/commands.rs', 'const COMMANDS: &[(&str, u8)] = &[("fixture_status", 3)];\n')
  write('scripts/graph-engineering/behaviors.json', '[]\n')
  write('scripts/check-local-apps.mjs', readFileSync(path.join(project, 'scripts/check-local-apps.mjs')))
  for (const name of ['native', 'resources', 'plugins']) write(`${name}/.keep`, '')
  git(['add', '--', '.'])
  git(['commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture baseline'])

  function graph(args, input, cwd = root) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args], { cwd, env, timeout: 120_000 })
      let stdout = '', stderr = ''
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.stdin.on('error', reject)
      child.on('close', (code, signal) => {
        try {
          assert.equal(signal, null, `${args.join(' ')} terminated: ${stderr}`)
          resolve({ code, value: JSON.parse(stdout), stderr })
        } catch (error) {
          reject(new Error(`${args.join(' ')} failed to return one JSON value\n${stdout}\n${stderr}`, { cause: error }))
        }
      })
      child.stdin.end(input === undefined || Buffer.isBuffer(input) || typeof input === 'string' ? input : JSON.stringify(input))
    })
  }

  const requirement = (checks, overrides = {}) => ({
    parent: null,
    source: { kind: 'manual', ref: 'fixture' },
    text: 'Verify the fixture behavior.',
    constraints: [],
    questions: [],
    criteria: [{
      id: 'accept', observable: 'The check passes.', behavior: null, paths: ['package.json'],
      checks: checks.map(check => typeof check === 'string' ? { id: check } : check),
    }],
    ...overrides,
  })
  const impact = async (task, cwd = root) => {
    const result = await graph(['impact', task], undefined, cwd)
    assert.equal(result.code, 0, result.stderr)
    return result.value
  }
  const record = (task, plan, check, files, { ref = 'fixture receipt', observedAt = '2026-11-20T00:00:00.000Z', cwd = root } = {}) =>
    graph(['record', task, '--plan', String(plan), '--check', check, '--input', '-'], { ref, observedAt, files }, cwd)

  return { root, directory, graph, git, write, requirement, impact, record }
}
