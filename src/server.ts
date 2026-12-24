import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { Container } from './container.ts'
import { NotTested } from './errors.ts'
import { familyOf, isRunning, listListeners, listProcesses } from './processes.ts'
import type { Listener, Process } from './processes.ts'

export interface Exit {
  at: number
  code: number | null
  signal: NodeJS.Signals | null
}

/** The command under test and everything it starts. */
export class Server {
  readonly container: Container | undefined
  readonly pid: number
  /** The process with the port, when it is not in a container. */
  main: Process | undefined
  /** Whether it has answered. */
  ready = false
  /** Whether it was still running when the command ended. */
  leftRunning = false
  exit: Exit | undefined
  /** Rejects if there is no such command. */
  readonly started: Promise<void>
  readonly exited: Promise<Exit>
  #family: Process[] = []
  #output = ''

  constructor(command: readonly string[], logs: boolean) {
    this.container = Container.from(command)
    const [program = '', ...args] = this.container?.command ?? command
    // In a group of its own, a Ctrl+C in this terminal does not reach it.
    const child = start(program, args)
    this.started = once(child, 'spawn').then(
      () => undefined,
      (error) => {
        throw didNotStart(program, error)
      },
    )
    this.pid = child.pid ?? 0
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding('utf8')
      stream.on('data', (text: string) => {
        this.#output = (this.#output + text).slice(-8192)
        if (logs) process.stderr.write(text)
      })
    }
    this.exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        this.exit = { at: performance.now(), code, signal }
        this.leftRunning =
          this.main !== undefined && this.main.pid !== this.pid && isRunning(this.main.pid)
        // When the first process of a container ends, Linux kills the others at once.
        this.#killGroup()
        resolve(this.exit)
      })
    })
  }

  /** The last lines it printed. */
  get output(): string {
    return this.#output.trimEnd().split('\n').slice(-25).join('\n')
  }

  send(signal: NodeJS.Signals): void {
    process.kill(this.pid, signal)
  }

  async family(): Promise<Process[]> {
    this.#family = familyOf(this.pid, await listProcesses(), this.#family)
    return this.#family
  }

  async listeners(): Promise<Listener[]> {
    return listListeners((await this.family()).map(({ pid }) => pid))
  }

  /** Finds the process that has the port. Many can share it, and then it is the one on top. */
  async findMain(port: number): Promise<void> {
    if (this.container) return
    const pids = (await this.listeners()).filter((item) => item.port === port).map(({ pid }) => pid)
    const owners = this.#family.filter(({ pid }) => pids.includes(pid))
    this.main = owners.find(({ parent }) => !pids.includes(parent))
  }

  /** Kills what is left. Nothing that this command started may stay behind. */
  async stop(): Promise<void> {
    await this.container?.stop()
    if (!this.pid) return
    for (const end = performance.now() + 5000; performance.now() < end; await sleep(50)) {
      const left = await this.family()
      if (!left.length) break
      if (!this.exit) this.#killGroup()
      for (const { pid } of left) kill(pid)
    }
    // The container can appear just after its command is gone, if it was still being created.
    if (this.container && !this.ready) {
      await sleep(500)
      await this.container.stop()
    }
  }

  #killGroup(): void {
    kill(-this.pid)
  }
}

function start(program: string, args: string[]) {
  try {
    return spawn(program, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    // Node.js reports some problems at once and others later, with an event.
    throw didNotStart(program, error as NodeJS.ErrnoException)
  }
}

function didNotStart(program: string, { code }: NodeJS.ErrnoException): NotTested {
  if (code === 'EACCES') return new NotTested(`${program} is not a file that can be run.`)
  if (code === 'ENOEXEC') {
    return new NotTested(
      `This computer can't run ${program}. It may be made for another system, or be a script ` +
        'with no #! in its first line.',
    )
  }
  if (code !== 'ENOENT') return new NotTested(`${program} did not start: ${code}`)
  if (/^\w+=/.test(program)) {
    return new NotTested(
      `There is no command "${program}". Set variables before lastorders, not after the --.`,
    )
  }
  const hint = program.includes(' ') ? ' Write it without quotes around it.' : ''
  return new NotTested(`There is no command "${program}".${hint}`)
}

function kill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // It ended by itself.
  }
}
