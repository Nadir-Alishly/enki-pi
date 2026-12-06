// Worker backend: one `pi --mode rpc` subprocess per role, driven over JSONL.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pluginRoot } from './paths.mjs'
import { readEvents } from './state.mjs'

const DIALOGS = new Set(['select', 'confirm', 'input', 'editor'])

/** The pi command line for one worker. Model and thinking are pi's own: unset means the user's pi default. */
export function workerArgs({ taskDir, model, thinking, tools, roleFile }) {
  return [
    '--mode', 'rpc',
    '-e', join(pluginRoot, 'pi/extension.ts'),
    '--session-dir', join(taskDir, 'sessions'),
    // Project-local .pi/ files must not put a trust prompt in front of a worker nobody watches.
    '--no-approve',
    '--no-skills',
    ...(model ? ['--model', model] : []),
    ...(thinking ? ['--thinking', thinking] : []),
    ...(tools ? ['--tools', tools.join(',')] : []),
    ...(roleFile ? ['--append-system-prompt', roleFile] : []),
  ]
}

/** Starts a worker and resolves once its extension reported live (worker.hooks_ready), or rejects after readyTimeout. */
export async function startWorker({ taskDir, projectRoot, role, cwd = projectRoot, bin = process.env.ENKI_PI_BIN || 'pi', readyTimeout = 30000, ...rest }) {
  const since = new Date().toISOString()
  const child = spawn(bin, workerArgs({ taskDir, ...rest }), {
    cwd,
    env: { ...process.env, ENKI_PROJECT: projectRoot, ENKI_TASK: taskDir, ENKI_ROLE: role },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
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
    on: listener => (listeners.add(listener), () => listeners.delete(listener)),
    /** Sends a prompt and resolves when pi will do no more on its own. A provider error ends the run normally, so it is thrown here. */
    async prompt(message) {
      let failure = null
      const offError = this.on(record => {
        if (record.type === 'message_end' && record.message?.role === 'assistant' && record.message.stopReason === 'error') failure = record.message.errorMessage ?? 'the model request failed'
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
