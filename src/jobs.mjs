// pi's bash tool blocks until the command ends, and an `enki ask` can take an hour. A job runs the enki CLI on the side and reports when it exits.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { pluginRoot } from './paths.mjs'

export const JOB_COMMANDS = ['ask', 'wait', 'verify']
const KEEP = 20000
let counter = 0

/** Starts `enki <args>` and returns at once. onExit gets { id, args, code, output } when it ends. */
export function startJob({ args, cwd, onExit }) {
  if (!Array.isArray(args) || !JOB_COMMANDS.includes(args[0])) return `enki_background runs only: ${JOB_COMMANDS.join(', ')}. Run anything else with bash.`
  const id = ++counter
  let output = ''
  const child = spawn(process.execPath, [join(pluginRoot, 'bin', 'enki'), ...args.map(String)], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
  const take = chunk => { output = (output + chunk).slice(-KEEP) }
  child.stdout.on('data', take)
  child.stderr.on('data', take)
  child.on('error', error => { output += `${error.message}\n` })
  child.on('close', code => onExit({ id, args, code, output: output.trim() }))
  return `Started job ${id}: enki ${args.join(' ')}. You'll be told when it exits. Carry on with whatever else is ready.`
}
