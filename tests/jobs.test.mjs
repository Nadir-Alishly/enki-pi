import assert from 'node:assert/strict'
import test from 'node:test'
import { startJob } from '../src/jobs.mjs'

test('a job returns at once, and reports its exit with the output', async () => {
  const exited = new Promise(resolve => {
    const started = startJob({ args: ['wait'], cwd: process.cwd(), onExit: resolve })
    assert.match(started, /^Started job \d+: enki wait\./)
  })
  const result = await exited
  assert.equal(typeof result.code, 'number')
  assert.match(result.output, /enki|project|step/i, 'what the command printed comes back')
})

test('only ask, wait and verify run in the background', () => {
  assert.match(startJob({ args: ['task', 'new', 'x'], cwd: '.', onExit() { throw new Error('ran') } }), /runs only: ask, wait, verify/)
  assert.match(startJob({ args: 'ask', cwd: '.', onExit() {} }), /runs only/)
})
