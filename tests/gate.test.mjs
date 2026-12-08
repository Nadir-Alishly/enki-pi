import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { gate } from '../src/gate.mjs'
import { toPolicyCall } from '../src/host-tools.mjs'
import extension from '../pi/extension.ts'
import { makeProject } from './helpers/harness.mjs'

const worker = (project, role) => ({ ENKI_PI_ROLE: role, ENKI_PI_TASK: project.taskDir('demo'), ENKI_PI_PROJECT: project.root })
const piWrite = path => toPolicyCall('write', { path, content: 'x' })

test('pi tool names reach the policy in its own shape', () => {
  assert.deepEqual(toPolicyCall('read', { path: 'a' }), { tool: 'Read', input: { file_path: 'a' } })
  assert.deepEqual(toPolicyCall('edit', { path: 'a', edits: [{ oldText: 'x', newText: 'y' }] }).input.edits, [{ new_string: 'y' }])
})

test('a write outside the role is blocked with enki’s message, and logged', () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const source = join(project.root, 'web/src/a.js')
  const reason = gate({ call: piWrite(source), cwd: project.root, env: worker(project, 'scout') })
  assert.match(reason, /^enki: .*If this blocks the task, stop and report it/)
  assert.equal(gate({ call: piWrite(source), cwd: project.root, env: worker(project, 'coder') }), null)
  assert.equal(project.events('demo').filter(event => event.type === 'policy.denied').length, 1)
})

test('outside an enki project the gate stays silent', () => {
  assert.equal(gate({ call: piWrite('/tmp/x'), cwd: '/tmp', env: {} }), null)
})

test('an error inside the policy blocks the call', () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const env = { ...worker(project, 'coder'), ENKI_PI_TASK: join(project.base, 'gone') }
  assert.match(gate({ call: piWrite(join(project.root, 'web/src/a.js')), cwd: project.root, env }), /policy check failed/)
})

test('the extension blocks through pi’s tool_call and records the worker live', () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const handlers = {}
  extension({ on: (name, handler) => { handlers[name] = handler }, registerTool() {}, registerCommand() {} })
  Object.assign(process.env, worker(project, 'scout'))
  try {
    handlers.session_start({ reason: 'startup' }, {})
    assert.ok(project.events('demo').some(event => event.type === 'worker.hooks_ready' && event.data.role === 'scout'))
    const blocked = handlers.tool_call({ toolName: 'write', input: { path: join(project.root, 'web/src/a.js'), content: 'x' } }, { cwd: project.root })
    assert.equal(blocked.block, true)
    assert.equal(handlers.tool_call({ toolName: 'read', input: { path: join(project.root, 'web/src/a.js') } }, { cwd: project.root }), undefined)
  } finally {
    for (const key of Object.keys(worker(project, 'scout'))) delete process.env[key]
  }
})
