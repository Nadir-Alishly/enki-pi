// Token use and what it cost. pi prices each response itself (the model's own rates). A provider that bills a plan (claude-bridge)
// records 0, so those responses are priced here at the rates pi lists for the same model id: `prices.json`, written by the extension.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { enkiHome } from '../src/state.mjs'

let prices = { path: null, mtime: 0, table: {} }

/** `{ 'provider/id': { input, output, cacheRead, cacheWrite } }`, dollars per million tokens. */
function priceTable() {
  const path = join(enkiHome(), 'prices.json')
  const mtime = existsSync(path) ? statSync(path).mtimeMs : 0
  if (prices.path !== path || prices.mtime !== mtime) {
    let table = {}
    try {
      table = mtime ? JSON.parse(readFileSync(path, 'utf8')) : {}
    } catch {}
    prices = { path, mtime, table }
  }
  return prices.table
}

/** The rates for `provider/id`, or for the same id under another provider. */
function ratesOf(model) {
  const table = priceTable()
  if (table[model]) return table[model]
  const id = model?.slice(model.indexOf('/') + 1)
  const key = id && Object.keys(table).find(name => name.endsWith(`/${id}`))
  return key ? table[key] : null
}
export const emptyUsage = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0, unpriced: 0 })

/** Adds b into a. */
export function addUsage(a, b) {
  for (const key of Object.keys(a)) a[key] += b?.[key] ?? 0
  return a
}

/** Usage from summed message rows: `{ fresh, write5m, write1h, read, output, cost }`. */
export function usageOf(rows) {
  const usage = emptyUsage()
  for (const row of rows) {
    usage.input += row.fresh ?? 0
    usage.cacheWrite += (row.write5m ?? 0) + (row.write1h ?? 0)
    usage.cacheRead += row.read ?? 0
    usage.output += row.output ?? 0
    const spent = (row.fresh ?? 0) + (row.write5m ?? 0) + (row.write1h ?? 0) + (row.read ?? 0) + (row.output ?? 0)
    const rates = !row.cost && spent ? ratesOf(row.model) : null
    if (rates) usage.cost += ((row.fresh ?? 0) * rates.input + ((row.write5m ?? 0) + (row.write1h ?? 0)) * rates.cacheWrite + (row.read ?? 0) * rates.cacheRead + (row.output ?? 0) * rates.output) / 1e6
    else if (spent && !row.cost) usage.unpriced += spent
    else usage.cost += row.cost ?? 0
  }
  return usage
}
