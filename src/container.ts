import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { hasNoHandler, parseProcNet } from './processes.ts'
import type { ProcessName } from './processes.ts'

const execFileAsync = promisify(execFile)

/** Made to be the first process of a container, and to pass every signal on to their only child. */
const INITS = ['docker-init', 'tini', 'tini-static', 'dumb-init', 'catatonit', 'podman-init']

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
  readonly #folder: string

  private constructor(program: string, before: string[], after: string[]) {
    this.#program = program
    this.#folder = mkdtempSync(join(tmpdir(), 'lastorders-'))
    // The only way to know which container is ours, to ask about it and to stop it at the end.
    this.command = [program, ...before, '--cidfile', join(this.#folder, 'id'), ...after]
  }

  static from(command: readonly string[]): Container | undefined {
    const [program = '', ...args] = command
    if (!['docker', 'podman'].includes(basename(program))) return undefined
    const run = args[0] === 'container' ? 1 : 0
    if (args[run] !== 'run') return undefined
    return new Container(program, args.slice(0, run + 1), args.slice(run + 1))
  }

  get id(): string | undefined {
    try {
      return readFileSync(join(this.#folder, 'id'), 'utf8').trim() || undefined
    } catch {
      return undefined
    }
  }

  /** The ports of this computer that lead to the container. */
  async ports(): Promise<number[]> {
    const text = await this.#ask('port')
    return [...new Set([...text.matchAll(/-> .*:(\d+)$/gm)].map((match) => Number(match[1])))]
  }

  /** The signal that stopping this container sends. An image can choose it with STOPSIGNAL. */
  async stopSignal(): Promise<string> {
    return (await this.#ask('inspect', ['--format', '{{.Config.StopSignal}}'])).trim()
  }

  /**
   * The process of the container that gets the signal and the one that listens on this port.
   * An image with no shell has nothing to answer with, and then this is undefined.
   */
  async processes(port: number): Promise<{ first: ProcessName; main: ProcessName } | undefined> {
    const inside = /^(\d+)\/tcp -> .*$/gm
    const lines = (await this.#ask('port')).matchAll(inside)
    const line = [...lines].find(([text]) => text.endsWith(`:${port}`))
    const { id } = this
    if (!line || !id) return undefined
    return readInside(await this.#run(['exec', id, 'sh', '-c', LIST_INSIDE]), Number(line[1]))
  }

  /**
   * Whether Linux ignores the signal because the first process has no handler for it. Ask after
   * sending it: Node.js has a handler of its own until the first signal arrives.
   */
  async ignores(signal: NodeJS.Signals): Promise<boolean> {
    const { id } = this
    return (
      id !== undefined &&
      hasNoHandler(await this.#run(['exec', id, 'cat', '/proc/1/status']), signal)
    )
  }

  async kill(): Promise<void> {
    await this.#ask('kill')
  }

  forget(): void {
    rmSync(this.#folder, { recursive: true, force: true })
  }

  #ask(question: string, options: string[] = []): Promise<string> {
    const { id } = this
    return id ? this.#run([question, ...options, id]) : Promise.resolve('')
  }

  #run(args: string[]): Promise<string> {
    return execFileAsync(this.#program, args, { timeout: 10_000 }).then(
      ({ stdout }) => stdout,
      () => '',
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
