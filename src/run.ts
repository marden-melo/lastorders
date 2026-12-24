import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { readSignal } from './container.ts'
import { NotTested } from './errors.ts'
import { isPortTaken, resolveUrl, waitForServer } from './find.ts'
import { hasNoHandler, isRunning, readStatus } from './processes.ts'
import { Server } from './server.ts'
import type { Exit } from './server.ts'
import { Connection, getOnce } from './traffic.ts'
import type { Result, Target } from './traffic.ts'

const CONNECTIONS = 5
const REQUEST_EVERY_MS = 100
/** A faster page can't be caught halfway for sure. */
export const SLOW_ENOUGH_MS = 200

export interface Options {
  command: string[]
  url: URL | undefined
  slow: string | undefined
  signal: NodeJS.Signals | undefined
  windowMs: number
  graceMs: number
  startTimeoutMs: number
  logs: boolean
}

export interface ProcessName {
  pid: number
  command: string
}

/** What was seen. All times are in milliseconds after the signal. */
export interface Observation {
  command: string
  url: string
  signal: NodeJS.Signals
  windowMs: number
  graceMs: number
  container: boolean
  /** Requests that were halfway when the signal went out. */
  inProgress: Result[]
  slowPage: { path: string; takesMs: number }
  /** Requests sent after the signal on connections that were already open. */
  reused: Result[]
  connections: { open: number; closedByServer: number }
  /** Requests sent after the signal on new connections. */
  fresh: Result[]
  /** What received the signal. */
  root: ProcessName
  /** What has the port, if it is another process. */
  server: ProcessName | undefined
  serverLeftRunning: boolean
  /** Proof that nothing in the server handles the signal. Only Linux tells. */
  noHandler: boolean
  /** Whether the server was still running well after the first request was lost. */
  runningAfterFirstLoss: boolean | undefined
  /** Undefined if it had to be killed. */
  exit: Exit | undefined
  /** When it had to be killed: what it was doing. */
  atTheEnd: { answering: boolean; waitingForIdleConnections: boolean } | undefined
}

export async function observe(
  options: Options,
  onStart: (server: Server) => void,
): Promise<Observation> {
  const place = options.url && (await resolveUrl(options.url))
  for (const target of place?.targets ?? []) {
    if (await isPortTaken(target)) {
      throw new NotTested(
        `Something else is already using port ${target.port}. Stop it first, or the requests ` +
          'would go to it.',
      )
    }
  }
  const server = await Server.start(options.command, options.logs)
  onStart(server)
  const connections = Array.from({ length: CONNECTIONS }, () => new Connection())
  try {
    const target = await waitForServer(server, place, options.startTimeoutMs)
    return await stopWithTraffic(server, target, place?.path ?? '/', connections, options)
  } finally {
    for (const connection of connections) connection.close()
    await server.stop()
  }
}

