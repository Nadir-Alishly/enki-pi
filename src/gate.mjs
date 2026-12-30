// The policy check for one tool call, run inside the pi process. Returns a denial text, or null to allow.
// Only workers are checked, and for them it fails closed: an error here denies the call.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { changedSource } from './checks.mjs'
import { findProjectRoot } from './config.mjs'
import { loadTaskConfig } from './memory.mjs'
import { decide, isBlindStep } from './policy.mjs'
import { loadSecrets, redact, secretsIn } from './secrets.mjs'
import { readState, recordEvent, resolveTask } from './state.mjs'

/** Who this session is, or null when enki has no business here. Reads no config. */
export function locate(cwd, env = process.env) {
  // ENKI_PI_ROLE is the name workers started before steps had their own had.
  const step = env.ENKI_PI_STEP || env.ENKI_PI_ROLE
  if (step) return { role: step, root: env.ENKI_PI_PROJECT ?? null, worker: true }
  const root = findProjectRoot(cwd)
  return root ? { role: 'orchestrator', root, worker: false } : null
}

/** One short line per tool call, for the dashboard: which agent, which tool, on what. */
function logActivity(taskDir, role, call, secrets) {
  const input = call.input
  const target = input.file_path ?? input.command ?? input.pattern ?? ''
  try {
    appendFileSync(join(taskDir, 'activity.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), role, tool: call.tool, target: redact(String(target).replace(/\s+/g, ' '), secrets).slice(0, 100) })}\n`)
  } catch {
    // The log is for display: it must never block a tool call.
  }
}

const refuse = reason => `enki: ${reason} If this blocks the task, stop and report it. Don't work around it.`

/**
 * call: { tool, input } as toPolicyCall gives it. Only workers are held to rules: the orchestrator does what the
 * user asks, as any pi session would, and its calls are just logged for the dashboard.
 */
export function gate({ call, cwd, env = process.env }) {
  const where = locate(cwd, env)
  if (!where) return null
  if (!where.worker) {
    try {
      const task = resolveTask(where.root, { env })
      if (task) logActivity(task.taskDir, where.role, call, loadSecrets(task.projectId))
    } catch {
      // Nothing here may get in the orchestrator's way.
    }
    return null
  }
  try {
    const taskDir = env.ENKI_PI_TASK
    const { root } = where
    // The orchestrator's tools drive the workflow: a worker that sees them anyway must not use them.
    if (call.tool.startsWith('enki_')) return refuse(`${call.tool} is the orchestrator's. Report in your reply instead.`)
    if (!root || !taskDir) return refuse('This worker is missing ENKI_PI_PROJECT or ENKI_PI_TASK.')
    const state = readState(taskDir)
    const config = loadTaskConfig(state)

    // Worked out on every call: the tester runs alongside the coder, so a stale list would leak.
    if (isBlindStep(state, where.role) && state.treeSnapshot) state.blindFiles = changedSource(state.repos, state.treeSnapshot)

    const secrets = loadSecrets(state.projectId)
    logActivity(state.taskDir, where.role, call, secrets)
    const deny = (target, reason) => {
      recordEvent(state.taskDir, 'policy.denied', { role: where.role, tool: call.tool, target: String(target ?? '').slice(0, 120), reason })
      return refuse(reason)
    }

    // A secret goes into no file: a brief or report names it, and agents read it with enki secret get.
    const written = [call.input.content, ...(call.input.edits ?? []).map(edit => edit?.new_string)].filter(text => typeof text === 'string')
    const leaked = [...new Set(written.flatMap(text => secretsIn(text, secrets)))]
    if (leaked.length > 0) return deny(call.input.file_path, `That would write the secret ${leaked.join(', ')} into a file. Write its name instead: whoever needs the value runs enki secret get ${leaked[0]}.`)

    const reason = decide({ role: where.role, root, cwd, config, state }, call.tool, call.input)
    return reason ? deny(call.input.command ?? call.input.file_path, reason) : null
  } catch (error) {
    return refuse(`The policy check failed (${error.message}), so this call is refused.`)
  }
}
