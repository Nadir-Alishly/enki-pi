// Enki's pi extension: loads in the orchestrator and in every worker.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { findProjectRoot } from '../src/config.mjs'
import { gate } from '../src/gate.mjs'
import { toPolicyCall } from '../src/host-tools.mjs'
import { loadProjectConfig } from '../src/memory.mjs'
import { present, waitingDocument } from '../src/present.mjs'
import { pluginRoot } from '../src/paths.mjs'
import { savePendingRequest } from '../src/request.mjs'
import { enkiHome } from '../src/state.mjs'
import { orchestratorPrompt, startOrchestratorSession, startWorkerSession } from '../src/session.mjs'
import { initProject, status } from '../src/task.mjs'
import { startJob } from '../src/jobs.mjs'
import { TOOLS } from '../src/tools.mjs'

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: {} })

export default function (pi: ExtensionAPI) {
  // `enki` must resolve in the bash tool, in the orchestrator and in workers alike.
  process.env.ENKI_ROOT = pluginRoot
  process.env.PATH = `${join(pluginRoot, 'bin')}${delimiter}${process.env.PATH ?? ''}`

  // A browser role's Playwright server: enki wrote its config next to the task's files, pi has no per-run MCP flag.
  const step = process.env.ENKI_PI_STEP || process.env.ENKI_PI_ROLE
  const mcpFile = step && process.env.ENKI_PI_TASK ? join(process.env.ENKI_PI_TASK, `mcp-${step}.json`) : null
  if (mcpFile && existsSync(mcpFile)) {
    for (const [name, server] of Object.entries(JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers ?? {})) pi.registerMcpServer(name, { ...(server as object), exposure: 'direct' } as never)
  }

  pi.on('session_start', (event, ctx) => {
    // The orchestrator's tools and the enki commands it starts belong to this session: that is how a task finds its orchestrator.
    const session = ctx.sessionManager?.getSessionId?.()
    if (session) process.env.PI_SESSION_ID = session
    startWorkerSession({ source: event.reason ?? null })
    // pi's prices for the dashboard, which prices the responses of plan-billed providers (they record 0) at these rates.
    if (!step) {
      try {
        const prices: Record<string, unknown> = {}
        for (const { provider, id, cost } of ctx.modelRegistry.getAll()) if (cost && (cost.input || cost.output)) prices[`${provider}/${id}`] = { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite }
        mkdirSync(enkiHome(), { recursive: true })
        writeFileSync(join(enkiHome(), 'prices.json'), JSON.stringify(prices))
      } catch {}
    }
    // shortcut: a failure here only skips the dashboard link and session record; the policy gate never depends on it.
    try {
      startOrchestratorSession({ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId?.() ?? null, sessionFile: ctx.sessionManager.getSessionFile?.() ?? null, source: event.reason ?? null })
    } catch {}
  })

  // Worked out each turn, so a task bound or finished mid-session shows up without a restart.
  pi.on('before_agent_start', (event, ctx) => {
    // A worker with no model of its own runs on the one the user is chatting with: the enki commands started from here read it.
    if (!step && ctx.model) process.env.ENKI_ORCHESTRATOR_MODEL = `${ctx.model.provider}/${ctx.model.id}`
    let prompt: string | null = null
    try {
      prompt = orchestratorPrompt({ cwd: ctx.cwd })
    } catch (error) {
      prompt = `Enki: failed to load the orchestrator role: ${(error as Error).message}`
    }
    if (prompt) event.systemPromptOptions.sections.enki = prompt
  })

  // Workers are held to their agent's rules here. The orchestrator isn't: its calls are only logged.
  pi.on('tool_call', (event, ctx) => {
    let reason: string | null
    try {
      reason = gate({ call: toPolicyCall(event.toolName, event.input as Record<string, unknown>), cwd: ctx.cwd })
    } catch (error) {
      reason = `enki: The policy check failed (${(error as Error).message}), so this call is refused.`
    }
    if (reason) return { block: true, reason }
  })

  for (const { run, ...tool } of TOOLS) {
    pi.registerTool({ ...tool, promptSnippet: tool.description.split(/(?<=\.)\s/)[0], execute: async (_id, params, _signal, _update, ctx) => text(await run({ cwd: ctx.cwd, ui: ctx.ui, hasUI: ctx.hasUI, mode: ctx.mode, kit: ctx.mode === 'tui' ? await import('@earendil-works/pi-tui') : null, ...(params as object) })) } as never)
  }

  // enki ask, wait and verify run for minutes or hours: they run on the side, and the orchestrator is woken when they exit.
  pi.registerTool({
    name: 'enki_background',
    label: 'Enki background',
    promptSnippet: 'Run `enki ask`, `enki wait` or `enki verify` without waiting for them.',
    description: 'Run `enki ask`, `enki wait` or `enki verify` without waiting. args is the command after `enki`, e.g. ["ask","coder","briefs/b1.md","--step","1"]. It returns at once; when the command exits you get its output as a new message. Start every ready step in one message to run them in parallel.',
    parameters: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' } } }, required: ['args'] },
    execute: async (_id: string, params: { args: string[] }, _s: unknown, _u: unknown, ctx: { cwd: string }) =>
      text(startJob({
        args: params.args,
        cwd: ctx.cwd,
        onExit: ({ id, args, code, output }: { id: number; args: string[]; code: number; output: string }) =>
          pi.sendMessage({ customType: 'enki-job', content: `Job ${id} (enki ${args.join(' ')}) exited with code ${code}.\n\n${output}`, display: true }, { triggerTurn: true, deliverAs: 'followUp' }),
      })),
  } as never)

  // Setup is code: the command creates .enki-pi/, then the model looks at the project and asks what it can't tell.
  pi.registerCommand('enki-init', {
    description: 'Set up Enki in this project',
    handler: async (_args, ctx) => {
      const created = initProject(findProjectRoot(ctx.cwd) ?? ctx.cwd)
      ctx.ui.notify(created.length > 0 ? `Created ${created.join(', ')}` : 'Already initialized.', 'info')
      pi.sendUserMessage('/skill:enki-init', { expandPromptTemplates: true })
    },
  })

  // The request is kept by code, word for word, before the model sees it.
  pi.registerCommand('enki-task', {
    description: 'Start an Enki task: /enki-task <what you want changed>',
    handler: async (args, ctx) => {
      const root = findProjectRoot(ctx.cwd)
      if (!root) return ctx.ui.notify('Not an Enki project (no .enki-pi/config.json). Run /enki-init first.', 'error')
      if (args.trim()) savePendingRequest(loadProjectConfig(root).id, args)
      pi.sendUserMessage(`/skill:enki-task ${args}`.trim(), { expandPromptTemplates: true })
    },
  })

  pi.registerCommand('enki-resume', {
    description: 'Resume an Enki task: /enki-resume <slug>',
    handler: async (args, ctx) => {
      if (!findProjectRoot(ctx.cwd)) return ctx.ui.notify('Not an Enki project (no .enki-pi/config.json).', 'error')
      pi.sendUserMessage(`/skill:enki-resume ${args}`.trim(), { expandPromptTemplates: true })
    },
  })

  // The same as enki_present, started by the user: some providers (a Claude bridge) don't pass every tool to the model.
  pi.registerCommand('enki-approve', {
    description: 'Review and approve the spec or plan that waits for you',
    handler: async (_args, ctx) => {
      const root = findProjectRoot(ctx.cwd)
      if (!root) return ctx.ui.notify('Not an Enki project (no .enki-pi/config.json).', 'error')
      const found = waitingDocument({ root })
      if (typeof found === 'string') return ctx.ui.notify(found, 'warning')
      const result = await present({ root, kind: found.kind, ui: ctx.ui, hasUI: ctx.hasUI, mode: ctx.mode, kit: ctx.mode === 'tui' ? await import('@earendil-works/pi-tui') : null })
      pi.sendUserMessage(`(I used /enki-approve.) ${result}`, ctx.isIdle?.() === false ? { deliverAs: 'followUp' } : undefined)
    },
  })

  // No model turn needed.
  pi.registerCommand('enki-status', {
    description: 'Show the state of the current Enki task',
    handler: async (_args, ctx) => {
      const root = findProjectRoot(ctx.cwd)
      if (!root) return ctx.ui.notify('Not an Enki project (no .enki-pi/config.json).', 'error')
      try {
        ctx.ui.notify(await status({ root }), 'info')
      } catch (error) {
        ctx.ui.notify((error as Error).message, 'error')
      }
    },
  })
}
