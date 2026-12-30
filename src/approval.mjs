// Records the approval of the spec or the plan, whichever waits. Called only after the user chose Approve,
// so the model can't claim an approval and a cancelled one can't pass the gate.
import { resolveTask } from './state.mjs'
import { approvePlan, readApprovedScope, approveSpec, EnkiError } from './task.mjs'
import { waitingApproval } from './workflow.mjs'

/** Returns a line for the orchestrator, or null when there was nothing to record. */
export function recordApproval({ root, text, env = process.env }) {
  const task = resolveTask(root, { env })
  if (!task || task.approved) return null
  if (typeof text !== 'string' || text.trim() === '') return null
  const waiting = task.run ? waitingApproval(task.run) : task.phase === 'planning' ? 'approval' : null
  if (!waiting) {
    return `Enki did NOT record this approval: task ${task.slug} is in phase ${task.phase}, and nothing is waiting for the user's approval. ${task.run ? 'See enki next.' : 'Finish intake (scout report, then enki phase planning) and present the plan again.'}`
  }
  const spec = waiting === 'spec-approval'
  let next
  try {
    next = spec ? approveSpec(task, text) : approvePlan(task, text)
  } catch (error) {
    if (!(error instanceof EnkiError)) throw error
    return `Enki did NOT record this approval: ${error.message} Tell the user, then present it again.`
  }
  const scope = spec ? null : readApprovedScope(text)
  const skipped = spec ? [] : [...scope.skip, ...(scope.tests ? [] : ['tester (Tests: none)']), ...(scope.qa ? [] : ['qa (QA: none)'])]
  const dropped = skipped.length ? ` Steps the plan drops: ${skipped.join(', ')}.` : ''
  return spec
    ? `Enki recorded the approved spec for task ${next.slug}, saved as spec.md. The planning steps work from it now: see enki next, and continue with the enki-task skill.`
    : `Enki recorded the approved plan for task ${next.slug} (scope: ${next.scope.join(', ') || 'none'}).${dropped} Continue with the enki-execute skill.`
}
