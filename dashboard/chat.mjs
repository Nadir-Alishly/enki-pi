// Starting a task from the page, and its orchestrator's conversation: what was said comes from pi's session files, what
// is happening now from enkid. Nothing here decides anything: messages and answers go to the orchestrator as the user's.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as rpc from '../src/agents-rpc.mjs'
import { APPROVE, CHANGE_PLAN, CHANGE_SPEC } from '../src/choices.mjs'
import { EFFORTS } from '../src/config.mjs'
import { listWorkflows } from '../src/library.mjs'
import { loadProjectConfig } from '../src/memory.mjs'
import { cleanEnv, hasSession } from '../src/orchestrators.mjs'
import { pluginRoot } from '../src/paths.mjs'
import { listTasks, readEvents, readState, recordEvent, updateState } from '../src/state.mjs'
import { TASK_NAME } from '../src/task.mjs'
import { terminalState } from '../src/terminals.mjs'
import { planReport, specReport, waitingApproval } from '../src/workflow.mjs'
import { git } from '../src/worktrees.mjs'
import { modelCatalog } from './models.mjs'
import { SettingsError } from './settings.mjs'

const TEXT_MAX = 12000 // characters of one command's output the page gets
const PAGE = 300 // messages sent at once
const POLL_MS = 20000

const refuse = (status, message) => {
  throw new SettingsError(status, message)
}

// ---------- the conversation, from pi's session files ----------

const files = new Map() // path -> { offset, items }

