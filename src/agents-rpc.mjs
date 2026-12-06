// The worker backend that needs no terminal multiplexer: the same calls as herdr.mjs's agent ones, answered by enkid.
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { socketPath } from './enkid.mjs'
import { pluginRoot } from './paths.mjs'

function post(route, body = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socketPath(), path: `/${route}`, method: 'POST', headers: { 'content-type': 'application/json' } }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => {
        const parsed = text ? JSON.parse(text) : {}
        if (response.statusCode === 200) return resolve(parsed)
        reject(Object.assign(new Error(parsed.error?.message ?? text), { code: parsed.error?.code }))
      })
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

const spawnDaemon = () => spawn(process.execPath, [join(pluginRoot, 'bin', 'enkid')], { detached: true, stdio: 'ignore', env: process.env }).unref()

/** Makes sure enkid is up without waiting for it: for a session that may need it soon. A running one is reused. */
export async function ensure() {
  try {
    await post('health')
  } catch {
    spawnDaemon()
  }
}

/** Connects to enkid, starting it detached when nothing answers, so it outlives this command. */
async function daemon(route, body) {
  try {
    return await post(route, body)
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error
  }
  spawnDaemon()
  for (let tries = 0; tries < 50; tries++) {
    await new Promise(done => setTimeout(done, 100))
    try {
      return await post(route, body)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error
    }
  }
  throw Object.assign(new Error('enkid did not start'), { code: 'enkid_failed' })
}

export async function startAgent({ name, args, cwd, env, taskDir, role, container }) {
  // A worker that comes back after the daemon was lost carries on in its old conversation.
  const dir = args[args.indexOf('--session-dir') + 1]
  const resumed = dir && existsSync(dir) && readdirSync(dir).some(file => file.endsWith('.jsonl'))
  return daemon('start', { name, args: resumed ? [...args, '--continue'] : args, cwd, env, taskDir, role, container })
}

/** The agent object, or null when no such worker is live. Its `error` is the model's, when its last run failed. */
export async function getAgent(name) {
  try {
    return (await post('get', { name })).agent
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return null
    throw error
  }
}

export const submitPrompt = async (name, text) => (await daemon('prompt', { name, message: text })).agent_status

export async function waitForAgent(name, until, timeout) {
  const result = await daemon('wait', { name, until, timeout })
  if (result.timeout) throw Object.assign(new Error(`${name} did not reach ${until.join(' or ')} in ${timeout} ms`), { code: 'timeout' })
  return result.agent_status
}

export const readAgent = async (name, lines = 40) => (await daemon('read', { name, lines })).text
export const readScreen = name => readAgent(name)

export function sendKeys() {
  throw new Error('A pi worker has no terminal to send keys to: it never waits on a dialog.')
}

/** Every live worker, or [] when enkid isn't running (then none are). */
export async function listAgents() {
  try {
    return (await post('list')).agents
  } catch {
    return []
  }
}

export const stopAgent = name => daemon('stop', { name })
export const running = () => post('health').then(() => true, () => false)

/** Asks enkid to stop its workers and exit, and returns once it has. */
export async function shutdown() {
  await post('shutdown').catch(() => {})
  for (let tries = 0; tries < 30 && (await running()); tries++) await new Promise(done => setTimeout(done, 100))
}
