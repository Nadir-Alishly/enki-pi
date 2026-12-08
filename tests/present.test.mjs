import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { gate } from '../src/gate.mjs'
import { askQuestions, chooser, present } from '../src/present.mjs'
import { handoff } from '../src/tools.mjs'
import { makeProject } from './helpers/harness.mjs'

const screen = { terminal: { rows: 30 }, requestRender() {} }
/** A user at the dialog: the option they take (by its number and Enter), and what they type. */
const user = ({ choice, feedback = '' } = {}) => {
  const seen = []
  const custom = async factory => {
    let result
    const view = factory(screen, null, null, value => (result = value))
    const labels = view.render(80).map(line => line.match(/^(?:→ |  )\d\. (.*)/)?.[1]).filter(Boolean)
    seen.push(labels)
    if (choice === undefined) view.handleInput('\x1b')
    else (view.handleInput(String(labels.indexOf(choice) + 1)), view.handleInput('\r'))
    return result
  }
  return { seen, hasUI: true, ui: { custom, editor: async () => feedback } }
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
  const who = user({ choice: 'Yes, approve' })
  const result = await ask(project, 'spec', who)
  assert.match(result, /recorded the approved spec/)
  assert.deepEqual(approvals(project), ['spec.approved'])
  assert.match(readFileSync(join(project.taskDir('demo'), 'spec.md'), 'utf8'), /## Acceptance criteria/)
  assert.deepEqual(who.seen.at(-1), ['Yes, approve', 'No, change the spec'])
})

test('a plan can go back to the planner or to the spec writer, and the user is shown both', async () => {
  const project = waiting('plan')
  const who = user({ choice: 'No, change the spec', feedback: 'Also support dark mode' })
  const result = await ask(project, 'plan', who)
  assert.deepEqual(who.seen.at(-1), ['Yes, approve', 'No, change the plan', 'No, change the spec'])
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
  const result = await ask(project, 'spec', user({ choice: 'No, change the spec', feedback: 'Shorter' }))
  assert.match(result, /step: "spec-approval", outcome: "changes"/)
  assert.deepEqual(approvals(project), [])
})

test('nothing is recorded without a decision, without words for a change, or without a terminal', async () => {
  const project = waiting('spec-wait')
  assert.match(await ask(project, 'spec', user({ choice: undefined })), /closed the dialog/)
  assert.match(await ask(project, 'spec', user({ choice: 'No, change the spec', feedback: '  ' })), /did not say what to change/)
  assert.match(await ask(project, 'spec', { hasUI: false, ui: {} }), /needs an interactive session/)
  assert.deepEqual(approvals(project), [])
})

test('the wrong kind is refused, and so is a presentation when nothing waits', async () => {
  const project = waiting('spec-wait')
  assert.match(await ask(project, 'plan', user({ choice: 'Yes, approve' })), /The spec, not the plan/)
  assert.deepEqual(approvals(project), [])

  const early = makeProject()
  early.enki(['task', 'new', 'demo'])
  const env = { ...early.env }
  const reason = gate({ call: { tool: 'enki_present', input: { kind: 'spec' } }, cwd: early.root, env })
  assert.match(reason, /Nothing is waiting for approval/)
  assert.match(await present({ root: early.root, kind: 'spec', env, ...user({ choice: 'Yes, approve' }) }), /Nothing is waiting for approval/)
})

const open = options => {
  const taken = []
  const view = chooser(options)({ ...screen, terminal: { rows: 14 } }, null, null, value => taken.push(value))
  return { view, taken }
}

test('the document scrolls above the buttons, and an Enter typed unseen decides nothing', () => {
  const body = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n')
  const { view, taken } = open({ title: 'Spec', body, options: [{ label: 'Yes' }, { label: 'No' }], selected: -1 })
  assert.equal(view.render(80)[2], 'line 0')
  view.handleInput(' ')
  assert.equal(view.render(80)[2], 'line 3')
  view.handleMouse({ type: 'wheel', wheelDelta: -1 })
  assert.equal(view.render(80)[2], 'line 2')
  view.handleInput('\r')
  assert.deepEqual(taken, [])
  view.handleInput('\x1b[B')
  view.handleInput('\r')
  assert.deepEqual(taken, [0])
})

test('a click on a button takes it, and a click anywhere else does nothing', () => {
  const { view, taken } = open({ title: 'Pick', options: [{ label: 'Yes' }, { label: 'No', description: 'and say why' }] })
  const lines = view.render(80)
  const click = y => view.handleMouse({ type: 'click', button: 'left', y })
  click(0)
  assert.deepEqual(taken, [])
  click(lines.findIndex(line => line.includes('and say why')))
  assert.deepEqual(taken, [1])
})

test('questions are answered by an option or in the user’s own words, and never for them', async () => {
  const questions = [{ question: 'Which colour?', options: [{ label: 'Red' }] }, { question: 'What name?' }]
  const picks = user({ choice: 'Red', feedback: ' Tom ' })
  const answered = await askQuestions({ questions, ...picks })
  assert.match(answered, /Which colour\?\nThe user's answer: "Red"/)
  assert.match(answered, /What name\?\nThe user's answer: "Tom"/)
  assert.deepEqual(picks.seen[0], ['Red', 'Type my own answer'])
  assert.match(await askQuestions({ questions, ...user() }), /closed the question "Which colour\?" without answering/)
})

test('outside a terminal the whole document is in the dialog, so nobody approves unseen text', async () => {
  const project = waiting('spec-wait')
  const titles = []
  const who = { hasUI: true, mode: 'rpc', ui: { custom: async () => assert.fail('no pager outside a terminal'), select: async title => (titles.push(title), 'Yes, approve') } }
  await ask(project, 'spec', who)
  assert.match(titles[0], /## Acceptance criteria/)
})
