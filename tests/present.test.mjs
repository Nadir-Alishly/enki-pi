import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { gate } from '../src/gate.mjs'
import { pager, present } from '../src/present.mjs'
import { handoff } from '../src/tools.mjs'
import { makeProject } from './helpers/harness.mjs'

/** A user at the dialog: what they pick, and what they type. */
const user = ({ choice, feedback = '' } = {}) => {
  const seen = []
  return { seen, hasUI: true, ui: { custom: async factory => seen.push(factory), select: async (title, options) => (seen.push(options), choice), editor: async () => feedback } }
}
const approvals = project => project.events('demo').filter(event => /approved$/.test(event.type)).map(event => event.type)

function waiting(until) {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  project.planReady('# Plan\n', {}, { until })
  return project
}
const ask = (project, kind, who) => present({ root: project.root, kind, env: project.env, ...who })

test('Approve records the spec the spec writer wrote, and only then', async () => {
  const project = waiting('spec-wait')
  const who = user({ choice: 'Approve' })
  const result = await ask(project, 'spec', who)
  assert.match(result, /recorded the approved spec/)
  assert.deepEqual(approvals(project), ['spec.approved'])
  assert.match(readFileSync(join(project.taskDir('demo'), 'spec.md'), 'utf8'), /## Acceptance criteria/)
  assert.deepEqual(who.seen.at(-1), ['Approve', 'Change the spec'])
})

test('a plan can go back to the planner or to the spec writer, and the user is shown both', async () => {
  const project = waiting('plan')
  const who = user({ choice: 'Change the spec', feedback: 'Also support dark mode' })
  const result = await ask(project, 'plan', who)
  assert.deepEqual(who.seen.at(-1), ['Approve', 'Change the plan', 'Change the spec'])
  assert.match(result, /spec writer/)
  assert.match(result, /"Also support dark mode"/)
  assert.deepEqual(approvals(project), ['spec.approved'], 'no plan approval')
  const keep = process.env.HERDR_PANE_ID
  process.env.HERDR_PANE_ID = project.env.HERDR_PANE_ID // the in-process tool finds its task by pane, as in a real session
  try {
    handoff({ cwd: project.root, action: 'outcome', step: 'approval', outcome: 'change-spec', by: 'user', note: 'Also support dark mode' })
  } finally {
    process.env.HERDR_PANE_ID = keep
  }
  assert.ok(project.events('demo').some(event => event.type === 'step.outcome' && event.data.outcome === 'change-spec'))
})

test('changes to the spec carry the user’s words to the spec writer', async () => {
  const project = waiting('spec-wait')
  const result = await ask(project, 'spec', user({ choice: 'Change the spec', feedback: 'Shorter' }))
  assert.match(result, /step: "spec-approval", outcome: "changes"/)
  assert.deepEqual(approvals(project), [])
})

test('nothing is recorded without a decision, without words for a change, or without a terminal', async () => {
  const project = waiting('spec-wait')
  assert.match(await ask(project, 'spec', user({ choice: undefined })), /closed the dialog/)
  assert.match(await ask(project, 'spec', user({ choice: 'Change the spec', feedback: '  ' })), /did not say what to change/)
  assert.match(await ask(project, 'spec', { hasUI: false, ui: {} }), /needs an interactive session/)
  assert.deepEqual(approvals(project), [])
})

test('the wrong kind is refused, and so is a presentation when nothing waits', async () => {
  const project = waiting('spec-wait')
  assert.match(await ask(project, 'plan', user({ choice: 'Approve' })), /The spec, not the plan/)
  assert.deepEqual(approvals(project), [])

  const early = makeProject()
  early.enki(['task', 'new', 'demo'])
  const env = { ...early.env }
  const reason = gate({ call: { tool: 'enki_present', input: { kind: 'spec' } }, cwd: early.root, env })
  assert.match(reason, /Nothing is waiting for approval/)
  assert.match(await present({ root: early.root, kind: 'spec', env, ...user({ choice: 'Approve' }) }), /Nothing is waiting for approval/)
})

test('the pager scrolls and hands over on Enter', () => {
  const text = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n')
  let result
  const view = pager('Spec', text)({ terminal: { rows: 14 }, requestRender() {} }, null, null, value => (result = value))
  assert.match(view.render(80)[2], /line 0/)
  view.handleInput('\x1b[6~')
  assert.match(view.render(80)[2], /line 10/)
  view.handleInput('\x1b[A')
  assert.match(view.render(80)[2], /line 9/)
  view.handleInput('\r')
  assert.equal(result, true)
})

test('outside a terminal the whole document is in the dialog, so nobody approves unseen text', async () => {
  const project = waiting('spec-wait')
  const titles = []
  const who = { hasUI: true, mode: 'rpc', ui: { custom: async () => assert.fail('no pager outside a terminal'), select: async title => (titles.push(title), 'Approve') } }
  await ask(project, 'spec', who)
  assert.match(titles[0], /## Acceptance criteria/)
})
