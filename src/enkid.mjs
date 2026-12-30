// enkid: the one process per computer that owns the pi workers. The enki CLI runs once per command, so it asks this over a local socket.
import { closeSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { dirname, join } from 'node:path'
import { orchestrators } from './orchestrators.mjs'
import { enkiHome } from './state.mjs'
import { lastReply } from './transcript.mjs'
import { startWorker } from './workers.mjs'

export const socketPath = () => join(enkiHome(), 'enkid.sock')
/** Raised when the dashboard needs something of enkid it didn't have. */
export const CHAT_VERSION = 2
const IDLE_EXIT_MS = () => Number(process.env.ENKI_DAEMON_IDLE_MS) || 10 * 60 * 1000

const alive = () =>
  new Promise(done => {
    const probe = request({ socketPath: socketPath(), path: '/health', method: 'POST' }, response => { response.resume(); done(true) })
    // Only these two mean nobody is there: any other error is a daemon too busy to answer.
    probe.on('error', error => done(!['ENOENT', 'ECONNREFUSED'].includes(error.code)))
    probe.end()
  })

/** Runs `fn` while no other enkid is starting: `enki team start` asks for one from several places at once. */
async function startingAlone(fn) {
  const lock = `${socketPath()}.lock`
  mkdirSync(dirname(lock), { recursive: true })
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'))
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
      if (age > 10000) rmSync(lock, { force: true }) // Left by one that died while starting.
      else await new Promise(done => setTimeout(done, 25))
    }
  }
  try {
    return await fn()
  } finally {
    rmSync(lock, { force: true })
  }
}

/** Serves until shut down, or until it has had no workers for a while. */
export async function serve() {
  const agents = new Map() // name -> { worker, status: 'idle' | 'working', error, session, active }
  const chats = orchestrators() // the dashboard's
  let lastBusy = Date.now()

  const status = name => {
    const agent = agents.get(name)
    return agent?.worker.child.exitCode === null ? { agent_status: agent.status, error: agent.error, tool: agent.tool } : null
  }

  async function start({ name, args, cwd, env, taskDir, role, container }) {
    if (status(name)) return { started: false }
    const worker = await startWorker({ taskDir, role, args, cwd, env, container })
    const session = args[args.indexOf('--session-dir') + 1]
    const agent = { worker, status: 'idle', error: null, session, tool: null, active: Date.now() }
    // The worker's own events say what it is doing: no transcript reading needed.
    worker.on(record => {
      agent.active = Date.now()
      if (record.type === 'tool_execution_start') agent.tool = record.toolName ?? null
      else if (record.type === 'tool_execution_end' || record.type === 'agent_settled') agent.tool = null
    })
    agents.set(name, agent)
    return { started: true }
  }

  function prompt({ name, message }) {
    const agent = agents.get(name)
    if (!status(name)) throw Object.assign(new Error(`${name} is not running`), { code: 'agent_not_found' })
    Object.assign(agent, { status: 'working', error: null, active: Date.now() })
    agent.worker.prompt(message).catch(error => { agent.error = error.message }).finally(() => { agent.status = 'idle' })
    return { agent_status: 'working' }
  }

  /** `timeout` is how long the worker may show no sign of life, not how long the work may take. */
  async function wait({ name, until, timeout }) {
    const from = Date.now()
    for (;;) {
      const now = status(name)
      // "done" and "idle" are the same here: a worker never waits on a dialog, it has finished or it is working.
      if (!now) throw Object.assign(new Error(`${name} is not running`), { code: 'agent_not_found' })
      if (until.includes(now.agent_status) || (now.agent_status === 'idle' && until.includes('done'))) return now
      if (Date.now() - Math.max(from, agents.get(name).active) > timeout) return { timeout: true }
      await new Promise(done => setTimeout(done, 100))
    }
  }

  const routes = {
    // `chat` says what this enkid can do for the dashboard: one started before an update can't do all of it.
    health: () => ({ pid: process.pid, chat: CHAT_VERSION }),
    start,
    list: () => ({ agents: [...agents.keys()].flatMap(name => (status(name) ? [{ name, ...status(name) }] : [])).concat(chats.live()) }),
    get: ({ name }) => ({ agent: status(name) }),
    prompt,
    wait,
    read: ({ name, lines }) => ({ text: (lastReply(agents.get(name)?.session) ?? agents.get(name)?.worker.stderr().trim() ?? '').split('\n').slice(-lines).join('\n') }),
    /** Interrupts a worker, as Escape would: its conversation stays, and it can be told to go on. */
    async abort({ name }) {
      const agent = agents.get(name)
      if (!status(name)) return {}
      await agent.worker.send({ type: 'abort' })
      // The prompt it was on has to come back first, or what is sent next would be taken for part of it.
      for (let tries = 0; tries < 100 && agent.status === 'working' && status(name); tries++) await new Promise(done => setTimeout(done, 50))
      return {}
    },
    async stop({ name }) {
      await agents.get(name)?.worker.stop()
      agents.delete(name)
      return {}
    },
    async shutdown() {
      await Promise.all([chats.stopAll(), ...[...agents.keys()].map(name => routes.stop({ name }))])
      setTimeout(() => process.exit(0), 50)
      return {}
    },
    ...chats.routes,
  }

  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', async () => {
      const send = (code, value) => { response.writeHead(code, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)) }
      try {
        const handler = routes[request.url.slice(1)]
        if (!handler) return send(404, { error: { message: 'no such route' } })
        send(200, (await handler(body ? JSON.parse(body) : {})) ?? {})
      } catch (error) {
        send(500, { error: { code: error.code, message: error.message } })
      }
    })
  })

  const path = socketPath()
  // A second daemon would take the socket from the first and its workers: if one answers, this one has nothing to do.
  const serving = await startingAlone(async () => {
    if (await alive()) return false
    rmSync(path, { force: true }) // A leftover from a daemon that died.
    await new Promise((done, fail) => server.once('error', fail).listen(path, done))
    writeFileSync(join(enkiHome(), 'enkid.json'), JSON.stringify({ pid: process.pid }))
    return true
  })
  if (!serving) process.exit(0)
  const own = statSync(path).ino

  // It never exits while it owns a worker; with none it leaves after a quiet spell.
  const timer = setInterval(() => {
    if (chats.live().length > 0 || [...agents.keys()].some(name => status(name))) lastBusy = Date.now()
    else if (Date.now() - lastBusy > IDLE_EXIT_MS()) process.exit(0)
  }, 1000)
  timer.unref()
  process.on('exit', () => {
    if (statSync(path, { throwIfNoEntry: false })?.ino === own) rmSync(path, { force: true })
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => routes.shutdown())
}
