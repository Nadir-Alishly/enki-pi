// Showing the spec or the plan to the user, and recording what they decide. The text comes from the task's files,
// never from the model, so what the user approves is the spec writer's or the planner's, word for word.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { recordApproval } from './approval.mjs'
import { APPROVE, CHANGE_PLAN, CHANGE_SPEC, OTHER } from './choices.mjs'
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
 * Choices as rows the user can click (pi passes clicks on in fullscreen mode). Arrows or a number highlight a row and
 * Enter takes it; Esc leaves. A `body` scrolls above the rows: wheel, space/b, PageUp/PageDown. `selected: -1`
 * highlights nothing, so an Enter typed before looking decides nothing. Resolves to the row's index, or null.
 * `kit` is pi-tui's { matchesKey, Key, wrapTextWithAnsi }: terminals with the kitty protocol never send plain "\x1b[A",
 * and a line wider than the terminal makes pi crash. Without it (tests), raw keys and a plain wrap are used.
 */
export function chooser({ title, body = '', options, selected = 0, kit = null }) {
  const raw = { enter: ['\r', '\n'], escape: ['\x1b'], up: ['\x1b[A', '\x1bOA'], down: ['\x1b[B', '\x1bOB'], pageUp: ['\x1b[5~'], pageDown: ['\x1b[6~'] }
  const is = (data, name) => (kit ? kit.matchesKey(data, kit.Key[name] ?? name) : (raw[name] ?? [name]).includes(data))
  const wrap = (text, width) => text.split('\n').flatMap(line => (line === '' ? [''] : kit ? kit.wrapTextWithAnsi(line, width) : line.match(new RegExp(`.{1,${width}}`, 'g'))))
  return (tui, theme, _keybindings, done) => {
    let top = 0
    let last = 0
    let page = 1
    let rows = [] // which option each rendered line belongs to
    const paint = (color, line) => (theme?.fg ? theme.fg(color, line) : line)
    const scroll = by => (top = Math.max(0, Math.min(last, top + by)))
    return {
      render(width) {
        const room = Math.max(20, width - 2)
        const head = [...wrap(title, room).map(line => paint('accent', line)), '']
        const choices = options.flatMap(({ label, description }, index) => {
          const color = index === selected ? 'accent' : 'text'
          const lines = wrap(`${index + 1}. ${label}`, room - 2).map((line, n) => paint(color, `${n === 0 && index === selected ? '→ ' : '  '}${line}`))
          if (description) lines.push(...wrap(description, room - 5).map(line => paint('muted', `     ${line}`)))
          return lines.map(line => ({ line, index }))
        })
        const doc = body ? wrap(body, room) : []
        page = Math.max(3, (tui?.terminal?.rows ?? 30) - head.length - choices.length - 7) // 7: counter, hint and pi's own lines
        last = Math.max(0, doc.length - page)
        scroll(0)
        const shown = doc.slice(top, top + page)
        const above = doc.length ? [...head, ...shown, paint('muted', `${top + 1}-${top + shown.length}/${doc.length}`)] : head
        const hint = `Click, or ↑/↓ and Enter. Esc cancels.${last ? ' Wheel or space/b scrolls.' : ''}`
        rows = [...above.map(() => -1), ...choices.map(choice => choice.index)]
        return [...above, ...choices.map(choice => choice.line), '', ...wrap(hint, room).map(line => paint('muted', line))]
      },
      handleInput(data) {
        const number = options.findIndex((_, index) => is(data, String(index + 1)))
        if (is(data, 'escape')) done(null)
        else if (is(data, 'enter')) selected >= 0 && done(selected)
        else if (is(data, 'up')) selected = selected <= 0 ? options.length - 1 : selected - 1
        else if (is(data, 'down')) selected = (selected + 1) % options.length
        else if (is(data, 'pageUp') || is(data, 'b')) scroll(-page)
        else if (is(data, 'pageDown') || is(data, 'space') || data === ' ') scroll(page)
        else if (number >= 0) selected = number
        tui?.requestRender?.()
      },
      handleMouse({ type, button, y, wheelDelta }) {
        if (type === 'wheel' && wheelDelta && last) {
          scroll(wheelDelta)
          return { handled: true }
        }
        const index = rows[y] ?? -1
        if (button !== 'left' || index < 0 || (type !== 'press' && type !== 'click')) return undefined
        selected = index
        if (type === 'click') done(index)
        return { handled: true }
      },
      invalidate() {},
    }
  }
}

