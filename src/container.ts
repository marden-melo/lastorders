import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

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

  /** What Linux says about the first process. Empty if the image has no `cat`. */
  async firstProcess(): Promise<{ status: string; command: string }> {
    const { id } = this
    if (!id) return { status: '', command: '' }
    const read = (file: string) =>
      this.#run(['exec', id, 'cat', `/proc/1/${file}`]).then((text) =>
        text.replaceAll('\0', ' ').trim(),
      )
    const [status, command] = await Promise.all([read('status'), read('cmdline')])
    return { status, command }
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
