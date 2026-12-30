// Starting a task from the dashboard, and talking to its orchestrator there: a real server and enkid, with a fake pi.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chat as chatRoute } from '../src/agents-rpc.mjs'
import { gate } from '../src/gate.mjs'
import { cleanEnv } from '../src/orchestrators.mjs'
import { suggestName } from '../dashboard/public/start.js'
import { DEFAULT_SPEC, fullPlan, makeProject } from './helpers/harness.mjs'
import { call, fakePi, site } from './helpers/site.mjs'

const enkiBin = fileURLToPath(new URL('../bin/enki', import.meta.url))

test('a browser is unlocked once by a code only this user can ask for, and a locked one can only look', async t => {
  const { project, port, key, origin, get, post } = await site(t)
  assert.equal((await get('/api/projects', {})).json().projects[0].id, 'proj1', '/enki-init alone puts a project on the dashboard')
  assert.deepEqual((await get('/api/session', {})).json(), { unlocked: false })
  assert.deepEqual((await get('/api/session')).json(), { unlocked: true })
  assert.equal((await get('/api/projects/proj1/files?q=a', {})).status, 403)
  const refused = await post('/api/projects/proj1/start', { request: 'x', name: 'demo' }, { 'x-enki-edit': '' })
  assert.equal(refused.status, 403)
  assert.match(refused.json().error, /enki dashboard --open/)

  assert.equal((await call(port, '/api/unlock-code', { method: 'POST' })).status, 403)
  const { token } = JSON.parse(readFileSync(join(project.env.ENKI_HOME, 'dashboard.json'), 'utf8'))
  const { code } = (await call(port, '/api/unlock-code', { method: 'POST', headers: { 'x-enki-token': token } })).json()
  const unlock = (headers = { origin }) => call(port, '/api/unlock', { method: 'POST', body: code, headers })
  assert.equal((await unlock({ origin: 'http://localhost:4400' })).status, 403, 'another local site can’t trade the code')
  assert.deepEqual((await unlock()).json(), { key })
  assert.equal((await unlock()).status, 403, 'a code works once')
})

test('agents can’t read enki’s own folder, where the key and enkid’s socket are', async t => {
  const { project, enki } = await site(t)
  assert.equal(enki(['task', 'new', 'demo'], { PI_SESSION_ID: 's' }).code, 0)
  const home = project.env.ENKI_HOME
  const keep = process.env.ENKI_HOME
  process.env.ENKI_HOME = home
  t.after(() => (keep === undefined ? delete process.env.ENKI_HOME : (process.env.ENKI_HOME = keep)))
  const denied = (tool, input) => gate({ call: { tool, input }, cwd: project.root, env: project.asWorker('scout') })
  assert.match(denied('Read', { file_path: join(home, 'dashboard-key') }), /off-limits/)
  assert.match(denied('Grep', { path: home }), /off-limits/)
  assert.match(denied('Bash', { command: `cat ${join(home, 'dashboard.json')}` }), /off-limits/)
  assert.match(denied('Bash', { command: `curl --unix-socket ${join(home, 'enkid.sock')} http://x/chat-send` }), /off-limits/)
  assert.equal(denied('Read', { file_path: join(project.root, 'web/src/a.js') }), null)
})

