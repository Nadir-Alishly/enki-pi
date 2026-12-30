// The dashboard's orchestrators: one `pi --mode rpc` per task, owned by enkid, so closing the browser stops nothing.
// It is an ordinary pi session with enki's extension: the same skills, prompt and approvals as in a terminal. This
// module only drives it: messages in, and what the page shows while it works out. What it said is in pi's own session file.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { APPROVE } from './choices.mjs'
import { killGroup } from './processes.mjs'
import { readState } from './state.mjs'
import { openRpc } from './workers.mjs'

const DIALOGS = new Set(['select', 'confirm', 'input', 'editor'])
/** Commands that would tie this session to another task, or set a project up. */
const HIDDEN_COMMANDS = new Set(['enki-init', 'enki-task', 'enki-resume', 'skill:enki-init'])
const START_TIMEOUT_MS = 60000
const OUTPUT_KEEP = 8000

/** This process's environment without what ties it to the pi session, herdr pane or worker that happened to start it. */
export function cleanEnv(env = process.env) {
  const own = /^(HERDR_|ENKI_PI_(?!BIN$))|^(PI_SESSION_ID|PI_SESSION_FILE|PI_MODEL|PI_PROVIDER|PI_REASONING_LEVEL|PI_CODING_AGENT|ENKI_BACKEND|ENKI_ORCHESTRATOR_MODEL)$/
  return Object.fromEntries(Object.entries(env).filter(([key]) => !own.test(key)))
}

/** The name an orchestrator goes by in enkid's list of live agents. */
export const chatName = taskDir => `orchestrator:${taskDir}`

class Orchestrator {
  constructor({ taskDir, onExit }) {
    this.taskDir = taskDir
    this.onExit = onExit
    this.rev = 1
    this.waiting = new Set()
    this.alive = false
    this.status = 'starting'
    this.live = null // the reply being written: { at, blocks, done }
    this.tools = new Map()
    this.dialogs = new Map()
    this.queue = { steering: [], followUp: [] }
    this.bashRun = null
    this.activity = null
    this.notice = null
    this.error = null
    this.model = null
    this.thinking = null
    this.auto = null // the answer the user already gave to a dialog that is still to come
    this.nextText = null
    this.spoken = false
  }

  bump() {
    this.rev += 1
    for (const wake of this.waiting) wake()
    this.waiting.clear()
  }