const clip = text => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}\n… ${text.length - TEXT_MAX} more characters` : text)
const textOf = content => (typeof content === 'string' ? content : (content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'))
const imagesOf = content => (Array.isArray(content) ? content.filter(block => block.type === 'image').map(block => `data:${block.mimeType};base64,${block.data}`) : [])

// What the dashboard adds to the user's words for the orchestrator starts like this, and the page folds it away.
const ASIDE = '\n\n(From the dashboard: '

/**
 * What the user said. A command like /skill:enki-task arrives as the whole skill: the page shows its name, and what was
 * typed after it. A decision made with the page's buttons comes back as /enki-approve's result.
 */
function userItem(message) {
  const whole = textOf(message.content)
  const decided = /^\(I used \/enki-approve\.\)\s*([\s\S]*)$/.exec(whole)
  if (decided) return { kind: 'note', text: `Your decision was passed on\n${decided[1]}` }
  const skill = /^<skill name="([^"]+)"[^>]*>[\s\S]*?\n<\/skill>\s*([\s\S]*)$/.exec(whole)
  const [text, aside = null] = (skill ? skill[2] : whole).split(ASIDE)
  return { kind: 'user', text, aside: aside?.replace(/\)\s*$/, '') ?? null, skill: skill?.[1] ?? null, images: imagesOf(message.content) }
}

/** One session entry as the page shows it, or null for what pi keeps for itself. */
function itemOf(entry) {
  const base = { id: entry.id, at: entry.timestamp }
  const { message } = entry
  if (entry.type === 'custom_message') return entry.display ? { ...base, kind: 'note', text: clip(textOf(entry.content)) } : null
  if (entry.type === 'compaction') return { ...base, kind: 'divider', text: 'The conversation so far was summarized to make room.' }
  if (entry.type !== 'message') return null
  if (message.role === 'user') return { ...base, ...userItem(message) }
  if (message.role === 'assistant') {
    const blocks = (message.content ?? []).flatMap(block =>
      block.type === 'text' && block.text.trim() ? [{ type: 'text', text: block.text }]
        : block.type === 'thinking' && block.thinking?.trim() ? [{ type: 'thinking', text: block.thinking }]
          : block.type === 'toolCall' ? [{ type: 'tool', id: block.id, name: block.name, args: block.arguments }] : [])
    const error = message.stopReason === 'error' ? message.errorMessage ?? 'The model request failed.' : message.stopReason === 'aborted' ? 'Interrupted' : null
    return { ...base, kind: 'assistant', sent: message.timestamp ?? null, blocks, error, aborted: message.stopReason === 'aborted' }
  }
  if (message.role === 'toolResult') return { ...base, kind: 'result', call: message.toolCallId, name: message.toolName, text: clip(textOf(message.content)), images: imagesOf(message.content), failed: Boolean(message.isError) }
  if (message.role === 'bashExecution') return { ...base, kind: 'bash', command: message.command, text: clip(message.output ?? ''), code: message.exitCode ?? null, quiet: Boolean(message.excludeFromContext) }
  return null
}

/** A session file's items. Only what it gained since last time is read, and only whole lines. */
function itemsOf(path) {
  const size = statSync(path).size
  let known = files.get(path)
  if (!known || size < known.offset) files.set(path, (known = { offset: 0, items: [] }))
  if (size > known.offset) {
    const buffer = Buffer.alloc(size - known.offset)
    const fd = openSync(path, 'r')
    try {
      readSync(fd, buffer, 0, buffer.length, known.offset)
    } finally {
      closeSync(fd)
    }
    const end = buffer.lastIndexOf(10) + 1
    known.offset += end
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) {
      if (!line) continue
      try {
        const item = itemOf(JSON.parse(line))
        if (item) known.items.push(item)
      } catch {
        // Not an entry: nothing to show.
      }
    }
  }
  return known.items
}

/** Every session file the task's orchestrators wrote, in the order they took over. */
function sessionFiles(task) {
  const own = task.chat && existsSync(task.chat.dir) ? readdirSync(task.chat.dir).filter(name => name.endsWith('.jsonl')).sort().map(name => join(task.chat.dir, name)) : []
  const recorded = readEvents(task.taskDir).filter(event => event.type === 'orchestrator.session').map(event => event.data.file)
  return [...new Set([...recorded, ...own])].filter(path => typeof path === 'string' && path.endsWith('.jsonl') && existsSync(path))
}

/** The model and thinking level the task's latest conversation ran on, while pi still lists it. */
export function lastModel(task) {
  for (const path of sessionFiles(task).reverse()) {
    for (const line of readFileSync(path, 'utf8').split('\n').reverse()) {
      if (!line.includes('"assistant"')) continue
      try {
        const { message } = JSON.parse(line)
        if (message?.role !== 'assistant' || !message.model) continue
        const model = `${message.provider}/${message.model}`
        return modelCatalog().models.some(item => item.id === model) ? { model, thinking: EFFORTS.includes(message.thinkingLevel) ? message.thinkingLevel : null } : { model: null, thinking: null }
      } catch {
        // A line cut off as its terminal closed.
      }
    }
  }
  return { model: null, thinking: null }
}

function conversation(task) {
  const paths = sessionFiles(task)
  const items = paths.flatMap((path, index) => [...(index > 0 ? [{ id: `session-${index}`, kind: 'divider', text: 'A new conversation took over the task.' }] : []), ...itemsOf(path)])
  return { key: paths.join('|'), items }
}

// ---------- the state the page polls ----------

/** Whether this task's orchestrator is the dashboard's: a terminal that resumed it has taken it over. */
export const isChatTask = task => Boolean(task.chat) && task.chat.session === task.orchestratorPane

/** Nothing of a dashboard task goes on: the user stopped it, or its orchestrator is gone. `chat` is what enkid says of it. */
const isStopped = (task, chat) => task.phase !== 'done' && (Boolean(task.paused) || !chat?.alive)

let looked = { key: null, at: 0, state: null }
/** Whether the terminal a task runs in is still open. Asked every second while the page shows the task: looked up less often. */
function terminalOf(task) {
  // Its agents live in herdr's panes, which only a session in herdr can reach.
  if (task.herdr?.tab) return 'herdr'
  const key = task.orchestratorPane
  if (looked.key !== key || Date.now() - looked.at > 3000) looked = { key, at: Date.now(), state: terminalState(key) }
  return looked.state
}

/** The spec or plan that waits for the user, as its step wrote it. */
function waitingDocument(task) {
  const waiting = task.phase === 'done' ? null : waitingApproval(task.run)
  if (!waiting) return null
  const kind = waiting === 'spec-approval' ? 'spec' : 'plan'
  const report = kind === 'spec' ? specReport(task.run) : planReport(task.run)
  try {
    return { kind, report, text: readFileSync(join(task.taskDir, report), 'utf8') }
  } catch {
    return null
  }
}

/** What the files already show is left out of what is happening now, so nothing appears twice. */
function withoutSaved(chat, items) {
  if (!chat) return null
  const recent = items.slice(-60)
  const saved = chat.live && recent.some(item => item.kind === 'assistant' && item.sent === chat.live.at)
  const results = new Set(recent.filter(item => item.kind === 'result').map(item => item.call))
  return { ...chat, live: saved ? null : chat.live, tools: chat.tools.filter(tool => !results.has(tool.id)) }
}

/**
 * The conversation from item `from` on, and what is happening now. With `rev` and `key` from the last answer it waits
 * until something changed, for 20 seconds at most.
 */
export async function chatState(root, taskDir, { from = -1, rev = -1, key = null, before = null, gone = () => false }) {
  const deadline = Date.now() + POLL_MS
  for (;;) {
    const task = readState(taskDir)
    const mine = isChatTask(task)
    const chat = mine ? await rpc.chatState({ task: taskDir, since: rev, wait: key !== null && from >= 0 ? 1000 : 0 }) : null
    const talk = conversation(task)
    const total = talk.items.length
    if (before !== null) return { key: talk.key, start: Math.max(0, before - PAGE), items: talk.items.slice(Math.max(0, before - PAGE), before) }
    const document = waitingDocument(task)
    const terminal = mine || task.phase === 'done' ? null : terminalOf(task)
    // The rest of what the page shows of the chat: a change to any of it is news too.
    const id = [talk.key, mine, task.phase === 'done', document?.report ?? '', Boolean(chat?.alive), Boolean(task.paused), terminal].join('|')
    const reset = key !== id && !(key ?? '').startsWith(`${talk.key}|`)
    const changed = key !== id || total !== from || (chat?.rev ?? 0) !== rev
    if (changed || Date.now() > deadline || gone()) {
      const start = reset || from < 0 ? Math.max(0, total - PAGE) : from
      return { key: id, rev: chat?.rev ?? 0, start, total, reset: reset || from < 0, items: talk.items.slice(start), mode: mine ? 'dashboard' : 'terminal', terminal, stopped: mine && isStopped(task, chat), done: task.phase === 'done', chat: withoutSaved(chat, talk.items), document }
    }
    if (!chat) await new Promise(done => setTimeout(done, 1000))
  }
}

// ---------- starting ----------

export function startOptions(project) {
  const config = loadProjectConfig(project.root)
  const tasks = listTasks(project.root)
  return {
    workflow: config.workflow ?? 'full',
    workflows: listWorkflows(project.root).workflows.filter(item => item.problems.length === 0).map(({ id, name, description }) => ({ id, name, description: description ?? '' })),
    repos: config.repos.map(repo => repo.name),
    baseBranch: config.baseBranch,
    worktrees: config.worktrees,
    finished: tasks.filter(task => task.phase === 'done' && task.worktrees?.length).map(task => task.slug).reverse().filter((slug, index, all) => all.indexOf(slug) === index),
    models: modelCatalog().models.map(({ id, label, efforts }) => ({ id, label, efforts })),
    efforts: EFFORTS,
  }
}

const IMAGE = /^image\/(png|jpeg|gif|webp)$/
function checkImages(images) {
  if (!Array.isArray(images)) refuse(400, 'Not a list of pictures.')
  if (images.some(image => !IMAGE.test(image?.mimeType) || typeof image.data !== 'string')) refuse(422, 'Only PNG, JPEG, GIF and WebP images can be sent.')
}

/** Keeps the user's pictures as files in the task's folder: the orchestrator sees them in the message, and agents read files. */
function saveImages(taskDir, images) {
  if (images.length === 0) return []
  const dir = join(taskDir, 'pictures')
  mkdirSync(dir, { recursive: true })
  const from = readdirSync(dir).length
  return images.map(({ mimeType, data }, index) => {
    const path = join(dir, `${from + index + 1}.${mimeType.slice(6).replace('jpeg', 'jpg')}`)
    writeFileSync(path, Buffer.from(data, 'base64'))
    return path
  })
}
const forPi = images => images.map(({ data, mimeType }) => ({ type: 'image', data, mimeType }))

const enki = (args, { cwd, env }) =>
  new Promise(done => {
    execFile(process.execPath, [join(pluginRoot, 'bin', 'enki'), ...args], { cwd, env, encoding: 'utf8', timeout: 15 * 60000, maxBuffer: 4e6 }, (error, stdout, stderr) => done({ code: error ? error.code ?? 1 : 0, out: stdout, text: (stderr || stdout || error?.message || '').trim() }))
  })

/** The orchestrator's first message: the user's request, as /enki-task gives it, and what the form already did. */
const opening = (task, request, problem) =>
  [
    `/skill:enki-task ${request}`,
    `I started this task from its form, so task ${task.slug} exists already: its folder is ${task.taskDir}, and request.md holds my request word for word. Don't create it, and don't ask for a name: go on from finding each repo's memory. I read and answer you on the dashboard, not in a terminal: terminal commands such as /clear mean nothing here.${problem ? ` Starting its agents ran into a problem, so deal with that first: ${problem}` : ''})`,
  ].join(ASIDE)

