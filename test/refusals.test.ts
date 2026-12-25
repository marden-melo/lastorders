import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import { lastorders, server, serverFile, together, windows } from './helpers.ts'

test('says on Windows that there is nothing to test there', { skip: !windows }, async () => {
  const { code, stderr } = await lastorders(server('close'))
  assert.equal(code, 2)
  assert.match(stderr, /Windows has no SIGTERM/)
})

describe('what cannot be tested', together, () => {
  const refused = async (args: string[], message: RegExp, env?: NodeJS.ProcessEnv) => {
    const { code, stdout, stderr } = await lastorders(args, env)
    assert.match(stderr, message)
    assert.equal(code, 2)
    assert.equal(stdout, '')
  }

  test('a command that does not exist', () =>
    refused(['--', 'no-such-command'], /There is no command "no-such-command"\.\n$/))
  test('a command written in a way that does not work', async () => {
    await refused(['--', 'node server.js'], /without quotes/)
    await refused(['--', 'PORT=3000', 'node', 'server.js'], /Set variables before lastorders/)
  })
  test('a file that is not a program', () =>
    refused(['--', serverFile], /server\.ts is not a file that can be run/))
  test('a URL with the wrong port', () =>
    refused(
      ['--start-timeout', '6', '--url', 'http://localhost:1', ...server('close')],
      /Nothing answered at http:\/\/localhost:1\/ within 6 s\. The command opened port \d+/,
    ))
  test('a server that crashes shows what it printed', () =>
    refused(server('crash'), /exit code 4 before the server answered[^]*no database here/))
  test('a server that crashes on the first request', () =>
    refused(server('crash-on-request'), /exit code 3/))
  test('a command that opens no port', () =>
    refused(['--start-timeout', '1', ...server('silent')], /opened no port within 1 s/))
  test('a port that does not speak HTTP', () =>
    refused(['--start-timeout', '5', ...server('not-http')], /gave no HTTP answer/))
  test('a page that always fails', () =>
    refused(['--start-timeout', '5', ...server('broken')], /answers 500 at \//))
  test('a page that never ends', () =>
    refused(['--start-timeout', '5', ...server('stream')], /never ends/))
  test('a server that takes one connection at a time', () =>
    refused(
      ['--start-timeout', '5', ...server('one-at-a-time')],
      /answered 1 of 5 connections .* waiting for 5 s\. It may take only one connection/,
    ))
  test('two ports', () =>
    refused(server('two-ports'), /Choose one: --url http:\/\/localhost:\d+ or/))
  test('a slow page that does not exist', () =>
    refused(['--slow', '/missing', ...server('close')], /\/missing, answered 404/))
  test('a slow page that is fast', () =>
    refused(['--slow', '/', ...server('close')], /--slow needs a page that takes at least 200 ms/))
  test('a slow page that is only slow at first', () =>
    refused(['--slow', '/slow-at-first', ...server('close')], /came before the signal/))
  test('a server that ends with no error', () =>
    refused(['--', process.execPath, '-e', '0'], /or is its port already in use\?/))
  test('a server that goes to the background', () =>
    refused(
      ['--slow', '/slow', ...server('go-to-the-background')],
      /exit code 0 before .* Did it go to the background/,
    ))
  test('another computer', () =>
    refused(['--url', 'http://192.0.2.1', ...server('close')], /is not this computer/))

  test('a port that is already in use', async (t) => {
    const other = createServer().listen(0, '127.0.0.1')
    t.after(() => other.close())
    await once(other, 'listening')
    const { port } = other.address() as AddressInfo
    await refused(['--url', `http://127.0.0.1:${port}`, ...server('close')], /already using port/)
  })

  test('with --json, the reason is JSON too', async () => {
    const { code, stdout } = await lastorders(['--json', ...server('crash')])
    assert.equal(code, 2)
    const { ok, error, output } = JSON.parse(stdout)
    assert.equal(ok, null)
    assert.match(error, /exit code 4/)
    assert.match(output, /no database here/)
  })
})
