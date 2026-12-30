// The dashboard: its token reader, its server's lifecycle and safety, and what it shows.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { TokenCache } from '../dashboard/tokens.mjs'
import { titleOf, windowFor } from '../dashboard/model.mjs'
import { addUsage, emptyUsage } from '../dashboard/pricing.mjs'
import * as rpc from '../src/agents-rpc.mjs'
import { groupTools } from '../dashboard/tools.mjs'
import { makeProject } from './helpers/harness.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const enkiBin = join(repoRoot, 'bin/enki')
let nextPort = 46100 + Math.floor(Math.random() * 700) // Clear of the ports worktrees.test.mjs uses.
const sleep = ms => new Promise(done => setTimeout(done, ms))

/** A raw request, so the Host header can be anything. */
function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers: { host: `localhost:${port}`, ...headers } }, res => {
      let body = ''
      res.on('data', chunk => (body += chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, json: () => JSON.parse(body) }))
    })
    req.on('error', reject)
    req.setTimeout(2000, () => req.destroy(new Error('timeout')))
    req.end(body)
  })
}

async function waitFor(check, ms = 8000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(100)
  }
  return false
}

function dashboardFor(t, project, extra = {}) {
  const port = nextPort++
  const env = { ENKI_DASHBOARD: 'on', ENKI_DASHBOARD_PORT: String(port), ENKI_DASHBOARD_POLL_MS: '150', ...extra }
  const fullEnv = { ...project.env, ...env }
  const infoPath = join(project.env.ENKI_HOME, 'dashboard.json')
  const health = () => call(port, '/api/health').then(response => response.json(), () => null)
  const pids = new Set()
  const remember = () => {
    try {
      pids.add(JSON.parse(readFileSync(infoPath, 'utf8')).pid)
    } catch {
      // Not written yet.
    }
  }
  const run = (args = [], cwd = project.root, more = {}) => {
    const result = spawnSync(process.execPath, [enkiBin, 'dashboard', ...args], { cwd, env: { ...fullEnv, ...more }, encoding: 'utf8' })
    remember()
    return { code: result.status, out: result.stdout, err: result.stderr }
  }
  t.after(async () => {
    remember()
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // Already gone.
      }
    }
  })
  // What an unlocked browser holds.
  const key = () => readFileSync(join(project.env.ENKI_HOME, 'dashboard-key'), 'utf8')
  return { port, env, fullEnv, key, run, health, infoPath, remember, pids, get: (path, options) => call(port, path, options) }
}

/** Writes pi session entries into a session folder (a worker's) or file (the orchestrator's). */
function transcript(path, lines) {
  const file = path.endsWith('.jsonl') ? path : join(path, 'pi.jsonl')
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, lines.map(line => `${JSON.stringify(line)}\n`).join(''))
}

test('the tools pi lists are grouped by server and extension, and a server that is off still shows', () => {
  const { own, groups } = groupTools(
    [
      { name: 'read', source: 'builtin' },
      { name: 'powershell', source: 'builtin' },
      { name: 'enki_next', source: '../enki-pi' },
      { name: 'read_mcp_resource', source: 'builtin' },
      { name: 'tool_search', description: '# Tool discovery\n\nSearches tools. Then more.', source: 'builtin' },
      { name: 'mcp__my_figma__get_screenshot', description: 'A PNG.', server: 'my-figma', source: 'builtin' },
      { name: 'make_image', source: 'npm:images' },
    ],
    ['my-figma', 'sentry'],
  )
  assert.deepEqual(own, [{ name: 'tool_search', description: 'Searches tools.' }])
  assert.deepEqual(groups.map(group => [group.name, group.kind, group.prefix, group.tools.map(tool => tool.name)]), [
    ['my-figma', 'mcp', 'mcp__my_figma__', ['mcp__my_figma__get_screenshot']],
    ['sentry', 'mcp', 'mcp__sentry__', []],
    ['npm:images', 'extension', null, ['make_image']],
  ])
})

/** A copy with its cost rounded past float noise, for comparing. */
const rounded = item => ({ ...item, usage: { ...item.usage, cost: Math.round(item.usage.cost * 1e9) / 1e9 } })

/** A pi response: its tokens, and the cost pi charged for them. */
const usageLine = (id, at, { input = 0, cacheWrite = 0, cacheRead = 0, output = 0, cost = 0 }, model = 'claude-sonnet-5-5') => ({ type: 'message', id, timestamp: at, message: { role: 'assistant', provider: 'anthropic', model, usage: { input, output, cacheRead, cacheWrite, cost: { total: cost } } } })

// The token reader

