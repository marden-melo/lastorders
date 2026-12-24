import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { constants } from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const linux = process.platform === 'linux'

export interface ProcessName {
  pid: number
  command: string
}

export interface Process extends ProcessName {
  parent: number
  group: number
  /** When it started. Tells a process from a later one with the same pid. */
  started: string
}

export interface Listener {
  pid: number
  /** `*` when it listens on every address. */
  address: string
  port: number
}

export const sameProcess = (a: Process, b: Process) => a.pid === b.pid && a.started === b.started

/** The processes among all of these that came from the root, and the known ones still running. */
export function familyOf(root: number, all: Process[], known: Process[] = []): Process[] {
  const isKnown = (item: Process) => known.some((other) => sameProcess(item, other))
  // Once the root has ended, a stranger can get its pid, and a group with the same number.
  const taken =
    known.some(({ pid }) => pid === root) && all.some((item) => item.pid === root && !isKnown(item))
  const members = new Set(
    all
      .filter((item) => isKnown(item) || (!taken && (item.pid === root || item.group === root)))
      .map(({ pid }) => pid),
  )
  for (let before = -1; before !== members.size;) {
    before = members.size
    for (const { pid, parent } of all) if (members.has(parent)) members.add(pid)
  }
  return all.filter(({ pid }) => members.has(pid))
}

export function listProcesses(): Promise<Process[]> {
  return linux ? Promise.resolve(listFromProc()) : listFromPs()
}

/** The images of Node.js and others have no `ps`, so Linux is read from /proc. */
function listFromProc(): Process[] {
  return readdirSync('/proc').flatMap((name) => {
    if (!/^\d+$/.test(name)) return []
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      // The name goes in parentheses and can have spaces and parentheses in it.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const [state, parent, group] = fields
      if (state === 'Z' || state === 'X') return []
      const command = readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' ').trim()
      const started = fields[19]!
      return [{ pid: Number(name), parent: Number(parent), group: Number(group), started, command }]
    } catch {
      return [] // It ended in the meantime.
    }
  })
}

async function listFromPs(): Promise<Process[]> {
  const { stdout } = await execFileAsync(
    'ps',
    ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,stat=,lstart=,args='],
    { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024 },
  )
  return stdout.split('\n').flatMap((line) => {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line)
    if (!match || match[4]!.startsWith('Z')) return []
    const [, pid, parent, group, , started, command] = match
    return [
      {
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        started: started!,
        command: command!,
      },
    ]
  })
}

/** The TCP ports that these processes listen on. */
export function listListeners(pids: number[]): Promise<Listener[]> {
  if (!pids.length) return Promise.resolve([])
  return linux ? Promise.resolve(pids.flatMap(listenersFromProc)) : listenersFromLsof(pids)
}

function listenersFromProc(pid: number): Listener[] {
  try {
    const sockets = new Set(
      readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
        try {
          return /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1] ?? []
        } catch {
          return []
        }
      }),
    )
    return ['tcp', 'tcp6'].flatMap((table) =>
      parseProcNet(readFileSync(`/proc/${pid}/net/${table}`, 'utf8'))
        .filter(({ inode }) => sockets.has(inode))
        .map(({ address, port }) => ({ pid, address, port })),
    )
  } catch {
    return []
  }
}

/** Reads the sockets that are listening from /proc/net/tcp or /proc/net/tcp6. */
export function parseProcNet(text: string) {
  return text.split('\n').flatMap((line) => {
    const fields = line.trim().split(/\s+/)
    const [hex, port] = (fields[1] ?? '').split(':')
    if (fields[3] !== '0A' || !hex || !port) return []
    return [{ inode: fields[9]!, address: readHexAddress(hex), port: parseInt(port, 16) }]
  })
}

/** Each group of 4 bytes is written backwards on the little-endian machines Node.js runs on. */
function readHexAddress(hex: string): string {
  if (/^0+$/.test(hex)) return '*'
  const bytes = hex.match(/.{8}/g)!.flatMap((word) => word.match(/../g)!.reverse())
  if (bytes.length === 4) return bytes.map((byte) => parseInt(byte, 16)).join('.')
  // Written in the same way as everywhere else, so that it can be compared.
  return new URL(`http://[${bytes.join('').match(/.{4}/g)!.join(':')}]`).hostname.slice(1, -1)
}

async function listenersFromLsof(pids: number[]): Promise<Listener[]> {
  const args = ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-p', pids.join(','), '-Fpn']
  const { stdout } = await execFileAsync('/usr/sbin/lsof', args).catch(
    // It exits with 1 when any of the processes has nothing to show.
    (error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }),
  )
  let pid = 0
  return stdout.split('\n').flatMap((line) => {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    const match = /^n(.+):(\d+)$/.exec(line)
    if (!match) return []
    return [{ pid, address: match[1]!.replace(/^\[|\]$/g, ''), port: Number(match[2]) }]
  })
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Whether /proc/<pid>/status proves that nothing in the process handles the signal.
 * The opposite proves little: the runtimes of Go and Java always have a handler.
 */
export function hasNoHandler(status: string, signal: NodeJS.Signals): boolean {
  const caught = /^SigCgt:\s*([0-9a-f]+)/m.exec(status)?.[1]
  if (caught === undefined) return false
  return ((BigInt(`0x${caught}`) >> BigInt(constants.signals[signal] - 1)) & 1n) === 0n
}
