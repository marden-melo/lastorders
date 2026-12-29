# I told five Node.js servers to stop. Two of them did not

By [Marden Melo](https://github.com/marden-melo), December 29, 2026. [Português](stopping-node-servers.pt-BR.md)

Every deploy stops the old version of your app. The platform sends it a signal, SIGTERM, and a good server finishes what it is doing and ends. I wanted to know which ones do it without any code of mine, so I built the smallest app I could on five popular servers and ran two tests.

## Test 1: five requests halfway

I sent the signal with 5 requests in progress, each on its own connection.

| Server                                           | Requests answered | Process           |
| ------------------------------------------------ | ----------------- | ----------------- |
| Next.js 16.5.3, `next start`                     | 5 of 5            | ended after 1.0 s |
| React Router 8.5.5, `react-router-serve`         | 5 of 5            | ended after 1.0 s |
| SvelteKit, `@sveltejs/adapter-node` 6.0.8        | 5 of 5            | ended after 1.0 s |
| Nitro 3.0.26122300                               | 5 of 5            | ended after 1.0 s |
| Astro, `@astrojs/node` 11.2.3 in standalone mode | **0 of 5**        | ended after 3 ms  |

Astro drops the requests because it has no handler for SIGTERM, so Node.js ends on the spot. There is [a pull request](https://github.com/withastro/astro/pull/17655) that fixes it.

If I had stopped here, I would have said that the other four get it right.

## Test 2: connections that stay busy

In production there is almost always a proxy in front of the app, and it usually reuses its connections. So I ran the test again with 2 clients that send one request after another, each always on the same connection.

| Server                                    | After the signal                                     |
| ----------------------------------------- | ---------------------------------------------------- |
| Next.js 16.5.3                            | **still running after 30 s**, answering new requests |
| React Router 8.5.5                        | **still running after 30 s**, answering new requests |
| Nitro 3.0.26122300                        | ended after 5.1 s and cut 2 requests                 |
| SvelteKit, `@sveltejs/adapter-node` 6.0.8 | ended after 1.0 s, cut nothing                       |
| Astro with the pull request               | ended after 1.0 s, cut nothing                       |

Kubernetes waits 30 seconds by default before it kills the process. `docker stop` waits 10. Whoever is being served at that moment gets no answer.

Nitro gets away because it has a limit of 5 seconds, which you can change with `SERVER_SHUTDOWN_TIMEOUT`.

## Why it happens

Both call `server.close()`. It refuses new connections and closes the ones that are idle at that moment. A connection in use stays open, and the client can send another request on it. And another. As long as they arrive less than 5 seconds apart, the default limit in Node.js 24, the server does not finish.

The fix is to tell the client, in each response, that the connection is over:

```js
process.once('SIGTERM', () => {
  server.prependListener('request', (req, res) => {
    res.setHeader('Connection', 'close')
  })
  server.close(() => process.exit())
})
```

With it, both ended after 3.1 s and cut no request. For Next.js I measured version 16.6.0-canary.39.

- **React Router:** I opened [a pull request](https://github.com/remix-run/react-router/pull/16029).
- **Next.js:** the fix and its test are [in my fork](https://github.com/marden-melo/next.js/commit/fbc897ad8135626b7ae2d3ae1e66a0da504e99df). Without the fix, the new test fails: the server is still running after 60 s.

If you write your own server with `node:http` or Express, check that it does this.

## Until the Astro fix is released

This file passes both tests:

```js
// server.mjs, started with: node server.mjs
process.env.ASTRO_NODE_AUTOSTART = 'disabled'
const { startServer } = await import('./dist/server/entry.mjs')
const { server } = startServer()

process.once('SIGTERM', () => {
  server.server.prependListener('request', (req, res) => {
    res.setHeader('Connection', 'close')
  })
  server.server.close(() => process.exit())
})
```

My first version of it did not have the `Connection` line. It passed test 1 and never finished test 2.

## What else keeps the process alive

An open database connection keeps Node.js running even after the last request. React Router has [a report of it](https://github.com/remix-run/react-router/issues/16024) with PostgreSQL. Close the pool after the last request, or call `process.exit()`.

## Test yours

I use [lastorders](https://github.com/marden-melo/lastorders), a free tool that I wrote and that works with any language:

```sh
npx lastorders --busy --slow /report -- node server.js
```

`--slow` is a page of yours that takes 200 ms or more. `--busy` adds test 2, since version 0.3.0.

I measured on macOS with Node.js 24.21, on a page that takes 2 seconds. If you get a different result, I would like to see it.