/** What a new conversation is told first: how to start the task, or how to pick it up when it had begun without it. */
const firstWords = (task, text, aside) =>
  task.phase === 'intake' && Object.values(task.run?.steps ?? {}).every(step => step.visits === 0)
    ? opening(task, text, null)
    : `/skill:enki-resume ${task.slug}${text ? `\n\n${text}` : ''}${ASIDE}${aside})`

async function ensureChat(task) {
  const { session, dir, model, thinking } = task.chat
  const fresh = !hasSession(dir)
  const { started } = await rpc.chat('start', { task: task.taskDir, cwd: task.projectRoot, session, dir, model, thinking, name: task.slug })
  return { fresh, started }
}

export async function startTask(project, { request, name, images = [], workflow = null, repos = [], on = null, model = null, thinking = null }) {
  if (typeof request !== 'string' || !request.trim()) refuse(422, 'Say what you want done.')
  if (typeof name !== 'string' || !TASK_NAME.test(name)) refuse(422, 'The name needs lowercase letters, digits and hyphens, at most 23 characters, like login-error. It may have folders before it, like fix/login-error.')
  if (!Array.isArray(repos)) refuse(400, 'Not a list of repos.')
  checkImages(images)
  const texts = [workflow, on, model, thinking, ...repos].filter(value => value !== null)
  // Each goes on a command line: a value that looks like a flag is refused.
  if (texts.some(value => typeof value !== 'string' || value.startsWith('-') || !value.trim())) refuse(422, 'That form could not be read. Reload the page and try again.')
  if (thinking && !EFFORTS.includes(thinking)) refuse(422, `Thinking is one of ${EFFORTS.join(', ')}.`)

  const session = randomUUID()
  // The commands run as this conversation's, so the task belongs to it from the start.
  const env = { ...cleanEnv(), PI_SESSION_ID: session, ...(model ? { ENKI_ORCHESTRATOR_MODEL: model } : {}) }
  const path = join(tmpdir(), `enki-request-${session}.md`)
  writeFileSync(path, request, { mode: 0o600 })
  let result
  try {
    result = await enki(['task', 'new', name, '--request', path, ...repos.flatMap(repo => ['--repo', repo]), ...(workflow ? ['--workflow', workflow] : []), ...(on ? ['--on', on] : [])], { cwd: project.root, env })
  } finally {
    rmSync(path, { force: true })
  }
  const made = listTasks(project.root).find(task => task.orchestratorPane === session)
  if (!made) refuse(409, result.text || 'The task could not be started.')
  const task = updateState(made.taskDir, state => {
    state.chat = { session, dir: join(made.taskDir, 'sessions', 'orchestrator'), model, thinking }
  })
  const pictures = saveImages(task.taskDir, images)
  // The steps before the plan work from request.md, so it says where they are.
  if (pictures.length) appendFileSync(join(task.taskDir, 'request.md'), `\n## Pictures\n\nThe user added these to the request:\n\n${pictures.map(path => `- ${path}`).join('\n')}\n`)
  // The task exists now: what goes wrong from here shows on its page, where it can be dealt with.
  let warning = null
  try {
    await ensureChat(task)
    await rpc.chat('send', { task: task.taskDir, text: opening(task, request.trim(), result.code === 0 ? null : result.text), images: forPi(images) })
  } catch (error) {
    warning = error.message
  }
  return { task: task.id, warning }
}