/** The label the user took, or undefined. Only a terminal can draw the chooser: any other client gets pi's list, with the body in its title. */
async function pick({ ui, mode, kit, kind, title, body = '', options, selected }) {
  if (mode !== 'tui') {
    // A plain list has no room for a description but the option's own next line.
    const rows = options.map(({ label, description }) => (description ? `${label}\n${description}` : label))
    const chosen = await ui.select(body ? `${title}\n\n${body}` : title, rows, { blockedKind: kind })
    return options[rows.indexOf(chosen)]?.label
  }
  const index = await ui.custom(chooser({ title, body, options, selected, kit }), { blocked: { kind, message: title.split('\n')[0] } })
  return options[index]?.label
}

/** Up to four questions, each answered by picking an option or typing. Returns the lines for the orchestrator. */
export async function askQuestions({ questions, ui, hasUI, mode = 'tui', kit = null }) {
  if (!hasUI) return 'Nobody can be asked here. Ask the user in the chat.'
  const answers = []
  for (const [n, { question, options = [] }] of questions.entries()) {
    const title = questions.length > 1 ? `(${n + 1}/${questions.length}) ${question}` : question
    let answer
    while (!answer) {
      const choice = options.length ? await pick({ ui, mode, kit, kind: 'question', title, options: [...options, { label: OTHER }] }) : OTHER
      if (!choice) break
      if (choice !== OTHER) answer = choice
      else {
        answer = (await ui.editor(title, ''))?.trim()
        if (!answer && !options.length) break // with options, leaving the editor goes back to them
      }
    }
    if (!answer) return [...answers, `The user closed the question ${JSON.stringify(question)} without answering. Don't answer for them: ask what they want.`].join('\n\n')
    answers.push(`${question}\nThe user's answer: ${JSON.stringify(answer)}`)
  }
  return answers.join('\n\n')
}

/**
 * Shows what waits, asks the user, and records the choice. Approval is recorded only after they chose to approve.
 * Returns the line for the orchestrator.
 */
export async function present({ kind, ui, hasUI, mode = 'tui', kit = null, env = process.env, root }) {
  const found = waitingDocument({ root, env })
  if (typeof found === 'string') return found
  if (found.kind !== kind) return `The ${found.kind}, not the ${kind}, is what waits for the user. Present that.`
  if (!hasUI) return 'Approval needs an interactive session: nobody can be asked here, so nothing was recorded.'

  const name = found.kind === 'spec' ? 'Spec' : 'Plan'
  const options = (found.kind === 'spec' ? [APPROVE, CHANGE_SPEC] : [APPROVE, CHANGE_PLAN, CHANGE_SPEC]).map(label => ({ label }))
  const choice = await pick({ ui, mode, kit, kind: 'permission', title: `${name} for task ${found.task.slug}`, body: found.text, options, selected: -1 })
  if (!choice) return 'The user closed the dialog without deciding. Nothing was recorded. Ask them what they want.'
  if (choice === APPROVE) return recordApproval({ root, text: found.text, env }) ?? 'Nothing was recorded: the task had already moved on.'

  const feedback = (await ui.editor('What should change?', ''))?.trim()
  if (!feedback) return 'The user did not say what to change. Nothing was recorded. Ask them.'
  const target = found.kind === 'spec' ? CHANGES.spec : choice === CHANGE_SPEC ? CHANGES['plan-spec'] : CHANGES.plan
  return `The user asked for changes, and they go to ${target.who}. Their words: ${JSON.stringify(feedback)}\nPass them on with enki_handoff { action: "outcome", step: "${target.step}", outcome: "${target.outcome}", by: "user", note: <their words, as given> }, then brief the step again when enki_next says it is ready.`
}