async function stopWithTraffic(
  server: Server,
  target: Target,
  path: string,
  connections: Connection[],
  options: Options,
): Promise<Observation> {
  const { windowMs, graceMs } = options
  const signal = options.signal ?? (await stopSignalOf(server))
  const slowPath = options.slow ?? path
  const takesMs = await measure(server, target, slowPath, options)

  await server.findMain(target.port)
  const { main } = server
  let noHandler = main !== undefined && hasNoHandler(readStatus(main.pid), signal)
  if (server.container) {
    const { status } = await server.container.firstProcess()
    noHandler = hasNoHandler(status, signal)
  }

  await Promise.all(connections.map((connection) => connection.get(target, path)))
  const pool = connections.filter((connection) => connection.idle)

  const halfway: Promise<Result>[] = []
  if (takesMs >= SLOW_ENOUGH_MS) {
    for (let i = 0; i < CONNECTIONS; i++) halfway.push(getOnce(target, slowPath))
    const lead = Math.min(takesMs / 2, 1000)
    // An answer to a later request shows that the server had time to read these ones.
    const later = slowPath === path ? undefined : getOnce(target, path)
    await Promise.all([sleep(lead), Promise.race([later, sleep(lead * 1.5)])])
  }
  if (server.exit) {
    throw new NotTested('The server ended before it was told to stop.', server.output)
  }

  const signalledAt = performance.now()
  server.send(signal)

  let runningAfterFirstLoss: boolean | undefined
  let lossSeen = false
  const watch = async (request: Promise<Result>) => {
    const result = await request
    if (result.outcome !== 'answered' && result.endedAt >= signalledAt && !lossSeen) {
      lossSeen = true
      // A process that is ending closes its port a little before it is gone.
      if (main) {
        await sleep(150)
        runningAfterFirstLoss = isRunning(main.pid) && !server.exit
      }
    }
    return result
  }
  const watchedHalfway = halfway.map(watch)
  const reused: Promise<Result>[] = []
  const fresh: Promise<Result>[] = []
  let turn = 0
  for (let next = REQUEST_EVERY_MS / 2; next < windowMs;) {
    await sleep(Math.max(signalledAt + next - performance.now(), 0))
    fresh.push(watch(getOnce(target, path)))
    const free = pool.filter((connection) => connection.idle)
    if (free.length) reused.push(watch(free[turn++ % free.length]!.get(target, path)))
    // A busy computer can be late. The requests it missed are not sent all at once.
    next = Math.max(next + REQUEST_EVERY_MS, performance.now() - signalledAt)
  }
  const closedByServer = pool.filter((connection) => connection.closedByServer).length

  const waitForExit = async (ms: number) => {
    const timer = new AbortController()
    const late = sleep(Math.max(ms, 0), undefined, { signal: timer.signal }).catch(() => undefined)
    const exit = await Promise.race([server.exited, late])
    timer.abort()
    return exit ?? undefined
  }
  const exit = await waitForExit(signalledAt + graceMs - performance.now())
  let atTheEnd: Observation['atTheEnd']
  if (!exit) {
    const { outcome } = await getOnce(target, path, 1000)
    const idle = connections.filter((connection) => connection.idle)
    for (const connection of idle) connection.close()
    const waitingForIdleConnections = idle.length > 0 && (await waitForExit(1000)) !== undefined
    atTheEnd = { answering: outcome === 'answered', waitingForIdleConnections }
  }
  await server.stop()

  const relative = (result: Result): Result => ({
    ...result,
    startedAt: result.startedAt - signalledAt,
    endedAt: result.endedAt - signalledAt,
  })
  const collect = async (requests: Promise<Result>[]) => (await Promise.all(requests)).map(relative)
  const root = { pid: server.pid, command: options.command.join(' ') }
  return {
    command: root.command,
    url: `http://${target.host}${path}`,
    signal,
    windowMs,
    graceMs,
    container: server.container !== undefined,
    inProgress: (await collect(watchedHalfway)).filter(({ endedAt }) => endedAt >= 0),
    slowPage: { path: slowPath, takesMs },
    reused: await collect(reused),
    connections: { open: pool.length, closedByServer },
    fresh: await collect(fresh),
    root,
    server: main && main.pid !== root.pid ? { pid: main.pid, command: main.command } : undefined,
    serverLeftRunning: server.leftRunning,
    noHandler,
    runningAfterFirstLoss,
    exit: exit && { ...exit, at: exit.at - signalledAt },
    atTheEnd,
  }
}

async function stopSignalOf(server: Server): Promise<NodeJS.Signals> {
  const name = (await server.container?.stopSignal()) || 'SIGTERM'
  const signal = readSignal(name)
  if (!signal) {
    throw new NotTested(`This image stops with ${name}, which Node.js can't send. Use --signal.`)
  }
  return signal
}

/** How long the page takes. The second time, because the first one can include a slow start. */
async function measure(
  server: Server,
  target: Target,
  path: string,
  { slow, startTimeoutMs }: Options,
): Promise<number> {
  let takes = 0
  for (let i = 0; i < 2; i++) {
    const { outcome, status, startedAt, endedAt } = await getOnce(target, path, startTimeoutMs)
    takes = endedAt - startedAt
    if (slow !== undefined && status !== undefined && status >= 400) {
      throw new NotTested(`The page in --slow, ${path}, answered ${status}.`, server.output)
    }
    if (outcome !== 'answered') {
      const problem =
        status !== undefined && status >= 500 ? `answered ${status}` : 'did not answer'
      throw new NotTested(`${path} ${problem} before the server was told to stop.`, server.output)
    }
    if (takes > 5000) break
  }
  return takes
}