// ---------- what the page sends ----------

const LEVELS = new Set(EFFORTS)
// pi's own commands exist only in its terminal: sent as a message, the model would just read them.
const TERMINAL_ONLY = new Set('settings scoped-models login logout llama new resume name session tree fork clone import copy export share bug trust mcp reload hotkeys changelog quit debug enki-init enki-task enki-resume'.split(' '))

/** Runs an enki command as the task's orchestrator would, and gives what it printed. */
async function asOrchestrator(task, args) {
  const env = { ...cleanEnv(), PI_SESSION_ID: task.chat.session, ...(task.chat.model ? { ENKI_ORCHESTRATOR_MODEL: task.chat.model } : {}) }
  const { code, out, text } = await enki([...args, '--task', task.id], { cwd: task.projectRoot, env })
  if (code !== 0) refuse(409, text || 'enki could not do that.')
  return out
}

const list = names => names.join(', ')

/** Brings a stopped task back, and tells its orchestrator where things stand: it saw none of it. `why` opens what it is told. */
async function wake(task, carryOn, why = carryOn ? 'I resumed the task: it had stopped.' : 'The task had stopped, and I started you again with the message above. Deal with that first: it may change what the steps should do.') {
  const { wait, queued, problems } = JSON.parse(await asOrchestrator(task, ['unpause', ...(carryOn ? ['--carry-on'] : [])]))
  const { fresh } = await ensureChat(task)
  const told = [
    why,
    wait.length > 0 && `Going on, or finished with a result nobody has read: ${list(wait)}. Wait for each with enki_background, as in ["wait", "${wait[0]}"].`,
    queued.length > 0 && `Cut off midway and queued again: ${list(queued)}. ${carryOn ? 'Start each again.' : 'They do nothing until you start them. An agent still has its conversation and its files as it left them, so brief it with what changes, or to carry on where it was.'}`,
    problems.length > 0 && `Could not go on by themselves: ${problems.join('; ')}.`,
    'Your background jobs from before are gone. See enki next for the rest.',
  ]
  return { fresh, aside: told.filter(Boolean).join(' ') }
}

