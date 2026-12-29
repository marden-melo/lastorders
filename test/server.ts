// A server that stops in the way its first argument says.
import { spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo, Socket } from 'node:net'

const [mode = '', value = '0'] = process.argv.slice(2)
const ms = Number(value)
let leaving = false
let visits = 0
const old = new Set<Socket>()

const server = http.createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url!, 'http://localhost')
  if (pathname === '/slow') {
    if (leaving && mode === 'refuse-on-open') {
      return void response.writeHead(503, { Connection: 'close' }).end()
    }
    if (leaving && mode === 'say-close') response.setHeader('Connection', 'close')
    return void setTimeout(() => response.end('slow'), Number(searchParams.get('ms') ?? 600))
  }
  if (pathname === '/slow-at-first') {
    return void setTimeout(() => response.end('ok'), visits++ < 2 ? 1000 : 0)
  }
  if (pathname === '/slower-once') {
    return void setTimeout(() => response.end('ok'), visits++ === 1 ? 2500 : 800)
  }
  if (pathname === '/no-length') {
    // As the servers that only speak HTTP/1.0: the end of the connection is the end of the answer.
    response.useChunkedEncodingByDefault = false
    response.setHeader('Connection', 'close')
    const more = searchParams.has('changes') ? visits++ : Number(searchParams.get('more') ?? 0)
    response.write('half'.padEnd(10 + more))
    return void setTimeout(() => response.end('the other half'), 600)
  }
  if (pathname === '/missing') return void response.writeHead(404).end()
  if (mode === 'broken') return void response.writeHead(500).end()
  if (mode === 'stream') return void response.write('and so on')
  if (mode === 'crash-on-request') process.exit(3)
  if (mode === 'late-pages' && (leaving || visits++ === 0)) {
    return void response.writeHead(404).end()
  }
  if (leaving && mode === 'refuse-politely') return void response.writeHead(503).end()
  if (leaving && mode === 'forget-the-pages') return void response.writeHead(404).end()
  if (leaving && mode === 'cut-open-connections' && old.has(request.socket)) {
    return void request.socket.destroy()
  }
  if (mode === 'no-keep-alive' || (leaving && mode === 'say-close')) {
    response.setHeader('Connection', 'close')
  }
  response.end('ok')
})
if (mode === 'one-at-a-time') {
  // As a server with a single thread, which waits for more requests on the connection it has.
  let current: Socket | undefined
  const line: Socket[] = []
  const listener = server.listeners('connection')[0] as (socket: Socket) => void
  const next = () => {
    current = line.shift()
    if (!current) return
    current.once('close', next)
    listener.call(server, current)
  }
  server.removeAllListeners('connection')
  server.on('connection', (socket) => {
    line.push(socket)
    if (!current) next()
  })
}
if (mode === 'cut-open-connections') server.on('connection', (socket) => leaving || old.add(socket))

/** Waits for the requests in progress, as server.close() does, then ends. */
const close = () => server.close(() => process.exit(0))
/** Waits for the idle connections too. */
const closeOnlyThePort = () => net.Server.prototype.close.call(server, () => process.exit(0))

const onSignal: Record<string, () => void> = {
  close,
  'exit-now': () => process.exit(0),
  drain: () => setTimeout(close, ms),
  // As Fastify does.
  'refuse-on-open': close,
  'drain-then-cut': () => setTimeout(() => process.exit(0), ms),
  // As NestJS, Puma and Uvicorn do.
  'close-then-signal-again': () =>
    server.close(() => {
      process.removeAllListeners('SIGTERM')
      process.kill(process.pid, 'SIGTERM')
    }),
  'say-close': () => setTimeout(close, ms),
  'no-keep-alive': () => setTimeout(close, ms),
  'forget-the-pages': () => setTimeout(close, ms),
  'late-pages': () => setTimeout(close, ms),
  'refuse-politely': () => setTimeout(close, ms),
  'cut-open-connections': () => setTimeout(close, ms),
  ignore: () => {},
  'wait-for-idle': closeOnlyThePort,
  // Slow to end, and not because of any connection.
  'finish-a-job': () => {
    server.close()
    setTimeout(() => process.exit(0), ms)
  },
  'forget-a-timer': () => {
    setInterval(() => {}, 1000)
    server.close()
  },
}
const handler = onSignal[mode]
if (handler) {
  process.on('SIGTERM', () => {
    leaving = true
    handler()
  })
}
if (mode === 'only-sigint') process.on('SIGINT', () => setTimeout(close, ms))

switch (mode) {
  case 'crash':
    console.error('no database here')
    process.exit(4)
    break
  case 'silent':
    setInterval(() => {}, 1000)
    break
  case 'not-http':
    net.createServer((socket) => socket.end('hello\n')).listen(0, '127.0.0.1')
    break
  case 'two-ports':
    http.createServer((_, response) => response.end('metrics')).listen(0, '127.0.0.1')
    server.listen(0, '127.0.0.1')
    break
  case 'two-addresses': {
    // As Fastify does with localhost: the second address is closed without waiting.
    const [first, second] = await lookup('localhost', { all: true })
    server.listen(0, first!.address, () => {
      const { port } = server.address() as AddressInfo
      if (second)
        http
          .createServer(server.listeners('request')[0] as http.RequestListener)
          .listen(port, second.address)
    })
    process.on('SIGTERM', close)
    break
  }
  case 'go-to-the-background':
    spawn(process.execPath, [import.meta.filename, 'none'], { detached: true, stdio: 'ignore' })
    setTimeout(() => process.exit(0), 1500)
    break
  case 'child-in-another-group':
    spawn(process.execPath, [import.meta.filename, 'ignore'], { detached: true, stdio: 'ignore' })
    process.on('SIGTERM', () => {})
    break
  default:
    server.listen(Number(process.env.TEST_PORT ?? 0), process.env.TEST_HOST ?? '127.0.0.1')
}
if (process.env.TEST_PID) console.log(`pid ${process.pid}`)