test('tokens count each message once, and only complete lines', t => {
  const project = makeProject()
  const db = new TokenCache(join(project.base, 'tokens.db'))
  t.after(() => db.close())
  const folder = join(project.base, 'sessions', 's1')
  const first = usageLine('m1', '2026-11-08T10:00:00.000Z', { input: 10, cacheWrite: 1000, cacheRead: 5000, output: 90, cost: 0.00392 })
  transcript(folder, [first, first, first, { type: 'message', id: 'u', timestamp: '2026-11-08T10:00:01.000Z', message: { role: 'user', content: 'hi' } }])
  const firstUsage = { input: 10, cacheWrite: 1000, cacheRead: 5000, output: 90, cost: 0.00392, unpriced: 0 }
  assert.deepEqual(rounded(db.session(folder)), { usage: firstUsage, context: 6010, model: 'anthropic/claude-sonnet-5-5', at: '2026-11-08T10:00:00.000Z' })

  // A line still being written is left for next time.
  const file = join(folder, 'pi.jsonl')
  const second = JSON.stringify(usageLine('m2', '2026-11-08T11:00:00.000Z', { input: 5, cacheRead: 7000, output: 20, cost: 0.0000805 }, 'claude-haiku-5-5'))
  appendFileSync(file, second.slice(0, 40))
  assert.deepEqual(rounded(db.session(folder)).usage, firstUsage)
  appendFileSync(file, `${second.slice(40)}\n`)
  const both = { input: 15, cacheWrite: 1000, cacheRead: 12000, output: 110, cost: 0.0040005, unpriced: 0 }
  assert.deepEqual(rounded(db.session(folder)), { usage: both, context: 7005, model: 'anthropic/claude-haiku-5-5', at: '2026-11-08T11:00:00.000Z' })
  assert.deepEqual(rounded({ usage: db.daily(folder).reduce((sum, day) => addUsage(sum, day.usage), emptyUsage()) }).usage, both)
  assert.equal(db.session(join(project.base, 'sessions', 'missing')), null)
  // A folder holds every file pi wrote there: a resumed worker may have more than one.
  transcript(join(folder, 'later.jsonl'), [usageLine('m1', '2026-11-09T10:00:00.000Z', { output: 1, cost: 1 })])
  assert.equal(Math.round(db.session(folder).usage.cost * 1e9) / 1e9, 1.0040005, 'the same entry id in another file counts too')
})

