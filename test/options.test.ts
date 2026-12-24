import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import { DRAIN, lastorders, report, server, WINDOW, windows } from './helpers.ts'

describe('the command line', () => {
  for (const [args, message] of [
    [['--slow', '/report'], /Say how to start the server/],
    [['--slow', 'report', '--', 'node'], /--slow needs a path/],
    [['--window', 'soon', '--', 'node'], /--window needs a number of seconds/],
    [
      ['--window', '9', '--grace', '9', '--', 'node'],
      /--window \(9\) has to be shorter than --grace \(9\)/,
    ],
    [['--window', '--', 'node'], /--window needs a value/],
    [['--json=yes', '--', 'node'], /--json takes no value/],
    [['--signal', 'STOP IT', '--', 'node'], /There is no signal STOP IT/],
    [['--url', 'https://localhost', '--', 'node'], /only speaks http/],
    [['--windows', '--', 'node'], /There is no --windows/],
  ] as const) {
    test(args.join(' '), async () => {
      const { code, stderr } = await lastorders([...args])
      assert.equal(code, 2)
      assert.match(stderr, message)
      assert.equal(stderr.trim().split('\n').length, 1)
    })
  }

  test('uses the URL it is given', { skip: windows }, async () => {
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const { port } = probe.address() as AddressInfo
    probe.close()
    await once(probe, 'close')
    const args = [...WINDOW, '--url', `localhost:${port}/missing`, '--', ...server(...DRAIN)]
    const seen = await report(args, { TEST_PORT: String(port) })
    assert.equal(seen.url, `http://localhost:${port}/missing`)
    assert.equal(seen.code, 0)
  })

  test('--help and --version', async () => {
    assert.match((await lastorders(['--help'])).stdout, /lastorders -- node server\.js/)
    assert.match((await lastorders(['--version'])).stdout, /^\d+\.\d+\.\d+\n$/)
  })
})

test('the output is readable without color', { skip: windows }, async () => {
  const { stdout } = await lastorders([...WINDOW, '--slow', '/slow', '--', ...server('close')])
  assert.ok(!stdout.includes('\u001b'))
  assert.match(stdout, /^In progress +5 of 5 answered$/m)
  assert.match(stdout, /^New connections +0 of \d+ answered\. refused, first at \d+ ms$/m)
  assert.ok(stdout.split('\n').every((line) => line.length <= 80 || line.includes('/')))
})
