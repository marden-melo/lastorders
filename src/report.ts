import { SLOW_ENOUGH_MS } from './run.ts'
import type { Observation, ProcessName } from './run.ts'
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
    | 'killed-at-grace-period'
    | 'ended-at-once'
    | 'in-progress-cut'
    | 'new-requests-lost'
    | 'reused-connections-cut'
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
  signal: string
  windowMs: number
  graceMs: number
  requests: {
    /** `notTested` says why there is nothing to count. */
    inProgress: Count & { notTested: string | null }
    reusedConnections: Count & { notTested: string | null; closedByServer: number }
    newConnections: Count & { notTested: string | null }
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
  const noWindow = windowMs === 0 ? 'the traffic had already stopped (--window 0)' : null
  const report: Report = {
    lastorders: version,
    ok: true,
    command: seen.command,
    url: seen.url,
    signal: seen.signal,
    windowMs,
    graceMs: seen.graceMs,
    requests: {
      inProgress: { ...inProgress, notTested: inProgress.sent ? null : whyNotCaught(slowPage) },
      reusedConnections: {
        ...reused,
        notTested:
          noWindow ??
          (connections.open ? null : 'the server closes the connection after each answer'),
        closedByServer: connections.closedByServer,
      },
      newConnections: { ...fresh, notTested: noWindow },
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
    findings: findCauses(seen, inProgress, reused, fresh),
    notes: takeNotes(seen),
  }
  report.ok = report.findings.length === 0
  return report
}

function whyNotCaught({ path, takesMs }: Observation['slowPage']): string {
  if (takesMs >= SLOW_ENOUGH_MS) return `${path} answered before the signal this time`
  return `${path} answers in ${Math.ceil(takesMs)} ms, too fast to be caught halfway`
}

const requests = (count: number) => (count === 1 ? '1 request' : `${count} requests`)
const nameOf = ({ command, pid }: ProcessName) => `${shorten(command)} (pid ${pid})`
export const shorten = (text: string) => (text.length > 60 ? `${text.slice(0, 57)}...` : text)

const HANDLE_IT =
  'handle SIGTERM: keep answering for a few seconds, then stop accepting connections, wait for ' +
  'the open requests and exit.'

function findCauses(seen: Observation, inProgress: Count, reused: Count, fresh: Count): Finding[] {
  const { signal, exit, root, server, noHandler } = seen
  const findings: Finding[] = []
  const handleIt = HANDLE_IT.replace('SIGTERM', signal)
  const lost = inProgress.lost + reused.lost + fresh.lost

  if (seen.serverLeftRunning && server && exit) {
    return [
      {
        id: 'server-left-running',
        title: `${signal} stopped the command, not the server.`,
        detail:
          `The signal went to ${nameOf(root)}, which ended after ${seconds(exit.at)}. ` +
          `The server, ${nameOf(server)}, was still running. In a container, everything left is ` +
          'killed at that moment, so lastorders did the same.',
        fix: `start the server directly, or write exec before it in the script: exec ${shorten(server.command)}`,
      },
    ]
  }
  if (!exit) return [stuck(seen, handleIt)]
  if (exit.signal === signal && lost) {
    const proof = noHandler ? ' Nothing in it handles that signal.' : ''
    return [
      {
        id: 'ended-at-once',
        title: `${signal} ended the server after ${seconds(exit.at)}.`,
        detail: `It took ${requests(inProgress.lost)} in progress with it, and nobody was there for the ones that arrived later.${proof}`,
        fix: handleIt,
      },
    ]
  }
  if (inProgress.lost) {
    findings.push({
      id: 'in-progress-cut',
      title: `${requests(inProgress.lost)} in progress did not get an answer.`,
      detail: `The first one was lost ${seconds(inProgress.firstLostAtMs!)} after ${signal}, and the process ended after ${seconds(exit.at)}.`,
      fix: 'wait for the open requests before you exit. In Node.js, exit from the callback of server.close().',
    })
  }
  if (fresh.lost) {
    findings.push({
      id: 'new-requests-lost',
      title: whatHappenedToNew(seen, fresh),
      detail:
        'A load balancer goes on sending requests for a moment, until it learns that this server ' +
        'is leaving.',
      fix:
        'after the signal, keep answering for a few seconds, and only then stop accepting ' +
        'connections. If your platform stops the traffic first, test with --window 0.',
    })
  } else if (reused.lost) {
    findings.push({
      id: 'reused-connections-cut',
      title: `${requests(reused.lost)} on open connections did not get an answer.`,
      detail: `The server kept the connection open after ${signal}, and closed it when a request arrived.`,
      fix: 'answer these requests with the header "Connection: close" while the server is leaving.',
    })
  }
  return findings
}

function whatHappenedToNew(
  { signal, runningAfterFirstLoss, exit }: Observation,
  { how, firstLostAtMs }: Count,
): string {
  const when = `${seconds(firstLostAtMs!)} after ${signal}`
  if (how.error) return `The server answered with an error from ${when}.`
  if (runningAfterFirstLoss) {
    return `The server stopped accepting connections before it ended.`
  }
  if (runningAfterFirstLoss === false) {
    return `The server ended after ${seconds(exit!.at)}, and requests were still arriving.`
  }
  return `New requests were lost from ${when}.`
}

function stuck(seen: Observation, handleIt: string): Finding {
  const { signal, graceMs, noHandler, container, server, root } = seen
  const { answering, waitingForIdleConnections } = seen.atTheEnd!
  const finding = (detail: string, fix: string): Finding => ({
    id: 'killed-at-grace-period',
    title: `The process was still running ${graceMs / 1000} s after ${signal}, so it was killed.`,
    detail,
    fix,
  })
  if (waitingForIdleConnections) {
    return finding(
      'It ended as soon as lastorders closed its idle connections, so it was waiting for them. ' +
        'A load balancer keeps such connections open.',
      'close the idle connections when you stop. In Node.js, server.closeIdleConnections().',
    )
  }
  if (container && noHandler) {
    return finding(
      `The first process of the container does not handle ${signal}, and Linux ignores a signal ` +
        'that the first process does not handle.',
      `${handleIt} If the first process is a shell or npm, start the server directly.`,
    )
  }
  if (!answering) {
    return finding(
      'It no longer answered requests, but something kept it from ending.',
      'look for what is still open, such as a timer or a database connection, and close it or call exit.',
    )
  }
  return finding(
    server
      ? `It went on answering as if nothing had happened. The signal went to ${nameOf(root)}, and the server is ${nameOf(server)}.`
      : 'It went on answering as if nothing had happened.',
    server ? `start the server directly. Then ${handleIt}` : handleIt,
  )
}

function takeNotes({ container, server, exit, signal }: Observation): string[] {
  if (container) return []
  if (server) {
    return [
      'The server was started through another program. In a container the shell can be a ' +
        'different one and the signal can stop there. Test the image: lastorders -- docker run ' +
        '--rm -p 3000 your-image',
    ]
  }
  if (exit?.signal === signal) {
    return [
      `As the first process of a container, a server that does not handle ${signal} ignores it, ` +
        'and is killed at the end of the grace period.',
    ]
  }
  return []
}
