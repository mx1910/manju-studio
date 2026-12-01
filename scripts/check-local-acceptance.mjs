import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const checks = [
  'account-boundaries', 'agent-tools', 'audit-events',
  'script-original', 'script-analysis', 'idea-workflow', 'outline-workflow', 'short-film-workflow', 'short-film-model-draft', 'script-suggestions', 'script-storyboard',
  'asset-requirements', 'asset-profiles', 'asset-version-locks', 'asset-impacts', 'asset-image-worker', 'asset-image-batch',
  'three-shots', 'shot-management', 'shot-asset-bindings', 'shot-blocking', 'world-state',
  'director-canvas', 'shot-continuity', 'shot-manifest', 'generation-jobs',
]
const root = fileURLToPath(new URL('../', import.meta.url))
const selected = process.argv.slice(2)
if (selected.length === 1 && selected[0] === '--list') {
  console.log(checks.join('\n'))
  process.exit(0)
}
assert(selected.every(name => checks.includes(name)), 'Specify a check name from --list, or omit names to run all local checks.')
assert(existsSync(new URL('../dist/index.html', import.meta.url)), 'Build the app before running the local acceptance suite.')
const maintenance = URL.parse(process.env.MANJU_ACCEPTANCE_DATABASE_URL ?? '')
assert(maintenance && ['postgres:', 'postgresql:'].includes(maintenance.protocol)
  && maintenance.hostname === '127.0.0.1' && maintenance.port
  && /^\/[A-Za-z0-9_-]+$/u.test(maintenance.pathname) && !maintenance.search && !maintenance.hash,
'Set MANJU_ACCEPTANCE_DATABASE_URL to an explicitly named loopback PostgreSQL database with permission to create disposable databases.')

const cancellation = new AbortController()
const stop = () => cancellation.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(error => error ? reject(error) : resolve(port))
    })
  })
}

function launch(args, env, showOutput) {
  const stdin = env.MANJU_DESKTOP_CONTROL === '1' ? 'pipe' : 'ignore'
  const child = spawn(process.execPath, args, { cwd: root, env, windowsHide: true, shell: false, stdio: [stdin, 'pipe', 'pipe'] })
  const finished = new Promise(resolve => {
    child.once('error', () => resolve({ code: null }))
    child.once('close', code => resolve({ code }))
  })
  if (showOutput) {
    child.stdout.pipe(process.stdout, { end: false })
    child.stderr.pipe(process.stderr, { end: false })
  } else {
    child.stderr.resume()
  }
  return { child, finished }
}

async function stopChild(processHandle) {
  if (!processHandle) return
  const { child, finished } = processHandle
  if (child.exitCode !== null || child.signalCode !== null) return
  const exitedWithin = async milliseconds => {
    let timer
    try {
      return await Promise.race([
        finished.then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), milliseconds) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  child.kill()
  if (await exitedWithin(45_000)) return
  child.kill('SIGKILL')
  if (!await exitedWithin(5_000)) throw new Error('An isolated acceptance process could not be stopped.')
}

async function serve(env, port, processes) {
  const app = launch(['server/index.ts'], env, false)
  processes.app = app
  app.child.stdout.setEncoding('utf8')
  const expected = `http://127.0.0.1:${port}`
  const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(35_000)])
  await new Promise((resolve, reject) => {
    let output = ''
    const onData = chunk => {
      output = (output + chunk).slice(-4096)
      if (output.includes(`片场工作台已启动 ${expected}`)) resolve()
    }
    app.child.stdout.on('data', onData)
    app.finished.then(() => reject(new Error('The isolated app exited before its readiness line.')))
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    if (signal.aborted) reject(signal.reason)
  })
  const health = await fetch(expected + '/api/health', { signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(8_000)]) })
  assert.equal(health.status, 200, 'The isolated application did not become healthy.')
  return expected
}

async function runCheck(name, admin) {
  cancellation.signal.throwIfAborted()
  const database = 'manju_acceptance_' + randomUUID().replaceAll('-', '')
  const connection = new URL(maintenance)
  connection.pathname = '/' + database
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(?:DEEPSEEK_|MANJU_)/iu.test(key) && key.toUpperCase() !== 'MANJU_FFMPEG_PATH') delete env[key]
  }
  const port = await freePort()
  Object.assign(env, {
    MANJU_DATABASE_URL: connection.href,
    MANJU_HOST: '127.0.0.1',
    MANJU_PORT: String(port),
    MANJU_MEDIA_STORAGE: 'postgres',
  })
  const processes = {}
  if (name === 'short-film-model-draft' || name === 'asset-image-batch') {
    let modelPort = await freePort()
    while (modelPort === port) modelPort = await freePort()
    const kind = name === 'short-film-model-draft' ? 'TEXT' : 'IMAGE'
    Object.assign(env, {
      MANJU_DESKTOP_CONTROL: '1', MANJU_DESKTOP_SETTINGS_DIR: tmpdir(),
      [`MANJU_${kind}_BASE_URL`]: `http://127.0.0.1:${modelPort}/v1`,
      [`MANJU_${kind}_KEY`]: 'film-regression-fixture',
      [`MANJU_${kind}_MODEL`]: kind === 'TEXT' ? 'gpt-5-fixture' : 'asset-image-fixture',
    })
  }
  const timeout = AbortSignal.any([cancellation.signal, AbortSignal.timeout(name === 'shot-manifest' ? 300_000 : 180_000)])
  const killCheck = () => processes.check?.child.kill()
  await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`)
  try {
    const origin = await serve(env, port, processes)
    timeout.throwIfAborted()
    const script = `scripts/check-${name}.mjs`
    const args = name === 'agent-tools' ? [script] : [script, origin]
    if (name === 'script-analysis' || name === 'idea-workflow') args.push('--lease-recovery')
    processes.check = launch(args, env, true)
    timeout.addEventListener('abort', killCheck, { once: true })
    if (timeout.aborted) killCheck()
    const result = await processes.check.finished
    timeout.throwIfAborted()
    assert.equal(result.code, 0, `Local acceptance check failed for ${name}.`)
  } finally {
    timeout.removeEventListener('abort', killCheck)
    const stopped = await Promise.allSettled([stopChild(processes.check), stopChild(processes.app)])
    const shutdownFailure = stopped.find(result => result.status === 'rejected')
    if (shutdownFailure) throw shutdownFailure.reason
    assert.match(database, /^manju_acceptance_[0-9a-f]{32}$/u)
    await admin.query(`DROP DATABASE "${database}"`)
  }
}

const admin = new pg.Client({ connectionString: maintenance.href, connectionTimeoutMillis: 5000, statement_timeout: 30_000 })
await admin.connect()
try {
  for (const name of selected.length ? selected : checks) {
    console.log(`[local acceptance] ${name}`)
    await runCheck(name, admin)
  }
} finally {
  process.removeListener('SIGINT', stop)
  process.removeListener('SIGTERM', stop)
  await admin.end()
}
