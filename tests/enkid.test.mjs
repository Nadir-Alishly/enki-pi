import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { getAgent } from '../src/agents-rpc.mjs'
import { makeProject } from './helpers/harness.mjs'

const fakePi = join(import.meta.dirname, 'helpers/fake-pi.mjs')

/** A project whose workers are fake pi processes run by a real enkid, with no herdr in sight. */
function rpcProject() {
  const project = makeProject()
  const env = { ENKI_BACKEND: 'rpc', ENKI_PI_BIN: fakePi, HERDR_ENV: '', ENKI_DAEMON_IDLE_MS: '2000' }
  const enki = (args, extra = {}) => project.enki(args, { ...env, ...extra })
  const stop = () => project.enki(['daemon', 'stop'], env)
  return { project, enki, stop }
}

test('workers run under enkid with no herdr: start, ask, and the reply comes back', t => {
  const { project, enki, stop } = rpcProject()
  t.after(stop)
  const created = enki(['task', 'new', 'demo'])
  assert.equal(created.code, 0, created.err)
  assert.ok(!existsSync(join(project.base, 'herdr.json')), 'herdr was never called')
  assert.ok(project.state('demo').agents.scout.session.endsWith('sessions/scout'))
  const asked = enki(['ask', 'scout', project.brief()])
  assert.equal(asked.code, 0, asked.err)
  assert.match(asked.out, /scout finished\./)
  assert.match(asked.out, /Fake worker \(new\) did it\./)
  assert.equal(enki(['read', 'scout']).out.trim(), 'Fake worker (new) did it.')
})

test('a finished task closes its workers', async t => {
  const { project, enki, stop } = rpcProject()
  t.after(stop)
  assert.equal(enki(['task', 'new', 'demo']).code, 0)
  const keep = process.env.ENKI_HOME
  process.env.ENKI_HOME = project.env.ENKI_HOME // how the daemon's socket is found
  t.after(() => (keep === undefined ? delete process.env.ENKI_HOME : (process.env.ENKI_HOME = keep)))
  assert.ok(await getAgent('scout-demo'), 'running before')
  const done = enki(['phase', 'done', '--abandon'])
  assert.equal(done.code, 0, done.err)
  assert.equal(await getAgent('scout-demo'), null)
})

test('after enkid is lost, ask brings the worker back in its old conversation', t => {
  const { project, enki, stop } = rpcProject()
  t.after(stop)
  assert.equal(enki(['task', 'new', 'demo']).code, 0)
  // The worker had talked before: its conversation is on disk.
  const dir = join(project.taskDir('demo'), 'sessions', 'scout')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '2026-12-06T09-00-00-000Z_old.jsonl'), '')
  assert.equal(enki(['daemon', 'stop']).code, 0)
  assert.match(enki(['wait', 'scout']).err, /no longer running.*enki start scout/s)
  const asked = enki(['ask', 'scout', project.brief()])
  assert.equal(asked.code, 0, asked.err)
  assert.match(asked.out, /Fake worker \(continued\) did it\./)
})

test('enki resume brings the task\'s workers back after enkid was lost, and a second daemon steps aside', t => {
  const { project, enki, stop } = rpcProject()
  t.after(stop)
  assert.equal(enki(['task', 'new', 'demo']).code, 0)
  assert.equal(enki(['daemon', 'stop']).code, 0)
  assert.match(enki(['daemon', 'status']).out, /not running/)
  const resumed = enki(['resume', 'demo'])
  assert.equal(resumed.code, 0, resumed.err)
  assert.match(resumed.out, /Started again: scout, spec-writer, planner/)
  assert.match(enki(['daemon', 'status']).out, /is running/)
  // The running daemon is the only one: another start finds it answering and leaves.
  const second = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/enkid')], { env: { ...project.env, ENKI_BACKEND: 'rpc' }, timeout: 5000 })
  assert.equal(second.status, 0)
  assert.match(enki(['status']).out, /scout: scout-demo \(idle\)/)
})
