// The user's request, kept word for word by code before any model sees it, until `enki task new` makes the task folder for it.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { enkiHome } from './state.mjs'

const pendingPath = projectId => join(enkiHome(), 'pending', `${projectId}.md`)

export function savePendingRequest(projectId, text) {
  const path = pendingPath(projectId)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `# Request\n\n${text.trim()}\n`)
}

/** Moves the pending request into the task folder as request.md. Returns whether there was one. */
export function takePendingRequest(projectId, taskDir) {
  const path = pendingPath(projectId)
  if (!existsSync(path)) return false
  const target = join(taskDir, 'request.md')
  if (existsSync(target)) return false
  renameSync(path, target)
  return true
}
