import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:os'
import { basename } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { NotTested } from './errors.ts'
import { hasNoHandler, parseProcNet } from './processes.ts'
import type { ProcessName } from './processes.ts'

const execFileAsync = promisify(execFile)

/** Made to be the first process of a container, and to pass every signal on to their only child. */
const INITS = ['docker-init', 'tini', 'tini-static', 'dumb-init', 'catatonit', 'podman-init']

/** The options of docker and podman that go before the command and take the next word as value. */
const WITH_VALUE = new Set(
  (
    '-c --context --config -H --host -l --log-level --tlscacert --tlscert --tlskey ' +
    '--connection --url --identity --root --runroot --runtime --storage-driver --storage-opt ' +
    '--cgroup-manager --conmon --events-backend --hooks-dir --imagestore --module ' +
    '--network-cmd-path --network-config-dir --out --ssh --tmpdir --volumepath'
  ).split(' '),
)

/** A busy Docker can take many seconds to answer. */
const STOP_MS = 30_000

/** `unknown` when Docker did not answer, or did not do it, in time. */
export type Stopped = 'not running' | 'killed' | 'unknown'

const RUNNING = ['running', 'paused', 'restarting'].flatMap((is) => ['--filter', `status=${is}`])

/** Where the command begins, after the options of docker itself. */
function skipOptions(args: string[]): number {
  let at = 0
  while (args[at]?.startsWith('-')) at += WITH_VALUE.has(args[at]!) ? 2 : 1
  return at
}

const cannotStop = (command: string) =>
  new NotTested(
    `lastorders can't find and stop the containers of "${command}", and would leave them running. ` +
      'Start the image of the server with docker run.',
  )

/** Prints the open ports, then the command, the parent and the sockets of each process. */
const LIST_INSIDE = `cat /proc/net/tcp /proc/net/tcp6 2>/dev/null
for p in /proc/[0-9]*; do
  echo "process \${p#/proc/} $(tr '\\0' ' ' < $p/cmdline)"
  grep PPid $p/status
  ls -l $p/fd
done 2>/dev/null`

export function readInside(text: string, port: number) {
  const [, ...parts] = text.split(/^process /m)
  const processes = parts.flatMap((part) => {
    const [, pid, command] = /^(\d+) (.*)$/m.exec(part) ?? []
    const parent = Number(/^PPid:\s*(\d+)$/m.exec(part)?.[1])
    return command?.trim() ? [{ pid: Number(pid), parent, command: command.trim(), part }] : []
  })
  const open = parseProcNet(text).filter((item) => item.port === port)
  let first = processes.find(({ pid }) => pid === 1)
  if (first && INITS.includes(basename(first.command.split(' ')[0]!))) {
    first = processes.find(({ parent }) => parent === 1)
  }
  // Workers can share the port with the process that started them, which has a lower pid.
  const main = processes
    .sort((a, b) => a.pid - b.pid)
    .find(({ part }) => open.some(({ inode }) => part.includes(`socket:[${inode}]`)))
  if (!first || !main) return undefined
  return {
    first: { pid: first.pid, command: first.command },
    main: { pid: main.pid, command: main.command },
  }
}

/** A container started by the command under test, as in `docker run -p 3000:3000 my-app`. */
export class Container {
  readonly command: string[]
  readonly #program: string
  /** The ones before `run`, such as `--context`, which say where the containers are. */
  readonly #options: string[]
  readonly #label = `lastorders=${randomUUID()}`
  #id = ''

