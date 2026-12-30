// Which pi sessions are open. Each writes a small file as it starts, so the dashboard can tell whether the terminal
// that runs a task was closed, and the task may be taken over. Nothing is asked of a session that ends: its process is gone.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { startOf, stillRuns } from './processes.mjs'
import { enkiHome, writeJsonAtomic } from './state.mjs'

const KEEP_MS = 60 * 24 * 60 * 60 * 1000
const dir = () => join(enkiHome(), 'terminals')
const fileOf = key => join(dir(), `${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`)
// After /new or /clear the same process is another session. Kept on the process, as pi may load the extension again.
const CURRENT = Symbol.for('enki.terminal')

/** Notes that this process runs the session `key` (what binds a task to its orchestrator). */
export function openTerminal(key) {
  if (!key) return
  mkdirSync(dir(), { recursive: true })
  const before = globalThis[CURRENT]
  if (before && before !== key && existsSync(fileOf(before))) writeJsonAtomic(fileOf(before), { ended: true })
  globalThis[CURRENT] = key
  writeJsonAtomic(fileOf(key), { pid: process.pid, started: startOf(process.pid) })
  for (const name of readdirSync(dir())) {
    const path = join(dir(), name)
    if (Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > KEEP_MS) rmSync(path, { force: true })
  }
}

/** 'open', 'closed', or 'unknown' for a session from before enki noted them. */
export function terminalState(key) {
  let known
  try {
    known = JSON.parse(readFileSync(fileOf(key ?? ''), 'utf8'))
  } catch {
    return 'unknown'
  }
  return !known.ended && stillRuns(known) ? 'open' : 'closed'
}
