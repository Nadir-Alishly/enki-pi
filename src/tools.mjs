// The orchestrator's typed tools: the same actions as `enki next`, `enki phase` and `enki resume|outcome`, with fixed inputs.
import { findProjectRoot } from './config.mjs'
import { askQuestions, present } from './present.mjs'
import * as task from './task.mjs'
import { EnkiError } from './task.mjs'

const rootOf = cwd => {
  const root = findProjectRoot(cwd)
  if (!root) throw new EnkiError('This is not an enki project: no .enki-pi/config.json here or above.')
  return root
}

export const next = ({ cwd }) => task.next({ root: rootOf(cwd) })

export async function phase({ cwd, phase: name, abandon, by }) {
  const { phase: reached, notes } = await task.setPhase({ root: rootOf(cwd), phase: name, abandon, by })
  return [`Phase: ${reached}`, ...notes].join('\n')
}

/** Sends a step that is with the orchestrator back to work, or records an outcome the user decided. */
export function handoff({ cwd, action, step, note, outcome, by }) {
  const root = rootOf(cwd)
  if (action === 'resume') return task.resumeHandedOff({ root, step, note, by })
  if (!outcome) throw new EnkiError('enki_handoff outcome needs "outcome".')
  return task.overrideOutcome({ root, step, outcome, by, note: note ?? null })
}

export const presentTool = ({ cwd, kind, ui, hasUI, mode, kit }) => present({ root: rootOf(cwd), kind, ui, hasUI, mode, kit })

export const TOOLS = [
  {
    name: 'enki_next',
    label: 'Enki next',
    description: 'List the workflow steps that are ready, running, waiting or with you, and what sent them work. Same as `enki next`.',
    parameters: { type: 'object', properties: {} },
    run: next,
  },
  {
    name: 'enki_phase',
    label: 'Enki phase',
    description: 'Move the task to a phase: baseline, coding, notes, reporting or done. Same as `enki phase <name>`. done commits the task\'s branch and removes its worktree. abandon: only with done, and only if the user drops the task. by "user": only when the user said to finish with steps still open.',
    parameters: { type: 'object', properties: { phase: { type: 'string' }, abandon: { type: 'boolean' }, by: { type: 'string', enum: ['user'] } }, required: ['phase'] },
    run: phase,
  },
  {
    name: 'enki_handoff',
    label: 'Enki hand-off',
    description:
      'Send a step that is with you back to work, or record the outcome the user decided for a step. action "resume" needs a note, which goes into the step\'s next brief (`enki resume <step> --note`); add by "user" when they want it to go on after too many hand-offs. action "outcome" needs outcome and by "user", works on any step that is not working right now, and is only for what the user said (`enki outcome <step> <outcome> --by user`); note carries their words.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['resume', 'outcome'] },
        step: { type: 'string' },
        note: { type: 'string' },
        outcome: { type: 'string' },
        by: { type: 'string', enum: ['user'] },
      },
      required: ['action', 'step'],
    },
    run: handoff,
  },
  {
    name: 'enki_present',
    label: 'Enki present',
    description:
      'Show the user the spec or the plan that waits for their approval, and record their decision. Pass only the kind: the text is read from the task\'s files, and approval is recorded only if the user chooses Approve. Call it when enki says the spec or the plan waits for the user. If they ask for changes, the result tells you how to pass them on.',
    parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['spec', 'plan'] } }, required: ['kind'] },
    run: presentTool,
  },
  {
    name: 'enki_question',
    label: 'Enki question',
    description:
      "Ask the user 1 to 4 questions they answer by clicking an option. Use it for the spec writer's and the planner's questions, and whenever you ask the user to choose. Pass each question and its options as written, the recommendation first; they can always type their own answer instead.",
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label'] } },
            },
            required: ['question'],
          },
        },
      },
      required: ['questions'],
    },
    run: askQuestions,
  },
]
