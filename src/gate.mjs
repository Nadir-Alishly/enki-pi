// The policy check for one tool call, run inside the pi process. Returns a denial text, or null to allow.
// Inside an enki session it fails closed: an error here denies the call.
import { appendFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { changedSource } from './checks.mjs'
import { ConfigError, findProjectRoot } from './config.mjs'
import { loadProjectConfig, loadTaskConfig } from './memory.mjs'
import { decide, isBlindStep } from './policy.mjs'
import { loadSecrets, redact, secretsIn } from './secrets.mjs'
import { readState, recordEvent, resolveTask } from './state.mjs'
import { planCheck } from './workflow.mjs'

/** Who this session is, or null when enki has no business here. Reads no config. */
export function locate(cwd, env = process.env) {
  // ENKI_PI_ROLE is the name workers started before steps had their own had.
  const step = env.ENKI_PI_STEP || env.ENKI_PI_ROLE
  if (step) return { role: step, root: env.ENKI_PI_PROJECT ?? null, worker: true }
  const root = findProjectRoot(cwd)
  return root ? { role: 'orchestrator', root, worker: false } : null
}

/** A broken config must stay fixable: refusing everything would lock the user out of the fix. */
function repairsConfig({ tool, input }) {
  const path = input.file_path
  if (path && basename(path) === 'config.json' && basename(dirname(path)) === '.enki-pi') return true
  // A repo's settings live in its memory's repo.json: in <repo>/.enki-pi, or a private memory checkout.
  if (path && basename(path) === 'repo.json' && (basename(dirname(path)) === '.enki-pi' || basename(dirname(path)).endsWith('.memory'))) return true
  return tool === 'Bash' && /^enki\s+(validate|doctor)\b/.test(input.command ?? '')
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

/** call: { tool, input } as toPolicyCall gives it. */
export function gate({ call, cwd, env = process.env }) {
  const where = locate(cwd, env)
  if (!where) return null
  try {
    const taskDir = env.ENKI_PI_TASK
    const { worker, root } = where
    // The orchestrator's tools drive the workflow: a worker that sees them anyway must not use them.
    if (worker && call.tool.startsWith('enki_')) return refuse(`${call.tool} is the orchestrator's. Report in your reply instead.`)
    if (worker && (!root || !taskDir)) return refuse('This worker is missing ENKI_PI_PROJECT or ENKI_PI_TASK.')
    const state = worker ? readState(taskDir) : resolveTask(root, { env })
    const config = state ? loadTaskConfig(state) : loadProjectConfig(root)
    if (!worker && config.mode !== 'auto' && !state) return null

    // Worked out on every call: the tester runs alongside the coder, so a stale list would leak.
    if (worker && isBlindStep(state, where.role) && state.treeSnapshot) {
      state.blindFiles = changedSource(state.repos, state.treeSnapshot)
    }

    // Nothing is presented unless a spec or plan waits for the user.
    if (call.tool === 'enki_present' && state) {
      const problem = planCheck(state)
      if (problem) {
        recordEvent(state.taskDir, 'policy.denied', { role: where.role, tool: call.tool, target: 'present', reason: problem })
        return refuse(problem)
      }
    }

    const secrets = loadSecrets(state?.projectId ?? config.id)
    if (state) logActivity(state.taskDir, where.role, call, secrets)

    // A secret goes into no file: a brief or report names it, and agents read it with enki secret get.
    const written = [call.input.content, ...(call.input.edits ?? []).map(edit => edit?.new_string)].filter(text => typeof text === 'string')
    const leaked = [...new Set(written.flatMap(text => secretsIn(text, secrets)))]
    if (leaked.length > 0) {
      const reason = `That would write the secret ${leaked.join(', ')} into a file. Write its name instead: whoever needs the value runs enki secret get ${leaked[0]}.`
      if (state) recordEvent(state.taskDir, 'policy.denied', { role: where.role, tool: call.tool, target: String(call.input.file_path ?? ''), reason })
      return refuse(reason)
    }

    const reason = decide({ role: where.role, root, cwd, config, state }, call.tool, call.input)
    if (!reason) return null
    if (state) recordEvent(state.taskDir, 'policy.denied', { role: where.role, tool: call.tool, target: String(call.input.command ?? call.input.file_path ?? '').slice(0, 120), reason })
    return refuse(reason)
  } catch (error) {
    if (error instanceof ConfigError && !where.worker && repairsConfig(call)) return null
    return refuse(`The policy check failed (${error.message}), so this call is refused.`)
  }
}
