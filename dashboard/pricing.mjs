// Token use and what it cost. pi prices each response itself (the model's own rates), so nothing here knows a price.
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
    usage.cost += row.cost ?? 0
  }
  return usage
}
