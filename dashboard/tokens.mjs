// Token use per pi session, read from pi's own session files and cached in SQLite.
// A session is a folder of them (a worker's) or one file (the orchestrator's). Each response carries its tokens and what pi charged for them.
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { usageOf } from './pricing.mjs'

/** The session files a session name stands for: the folder's, or the file itself. */
function filesOf(session) {
  if (!session || !existsSync(session)) return []
  if (!statSync(session).isDirectory()) return [session]
  return readdirSync(session).filter(name => name.endsWith('.jsonl')).sort().map(name => join(session, name))
}

const SUMS = 'model, sum(fresh) AS fresh, sum(write5m) AS write5m, sum(write1h) AS write1h, sum(read) AS read, sum(output) AS output, sum(cost) AS cost'

export class TokenCache {
  constructor(path) {
    this.db = new DatabaseSync(path)
    // Version 3 is pi's session files: what Claude Code's transcripts left is of no use, and each row keeps the cost pi gave it.
    if (this.db.prepare('PRAGMA user_version').get().user_version < 3) {
      this.db.exec('DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS files; PRAGMA user_version = 3')
      this.db.exec(`
        CREATE TABLE files (path TEXT PRIMARY KEY, offset INTEGER NOT NULL);
        CREATE TABLE messages (
          session TEXT NOT NULL, id TEXT NOT NULL, day TEXT NOT NULL, at TEXT NOT NULL,
          model TEXT, spent INTEGER NOT NULL, context INTEGER NOT NULL,
          fresh INTEGER NOT NULL, write5m INTEGER NOT NULL, write1h INTEGER NOT NULL, read INTEGER NOT NULL, output INTEGER NOT NULL, cost REAL NOT NULL,
          PRIMARY KEY (session, id)
        );
        CREATE INDEX messages_session ON messages (session, at);
      `)
    }
  }

  update(session) {
    for (const path of filesOf(session)) this.updateFile(session, path)
  }

  /** Reads whatever the file gained since last time. Only complete lines are taken. */
  updateFile(session, path) {
    const size = statSync(path).size
    const row = this.db.prepare('SELECT offset FROM files WHERE path = ?').get(path)
    let offset = row?.offset ?? 0
    if (size < offset) offset = 0 // Rewritten: start over.
    if (size === offset) return
    const fd = openSync(path, 'r')
    const buffer = Buffer.alloc(size - offset)
    try {
      readSync(fd, buffer, 0, buffer.length, offset)
    } finally {
      closeSync(fd)
    }
    const text = buffer.toString('utf8')
    const end = text.lastIndexOf('\n')
    if (end === -1) return
    const upsert = this.db.prepare(`
      INSERT INTO messages (session, id, day, at, model, spent, context, fresh, write5m, write1h, read, output, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session, id) DO UPDATE SET spent = excluded.spent, context = excluded.context, model = excluded.model,
        fresh = excluded.fresh, write5m = excluded.write5m, write1h = excluded.write1h, read = excluded.read, output = excluded.output, cost = excluded.cost
    `)
    this.db.exec('BEGIN')
    try {
      for (const line of text.slice(0, end).split('\n')) {
        let entry
        try {
          entry = JSON.parse(line)
        } catch {
          continue
        }
        const message = entry.message
        const usage = message?.usage
        if (entry.type !== 'message' || message?.role !== 'assistant' || !usage || !entry.id || !entry.timestamp) continue
        const input = usage.input ?? 0
        const written = usage.cacheWrite ?? 0
        const read = usage.cacheRead ?? 0
        const output = usage.output ?? 0
        const hour = Math.min(written, usage.cacheWrite1h ?? 0)
        const day = new Date(entry.timestamp).toLocaleDateString('sv-SE')
        const model = message.model ? `${message.provider ? `${message.provider}/` : ''}${message.model}` : null
        upsert.run(session, `${path}#${entry.id}`, day, entry.timestamp, model, input + written + output, input + written + read, input, written - hour, hour, read, output, usage.cost?.total ?? 0)
      }
      this.db.prepare('INSERT INTO files (path, offset) VALUES (?, ?) ON CONFLICT (path) DO UPDATE SET offset = excluded.offset').run(path, offset + Buffer.byteLength(text.slice(0, end + 1)))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** The session's usage, and its latest context size and model. */
  session(session) {
    if (!session) return null
    this.update(session)
    const latest = this.db.prepare('SELECT context, model, at FROM messages WHERE session = ? ORDER BY at DESC LIMIT 1').get(session)
    if (!latest) return null
    const rows = this.db.prepare(`SELECT ${SUMS} FROM messages WHERE session = ? GROUP BY model`).all(session)
    return { usage: usageOf(rows), context: latest.context, model: latest.model, at: latest.at }
  }

  /** Usage per local day for a session. */
  daily(session) {
    if (!session) return []
    this.update(session)
    const rows = this.db.prepare(`SELECT day, ${SUMS} FROM messages WHERE session = ? GROUP BY day, model`).all(session)
    const days = Map.groupBy(rows, row => row.day)
    return [...days].map(([day, list]) => ({ day, usage: usageOf(list) }))
  }

  /** The transcript's size, so the server can tell when tokens changed without parsing. */
  size(session) {
    return filesOf(session).reduce((sum, path) => sum + statSync(path).size, 0)
  }

  close() {
    this.db.close()
  }
}
