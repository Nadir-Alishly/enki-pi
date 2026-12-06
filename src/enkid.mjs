// enkid: the one process per computer that owns the pi workers. The enki CLI runs once per command, so it asks this over a local socket.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { dirname, join } from 'node:path'
import { enkiHome } from './state.mjs'
import { lastReply } from './transcript.mjs'
import { startWorker } from './workers.mjs'

export const socketPath = () => join(enkiHome(), 'enkid.sock')
const IDLE_EXIT_MS = () => Number(process.env.ENKI_DAEMON_IDLE_MS) || 10 * 60 * 1000

const alive = () =>
  new Promise(done => {
    const probe = request({ socketPath: socketPath(), path: '/health', method: 'POST' }, response => { response.resume(); done(true) })
    probe.on('error', () => done(false))
    probe.end()
  })

/** Serves until shut down, or until it has had no workers for a while. */
export async function serve() {
  // A second daemon would take the socket from the first and its workers: if one answers, this one has nothing to do.
  if (await alive()) process.exit(0)
  const agents = new Map() // name -> { worker, status: 'idle' | 'working', error, session }
  let lastBusy = Date.now()

  const status = name => {
    const agent = agents.get(name)
    return agent?.worker.child.exitCode === null ? { agent_status: agent.status, error: agent.error, tool: agent.tool } : null
  }

  async function start({ name, args, cwd, env, taskDir, role, container }) {
    if (status(name)) return { started: false }
    const worker = await startWorker({ taskDir, role, args, cwd, env, container })
    const session = args[args.indexOf('--session-dir') + 1]
    const agent = { worker, status: 'idle', error: null, session, tool: null }
    // The worker's own events say what it is doing: no transcript reading needed.
    worker.on(record => {
      if (record.type === 'tool_execution_start') agent.tool = record.toolName ?? null
      else if (record.type === 'tool_execution_end' || record.type === 'agent_settled') agent.tool = null
    })
    agents.set(name, agent)
    return { started: true }
  }

  function prompt({ name, message }) {
    const agent = agents.get(name)
    if (!status(name)) throw Object.assign(new Error(`${name} is not running`), { code: 'agent_not_found' })
    Object.assign(agent, { status: 'working', error: null })
    agent.worker.prompt(message).catch(error => { agent.error = error.message }).finally(() => { agent.status = 'idle' })
    return { agent_status: 'working' }
  }

  async function wait({ name, until, timeout }) {
    const deadline = Date.now() + timeout
    for (;;) {
      const now = status(name)
      // "done" and "idle" are the same here: a worker never waits on a dialog, it has finished or it is working.
      if (!now) throw Object.assign(new Error(`${name} is not running`), { code: 'agent_not_found' })
      if (until.includes(now.agent_status) || (now.agent_status === 'idle' && until.includes('done'))) return now
      if (Date.now() > deadline) return { timeout: true }
      await new Promise(done => setTimeout(done, 100))
    }
  }

  const routes = {
    health: () => ({ pid: process.pid }),
    start,
    list: () => ({ agents: [...agents.keys()].flatMap(name => (status(name) ? [{ name, ...status(name) }] : [])) }),
    get: ({ name }) => ({ agent: status(name) }),
    prompt,
    wait,
    read: ({ name, lines }) => ({ text: (lastReply(agents.get(name)?.session) ?? agents.get(name)?.worker.stderr().trim() ?? '').split('\n').slice(-lines).join('\n') }),
    async stop({ name }) {
      await agents.get(name)?.worker.stop()
      agents.delete(name)
      return {}
    },
    async shutdown() {
      await Promise.all([...agents.keys()].map(name => routes.stop({ name })))
      setTimeout(() => process.exit(0), 50)
      return {}
    },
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
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path)) rmSync(path) // A leftover from a daemon that died: the client only starts one after a failed connect.
  server.listen(path, () => writeFileSync(join(enkiHome(), 'enkid.json'), JSON.stringify({ pid: process.pid })))

  // It never exits while it owns a worker; with none it leaves after a quiet spell.
  const timer = setInterval(() => {
    if ([...agents.keys()].some(name => status(name))) lastBusy = Date.now()
    else if (Date.now() - lastBusy > IDLE_EXIT_MS()) process.exit(0)
  }, 1000)
  timer.unref()
  process.on('exit', () => rmSync(path, { force: true }))
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => routes.shutdown())
}
