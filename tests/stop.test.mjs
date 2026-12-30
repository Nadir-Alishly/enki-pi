// Stopping a dashboard task, carrying on, and abandoning it: with a real server and enkid, and a fake pi.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startOf, stillRuns } from '../src/processes.mjs'
import { DEFAULT_SPEC, fullPlan } from './helpers/harness.mjs'
import { site } from './helpers/site.mjs'

const enkiBin = fileURLToPath(new URL('../bin/enki', import.meta.url))

/** A started task, and enki as its orchestrator runs it: at once, or on the side as enki_background does. */
async function running(t, config, extra) {
  const at = await site(t, config, extra)
  const { task } = (await at.start()).json()
  await at.until(task, at.says(/^Heard: /))
  const as = { HERDR_PANE_ID: at.project.state('demo').orchestratorPane }
  const enki = args => at.enki(args, as)
  const aside = args => {
    const child = spawn(process.execPath, [enkiBin, ...args], { cwd: at.project.root, env: { ...at.project.env, ...at.env, ...as }, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''
    child.stdout.on('data', chunk => (text += chunk))
    child.stderr.on('data', chunk => (text += chunk))
    return new Promise(done => child.on('close', code => done({ code, text })))
  }
  const step = id => at.project.state('demo').run.steps[id]
  const act = action => at.post(at.chat(task), typeof action === 'string' ? { action } : action)
  const seen = async check => {
    for (let tries = 0; tries < 150; tries++) {
      if (check()) return
      await new Promise(done => setTimeout(done, 100))
    }
    throw new Error('Never happened')
  }
  const status = async () => (await at.get('/api/projects/proj1')).json().tasks[0].status
  const lastAside = async () => (await at.until(task, ({ items, chat }) => chat?.status === 'idle' && items.findLast(item => item.kind === 'user')?.aside)).items.findLast(item => item.kind === 'user')
  return { ...at, task, enki, aside, step, act, seen, status, lastAside, events: type => at.project.events('demo').filter(event => event.type === type) }
}

const prompts = (project, step) => readFileSync(join(project.taskDir('demo'), 'sessions', step, '2026-12-06T10-00-00-000Z_fake.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).message).filter(message => message.role === 'user').map(message => message.content[0].text)

test('Stop ends the orchestrator and an agent at work, and none of it counts as done or failed; Resume goes on', async t => {
  const { project, enki, aside, step, act, seen, status, until, task, events, lastAside } = await running(t, {}, { FAKE_PI_DELAY: '2500', FAKE_PI_OUTCOME: 'done' })
  const asked = aside(['ask', 'scout', project.brief()])
  await seen(() => existsSync(join(project.taskDir('demo'), 'sessions/scout/2026-12-06T10-00-00-000Z_fake.jsonl')))
  assert.equal(await status(), 'running')

  assert.equal((await act('stop')).status, 200)
  const cut = await asked
  assert.equal(cut.code, 3)
  assert.match(cut.text, /The user stopped this task/)
  assert.deepEqual([step('scout').status, step('scout').handoffs, step('scout').outcome], ['running', 0, null], 'the step is where it was')
  assert.equal(events('step.handed_off').length + events('agent.finished').length, 0)
  const stopped = await until(task, ({ stopped }) => stopped)
  assert.equal(stopped.chat?.alive ?? false, false)
  assert.equal(await status(), 'stopped')
  await new Promise(done => setTimeout(done, 2600))
  assert.equal(step('scout').reported, null, 'the agent really stopped')
  assert.match(enki(['ask', 'scout', project.brief()]).err, /The user stopped this task/, 'nothing starts meanwhile')
  assert.equal((await act('stop')).status, 200, 'stopping twice is harmless')

  assert.equal((await act('resume')).status, 200)
  assert.equal(project.state('demo').paused, null)
  assert.match(prompts(project, 'scout').at(-1), /You were interrupted, and go on now\. Carry on where you were with .*001-scout\.prompt\.md/)
  const told = await lastAside()
  assert.equal(told.text, 'Carry on.')
  assert.match(told.aside, /I resumed the task.*nobody has read: scout\. Wait for each with enki_background, as in \["wait", "scout"\]/)
  const waited = enki(['wait', 'scout'])
  assert.equal(waited.code, 0, waited.err + waited.out)
  assert.deepEqual([step('scout').outcome, step('scout').visits, step('spec-writer').status], ['done', 1, 'queued'], 'one visit, and the workflow moves on')
  assert.equal((await act('resume')).status, 200, 'resuming one that runs does nothing')
  assert.equal(events('task.resumed').length, 1)
})

test('a message to a stopped task wakes only the orchestrator: the agent’s step waits to be briefed again', async t => {
  const { project, enki, aside, step, act, seen, until, says, task, lastAside } = await running(t, {}, { FAKE_PI_DELAY: '1500', FAKE_PI_OUTCOME: 'done' })
  const asked = aside(['ask', 'scout', project.brief()])
  await seen(() => step('scout').status === 'running' && existsSync(join(project.taskDir('demo'), 'sessions/scout/2026-12-06T10-00-00-000Z_fake.jsonl')))
  await act('stop')
  await asked
  assert.equal((await act({ action: 'send', text: 'Look at the tests too' })).status, 200)
  await until(task, says(/Heard: Look at the tests too/))
  const told = await lastAside()
  assert.equal(told.text, 'Look at the tests too')
  assert.match(told.aside, /Cut off midway and queued again: scout\. They do nothing until you start them/)
  assert.equal(prompts(project, 'scout').length, 1, 'the agent was told nothing')
  assert.deepEqual([step('scout').status, step('scout').visits], ['queued', 0])
  const again = enki(['ask', 'scout', project.brief()])
  assert.equal(again.code, 0, again.err + again.out)
  assert.deepEqual([step('scout').visits, step('spec-writer').status], [1, 'queued'])
})

test('Stop ends a test run, which is ready to run again afterwards', async t => {
  const { project, enki, aside, step, act, seen, until, task, lastAside } = await running(t, { repos: [{ path: 'web', test: ['sleep 60.25'], testGlobs: ['tests/**'], devServer: { managedBy: 'user' } }] })
  const dir = project.taskDir('demo')
  const run = (id, outcome) => {
    const asked = enki(['ask', id, project.brief()])
    assert.equal(asked.code, 0, asked.err + asked.out)
    const routed = enki(['outcome', id, outcome, '--by', 'user'])
    assert.equal(routed.code, 0, routed.err)
  }
  const approve = async kind => {
    const { document } = await until(task, ({ document }) => document?.kind === kind)
    assert.equal((await act({ action: 'decide', decision: 'approve', report: document.report })).status, 200)
    await seen(() => project.state('demo')[kind === 'spec' ? 'specApproved' : 'approved'])
  }
  run('scout', 'done')
  writeFileSync(join(dir, 'spec-writer-r1.md'), DEFAULT_SPEC)
  run('spec-writer', 'ready')
  await approve('spec')
  writeFileSync(join(dir, 'planner-r1.md'), fullPlan('# Plan\n'))
  run('planner', 'ready')
  await approve('plan')
  const team = enki(['team', 'start'])
  assert.equal(team.code, 0, team.err)
  run('coder', 'done')
  run('tester', 'done')

  const verify = aside(['verify'])
  await seen(() => project.state('demo').testRun)
  const { testRun } = project.state('demo')
  assert.ok(startOf(testRun.group), 'the tests run')
  assert.equal((await act('stop')).status, 200)
  await verify
  await seen(() => !startOf(testRun.group))
  assert.equal(step('verify').status, 'running')
  assert.equal((await act('resume')).status, 200)
  assert.match((await lastAside()).aside, /Cut off midway and queued again: verify\. Start each again\./)
  assert.deepEqual([step('verify').status, step('verify').visits, project.state('demo').testRun], ['queued', 0, null])
  assert.match(enki(['next']).out, /verify: ready/)
})

test('after a crash the task shows as stopped, and Resume brings its agent back in its conversation', async t => {
  const { project, enki, aside, step, act, seen, status, until, task, get, lastAside } = await running(t, {}, { FAKE_PI_DELAY: '1500', FAKE_PI_OUTCOME: 'done' })
  const asked = aside(['ask', 'scout', project.brief()])
  await seen(() => step('scout').status === 'running' && existsSync(join(project.taskDir('demo'), 'sessions/scout/2026-12-06T10-00-00-000Z_fake.jsonl')))
  assert.equal(enki(['daemon', 'stop']).code, 0) // enkid, the agent and the orchestrator at once, as a reboot would.
  await asked
  await until(task, ({ stopped }) => stopped)
  for (let tries = 0; tries < 30 && (await status()) !== 'stopped'; tries++) await new Promise(done => setTimeout(done, 100))
  assert.equal(await status(), 'stopped')
  assert.deepEqual([step('scout').status, step('scout').handoffs], ['running', 0])
  assert.equal((await act('resume')).status, 200)
  assert.match((await lastAside()).aside, /nobody has read: scout/)
  const waited = enki(['wait', 'scout'])
  assert.equal(waited.code, 0, waited.err + waited.out)
  assert.match(waited.out, /Fake worker \(continued\) did it/)
  assert.equal(step('scout').outcome, 'done')
  const { agents, alerts } = (await get(`/api/projects/proj1/tasks/${task}`)).json()
  assert.equal(agents.find(agent => agent.role === 'planner').state, 'stopped', 'an idle agent that is lost comes back when it has work')
  assert.deepEqual(alerts, [])
})

test('a terminal can take over a stopped task, and Abandon ends one and keeps its work', async t => {
  const { project, enki, act, status, until, task, get } = await running(t)
  await act('stop')
  assert.equal(project.enki(['resume', 'demo'], { ENKI_BACKEND: '', HERDR_ENV: '', HERDR_PANE_ID: 'terminal' }).code, 0)
  assert.equal(project.state('demo').paused, null, 'resuming it there is resuming it')
  assert.equal((await act('abandon')).status, 409, 'and it isn’t the dashboard’s to end any more')
  assert.equal(enki(['resume', 'demo']).code, 0)

  assert.equal((await act('abandon')).status, 200)
  assert.equal(project.state('demo').phase, 'done')
  assert.equal(await status(), 'abandoned')
  await until(task, ({ done }) => done)
  assert.deepEqual((await get('/api/projects')).json().projects[0].tasks.map(item => item.status), ['abandoned'])
  assert.equal((await act('resume')).status, 409)
})

test('a process is only itself: the same number with another start is someone else', () => {
  const me = { pid: process.pid, started: startOf(process.pid) }
  assert.equal(stillRuns(me), true)
  assert.equal(stillRuns({ ...me, started: 'Thu Jan  1 00:00:00 1970' }), false)
  assert.equal(stillRuns(null), false)
  assert.equal(startOf(2 ** 30), null)
})