  private constructor(program: string, options: string[], before: string[], after: string[]) {
    this.#program = program
    this.#options = options
    // The only way to know which container is ours, to ask about it and to stop it at the end.
    this.command = [program, ...options, ...before, '--label', this.#label, ...after]
  }

  static from(command: readonly string[]): Container | undefined {
    const [program = '', ...args] = command
    const name = basename(program)
    if (/^(docker|podman)-compose$/.test(name)) throw cannotStop(name)
    if (!['docker', 'podman'].includes(name)) return undefined
    const first = skipOptions(args)
    const run = args[first] === 'container' ? first + 1 : first
    if (args[run] !== 'run') throw cannotStop([name, ...args.slice(first, run + 1)].join(' '))
    return new Container(
      program,
      args.slice(0, first),
      args.slice(first, run + 1),
      args.slice(run + 1),
    )
  }

  /** The ports of this computer that lead to the container. */
  async ports(): Promise<number[]> {
    const text = await this.#ask('port')
    return [...new Set([...text.matchAll(/-> .*:(\d+)$/gm)].map((match) => Number(match[1])))]
  }

  /** The signal that stopping this container sends. An image can choose it with STOPSIGNAL. */
  async stopSignal(): Promise<string> {
    return (await this.#ask('inspect', '--format', '{{.Config.StopSignal}}')).trim()
  }

  /**
   * The process of the container that gets the signal and the one that listens on this port.
   * An image with no shell has nothing to answer with, and then this is undefined.
   */
  async processes(port: number): Promise<{ first: ProcessName; main: ProcessName } | undefined> {
    const inside = /^(\d+)\/tcp -> .*$/gm
    const lines = (await this.#ask('port')).matchAll(inside)
    const line = [...lines].find(([text]) => text.endsWith(`:${port}`))
    if (!line) return undefined
    return readInside(await this.#ask('exec', 'sh', '-c', LIST_INSIDE), Number(line[1]))
  }

  /**
   * Whether Linux ignores the signal because the first process has no handler for it. Ask after
   * sending it: Node.js has a handler of its own until the first signal arrives.
   */
  async ignores(signal: NodeJS.Signals): Promise<boolean> {
    return hasNoHandler(await this.#ask('exec', 'cat', '/proc/1/status'), signal)
  }

  /** Whether it exists already. After docker run is told to start one, it takes a while. */
  async exists(): Promise<boolean> {
    this.#id ||= (await this.#find()) ?? ''
    return this.#id !== ''
  }

  /** Stops it, or removes it if it had not started. */
  async stop(): Promise<Stopped> {
    const end = performance.now() + STOP_MS
    let stopped: Stopped = 'not running'
    do {
      const created = await this.#find('--filter', 'status=created')
      const running = created || (await this.#find(...RUNNING))
      this.#id ||= running ?? ''
      if (running === '') return stopped
      // No answer is not the same as no container. If it was never seen, there may be no Docker.
      if (running === undefined && !this.#id) return stopped
      // It can go from created to running in between, and then neither of the two works.
      if (running) await this.#run(created ? ['rm', running] : ['kill', running])
      if (running && !created) stopped = 'killed'
      await sleep(100)
    } while (performance.now() < end)
    return 'unknown'
  }

  /** What to type to remove it by hand. */
  get howToRemove(): string {
    return `${this.#program} ${[...this.#options, 'rm', '-f', this.#id].join(' ')}`
  }

  /** What the program answers about the container, or nothing if it can't. */
  async #ask(question: string, ...rest: string[]): Promise<string> {
    this.#id ||= (await this.#find()) ?? ''
    return (this.#id && (await this.#run([question, this.#id, ...rest]))) || ''
  }

  /** Undefined when the program did not answer. */
  async #find(...filters: string[]): Promise<string | undefined> {
    const label = `label=${this.#label}`
    return (await this.#run(['ps', '--all', '--quiet', '--filter', label, ...filters]))?.trim()
  }

  #run(args: string[]): Promise<string | undefined> {
    return execFileAsync(this.#program, [...this.#options, ...args], { timeout: 10_000 }).then(
      ({ stdout }) => stdout,
      () => undefined,
    )
  }
}

/** Reads a signal written as SIGTERM, TERM, sigterm or 15. */
export function readSignal(text: string): NodeJS.Signals | undefined {
  const names = Object.keys(constants.signals) as NodeJS.Signals[]
  if (/^\d+$/.test(text)) return names.find((name) => constants.signals[name] === Number(text))
  const name = text.toUpperCase().replace(/^(SIG)?/, 'SIG')
  return names.find((item) => item === name)
}
