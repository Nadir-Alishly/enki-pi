// The settings page's read and write path, without the server.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { applyChanges, editableValues, readSettings, saveSettings, SettingsError } from '../dashboard/settings.mjs'
import { modelCatalog } from '../dashboard/models.mjs'
import { makeProject } from './helpers/harness.mjs'

const fails = (raw, changes) => {
  try {
    applyChanges(raw, changes)
  } catch (error) {
    assert.ok(error instanceof SettingsError)
    assert.equal(error.status, 422)
    return error.problems
  }
  assert.fail('expected the change to be refused')
}

test('values come from the file, with defaults and timeouts in minutes', () => {
  const values = editableValues({ timeouts: { coder: 90000 }, team: { coder: { model: 'claude-opus-4-5' } } })
  assert.equal(values.timeouts.coder, 1.5, 'a value that isn’t whole minutes keeps its decimals')
  assert.equal(values.timeouts.scout, 15)
  assert.equal(values.team, undefined, 'agents are set up on the Agents page and in workflows, not here')
  assert.equal(values.mode, 'auto')
  assert.deepEqual(values.ports, { from: 4400, to: 4999 })
  assert.deepEqual(values.database, { enabled: false, default: 'copy', copy: '', drop: '', env: [] }, 'no section shows copying off')
  assert.equal(editableValues({ database: { copy: 'a {task}' } }).database.enabled, true)
  assert.equal(editableValues({ database: { copy: 'a {task}', enabled: false } }).database.enabled, false)
})

test('a change touches only its own field, and keeps key order and unknown keys', () => {
  const raw = { id: 'p', policy: { secrets: ['x'] }, team: { coder: { model: 'claude-sonnet-5-5', effort: 'high' } }, timeouts: { coder: 90000 }, repos: [] }
  const next = applyChanges(raw, { 'timeouts.scout': 2, maxFixRounds: 5, workflow: 'quick-fix' })
  assert.deepEqual(Object.keys(next), ['id', 'policy', 'team', 'timeouts', 'repos', 'maxFixRounds', 'workflow'])
  assert.deepEqual(next.team, raw.team, 'an old setting the page doesn’t show stays as it was')
  assert.deepEqual(next.timeouts, { coder: 90000, scout: 120000 }, 'an untouched timeout keeps its exact value')
  assert.deepEqual(next.policy, { secrets: ['x'] })
  assert.equal(raw.timeouts.scout, undefined, 'the input is not changed')
})

test('a port range gets both ends, and from may equal to', () => {
  assert.deepEqual(applyChanges({}, { 'ports.to': 4400 }).ports, { from: 4400, to: 4400 })
  assert.equal(fails({}, { 'ports.from': 5000, 'ports.to': 4000 })[0].path, 'ports')
  assert.equal(fails({}, { 'ports.from': 80 })[0].path, 'ports.from')
})

test('database copying switches on with commands, and off keeps them', () => {
  const on = applyChanges({}, { 'database.enabled': true, 'database.copy': 'createdb app_{task}', 'database.drop': 'dropdb app_{task}', 'database.env': [['DATABASE_URL', 'postgres://localhost/app_{task}']] })
  assert.deepEqual(on.database, { enabled: true, copy: 'createdb app_{task}', drop: 'dropdb app_{task}', env: { DATABASE_URL: 'postgres://localhost/app_{task}' } })
  const off = applyChanges(on, { 'database.enabled': false })
  assert.equal(off.database.enabled, false)
  assert.equal(off.database.copy, 'createdb app_{task}')
  assert.deepEqual(applyChanges({}, { 'database.default': 'none' }).database, { enabled: false, default: 'none' }, 'a new section starts switched off')
})

test('database commands need {task} or {port}, but only when the save touches them', () => {
  const problems = fails({}, { 'database.enabled': true, 'database.copy': 'createdb app' })
  assert.deepEqual(problems.map(item => item.path).sort(), ['database.copy', 'database.drop'])
  assert.match(problems.find(item => item.path === 'database.copy').message, /\{task\} or \{port\}/)
  const older = { database: { copy: 'createdb app', drop: 'dropdb app' } }
  assert.equal(applyChanges(older, { maxFixRounds: 2 }).maxFixRounds, 2, 'an unrelated save still works')
})

