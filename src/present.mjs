// Showing the spec or the plan to the user, and recording what they decide. The text comes from the task's files,
// never from the model, so what the user approves is the spec writer's or the planner's, word for word.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { recordApproval } from './approval.mjs'
import { resolveTask } from './state.mjs'
import { planReport, planCheck, specReport, waitingApproval } from './workflow.mjs'

/** What waits for the user: { task, kind, file, text }, or a sentence saying why nothing can be presented. */
export function waitingDocument({ root, env = process.env }) {
  const task = resolveTask(root, { env })
  if (!task) return 'No task is bound to this session, so there is nothing to present.'
  const problem = planCheck(task)
  if (problem) return problem
  if (!task.run || task.approved) return `Nothing is waiting for approval: task ${task.slug} is in phase ${task.phase}.`
  const kind = waitingApproval(task.run) === 'spec-approval' ? 'spec' : 'plan'
  const file = join(task.taskDir, kind === 'spec' ? specReport(task.run) : planReport(task.run))
  return { task, kind, file, text: readFileSync(file, 'utf8') }
}

/** Where the user's changes go: the step to hand them to, and its outcome. */
export const CHANGES = {
  spec: { step: 'spec-approval', outcome: 'changes', who: 'the spec writer' },
  plan: { step: 'approval', outcome: 'change-plan', who: 'the planner' },
  'plan-spec': { step: 'approval', outcome: 'change-spec', who: 'the spec writer' },
}

/**
 * A scrollable, plain-text view of the document: up, down, page up, page down; Enter to go on.
 * `kit` is pi-tui's { matchesKey, Key, wrapTextWithAnsi }: terminals with the kitty protocol never send plain "\x1b[A",
 * and a line wider than the terminal makes pi crash. Without it (tests), raw keys and a plain wrap are used.
 */
export function pager(title, text, kit = null) {
  const keys = { enter: ['\r', '\n'], up: ['\x1b[A', '\x1bOA'], down: ['\x1b[B', '\x1bOB'], pageUp: ['\x1b[5~'], pageDown: ['\x1b[6~'] }
  // pi may keep PageUp/PageDown for itself, so space and b page too
  const is = (data, name) => (kit ? kit.matchesKey(data, kit.Key[name]) : keys[name].includes(data)) || (name === 'pageDown' && data === ' ') || (name === 'pageUp' && data === 'b')
  const wrap = (line, width) => (kit ? kit.wrapTextWithAnsi(line, width) : line.match(new RegExp(`.{1,${width}}`, 'g')))
  return (tui, theme, _keybindings, done) => {
    let top = 0
    let lines = []
    const page = () => Math.max(5, (tui?.terminal?.rows ?? 30) - 8) // room for the title, footer and pi's own status lines
    return {
      render(width) {
        lines = text.split('\n').flatMap(line => (line === '' ? [''] : wrap(line, Math.max(20, width - 2))))
        top = Math.min(top, Math.max(0, lines.length - page()))
        const shown = lines.slice(top, top + page())
        const footer = `${top + 1}-${top + shown.length}/${lines.length}  ↑/↓ scroll, space/b page, Enter to decide`
        return [theme?.fg ? theme.fg('accent', title) : title, '', ...shown, '', theme?.fg ? theme.fg('muted', footer) : footer]
      },
      handleInput(data) {
        const last = Math.max(0, lines.length - page())
        if (is(data, 'enter')) done(true)
        else if (is(data, 'up')) top = Math.max(0, top - 1)
        else if (is(data, 'down')) top = Math.min(last, top + 1)
        else if (is(data, 'pageUp')) top = Math.max(0, top - page())
        else if (is(data, 'pageDown')) top = Math.min(last, top + page())
        tui?.requestRender?.()
      },
      invalidate() {},
    }
  }
}

/**
 * Shows what waits, asks the user, and records the choice. Approval is recorded only after they chose Approve.
 * Returns the line for the orchestrator.
 */
export async function present({ kind, ui, hasUI, mode = 'tui', kit = null, env = process.env, root }) {
  const found = waitingDocument({ root, env })
  if (typeof found === 'string') return found
  if (found.kind !== kind) return `The ${found.kind}, not the ${kind}, is what waits for the user. Present that.`
  if (!hasUI) return 'Approval needs an interactive session: nobody can be asked here, so nothing was recorded.'

  const name = found.kind === 'spec' ? 'Spec' : 'Plan'
  // Only a terminal can show the pager. Any other client gets the whole text in the dialog's title, so nobody approves unseen text.
  if (mode === 'tui') await ui.custom(pager(`${name}: ${found.file}`, found.text, kit))
  const approve = 'Approve'
  const options = found.kind === 'spec' ? [approve, 'Change the spec'] : [approve, 'Change the plan', 'Change the spec']
  const choice = await ui.select(mode === 'tui' ? `${name} for task ${found.task.slug}` : `${name} for task ${found.task.slug}\n\n${found.text}`, options, { blockedKind: 'permission' })
  if (!choice) return 'The user closed the dialog without deciding. Nothing was recorded. Ask them what they want.'
  if (choice === approve) return recordApproval({ root, text: found.text, env }) ?? 'Nothing was recorded: the task had already moved on.'

  const feedback = (await ui.editor('What should change?', ''))?.trim()
  if (!feedback) return 'The user did not say what to change. Nothing was recorded. Ask them.'
  const target = found.kind === 'spec' ? CHANGES.spec : choice === 'Change the spec' ? CHANGES['plan-spec'] : CHANGES.plan
  return `The user asked for changes, and they go to ${target.who}. Their words: ${JSON.stringify(feedback)}\nPass them on with enki_handoff { action: "outcome", step: "${target.step}", outcome: "${target.outcome}", by: "user", note: <their words, as given> }, then brief the step again when enki_next says it is ready.`
}
