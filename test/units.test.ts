import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Container, readInside, readSignal } from '../src/container.ts'
import { readUrl, resolveUrl } from '../src/find.ts'
import { wrap } from '../src/format.ts'
import { familyOf, hasNoHandler, parseProcNet } from '../src/processes.ts'
import type { Process } from '../src/processes.ts'

const item = (pid: number, parent: number, group: number, started = 'noon'): Process => ({
  pid,
  parent,
  group,
  started,
  command: `command ${pid}`,
})

describe('the family of a process', () => {
  const pids = (list: Process[]) => list.map(({ pid }) => pid)

  test('has its children, grandchildren and its group', () => {
    const all = [
      item(1, 0, 1),
      item(10, 1, 10),
      item(12, 11, 12),
      item(11, 10, 10),
      item(13, 1, 10),
    ]
    assert.deepEqual(pids(familyOf(10, all)), [10, 12, 11, 13])
  })

  test('keeps those it knew, but not a new process with an old pid', () => {
    const known = [item(20, 10, 20), item(21, 10, 21)]
    const all = [item(20, 1, 20), item(21, 1, 21, 'later')]
    assert.deepEqual(pids(familyOf(10, all, known)), [20])
  })

  test('does not take in a stranger that got the pid of the root', () => {
    const known = [item(10, 1, 10), item(11, 10, 10)]
    const all = [item(10, 1, 10, 'later'), item(12, 10, 10, 'later'), item(11, 1, 10)]
    assert.deepEqual(pids(familyOf(10, all, known)), [11])
  })
})

test('reads the open ports of Linux', () => {
  const text = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1
   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222 1
   2: 0100007F:0BB8 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 333 1
   3: 00000000000000000000000001000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 444 1`
  assert.deepEqual(parseProcNet(text), [
    { inode: '111', address: '127.0.0.1', port: 3000 },
    { inode: '222', address: '*', port: 8080 },
    { inode: '444', address: '::1', port: 80 },
  ])
})

test('knows from Linux whether a signal has a handler', () => {
  const status = 'Name:\tnode\nSigIgn:\t0000000000001000\nSigCgt:\t0000000100004002\n'
  assert.equal(hasNoHandler(status, 'SIGTERM'), false)
  assert.equal(hasNoHandler(status, 'SIGHUP'), true)
  assert.equal(hasNoHandler('', 'SIGTERM'), false)
})

test('reads signals in the ways people and images write them', () => {
  for (const text of ['SIGQUIT', 'QUIT', 'sigquit', '3']) assert.equal(readSignal(text), 'SIGQUIT')
  assert.equal(readSignal('SIGRTMIN+3'), undefined)
})

test('reads URLs in the ways people write them', () => {
  const expected = 'http://localhost:3000/'
  for (const text of [expected, 'http://localhost:3000', 'localhost:3000', ':3000', '3000']) {
    assert.equal(String(readUrl(text)), expected)
  }
  assert.equal(readUrl('/products'), '/products')
})

test('accepts the address that a server prints when it listens on all of them', async () => {
  const { targets } = await resolveUrl(readUrl('http://0.0.0.0:3000'))
  assert.deepEqual(targets, [{ address: '0.0.0.0', port: 3000, host: '0.0.0.0:3000' }])
})

test('labels the container to find it later, and touches no other command', () => {
  const { command } = Container.from(['docker', 'run', '--rm', 'my-app'])!
  const [program, run, option, label, ...rest] = command
  assert.deepEqual([program, run, option, rest], ['docker', 'run', '--label', ['--rm', 'my-app']])
  assert.match(label!, /^lastorders=[\w-]{36}$/)
  assert.equal(Container.from(['node', 'run']), undefined)
})

test('finds docker run after the options of docker itself', () => {
  for (const options of [
    ['--log-level', 'error'],
    ['--log-level=error', '-D'],
    ['-c', 'run', '--tls'],
  ]) {
    const { command } = Container.from(['docker', ...options, 'container', 'run', 'my-app'])!
    const label = command.indexOf('--label')
    assert.deepEqual(command.slice(0, label), ['docker', ...options, 'container', 'run'])
    assert.equal(command.at(-1), 'my-app')
  }
})

test('refuses to start containers that it could not stop', () => {
  for (const [command, name] of [
    [['docker', 'compose', 'up'], /"docker compose"/],
    [['/usr/bin/docker', '-c', 'x', 'start', '-a', 'web'], /"docker start"/],
    [['docker-compose', 'up'], /"docker-compose"/],
    [['docker'], /"docker"/],
  ] as const) {
    assert.throws(() => Container.from(command), name)
  }
})

test('wraps text without breaking words', () => {
  assert.deepEqual(wrap('one two three', 7), ['one two', 'three'])
  assert.deepEqual(wrap('/a/very/long/path', 5), ['/a/very/long/path'])
})

describe('the processes of a container', () => {
  const inside = (first: string) => `  sl  local_address rem_address   st
   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  0  0 555 1
process 1 ${first} 
PPid:\t0
lrwx------ 1 root root 64 Jan 1 00:00 0 -> /dev/null
process 7 node app.js 
PPid:\t1
lrwx------ 1 root root 64 Jan 1 00:00 18 -> socket:[555]
process 8 node app.js worker 
PPid:\t7
lrwx------ 1 root root 64 Jan 1 00:00 18 -> socket:[555]
process 30 sh -c for p in 
PPid:\t0
`

  test('finds which one has the port', () => {
    assert.deepEqual(readInside(inside('npm start'), 3000), {
      first: { pid: 1, command: 'npm start' },
      main: { pid: 7, command: 'node app.js' },
    })
    assert.equal(readInside(inside('npm start'), 4000), undefined)
    assert.equal(readInside('', 3000), undefined)
  })

  test('looks past an init, which passes the signal on', () => {
    const { first, main } = readInside(inside('/sbin/docker-init -- node app.js'), 3000)!
    assert.deepEqual(first, main)
  })
})
