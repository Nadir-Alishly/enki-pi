// Facts enki works out for itself: what the coder changed, and whether the tests pass.
// Neither depends on an agent's report.
import { execFileSync, spawn } from 'node:child_process'
import { shell } from './sandbox.mjs'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readlinkSync, statSync, writeSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { matchesGlobs } from './policy.mjs'

function dirtyFiles(workdir) {
  try {
    const output = execFileSync('git', ['ls-files', '-m', '-o', '--exclude-standard', '-z'], { cwd: workdir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return output.split('\0').filter(Boolean).map(file => join(workdir, file))
  } catch {
    return [] // Not a git repo: enki can't tell what changed.
  }
}

function hashOf(path) {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return null
  }
  // A linked folder such as node_modules: its target is what matters, not its contents.
  if (stat.isSymbolicLink()) return `link:${readlinkSync(path)}`
  if (stat.isDirectory()) return 'dir'
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Whether enki can tell what changes in every repo: each has to be in git. */
export const tracksChanges = repos =>
  repos.every(repo => {
    try {
      return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repo.workdir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true'
    } catch {
      return false
    }
  })

/** The tree before coding starts, so the user's own uncommitted work isn't counted as the coder's. */
export function snapshotTree(repos) {
  const snapshot = {}
  for (const repo of repos) {
    for (const path of dirtyFiles(repo.workdir)) snapshot[path] = hashOf(path)
  }
  return snapshot
}

/**
 * What changed between two snapshots, as `{ repo, path, test }` with `path` relative to the repo,
 * leaving out each repo's own .enki-pi folder. `test` marks a file matching the repo's test globs.
 */
export function treeChanges(repos, before = {}, after = {}) {
  const changes = []
  for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[file] === after[file]) continue
    const repo = repos.find(item => file.startsWith(item.workdir + sep))
    if (!repo) continue
    const path = relative(repo.workdir, file).split(sep).join('/')
    if (path === '.enki-pi' || path.startsWith('.enki-pi/')) continue
    changes.push({ repo: repo.name, path, test: matchesGlobs(path, repo.testGlobs ?? []) })
  }
  return changes.sort((a, b) => `${a.repo}/${a.path}`.localeCompare(`${b.repo}/${b.path}`))
}

/** Source files that differ from the snapshot. Test files stay visible: they're the tester's own. */
export function changedSource(repos, snapshot) {
  const changed = []
  for (const repo of repos) {
    // Only the repo's own .enki-pi folder: the worktree itself lives under the project's.
    const enkiDir = join(repo.workdir, '.enki-pi') + sep
    for (const path of dirtyFiles(repo.workdir)) {
      if (path.startsWith(enkiDir)) continue
      if (matchesGlobs(relative(repo.workdir, path).split(sep).join('/'), repo.testGlobs ?? [])) continue
      if (snapshot[path] === undefined || snapshot[path] !== hashOf(path)) changed.push(path)
    }
  }
  return changed
}

const TIMED_OUT = 124

function runCommand(command, cwd, logPath, timeout, env = {}, container = null, onStart = () => {}) {
  return new Promise(done => {
    const log = openSync(logPath, 'a')
    writeSync(log, `\n$ ${command}\n`)
    const run = shell(container, { command, cwd, env })
    const child = spawn(run.file, run.args, { ...run.options, stdio: ['ignore', log, log], detached: true })
    if (child.pid) onStart(child.pid)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }, timeout)
    const finish = code => {
      clearTimeout(timer)
      closeSync(log)
      done(timedOut ? TIMED_OUT : (code ?? 1))
    }
    child.once('error', () => finish(127))
    child.once('close', finish)
  })
}

const tail = (text, lines) => text.trimEnd().split('\n').slice(-lines).join('\n')

// How test runners mark a failing test: node --test, TAP, Jest, Vitest, Mocha, pytest, Go.
const FAILING = /^\s*(?:[✖✗✘×✕●]|not ok\b|--- FAIL:|FAIL(?:ED)?\b|\d+\) )\s*(.+)$/

/** The failing tests a run's output names, without their numbers and timings, so two runs compare. */
export function failureNames(output) {
  const names = new Set()
  for (const line of output.replace(/\x1b\[[\d;]*m/g, '').split('\n')) {
    const name = FAILING.exec(line)?.[1].replace(/^\d+\s*-?\s*/, '').replace(/\s*\(?\d+(?:\.\d+)?\s*m?s\)?$/, '').replace(/:$/, '').trim()
    if (name) names.add(name)
  }
  return [...names]
}

const keyOf = result => `${result.repo}: ${result.command}`

/** What failed before any work, for `newFailures`: each failing command, with the tests it names. */
export const baselineFailures = results => Object.fromEntries(results.filter(result => result.code !== 0).map(result => [keyOf(result), failureNames(result.output)]))

/**
 * Which failures weren't there at the baseline, and which commands failed then too but don't name
 * their failing tests, so nobody can tell whether they are the same.
 */
export function newFailures(results, baseline = {}) {
  const fresh = []
  const unclear = []
  for (const result of results.filter(item => item.code !== 0)) {
    const before = baseline[keyOf(result)]
    const names = failureNames(result.output)
    if (!before || result.code === TIMED_OUT) fresh.push(keyOf(result))
    else if (before.length === 0 || names.length === 0) unclear.push(keyOf(result))
    else fresh.push(...names.filter(name => !before.includes(name)))
  }
  return { fresh, unclear }
}

/** Runs each repo's test, lint and gate commands. */
export async function runChecks({ repos, config, taskDir, label, timeout, envFor = () => ({}), container = null, onStart }) {
  const results = []
  for (const repo of repos) {
    const source = config.repos.find(item => item.name === repo.name)
    const commands = [...source.test, ...source.lint, ...(source.gate?.commands ?? [])]
    const logPath = join(taskDir, `verify-${label}-${repo.name.replaceAll('/', '-')}.log`)
    for (const command of commands) {
      // The log is added to, run after run: this command's output starts where it ends now.
      const from = existsSync(logPath) ? statSync(logPath).size : 0
      const code = await runCommand(command, repo.workdir, logPath, timeout, envFor(repo), container, onStart)
      const output = code === 0 ? '' : readFileSync(logPath).subarray(from).toString('utf8')
      results.push({ repo: repo.name, command, code, logPath, output, tail: tail(output, 20) })
    }
  }
  return results
}
