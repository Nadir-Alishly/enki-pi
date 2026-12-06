// Enki's pi extension: loads in the orchestrator and in every worker.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { gate } from '../src/gate.mjs'
import { toPolicyCall } from '../src/host-tools.mjs'
import { recordEvent } from '../src/state.mjs'

export default function (pi: ExtensionAPI) {
  pi.on('session_start', (event, ctx) => {
    const role = process.env.ENKI_STEP || process.env.ENKI_ROLE
    // Workers report their extension as live so `enki` can verify it.
    if (role && process.env.ENKI_TASK) recordEvent(process.env.ENKI_TASK, 'worker.hooks_ready', { role, source: event.reason ?? null })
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
