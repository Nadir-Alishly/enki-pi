// One Docker container per task: its workers, tests and dev server run inside, with the task's worktrees and folder as the only
// places they can write, and a proxy that allows only listed hosts as the only way out. The orchestrator, enkid and git stay on the host.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pluginRoot } from './paths.mjs'

const docker = (args, options = {}) => execFileSync(process.env.ENKI_DOCKER_BIN || 'docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600000, ...options })
const tryDocker = (args, options) => {
  try {
    return docker(args, options)
  } catch {
    return null
  }
}

// A first build downloads a base image, packages and pi: minutes, not seconds.
const BUILD = { timeout: 30 * 60 * 1000 }

export class SandboxError extends Error {}

export const enabled = config => config.sandbox?.mode === 'docker'

// Hosts a task needs to get anything done: the usual model providers and package registries. sandbox.allow adds to them.
const DEFAULT_ALLOW = [
  'api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com', 'openrouter.ai', 'api.mistral.ai', 'api.groq.com', 'api.x.ai', 'api.deepseek.com',
  'registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'static.crates.io', 'index.crates.io', 'proxy.golang.org', 'sum.golang.org',
]
// Provider keys that go in when the host has them set: a command in the container could read them, the proxy limits where they can be sent.
const KEY_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'MISTRAL_API_KEY', 'GROQ_API_KEY', 'XAI_API_KEY', 'DEEPSEEK_API_KEY']

const names = state => {
  const id = `enki-${state.id}`.replace(/[^a-zA-Z0-9_.-]/g, '-')
  return { container: id, network: `${id}-net`, proxy: `${id}-proxy` }
}

