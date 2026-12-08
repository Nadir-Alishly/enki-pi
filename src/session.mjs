// What a pi session does at start: workers report live, the orchestrator is bound to its task and told its role.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensure as ensureDaemon } from './agents-rpc.mjs'
import { ensureDashboardInBackground } from './dashboard.mjs'
import { locate } from './gate.mjs'
import { loadProjectConfig } from './memory.mjs'
import { pluginRoot } from './paths.mjs'
import { readState, recordEvent, resolveTask } from './state.mjs'

/** Workers report their extension as live so `enki` can verify the policy is enforced. */
export function startWorkerSession({ env = process.env, source = null } = {}) {
  const role = env.ENKI_PI_STEP || env.ENKI_PI_ROLE
  if (role && env.ENKI_PI_TASK) recordEvent(env.ENKI_PI_TASK, 'worker.hooks_ready', { role, source })
}

/** The orchestrator's side of a session start: record the session for the dashboard and make sure the dashboard runs. */
export function startOrchestratorSession({ cwd, env = process.env, sessionId = null, sessionFile = null, source = null }) {
  const where = locate(cwd, env)
  if (!where || where.worker) return
  const task = resolveTask(where.root, { env })
  // Each start, resume or /clear is a new session; the dashboard adds up their tokens.
  if (task && sessionId) recordEvent(task.taskDir, 'orchestrator.session', { session: sessionId, file: sessionFile, source })
  // Workers run under enkid unless herdr hosts them: a second session finds the one that is already up.
  if (process.env.ENKI_BACKEND !== 'herdr') ensureDaemon().catch(() => {})
  try {
    ensureDashboardInBackground(join(pluginRoot, 'bin', 'enki'))
  } catch {
    // The dashboard is a convenience: it never gets in the session's way.
  }
}

/** The orchestrator's role and task binding as prompt text, or null when enki leaves this session alone. */
export function orchestratorPrompt({ cwd, env = process.env }) {
  const where = locate(cwd, env)
  if (!where || where.worker) return null
  let config
  try {
    config = loadProjectConfig(where.root)
  } catch (error) {
    return `Enki: this project's config is invalid, so orchestration is off until it's fixed.\n${error.message}`
  }
  const task = resolveTask(where.root, { env })
  if (config.mode !== 'auto' && !task) return null
  const prompt = readFileSync(join(pluginRoot, 'prompts', 'orchestrator.md'), 'utf8')
  const bound = task
    ? `\n\n## This session\n\nYou are running task \`${task.slug}\` (phase: ${readState(task.taskDir).phase}). Run \`enki resume ${task.slug}\` before anything else, and continue from the recorded phase.\n`
    : ''
  return prompt + bound
}
