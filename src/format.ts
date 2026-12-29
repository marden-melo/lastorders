import { styleText } from 'node:util'
import { seconds, shorten } from './report.ts'
import { BUSY } from './run.ts'
import type { Count, Report } from './report.ts'

const WIDTH = 80

export interface FormatOptions {
  color: boolean
  /** Of the terminal. */
  columns: number
}

const HOW = {
  refused: 'refused',
  closed: 'closed without an answer',
  cut: 'cut in the middle of the answer',
  error: 'answered with an error',
  answered: '',
} as const

export function formatReport(report: Report, { color, columns }: FormatOptions): string {
  const paint = (style: Parameters<typeof styleText>[0], text: string) =>
    color ? styleText(style, text, { validateStream: false }) : text
  const width = Math.max(Math.min(columns, WIDTH), 40)
  const { requests, findings, signal, windowMs } = report
  const { inProgress, reusedConnections, newConnections, busyConnections } = requests

  const rows: Labelled[] = [
    ['In progress', ...describe(inProgress)],
    ['Open connections', ...describeReused(reusedConnections)],
    ['New connections', ...describe(newConnections)],
    ...(busyConnections
      ? [['Busy connections', ...describeBusy(busyConnections)] as Labelled]
      : []),
    ['Process', ...describeProcess(report)],
  ]
  const label = 18
  const lines = [
    `${paint('bold', 'lastorders')}  ${shorten(report.command)}`,
    ...wrap(
      `${signal} to ${report.url}, assuming ${windowMs ? `requests keep arriving for ${windowMs / 1000} s` : 'the traffic stops first'}${busyConnections ? `, and ${BUSY} clients never stop` : ''}`,
      width,
    ).map((line) => paint('dim', line)),
    '',
  ]
  for (const [name, text, state] of rows) {
    const style = state === 'good' ? 'green' : state === 'bad' ? 'red' : 'dim'
    const [first = '', ...rest] = wrap(text, width - label)
    lines.push(name.padEnd(label) + paint(style, first))
    for (const line of rest) lines.push(' '.repeat(label) + paint(style, line))
  }

  const all = [
    inProgress,
    reusedConnections,
    newConnections,
    ...(busyConnections ? [busyConnections] : []),
  ]
  const sent = all.reduce((sum, item) => sum + item.sent, 0)
  const lost = all.reduce((sum, item) => sum + item.lost, 0)
  lines.push('')
  if (sent) {
    const but = !report.ok
      ? ', but the server did not stop by itself'
      : inProgress.notObserved
        ? ', but there was none in progress to observe'
        : ''
    const summary = lost ? `${lost} of ${sent} requests were lost.` : `No request was lost${but}.`
    lines.push(paint(['bold', report.ok ? 'green' : 'red'], summary))
  } else {
    lines.push('No request was tested.')
  }
  for (const { title, detail, fix } of findings) {
    lines.push('', ...wrap(title, width).map((line) => paint('bold', line)))
    lines.push(...wrap(detail, width - 2).map((line) => `  ${line}`))
    lines.push(...wrap(`Fix: ${fix}`, width - 2).map((line) => `  ${line}`))
  }
  const howToTest =
    'to observe requests in progress, name a page of yours that takes 200 ms or more with --slow'
  const notes = [...(inProgress.notObserved ? [howToTest] : []), ...report.notes]
  if (notes.length) lines.push('')
  for (const note of notes) {
    lines.push(...wrap(`Note: ${note}`, width).map((line) => paint('dim', line)))
  }
  return lines.join('\n')
}

type Row = [text: string, state: 'good' | 'bad' | 'none']
type Labelled = [label: string, ...Row]

function describe(count: Count & { notObserved: string | null }): Row {
  if (count.notObserved) return [`not observed: ${count.notObserved}`, 'none']
  const { sent, answered, lost, how, firstLostAtMs } = count
  const text = `${answered} of ${sent} answered`
  if (!lost) return [text, 'good']
  const kinds = Object.entries(how).map(([kind, times]) => {
    const name = HOW[kind as keyof typeof HOW]
    return Object.keys(how).length === 1 ? name : `${times} ${name}`
  })
  return [`${text}. ${kinds.join(', ')}, first at ${seconds(firstLostAtMs!)}`, 'bad']
}

function describeReused(count: Report['requests']['reusedConnections']): Row {
  if (count.sent || count.notObserved) return describe(count)
  return ['closed by the server first, so no request was lost on them', 'good']
}

function describeBusy(count: NonNullable<Report['requests']['busyConnections']>): Row {
  const [text, state] = describe({ ...count, notObserved: null })
  if (state === 'bad') return [text, state]
  if (count.closedByServer === BUSY) return [`${text}, then closed by the server`, 'good']
  return [`${text}, and the server never closed them`, 'bad']
}

function describeProcess({
  process: { stoppedByItself, ...ended },
  graceMs,
  findings,
}: Report): Row {
  if (!stoppedByItself) return [`still running after ${graceMs / 1000} s, killed`, 'bad']
  const after = `ended after ${seconds(ended.afterMs!)}`
  const how = ended.exitSignal ? `by ${ended.exitSignal}` : `with exit code ${ended.exitCode}`
  if (ended.serverLeftRunning) return [`${after} ${how}, but the server was still running`, 'bad']
  return [`${after} ${how}`, findings.length ? 'none' : 'good']
}

export function wrap(text: string, width: number): string[] {
  const lines = ['']
  for (const word of text.split(' ')) {
    const last = lines.at(-1)!
    if (last && last.length + 1 + word.length > width) lines.push(word)
    else lines[lines.length - 1] = last ? `${last} ${word}` : word
  }
  return lines
}
