#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readSignal } from './container.ts'
import { NotTested, UsageError } from './errors.ts'
import { readPath, readUrl } from './find.ts'
import { formatReport } from './format.ts'
import { makeReport } from './report.ts'
import { observe } from './run.ts'
import type { Options } from './run.ts'
import type { Server } from './server.ts'
import { version } from './version.ts'

const HELP = `
  Starts your HTTP server, stops it the way a deploy does while requests are still
  arriving, and shows how many were lost and why.

  Usage
    lastorders [options] -- <command>

  Options
    --slow <path>       a page of yours that takes 200 ms or more, to test requests in progress
    --busy              also keep 2 connections in use until the server closes them, as a
                        proxy with constant traffic does. Needs --slow
    --url <url>         the page to use, such as /products or http://localhost:4000/products.
                        Without it, the port is found and the page is /
    --window <s>        how long requests keep arriving after the signal (3)
    --grace <s>         how long the server has to stop before it is killed (30)
    --signal <name>     what to send (SIGTERM, or the one that a Docker image asks for)
    --start-timeout <s> how long the server has to start (30)
    --logs              show what the server prints
    --json              print the report as JSON
    -h, --help
    -v, --version

  Examples
    lastorders -- node server.js
    lastorders --url /products --slow /report -- npm start
    lastorders --grace 10 -- docker run --rm -p 3000 my-image

  Exit code
    0  no request was lost and the server stopped by itself
    1  requests were lost, or the server had to be killed
    2  the test could not be done
`

const NEEDS_VALUE = ['slow', 'url', 'window', 'grace', 'signal', 'start-timeout']

/** Everything from the first word that is not an option belongs to the command. */
function split(args: string[]): [own: string[], command: string[]] {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') return [args.slice(0, i), args.slice(i + 1)]
    if (!arg.startsWith('-')) return [args.slice(0, i), args.slice(i)]
    if (NEEDS_VALUE.includes(arg.slice(2))) i++
  }
  return [args, []]
}

function readOptions(own: string[], command: string[]): Options {
  let values
  try {
    const text = { type: 'string' } as const
    values = parseArgs({
      args: own,
      options: {
        slow: text,
        url: text,
        window: text,
        grace: text,
        signal: text,
        'start-timeout': text,
        busy: { type: 'boolean' },
        logs: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    }).values
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    const name = /'(--?[\w-]+)/.exec(message)?.[1] ?? 'option'
    const problem =
      code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
        ? `There is no ${name}`
        : `${name} ${NEEDS_VALUE.includes(name.slice(2)) ? 'needs a value' : 'takes no value'}`
    throw new UsageError(`${problem}. See lastorders --help.`)
  }
  const milliseconds = (name: 'window' | 'grace' | 'start-timeout', standard: number) => {
    const text = values[name]
    if (text === undefined) return standard * 1000
    if (!/^\d+(\.\d+)?s?$/.test(text)) {
      throw new UsageError(`--${name} needs a number of seconds, not ${text}`)
    }
    return parseFloat(text) * 1000
  }
  if (!command.length) {
    throw new UsageError('Say how to start the server: lastorders -- node server.js')
  }
  if (values.slow !== undefined && !values.slow.startsWith('/')) {
    throw new UsageError(
      `--slow needs a path of the same server, such as /report, not ${values.slow}`,
    )
  }
  if (values.busy && values.slow === undefined) {
    throw new UsageError(
      '--busy needs --slow too, with a page that takes 200 ms or more. On a faster one the ' +
        'connections could be idle when the signal arrives.',
    )
  }
  const signal = values.signal === undefined ? undefined : readSignal(values.signal)
  if (values.signal !== undefined && !signal) {
    throw new UsageError(`There is no signal ${values.signal}. Try SIGTERM or SIGINT.`)
  }
  const options: Options = {
    command,
    url: readUrl(values.url ?? '/'),
    slow: values.slow === undefined ? undefined : readPath(values.slow),
    busy: values.busy ?? false,
    signal,
    windowMs: milliseconds('window', 3),
    graceMs: milliseconds('grace', 30),
    startTimeoutMs: milliseconds('start-timeout', 30),
    logs: values.logs ?? false,
  }
  if (options.windowMs >= options.graceMs) {
    const [window, grace] = [options.windowMs / 1000, options.graceMs / 1000]
    throw new UsageError(`--window (${window}) has to be shorter than --grace (${grace}).`)
  }
  return options
}

/** Without this, a long wait looks as if lastorders was the one that got stuck. */
function sayWaiting(ms: number): void {
  if (!process.stderr.isTTY) return
  console.error(`The server is still running. Waiting up to ${Math.ceil(ms / 1000)} s for it...\n`)
}

async function main(own: string[], command: string[], json: boolean): Promise<number> {
  if (own.includes('-h') || own.includes('--help')) {
    console.log(HELP)
    return 0
  }
  if (own.includes('-v') || own.includes('--version')) {
    console.log(version)
    return 0
  }
  if (!own.length && !command.length) {
    console.log(HELP)
    return 2
  }
  const options = readOptions(own, command)
  if (process.platform === 'win32') {
    throw new NotTested(
      'Windows has no SIGTERM: Node.js ends the process at once instead, so a test here would ' +
        'say nothing about your deploy. Run lastorders inside WSL.',
    )
  }
  let server: Server | undefined
  let interrupted = false
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['SIGQUIT', 131],
  ] as const) {
    process.on(signal, () => {
      // People press Ctrl+C again when nothing happens. The server still has to be stopped.
      if (interrupted) return
      interrupted = true
      void (server?.stop() ?? Promise.resolve()).finally(() => process.exit(code))
    })
  }
  const report = makeReport(await observe(options, (started) => (server = started), sayWaiting))
  if (json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    const color = process.stdout.isTTY && process.stdout.hasColors()
    console.log(formatReport(report, { color, columns: process.stdout.columns ?? 80 }))
  }
  return report.ok ? 0 : 1
}

const [own, command] = split(process.argv.slice(2))
const json = own.includes('--json')
try {
  process.exitCode = await main(own, command, json)
} catch (error) {
  if (!(error instanceof UsageError || error instanceof NotTested)) {
    console.error('lastorders failed. Please report it with what is below:')
    console.error(error)
    process.exit(2)
  }
  const output = error instanceof NotTested ? error.output : ''
  if (json)
    console.log(
      JSON.stringify({ lastorders: version, ok: null, error: error.message, output }, null, 2),
    )
  console.error(`lastorders: ${error.message}`)
  if (output && !json) console.error(`\nThe last lines it printed:\n${output.replace(/^/gm, '  ')}`)
  process.exitCode = 2
}
