import { lookup } from 'node:dns/promises'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { NotTested, UsageError } from './errors.ts'
import type { Server } from './server.ts'
import { getOnce } from './traffic.ts'
import type { Target } from './traffic.ts'

const EVERY_MS = 100

/** Where to send the requests. */
export interface Place {
  targets: Target[]
  path: string
}

export function readUrl(text: string): URL {
  const address = /^:?\d+$/.test(text) ? `localhost:${text.replace(':', '')}` : text
  const url = URL.parse(/^[a-z]+:\/\//i.test(address) ? address : `http://${address}`)
  if (!url)
    throw new UsageError(`--url needs an address such as http://localhost:3000, not ${text}`)
  if (url.protocol !== 'http:') {
    throw new UsageError(`lastorders only speaks http://, and --url is ${url.protocol}//`)
  }
  return url
}

/** The server runs here, so a URL that leads to another computer can only be a mistake. */
export async function resolveUrl(url: URL): Promise<Place> {
  const name = url.hostname.replace(/^\[|\]$/g, '')
  const found = await lookup(name, { all: true }).catch(() => {
    throw new NotTested(`The name ${name} in --url was not found.`)
  })
  const here = Object.values(networkInterfaces()).flatMap((list) => list!.map((i) => i.address))
  const addresses = found.map(({ address }) => address)
  if (!addresses.every((address) => /^127\.|^::1$/.test(address) || here.includes(address))) {
    throw new NotTested(
      `${name} is not this computer. lastorders starts the server here and sends requests ` +
        'only to it, so --url has to be a local address such as http://localhost:3000.',
    )
  }
  const port = Number(url.port || 80)
  return {
    targets: addresses.map((address) => ({ address, port, host: url.host })),
    path: url.pathname + url.search,
  }
}

export async function isPortTaken({ address, port }: Target): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: address, port })
    socket.once('connect', () => resolve(true)).once('error', () => resolve(false))
    socket.once('connect', () => socket.destroy())
  })
}

/** Waits for the server to answer, and finds its port if no URL was given. */
export async function waitForServer(
  server: Server,
  place: Place | undefined,
  timeout: number,
): Promise<Target> {
  const path = place?.path ?? '/'
  const deadline = performance.now() + timeout
  const seen = { ports: [] as number[], answer: '' }

  const ask = async (targets: Target[]) => {
    const results = await Promise.all(
      targets.map(async (target) => {
        const wait = Math.max(deadline - performance.now(), 1000)
        return { target, ...(await getOnce(target, path, wait)) }
      }),
    )
    for (const { target, outcome, status } of results) {
      if (outcome === 'error') seen.answer = `Port ${target.port} answers ${status} at ${path}.`
      if (outcome === 'cut') seen.answer = `The answer at ${path} never ends. It may be a stream.`
    }
    return results.filter(({ outcome }) => outcome === 'answered')
  }

  while (performance.now() < deadline) {
    if (server.exit) throw endedEarly(server)
    let answers = await ask(place?.targets ?? (await openTargets(server, seen.ports)))
    if (answers.length && !place) {
      // Another port, such as one for metrics, can open right after the first.
      await sleep(3 * EVERY_MS)
      answers = await ask(await openTargets(server, seen.ports))
      const ports = new Set(answers.map(({ target }) => target.port))
      const pages = answers.filter(({ status }) => status! < 400)
      if (ports.size > 1 && new Set(pages.map(({ target }) => target.port)).size === 1) {
        answers = pages
      } else if (ports.size > 1) {
        const list = [...ports].map((port) => `--url http://localhost:${port}`).join(' or ')
        throw new NotTested(`The server answers on more than one port. Choose one: ${list}`)
      }
    }
    if (answers[0]) return answers[0].target
    if (place && !seen.answer) await openTargets(server, seen.ports)
    await Promise.race([sleep(EVERY_MS), server.exited])
  }
  if (server.exit) throw endedEarly(server)
  throw new NotTested(neverAnswered(server, place, seen, timeout), server.output)
}

/** One address for each port that the command has open now. */
async function openTargets(server: Server, seenPorts: number[]): Promise<Target[]> {
  const open = server.container
    ? (await server.container.ports()).map((port) => ({ address: '*', port }))
    : await server.listeners()
  const ports = [...new Set(open.map(({ port }) => port))]
  seenPorts.push(...ports.filter((port) => !seenPorts.includes(port)))
  // Some servers listen on 127.0.0.1 and ::1 apart, and take good care only of the first one.
  const localhost = open.length > ports.length ? await lookup('localhost', { all: true }) : []
  return ports.map((port) => {
    const addresses = open.filter((item) => item.port === port).map(({ address }) => address)
    const usual = localhost.find(({ address }) => addresses.includes(address))
    const address = addresses.includes('*') ? '127.0.0.1' : (usual?.address ?? addresses[0]!)
    return { address, port, host: `localhost:${port}` }
  })
}

function endedEarly(server: Server): NotTested {
  const { code, signal } = server.exit!
  const how = signal ? `by ${signal}` : `with exit code ${code}`
  const hint = server.leftRunning || code === 0 ? ' It has to stay in the foreground.' : ''
  return new NotTested(`The command ended ${how} before the server answered.${hint}`, server.output)
}

function neverAnswered(
  server: Server,
  place: Place | undefined,
  { ports, answer }: { ports: number[]; answer: string },
  timeout: number,
): string {
  const time = `within ${timeout / 1000} s`
  if (answer) return `The server was not ready ${time}. ${answer} Choose another page with --url.`
  if (place) {
    const [{ host } = { host: '' }] = place.targets
    const open = ports.length ? ` The command opened port ${ports.join(', ')}.` : ''
    return `Nothing answered at http://${host}${place.path} ${time}.${open}`
  }
  if (ports.length) return `Port ${ports.join(', ')} opened, but gave no HTTP answer ${time}.`
  if (server.container) {
    return `The container published no port ${time}. Add -p, as in docker run -p 3000:3000.`
  }
  return `The command opened no port ${time}. If the server is somewhere else, say where with --url.`
}
