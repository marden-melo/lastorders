import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import type { Report } from '../src/report.ts'

export const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
export const serverFile = fileURLToPath(new URL('server.ts', import.meta.url))
export const server = (...args: string[]) => [process.execPath, serverFile, ...args]

export function start(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env } })
}

export async function finish(child: ReturnType<typeof start>) {
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (data) => (stdout += data))
  child.stderr.on('data', (data) => (stderr += data))
  await once(child, 'close')
  return { code: child.exitCode, stdout, stderr }
}

export const lastorders = (args: string[], env?: NodeJS.ProcessEnv) => finish(start(args, env))

export async function report(args: string[], env?: NodeJS.ProcessEnv) {
  const { code, stdout, stderr } = await lastorders(['--json', ...args], env)
  if (code === 2) throw new Error(stderr)
  return { code, ...(JSON.parse(stdout) as Report) }
}

// Long enough for a slow computer, and still quick when nothing goes wrong.
export const DRAIN = ['drain', '1500']
export const WINDOW = ['--window', '0.6']
export const windows = process.platform === 'win32'
export const together = { concurrency: 4, skip: windows }
export const ids = ({ findings }: Report) => findings.map(({ id }) => id)

export async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  await once(probe, 'close')
  return port
}
