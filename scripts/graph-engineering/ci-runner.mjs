import { runRustTests, runTests } from '../ci-tests.mjs'

const [check, ...scope] = process.argv.slice(2)
try {
  if (scope.length === 0) throw new Error('Empty graph CI scope')
  if (check === 'ci-js') process.exitCode = runTests(scope, { cwd: process.cwd() })
  else if (check === 'ci-rust') process.exitCode = runRustTests(scope, { cwd: process.cwd() })
  else throw new Error(`Unknown graph CI check: ${check}`)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
