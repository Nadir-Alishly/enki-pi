// The dashboard with enkid behind it, a fake pi, and an unlocked browser's requests.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeProject } from './harness.mjs'

export const fakePi = fileURLToPath(new URL('./fake-pi.mjs', import.meta.url))
let nextPort = 48100 + Math.floor(Math.random() * 1500)

export function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers: { host: `localhost:${port}`, ...headers } }, res => {
      let text = ''
      res.on('data', chunk => (text += chunk))
      res.on('end', () => resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

/** A project registered with `enki init`, the dashboard serving it, and a browser that was unlocked. */
export async function site(t, config = {}, extra = {}) {
  const project = makeProject(config)
  const port = nextPort++
  const env = { ENKI_DASHBOARD: 'on', ENKI_DASHBOARD_PORT: String(port), ENKI_DASHBOARD_POLL_MS: '150', ENKI_BACKEND: '', HERDR_ENV: '', HERDR_PANE_ID: 'w1:someone-else', ENKI_PI_BIN: fakePi, ENKI_DAEMON_IDLE_MS: '3000', ...extra }
  const enki = (args, more = {}) => project.enki(args, { ...env, ...more })
  t.after(() => {
    enki(['dashboard', 'stop'])
    enki(['daemon', 'stop'])
  })
  assert.equal(enki(['init']).code, 0)
  const up = enki(['dashboard'])
  assert.equal(up.code, 0, up.err)
  const key = readFileSync(join(project.env.ENKI_HOME, 'dashboard-key'), 'utf8')
  const origin = `http://localhost:${port}`
  const get = async (path, headers = { 'x-enki-edit': key }) => call(port, path, { headers })
  const post = (path, body, headers = {}) => call(port, path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin, 'x-enki-edit': key, ...headers } })
  const start = body => post('/api/projects/proj1/start', { request: 'Make the button blue', name: 'demo', ...body })
  const chat = id => `/api/projects/proj1/tasks/${id}/chat`
  /** Follows the chat, as the page does, until `check` likes what it sees. */
  const until = async (id, check, ms = 15000) => {
    const deadline = Date.now() + ms
    const items = []
    let last = { total: -1, rev: -1, key: null }
    while (Date.now() < deadline) {
      last = (await get(`${chat(id)}?from=${last.total}&rev=${last.rev}${last.key === null ? '' : `&key=${encodeURIComponent(last.key)}`}`)).json()
      if (last.reset) items.length = 0
      items.push(...last.items)
      const found = check({ ...last, items })
      if (found) return { ...last, items }
    }
    throw new Error(`Never seen. Last: ${JSON.stringify(last).slice(0, 1500)}`)
  }
  const says = pattern => ({ items }) => items.some(item => item.kind === 'assistant' && item.blocks.some(block => pattern.test(block.text ?? '')))
  return { project, port, env, key, origin, enki, get, post, start, chat, until, says }
}