// Stopping, resuming and sending to a stopped task take a while, and must not cross.
const turns = new Map()
function inTurn(taskDir, fn) {
  const run = (turns.get(taskDir) ?? Promise.resolve()).then(fn)
  turns.set(taskDir, run.catch(() => {}))
  return run
}

async function message(task, { text = '', images = [], followUp = false }) {
  if (typeof text !== 'string') refuse(400, 'Not a message.')
  checkImages(images)
  if (!text.trim() && images.length === 0) refuse(422, 'Write something first.')
  const command = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim())
  const at = { task: task.taskDir }
  if (command && TERMINAL_ONLY.has(command[1])) refuse(422, `/${command[1]} works only in a terminal.`)
  const shell = /^(!!?)\s*([\s\S]+)$/.exec(text.trim())
  let woken = null
  if (isStopped(task, await rpc.chatState({ task: task.taskDir }))) {
    if (command || shell) refuse(409, 'The task is stopped. Resume it first, or send a message.')
    woken = await wake(task, false)
  }
  if (command?.[1] === 'compact') return rpc.chat('compact', { ...at, instructions: command[2] || null })
  if (command?.[1] === 'model') {
    if (!modelCatalog().models.some(model => model.id === command[2])) refuse(422, 'Pick a model from the list, like /model anthropic/claude-opus-5-6.')
    return rpc.chat('setup', { ...at, model: command[2] })
  }
  if (command?.[1] === 'thinking') {
    if (!LEVELS.has(command[2])) refuse(422, `Thinking is one of ${EFFORTS.join(', ')}.`)
    return rpc.chat('setup', { ...at, thinking: command[2] })
  }
  if (shell) return rpc.chat('bash', { ...at, command: shell[2], exclude: shell[1] === '!!' })
  // The first message of all carries the skill.
  const pictures = saveImages(task.taskDir, images)
  const aside = [woken?.aside, pictures.length > 0 && `The pictures are saved as ${list(pictures)}: name them in a brief when an agent should see them.`].filter(Boolean).join(' ')
  const words = woken?.fresh ? firstWords(task, text, aside) : aside ? `${text}${ASIDE}${aside})` : text
  return rpc.chat('send', { ...at, text: words, followUp: Boolean(followUp), images: forPi(images) })
}

