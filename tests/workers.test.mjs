import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { startWorker } from '../src/workers.mjs'
import { makeProject } from './helpers/harness.mjs'

// Starts the real pi (no model call): the extension loads and the worker reports live over RPC.
test('a pi worker over RPC loads the extension and records worker.hooks_ready', { timeout: 60000 }, async () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const worker = await startWorker({ taskDir: project.taskDir('demo'), projectRoot: project.root, role: 'scout', tools: ['read', 'grep', 'find', 'ls', 'bash'] })
  try {
    assert.ok(project.events('demo').some(event => event.type === 'worker.hooks_ready' && event.data.role === 'scout'))
    const state = await worker.send({ type: 'get_state' })
    assert.ok(state)
  } finally {
    await worker.stop()
  }
  assert.ok(worker.child.exitCode !== undefined)
})

test('a provider error ends the run, so prompt() throws it', { timeout: 60000 }, async () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const worker = await startWorker({ taskDir: project.taskDir('demo'), projectRoot: project.root, role: 'scout', model: 'anthropic/no-such-model' })
  try {
    await assert.rejects(worker.prompt('hello'))
  } finally {
    await worker.stop()
  }
})
