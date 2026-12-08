import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { pluginRoot } from '../src/paths.mjs'
import { makeProject } from './helpers/harness.mjs'

const IDENTITY = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid' }
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).stdout.trim()
const helpers = join(import.meta.dirname, 'helpers')

/** A git project whose task runs in a (fake) container, with fake pi workers run by a real enkid. */
function sandboxed(config = {}) {
  const project = makeProject({
    worktrees: true,
    baseBranch: 'feature',
    repos: [{ path: 'web', url: 'http://127.0.0.1:47150', test: ['true'], testGlobs: ['tests/**'], devServer: { start: `node -e "require('http').createServer((q,r)=>r.end('ok')).listen({port},'127.0.0.1')"` } }],
    timeouts: { server: 5000 },
    ports: { from: 47150, to: 47150 },
    sandbox: { mode: 'docker', allow: ['git.example.test'] },
    ...config,
  })
  const web = join(project.root, 'web')
  writeFileSync(join(web, 'src/app.js'), 'app\n')
  writeFileSync(join(web, '.gitignore'), 'node_modules\n')
  git(web, 'init', '-q', '-b', 'feature')
  git(web, 'add', '-A')
  git(web, 'commit', '-qm', 'init')
  mkdirSync(join(web, 'node_modules/pkg'), { recursive: true })
  const dockerState = join(project.base, 'docker.json')
  const env = { ...IDENTITY, ENKI_BACKEND: 'rpc', HERDR_ENV: '', ENKI_DOCKER_BIN: join(helpers, 'fake-docker.mjs'), FAKE_DOCKER_STATE: dockerState, ENKI_PI_BIN: join(helpers, 'fake-pi.mjs'), ENKI_SANDBOX_PI_BIN: join(helpers, 'fake-pi.mjs'), ENKI_DAEMON_IDLE_MS: '2000' }
  const enki = (args, extra = {}) => project.enki(args, { ...env, ...extra })
  const calls = () => (existsSync(`${dockerState}.log`) ? readFileSync(`${dockerState}.log`, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [])
  return { project, enki, calls, web, dockerState, stop: () => enki(['daemon', 'stop']) }
}

test('the task gets a container on an internal network, behind an egress proxy, with only its own folders mounted', t => {
  const { project, enki, calls, web, stop } = sandboxed()
  t.after(stop)
  const created = enki(['task', 'new', 'demo'])
  assert.equal(created.code, 0, created.err)
  const state = project.state('demo')
  const container = `enki-${state.id}`
  assert.equal(state.sandbox.container, container)
  const runs = calls().filter(call => call[0] === 'run')
  const proxy = runs.find(call => call.includes(`${container}-proxy`))
  const main = runs.find(call => call.includes(container))
  assert.ok(calls().some(call => call[0] === 'network' && call[1] === 'create' && call.includes('--internal')), 'the task\'s network has no way out of its own')
  assert.match(proxy.find(arg => arg.startsWith('ENKI_ALLOW=')), /api\.anthropic\.com.*git\.example\.test/, 'listed hosts join the defaults')
  assert.ok(calls().some(call => call.slice(0, 3).join(' ') === `network connect ${container}-net`), 'the proxy sits on the task\'s network too')
  const mounted = main.filter((arg, index) => main[index - 1] === '-v')
  const worktree = join(project.root, '.enki-pi/worktrees/demo/web')
  assert.ok(mounted.includes(`${worktree}:${worktree}`), 'the worktree is writable')
  assert.ok(mounted.includes(`${state.taskDir}:${state.taskDir}`), 'so is the task folder')
  assert.ok(mounted.includes(`${join(web, '.git')}:${join(web, '.git')}:ro`), 'the repo\'s .git is read-only')
  assert.ok(mounted.some(mount => mount.startsWith(join(web, '.git/worktrees/')) && !mount.endsWith(':ro')), 'only the worktree\'s own git folder is written')
  assert.ok(mounted.includes(`${pluginRoot}:${pluginRoot}:ro`))
  assert.ok(mounted.every(mount => !mount.includes('/.pi') && !mount.includes('.ssh') && !mount.startsWith(`${process.env.HOME}:`)), 'no login, no keys, no home')
  assert.ok(main.includes('--read-only') && main.includes('--cap-drop') && main.includes('no-new-privileges'))
  assert.ok(main.some(arg => arg === `127.0.0.1:47150:47150`), 'the task\'s port is published to this machine only')
  assert.ok(main.includes('HTTPS_PROXY=http://' + `${container}-proxy:3128`))
})

test('workers, tests and the dev server run in the container, and the container goes with the task', async t => {
  const { project, enki, calls, stop } = sandboxed()
  t.after(stop)
  assert.equal(enki(['task', 'new', 'demo']).code, 0)
  const container = project.state('demo').sandbox.container
  const execs = () => calls().filter(call => call[0] === 'exec')
  const worker = execs().find(call => call.includes('--mode'))
  assert.ok(worker.includes('-i') && worker.includes(container), 'the worker is a docker exec of pi in the container')
  assert.ok(worker.includes(`ENKI_PI_TASK=${project.state('demo').taskDir}`))
  assert.ok(worker.includes(join(pluginRoot, 'pi/extension.ts')), 'it loads the extension from the read-only plugin folder')
  const asked = enki(['ask', 'scout', project.brief()])
  assert.match(asked.out, /Fake worker \(new\) did it\./)

  assert.equal(enki(['verify', '--baseline']).code, 0)
  assert.ok(execs().some(call => call.at(-3) === 'sh' && call.at(-2) === '-c' && call.at(-1) === 'true' && call.includes(container)), 'the test command ran through docker exec')

  const started = enki(['server', 'start'])
  assert.equal(started.code, 0, started.err)
  const server = project.state('demo').servers.web
  assert.equal(server.container, container)
  assert.ok(execs().some(call => call.at(-1)?.includes('setsid sh')), 'the server is started by docker exec')
  assert.match(readFileSync(join(project.state('demo').taskDir, 'server-web.sh'), 'utf8'), /export HOST='0\.0\.0\.0'/, 'it is told to listen beyond the container\'s own loopback')
  assert.equal(enki(['server', 'stop']).code, 0)
  assert.ok(await fetch('http://127.0.0.1:47150').then(() => false, () => true), 'stopping it took the whole server down')

  assert.equal(enki(['phase', 'done', '--abandon']).code, 0)
  const removed = calls().filter(call => call[0] === 'rm').map(call => call.at(-1))
  assert.deepEqual([container, `${container}-proxy`].filter(name => !removed.includes(name)), [], 'the container and its proxy are removed')
  assert.ok(calls().some(call => call[0] === 'network' && call[1] === 'rm'))
})

test('the container needs the enkid backend and worktrees', () => {
  const { enki } = sandboxed()
  assert.match(enki(['task', 'new', 'demo'], { ENKI_BACKEND: 'herdr', HERDR_ENV: '1' }).err, /needs the enkid backend/)
  const flat = sandboxed({ worktrees: false })
  assert.match(flat.enki(['task', 'new', 'demo']).err, /needs worktrees/)
})

test('the egress proxy tunnels to listed hosts and refuses the rest', async t => {
  const upstream = createServer((req, res) => res.end('hello from upstream')).listen(0, '127.0.0.1')
  await new Promise(done => upstream.on('listening', done))
  const proxy = spawn(process.execPath, [join(pluginRoot, 'sandbox/egress-proxy.mjs')], { env: { ...process.env, ENKI_ALLOW: '127.0.0.1,*.allowed.test', ENKI_PROXY_PORT: '47199', ENKI_PROXY_HOST: '127.0.0.1' }, stdio: 'ignore' })
  t.after(() => { proxy.kill(); upstream.close() })
  await new Promise(done => setTimeout(done, 400))
  const get = target =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: 47199, path: target, headers: { host: new URL(target).host } }, res => {
        let text = ''
        res.on('data', chunk => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', reject)
      req.end()
    })
  assert.deepEqual(await get(`http://127.0.0.1:${upstream.address().port}/`), { status: 200, text: 'hello from upstream' })
  const refused = await get('http://evil.example/')
  assert.equal(refused.status, 403)
  assert.match(refused.text, /evil\.example is not allowed/)
  assert.equal((await get('http://evil.allowed.test.evil.example/')).status, 403, 'a wildcard matches a suffix, not a lookalike')
})
