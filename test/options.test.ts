import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { DRAIN, freePort, lastorders, report, server, WINDOW, windows } from './helpers.ts'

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
    [['--busy', '--', 'node'], /--busy needs --slow too/],
  ] as const) {
    test(args.join(' '), async () => {
      const { code, stderr } = await lastorders([...args])
      assert.equal(code, 2)
      assert.match(stderr, message)
      assert.equal(stderr.trim().split('\n').length, 1)
    })
  }

  test('uses the URL it is given', { skip: windows }, async () => {
    const port = await freePort()
    const args = [...WINDOW, '--url', `localhost:${port}/missing`, '--', ...server(...DRAIN)]
    const seen = await report(args, { TEST_PORT: String(port) })
    assert.equal(seen.url, `http://localhost:${port}/missing`)
    assert.equal(seen.code, 0)
  })

  test(
    'finds the port for a path, and says if the page is not real',
    { skip: windows },
    async () => {
      const seen = await report([...WINDOW, '--url', '/missing', '--', ...server(...DRAIN)])
      assert.match(seen.url, /^http:\/\/localhost:\d+\/missing$/)
      assert.equal(seen.status, 404)
      assert.match(seen.notes.join(), /answers 404/)
    },
  )

  test('a path with accents is sent as a browser does', { skip: windows }, async () => {
    const paths = ['--url', '/relatório–2026?q=é', '--slow', '/slow?q=ação']
    const seen = await report([...WINDOW, ...paths, '--', ...server(...DRAIN)])
    assert.equal(seen.status, 200)
    assert.match(seen.url, /\/relat%C3%B3rio%E2%80%932026\?q=%C3%A9$/)
    assert.equal(seen.requests.inProgress.answered, 5)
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
