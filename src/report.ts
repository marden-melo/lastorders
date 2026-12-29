import type { ProcessName } from './processes.ts'
import { BUSY, SLOW_ENOUGH_MS } from './run.ts'
import type { Observation } from './run.ts'
import type { Outcome, Result } from './traffic.ts'
import { version } from './version.ts'

export interface Count {
  sent: number
  answered: number
  lost: number
  /** How the lost ones were lost. */
  how: Partial<Record<Outcome, number>>
  /** Milliseconds after the signal. */
  firstLostAtMs: number | null
}

export interface Finding {
  id:
    | 'server-left-running'
    | 'signal-sent-to-another-process'
    | 'killed-at-grace-period'
    | 'ended-at-once'
    | 'in-progress-cut'
    | 'new-requests-lost'
    | 'reused-connections-cut'
    | 'busy-connections-cut'
  title: string
  detail: string
  fix: string
}

/** What `--json` prints. */
export interface Report {
  lastorders: string
  ok: boolean
  command: string
  url: string
  /** Of the answers at that URL before the signal. */
  status: number
  signal: string
  windowMs: number
  graceMs: number
  requests: {
    /** `notObserved` says why there is nothing to count. */
    inProgress: Count & { notObserved: string | null }
    reusedConnections: Count & { notObserved: string | null; closedByServer: number }
    newConnections: Count & { notObserved: string | null }
    /** Only with `--busy`. */
    busyConnections: (Count & { closedByServer: number }) | null
  }
  process: {
    pid: number
    /** The process with the port, when the command started it through another one. */
    server: ProcessName | null
    serverLeftRunning: boolean
    stoppedByItself: boolean
    afterMs: number | null
    exitCode: number | null
    exitSignal: string | null
  }
  findings: Finding[]
  notes: string[]
}

export const seconds = (ms: number) =>
  ms < 1000 ? `${Math.max(Math.round(ms), 1)} ms` : `${(ms / 1000).toFixed(1)} s`

function count(results: Result[]): Count {
  const lost = results.filter(({ outcome }) => outcome !== 'answered')
  const how: Count['how'] = {}
  for (const { outcome } of lost) how[outcome] = (how[outcome] ?? 0) + 1
  return {
    sent: results.length,
    answered: results.length - lost.length,
    lost: lost.length,
    how,
    firstLostAtMs: lost.length ? Math.round(Math.min(...lost.map((item) => item.endedAt))) : null,
  }
}

export function makeReport(seen: Observation): Report {
  const { exit, slowPage, connections, windowMs } = seen
  const inProgress = count(seen.inProgress)
  const reused = count(seen.reused)
  const fresh = count(seen.fresh)
  const busy = count(seen.busy?.requests ?? [])
  const noWindow = windowMs === 0 ? 'the traffic had already stopped (--window 0)' : null
  const findings = findCauses(seen, inProgress, reused, fresh, busy)
  return {
    lastorders: version,
    ok: findings.length === 0,
    command: seen.command,
    url: seen.url,
    status: seen.status,
    signal: seen.signal,
    windowMs,
    graceMs: seen.graceMs,
    requests: {
      inProgress: { ...inProgress, notObserved: inProgress.sent ? null : whyNotCaught(slowPage) },
      reusedConnections: {
        ...reused,
        notObserved:
          noWindow ??
          (connections.open ? null : 'the server closes the connection after each answer'),
        closedByServer: connections.closedByServer,
      },
      newConnections: { ...fresh, notObserved: noWindow },
      busyConnections: seen.busy ? { ...busy, closedByServer: seen.busy.closedByServer } : null,
    },
    process: {
      pid: seen.root.pid,
      server: seen.server ?? null,
      serverLeftRunning: seen.serverLeftRunning,
      stoppedByItself: exit !== undefined,
      afterMs: exit ? Math.round(exit.at) : null,
      exitCode: exit?.code ?? null,
      exitSignal: exit?.signal ?? null,
    },
    findings,
    notes: [
      ...(seen.sizeUnknown
        ? ['some answers do not say how long they are, so one that was cut can look complete.']
        : []),
      ...takeNotes(seen, findings),
    ],
  }
}

function whyNotCaught({ path, takesMs }: Observation['slowPage']): string {
  if (takesMs >= SLOW_ENOUGH_MS) return `${path} answered before the signal this time`
  return `${path} answers in ${Math.ceil(takesMs)} ms, too fast to be caught halfway`
}

