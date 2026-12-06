import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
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
