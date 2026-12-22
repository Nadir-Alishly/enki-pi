// A pi extension tools.mjs loads in a pi of its own: once the MCP servers have answered, it writes down every tool there is and quits.
import { writeFileSync } from 'node:fs'

const wait = ms => new Promise(done => setTimeout(done, ms))

export default function (pi) {
  // Not awaited here: pi connects its MCP servers only after every session_start handler returns.
  pi.on('session_start', () => {
    setTimeout(async () => {
      await Promise.race([Promise.allSettled(pi.getPendingNamespaces().map(item => item.ready)), wait(10000)])
      const tools = pi.getAllTools().filter(tool => tool.exposure !== 'hidden')
      writeFileSync(process.env.ENKI_TOOLS_OUT, JSON.stringify(tools.map(({ name, description, namespace, sourceInfo }) => ({ name, description, server: namespace?.aliases?.[0] ?? namespace?.name, source: sourceInfo?.source }))))
      process.exit(0)
    }, 500)
  })
}