test('the form starts a task: its branch, its request word for word, its agents and its orchestrator', async t => {
  const { project, get, post, start, chat, until, says, enki } = await site(t)
  const options = (await get('/api/projects/proj1/start')).json()
  assert.equal(options.workflow, 'full')
  assert.deepEqual(options.repos, ['web'])
  assert.deepEqual((await get('/api/projects/proj1/files?q=nothing')).json(), { files: [] })

  assert.match((await start({ request: ' ' })).json().error, /Say what you want/)
  assert.match((await start({ name: 'Not A Name' })).json().error, /lowercase/)
  assert.equal((await start({ workflow: '--by' })).status, 422, 'nothing from the form can be a flag')
  const wrong = await start({ workflow: 'nope' })
  assert.equal(wrong.status, 409)
  assert.match(wrong.json().error, /no workflow "nope"/, 'enki’s own reason')
  assert.deepEqual((await get('/api/projects/proj1')).json().tasks, [], 'and nothing is left behind')

  const words = 'Make the button blue\n\n- `$(rm -rf /)` is not a command, --nor is this'
  const made = await start({ request: words })
  assert.equal(made.status, 200, made.text)
  const { task, warning } = made.json()
  assert.equal(warning, null)
  assert.equal(readFileSync(join(project.taskDir('demo'), 'request.md'), 'utf8'), `# Request\n\n${words}\n`)
  const state = project.state('demo')
  assert.equal(state.chat.session, state.orchestratorPane)
  assert.ok(state.agents.scout, 'the first agents run')

  const seen = await until(task, says(/^Heard: /))
  const first = seen.items.find(item => item.kind === 'user')
  assert.equal(first.skill, 'enki-task')
  assert.equal(first.text, words, 'the page shows the request, not the skill')
  assert.match(first.aside, /task demo exists already/)
  assert.equal(seen.mode, 'dashboard')

  // A second look sends only what is new, and nothing twice.
  assert.equal((await post(chat(task), { action: 'send', text: 'hello' })).status, 200)
  const more = await until(task, says(/Heard: hello/))
  assert.equal(new Set(more.items.map(item => item.id)).size, more.items.length)
  assert.equal((await get(chat(task), {})).status, 403, 'a locked browser can’t read the chat')
  assert.equal((await get('/api/projects/proj1/tasks/..%2f..%2fx/chat')).status, 404)

  assert.equal((await start()).status, 409, 'the name is taken while it is open')
  assert.equal((await get('/api/projects/proj1/tasks/' + task)).json().dashboard, true)

  // A terminal that resumes the task takes it over.
  assert.equal(enki(['resume', 'demo'], { HERDR_PANE_ID: 'terminal' }).code, 0)
  const taken = await until(task, ({ mode }) => mode === 'terminal')
  assert.equal(taken.chat, null)
  assert.match((await post(chat(task), { action: 'send', text: 'x' })).json().error, /runs in a terminal/)
})

test('messages, commands and interrupting work as in pi’s own input box', async t => {
  const { post, start, chat, until, says } = await site(t)
  const { task } = (await start()).json()
  await until(task, says(/^Heard: /))
  const act = body => post(chat(task), body)

  assert.equal((await act({ action: 'send', text: 'slow one' })).status, 200)
  const busy = await until(task, ({ chat }) => chat?.status === 'working' && chat.live)
  assert.equal(busy.chat.live.blocks[0].text, 'Working on it', 'the reply shows as it is written')
  await act({ action: 'send', text: 'and this' })
  await until(task, ({ chat }) => chat?.queue.steering.includes('and this'))
  assert.deepEqual((await act({ action: 'abort' })).json().queued, ['and this'], 'what was queued comes back')
  await until(task, ({ chat }) => chat?.status === 'idle')

  await act({ action: 'send', text: '!git status' })
  const shell = await until(task, ({ items }) => items.some(item => item.kind === 'bash'))
  assert.deepEqual([shell.items.at(-1).command, shell.items.at(-1).text], ['git status', 'ran git status'])

  assert.deepEqual((await act({ action: 'commands' })).json().commands.map(item => item.name), ['enki-approve', 'skill:tidy'], 'none that would start another task')
  assert.match((await act({ action: 'send', text: '/new' })).json().error, /only in a terminal/)
  assert.equal((await act({ action: 'send', text: '/thinking loud' })).status, 422)
  assert.equal((await act({ action: 'send', text: '/thinking low' })).status, 200)
  assert.equal((await act({ action: 'send', text: '/model anthropic/claude-haiku-4-5' })).status, 200)
  await until(task, ({ chat }) => chat?.thinking === 'low' && chat.model === 'anthropic/claude-haiku-4-5')
  assert.equal((await act({ action: 'send', text: '', images: [{ mimeType: 'text/html', data: '' }] })).status, 422)
})

