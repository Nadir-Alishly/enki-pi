// A stand-in for the dashboard's orchestrator: `pi --mode rpc` with enki's extension, driven by what it is told.
// It writes pi's session file and runs enki's real dialogs, so the dashboard meets the same records as with pi.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { askQuestions, present, waitingDocument } from '../../src/present.mjs'

export async function run(args) {
  const flag = name => args[args.indexOf(name) + 1]
  const dir = flag('--session-dir')
  const session = flag('--session-id')
  process.env.PI_SESSION_ID = session
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `2026-12-06T10-00-00-000Z_${session}.jsonl`)
  let n = existsSync(file) ? 1000 : 0
  const out = record => process.stdout.write(`${JSON.stringify(record)}\n`)
  const entry = value => appendFileSync(file, `${JSON.stringify({ id: `e${++n}`, timestamp: new Date().toISOString(), ...value })}\n`)
  const said = message => entry({ type: 'message', message: { timestamp: Date.now(), ...message } })
  const text = value => [{ type: 'text', text: value }]
  const dialogs = new Map()
  let level = args.includes('--thinking') ? flag('--thinking') : 'high'
  let model = { provider: 'anthropic', id: 'claude-opus-5-5' }
  let queue = []
  let busy = null

  const dialog = (method, request) =>
    new Promise(done => {
      const id = `d${++n}`
      dialogs.set(id, done)
      out({ type: 'extension_ui_request', id, method, ...request })
    })
  const ui = {
    select: (title, options) => dialog('select', { title, options }),
    editor: (title, prefill) => dialog('editor', { title, prefill }),
  }

  const reply = value => {
    const timestamp = Date.now()
    out({ type: 'message_start', message: { role: 'assistant', timestamp } })
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } })
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: value } })
    return () => {
      out({ type: 'message_end', message: { role: 'assistant', timestamp } })
      entry({ type: 'message', message: { role: 'assistant', timestamp, stopReason: 'stop', content: text(value) } })
    }
  }

  async function turn(message) {
    out({ type: 'agent_start' })
    said({ role: 'user', content: message })
    if (/^slow/.test(message)) {
      const end = reply('Working on it')
      const stopped = await new Promise(done => { busy = done; setTimeout(() => done(false), 20000).unref() })
      busy = null
      if (!stopped) end()
    } else if (/^ask me/.test(message)) {
      reply(`You said: ${await askQuestions({ questions: [{ question: 'Which color?', options: [{ label: 'Red', description: 'Like a tomato' }, { label: 'Blue' }] }], ui, hasUI: true, mode: 'rpc' })}`)()
    } else reply(`Heard: ${message}`)()
    out({ type: 'agent_settled' })
    if (queue.length) turn(queue.shift())
  }

  const handle = {
    get_state: () => ({ sessionId: session, sessionFile: file, model, thinkingLevel: level }),
    get_commands: () => ({ commands: process.env.FAKE_PI_NO_ENKI ? [] : [{ name: 'enki-approve' }, { name: 'enki-task' }, { name: 'skill:tidy', description: 'Tidies up' }] }),
    prompt({ message: words, images = [] }) {
      const message = images.length ? `${words} [${images.length} picture${images.length > 1 ? 's' : ''}]` : words
      if (message === '/enki-approve') {
        const found = waitingDocument({ root: process.cwd() })
        present({ root: process.cwd(), kind: found.kind, ui, hasUI: true, mode: 'rpc' }).then(result => turn(`(I used /enki-approve.) ${result}`))
      } else if (busy) {
        queue.push(message)
        out({ type: 'queue_update', steering: queue, followUp: [] })
      } else turn(message.replace(/^\/skill:(\S+) ?/, (_, name) => `<skill name="${name}" location="x">\nThe skill.\n</skill>\n\n`))
      return { disposition: 'started' }
    },
    clear_queue() {
      const steering = queue
      queue = []
      out({ type: 'queue_update', steering: [], followUp: [] })
      return { steering, followUp: [] }
    },
    abort: () => void busy?.(true),
    set_model: ({ provider, modelId }) => (model = { provider, id: modelId }),
    set_thinking_level: given => void (level = given.level),
    bash({ command, excludeFromContext }) {
      said({ role: 'bashExecution', command, output: `ran ${command}`, exitCode: 0, excludeFromContext })
      return { output: `ran ${command}`, exitCode: 0 }
    },
  }

  let buffer = ''
  process.stdin.setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const command = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      if (command.type === 'extension_ui_response') {
        dialogs.get(command.id)?.(command.cancelled ? undefined : command.value)
        dialogs.delete(command.id)
        continue
      }
      out({ type: 'response', id: command.id, success: true, data: handle[command.type]?.(command) ?? {} })
    }
  })
  process.stdin.on('end', () => process.exit(0))
  await new Promise(() => {})
}