const plural = (count: number) => (count === 1 ? '1 request' : `${count} requests`)
export const shorten = (text: string) => {
  const command = text.replace(/^\S*\//, '').replace(/\s+/g, ' ')
  return command.length > 60 ? `${command.slice(0, 57)}...` : command
}
const nameOf = ({ command, pid }: ProcessName) => `${shorten(command)} (pid ${pid})`

const startDirectly = ({ command }: ProcessName) =>
  `start the server directly: ${shorten(command)}. In a shell or npm script, exec before that ` +
  'command can be enough.'

/** The whole advice, for a server that does nothing about the signal or too little. */
const leaveInOrder = ({ signal, windowMs }: Observation) =>
  `handle ${signal}. ${windowMs ? 'Keep answering for a few seconds, then stop' : 'Stop'} ` +
  'accepting connections, wait for the open requests and exit.'

function findCauses(
  seen: Observation,
  inProgress: Count,
  reused: Count,
  fresh: Count,
  busy: Count,
): Finding[] {
  const { signal, exit, root, server, container } = seen
  if (!exit) return [stuck(seen)]
  if (seen.serverLeftRunning && server) {
    return [
      {
        id: 'server-left-running',
        title: 'The command ended, and the server was still running.',
        detail:
          `The signal went to ${nameOf(root)}, which ended after ${seconds(exit.at)}. ` +
          `The server is ${nameOf(server)}. In a container, everything left is ` +
          'killed at that moment, so lastorders did the same.',
        fix: startDirectly(server),
      },
    ]
  }
  const lost = inProgress.lost + reused.lost + fresh.lost + busy.lost
  if (!lost) return []
  if (container && server) {
    return [
      {
        id: 'signal-sent-to-another-process',
        title: `${signal} went to ${nameOf(root)}, not to the server.`,
        detail:
          `The server is ${nameOf(server)}. From outside there is no way to see if the signal ` +
          `reached it. The container ended after ${seconds(exit.at)}, and that kills whatever ` +
          'is still running in it.',
        fix: startDirectly(server),
      },
    ]
  }

  const all = allOf(seen)
  if (!all.some(({ outcome }) => outcome === 'answered') && !ranAfterFirstLoss(seen)) {
    const halfway = inProgress.lost + busy.lost
    const cut = halfway ? ` It left ${plural(halfway)} in progress unanswered.` : ''
    const guess = fresh.lost
      ? ` How long requests go on arriving depends on your load balancer. The ${seen.windowMs / 1000} s of this test are a guess. Set yours with --window.`
      : ''
    return [
      {
        id: 'ended-at-once',
        title: `The server ended ${seconds(exit.at)} after ${signal}.`,
        detail: `It answered nothing after the signal.${cut}${guess}`,
        fix: leaveInOrder(seen),
      },
    ]
  }
  const findings: Finding[] = []
  // The traffic was over, so these had been accepted and were still waiting for their answer.
  const late = [reused, fresh].filter((item) => item.lost && item.firstLostAtMs! >= seen.windowMs)
  const cut = late.reduce((sum, item) => sum + item.lost, inProgress.lost)
  if (cut) {
    const first = Math.min(...[inProgress, ...late].map((item) => item.firstLostAtMs ?? Infinity))
    findings.push({
      id: 'in-progress-cut',
      title: `${plural(cut)} in progress did not get an answer.`,
      detail:
        `The first one was lost ${seconds(first)} after ${signal}, and the ` +
        `process ended after ${seconds(exit.at)}.` +
        (inProgress.lost && inProgress.answered
          ? ` The other ${inProgress.answered} were answered. If the server takes only a few at a ` +
            'time, the lost ones were still waiting in line.'
          : ''),
      fix: 'wait for the open requests before you exit. In Node.js, exit from the callback of server.close().',
    })
  }
  if (fresh.lost && !late.includes(fresh)) {
    findings.push({
      id: 'new-requests-lost',
      title: whatHappenedToNew(seen, fresh),
      detail:
        'This matters if your load balancer goes on sending requests for a moment, until it ' +
        `learns that this server is leaving. The ${seen.windowMs / 1000} s of this test are a guess. Set yours with --window.`,
      fix:
        (fresh.answered && !fresh.how.error
          ? `keep answering for longer. It did for ${seconds(fresh.firstLostAtMs!)}, and requests arrived for ${seconds(seen.windowMs)}.`
          : 'after the signal, keep answering for a few seconds, and only then stop accepting connections.') +
        ' If your platform stops the traffic first, test with --window 0.',
    })
  } else if (reused.lost && !late.includes(reused)) {
    findings.push({
      id: 'reused-connections-cut',
      title: `${plural(reused.lost)} on open connections did not get an answer.`,
      detail: `The server had kept these connections open after ${signal}, and closed them when a request arrived.`,
      fix: 'answer these requests with the header "Connection: close" while the server is leaving.',
    })
  }
  // If other requests were lost in the same way, the cause is that one.
  if (busy.how.error && !fresh.how.error) {
    findings.push({
      id: 'busy-connections-cut',
      title: `${plural(busy.how.error)} on busy connections got an error as the answer.`,
      detail:
        'They came on connections that were already open, the first one lost ' +
        `${seconds(busy.firstLostAtMs!)} after ${signal}.`,
      fix: 'answer these requests as usual, with the header "Connection: close", so that the client knows it is the last one.',
    })
  } else if (busy.lost && !busy.how.error && !cut) {
    findings.push({
      id: 'busy-connections-cut',
      title: `${plural(busy.lost)} on busy connections did not get an answer.`,
      detail:
        `Clients were still using ${busy.lost === 1 ? 'a connection' : 'their connections'} when ` +
        `the process ended, ${seconds(exit.at)} after ${signal}.`,
      fix: SAY_CLOSE,
    })
  }
  return findings
}

const SAY_CLOSE =
  'answer every request with the header "Connection: close" once the server is leaving.'

const allOf = ({ inProgress, reused, fresh, busy }: Observation) => [
  ...inProgress,
  ...reused,
  ...fresh,
  ...(busy?.requests ?? []),
]

/** Lost one after the other, these take half a second, much longer than a process takes to end. */
const MANY = 5

/**
 * Whether the server went on running after it lost the first request. A process that is ending
 * closes its port a little before it is gone, and on a busy computer that is noticed late. So the
 * time in between proves nothing, and only what it did, or how many requests it lost, counts.
 */
function ranAfterFirstLoss(seen: Observation): boolean {
  const all = allOf(seen)
  const lost = all.filter(({ outcome }) => outcome !== 'answered')
  const first = Math.min(...lost.map(({ endedAt }) => endedAt))
  if (all.some(({ outcome, endedAt }) => outcome === 'answered' && endedAt > first)) return true
  // docker run ends well after the server in it, so there the requests lost before that say nothing.
  if (seen.container || !seen.exit) return !seen.exit
  const { at } = seen.exit
  return seen.fresh.filter((item) => lost.includes(item) && item.endedAt < at).length >= MANY
}

function whatHappenedToNew(seen: Observation, { how, firstLostAtMs }: Count): string {
  const { signal, exit, container } = seen
  const when = `${seconds(firstLostAtMs!)} after ${signal}`
  if (how.error) return `The server answered with an error from ${when}.`
  if (ranAfterFirstLoss(seen)) return 'The server stopped accepting connections before it ended.'
  // From outside a container, only the end of all of it can be seen.
  if (container) return `New requests were lost from ${when}.`
  return `The server ended after ${seconds(exit!.at)}, and requests were still arriving.`
}

function stuck(seen: Observation): Finding {
  const { signal, graceMs, server, root } = seen
  const { listening, endedAfterIdleMs, endedAfterBusyMs, ignoresSignal } = seen.atTheEnd!
  const finding = (detail: string, fix: string): Finding => ({
    id: 'killed-at-grace-period',
    title: `The process was still running ${graceMs / 1000} s after ${signal}, so it was killed.`,
    detail,
    fix,
  })
  const where = server
    ? ` The signal went to ${nameOf(root)}, and the server is ${nameOf(server)}.`
    : ''
  if (endedAfterIdleMs !== undefined) {
    return finding(
      'It had closed its port, but not the idle connections that lastorders keeps open, as a ' +
        `load balancer does. When lastorders closed them, it ended after ${seconds(endedAfterIdleMs)}. ` +
        'Most likely it was waiting for them.',
      'close the idle connections when you stop. In Node.js, server.closeIdleConnections().',
    )
  }
  if (endedAfterBusyMs !== undefined) {
    return finding(
      `It had closed its port, but ${BUSY} clients went on using the connections that they already ` +
        `had. When they stopped, it ended after ${seconds(endedAfterBusyMs)}.`,
      SAY_CLOSE,
    )
  }
  if (ignoresSignal) {
    return finding(
      `The first process of a container ignores a signal that it does not handle, and this one does not handle ${signal}.${where}`,
      server ? startDirectly(server) : leaveInOrder(seen),
    )
  }
  if (!listening) {
    return finding(
      `It had closed its port, but something kept it from ending.${where}`,
      'look for what is still open, such as a timer or a database connection, and close it or call exit.',
    )
  }
  return finding(
    `It went on taking connections as if nothing had happened.${where}`,
    server ? startDirectly(server) : leaveInOrder(seen),
  )
}

function takeNotes(
  { container, server, exit, signal, url, status }: Observation,
  findings: Finding[],
): string[] {
  if (status >= 400) {
    return [`${url} answers ${status}. Use --url to test with a real page, such as --url /products`]
  }
  // With losses, there is something more important to say.
  if (!findings.length && exit?.code && !isSignalCode(exit.code)) {
    return [
      `the process ended with exit code ${exit.code}. No request was lost, but the platform may show ` +
        'it as a failure. After a deploy stops it, a server should end with 0.',
    ]
  }
  if (container || findings.some(({ id }) => id === 'server-left-running')) return []
  if (server) {
    return [
      'the server was started through another program. In a container the shell can be a ' +
        'different one, and the signal can stop there. Test the image too, with docker run.',
    ]
  }
  // Many servers handle the signal and then send it to themselves again, so this proves nothing.
  if (exit?.signal === signal && findings.some(({ id }) => id === 'ended-at-once')) {
    return [
      `if the server has no handler for ${signal}, it will not even stop as the first process of a ` +
        'container. Linux ignores the signal there, and the server is killed when the time runs out.',
    ]
  }
  return []
}

/** 143 is how shells, Java and others say that they ended because of SIGTERM, and not of an error. */
const isSignalCode = (code: number) => code > 128