  async start({ cwd, session, dir, model, thinking, name }) {
    mkdirSync(dir, { recursive: true })
    const fresh = !readdirSync(dir).some(file => file.endsWith('.jsonl'))
    // A conversation that already exists keeps the model it was on.
    const args = ['--mode', 'rpc', '--session-dir', dir, '--session-id', session, '--name', name, ...(fresh && model ? ['--model', model] : []), ...(fresh && thinking ? ['--thinking', thinking] : [])]
    const child = spawn(process.env.ENKI_PI_BIN || 'pi', args, { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], detached: true }) // Its own group, so halt() finds its background jobs.
    this.rpc = openRpc(child)
    this.rpc.on(record => this.take(record))
    this.alive = true
    this.rpc.exited.then(code => {
      this.alive = false
      this.dialogs.clear()
      this.tools.clear()
      Object.assign(this, { status: 'stopped', live: null, activity: null, bashRun: null, error: this.closing ? null : `The orchestrator stopped (pi exited ${code}). ${this.rpc.stderr().trim().slice(-300)}`.trim() })
      this.bump()
      this.onExit()
    })
    let timer
    try {
      const state = await Promise.race([
        this.rpc.send({ type: 'get_state' }),
        new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('pi did not answer in a minute')), START_TIMEOUT_MS) }),
      ])
      this.setModel(state?.model)
      this.thinking = state?.thinkingLevel ?? null
      const { commands = [] } = (await this.rpc.send({ type: 'get_commands' })) ?? {}
      if (!commands.some(command => command.name === 'enki-approve')) throw new Error('enki is not installed in pi, so an orchestrator has none of its tools. Run: pi install git:github.com/Nadir-Alishly/enki')
    } catch (error) {
      await this.stop()
      throw error
    } finally {
      clearTimeout(timer)
    }
    this.status = 'idle'
    this.bump()
    return this
  }

  setModel(model) {
    this.model = model?.id ? `${model.provider}/${model.id}` : null
  }

  /** One record from pi. */
  take(record) {
    switch (record.type) {
      case 'agent_start':
        Object.assign(this, { status: 'working', error: null })
        break
      case 'agent_settled':
        Object.assign(this, { status: 'idle', activity: null, notice: this.notice?.kind === 'error' ? this.notice : null })
        this.tools.clear()
        this.finishIfDone()
        break
      case 'message_start':
        if (record.message?.role !== 'assistant') return
        this.live = { at: record.message.timestamp ?? null, blocks: [], done: false }
        this.tools.clear()
        break
      case 'message_update':
        if (!this.delta(record.assistantMessageEvent)) return
        break
      case 'message_end':
        if (record.message?.role === 'assistant' && this.live) this.live.done = true
        break
      case 'tool_execution_start':
        this.tools.set(record.toolCallId, { id: record.toolCallId, name: record.toolName, output: '' })
        break
      case 'tool_execution_update': {
        const tool = this.tools.get(record.toolCallId)
        const text = (record.partialResult?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
        if (!tool || !text) return
        tool.output = text.slice(-OUTPUT_KEEP)
        break
      }
      case 'tool_execution_end':
        this.tools.delete(record.toolCallId)
        break
      case 'queue_update':
        this.queue = { steering: record.steering ?? [], followUp: record.followUp ?? [] }
        break
      case 'thinking_level_changed':
        this.thinking = record.level
        break
      case 'compaction_start':
        this.activity = 'Compacting the conversation'
        break
      case 'compaction_end':
        this.activity = null
        if (record.errorMessage) this.notice = { kind: 'error', text: `Compacting failed: ${record.errorMessage}` }
        break
      case 'auto_retry_start':
        this.activity = `The model request failed, trying again (${record.attempt} of ${record.maxAttempts})`
        break
      case 'auto_retry_end':
        this.activity = null
        break
      case 'bash_execution_update':
        if (!this.bashRun) return
        this.bashRun.output = (this.bashRun.output + record.delta).slice(-OUTPUT_KEEP)
        break
      case 'extension_ui_request':
        if (!this.ui(record)) return
        break
      default:
        return
    }
    this.bump()
  }

  delta(event) {
    if (!event || !this.live) return false
    const { blocks } = this.live
    const at = event.contentIndex
    const [, type, what] = /^(text|thinking|toolcall)_(start|delta|end)$/.exec(event.type) ?? []
    if (!type) return false
    if (type === 'toolcall') {
      if (what === 'delta') return false
      blocks[at] = { type: 'tool', id: event.toolCall?.id ?? event.id, name: event.toolCall?.name ?? event.toolName, args: event.toolCall?.arguments ?? null }
    } else {
      blocks[at] ??= { type, text: '' }
      if (what === 'delta') blocks[at].text += event.delta
      else if (what === 'end') blocks[at].text = event.content ?? blocks[at].text
    }
    return true
  }

  ui(request) {
    if (request.method === 'notify') {
      // What extensions say as pi starts isn't about the task.
      if (!this.spoken) return false
      this.notice = { kind: request.notifyType ?? 'info', text: request.message }
      return true
    }
    if (!DIALOGS.has(request.method)) return false
    if (request.method === 'editor' && this.nextText !== null) {
      const value = this.nextText
      this.nextText = null
      this.rpc.write({ type: 'extension_ui_response', id: request.id, value })
      return false
    }
    this.dialogs.set(request.id, request)
    // pi answers a dialog with a timeout by itself, without a word: it only has to leave the page.
    if (request.timeout) setTimeout(() => { if (this.dialogs.delete(request.id)) this.bump() }, request.timeout).unref()
    if (this.auto && request.options?.includes(this.auto.value)) {
      const { value, then } = this.auto
      this.auto = null
      this.answer({ id: request.id, value, then })
    }
    return true
  }

  /** Answers a dialog. `then` is what the user typed for the text box that follows the choice. */
  answer({ id, value, cancelled = false, then = null }) {
    const request = this.dialogs.get(id)
    if (!request) throw new Error('That question is no longer open.')
    this.dialogs.delete(id)
    this.nextText = then
    this.rpc.write({ type: 'extension_ui_response', id, ...(cancelled ? { cancelled: true } : request.method === 'confirm' ? { confirmed: value === true } : { value }) })
    this.bump()
  }

  /** The user's decision on the spec or plan that waits: given to the dialog that asks for it, opened first when none is. */
  decide({ value, then = null }) {
    const open = [...this.dialogs.values()].find(request => request.options?.includes(APPROVE))
    if (open) return this.answer({ id: open.id, value, then })
    this.auto = { value, then }
    const mine = this.auto
    setTimeout(() => {
      if (this.auto !== mine) return
      this.auto = null
      this.notice = { kind: 'error', text: 'Your decision could not be recorded: pi never asked for it. Try again.' }
      this.bump()
    }, 15000).unref()
    return this.send({ text: '/enki-approve' })
  }

  /** A message, or a command. It returns once pi took it, not once the work is done: a command that asks something never would. */
  async send({ text, images = [], followUp = false }) {
    this.spoken = true
    this.notice = null
    const accepted = this.rpc.send({ type: 'prompt', message: text, ...(images.length ? { images } : {}), streamingBehavior: followUp ? 'followUp' : 'steer' })
    accepted.catch(error => {
      if (!this.alive) return
      this.notice = { kind: 'error', text: error.message }
      this.bump()
    })
    await Promise.race([accepted, new Promise(done => setTimeout(done, 1000))])
  }

  bash({ command, exclude = false }) {
    if (this.bashRun) throw new Error('A command is already running. Press Esc to stop it.')
    this.bashRun = { command, output: '' }
    this.bump()
    this.rpc.send({ type: 'bash', command, excludeFromContext: exclude })
      .catch(error => { this.notice = { kind: 'error', text: error.message } })
      .finally(() => {
        this.bashRun = null
        this.bump()
      })
  }

  /** As Escape does in the terminal: what was queued comes back to be edited, and the reply stops. */
  async abort() {
    const { steering = [], followUp = [] } = (await this.rpc.send({ type: 'clear_queue' })) ?? {}
    for (const id of [...this.dialogs.keys()]) this.answer({ id, cancelled: true })
    if (this.bashRun) await this.rpc.send({ type: 'abort_bash' })
    await this.rpc.send({ type: 'abort' })
    return { queued: [...steering, ...followUp] }
  }

  async unqueue() {
    const { steering = [], followUp = [] } = (await this.rpc.send({ type: 'clear_queue' })) ?? {}
    return { queued: [...steering, ...followUp] }
  }

  async setup({ model, thinking }) {
    if (model) {
      const [provider, ...rest] = model.split('/')
      this.setModel(await this.rpc.send({ type: 'set_model', provider, modelId: rest.join('/') }))
    }
    if (thinking) await this.rpc.send({ type: 'set_thinking_level', level: thinking })
    this.thinking = (await this.rpc.send({ type: 'get_state' }))?.thinkingLevel ?? this.thinking
    this.bump()
  }

  compact({ instructions }) {
    this.rpc.send({ type: 'compact', ...(instructions ? { customInstructions: instructions } : {}) }).catch(error => {
      this.notice = { kind: 'error', text: error.message }
      this.bump()
    })
  }

  async commands() {
    const { commands = [] } = (await this.rpc.send({ type: 'get_commands' })) ?? {}
    return { commands: commands.filter(command => !HIDDEN_COMMANDS.has(command.name)).map(({ name, description }) => ({ name, description: description ?? '' })) }
  }

  /** A finished task needs no orchestrator: its conversation stays on disk. */
  finishIfDone() {
    try {
      if (readState(this.taskDir).phase === 'done') this.stop()
    } catch {
      // The task's folder is gone: nothing to orchestrate either.
      this.stop()
    }
  }

  async stop() {
    this.closing = true
    await this.rpc?.stop()
  }

  /** The user stopped the task: its reply ends, its commands and background jobs too. What it said stays. */
  async halt() {
    this.closing = true
    // Interrupted first, so the conversation ends as pi would leave it. If pi is stuck, it goes anyway.
    await Promise.race([this.abort().catch(() => {}), new Promise(done => setTimeout(done, 3000))])
    await this.rpc.stop()
    killGroup(this.rpc.child.pid)
  }

  get agentStatus() {
    return this.dialogs.size > 0 ? 'blocked' : this.status === 'working' || this.bashRun ? 'working' : 'idle'
  }

  snapshot() {
    const request = this.dialogs.values().next().value ?? null
    const approval = Boolean(request?.options?.includes(APPROVE))
    return {
      rev: this.rev,
      alive: this.alive,
      status: this.status,
      activity: this.activity,
      live: this.live && { ...this.live, blocks: this.live.blocks.filter(Boolean) },
      tools: [...this.tools.values()],
      // The page shows the spec or plan itself: its text isn't sent twice.
      dialog: request && { id: request.id, method: request.method, approval, title: approval ? null : request.title, message: request.message ?? null, options: request.options ?? null, prefill: request.prefill ?? '' },
      queue: this.queue,
      bash: this.bashRun,
      notice: this.notice,
      error: this.error,
      model: this.model,
      thinking: this.thinking,
    }
  }

  /** The state once it is newer than `since`, or as it is after `wait` ms. */
  async state({ since = 0, wait = 0 }) {
    if (since === this.rev && wait > 0) {
      let wake
      await new Promise(done => {
        wake = done
        this.waiting.add(done)
        setTimeout(done, wait)
      })
      this.waiting.delete(wake)
      // A reply arrives a few characters at a time: a short pause sends them together.
      if (this.live && !this.live.done) await new Promise(done => setTimeout(done, 60))
    }
    return this.snapshot()
  }
}