test('pictures go to the orchestrator, and are kept as files the agents can read', async t => {
  const { project, post, start, chat, until, says } = await site(t)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  const picture = { mimeType: 'image/png', data: png.toString('base64') }
  assert.equal((await start({ images: [{ mimeType: 'image/svg+xml', data: '' }] })).status, 422)
  assert.equal((await start({ images: 'x' })).status, 400)
  const { task } = (await start({ images: [picture] })).json()
  const dir = project.taskDir('demo')
  assert.deepEqual(readFileSync(join(dir, 'pictures/1.png')), png)
  assert.ok(readFileSync(join(dir, 'request.md'), 'utf8').startsWith('# Request\n\nMake the button blue\n'))
  assert.ok(readFileSync(join(dir, 'request.md'), 'utf8').includes(`- ${join(dir, 'pictures/1.png')}`), 'where the scout and the spec writer look')
  await until(task, says(/^Heard: .*Make the button blue.*\[1 picture\]$/s))
  assert.equal((await post(chat(task), { action: 'send', text: 'like this', images: [picture, { ...picture, mimeType: 'image/jpeg' }] })).status, 200)
  const seen = await until(task, says(/Heard: like this.*\[2 pictures\]$/s))
  assert.match(seen.items.findLast(item => item.kind === 'user').aside, /pictures\/2\.png, .*pictures\/3\.jpg: name them in a brief/)
})

