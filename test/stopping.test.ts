import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { describe, test } from 'node:test'
import { isRunning } from '../src/processes.ts'
import { DRAIN, finish, ids, report, server, start, together, WINDOW } from './helpers.ts'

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
    assert.match(seen.findings[0]!.detail, /closed its idle connections/)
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

  test('kills the server when lastorders itself is told to stop', async () => {
    const child = start(['--logs', '--window', '20', '--', ...server(...DRAIN)], { TEST_PID: '1' })
    const [text] = (await once(child.stderr, 'data')) as [Buffer]
    child.kill('SIGTERM')
    assert.equal((await finish(child)).code, 143)
    assert.equal(isRunning(Number(/pid (\d+)/.exec(text.toString())![1])), false)
  })

  test('other processes are left alone', async (t) => {
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    t.after(() => other.kill('SIGKILL'))
    await report([...WINDOW, '--', ...server('close')])
    assert.equal(other.exitCode ?? other.signalCode, null)
  })
})
