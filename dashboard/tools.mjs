// The tools the Agents page offers besides pi's own: whatever pi has for this user, from MCP servers and extensions.
// pi is asked the way a worker starts, so a project's own .pi/ servers, which workers never load, aren't offered.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_TOOLS } from '../src/agents.mjs'
import { dashboardDir } from './build.mjs'

const TIMEOUT_MS = 20000
let running = null

const prefixOf = server => `mcp__${server.replace(/\W/g, '_')}__`

/** The first sentence, without Markdown headings. */
function summary(description) {
  const line = (description ?? '').split('\n').find(text => text.trim() && !text.startsWith('#')) ?? ''
  const sentence = line.trim().split(/(?<=\.)\s/)[0]
  return sentence.length > 200 ? `${sentence.slice(0, 199)}…` : sentence
}

/** The servers in the user's mcp.json, so one that isn't running now can still be given to an agent. */
function configuredServers() {
  try {
    const { mcpServers = {} } = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'mcp.json'), 'utf8'))
    return Object.keys(mcpServers).filter(name => mcpServers[name]?.enabled !== false)
  } catch {
    return []
  }
}

/** Tools as the page's groups: one per MCP server, one per extension, and pi's own that are off by default. */
export function groupTools(tools, servers) {
  const groups = new Map(servers.map(name => [prefixOf(name), { name, kind: 'mcp', prefix: prefixOf(name), tools: [] }]))
  const own = []
  for (const { name, description, server, source } of tools) {
    // enki_* is the orchestrator's, the policy can't read PowerShell, and MCP resources come only with every server on.
    if (WORKER_TOOLS.includes(name) || name.startsWith('enki_') || name === 'powershell' || /^(list|read)_mcp_resource/.test(name)) continue
    const tool = { name, description: summary(description) }
    if (name.startsWith('mcp__')) {
      const title = (server ?? name.split('__')[1]).replace(/^mcp__/, '')
      const prefix = prefixOf(title)
      if (!groups.has(prefix)) groups.set(prefix, { name: title, kind: 'mcp', prefix, tools: [] })
      groups.get(prefix).tools.push(tool)
    } else if (source === 'builtin') own.push(tool)
    else {
      if (!groups.has(source)) groups.set(source, { name: source, kind: 'extension', prefix: null, tools: [] })
      groups.get(source).tools.push(tool)
    }
  }
  return { own, groups: [...groups.values()] }
}

function probe() {
  const dir = mkdtempSync(join(tmpdir(), 'enki-tools-'))
  const out = join(dir, 'tools.json')
  const { ENKI_PI_STEP, ENKI_PI_ROLE, ENKI_PI_TASK, ENKI_PI_PROJECT, ...env } = process.env
  const args = ['--mode', 'rpc', '--no-session', '--no-approve', '--no-skills', '--no-context-files', '-e', join(dashboardDir, 'tools-probe.mjs')]
  return new Promise(done => {
    // stdin stays open: pi's RPC mode quits when it closes.
    const child = spawn(env.ENKI_PI_BIN || 'pi', args, { cwd: dir, env: { ...env, ENKI_TOOLS_OUT: out }, stdio: ['pipe', 'ignore', 'ignore'], timeout: TIMEOUT_MS, killSignal: 'SIGKILL' })
    child.stdin.on('error', () => {})
    child.on('error', done)
    child.on('exit', done)
  }).then(() => {
    try {
      return { ...groupTools(JSON.parse(readFileSync(out, 'utf8')), configuredServers()), error: null }
    } catch {
      return { ...groupTools([], configuredServers()), error: 'pi didn’t list its tools. Check that pi starts on its own, then try again.' }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

/** Asked again on every call, so a server just added shows up. Pages asking at once share one pi. */
export function toolCatalog() {
  running ??= probe().finally(() => { running = null })
  return running
}