test('env names are checked one by one', () => {
  const problems = fails({ database: { enabled: false } }, { 'database.env': [['GOOD', 'a'], ['1BAD', 'b'], ['GOOD', 'c'], [' ', 'd']] })
  assert.deepEqual(problems.map(item => item.path), ['database.env.1', 'database.env.2', 'database.env.3'])
})

test('the working branch defaults to dev, saves, and must be a branch name', () => {
  assert.equal(editableValues({}).baseBranch, 'dev')
  assert.equal(applyChanges({}, { baseBranch: 'main' }).baseBranch, 'main')
  for (const bad of ['', 'two words', 'a..b', 7]) assert.equal(fails({}, { baseBranch: bad })[0].path, 'baseBranch', String(bad))
})

test('values are checked, and only the page’s fields can change', () => {
  assert.equal(fails({}, { 'timeouts.coder': 0 })[0].path, 'timeouts.coder')
  assert.equal(fails({}, { maxFixRounds: 1.5 })[0].path, 'maxFixRounds')
  assert.equal(fails({ memory: 'private' }, { worktrees: false })[0].path, 'memory', 'validateConfig’s problems carry their path')
  for (const path of ['permissionMode', 'policy.secrets', 'repos', 'memory', 'database.other', 'team.coder.model', 'timeouts.lunch']) {
    assert.equal(fails({}, { [path]: 'x' })[0].message, 'This setting can’t be changed here.', path)
  }
  assert.throws(() => applyChanges({}, null), SettingsError)
})

test('saving refuses a file that changed since it was read, and writes otherwise', () => {
  const project = makeProject()
  const target = { id: 'proj1', root: project.root }
  const first = readSettings(target)
  assert.equal(first.readOnly.repos[0].name, 'web')
  assert.deepEqual(first.readOnly.repos[0].test, ['npm test'])
  assert.equal(first.readOnly.repos[0].devServer, 'Started by you')
  assert.equal(first.invalid, null)
  const saved = saveSettings(target, { base: first.hash, changes: { 'timeouts.coder': 45 } })
  assert.notEqual(saved.hash, first.hash)
  const path = join(project.root, '.enki-pi/config.json')
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).timeouts.coder, 2700000)
  assert.throws(() => saveSettings(target, { base: first.hash, changes: { maxFixRounds: 1 } }), error => error.status === 409)
  writeFileSync(path, '{"id": "proj1", "maxFixRounds": "lots"}')
  assert.ok(readSettings(target).invalid.some(problem => problem.startsWith('maxFixRounds')), 'an invalid file is reported, not thrown')
})

test('models are the ones pi lists, with what each can do', t => {
  const before = process.env.ENKI_PI_BIN
  const fake = join(import.meta.dirname, 'helpers/fake-pi.mjs')
  process.env.ENKI_PI_BIN = '/no/such/pi'
  t.after(() => (before === undefined ? delete process.env.ENKI_PI_BIN : (process.env.ENKI_PI_BIN = before)))
  assert.deepEqual([modelCatalog().source, modelCatalog().models], ['none', []], 'with no pi, nothing is offered and nothing is made up')
  process.env.ENKI_PI_BIN = fake
  const result = modelCatalog()
  assert.equal(result.source, 'pi')
  assert.deepEqual(result.models.map(model => model.id), ['anthropic/claude-opus-5-5', 'anthropic/claude-haiku-4-5', 'local/tiny'])
  const [opus, , tiny] = result.models
  assert.deepEqual([opus.label, opus.window, opus.efforts.includes('high')], ['claude-opus-5-5 (anthropic)', 1000000, true])
  assert.deepEqual([tiny.window, tiny.efforts], [32000, ['off']], 'a model without thinking has only off')
})
