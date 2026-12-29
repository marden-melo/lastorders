import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { DRAIN, freePort, ids, report, server, together, WINDOW } from './helpers.ts'

describe('what happens to the requests', together, () => {
  test('a server that keeps answering, then waits, loses nothing', async () => {
    const seen = await report([...WINDOW, '--slow', '/slow', '--', ...server(...DRAIN)])
    assert.deepEqual(ids(seen), [])
    assert.equal(seen.code, 0)
    const { inProgress, reusedConnections, newConnections } = seen.requests
    assert.equal(inProgress.sent, 5)
    assert.equal(inProgress.answered, 5)
    assert.ok(reusedConnections.sent > 0 && reusedConnections.lost === 0)
    assert.ok(newConnections.sent > 0 && newConnections.lost === 0)
    assert.equal(seen.process.exitCode, 0)
    assert.ok(seen.process.afterMs! >= 1500)
  })

  test('server.close() alone finishes what is open and refuses the rest', async () => {
    const seen = await report([...WINDOW, '--slow', '/slow', '--', ...server('close')])
    assert.equal(seen.code, 1)
    assert.deepEqual(ids(seen), ['new-requests-lost'])
    assert.match(seen.findings[0]!.title, /stopped accepting connections before it ended/)
    assert.equal(seen.requests.inProgress.lost, 0)
    assert.equal(seen.requests.newConnections.answered, 0)
    assert.equal(seen.requests.reusedConnections.lost, 0)
    assert.equal(seen.requests.reusedConnections.closedByServer, 5)
  })

  test('without traffic after the signal, server.close() is enough', async () => {
    const seen = await report(['--window', '0', '--slow', '/slow', '--', ...server('close')])
    assert.equal(seen.code, 0)
    assert.equal(seen.requests.inProgress.answered, 5)
    assert.match(seen.requests.newConnections.notObserved!, /--window 0/)
  })

  test('a server with no handler loses everything', async () => {
    const seen = await report([...WINDOW, '--slow', '/slow', '--', ...server('none')])
    assert.equal(seen.code, 1)
    assert.deepEqual(ids(seen), ['ended-at-once'])
    assert.equal(seen.requests.inProgress.lost, 5)
    assert.equal(seen.process.exitSignal, 'SIGTERM')
    assert.match(seen.findings[0]!.detail, /left 5 requests in progress/)
  })

  test('a handler that exits at once cuts the requests in progress', async () => {
    const seen = await report([...WINDOW, '--slow', '/slow', '--', ...server('exit-now')])
    assert.deepEqual(ids(seen), ['ended-at-once'])
    assert.equal(seen.process.exitCode, 0)
  })

  test('a server that keeps answering but does not wait for what is open', async () => {
    const args = ['--window', '0.3', '--slow', '/slow?ms=2000', '--']
    const seen = await report([...args, ...server('drain-then-cut', '600')])
    assert.deepEqual(ids(seen), ['in-progress-cut'])
    assert.equal(seen.requests.inProgress.lost, 5)
  })

  test('requests that arrived late and were cut count as in progress', async () => {
    const url = ['--url', '/slow?ms=1200', '--window', '0.5']
    const seen = await report([...url, '--', ...server('drain-then-cut', '900')])
    assert.deepEqual(ids(seen), ['in-progress-cut'])
    assert.ok(seen.requests.newConnections.lost > 0)
  })

  test('a server that keeps answering, but not for long enough', async () => {
    const args = ['--window', '1.5', '--slow', '/slow', '--', ...server('drain', '700')]
    const seen = await report(args)
    assert.deepEqual(ids(seen), ['new-requests-lost'])
    assert.ok(seen.requests.newConnections.answered > 0)
    assert.match(seen.findings[0]!.title, /^The server ended after/)
    assert.match(seen.findings[0]!.fix, /^keep answering for longer/)
  })

  test('a server that ends with the same signal may have handled it', async () => {
    const args = [...WINDOW, '--slow', '/slow', '--', ...server('close-then-signal-again')]
    const seen = await report(args)
    assert.equal(seen.process.exitSignal, 'SIGTERM')
    assert.deepEqual(ids(seen), ['new-requests-lost'])
    assert.deepEqual(seen.notes, [])
  })

  test('an answer of 503 while leaving is a lost request', async () => {
    const seen = await report([...WINDOW, '--', ...server('refuse-politely', '1500')])
    assert.deepEqual(ids(seen), ['new-requests-lost'])
    assert.ok(seen.requests.newConnections.how.error)
    assert.match(seen.findings[0]!.title, /answered with an error/)
  })

  test('a page that worked and is not found while leaving is a lost request', async () => {
    const forgets = server('forget-the-pages', '1500')
    const seen = await report([...WINDOW, '--', ...forgets])
    assert.equal(seen.code, 1)
    assert.deepEqual(ids(seen), ['new-requests-lost'])
    assert.equal(seen.requests.newConnections.answered, 0)
    // One that was never there did not get worse, even if the page in --slow works.
    const args = ['--url', '/missing', '--slow', '/slow', '--', ...forgets]
    assert.equal((await report([...WINDOW, ...args])).code, 0)
  })

  test('a page that was only missing while the server started did work', async () => {
    const port = String(await freePort())
    const url = ['--url', `http://127.0.0.1:${port}/`]
    const args = [...WINDOW, ...url, '--', ...server('late-pages', '1500')]
    const seen = await report(args, { TEST_PORT: port })
    assert.equal(seen.status, 200)
    assert.equal(seen.code, 1)
    assert.equal(seen.requests.newConnections.answered, 0)
  })

  test('an answer without a length that was cut is a lost request', async () => {
    const args = ['--window', '0', '--slow', '/no-length', '--']
    const cut = await report([...args, ...server('exit-now')])
    assert.equal(cut.code, 1)
    assert.deepEqual(cut.requests.inProgress.how, { cut: 5 })
    const whole = await report([...args, ...server('close')])
    assert.equal(whole.code, 0)
    assert.deepEqual(whole.notes, [])
  })

  test('says when it cannot tell if an answer was cut', async () => {
    const pages = ['--url', '/no-length?more=50', '--slow', '/no-length?changes']
    const seen = await report(['--window', '0', ...pages, '--', ...server('exit-now')])
    assert.equal(seen.requests.inProgress.lost, 0)
    assert.match(seen.notes.join(), /do not say how long they are/)
  })

  test('connections that are cut when they are used again', async () => {
    const seen = await report([...WINDOW, '--', ...server('cut-open-connections', '1500')])
    assert.deepEqual(ids(seen), ['reused-connections-cut'])
    assert.equal(seen.requests.newConnections.lost, 0)
    assert.equal(seen.requests.reusedConnections.how.closed, 5)
  })

  test('a server without keep-alive has no connections to use again', async () => {
    const seen = await report([...WINDOW, '--', ...server('no-keep-alive', '1500')])
    assert.equal(seen.code, 0)
    assert.match(seen.requests.reusedConnections.notObserved!, /closes the connection/)
  })

  test('uses the address that localhost leads to, if there are two', async () => {
    const args = ['--window', '0', '--slow', '/slow', '--', ...server('two-addresses')]
    assert.deepEqual(ids(await report(args)), [])
  })

  test('a page that took longer only once is still caught halfway', async () => {
    const args = [...WINDOW, '--slow', '/slower-once', '--', ...server(...DRAIN)]
    const seen = await report(args)
    assert.equal(seen.requests.inProgress.answered, 5)
  })

  test('a page that is too fast is not counted as tested', async () => {
    const seen = await report([...WINDOW, '--', ...server(...DRAIN)])
    assert.equal(seen.code, 0)
    assert.equal(seen.requests.inProgress.sent, 0)
    assert.match(seen.requests.inProgress.notObserved!, /too fast/)
  })

  const busy = [...WINDOW, '--busy', '--slow', '/slow', '--grace', '4', '--']

  test('a server that tells busy clients to leave ends by itself', async () => {
    const seen = await report([...busy, ...server('say-close', '1500')])
    assert.deepEqual(ids(seen), [])
    const { sent, answered, closedByServer } = seen.requests.busyConnections!
    assert.ok(sent >= 2)
    assert.equal(answered, sent)
    assert.equal(closedByServer, 2)
  })

  test('server.close() waits for clients that never stop', async () => {
    const seen = await report([...busy, ...server('close')])
    assert.deepEqual(ids(seen), ['killed-at-grace-period'])
    assert.match(seen.findings[0]!.detail, /2 clients went on using the connections/)
    assert.match(seen.findings[0]!.fix, /"Connection: close"/)
    assert.equal(seen.requests.busyConnections!.closedByServer, 0)
  })

  test('a server that is not waiting for busy clients is not told that it was', async () => {
    const seen = await report([...busy, ...server('forget-a-timer')])
    assert.deepEqual(ids(seen), ['killed-at-grace-period'])
    assert.doesNotMatch(seen.findings[0]!.detail, /went on using/)
  })

  test('a server that answers busy clients with an error', async () => {
    const seen = await report([...busy, ...server('refuse-on-open')])
    assert.deepEqual(ids(seen), ['new-requests-lost', 'busy-connections-cut'])
    assert.equal(seen.requests.busyConnections!.how.error, 2)
    assert.match(seen.findings[1]!.title, /got an error as the answer/)
  })

  test('a server that ends while clients still use their connections', async () => {
    const seen = await report([...busy, ...server('drain-then-cut', '1500')])
    assert.deepEqual(ids(seen), ['busy-connections-cut'])
    assert.equal(seen.requests.busyConnections!.lost, 2)
    assert.equal(seen.requests.inProgress.lost, 0)
  })
})
