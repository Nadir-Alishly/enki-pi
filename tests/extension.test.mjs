import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import extension from '../pi/extension.ts'
import { makeProject } from './helpers/harness.mjs'

const skillsDir = new URL('../skills/', import.meta.url).pathname

/** Loads the extension against a stub pi and an Enki project, as pi would in that project's folder. */
function load(project, extraEnv = {}) {
  const tools = {}
  const commands = {}
  const sent = []
  const notes = []
  const mcp = []
  const keep = { ...process.env }
  Object.assign(process.env, project.env, extraEnv)
  extension({ on() {}, registerMcpServer: (...args) => mcp.push(args), registerTool: tool => (tools[tool.name] = tool), registerCommand: (name, options) => (commands[name] = options), sendUserMessage: (...args) => sent.push(args) })
  const ctx = { cwd: project.root, ui: { notify: (...args) => notes.push(args) } }
  return { tools, commands, sent, notes, mcp, ctx, restore: () => { for (const key of Object.keys(process.env)) if (!(key in keep)) delete process.env[key]; Object.assign(process.env, keep) } }
}

test('every skill is named like its folder, with the enki- prefix', () => {
  const folders = readdirSync(skillsDir)
  assert.deepEqual(folders.sort(), ['enki-execute', 'enki-init', 'enki-report', 'enki-resume', 'enki-task'])
  for (const folder of folders) assert.match(readFileSync(join(skillsDir, folder, 'SKILL.md'), 'utf8'), new RegExp(`^---\\nname: ${folder}\\n`))
})

test('the extension puts enki on PATH and registers the commands and tools', () => {
  const project = makeProject()
  const { tools, commands, restore } = load(project)
  try {
    assert.ok(process.env.PATH.split(':')[0].endsWith('/bin'))
    assert.ok(existsSync(join(process.env.ENKI_ROOT, 'bin/enki')))
    assert.deepEqual(Object.keys(commands).sort(), ['enki-approve', 'enki-init', 'enki-resume', 'enki-status', 'enki-task'])
    assert.deepEqual(Object.keys(tools).sort(), ['enki_background', 'enki_handoff', 'enki_next', 'enki_phase', 'enki_present', 'enki_question'])
  } finally {
    restore()
  }
})

test('/enki-task keeps the request word for word, and the new task folder gets it', () => {
  const project = makeProject()
  const { commands, sent, ctx, restore } = load(project)
  const words = 'Add a "dark mode" toggle  — keep my  spacing\nand lines'
  try {
    commands['enki-task'].handler(words, ctx)
    assert.deepEqual(sent[0], [`/skill:enki-task ${words}`, { expandPromptTemplates: true }])
    const created = project.enki(['task', 'new', 'demo'])
    assert.match(created.out, /request\.md holds the user's request as typed/)
    assert.equal(readFileSync(join(project.taskDir('demo'), 'request.md'), 'utf8'), `# Request\n\n${words}\n`)
    // The next task starts clean.
    assert.equal(existsSync(join(project.env.ENKI_HOME, 'pending', 'proj1.md')), false)
  } finally {
    restore()
  }
})

test('/enki-task with no request sends only the skill, and outside a project it refuses', () => {
  const project = makeProject()
  const { commands, sent, notes, ctx, restore } = load(project)
  try {
    commands['enki-task'].handler('  ', ctx)
    assert.equal(sent[0][0], '/skill:enki-task')
    commands['enki-task'].handler('x', { ...ctx, cwd: '/' })
    assert.match(notes[0][0], /Not an Enki project/)
    assert.equal(sent.length, 1)
  } finally {
    restore()
  }
})

test('/enki-init creates .enki-pi, then hands the project to the model', () => {
  const project = makeProject()
  const { commands, sent, notes, ctx, restore } = load(project)
  try {
    commands['enki-init'].handler('', ctx)
    assert.match(notes[0][0], /Already initialized|Created/)
    assert.deepEqual(sent[0], ['/skill:enki-init', { expandPromptTemplates: true }])
  } finally {
    restore()
  }
})

test('/enki-status shows the task without a model turn', async () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const { commands, sent, notes, ctx, restore } = load(project)
  try {
    await commands['enki-status'].handler('', ctx)
    assert.match(notes[0][0], /Task .*demo.*phase:/)
    assert.equal(sent.length, 0)
  } finally {
    restore()
  }
})

test('the orchestrator tools do what their CLI forms do, and a worker may not use them', async () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const { tools, ctx, restore } = load(project)
  try {
    const result = await tools.enki_next.execute('1', {}, undefined, undefined, ctx)
    assert.equal(result.content[0].text, project.enki(['next']).out.trimEnd())
    await assert.rejects(tools.enki_phase.execute('2', { phase: 'nonsense' }, undefined, undefined, ctx))
    await assert.rejects(tools.enki_handoff.execute('3', { action: 'resume', step: 'coder', note: 'x' }, undefined, undefined, ctx), /with the orchestrator/)
  } finally {
    restore()
  }
  const { gate } = await import('../src/gate.mjs')
  const env = { ENKI_PI_ROLE: 'coder', ENKI_PI_TASK: project.taskDir('demo'), ENKI_PI_PROJECT: project.root }
  assert.match(gate({ call: { tool: 'enki_next', input: {} }, cwd: project.root, env }), /orchestrator's/)
})

test('a browser role gets its Playwright server from the task folder, and no other role does', () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  const file = join(project.taskDir('demo'), 'mcp-qa.json')
  writeFileSync(file, JSON.stringify({ mcpServers: { playwright: { command: 'node', args: ['cli.js'], env: {} } } }))
  const qa = load(project, project.asWorker('qa'))
  const scout = load(project, project.asWorker('scout'))
  try {
    assert.deepEqual(qa.mcp, [['playwright', { command: 'node', args: ['cli.js'], env: {}, exposure: 'direct' }]])
    assert.deepEqual(scout.mcp, [])
  } finally {
    scout.restore()
    qa.restore()
  }
})

test('/enki-approve lets the user approve the waiting spec, and tells the orchestrator', async () => {
  const project = makeProject()
  project.enki(['task', 'new', 'demo'])
  project.planReady('# Plan\n', {}, { until: 'spec-wait' })
  const { commands, sent, ctx, restore } = load(project)
  try {
    await commands['enki-approve'].handler('', { ...ctx, hasUI: true, mode: 'rpc', ui: { select: async () => 'Yes, approve' } })
    assert.match(sent[0][0], /recorded the approved spec/)
    assert.equal(project.events('demo').filter(event => event.type === 'spec.approved').length, 1)
  } finally {
    restore()
  }
})