const piVersion = () => execFileSync(process.env.ENKI_PI_BIN || 'pi', ['--version'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/).at(-1)

/** The image for a project: the base one, plus the project's own layer when it has .enki-pi/sandbox.Dockerfile. Built once, again when either changes. */
export function ensureImage(root) {
  const base = `enki-sandbox:${piVersion()}`
  if (tryDocker(['image', 'inspect', base]) === null) {
    docker(['build', '-t', base, '--build-arg', `PI_VERSION=${piVersion()}`, join(pluginRoot, 'sandbox')], BUILD)
  }
  const own = join(root, '.enki-pi', 'sandbox.Dockerfile')
  if (!existsSync(own)) return base
  const text = readFileSync(own, 'utf8')
  const tag = `enki-sandbox-project:${createHash('sha256').update(base).update(text).digest('hex').slice(0, 12)}`
  if (tryDocker(['image', 'inspect', tag]) === null) {
    // The project's file starts FROM enki-sandbox: that name is the base just built.
    docker(['tag', base, 'enki-sandbox:latest'])
    docker(['build', '-t', tag, '-f', own, join(root, '.enki-pi')], BUILD)
  }
  return tag
}

/** A worktree's .git is a file naming its folder in the main repo's .git: that folder is written, the rest of .git only read. */
function gitMounts(workdir) {
  const file = join(workdir, '.git')
  if (!existsSync(file) || !readFileSync(file, 'utf8').startsWith('gitdir:')) return []
  const own = readFileSync(file, 'utf8').slice(7).trim()
  return [`${dirname(dirname(own))}:${dirname(dirname(own))}:ro`, `${own}:${own}`]
}

/** Every path the container may see, at the host's own path so worktree links, node_modules and ENKI_PI_TASK work unchanged. */
export function mounts(state) {
  const list = [`${state.taskDir}:${state.taskDir}`, `${pluginRoot}:${pluginRoot}:ro`]
  for (const repo of state.repos) {
    list.push(`${repo.workdir}:${repo.workdir}`, ...gitMounts(repo.workdir))
    if (repo.memoryDir && !repo.memoryDir.startsWith(`${repo.workdir}/`)) list.push(`${repo.memoryDir}:${repo.memoryDir}`)
    for (const path of repo.linked ?? []) {
      try {
        const target = realpathSync(join(repo.workdir, path))
        list.push(`${target}:${target}:ro`)
      } catch {
        // A link whose target is gone has nothing to show.
      }
    }
  }
  if (state.projectRoot && existsSync(join(state.projectRoot, '.enki-pi', 'config.json'))) list.push(`${join(state.projectRoot, '.enki-pi', 'config.json')}:${join(state.projectRoot, '.enki-pi', 'config.json')}:ro`)
  return [...new Set(list)]
}

const running = name => tryDocker(['inspect', '-f', '{{.State.Running}}', name])?.trim()

/** Starts what the task needs, or brings it back: the network, the proxy, the container. Safe to repeat. */
export function up(state, config) {
  const { container, network, proxy } = names(state)
  const ports = state.repos.map(repo => repo.port).filter(Boolean)
  const wanted = JSON.stringify(ports)
  const previous = state.sandbox?.ports && JSON.stringify(state.sandbox.ports)
  // Published ports are fixed when the container is made: new ones mean a new container.
  if (running(container) !== undefined && previous && previous !== wanted) tryDocker(['rm', '-f', container])
  if (running(container) === 'true') return { container, network, proxy, ports }
  if (running(container) === 'false') {
    docker(['start', container])
    return { container, network, proxy, ports }
  }
  const image = ensureImage(state.projectRoot)
  const allow = [...DEFAULT_ALLOW, ...config.sandbox.allow].join(',')
  if (tryDocker(['network', 'inspect', network]) === null) docker(['network', 'create', '--internal', network])
  if (running(proxy) === undefined) {
    docker(['run', '-d', '--name', proxy, '--init', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-e', `ENKI_ALLOW=${allow}`, '-v', `${pluginRoot}:${pluginRoot}:ro`, image, 'node', join(pluginRoot, 'sandbox', 'egress-proxy.mjs')])
    // The proxy is the one thing on both networks: the open one for the way out, the task's for the way in.
    docker(['network', 'connect', network, proxy])
  } else if (running(proxy) === 'false') docker(['start', proxy])
  const uid = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`
  const via = `http://${proxy}:3128`
  const env = { HTTP_PROXY: via, HTTPS_PROXY: via, http_proxy: via, https_proxy: via, NO_PROXY: 'localhost,127.0.0.1', NODE_USE_ENV_PROXY: '1', HOME: '/home/enki' }
  const flags = [
    '-d', '--name', container, '--init', '--network', network, '--user', uid,
    '--read-only', '--tmpfs', '/tmp:rw,exec', '--tmpfs', `/home/enki:rw,exec,uid=${process.getuid?.() ?? 1000},gid=${process.getgid?.() ?? 1000}`,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    ...[...KEY_VARS, ...config.sandbox.env].filter(name => process.env[name] !== undefined).flatMap(name => ['-e', `${name}=${process.env[name]}`]),
    ...ports.flatMap(port => ['-p', `127.0.0.1:${port}:${port}`]),
    ...mounts(state).flatMap(mount => ['-v', mount]),
  ]
  docker(['run', ...flags, image, 'sleep', 'infinity'])
  if (config.sandbox.authFile) copyAuth(container)
  return { container, network, proxy, ports }
}

// shortcut: pi's login file goes in as a copy. An OAuth login refreshed in the container is not refreshed on the host; prefer API keys.
function copyAuth(container) {
  const file = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'auth.json')
  if (!existsSync(file)) return
  execFileSync(process.env.ENKI_DOCKER_BIN || 'docker', ['exec', '-i', container, 'sh', '-c', 'mkdir -p /home/enki/.pi/agent && cat > /home/enki/.pi/agent/auth.json && chmod 600 /home/enki/.pi/agent/auth.json'], { input: readFileSync(file) })
}

/** Removes the container, the proxy and the network. */
export function down(state) {
  const { container, network, proxy } = names(state)
  for (const name of [container, proxy]) tryDocker(['rm', '-f', name])
  tryDocker(['network', 'rm', network])
}

const envFlags = env => Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`])

/** `docker exec` for a command line, in a folder, with an environment: the file and args to run it with. */
export function inContainer(container, { cwd, env = {}, args, detach = false, interactive = false }) {
  return { file: process.env.ENKI_DOCKER_BIN || 'docker', args: ['exec', ...(detach ? ['-d'] : []), ...(interactive ? ['-i'] : []), '-w', cwd, ...envFlags(env), container, ...args] }
}

/** A shell command, run where the task's code runs: inside its container when it has one, here when it doesn't. */
export function shell(container, { command, cwd, env = {} }) {
  if (!container) return { file: 'sh', args: ['-c', command], options: { cwd, env: { ...process.env, ...env } } }
  const { file, args } = inContainer(container, { cwd, env, args: ['sh', '-c', command] })
  return { file, args, options: { env: process.env } }
}
