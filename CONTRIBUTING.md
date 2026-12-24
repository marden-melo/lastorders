# Contributing

Thanks for helping. Issues and pull requests are welcome in English or Portuguese.

For a small fix, open the pull request directly. For a new option or a change in behavior, open an issue first.

## Set up

You need macOS or Linux, Node.js 22.18 or newer and [pnpm](https://pnpm.io/installation). On Windows, use WSL.

```sh
git clone https://github.com/YOUR-NAME/lastorders
cd lastorders
pnpm install
pnpm run check
```

`pnpm run check` runs the types, the lint and the tests, the same as CI. The tests that use Docker only run if you have the image: `docker pull node:24-slim`.

Node.js runs the TypeScript files directly, so there is nothing to build while you work:

```sh
node src/cli.ts -- node your-server.js
```

## Where things are

| File               | What it does                                                            |
| ------------------ | ----------------------------------------------------------------------- |
| `src/cli.ts`       | The command line                                                        |
| `src/run.ts`       | The test itself: sends the requests and the signal, writes down facts   |
| `src/server.ts`    | Starts your command, watches it, and leaves nothing running at the end  |
| `src/find.ts`      | Finds the port and waits for the server                                 |
| `src/processes.ts` | Asks macOS and Linux about processes, ports and signals                 |
| `src/container.ts` | The same questions, when the command is `docker run`                    |
| `src/traffic.ts`   | One request, one connection                                             |
| `src/report.ts`    | Turns the facts into counts and causes. It is also what `--json` prints |
| `src/format.ts`    | The text it prints                                                      |

`test/server.ts` is a server that stops well or badly in many ways. Each test picks one.

## Rules that keep it trustworthy

- **No cause without proof.** `src/report.ts` may only say what was seen. If it can't be known, say what happened and stop there.
- **The same server gets the same answer.** Do not compare times that a busy computer can change.
- **Nothing stays behind.** Whatever happens, every process and container that was started is gone at the end.
- **Gentle by default.** Plain GET requests, a few per second, only to this computer.
- lastorders has no runtime dependencies and should stay that way.

## Pull requests

- One change per pull request.
- Fixing a bug? Add a test that fails without your fix.

You will get an answer, even if it is a no. If a week goes by in silence, leave a comment on the pull request.
