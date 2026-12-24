import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { dirname } from 'node:path'
import { describe, test } from 'node:test'
import { DRAIN, finish, ids, report, serverFile, start, WINDOW } from './helpers.ts'

// CI pulls it before the tests. Here they only run if you already have it.
const IMAGE = 'node:24-slim'
const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' })
const missing = docker('image', 'inspect', IMAGE).status !== 0

const container = (options: string[], command: string[]) => [
  ...['docker', 'run', '--rm', '-p', '127.0.0.1::3000', '-e', 'TEST_PORT=3000'],
  ...['-e', 'TEST_HOST=0.0.0.0', '-v', `${dirname(serverFile)}:/app:ro`, '-w', '/app'],
  ...[...options, IMAGE, ...command],
]
const node = (...args: string[]) => ['node', 'server.ts', ...args]
const LABEL = 'lastorders-test'

describe('in a container', { concurrency: 3, skip: missing && `no image ${IMAGE}` }, () => {
  const run = (name: string, options: string[], command: string[], ...grace: string[]) =>
    report([
      ...[...WINDOW, ...grace, '--slow', '/slow', '--'],
      ...container(['--label', `${LABEL}=${name}`, ...options], command),
    ])
  const left = (name: string) =>
    docker('ps', '--all', '--quiet', '--filter', `label=${LABEL}=${name}`).stdout

  test('a server that stops well', async () => {
    const seen = await run('good', [], node(...DRAIN))
    assert.deepEqual(ids(seen), [])
    assert.equal(seen.process.exitCode, 0)
  })

  test('a first process with no handler ignores the signal, and nothing is left', async () => {
    const seen = await run('bare', [], node('none'), '--grace', '4')
    assert.deepEqual(ids(seen), ['killed-at-grace-period'])
    assert.match(seen.findings[0]!.detail, /ignores a signal that it does not handle/)
    assert.equal(left('bare'), '')
  })

  test('a shell as the first process', async () => {
    const shell = ['sh', '-c', `${node(...DRAIN).join(' ')}; echo done`]
    const seen = await run('shell', [], shell, '--grace', '4')
    assert.deepEqual(ids(seen), ['killed-at-grace-period'])
    assert.equal(seen.process.pid, 1)
    assert.match(seen.process.server!.command, /^node server\.ts drain/)
  })

  test('an init is not to blame', async () => {
    const seen = await run('init', ['--init'], node(...DRAIN))
    assert.deepEqual(ids(seen), [])
    assert.equal(seen.process.server, null)
  })

  test('Ctrl+C at any moment leaves no container', async () => {
    const moments = [300, 600, 1000, 2000].map(async (ms) => {
      const label = ['--label', `${LABEL}=interrupted`]
      const child = start(['--', ...container(label, node('ignore'))])
      const ending = finish(child)
      await sleep(ms)
      child.kill('SIGINT')
      // The first one can come before lastorders is ready for it, and then nothing had started.
      assert.ok([130, null].includes((await ending).code))
    })
    await Promise.all(moments)
    assert.equal(left('interrupted'), '')
  })

  test('uses the signal that the image asks for', async () => {
    const seen = await run('stop-signal', ['--stop-signal', 'SIGINT'], node('only-sigint', '1500'))
    assert.equal(seen.signal, 'SIGINT')
    assert.deepEqual(ids(seen), [])
  })
})
