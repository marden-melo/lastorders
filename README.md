# lastorders

Your server can lose requests in every deploy, and lastorders shows how many, and why, before you ship it.

[![CI](https://github.com/marden-melo/lastorders/actions/workflows/ci.yml/badge.svg)](https://github.com/marden-melo/lastorders/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/lastorders)](https://www.npmjs.com/package/lastorders)

[Português](https://github.com/marden-melo/lastorders/blob/main/README.pt-BR.md)

```sh
npx lastorders -- node server.js
```

It starts your server, sends it the signal that a deploy sends, goes on making requests for 3 seconds, and counts the ones that got no answer. It works with any language, because all it needs is the command.

This is an Express app that does what [its guide](https://expressjs.com/en/advanced/healthcheck-graceful-shutdown.html) says, `server.close()` on `SIGTERM`:

```
$ npx lastorders --slow /report -- node server.js

lastorders  node server.js
SIGTERM to http://localhost:3000/, assuming requests keep arriving for 3 s

In progress       5 of 5 answered
Open connections  closed by the server first, so no request was lost on them
New connections   0 of 30 answered. refused, first at 52 ms
Process           ended after 402 ms with exit code 0

30 of 35 requests were lost.

The server stopped accepting connections before it ended.
  This matters if your load balancer goes on sending requests for a moment,
  until it learns that this server is leaving. The 3 s of this test are a guess.
  Set yours with --window.
  Fix: after the signal, keep answering for a few seconds, and only then stop
  accepting connections. If your platform stops the traffic first, test with
  --window 0.
```

The output is real. So is this one, after the fix:

```js
process.on('SIGTERM', () => {
  setTimeout(() => {
    server.prependListener('request', (req, res) => res.setHeader('Connection', 'close'))
    server.close(() => process.exit())
  }, 5000)
})
```

```
In progress       5 of 5 answered
Open connections  30 of 30 answered
New connections   30 of 30 answered
Process           ended after 5.0 s with exit code 0

No request was lost.
```

A pub calls last orders before it closes: whoever is inside gets served, and then the door shuts.

The 5 seconds are there to outlast the 3 of the test. In production, wait for as long as your platform goes on sending requests.

The header tells each client that the connection is over. Without it, one that never stops sending requests can keep the server running until it is killed. `--busy` tests that.

## Why requests still arrive after the signal

In Kubernetes, the signal and the removal from the load balancer [start at the same time](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/). Nobody waits for the other, so some requests are still sent to a server that already got the signal. `--window` is for how long that goes on here, and its 3 seconds are a guess: a refused connection is only a loss if your load balancer still sends one.

Some setups stop the traffic first, for example with a `preStop` hook that sleeps for a few seconds. Then your server does not have to do it, and `--window 0` tests only the rest.

## What it checks

| Line               | Question                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| `In progress`      | Do requests that were halfway when the signal arrived get their answer?                               |
| `Open connections` | A load balancer reuses connections. Are requests on them answered, or cut? If closed first, it's fine |
| `New connections`  | Are requests that arrive after the signal answered?                                                   |
| `Busy connections` | Only with `--busy`. Does the server get rid of 2 clients that send a request after the other?         |
| `Process`          | Did it stop by itself, when, and with which exit code? Or did it have to be killed?                   |

A page has to take at least 200 ms to be caught halfway. Most don't, so say which one does with `--slow`. Without it, that line says `not observed`. If the page in `--slow` turns out to be faster, the exit code is 2, because nothing was tested.

An answer with status 500 or more counts as lost. So does one of 400 or more, except 429, from a page that worked before the signal. A 404 from a page that was never there counts as answered.

An answer with no `Content-Length` that ends when the connection closes, as in HTTP/1.0, looks complete even if it was cut. If the page always had the same size before the signal, a shorter answer counts as lost. If not, a note says that there is no way to tell.

When the first process of a container ends, Linux kills the others. lastorders does the same when your command ends, so a server that was left running shows up as what it would be: a loss. If your command also starts a database, use one that you can lose.

## Test the image, not only the command

The same command can stop well on your computer and badly in a container:

```sh
npx lastorders -- docker run --rm -p 3000 my-image
```

`-p 3000` is the port inside the container. lastorders finds the one outside and sends the signal that the image asks for. It adds a label to this container to find it later, and runs `sh` and `cat` in it to see which process has the port. It touches no other container.

It refuses `docker compose` and the other commands that start containers, because it could not stop them. If a script of yours calls `docker run`, lastorders can't see that, and the container may stay behind: write the `docker run` after the `--`.

This is one server that stops well, started in six ways. Measured with `node:24-slim` and on macOS:

| Command                         | On macOS                          | In the container                             |
| ------------------------------- | --------------------------------- | -------------------------------------------- |
| `node app.js`                   | Nothing lost                      | Nothing lost                                 |
| `npm start`                     | Nothing lost                      | Lost: the shell of npm keeps the signal      |
| `npm start`, with `exec node …` | Nothing lost                      | Nothing lost                                 |
| `yarn start` (Yarn 1)           | Lost: yarn ends before the server | Lost: yarn ends before the server            |
| `sh -c 'node app.js'`           | Nothing lost                      | The signal is ignored, killed after the wait |
| `docker run --init`, `node …`   |                                   | Nothing lost                                 |

A server with no handler also changes. On your computer `SIGTERM` ends it at once. As the first process of a container, [it ignores the signal](https://docs.docker.com/reference/cli/docker/container/run/), and is killed when the time runs out.

## In CI

```yaml
- run: npx lastorders --slow /report -- node server.js
```

| Exit code | Meaning                                                  |
| --------- | -------------------------------------------------------- |
| 0         | No request was lost and the server stopped by itself     |
| 1         | Requests were lost, or the server did not stop by itself |
| 2         | The test could not be done. The reason is printed        |

0 says nothing about a line that shows `not observed`, so use `--slow` here. The exit code of your server does not change the result either: if it is not 0, a note says so.

## Options

| Option                |                                                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `--slow <path>`       | A page that takes 200 ms or more, to test requests in progress                                                               |
| `--busy`              | Also keep 2 connections in use until the server closes them, as a proxy with constant traffic does. Needs `--slow`           |
| `--url <url>`         | The page to use, such as `/products` or `http://localhost:4000/products`. Without it, lastorders finds the port and uses `/` |
| `--window <s>`        | How long requests keep arriving after the signal. Default: 3                                                                 |
| `--grace <s>`         | How long the server has to stop before it is killed. Default: 30                                                             |
| `--signal <name>`     | What to send. Default: `SIGTERM`, or the `STOPSIGNAL` of the image                                                           |
| `--start-timeout <s>` | How long the server has to start, and to answer the first requests. Default: 30                                              |
| `--logs`              | Show what the server prints                                                                                                  |
| `--json`              | Print the report as JSON                                                                                                     |

30 seconds is the default of [Kubernetes](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/). `docker stop` [waits 10](https://docs.docker.com/reference/cli/docker/container/stop/), so use `--grace 10` if that is what stops yours.

<details>
<summary>The JSON report</summary>

```json
{
  "lastorders": "0.3.0",
  "ok": false,
  "command": "node server.js",
  "url": "http://localhost:3000/",
  "status": 200,
  "signal": "SIGTERM",
  "windowMs": 3000,
  "graceMs": 30000,
  "requests": {
    "inProgress": {
      "sent": 5,
      "answered": 5,
      "lost": 0,
      "how": {},
      "firstLostAtMs": null,
      "notObserved": null
    },
    "reusedConnections": {
      "sent": 0,
      "answered": 0,
      "lost": 0,
      "how": {},
      "firstLostAtMs": null,
      "notObserved": null,
      "closedByServer": 5
    },
    "newConnections": {
      "sent": 30,
      "answered": 0,
      "lost": 30,
      "how": {
        "refused": 30
      },
      "firstLostAtMs": 51,
      "notObserved": null
    },
    "busyConnections": null
  },
  "process": {
    "pid": 16161,
    "server": null,
    "serverLeftRunning": false,
    "stoppedByItself": true,
    "afterMs": 409,
    "exitCode": 0,
    "exitSignal": null
  },
  "findings": [
    {
      "id": "new-requests-lost",
      "title": "The server stopped accepting connections before it ended.",
      "detail": "This matters if your load balancer goes on sending requests for a moment, until it learns that this server is leaving. The 3 s of this test are a guess. Set yours with --window.",
      "fix": "after the signal, keep answering for a few seconds, and only then stop accepting connections. If your platform stops the traffic first, test with --window 0."
    }
  ],
  "notes": []
}
```

- `ok` is `false` when there are `findings`, and `null` when the test could not be done. In that case the only other fields are `lastorders`, `error` and `output`, with the last lines of the server.
- `status` is what the page answered before the signal.
- `how` counts the lost requests by kind: `refused`, `closed` (before any answer), `cut` (in the middle of the answer) and `error` (status 500 or more, or 400 or more from a page that worked before the signal).
- `busyConnections` is `null` without `--busy`. With it, it has the same counts and `closedByServer`, which is 2 when the server closed both.
- `findings[].id` is one of `ended-at-once`, `in-progress-cut`, `new-requests-lost`, `reused-connections-cut`, `busy-connections-cut`, `server-left-running`, `signal-sent-to-another-process`, `killed-at-grace-period`. Use it in scripts, because the texts can change.
- `process.server` is there when the process with the port is not the one that got the signal.
- `notes` are things worth knowing. They don't change `ok`.

</details>

## What it does not check

- **Only HTTP/1.1, without TLS.** No HTTP/2, WebSocket or gRPC, and no page that needs a login: it sends plain GET requests, with no way to add headers.
- **Clients that never stop using a connection**, unless you add `--busy`. They can keep a server running until it is killed, and it happens with Next.js and React Router. [I tested five servers](https://github.com/marden-melo/lastorders/blob/main/docs/stopping-node-servers.md) and wrote how to fix it.
- **What your code does besides answering**, such as jobs, queues and database transactions.
- **Your real load balancer.** 3 seconds is a guess. How long yours takes depends on how it is set up. Some, [such as nginx](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_next_upstream), try another server when a connection is refused, and then nobody sees an error.
- **Heavy traffic.** It makes about 20 requests per second. A server that stops well with 20 can fail with thousands.
- **Platforms that signal every process at once**, as systemd does. Here only the first one gets it, as in a container.
- **Causes it can't see.** It says what happened, and names a cause only when it could check it. Inside a container it sees less, and says so.
- **Windows**, which has no `SIGTERM`. Use WSL.
- `podman run` goes through the same code as `docker run`, but was not tested.

## Tested with

Each of these with its usual way of closing. Waiting some seconds before that was enough to lose nothing in the four where it was tried: Express, Fastify, NestJS and Go.

| Server                               | In progress | New connections |
| ------------------------------------ | ----------- | --------------- |
| Express 5.3, `server.close()`        | Answered    | Refused         |
| Fastify 5.12, `app.close()`          | Answered    | Refused         |
| NestJS 12.7, `enableShutdownHooks()` | Answered    | Refused         |
| Hono 2.1 on Node.js, `close()`       | Answered    | Refused         |
| Next.js 16.5, `next start`           | Answered    | Refused         |
| Uvicorn 0.58                         | Answered    | Refused         |
| Gunicorn 27.0, with threads          | Answered    | Refused         |
| Go 1.27, `Shutdown()`                | Answered    | Refused         |
| Deno 2.9, `shutdown()`               | Answered    | Refused         |
| Puma 8.2                             | Answered    | Refused         |
| Java 17, `HttpServer.stop()`         | Answered    | Refused         |
| nginx 1.31, official image           | Not tested  | Refused         |
| Caddy 2.11, official image           | Not tested  | Refused         |

## shutdown-check, and when to use it instead

[shutdown-check](https://github.com/re-sohail/shutdown-check) also starts your server and sends it `SIGTERM`. Use it when you want a strict check of one slow request that you know:

- It confirms that the request had really started before it sends the signal, and checks its status and text at the end. lastorders only goes by the time that the page takes.
- It checks that your health page starts to fail, that new requests are then rejected, and that a second signal does no harm.
- It writes JUnit reports, and has an API for your own tests.

It needs a configuration file and a page made for it. lastorders needs neither, and asks something else: what happens to the traffic that is still coming. That is why the two can disagree. shutdown-check 1.0.1 approved these servers in 5 of 5 runs, with 3 slow requests in progress. Then two copies of each ran behind a small load balancer written for this comparison, with about 115 requests in 3 seconds, and one copy got the signal:

| Server                            | Lost, if the balancer learns 1 s later | Lost, if it learns at once |
| --------------------------------- | -------------------------------------- | -------------------------- |
| Express, `server.close()`         | 11 to 14                               | 1                          |
| Fastify, `app.close()`            | 13 to 14                               | 1                          |
| Express, answers 503 when leaving | 15                                     | 3                          |
| Gunicorn, with threads            | 11 to 28                               | 0                          |
| Express, waits 5 s before closing | 0                                      | 0                          |

Neither is wrong. Rejecting new requests is right when nothing sends them anymore. You can use both.

To handle the signal in Node.js, see [http-graceful-shutdown](https://www.npmjs.com/package/http-graceful-shutdown) or [terminus](https://github.com/godaddy/terminus).

## Contributing

[CONTRIBUTING.md](https://github.com/marden-melo/lastorders/blob/main/CONTRIBUTING.md) shows where things are. If lastorders blames the wrong thing, please open an issue: that is the bug that matters most here.

It needs Node.js 22.18 or newer, on macOS or Linux, and has no dependencies.

## Support

lastorders is free and will stay free. If it helped you, you can [support it on GitHub Sponsors](https://github.com/sponsors/marden-melo), from any country, or [through Mercado Pago](https://link.mercadopago.com.br/hangup) if you are in Brazil.

## License

[MIT](https://github.com/marden-melo/lastorders/blob/main/LICENSE)
