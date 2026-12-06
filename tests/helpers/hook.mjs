// Runs the code pi's extension calls, from Claude-Code-shaped JSON on stdin: lets the older tests drive it unchanged.
// The post-tool-use branch stands in for the user choosing Approve in enki_present: both call recordApproval.
import { readFileSync } from 'node:fs'
import { recordApproval } from '../../src/approval.mjs'
import { gate, locate } from '../../src/gate.mjs'
import { orchestratorPrompt, startOrchestratorSession, startWorkerSession } from '../../src/session.mjs'

const [name] = process.argv.slice(2)
const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
const cwd = input.cwd ?? process.cwd()
const context = (event, text) => process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })}\n`)

if (name === 'pre-tool-use') {
  const reason = gate({ call: { tool: input.tool_name, input: input.tool_input ?? {} }, cwd })
  if (reason) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })}\n`)
} else if (name === 'session-start') {
  const where = locate(cwd)
  if (where?.worker) startWorkerSession({ source: input.source })
  else if (where) {
    startOrchestratorSession({ cwd, sessionId: input.session_id, sessionFile: input.session_file, source: input.source })
    const text = orchestratorPrompt({ cwd })
    if (text) context('SessionStart', text)
  }
} else if (name === 'post-tool-use') {
  const where = locate(cwd)
  if (where && !where.worker && input.tool_name === 'ExitPlanMode') {
    const text = recordApproval({ root: where.root, text: input.tool_response?.plan })
    if (text) context('PostToolUse', text)
  }
}