test('a response a plan-billed provider recorded at 0 is priced at the rates pi lists for the model', t => {
  const project = makeProject()
  const db = new TokenCache(join(project.base, 'tokens.db'))
  const home = process.env.ENKI_HOME
  process.env.ENKI_HOME = join(project.base, 'home')
  t.after(() => {
    db.close()
    if (home === undefined) delete process.env.ENKI_HOME
    else process.env.ENKI_HOME = home
  })
  mkdirSync(process.env.ENKI_HOME, { recursive: true })
  writeFileSync(join(process.env.ENKI_HOME, 'prices.json'), JSON.stringify({ 'anthropic/claude-opus-5-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } }))
  const folder = join(project.base, 'sessions', 'bridge')
  const line = (id, provider, model) => ({ type: 'message', id, timestamp: '2026-11-08T10:00:00.000Z', message: { role: 'assistant', provider, model, usage: { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 1000000, cost: { total: 0 } } } })
  transcript(folder, [line('a', 'claude-bridge', 'claude-opus-5-5'), line('b', 'claude-bridge', 'some-local-model')])
  const usage = db.session(folder).usage
  assert.equal(Math.round(usage.cost * 1e6) / 1e6, 36.75, 'five plus 25 plus 0.5 plus 6.25 dollars for a million of each')
  assert.equal(usage.unpriced, 4000000, 'a model pi lists no price for is left out, and said so')
})

test('a task title is the first sentence of its goal', () => {
  assert.equal(titleOf('The cart gets its own screen. The cat opens it from the header.'), 'The cart gets its own screen')
  assert.equal(titleOf('Fix the "v1.2" banner'), 'Fix the "v1.2" banner')
  assert.equal(titleOf(null), null)
})

// The server's lifecycle

test('enki dashboard starts the server from any folder, and a second call reuses it', async t => {
  const project = makeProject()
  const dash = dashboardFor(t, project)
  const first = dash.run([], project.base)
  assert.equal(first.code, 0, first.err)
  assert.match(first.out, new RegExp(`Started: http://localhost:${dash.port}/`))
  const { pid } = await dash.health()
  const second = dash.run([], project.base)
  assert.match(second.out, /Running:/)
  assert.equal((await dash.health()).pid, pid)
  assert.match(dash.run(['status']).out, new RegExp(`running at http://localhost:${dash.port}/ \\(pid ${pid}`))
  assert.equal(JSON.parse(readFileSync(dash.infoPath, 'utf8')).pid, pid)
  assert.match(dash.run(['stop']).out, /stopped/)
  assert.equal(await dash.health(), null)
  assert.equal(existsSync(dash.infoPath), false)
  assert.match(dash.run(['status']).out, /not running/)
})

test('the dashboard restarts after it was killed', async t => {
  const project = makeProject()
  const dash = dashboardFor(t, project)
  dash.run()
  const { pid } = await dash.health()
  process.kill(pid, 'SIGKILL')
  assert.ok(await waitFor(async () => (await dash.health()) === null))
  const again = dash.run()
  assert.match(again.out, /Started/)
  assert.notEqual((await dash.health()).pid, pid)
})

test('an older dashboard is replaced by the current one', async t => {
  const project = makeProject()
  const dash = dashboardFor(t, project)
  const old = spawn(process.execPath, [join(repoRoot, 'dashboard/server.mjs')], { env: { ...dash.fullEnv, ENKI_DASHBOARD_BUILD: 'old' }, stdio: 'ignore', detached: true })
  old.unref()
  dash.pids.add(old.pid)
  assert.ok(await waitFor(async () => (await dash.health())?.build === 'old'))
  const result = dash.run()
  assert.match(result.out, /Updated and restarted/)
  const now = await dash.health()
  assert.notEqual(now.build, 'old')
  assert.notEqual(now.pid, old.pid)
})

test('two starts at once leave one server', async t => {
  const project = makeProject()
  const dash = dashboardFor(t, project)
  const start = () =>
    new Promise(resolve => {
      const child = spawn(process.execPath, [enkiBin, 'dashboard'], { cwd: project.root, env: dash.fullEnv })
      let out = ''
      child.stdout.on('data', chunk => (out += chunk))
      child.on('close', code => resolve({ code, out }))
    })
  const results = await Promise.all([start(), start(), start()])
  dash.remember()
  for (const result of results) assert.equal(result.code, 0)
  assert.ok(results.some(result => /Started/.test(result.out)))
  const { pid } = await dash.health()
  assert.equal(JSON.parse(readFileSync(dash.infoPath, 'utf8')).pid, pid)
})

test('the dashboard exits when idle, but not while a task is open', async t => {
  const idle = makeProject()
  const quiet = dashboardFor(t, idle, { ENKI_DASHBOARD_IDLE_MS: '600' })
  quiet.run()
  assert.ok(await quiet.health())
  assert.ok(await waitFor(async () => (await quiet.health()) === null, 6000), 'idle server should exit')

  const busy = makeProject()
  busy.enki(['task', 'new', 'demo'])
  const dash = dashboardFor(t, busy, { ENKI_DASHBOARD_IDLE_MS: '600' })
  dash.run()
  await sleep(2000)
  assert.ok(await dash.health(), 'a server with an open task stays up')
})

test('the port taken by another program is reported, not fought over', async t => {
  const project = makeProject()
  const dash = dashboardFor(t, project)
  // In its own process: this one is blocked while the CLI runs.
  const other = spawn(process.execPath, ['-e', `require('node:http').createServer((q, s) => s.end('hello')).listen(${dash.port}, '127.0.0.1')`], { stdio: 'ignore' })
  t.after(() => other.kill())
  assert.ok(await waitFor(async () => (await dash.get('/').catch(() => null))?.body === 'hello'))
  const result = dash.run()
  assert.equal(result.code, 1)
  assert.match(result.err, /used by another program/)
})

test('workers cannot run enki dashboard, and tests keep it off', async t => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const dash = dashboardFor(t, project)
  const result = dash.run([], project.root, project.asWorker('coder'))
  assert.equal(result.code, 1)
  assert.match(result.err, /Workers can't run "enki dashboard"/)
  assert.match(project.enki(['dashboard']).out, /turned off/)
})

// Safety

test('the server answers only its own host name, has no CORS, and writes nothing but settings', async t => {
  const project = makeProject()
  const dash = dashboardFor(t, project)
  dash.run()
  assert.equal((await dash.get('/api/projects', { headers: { host: `evil.example:${dash.port}` } })).status, 403)
  assert.equal((await dash.get('/', { headers: { host: 'localhost' } })).status, 403)
  const ok = await dash.get('/api/projects', { headers: { origin: 'http://evil.example' } })
  assert.equal(ok.status, 200)
  assert.equal(Object.keys(ok.headers).some(name => name.startsWith('access-control-')), false)
  assert.equal((await dash.get('/api/shutdown', { method: 'POST' })).status, 403)
  assert.equal((await dash.get('/api/shutdown', { method: 'POST', headers: { 'x-enki-token': 'wrong' } })).status, 403)
  assert.equal((await dash.get('/api/projects', { method: 'PUT' })).status, 405)
  assert.ok(await dash.health(), 'still running')
  const page = await dash.get('/')
  assert.equal(page.status, 200)
  assert.match(page.headers['content-security-policy'], /default-src 'self'/)
  assert.equal((await dash.get('/app.js')).status, 200)
  assert.equal((await dash.get('/../server.mjs')).status, 404)
})

// What it shows

test('context windows are the ones pi lists, and a session seen past one had more', t => {
  const before = process.env.ENKI_PI_BIN
  process.env.ENKI_PI_BIN = join(repoRoot, 'tests/helpers/fake-pi.mjs')
  t.after(() => (before === undefined ? delete process.env.ENKI_PI_BIN : (process.env.ENKI_PI_BIN = before)))
  assert.equal(windowFor('anthropic/claude-opus-5-5'), 1000000)
  assert.equal(windowFor('local/tiny'), 32000)
  assert.equal(windowFor('unlisted/model'), 200000, 'a model pi does not list gets the usual size')
  assert.equal(windowFor(null), 200000)
  assert.equal(windowFor('anthropic/claude-haiku-4-5', 250000), 1000000, 'a session past its window had a larger one')
})

test('the scout and orchestrator steps are done without anyone ticking them', () => {
  const project = makeProject({ repos: [{ path: 'web', test: ['true'], url: 'http://localhost:4321', testGlobs: ['tests/**'], devServer: { managedBy: 'user' } }] })
  assert.equal(project.enki(['task', 'new', 'demo']).code, 0)
  project.approve()
  const steps = () => Object.fromEntries(project.state('demo').steps.map(step => [step.n, step.status]))
  assert.equal(steps()[1], 'done', 'the scout reported before the plan existed')
  assert.equal(steps()[6], 'todo')
  assert.equal(project.enki(['phase', 'done', '--abandon']).code, 0)
  assert.equal(steps()[6], 'todo', 'an abandoned task did not do its report')
})

test('the task view follows agents, steps, tokens and activity', async t => {
  const project = makeProject({ repos: [{ path: 'web', test: ['true'], url: 'http://localhost:4321', testGlobs: ['tests/**'], devServer: { managedBy: 'user' } }] })
  const orchestratorFile = join(project.base, 'sessions', 'orchestrator.jsonl')
  assert.equal(project.enki(['task', 'new', 'demo'], { PI_SESSION_ID: 'orch', PI_SESSION_FILE: orchestratorFile }).code, 0)
  project.approve('# Plan\n', {}, { spec: '# Spec\n\n## Goal\n\nShoppers see a cart page. It lists what they picked.\n\n## Acceptance criteria\n\n1. It lists them.\n\n## Public interface\n\nNone.\n' })
  assert.equal(project.enki(['team', 'start']).code, 0)
  project.report('demo', 'tests.md')
  const at = new Date().toISOString()
  transcript(join(project.taskDir('demo'), 'sessions', 'coder'), [usageLine('c1', at, { input: 100, cacheWrite: 2000, cacheRead: 40000, output: 900, cost: 0.0182 })])
  transcript(orchestratorFile, [usageLine('o1', at, { input: 10, cacheWrite: 500, cacheRead: 9000, output: 300, cost: 0.01034 }, 'claude-opus-5-5')])
  // Still working when the ask returns.
  project.herdr.script(script => {
    script.wait = { 'coder-demo': ['timeout'] }
  })
  assert.equal(project.enki(['ask', 'coder', project.brief()]).code, 4)
  project.hook('pre-tool-use', { tool_name: 'Edit', tool_input: { file_path: join(project.root, 'web/src/cart.js') } }, project.asWorker('coder'))
  project.hook('pre-tool-use', { tool_name: 'Read', tool_input: { file_path: join(project.root, 'web/src/cart.js') } }, project.asWorker('coder'))

  const dash = dashboardFor(t, project)
  dash.run()
  const id = project.state('demo').id
  const detail = async () => (await dash.get(`/api/projects/proj1/tasks/${id}`)).json()

  let task = await detail()
  assert.equal(task.title, 'Shoppers see a cart page')
  assert.equal(task.status, 'running')
  const coder = task.agents.find(agent => agent.role === 'coder')
  assert.equal(coder.state, 'running')
  assert.deepEqual(coder.step, { n: 3, text: 'Implement', status: 'active' })
  assert.equal(coder.calls, 2)
  assert.deepEqual(rounded(coder).usage, { input: 100, cacheWrite: 2000, cacheRead: 40000, output: 900, cost: 0.0182, unpriced: 0 })
  assert.equal(coder.context, 42100)
  assert.equal(coder.contextWindow, 200000, 'a model pi does not list gets the usual window')
  const lead = task.agents.find(agent => agent.role === 'orchestrator')
  assert.equal(lead.state, 'running')
  assert.equal(rounded(lead).usage.cost, 0.01034, 'the cost is the one pi charged')
  assert.equal(lead.model, 'anthropic/claude-opus-5-5')
  assert.deepEqual(rounded(task.stats).usage, { input: 110, cacheWrite: 2500, cacheRead: 49000, output: 1200, cost: 0.02854, unpriced: 0 })
  assert.equal(task.now, 'Working: Coder', 'the phase says coding throughout: the line says who is at work')
  assert.equal(task.steps.find(step => step.n === 3).status, 'active')
  assert.ok(task.feed.some(item => item.role === 'coder' && /step 3, Implement: in progress/.test(item.text)))

  // A blocked agent needs the user, and says so.
  project.herdr.script((script, state) => {
    state.agents['tester-demo'].status = 'blocked'
  })
  assert.ok(await waitFor(async () => (await detail()).status === 'needs-you'))
  task = await detail()
  assert.equal(task.agents.find(agent => agent.role === 'tester').state, 'needs-you')
  assert.ok(task.alerts.some(alert => alert.word === 'Needs you:' && /Tester/.test(alert.text)))

  // A report finishes the step.
  project.herdr.script((script, state) => {
    state.agents['tester-demo'].status = 'idle'
  })
  assert.equal(project.enki(['wait', 'coder']).code, 0)
  assert.ok(await waitFor(async () => (await detail()).steps.find(step => step.n === 3).status === 'done'))
  // herdr is polled, so its state can trail the files by one poll.
  assert.ok(await waitFor(async () => (await detail()).agents.find(agent => agent.role === 'coder').state === 'done'))
  assert.equal((await detail()).stats.stepsDone, 2, 'the scout step and step 3')

  // A vanished agent on an open task is an error.
  project.herdr.script((script, state) => {
    state.agents['reviewer-demo'].gone = true
  })
  assert.ok(await waitFor(async () => (await detail()).agents.find(agent => agent.role === 'reviewer').state === 'error'))
})

test('settings save only from our own page, with its token, as JSON, over the latest file', async t => {
  const project = makeProject()
  mkdirSync(project.env.ENKI_HOME, { recursive: true })
  writeFileSync(join(project.env.ENKI_HOME, 'projects.json'), JSON.stringify({ proj1: { root: project.root, lastUsedAt: new Date().toISOString() } }))
  const dash = dashboardFor(t, project, { ENKI_PI_BIN: 'false' })
  dash.run()
  const origin = `http://localhost:${dash.port}`
  const editToken = dash.key()
  const read = (await dash.get('/api/projects/proj1/settings')).json()
  assert.equal(read.values.timeouts.coder, 30)
  assert.deepEqual([read.options.models.source, read.options.models.models], ['none', []], 'without pi, no models are offered')
  assert.equal((await dash.get('/api/projects/proj1/skills')).status, 200)
  assert.equal((await dash.get('/api/projects/nope/settings')).status, 404)

  const body = JSON.stringify({ base: read.hash, changes: { 'timeouts.coder': 45 } })
  const save = (headers, payload = body) => dash.get('/api/projects/proj1/settings', { method: 'POST', body: payload, headers: { 'content-type': 'application/json', origin, 'x-enki-edit': editToken, ...headers } })
  assert.equal((await save({ origin: 'http://evil.example' })).status, 403)
  assert.equal((await save({ origin: '' })).status, 403)
  assert.equal((await save({ 'x-enki-edit': 'wrong' })).status, 403)
  assert.equal((await save({ 'content-type': 'text/plain' })).status, 415)
  assert.equal((await save({}, 'x'.repeat(600 * 1024))).status, 413)
  assert.equal((await save({}, '{nope')).status, 400)
  assert.equal((await dash.get('/api/projects/nope/settings', { method: 'POST', body, headers: { 'content-type': 'application/json', origin, 'x-enki-edit': editToken } })).status, 404)
  const invalid = await save({}, JSON.stringify({ base: read.hash, changes: { 'timeouts.coder': 0, permissionMode: 'dontAsk' } }))
  assert.equal(invalid.status, 422)
  assert.deepEqual(invalid.json().problems.map(item => item.path), ['timeouts.coder', 'permissionMode'])
  const config = () => JSON.parse(readFileSync(join(project.root, '.enki-pi/config.json'), 'utf8'))
  assert.equal(config().timeouts, undefined, 'refused saves write nothing')

  const ok = await save({})
  assert.equal(ok.status, 200)
  assert.equal(config().timeouts.coder, 2700000)
  assert.equal((await save({})).status, 409, 'the page’s copy is now stale')
  assert.equal((await dash.get('/api/projects/proj1/settings', { method: 'PUT' })).status, 405)
})

test('enki dashboard link names the task this pane orchestrates, for the band above its prompt', () => {
  const project = makeProject()
  const link = (env = {}) => {
    // The harness turns the dashboard off; with it off, there's no band either.
    const result = project.enki(['dashboard', 'link'], { ENKI_DASHBOARD: 'on', ...env })
    return result.code === 0 ? JSON.parse(result.out) : { refused: result.err }
  }
  assert.deepEqual(link(), { url: 'http://localhost:4748/', task: null }, 'no task yet')
  project.enki(['task', 'new', 'demo'])
  const { task } = link()
  const state = project.state('demo')
  assert.deepEqual(task, { slug: 'demo', phase: state.phase, url: `http://localhost:4748/#/p/proj1/t/${encodeURIComponent(state.id)}` })
  assert.equal(link({ HERDR_PANE_ID: 'w1:other' }).task, null, 'another pane has no task of its own')
  assert.match(link({ ENKI_PI_ROLE: 'coder' }).refused, /Workers can't run "enki dashboard"/, 'so workers never show the band')
  assert.equal(link({ ENKI_DASHBOARD: 'off' }).task, null)
  project.enki(['phase', 'done', '--abandon'])
  assert.equal(link().task, null, 'a finished task hides it')
})

test('the library is read openly, but copies, imports and saves go through the write guard', async t => {
  const project = makeProject()
  mkdirSync(project.env.ENKI_HOME, { recursive: true })
  writeFileSync(join(project.env.ENKI_HOME, 'projects.json'), JSON.stringify({ proj1: { root: project.root, lastUsedAt: new Date().toISOString() } }))
  const dash = dashboardFor(t, project, { ENKI_PI_BIN: 'false' })
  dash.run()
  const origin = `http://localhost:${dash.port}`
  const editToken = dash.key()
  const library = (await dash.get('/api/projects/proj1/library')).json()
  assert.deepEqual(library.workflows.map(item => item.id).sort(), ['full', 'map', 'quick-fix', 'research'])
  assert.equal(library.current, 'full')
  assert.deepEqual(library.roles.map(role => role.id), ['scout', 'spec-writer', 'planner', 'coder', 'tester', 'qa', 'reviewer', 'mapper'])
  const exported = await dash.get('/api/projects/proj1/library/export/quick-fix')
  assert.match(exported.headers['content-disposition'], /attachment; filename="quick-fix\.enki-workflow\.json"/)
  assert.equal((await dash.get('/api/projects/proj1/library/export/nope')).status, 404)

  const post = (body, headers = {}) => dash.get('/api/projects/proj1/library', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin, 'x-enki-edit': editToken, ...headers } })
  assert.equal((await post({ action: 'copy', id: 'full', newId: 'mine' }, { origin: 'http://evil.example' })).status, 403)
  assert.equal((await post({ action: 'copy', id: 'full', newId: 'mine' }, { 'x-enki-edit': 'wrong' })).status, 403)
  assert.equal((await post({ action: 'copy', id: 'full', newId: 'mine' })).status, 200)
  assert.equal((await post({ action: 'copy', id: 'full', newId: 'mine' })).status, 409, 'never over an existing one')

  const bundle = exported.json()
  bundle.workflow.id = 'shared'
  const inspected = (await post({ action: 'inspect', bundle })).json()
  assert.deepEqual(inspected.problems, [])
  assert.equal((await post({ action: 'import', bundle })).status, 400, 'an import needs the user’s click')
  assert.equal((await post({ action: 'import', bundle, approve: true })).status, 200)

  const broken = { ...bundle.workflow, id: 'broken', edges: bundle.workflow.edges.filter(edge => edge.on !== 'approve') }
  assert.match((await post({ action: 'validate', workflow: broken })).json().problems.join(' '), /End can't be reached|end: can't be reached/)
  const refused = await post({ action: 'save', workflow: broken })
  assert.equal(refused.status, 422, 'a workflow that can’t run is never saved')
  assert.equal((await post({ action: 'save', workflow: { ...bundle.workflow, id: 'full' }, replace: true })).status, 409, 'enki’s own can’t be overwritten')
  assert.equal((await post({ action: 'save', workflow: { ...bundle.workflow, name: 'Shared, edited' }, replace: true })).status, 200)
  assert.equal(JSON.parse(readFileSync(join(project.env.ENKI_HOME, 'library/workflows/shared.json'), 'utf8')).name, 'Shared, edited')
  const placed = { ...bundle.workflow, layout: { start: { x: 0, y: 40 }, planner: { x: 160, y: 40 } } }
  assert.equal((await post({ action: 'save', workflow: placed, replace: true })).status, 200)
  assert.deepEqual(JSON.parse(readFileSync(join(project.env.ENKI_HOME, 'library/workflows/shared.json'), 'utf8')).layout.planner, { x: 160, y: 40 }, 'the studio’s positions are kept')
  for (const file of ['/graph.js', '/studio.js']) assert.equal((await dash.get(file)).status, 200, file)
  assert.equal((await dash.get('/editor.js')).status, 404, 'the old editor is gone')
})

test('the Agents page reads every agent openly, and creates, exports and removes them through the write guard', async t => {
  const project = makeProject()
  mkdirSync(project.env.ENKI_HOME, { recursive: true })
  writeFileSync(join(project.env.ENKI_HOME, 'projects.json'), JSON.stringify({ proj1: { root: project.root, lastUsedAt: new Date().toISOString() } }))
  const dash = dashboardFor(t, project, { ENKI_PI_BIN: 'false' })
  dash.run()
  const origin = `http://localhost:${dash.port}`
  const editToken = dash.key()
  const read = (await dash.get('/api/projects/proj1/agents')).json()
  assert.deepEqual(read.agents.map(agent => agent.id), ['scout', 'spec-writer', 'planner', 'coder', 'tester', 'qa', 'reviewer', 'mapper'])
  assert.deepEqual(read.agents.find(agent => agent.id === 'coder').usedBy.map(item => item.id).sort(), ['full', 'quick-fix'])
  assert.match(read.template, /^---\nname: my-agent/)
  const post = (body, headers = {}) => dash.get('/api/projects/proj1/agents', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin, 'x-enki-edit': editToken, ...headers } })
  const agent = { id: 'docs', name: 'Docs', capabilities: { write: 'none', browser: true }, outcomes: [{ id: 'done', description: 'Done' }] }
  const instructions = '---\nname: docs\ndescription: Docs\n---\n\n# Docs\n'
  assert.equal((await post({ action: 'save', agent, instructions, creating: true }, { origin: 'http://evil.example' })).status, 403)
  assert.match((await post({ action: 'validate', agent, creating: true })).json().warnings.join(' '), /browser but can't start the dev server/)
  assert.equal((await post({ action: 'save', agent: { ...agent, id: 'coder' }, instructions, creating: true })).status, 409, 'enki’s own can’t be replaced')
  assert.equal((await post({ action: 'save', agent, instructions, creating: true })).status, 200)
  assert.ok(existsSync(join(project.env.ENKI_HOME, 'library/agents/docs/AGENT.md')))
  const exported = await dash.get('/api/projects/proj1/agents/export/docs')
  assert.match(exported.headers['content-disposition'], /filename="docs\.enki-agent\.json"/)
  assert.equal(exported.json().format, 'enki-agent')
  assert.equal((await post({ action: 'import', bundle: exported.json() })).status, 400, 'an import needs the user’s click')
  assert.equal((await post({ action: 'delete', id: 'docs' })).status, 200)
  assert.equal(existsSync(join(project.env.ENKI_HOME, 'library/agents/docs')), false)
  assert.equal((await post({ action: 'import', bundle: exported.json(), approve: true })).status, 200)
  assert.equal((await dash.get('/agents.js')).status, 200)
  // Enki's own agents take a choice of tools; the user's save theirs with the agent.
  const qa = async () => (await dash.get('/api/projects/proj1/agents')).json().agents.find(item => item.id === 'qa').tools
  assert.equal((await post({ action: 'tools', id: 'qa', tools: ['grep', 'mcp__figma__*'] })).status, 200)
  assert.deepEqual(await qa(), ['grep', 'mcp__figma__*'])
  for (const tools of [['a,b'], ['*'], ['enki_phase'], 'grep']) assert.equal((await post({ action: 'tools', id: 'qa', tools })).status, 400, String(tools))
  assert.equal((await post({ action: 'tools', id: 'docs', tools: [] })).status, 400)
  assert.equal((await post({ action: 'tools', id: 'qa', tools: null })).status, 200)
  assert.equal(await qa(), undefined)
  const shared = { ...exported.json(), agent: { ...exported.json().agent, id: 'design', name: 'Design', tools: ['mcp__figma__*'] } }
  assert.equal((await post({ action: 'inspect', bundle: shared })).json().agents[0].uses, 'Uses mcp__figma__*', 'an import says which tools it brings')
  const failed = (await dash.get('/api/tools')).json()
  assert.match(failed.error, /didn’t list its tools/)
})

test('the task view gets its workflow’s graph, where the run is, and how to draw each step', async t => {
  const project = makeProject({ repos: [{ path: 'web', test: ['true'], url: 'http://localhost:4321', testGlobs: ['tests/**'], devServer: { managedBy: 'user' } }] })
  project.enki(['task', 'new', 'demo'])
  project.approve('# Plan\n')
  project.enki(['team', 'start'])
  project.write(join(project.taskDir('demo'), 'spec.md'), '# Spec\n')
  project.herdr.script(script => { script.report = { 'qa-demo': ['blocked'] } })
  project.enki(['ask', 'coder', project.brief()])
  project.enki(['ask', 'qa', project.brief()])
  const dash = dashboardFor(t, project)
  dash.run()
  const detail = (await dash.get(`/api/projects/proj1/tasks/${encodeURIComponent(project.state('demo').id)}`)).json()
  const node = id => detail.workflow.nodes.find(item => item.id === id)
  assert.equal(detail.workflow.id, 'full')
  assert.deepEqual([node('coder').status, node('coder').outcome, node('coder').visits], ['idle', 'done', 1])
  assert.deepEqual([node('qa').status, node('qa').reason], ['handed-off', 'blocked'])
  assert.deepEqual([node('verify').status, node('verify').label], ['queued', 'Tests'])
  assert.deepEqual([node('scout').phase, node('planner').phase, node('coder').phase], ['before', 'before', 'after'])
  assert.deepEqual([node('start').status, node('approval').status, node('end').status], ['done', 'done', 'idle'])
  assert.deepEqual(node('qa').outcomes, ['pass', 'bug', 'blocked'], 'unwired outcomes are known, to mark them')
  assert.equal(detail.workflow.edges.find(edge => edge.from === 'coder' && edge.on === 'done').taken, 1)
  assert.equal(detail.roles.qa.pattern, 'stripes')
  assert.ok(detail.alerts.some(alert => /QA handed its work over \(blocked\)/.test(alert.text)))
  assert.ok(detail.feed.some(item => item.role === 'qa' && /went to the orchestrator \(blocked\)/.test(item.text)))
})

test('a task from before workflows shows its own five agents and no graph, whatever its old team field says', async t => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const path = join(project.taskDir('demo'), 'state.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  // As tasks were saved before workflows: no run, no workflow, and the plan's old team size.
  for (const key of ['run', 'workflow', 'workflowProblems']) delete state[key]
  state.team = 'full'
  writeFileSync(path, JSON.stringify(state))
  const dash = dashboardFor(t, project)
  dash.run()
  const detail = (await dash.get(`/api/projects/proj1/tasks/${encodeURIComponent(state.id)}`)).json()
  assert.deepEqual(detail.agents.map(agent => agent.role), ['orchestrator', 'scout', 'coder', 'tester', 'qa', 'reviewer'])
  assert.equal(detail.workflow, null)
  assert.equal(project.enki(['status']).code, 0, 'the CLI reads it too')
})

test('the project view lists tasks, finished days and tokens by role', async t => {
  const project = makeProject()
  const orchestratorFile = join(project.base, 'sessions', 'orchestrator.jsonl')
  project.enki(['task', 'new', 'demo'], { PI_SESSION_ID: 'orch', PI_SESSION_FILE: orchestratorFile })
  const at = new Date().toISOString()
  transcript(orchestratorFile, [usageLine('o1', at, { cacheWrite: 700, output: 300, cost: 0.00475 })])
  project.enki(['phase', 'done', '--abandon'])
  const dash = dashboardFor(t, project)
  dash.run()
  const list = (await dash.get('/api/projects')).json()
  assert.equal(list.projects.length, 1)
  assert.equal(list.projects[0].id, 'proj1')
  assert.equal(list.projects[0].tasks[0].status, 'abandoned')
  const detail = (await dash.get('/api/projects/proj1')).json()
  assert.equal(detail.tasks[0].usage.input, 0)
  assert.equal(detail.tasks[0].usage.cacheWrite, 700, 'each kind of token apart')
  assert.equal(detail.tasks[0].usage.output, 300)
  assert.equal(detail.heatmap.length, 53 * 7)
  assert.equal(detail.tokensByDay.length, 90)
  assert.equal(rounded({ usage: detail.tokensByDay.at(-1).roles.orchestrator }).usage.cost, 0.00475)
  assert.equal(detail.heatmap.reduce((sum, day) => sum + day.count, 0), 0, 'abandoned tasks are not counted as finished')
  assert.equal(detail.settings, undefined, 'settings have their own page')
  assert.equal((await dash.get('/api/projects/nope')).status, 404)
  assert.equal((await dash.get('/api/projects/proj1/tasks/nope')).status, 404)
})

test('the orchestrator session is recorded at session start, for its bound task', () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'], { PI_SESSION_ID: 'session-orchestrator' })
  assert.ok(project.events('demo').some(event => event.type === 'orchestrator.session' && event.data.session === 'session-orchestrator'))
  project.hook('session-start', { source: 'clear', session_id: 'after-clear' })
  assert.ok(project.events('demo').some(event => event.type === 'orchestrator.session' && event.data.session === 'after-clear' && event.data.source === 'clear'))
})