test('a question is answered with a click, or in the user’s own words', async t => {
  const { get, post, start, chat, until, says } = await site(t)
  const { task } = (await start()).json()
  await until(task, says(/^Heard: /))
  await post(chat(task), { action: 'send', text: 'ask me' })
  const asked = await until(task, ({ chat }) => chat?.dialog)
  assert.equal(asked.chat.dialog.title, 'Which color?')
  assert.deepEqual(asked.chat.dialog.options, ['Red\nLike a tomato', 'Blue', 'Type my own answer'])
  const status = async () => (await get('/api/projects')).json().projects[0].tasks[0].status
  for (let tries = 0; tries < 40 && (await status()) !== 'needs-you'; tries++) await new Promise(done => setTimeout(done, 100))
  assert.equal(await status(), 'needs-you')
  assert.equal((await get('/api/projects')).json().projects[0].tasks[0].needs, 'The orchestrator asked you something')
  await post(chat(task), { action: 'answer', id: asked.chat.dialog.id, value: 'Red\nLike a tomato' })
  await until(task, says(/The user's answer: "Red"/))
  assert.equal((await post(chat(task), { action: 'answer', id: asked.chat.dialog.id, value: 'Blue' })).status, 502, 'an answered question is gone')

  await post(chat(task), { action: 'send', text: 'ask me again' })
  const again = await until(task, ({ chat }) => chat?.dialog)
  await post(chat(task), { action: 'answer', id: again.chat.dialog.id, value: 'Type my own answer', then: 'Green, please' })
  await until(task, says(/The user's answer: "Green, please"/))
})

test('the spec and the plan are approved on the page, and changes go back in the user’s words', async t => {
  const { project, enki, post, start, chat, until, says } = await site(t)
  const { task } = (await start()).json()
  await until(task, says(/^Heard: /))
  const dir = project.taskDir('demo')
  const as = { HERDR_PANE_ID: project.state('demo').orchestratorPane }
  const ask = step => {
    const result = enki(['ask', step, project.brief()], as)
    assert.equal(result.code, 0, result.err + result.out)
  }
  const report = (step, outcome) => {
    // The fake worker reports nothing: its outcome is recorded as the user's, which routes it the same way.
    const result = enki(['outcome', step, outcome, '--by', 'user'], as)
    assert.equal(result.code, 0, result.err)
  }
  ask('scout')
  report('scout', 'done')
  writeFileSync(join(dir, 'spec-writer-r1.md'), DEFAULT_SPEC)
  ask('spec-writer')
  report('spec-writer', 'ready')

  const waiting = await until(task, ({ document }) => document)
  assert.deepEqual([waiting.document.kind, waiting.document.text], ['spec', DEFAULT_SPEC])
  const decide = body => post(chat(task), { action: 'decide', report: waiting.document.report, ...body })
  assert.equal((await decide({ decision: 'approve', report: 'spec-writer-r0.md' })).status, 409, 'only the version on the page')
  assert.equal((await decide({ decision: 'change-spec' })).status, 422, 'changes need words')
  assert.equal((await decide({ decision: 'approve' })).status, 200)
  await until(task, ({ document }) => !document)
  assert.equal(readFileSync(join(dir, 'spec.md'), 'utf8'), DEFAULT_SPEC)

  writeFileSync(join(dir, 'planner-r1.md'), fullPlan('# Plan\n'))
  ask('planner')
  report('planner', 'ready')
  const plan = await until(task, ({ document }) => document?.kind === 'plan')
  assert.equal((await post(chat(task), { action: 'decide', decision: 'change-plan', report: plan.document.report, note: 'Fewer steps' })).status, 200)
  await until(task, says(/asked for changes, and they go to the planner\. Their words: "Fewer steps"/))
  assert.equal(project.state('demo').approved, false, 'nothing is approved by asking for changes')
})

test('an orchestrator that died comes back in its conversation, and one without enki is refused', async t => {
  const { project, post, start, chat, until, says, enki, env } = await site(t)
  const { task } = (await start()).json()
  await until(task, says(/^Heard: /))
  assert.equal(enki(['daemon', 'stop']).code, 0)
  await until(task, ({ chat, stopped }) => chat === null && stopped)
  assert.equal((await post(chat(task), { action: 'send', text: '!ls' })).status, 409, 'a command alone doesn’t bring it back')
  assert.equal((await post(chat(task), { action: 'send', text: 'still there?' })).status, 200)
  const back = await until(task, says(/Heard: still there\?/))
  assert.ok(back.items.some(item => item.skill === 'enki-task'), 'the conversation goes on')
  assert.match(back.items.findLast(item => item.kind === 'user').aside, /The task had stopped, and I started you again/)
  assert.equal(existsSync(project.state('demo').chat.dir), true)

  enki(['daemon', 'stop'])
  const bare = spawnSync(process.execPath, ['--input-type=module', '-e', `import { chat } from ${JSON.stringify(fileURLToPath(new URL('../src/agents-rpc.mjs', import.meta.url)))}; await chat('start', { task: '/x', cwd: '/', session: 'a', dir: ${JSON.stringify(join(project.base, 'sess'))}, name: 'x' }).then(() => console.log('started'), error => console.log(error.message))`], { env: { ...project.env, ...env, FAKE_PI_NO_ENKI: '1' }, encoding: 'utf8' })
  assert.match(bare.stdout, /enki is not installed in pi/)
})

test('a task whose terminal was closed goes on in the dashboard, and one still open stays there', async t => {
  const { project, enki, get, post, chat, until, says } = await site(t, {}, { FAKE_PI_OUTCOME: 'done' })
  const as = { HERDR_PANE_ID: 'term-1' }
  assert.equal(enki(['task', 'new', 'demo'], as).code, 0)
  const task = project.state('demo').id
  const act = body => post(chat(task), body)
  const seen = await until(task, ({ terminal }) => terminal)
  assert.deepEqual([seen.mode, seen.terminal], ['terminal', 'unknown'])
  assert.match((await act({ action: 'adopt' })).json().error, /can’t tell whether/)

  // The terminal's pi, noting itself as the extension does when a session starts.
  const pi = spawn(process.execPath, ['--input-type=module', '-e', `import { openTerminal } from ${JSON.stringify(fileURLToPath(new URL('../src/terminals.mjs', import.meta.url)))}; openTerminal('term-1'); console.log('up'); setInterval(() => {}, 1000)`], { env: { ...project.env }, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => pi.kill())
  await new Promise(done => pi.stdout.once('data', done))
  assert.match((await act({ action: 'adopt', sure: true })).json().error, /still open/, 'not even on the user’s word')
  // The scout works on when its terminal closes, and finishes with nobody waiting for it.
  const asked = spawn(process.execPath, [enkiBin, 'ask', 'scout', project.brief()], { cwd: project.root, env: { ...project.env, ENKI_BACKEND: '', HERDR_ENV: '', ENKI_PI_BIN: fakePi, ...as }, stdio: 'ignore' })
  await until(task, () => project.state('demo').run.steps.scout.reported)
  asked.kill('SIGKILL')
  pi.kill('SIGKILL')
  // Its conversation, as pi kept it: the last line was being written when the terminal closed.
  const file = join(project.base, 'terminal.jsonl')
  writeFileSync(file, `${JSON.stringify({ type: 'message', id: 'a', timestamp: new Date().toISOString(), message: { role: 'assistant', provider: 'anthropic', model: 'claude-haiku-4-5', thinkingLevel: 'low', content: [{ type: 'text', text: 'From the terminal' }] } })}\n{"type":"message","message":{"role":"assistant"`)
  appendFileSync(join(project.taskDir('demo'), 'events.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), type: 'orchestrator.session', data: { session: 'x', file } })}\n`)
  await until(task, ({ terminal }) => terminal === 'closed')

  assert.equal((await act({ action: 'adopt' })).status, 200)
  const here = await until(task, says(/^Heard: /))
  assert.equal(here.mode, 'dashboard')
  const first = here.items.findLast(item => item.kind === 'user')
  assert.deepEqual([first.skill, first.text], ['enki-resume', 'demo'])
  assert.match(first.aside, /took this task over from a terminal/)
  const state = project.state('demo')
  assert.equal(state.orchestratorPane, state.chat.session)
  assert.deepEqual([state.chat.model, state.chat.thinking], ['anthropic/claude-haiku-4-5', 'low'], 'on the model it was on')
  assert.deepEqual([here.items[0].blocks[0].text, here.items[1].kind], ['From the terminal', 'divider'], 'the earlier conversation stays above')
  assert.equal((await act({ action: 'adopt' })).status, 200, 'twice changes nothing')
  assert.equal(project.state('demo').chat.session, state.chat.session)

  // And back: a terminal that resumes it takes it from the dashboard.
  assert.equal(enki(['resume', 'demo'], { HERDR_PANE_ID: 'term-2' }).code, 0)
  const back = await until(task, ({ mode }) => mode === 'terminal')
  assert.ok(back.items.length > 0, 'its conversation can still be read')
  assert.equal((await get('/api/projects/proj1/tasks/' + task)).json().dashboard, false)
})

test('a session that starts another conversation leaves its earlier task', () => {
  const { env } = makeProject()
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', `import { openTerminal, terminalState } from ${JSON.stringify(fileURLToPath(new URL('../src/terminals.mjs', import.meta.url)))}; openTerminal('a'); const before = terminalState('a'); openTerminal('a'); openTerminal('b'); console.log(before, terminalState('a'), terminalState('b'), terminalState('c'), terminalState(null))`], { env, encoding: 'utf8' })
  assert.equal(out.stdout.trim(), 'open closed open unknown unknown', out.stderr)
})

test('an enkid from before orchestrators is replaced, unless agents are at work in it', async t => {
  const { ENKI_HOME } = makeProject().env
  mkdirSync(ENKI_HOME, { recursive: true })
  const answers = { '/health': { pid: 1 }, '/list': { agents: [{ name: 'coder-x' }] } }
  const old = createServer((req, res) => res.end(JSON.stringify(answers[req.url] ?? {}))).listen(join(ENKI_HOME, 'enkid.sock'))
  const keep = process.env.ENKI_HOME
  process.env.ENKI_HOME = ENKI_HOME
  t.after(() => {
    old.close()
    if (keep === undefined) delete process.env.ENKI_HOME
    else process.env.ENKI_HOME = keep
  })
  await new Promise(done => old.once('listening', done))
  await assert.rejects(chatRoute('start', {}), /older code.*enki daemon stop/s)
})

test('an orchestrator starts with nothing of the session that happened to launch enkid', () => {
  const env = cleanEnv({ PATH: '/bin', HERDR_PANE_ID: 'x', PI_SESSION_ID: 'y', ENKI_PI_STEP: 'coder', ENKI_PI_BIN: 'pi', ENKI_HOME: '/h', ENKI_BACKEND: 'herdr', ENKI_ORCHESTRATOR_MODEL: 'm', PI_OFFLINE: '1' })
  assert.deepEqual(env, { PATH: '/bin', ENKI_PI_BIN: 'pi', ENKI_HOME: '/h', PI_OFFLINE: '1' })
})

test('the suggested name fits a branch', () => {
  assert.equal(suggestName('Please make the login button blue on phones'), 'login-button-blue')
  assert.equal(suggestName('  \n3 Größere Überschriften!'), 'grossere-uberschriften')
  assert.equal(suggestName(''), '')
  for (const text of ['a'.repeat(60), '123 456', 'Fix it: internationalization everywhere']) assert.match(suggestName(text) || 'x', /^[a-z][a-z0-9-]{0,22}$/)
})
