// The only way out of a task's network: an HTTP proxy that tunnels to the hosts in ENKI_ALLOW and refuses the rest.
import { createServer, request } from 'node:http'
import { connect } from 'node:net'

const allowed = (process.env.ENKI_ALLOW ?? '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean)
const permits = host => allowed.some(rule => (rule.startsWith('*.') ? host.endsWith(rule.slice(1)) : host === rule))
const deny = (host, port) => console.error(`denied ${host}:${port}`)

const server = createServer((req, res) => {
  let url
  try {
    url = new URL(req.url)
  } catch {
    res.writeHead(400).end('Proxy requests only.')
    return
  }
  if (!permits(url.hostname.toLowerCase())) {
    deny(url.hostname, url.port)
    res.writeHead(403).end(`enki sandbox: ${url.hostname} is not allowed. Add it to sandbox.allow in .enki-pi/config.json.\n`)
    return
  }
  const upstream = request({ host: url.hostname, port: url.port || 80, path: url.pathname + url.search, method: req.method, headers: req.headers }, answer => {
    res.writeHead(answer.statusCode, answer.headers)
    answer.pipe(res)
  })
  upstream.on('error', () => res.writeHead(502).end())
  req.pipe(upstream)
})

server.on('connect', (req, socket, head) => {
  const [host, port] = req.url.split(':')
  if (!permits(host.toLowerCase())) {
    deny(host, port)
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  const upstream = connect(Number(port) || 443, host, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
  socket.on('error', () => upstream.destroy())
})

server.listen(Number(process.env.ENKI_PROXY_PORT) || 3128, process.env.ENKI_PROXY_HOST || '0.0.0.0')