const DECISIONS = { approve: APPROVE, 'change-plan': CHANGE_PLAN, 'change-spec': CHANGE_SPEC }

/** The user's click on the spec or plan they were shown. If another version waits by now, they haven't seen it. */
async function decide(task, { decision, report, note = '' }) {
  const document = waitingDocument(task)
  if (!document) refuse(409, 'Nothing is waiting for your approval any more.')
  if (document.report !== report) refuse(409, `The ${document.kind} has changed since this page showed it. Read the new one first.`)
  const value = DECISIONS[decision]
  if (!value || (decision === 'change-plan' && document.kind === 'spec')) refuse(400, 'Not a decision.')
  if (decision !== 'approve' && !(typeof note === 'string' && note.trim())) refuse(422, 'Say what should change.')
  if (isStopped(task, await rpc.chatState({ task: task.taskDir }))) await wake(task, false)
  return rpc.chat('decide', { task: task.taskDir, value, then: decision === 'approve' ? null : note.trim() })
}

async function resume(task) {
  if (!isStopped(task, await rpc.chatState({ task: task.taskDir }))) return
  const { fresh, aside } = await wake(task, true)
  const request = join(task.taskDir, 'request.md')
  const said = existsSync(request) ? readFileSync(request, 'utf8').replace(/^# Request\s*/, '').trim() : ''
  const words = fresh ? firstWords(task, said, aside) : `Carry on.${ASIDE}${aside})`
  await rpc.chat('send', { task: task.taskDir, text: words })
}

/**
 * A task whose terminal was closed goes on here, with a new orchestrator: it reads where things stand from the task's
 * files. One that is still open keeps the task: two would give the agents conflicting work. `sure` is the user's word that
 * it is closed, for one enki knows nothing about.
 */
async function adopt(taskDir, { sure = false }) {
  const task = readState(taskDir)
  if (isChatTask(task)) return
  if (task.phase === 'done') refuse(409, 'This task is finished.')
  looked.key = null // As it is now, not as it was a moment ago.
  const terminal = terminalOf(task)
  if (terminal === 'herdr') refuse(409, 'Its agents run in herdr, so it can only go on in a terminal there.')
  if (terminal === 'open') refuse(409, 'The pi session that runs this task is still open. Close it first, then continue here.')
  if (terminal === 'unknown' && !sure) refuse(409, 'Enki can’t tell whether the terminal that runs this task is closed.')
  const session = randomUUID()
  const { model, thinking } = lastModel(task) // As it ran: a change of model is the user's to make.
  const taken = updateState(taskDir, state => {
    state.orchestratorPane = session
    // A folder of its own: the earlier conversation stays as it is, above this one.
    state.chat = { session, dir: join(taskDir, 'sessions', `orchestrator-${session.slice(0, 8)}`), model, thinking }
  })
  recordEvent(taskDir, 'task.rebound', { from: task.orchestratorPane, to: session })
  const { aside } = await wake(taken, true, 'I took this task over from a terminal, which is closed. You are a new conversation, and I read and answer you on the dashboard: terminal commands such as /clear mean nothing here.')
  await rpc.chat('send', { task: taskDir, text: `/skill:enki-resume ${task.slug}${ASIDE}${aside})` })
}

/** The user drops the task: what it did so far is committed as unfinished work, on its branch. */
async function abandon(task) {
  await asOrchestrator(task, ['pause'])
  await asOrchestrator(task, ['phase', 'done', '--abandon'])
}

/** One thing the user did in the chat of a task the dashboard runs. */
export async function chatAction(project, taskDir, body) {
  const task = readState(taskDir)
  if (body.action === 'adopt') {
    await inTurn(taskDir, () => adopt(taskDir, body))
    return { ok: true }
  }
  if (!isChatTask(task)) refuse(409, 'This task runs in a terminal: talk to its orchestrator there.')
  if (task.phase === 'done') refuse(409, 'This task is finished.')
  const at = { task: taskDir }
  try {
    switch (body.action) {
      case 'send': return { ok: true, ...(await inTurn(taskDir, () => message(readState(taskDir), body))) }
      case 'decide': return { ok: true, ...(await inTurn(taskDir, () => decide(readState(taskDir), body))) }
      case 'stop': await inTurn(taskDir, () => asOrchestrator(task, ['pause'])); return { ok: true }
      case 'resume': await inTurn(taskDir, () => resume(readState(taskDir))); return { ok: true }
      case 'abandon': await inTurn(taskDir, () => abandon(task)); return { ok: true }
      case 'answer': return { ok: true, ...(await rpc.chat('answer', { ...at, id: body.id, value: body.value, cancelled: body.cancelled === true, then: typeof body.then === 'string' ? body.then : null })) }
      case 'abort': return await rpc.chat('abort', at)
      case 'unqueue': return await rpc.chat('unqueue', at)
      case 'commands': return await rpc.chat('commands', at)
      default: return refuse(400, 'Unknown action.')
    }
  } catch (error) {
    if (error instanceof SettingsError) throw error
    throw new SettingsError(502, error.message)
  }
}

// ---------- @files ----------

let listed = { root: null, at: 0, files: [] }

/** The project's files whose path contains the letters typed, in order: the closest first. */
export function findFiles(project, query) {
  if (listed.root !== project.root || Date.now() - listed.at > 15000) {
    const repos = loadProjectConfig(project.root).repos
    const found = repos.flatMap(repo => {
      const out = git(join(project.root, repo.path), ['ls-files', '-co', '--exclude-standard'], { allowFail: true }) ?? ''
      const prefix = repo.path === '.' ? '' : `${repo.path.replace(/\/$/, '')}/`
      return out.split('\n').filter(Boolean).map(name => `${prefix}${name}`)
    })
    listed = { root: project.root, at: Date.now(), files: [...new Set(found)] }
  }
  const wanted = query.toLowerCase()
  const score = path => {
    const low = path.toLowerCase()
    const name = low.slice(low.lastIndexOf('/') + 1)
    if (name.startsWith(wanted)) return 0
    if (name.includes(wanted)) return 1
    if (low.includes(wanted)) return 2
    let at = -1
    for (const letter of wanted) if ((at = low.indexOf(letter, at + 1)) === -1) return null
    return 3
  }
  return { files: listed.files.map(path => ({ path, rank: score(path) })).filter(item => item.rank !== null).sort((a, b) => a.rank - b.rank || a.path.length - b.path.length).slice(0, 20).map(item => item.path) }
}
