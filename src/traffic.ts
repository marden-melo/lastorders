import http from 'node:http'
import { performance } from 'node:perf_hooks'
import { version } from './version.ts'

export interface Target {
  /** The address to connect to. */
  address: string
  port: number
  /** What goes in the Host header. */
  host: string
}

/**
 * - `refused`: the connection was not accepted.
 * - `closed`: the connection was closed before any answer.
 * - `cut`: the answer had started and did not reach its end.
 * - `error`: the server answered with a status of 500 or more, or of 400 or more when the page
 *   worked before the signal.
 */
export type Outcome = 'answered' | 'refused' | 'closed' | 'cut' | 'error'

export interface Result {
  outcome: Outcome
  status?: number
  startedAt: number
  endedAt: number
}

/** One connection that stays open between requests, as the ones of a load balancer do. */
export class Connection {
  readonly #agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  #lastOutcome: Outcome | 'waiting' | undefined

  constructor() {
    // Node.js would close it by itself, on the time that the server suggests. Many proxies don't.
    this.#agent.keepSocketAlive = () => true
  }

  /** Open and waiting for the next request. */
  get idle(): boolean {
    return Object.values(this.#agent.freeSockets).some((sockets) => sockets?.length)
  }

  /** Closed after an answer, with no request on it. No request is lost like this. */
  get closedByServer(): boolean {
    return this.#lastOutcome === 'answered' && !this.idle
  }

  get(target: Target, path: string): Promise<Result> {
    const startedAt = performance.now()
    this.#lastOutcome = 'waiting'
    return new Promise((resolve) => {
      const finish = (outcome: Outcome, status?: number) => {
        this.#lastOutcome = outcome
        resolve({
          outcome,
          startedAt,
          endedAt: performance.now(),
          ...(status === undefined ? {} : { status }),
        })
      }
      const request = http.get({
        agent: this.#agent,
        host: target.address,
        port: target.port,
        path,
        headers: { host: target.host, 'user-agent': `lastorders/${version}` },
      })
      request.on('response', (response) => {
        const status = response.statusCode!
        response.resume()
        response.on('error', () => finish('cut', status))
        // Later than the end, so that the connection is already back in the agent.
        response.on('close', () => {
          finish(!response.complete ? 'cut' : status >= 500 ? 'error' : 'answered', status)
        })
      })
      request.on('error', (error: NodeJS.ErrnoException) => {
        finish(error.code === 'ECONNREFUSED' ? 'refused' : 'closed')
      })
    })
  }

  close(): void {
    this.#agent.destroy()
  }
}

/**
 * A page that worked and answers 404 or 401 after the signal was lost too. Not 429: that is the
 * answer to too many requests, and these came from here.
 */
export function comparedWith(before: number, result: Result): Result {
  const { outcome, status = 0 } = result
  const broke = outcome === 'answered' && before < 400 && status >= 400 && status !== 429
  return broke ? { ...result, outcome: 'error' } : result
}

/** A request on a connection of its own. */
export async function getOnce(target: Target, path: string, timeout?: number): Promise<Result> {
  const connection = new Connection()
  const timer = timeout === undefined ? undefined : setTimeout(() => connection.close(), timeout)
  try {
    return await connection.get(target, path)
  } finally {
    clearTimeout(timer)
    connection.close()
  }
}
