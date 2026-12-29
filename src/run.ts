import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { readSignal } from './container.ts'
import { NotTested } from './errors.ts'
import { endedEarly, isPortTaken, resolveUrl, waitForServer } from './find.ts'
import type { Where } from './find.ts'
import type { ProcessName } from './processes.ts'
import { Server } from './server.ts'
import type { Exit } from './server.ts'
import { BusyClient, comparedWith, Connection, getOnce, sizeOf } from './traffic.ts'
import type { Result, Target } from './traffic.ts'

const CONNECTIONS = 5
const REQUEST_EVERY_MS = 100
/** Connections of `--busy`. */
export const BUSY = 2
/** A faster page can't be caught halfway for sure. */
export const SLOW_ENOUGH_MS = 200

export interface Options {
  command: string[]
  url: Where
  slow: string | undefined
  busy: boolean
  signal: NodeJS.Signals | undefined
  windowMs: number
  graceMs: number
  startTimeoutMs: number
  logs: boolean
}

/** What was seen. All times are in milliseconds after the signal. */
export interface Observation {
  command: string
  url: string
  /** Of the answers at that URL. */
  status: number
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
  /**
   * Requests on connections that are never idle for long: each answer is followed by the next
   * request, until the server closes them. Undefined without `--busy`.
   */
  busy: { requests: Result[]; closedByServer: number } | undefined
  /** Requests sent after the signal on new connections. */
  fresh: Result[]
  /** What received the signal. */
  root: ProcessName
  /** What has the port, if it is another process. */
  server: ProcessName | undefined
  serverLeftRunning: boolean
  /** Undefined if it had to be killed. */
  exit: Exit | undefined
  /** Some answers do not say how long they are, and nothing showed if they were cut. */
  sizeUnknown: boolean
  /** When it had to be killed. */
  atTheEnd:
    | {
        /** Still taking new connections. */
        listening: boolean
        /** How long it took to end once its idle connections were closed, if it did. */
        endedAfterIdleMs: number | undefined
        /** The same for the ones that were still busy. */
        endedAfterBusyMs: number | undefined
        ignoresSignal: boolean
      }
    | undefined
}

export async function observe(
  options: Options,
  onStart: (server: Server) => void,
  onWait: (ms: number) => void,
): Promise<Observation> {
  const place = await resolveUrl(options.url)
  for (const target of place.targets ?? []) {
    if (await isPortTaken(target)) {
      throw new NotTested(
        `Something else is already using port ${target.port}. Stop it first, or the requests ` +
          'would go to it.',
      )
    }
  }
  const server = new Server(options.command, options.logs)
  onStart(server)
  const connections = Array.from({ length: CONNECTIONS }, () => new Connection())
  const clients = Array.from({ length: options.busy ? BUSY : 0 }, () => new BusyClient())
  try {
    await server.started
    const { target, status } = await waitForServer(server, place, options.startTimeoutMs)
    server.ready = true
    const all = { connections, clients }
    return await stopWithTraffic(server, target, status, place.path, all, options, onWait)
  } finally {
    for (const client of clients) client.close()
    for (const connection of connections) connection.close()
    await server.stop()
  }
}

