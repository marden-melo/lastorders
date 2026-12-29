import assert from 'node:assert/strict'
import { test } from 'node:test'
import { makeReport } from '../src/report.ts'
import type { Observation } from '../src/run.ts'
import { comparedWith } from '../src/traffic.ts'
import type { Outcome, Result } from '../src/traffic.ts'

const at = (endedAt: number, outcome: Outcome = 'answered', status = 200): Result => ({
  outcome,
  startedAt: endedAt - 5,
  endedAt,
  ...(outcome === 'answered' || outcome === 'error' ? { status } : {}),
})
const refused = (...times: number[]) => times.map((time) => at(time, 'refused'))

const see = (seen: Partial<Observation>): Observation => ({
  command: 'node server.js',
  url: 'http://localhost:3000/',
  status: 200,
  signal: 'SIGTERM',
  windowMs: 1500,
  graceMs: 30_000,
  container: false,
  inProgress: [],
  slowPage: { path: '/', takesMs: 2 },
  reused: [],
  connections: { open: 5, closedByServer: 5 },
  busy: undefined,
  fresh: [],
  root: { pid: 1, command: 'node server.js' },
  server: undefined,
  serverLeftRunning: false,
  exit: { at: 700, code: 0, signal: null },
  sizeUnknown: false,
  atTheEnd: undefined,
  ...seen,
})
const cause = (seen: Partial<Observation>) => makeReport(see(seen)).findings[0]!

test('a computer too busy to notice the end does not change the cause', () => {
  // The port closed as the server ended, and lastorders heard of the end much later.
  const fresh = [at(650), ...refused(750, 850, 950)]
  for (const end of [745, 900, 1100]) {
    const { title } = cause({ fresh, exit: { at: end, code: 0, signal: null } })
    assert.match(title, /^The server ended after/)
  }
})

test('a server that answers or stays after its port closed was still running', () => {
  const stopped = /^The server stopped accepting connections before it ended/
  const late = { exit: { at: 1200, code: 0, signal: null } }
  assert.match(cause({ fresh: refused(50, 150), inProgress: [at(400)] }).title, stopped)
  const { id, title } = cause({ fresh: refused(50, 150, 250, 350, 450, 550), ...late })
  assert.equal(id, 'new-requests-lost')
  assert.match(title, stopped)
  assert.equal(
    cause({ fresh: refused(50, 150), exit: { at: 20, code: 0, signal: null } }).id,
    'ended-at-once',
  )
})

test('a page got worse only if it worked before, and not because of too many requests', () => {
  const now = (before: number, status: number) =>
    comparedWith(before, at(100, 'answered', status)).outcome
  assert.equal(now(200, 404), 'error')
  assert.equal(now(302, 401), 'error')
  assert.equal(now(200, 302), 'answered')
  assert.equal(now(404, 404), 'answered')
  assert.equal(now(200, 429), 'answered')
})

test('says when the server ended with an error, although nothing was lost', () => {
  const notes = (code: number) => {
    const report = makeReport(see({ fresh: [at(50)], exit: { at: 700, code, signal: null } }))
    assert.equal(report.ok, true)
    return report.notes.join()
  }
  assert.match(notes(1), /ended with exit code 1\./)
  assert.equal(notes(0), '')
  assert.equal(notes(143), '')
})

test('the end of docker run says nothing about when the server in it ended', () => {
  const exit = { at: 1200, code: 0, signal: null }
  const fresh = [at(50), ...refused(150, 250, 350, 450, 550, 650)]
  assert.match(cause({ fresh, exit, container: true }).title, /^New requests were lost from 150 ms/)
})
