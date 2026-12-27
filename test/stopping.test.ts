import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isRunning } from '../src/processes.ts'
import { DRAIN, finish, freePort, ids, report, server, start, together, WINDOW } from './helpers.ts'

const fakeDocker = fileURLToPath(new URL('fake-docker.ts', import.meta.url))

describe('how the process stops', together, () => {
  const quick = [...WINDOW, '--grace', '1.5']

  test('a server that ignores the signal is killed', async () => {
    const seen = await report([...quick, '--', ...server('ignore')])
    assert.equal(seen.code, 1)
    assert.deepEqual(ids(seen), ['killed-at-grace-period'])
    assert.match(seen.findings[0]!.detail, /as if nothing had happened/)
    assert.equal(seen.process.stoppedByItself, false)
    assert.equal(isRunning(seen.process.pid), false)
  })

  test('a server that waits for idle connections', async () => {
    const seen = await report([...quick, '--', ...server('wait-for-idle')])
    assert.ok(ids(seen).includes('killed-at-grace-period'))
    assert.match(seen.findings[0]!.detail, /most likely it was waiting for them/i)
  })

  test('a server that ends a little late was not waiting for idle connections', async () => {
    for (const late of ['drain', 'finish-a-job']) {
      const seen = await report([...quick, '--', ...server(late, '2000')])
      assert.deepEqual(ids(seen), ['killed-at-grace-period'])
      assert.doesNotMatch(seen.findings[0]!.detail, /most likely/i)
    }
  })

  test('a server that ignores the signal with a slow page is still answering', async () => {
    const url = ['--url', `http://localhost:${await freePort()}/slow?ms=1500`]
    const TEST_PORT = new URL(url[1]!).port
    const seen = await report([...quick, ...url, '--', ...server('ignore')], { TEST_PORT })
    assert.match(seen.findings[0]!.detail, /as if nothing had happened/)
  })

  test('a server that closes the port but does not end', async () => {
    const seen = await report([...quick, '--', ...server('forget-a-timer')])
    assert.match(seen.findings[0]!.detail, /something kept it from ending/)
  })

  test('a shell that does not pass the signal on', async () => {
    const line = `echo starting; ${server(...DRAIN)
      .map((part) => `'${part}'`)
      .join(' ')}; echo done`
    const seen = await report([...WINDOW, '--slow', '/slow', '--', 'sh', '-c', line])
    assert.equal(seen.code, 1)
    assert.deepEqual(ids(seen), ['server-left-running'])
    assert.notEqual(seen.process.server!.pid, seen.process.pid)
    assert.match(seen.process.server!.command, /server\.ts drain/)
    assert.equal(isRunning(seen.process.server!.pid), false)
  })

  test('a program that passes the signal on is not to blame', async () => {
    const wrapper = `const child = require('child_process').spawn(process.execPath, process.argv.slice(1))
      process.on('SIGTERM', () => child.kill('SIGTERM'))
      child.on('exit', (code) => process.exit(code))`
    const args = [process.execPath, '-e', wrapper, '--', ...server(...DRAIN).slice(1)]
    const seen = await report([...WINDOW, '--slow', '/slow', '--', ...args])
    assert.deepEqual(ids(seen), [])
    assert.match(seen.process.server!.command, /server\.ts drain/)
  })

  test('sends another signal when asked', async () => {
    const args = [...WINDOW, '--signal', 'int', '--', ...server('only-sigint', '1500')]
    const seen = await report(args)
    assert.equal(seen.code, 0)
    assert.equal(seen.signal, 'SIGINT')
  })

  test('leaves nothing behind, even in another process group', async () => {
    const seen = await report([...quick, '--', ...server('child-in-another-group')])
    assert.equal(isRunning(seen.process.pid), false)
    assert.equal(isRunning(seen.process.server!.pid), false)
  })

  test('Ctrl+C stops the server too', async () => {
    const child = start(['--logs', '--window', '20', '--', ...server(...DRAIN)], { TEST_PID: '1' })
    const [text] = (await once(child.stderr, 'data')) as [Buffer]
    const pid = Number(/pid (\d+)/.exec(text.toString())![1])
    assert.equal(isRunning(pid), true)
    child.kill('SIGINT')
    const { code, stdout } = await finish(child)
    assert.equal(code, 130)
    assert.equal(stdout, '')
    assert.equal(isRunning(pid), false)
  })

  /** Interrupts lastorders while its container is still to be created, `after` ms from there. */
  const interruptWithFakeDocker = async (t: TestContext, after: number, errors = 0) => {
    const folder = mkdtempSync(join(tmpdir(), 'lastorders-'))
    t.after(() => rmSync(folder, { recursive: true }))
    const file = (name: string) => join(folder, name)
    writeFileSync(file('docker'), `#!/bin/sh\nexec '${process.execPath}' '${fakeDocker}' "$@"\n`)
    chmodSync(file('docker'), 0o755)
    writeFileSync(file('errors'), String(errors))
    const child = start(['--', file('docker'), 'run', 'my-app'], { FAKE_DOCKER: folder })
    const ending = finish(child)
    while (!existsSync(file('asked'))) await sleep(20)
    child.kill('SIGINT')
    await sleep(after)
    writeFileSync(file('created'), '')
    assert.equal((await ending).code, 130)
    return existsSync(file('created'))
  }

  test('waits for a container that Docker is slow to create, to remove it', async (t) => {
    assert.equal(await interruptWithFakeDocker(t, 4000), false)
  })

  test('asks again when Docker fails to say if there is a container', async (t) => {
    assert.equal(await interruptWithFakeDocker(t, 0, 6), false)
  })

  for (const [signal, expected] of [
    ['SIGTERM', 143],
    ['SIGQUIT', 131],
  ] as const) {
    test(`kills the server when lastorders itself gets ${signal}`, async (t) => {
      const args = ['--logs', '--window', '20', '--', ...server(...DRAIN)]
      const child = start(args, { TEST_PID: '1' })
      const [text] = (await once(child.stderr, 'data')) as [Buffer]
      const pid = Number(/pid (\d+)/.exec(text.toString())![1])
      t.after(() => isRunning(pid) && process.kill(pid, 'SIGKILL'))
      child.kill(signal)
      assert.equal((await finish(child)).code, expected)
      assert.equal(isRunning(pid), false)
    })
  }

  test('other processes are left alone', async (t) => {
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    t.after(() => other.kill('SIGKILL'))
    await report([...WINDOW, '--', ...server('close')])
    assert.equal(other.exitCode ?? other.signalCode, null)
  })
})