/** enkid's side: its orchestrators by task folder, and the routes that reach them. */
export function orchestrators() {
  const chats = new Map() // taskDir -> Promise<Orchestrator>
  const settled = new Map() // taskDir -> Orchestrator, once it started

  const find = taskDir => {
    const chat = settled.get(taskDir)
    if (!chat?.alive) throw Object.assign(new Error('The orchestrator is not running.'), { code: 'chat_not_running' })
    return chat
  }
  const on = method => async ({ task, ...body }) => (await find(task)[method](body)) ?? {}

  async function start({ task, ...options }) {
    if (settled.get(task)?.alive) return { started: false }
    // Two requests at once must not start two.
    if (!chats.has(task)) {
      const chat = new Orchestrator({ taskDir: task, onExit: () => chats.delete(task) })
      chats.set(task, chat.start(options).then(() => settled.set(task, chat), error => {
        chats.delete(task)
        throw error
      }))
    }
    await chats.get(task)
    return { started: true }
  }

  return {
    live: () => [...settled].filter(([, chat]) => chat.alive).map(([task, chat]) => ({ name: chatName(task), agent_status: chat.agentStatus, error: null, tool: chat.tools.values().next().value?.name ?? null })),
    stopAll: () => Promise.all([...settled.values()].filter(chat => chat.alive).map(chat => chat.stop())),
    routes: {
      'chat-start': start,
      'chat-state': async ({ task, ...body }) => ({ chat: (await settled.get(task)?.state(body)) ?? null }),
      'chat-send': on('send'),
      'chat-answer': on('answer'),
      'chat-decide': on('decide'),
      'chat-bash': on('bash'),
      'chat-abort': on('abort'),
      'chat-unqueue': on('unqueue'),
      'chat-setup': on('setup'),
      'chat-compact': on('compact'),
      'chat-commands': on('commands'),
      'chat-stop': async ({ task }) => {
        const chat = settled.get(task)
        if (chat?.alive) await chat.stop()
        return {}
      },
      'chat-halt': async ({ task }) => {
        // One that is still starting is waited for: it would go on otherwise.
        await chats.get(task)?.catch(() => {})
        const chat = settled.get(task)
        if (chat?.alive) await chat.halt()
        return {}
      },
    },
  }
}

export const hasSession = dir => existsSync(dir) && readdirSync(dir).some(file => file.endsWith('.jsonl'))
