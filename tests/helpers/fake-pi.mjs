#!/usr/bin/env node
// A stand-in for `pi --mode rpc`: reports the extension live, answers each prompt with a reply, and writes it to the session folder.
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { recordEvent } from '../../src/state.mjs'

const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('0.0.0-fake'); process.exit(0) }
if (args[0] === 'list') process.exit(0)
if (args[0] === '--list-models') {
  console.log(['provider       model             context  max-out  thinking  images', 'anthropic      claude-opus-5-5   1M       128K     yes       yes', 'anthropic      claude-haiku-4-5  200K     64K      yes       yes', 'local          tiny              32K      4K       no        no'].join('\n'))
  process.exit(0)
}
const dir = args[args.indexOf('--session-dir') + 1]
mkdirSync(dir, { recursive: true })
const file = join(dir, '2026-12-06T10-00-00-000Z_fake.jsonl')
recordEvent(process.env.ENKI_PI_TASK, 'worker.hooks_ready', { role: process.env.ENKI_PI_STEP, source: 'startup' })
const say = (role, text) => appendFileSync(file, `${JSON.stringify({ type: 'message', message: { role, content: [{ type: 'text', text }] } })}\n`)
const out = record => process.stdout.write(`${JSON.stringify(record)}\n`)

const failure = () => out({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'socket closed' } })
let errors = process.env.FAKE_PI_ERRORS ?? null

let buffer = ''
process.stdin.setEncoding('utf8').on('data', chunk => {
  buffer += chunk
  for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
    const command = JSON.parse(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    out({ type: 'response', id: command.id, success: true, data: {} })
    if (command.type !== 'prompt') continue
    say('user', command.message)
    out({ type: 'tool_execution_start', toolName: 'read' })
    if (errors) failure()
    if (errors === 'once') {
      errors = null
      out({ type: 'agent_settled' })
      continue
    }
    const busy = process.env.FAKE_PI_BUSY ? setInterval(() => out({ type: 'message_update' }), 200) : null
    setTimeout(() => {
      clearInterval(busy)
      out({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } })
      out({ type: 'tool_execution_end', toolName: 'read' })
      say('assistant', `Fake worker (${args.includes('--continue') ? 'continued' : 'new'}) did it.`)
      out({ type: 'agent_settled' })
    }, Number(process.env.FAKE_PI_DELAY) || 300)
  }
})
process.stdin.on('end', () => process.exit(0))
