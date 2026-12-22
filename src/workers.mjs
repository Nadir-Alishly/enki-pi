// Worker backend: one `pi --mode rpc` subprocess per role, driven over JSONL.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { inContainer } from './sandbox.mjs'
import { readEvents } from './state.mjs'

const DIALOGS = new Set(['select', 'confirm', 'input', 'editor'])

/** Starts a worker (`pi --mode rpc` plus args) and resolves once its extension reported live (worker.hooks_ready), or rejects after readyTimeout. */
export async function startWorker({ taskDir, role, args, cwd, env = {}, container = null, bin = process.env.ENKI_PI_BIN || 'pi', readyTimeout = 30000 }) {
  const since = new Date().toISOString()
  const own = { ...env, ENKI_PI_TASK: taskDir, ENKI_PI_STEP: role }
  // In a task's container the worker is a `docker exec -i` of pi, with the same rules and the same paths.
  const run = container
    ? inContainer(container, { cwd, env: own, interactive: true, args: [process.env.ENKI_SANDBOX_PI_BIN || 'pi', '--mode', 'rpc', ...args] })
    : { file: bin, args: ['--mode', 'rpc', ...args] }
  const child = spawn(run.file, run.args, { cwd: container ? undefined : cwd, env: { ...process.env, ...own }, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  const listeners = new Set()
  let stderr = ''
  let buffer = ''
  const exited = new Promise(done => child.once('close', code => done(code)))
  let exitedCode = null
  exited.then(code => {
    exitedCode = code
    for (const { reject } of pending.values()) reject(new Error(`pi exited (${code}): ${stderr.trim().slice(-300)}`))
  })

  const write = record => child.stdin.write(`${JSON.stringify(record)}\n`)
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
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
      } else if (record.type === 'extension_ui_request' && DIALOGS.has(record.method)) {
        // Nobody is at a worker's terminal: a dialog would hang it. Questions go in its reply.
        write({ type: 'extension_ui_response', id: record.id, cancelled: true })
      } else {
        for (const listener of listeners) listener(record)
      }
    }
  })

  const send = command => new Promise((resolve, reject) => {
    const id = randomUUID()
    pending.set(id, { resolve, reject })
    write({ id, ...command })
  })

  const deadline = Date.now() + readyTimeout
  while (!readEvents(taskDir).some(event => event.type === 'worker.hooks_ready' && event.data.role === role && event.t >= since)) {
    if (exitedCode !== null || Date.now() > deadline) {
      child.kill()
      throw new Error(`${role} did not report ready${exitedCode !== null ? ` (pi exited ${exitedCode}: ${stderr.trim().slice(-300)})` : ''}`)
    }
    await new Promise(done => setTimeout(done, 100))
  }

  return {
    child,
    stderr: () => stderr,
    on: listener => (listeners.add(listener), () => listeners.delete(listener)),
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
        const { disposition } = (await send({ type: 'prompt', message })) ?? {}
        if (disposition !== 'handled') await settled
      } finally {
        off()
        offError()
      }
      if (failure) throw new Error(failure)
    },
    send,
    async stop() {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(), 5000)
      await exited
      clearTimeout(timer)
    },
  }
}
