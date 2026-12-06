// pi's own session files: JSONL, one entry per line, in the folder given with --session-dir.
// A worker's `session` is that folder; its transcript is the newest .jsonl in it (pi names files <time>_<id>.jsonl).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** The transcript in a session folder, or null while pi has not written one. */
export function transcriptPath(dir) {
  if (!dir || !existsSync(dir)) return null
  const files = readdirSync(dir, { recursive: true })
    .filter(name => String(name).endsWith('.jsonl'))
    .map(name => join(dir, String(name)))
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return files[0] ?? null
}

const entries = path =>
  readFileSync(path, 'utf8')
    .split('\n')
    .flatMap(line => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })

const messageOf = entry => (entry.type === 'message' ? entry.message : null)
const textOf = content => (typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter(block => block.type === 'text' && block.text?.trim()).map(block => block.text) : [])

// A user message that carries text is a prompt: tool results have their own role.
const isPrompt = message => message?.role === 'user' && textOf(message.content).length > 0

/** The text of a session's reply to its latest prompt: the last assistant message that said something. Null when it has none yet. */
export function lastReply(dir) {
  const path = transcriptPath(dir)
  if (!path) return null
  let reply = null
  for (const entry of entries(path)) {
    const message = messageOf(entry)
    if (isPrompt(message)) reply = null
    else if (message?.role === 'assistant') {
      const texts = textOf(message.content).map(text => text.trim())
      if (texts.length > 0) reply = texts.join('\n\n')
    }
  }
  return reply
}

/** Whether any prompt in a session's transcript contains this text. No transcript means no prompt yet. */
export function hasPrompt(dir, text) {
  const path = transcriptPath(dir)
  if (!path) return false
  return entries(path).some(entry => {
    const message = messageOf(entry)
    return isPrompt(message) && textOf(message.content).some(part => part.includes(text))
  })
}
