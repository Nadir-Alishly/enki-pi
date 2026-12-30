// Processes enki has to find again later, from another process.
import { execFileSync } from 'node:child_process'

/** When a process started, or null when there is none: numbers are used again, so one alone doesn't name a process. */
export function startOf(pid) {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    return null
  }
}

/** Is the process recorded as { pid, started } still the one that runs? */
export const stillRuns = known => Boolean(known?.started) && startOf(known.pid) === known.started

/** Ends a process and what it started in its own group. */
export function killGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Nothing of it is left.
  }
}
