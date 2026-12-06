// Enki's pi extension: loads in the orchestrator and in every worker.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { gate } from '../src/gate.mjs'
import { toPolicyCall } from '../src/host-tools.mjs'
import { orchestratorPrompt, startOrchestratorSession, startWorkerSession } from '../src/session.mjs'

export default function (pi: ExtensionAPI) {
  pi.on('session_start', (event, ctx) => {
    startWorkerSession({ source: event.reason ?? null })
    // shortcut: a failure here only skips the dashboard link and session record; the policy gate never depends on it.
    try {
      startOrchestratorSession({ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId?.() ?? null, source: event.reason ?? null })
    } catch {}
  })

  // Worked out each turn, so a task bound or finished mid-session shows up without a restart.
  pi.on('before_agent_start', (event, ctx) => {
    let text: string | null = null
    try {
      text = orchestratorPrompt({ cwd: ctx.cwd })
    } catch (error) {
      text = `Enki: failed to load the orchestrator role: ${(error as Error).message}`
    }
    if (text) event.systemPromptOptions.sections.enki = text
  })

  pi.on('tool_call', (event, ctx) => {
    let reason: string | null
    try {
      reason = gate({ call: toPolicyCall(event.toolName, event.input as Record<string, unknown>), cwd: ctx.cwd })
    } catch (error) {
      reason = `enki: The policy check failed (${(error as Error).message}), so this call is refused.`
    }
    if (reason) return { block: true, reason }
  })
}