test('every tool call is logged for the dashboard, without changing the policy', () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const allowed = project.hook('pre-tool-use', { tool_name: 'Grep', tool_input: { pattern: 'cart' } }, project.asWorker('scout'))
  assert.equal(allowed.json, null)
  const denied = project.hook('pre-tool-use', { tool_name: 'Bash', tool_input: { command: 'git push' } }, project.asWorker('coder'))
  assert.equal(denied.json.hookSpecificOutput.permissionDecision, 'deny')
  const log = readFileSync(join(project.taskDir('demo'), 'activity.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(log.map(entry => [entry.role, entry.tool]), [['scout', 'Grep'], ['coder', 'Bash']])
  assert.equal(log[1].target, 'git push')
})

test('on KDE, opening the dashboard asks KWin to raise the page’s window; elsewhere it does nothing', async () => {
  const { isKde, kwinScript, PAGE_TITLE, raiseDashboardWindow } = await import('../src/focus.mjs')
  assert.equal(isKde({ XDG_CURRENT_DESKTOP: 'KDE' }), process.platform === 'linux')
  assert.equal(isKde({ XDG_CURRENT_DESKTOP: 'GNOME' }), false)
  const pattern = new RegExp(PAGE_TITLE)
  for (const title of ['dark-mode · Enki — Helium', 'Settings · melda · Enki', 'Enki dashboard']) assert.match(title, pattern)
  assert.doesNotMatch('fish ~/Projects/enki', pattern, 'a terminal in the enki folder is not the page')
  const script = kwinScript()
  assert.match(script, /workspace\.activeWindow = target/)
  assert.match(script, /workspace\.currentDesktop = target\.desktops\[0\]/, 'it switches to the window’s desktop')
  const before = process.env.XDG_CURRENT_DESKTOP
  process.env.XDG_CURRENT_DESKTOP = 'GNOME'
  try {
    assert.equal(await raiseDashboardWindow({ delays: [0] }), false)
  } finally {
    if (before === undefined) delete process.env.XDG_CURRENT_DESKTOP
    else process.env.XDG_CURRENT_DESKTOP = before
  }
})

test('the band’s button opens the task’s page: --quiet silences the output, never the opening', async t => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const opened = join(project.base, 'opened.txt')
  const opener = join(project.base, 'fake-open')
  writeFileSync(opener, `#!/bin/sh\necho "$1" >> ${opened}\n`, { mode: 0o755 })
  const dash = dashboardFor(t, project)
  const result = dash.run(['--open', '--quiet'], project.root, { ENKI_OPEN_BIN: opener })
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, '', 'quiet')
  assert.ok(await waitFor(() => existsSync(opened)), 'the page was opened')
  const id = project.state('demo').id
  assert.match(readFileSync(opened, 'utf8').trim().replace(/unlock\/\w{32}\//, 'CODE/'), new RegExp(`^http://localhost:${dash.port}/#/CODE/p/proj1/t/${encodeURIComponent(id)}$`), 'with a code that unlocks the browser')
})

test('the project’s tokens are counted by agent type, whatever step or agent ran them', async t => {
  const project = makeProject()
  const at = new Date().toISOString()
  const spend = (task, session, tokens) => {
    const folder = join(project.base, 'sessions', session)
    transcript(folder, [usageLine(`${session}-1`, at, { output: tokens })])
    const path = join(project.taskDir(task), 'state.json')
    const state = JSON.parse(readFileSync(path, 'utf8'))
    state.agents = { ...state.agents, coder: { name: `coder-${task}`, session: folder } }
    // An agent from before types: a test writer, by what it may do.
    if (task === 'mine') state.team.coder = { ...state.team.coder, role: 'docs-tests', name: 'Docs tests', type: undefined, capabilities: { write: 'tests' } }
    writeFileSync(path, JSON.stringify(state))
    project.enki(['phase', 'done', '--abandon'])
  }
  project.enki(['task', 'new', 'theirs'])
  spend('theirs', 'session-coder-a', 300)
  project.enki(['task', 'new', 'mine'])
  spend('mine', 'session-coder-b', 50)
  const dash = dashboardFor(t, project)
  dash.run()
  const detail = (await dash.get('/api/projects/proj1')).json()
  assert.equal(detail.tokensByDay.at(-1).roles.coder.output, 300, 'the coder step’s tokens go to the type of the agent that ran it')
  assert.equal(detail.tokensByDay.at(-1).roles.tester.output, 50)
  for (const key of Object.keys(detail.roles)) assert.ok(['orchestrator', 'scout', 'spec', 'planner', 'coder', 'tester', 'qa', 'reviewer'].includes(key), `${key} is a type`)
  assert.equal(detail.roles.tester.label, 'Tester')
  const task = (await dash.get(`/api/projects/proj1/tasks/${encodeURIComponent(detail.tasks.find(item => item.slug === 'mine').id)}`)).json()
  assert.equal(task.roles.coder.name, 'Docs tests', 'the task view still names the agent, keyed by step id')
})

test('the Map page reads each repo’s codebase map from its checked-out branch, as a graph', async t => {
  const project = makeProject()
  mkdirSync(project.env.ENKI_HOME, { recursive: true })
  writeFileSync(join(project.env.ENKI_HOME, 'projects.json'), JSON.stringify({ proj1: { root: project.root, lastUsedAt: new Date().toISOString() } }))
  const dash = dashboardFor(t, project, { ENKI_PI_BIN: 'false' })
  dash.run()
  assert.deepEqual((await dash.get('/api/projects/proj1/map')).json().nodes.map(node => node.kind), ['empty'], 'a repo with no map yet')
  mkdirSync(join(project.root, 'web/.enki-pi/map/shop'), { recursive: true })
  writeFileSync(join(project.root, 'web/.enki-pi/map/README.md'), '# web\n\n## Areas\n\n- [shop](shop/README.md): the shop\n')
  writeFileSync(join(project.root, 'web/.enki-pi/map/shop/README.md'), '# Shop\n\nFiles: src/\n')
  const map = (await dash.get('/api/projects/proj1/map')).json()
  assert.deepEqual(map.nodes.map(node => [node.id, node.title, node.description]), [['web:README.md', 'web', null], ['web:shop/README.md', 'Shop', 'the shop']])
  assert.deepEqual(map.edges, [{ from: 'web:README.md', to: 'web:shop/README.md', kind: 'tree' }])
  assert.equal((await dash.get('/api/projects/nope/map')).status, 404)
  assert.equal((await dash.get('/map.js')).status, 200)
})

test('with enkid the agents’ states come from the daemon, and a lost daemon shows as errors', async t => {
  const project = makeProject()
  const env = { ENKI_BACKEND: 'rpc', ENKI_PI_BIN: join(repoRoot, 'tests/helpers/fake-pi.mjs'), ENKI_DAEMON_IDLE_MS: '2000', FAKE_PI_DELAY: '1500' }
  t.after(() => project.enki(['daemon', 'stop'], env))
  assert.equal(project.enki(['task', 'new', 'demo'], env).code, 0)
  const dash = dashboardFor(t, project, env)
  dash.run()
  const id = project.state('demo').id
  const agents = async () => (await (await dash.get(`/api/projects/proj1/tasks/${encodeURIComponent(id)}`)).json()).agents
  const scout = async () => (await agents()).find(agent => agent.role === 'scout').state
  assert.equal(await scout(), 'idle')
  // A worker at work shows the tool it is using, from the daemon's own events.
  const home = process.env.ENKI_HOME
  process.env.ENKI_HOME = project.env.ENKI_HOME
  t.after(() => (home === undefined ? delete process.env.ENKI_HOME : (process.env.ENKI_HOME = home)))
  await rpc.submitPrompt('scout-demo', 'go')
  const working = async () => (await agents()).find(agent => agent.role === 'scout')
  assert.ok(await waitFor(async () => (await working()).tool === 'read'))
  assert.equal((await working()).state, 'running')
  assert.ok(await waitFor(async () => (await working()).tool === null && (await working()).state === 'idle'), 'and none when it is done')
  assert.equal(project.enki(['daemon', 'stop'], env).code, 0)
  assert.ok(await waitFor(async () => (await scout()) === 'error'), 'its worker died with the daemon')
})
