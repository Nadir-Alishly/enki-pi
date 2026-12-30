// The models the pages offer: whatever pi lists for this user, with the providers they have set up. Nothing is built in.
import { execFileSync } from 'node:child_process'
import { EFFORTS } from '../src/config.mjs'

const TTL_MS = 60000
let cache = null

const size = text => {
  const match = /^(\d+(?:\.\d+)?)([KM])$/i.exec(text ?? '')
  return match ? Math.round(Number(match[1]) * (match[2].toUpperCase() === 'M' ? 1e6 : 1e3)) : null
}

/** `pi --list-models`: provider, model, context, max-out, thinking, images, one model a line. */
function readModels() {
  const output = execFileSync(process.env.ENKI_PI_BIN || 'pi', ['--list-models'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
  return output
    .split('\n')
    .slice(1)
    .flatMap(line => {
      const [provider, model, context, , thinking] = line.trim().split(/\s+/)
      if (!provider || !model) return []
      return [{ id: `${provider}/${model}`, label: `${model} (${provider})`, description: provider, latest: true, window: size(context), efforts: thinking === 'yes' ? EFFORTS : ['off'], defaultEffort: null }]
    })
}

export function modelCatalog() {
  const bin = process.env.ENKI_PI_BIN || 'pi'
  if (cache?.bin === bin && Date.now() - cache.at < TTL_MS) return cache.value
  let value
  try {
    value = { source: 'pi', fetchedAt: new Date().toISOString(), models: readModels() }
  } catch {
    value = { source: 'none', fetchedAt: null, models: [] }
  }
  cache = { bin, at: Date.now(), value }
  return value
}
