// One `pi --mode rpc` subprocess, driven over JSONL: a worker per role, and the client every such process shares.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { inContainer } from './sandbox.mjs'
import { readEvents } from './state.mjs'

const DIALOGS = new Set(['select', 'confirm', 'input', 'editor'])

/**
 * The client side of a `pi --mode rpc` process: commands out and their responses back, every other record to the
 * listeners. With `refuseDialogs`, nobody is there to answer one: it is cancelled, as it would hang pi.
 */
export function openRpc(child, { refuseDialogs = false } = {}) {
  const pending = new Map()
  const listeners = new Set()
  let stderr = ''
  let buffer = ''
  let exitCode = null
  const exited = new Promise(done => {
    child.once('close', code => done(code))
    child.once('error', error => { stderr += error.message; done(-1) }) // pi isn't there at all.
  })
  exited.then(code => {
    exitCode = code
    for (const { reject } of pending.values()) reject(new Error(`pi exited (${code}): ${stderr.trim().slice(-300)}`))
    pending.clear()
  })

  child.stdin.on('error', () => {}) // It exited: `exited` says so.
  const write = record => child.stdin.write(`${JSON.stringify(record)}\n`)
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-20000) })
  // Split on LF only: readline would also split on U+2028 inside a JSON string.
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end).replace(/\r$/, '')
      buffer = buffer.slice(end + 1)
      if (!line) continue
      const record = JSON.parse(line)
      if (record.type === 'response' && pending.has(record.id)) {
        const { resolve, reject } = pending.get(record.id)
        pending.delete(record.id)
        if (record.success) resolve(record.data)
        else reject(new Error(record.error))
      } else if (refuseDialogs && record.type === 'extension_ui_request' && DIALOGS.has(record.method)) {
        write({ type: 'extension_ui_response', id: record.id, cancelled: true })
      } else {
        for (const listener of listeners) listener(record)
      }
    }
  })

  return {
    child,
    exited,
    exitCode: () => exitCode,
    stderr: () => stderr,
    write,
    on: listener => (listeners.add(listener), () => listeners.delete(listener)),
    send: command => new Promise((resolve, reject) => {
      if (exitCode !== null) return reject(new Error(`pi exited (${exitCode}): ${stderr.trim().slice(-300)}`))
      const id = randomUUID()
      pending.set(id, { resolve, reject })
      write({ id, ...command })
    }),
    async stop() {
      child.stdin.end()
      const timers = [setTimeout(() => child.kill(), 5000), setTimeout(() => child.kill('SIGKILL'), 8000)]
      await exited
      timers.forEach(clearTimeout)
    },
  }
}

/** Starts a worker (`pi --mode rpc` plus args) and resolves once its extension reported live (worker.hooks_ready), or rejects after readyTimeout. */
export async function startWorker({ taskDir, role, args, cwd, env = {}, container = null, bin = process.env.ENKI_PI_BIN || 'pi', readyTimeout = 30000 }) {
  const since = new Date().toISOString()
  const own = { ...env, ENKI_PI_TASK: taskDir, ENKI_PI_STEP: role }
  // In a task's container the worker is a `docker exec -i` of pi, with the same rules and the same paths.
  const run = container
    ? inContainer(container, { cwd, env: own, interactive: true, args: [process.env.ENKI_SANDBOX_PI_BIN || 'pi', '--mode', 'rpc', ...args] })
    : { file: bin, args: ['--mode', 'rpc', ...args] }
  const child = spawn(run.file, run.args, { cwd: container ? undefined : cwd, env: { ...process.env, ...own }, stdio: ['pipe', 'pipe', 'pipe'] })
  // Nobody is at a worker's terminal: its questions go in its reply.
  const rpc = openRpc(child, { refuseDialogs: true })

  const deadline = Date.now() + readyTimeout
  while (!readEvents(taskDir).some(event => event.type === 'worker.hooks_ready' && event.data.role === role && event.t >= since)) {
    if (rpc.exitCode() !== null || Date.now() > deadline) {
      child.kill()
      throw new Error(`${role} did not report ready${rpc.exitCode() !== null ? ` (pi exited ${rpc.exitCode()}: ${rpc.stderr().trim().slice(-300)})` : ''}`)
    }
    await new Promise(done => setTimeout(done, 100))
  }

  return {
    ...rpc,
    /** Sends a prompt and resolves when pi will do no more on its own. A provider error ends the run normally, so it is thrown here. */
    async prompt(message) {
      let failure = null
      const offError = this.on(record => {
        // pi retries a failed request by itself: only how the last one went counts.
        if (record.type === 'message_end' && record.message?.role === 'assistant') failure = record.message.stopReason === 'error' ? record.message.errorMessage ?? 'the model request failed' : null
      })
      let off
      const settled = new Promise(done => { off = this.on(record => record.type === 'agent_settled' && done(record)) })
      try {
        const { disposition } = (await rpc.send({ type: 'prompt', message })) ?? {}
        if (disposition !== 'handled') await settled
      } finally {
        off()
        offError()
      }
      if (failure) throw new Error(failure)
    },
  }
}