async function stopWithTraffic(
  server: Server,
  target: Target,
  firstStatus: number,
  path: string,
  { connections, clients }: { connections: Connection[]; clients: BusyClient[] },
  options: Options,
  onWait: (ms: number) => void,
): Promise<Observation> {
  const { windowMs, graceMs } = options
  const signal = options.signal ?? (await stopSignalOf(server))
  const slowPath = options.slow ?? path
  const { takesMs, slowSize } = await measure(server, target, slowPath, options)
  if (options.slow !== undefined && takesMs < SLOW_ENOUGH_MS) {
    throw new NotTested(
      `${slowPath} answers in ${Math.ceil(takesMs)} ms, and --slow needs a page that takes at ` +
        `least ${SLOW_ENOUGH_MS} ms. Choose another one, or leave --slow out.`,
    )
  }

  await server.findMain(target.port)
  const { main } = server
  const inside = await server.container?.processes(target.port)

  const opened = await openAll(connections, target, path, options.startTimeoutMs)
  // The first answer can be a 404 of a server that was still starting.
  const status = opened.find((item) => item.status! < 400)?.status ?? firstStatus
  const pool = connections.filter((connection) => connection.idle)

  const halfway: Promise<Result>[] = []
  if (takesMs >= SLOW_ENOUGH_MS) {
    for (let i = 0; i < CONNECTIONS; i++) halfway.push(getOnce(target, slowPath))
    for (const client of clients) client.start(target, slowPath)
    const lead = Math.min(takesMs / 2, 1000)
    // An answer to a later request shows that the server had time to read these ones.
    const later = slowPath === path ? undefined : getOnce(target, path)
    await Promise.all([sleep(lead), Promise.race([later, sleep(lead * 1.5)])])
  }
  if (server.exit) {
    throw endedEarly(server, 'before it was told to stop')
  }

  const signalledAt = performance.now()
  server.send(signal)

  const reused: Promise<Result>[] = []
  const fresh: Promise<Result>[] = []
  let turn = 0
  for (let next = REQUEST_EVERY_MS / 2; next < windowMs;) {
    await sleep(Math.max(signalledAt + next - performance.now(), 0))
    fresh.push(getOnce(target, path))
    const free = pool.filter((connection) => connection.idle)
    if (free.length) reused.push(free[turn++ % free.length]!.get(target, path))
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
  const timeLeft = () => signalledAt + graceMs - performance.now()
  // Most servers end soon after the last request, and then there is nothing to tell.
  let exit = await waitForExit(Math.min(timeLeft(), 3000))
  if (!exit && timeLeft() > 0) {
    onWait(timeLeft())
    exit = await waitForExit(timeLeft())
  }
  let atTheEnd: Observation['atTheEnd']
  if (!exit) {
    const listening = await isPortTaken(target)
    const ignoresSignal = (await server.container?.ignores(signal)) ?? false
    const idle = connections.filter((connection) => connection.idle)
    let closedAt = performance.now()
    for (const connection of idle) connection.close()
    // If it still takes new connections, the idle ones are not what it is waiting for.
    const ended = !listening && idle.length > 0 ? await waitForExit(1000) : undefined
    const endedAfterIdleMs = ended && ended.at - closedAt
    let endedAfterBusyMs: number | undefined
    const busy = clients.filter((client) => client.open)
    if (!listening && !ended && busy.length > 0) {
      // The last requests get their answer first, or the server could still be working on them.
      const answered = Promise.all(busy.map((client) => client.finish()))
      await Promise.race([answered, sleep(takesMs * 2 + 1000)])
      closedAt = performance.now()
      for (const client of busy) client.close()
      const last = await waitForExit(1000)
      endedAfterBusyMs = last && last.at - closedAt
    }
    atTheEnd = { listening, endedAfterIdleMs, endedAfterBusyMs, ignoresSignal }
  }
  // Before the server is killed, because after that every connection is closed.
  const closedBusy = clients.filter((client) => client.closedByServer).length
  await server.stop()

  const relative = (result: Result): Result => ({
    ...result,
    startedAt: result.startedAt - signalledAt,
    endedAt: result.endedAt - signalledAt,
  })
  let sizeUnknown = false
  const collect = async (requests: Promise<Result>[], before: number, size?: number) => {
    const results = await Promise.all(requests)
    sizeUnknown ||=
      size === undefined &&
      results.some((item) => item.outcome === 'answered' && item.size !== undefined)
    return results.map((result) => relative(comparedWith(before, result, size)))
  }
  // The page in --slow has to work, or the test would have ended before.
  const slowStatus = options.slow === undefined ? status : 200
  const inProgress = (await collect(halfway, slowStatus, slowSize)).filter(
    ({ endedAt }) => endedAt >= 0,
  )
  if (options.slow !== undefined && !inProgress.length) {
    throw new NotTested(
      `${slowPath} took ${Math.ceil(takesMs)} ms at first, but the next answers came before the ` +
        'signal. Choose a page that always takes about the same time.',
    )
  }
  const busyResults = await Promise.all(clients.map((client) => client.finish()))
  const busyRequests = await collect(
    busyResults.flat().map((result) => Promise.resolve(result)),
    slowStatus,
    slowSize,
  )
  const size = sizeOf(opened)
  const reusedResults = await collect(reused, status, size)
  const freshResults = await collect(fresh, status, size)
  const command = options.command.join(' ')
  const root = inside?.first ?? { pid: server.pid, command }
  const serving = inside?.main ?? main
  return {
    command,
    status,
    url: `http://${target.host}${path}`,
    signal,
    windowMs,
    graceMs,
    container: server.container !== undefined,
    inProgress,
    slowPage: { path: slowPath, takesMs },
    reused: reusedResults,
    connections: { open: pool.length, closedByServer },
    busy: options.busy
      ? {
          requests: busyRequests.filter(({ endedAt }) => endedAt >= 0),
          closedByServer: closedBusy,
        }
      : undefined,
    fresh: freshResults,
    root,
    server:
      serving && serving.pid !== root.pid
        ? { pid: serving.pid, command: serving.command }
        : undefined,
    serverLeftRunning: server.leftRunning,
    exit: exit && { ...exit, at: exit.at - signalledAt },
    sizeUnknown,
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

/** Leaves every connection open and idle, as the ones of a load balancer. */
async function openAll(
  connections: Connection[],
  target: Target,
  path: string,
  timeout: number,
): Promise<Result[]> {
  let waiting = connections.length
  const all = connections.map(async (connection) => {
    const result = await connection.get(target, path)
    waiting--
    return result
  })
  const timer = new AbortController()
  const late = sleep(timeout, undefined, { signal: timer.signal }).catch(() => undefined)
  const results = await Promise.race([Promise.all(all), late])
  timer.abort()
  if (results) return results
  const answered = connections.length - waiting
  throw new NotTested(
    `The server answered ${answered} of ${connections.length} connections opened at the same ` +
      `time, and left the others waiting for ${timeout / 1000} s. It may take only one connection ` +
      'at a time, and a load balancer keeps several open. Start it with more threads or workers.',
  )
}

/**
 * How long the page takes. The shorter of two times, because the first one can include a slow start,
 * and either can be late on a busy computer. The signal has to go out before the page answers.
 * Also its size, if it was the same in both.
 */
async function measure(
  server: Server,
  target: Target,
  path: string,
  { slow, startTimeoutMs }: Options,
): Promise<{ takesMs: number; slowSize: number | undefined }> {
  let takes = Infinity
  const results: Result[] = []
  for (let i = 0; i < 2; i++) {
    const result = await getOnce(target, path, startTimeoutMs)
    const { outcome, status, startedAt, endedAt } = result
    results.push(result)
    takes = Math.min(takes, endedAt - startedAt)
    if (slow !== undefined && status !== undefined && status >= 400) {
      throw new NotTested(`The page in --slow, ${path}, answered ${status}. Use one that works.`)
    }
    if (outcome !== 'answered') {
      const problem =
        status !== undefined && status >= 500 ? `answered ${status}` : 'did not answer'
      throw new NotTested(`${path} ${problem} before the server was told to stop.`, server.output)
    }
    if (takes > 5000) break
  }
  return { takesMs: takes, slowSize: sizeOf(results) }
}
