# lastorders

O seu servidor pode perder requisições em todo deploy, e o lastorders mostra quantas, e por quê, antes de você publicar.

[![CI](https://github.com/marden-melo/lastorders/actions/workflows/ci.yml/badge.svg)](https://github.com/marden-melo/lastorders/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/lastorders)](https://www.npmjs.com/package/lastorders)

[English](https://github.com/marden-melo/lastorders/blob/main/README.md)

```sh
npx lastorders -- node server.js
```

Ele inicia o seu servidor, manda o sinal que um deploy manda, continua fazendo requisições por 3 segundos e conta as que ficaram sem resposta. Funciona com qualquer linguagem, porque só precisa do comando.

Este é um app Express que faz o que [o guia dele](https://expressjs.com/en/advanced/healthcheck-graceful-shutdown.html) manda, `server.close()` ao receber `SIGTERM`:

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

Ou seja: 30 de 35 requisições perdidas, porque o servidor fechou a porta enquanto o balanceador de carga ainda mandava tráfego. A saída é real. Esta também, depois da correção:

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

O nome vem dos pubs ingleses. "Last orders" é o aviso de que o bar vai fechar: quem está dentro é atendido, e só então a porta se fecha.

Os 5 segundos existem para durar mais que os 3 do teste. Em produção, espere pelo tempo que a sua plataforma continua mandando requisições.

O cabeçalho avisa cada cliente que a conexão acabou. Sem ele, um que nunca para de mandar requisições pode manter o servidor ligado até ele ser morto. O `--busy` testa isso.

## Por que ainda chegam requisições depois do sinal

No Kubernetes, o sinal e a saída do balanceador de carga [começam ao mesmo tempo](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/). Um não espera o outro, então algumas requisições ainda são enviadas a um servidor que já recebeu o sinal. `--window` é por quanto tempo isso dura aqui, e os 3 segundos são um palpite: uma conexão recusada só é uma perda se o seu balanceador ainda mandar uma.

Algumas configurações param o tráfego antes, por exemplo com um `preStop` que dorme alguns segundos. Nesse caso o seu servidor não precisa fazer isso, e `--window 0` testa só o resto.

## O que ele verifica

| Linha              | Pergunta                                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `In progress`      | As requisições que estavam no meio quando o sinal chegou recebem resposta?                                                             |
| `Open connections` | Um balanceador reaproveita conexões. As requisições nelas são respondidas ou cortadas? Se a conexão foi fechada antes, não há problema |
| `New connections`  | As requisições que chegam depois do sinal são respondidas?                                                                             |
| `Busy connections` | Só com `--busy`. O servidor se livra de 2 clientes que mandam uma requisição atrás da outra?                                           |
| `Process`          | O processo parou sozinho, quando e com qual código de saída? Ou foi preciso matá-lo?                                                   |

Uma página precisa levar pelo menos 200 ms para ser pega no meio. A maioria não leva, então diga qual leva com `--slow`. Sem isso, a linha mostra `not observed`. Se a página do `--slow` for mais rápida, o código de saída é 2, porque nada foi testado.

Uma resposta com status 500 ou mais conta como perdida. Uma com 400 ou mais, menos 429, também conta, se a página funcionava antes do sinal. Um 404 de uma página que nunca existiu conta como respondida.

Uma resposta sem `Content-Length` que termina quando a conexão fecha, como no HTTP/1.0, parece completa mesmo se foi cortada. Se a página sempre teve o mesmo tamanho antes do sinal, uma resposta menor conta como perdida. Se não, uma nota avisa que não há como saber.

Quando o primeiro processo de um container termina, o Linux mata os outros. O lastorders faz o mesmo quando o seu comando termina, então um servidor deixado para trás aparece como o que seria: uma perda. Se o seu comando também inicia um banco de dados, use um que você possa perder.

## Teste a imagem, não só o comando

O mesmo comando pode parar bem no seu computador e mal em um container:

```sh
npx lastorders -- docker run --rm -p 3000 my-image
```

`-p 3000` é a porta dentro do container. O lastorders descobre a de fora e manda o sinal que a imagem pede. Ele põe uma etiqueta (label) nesse container para achá-lo depois, e roda `sh` e `cat` dentro dele para ver qual processo tem a porta. Não mexe em nenhum outro container.

Ele recusa `docker compose` e os outros comandos que iniciam containers, porque não conseguiria parar o que eles criam. Se um script seu chama `docker run`, o lastorders não tem como ver, e o container pode continuar rodando: escreva o `docker run` depois do `--`.

Este é um mesmo servidor, que para bem, iniciado de seis formas. Medido com `node:24-slim` e no macOS:

| Comando                        | No macOS                                | No container                                |
| ------------------------------ | --------------------------------------- | ------------------------------------------- |
| `node app.js`                  | Nada perdido                            | Nada perdido                                |
| `npm start`                    | Nada perdido                            | Perde: o shell do npm não repassa o sinal   |
| `npm start`, com `exec node …` | Nada perdido                            | Nada perdido                                |
| `yarn start` (Yarn 1)          | Perde: o yarn termina antes do servidor | Perde: o yarn termina antes do servidor     |
| `sh -c 'node app.js'`          | Nada perdido                            | O sinal é ignorado, e é morto após a espera |
| `docker run --init`, `node …`  |                                         | Nada perdido                                |

Um servidor que não trata o sinal também muda. No seu computador, o `SIGTERM` o encerra na hora. Como primeiro processo de um container, [ele ignora o sinal](https://docs.docker.com/reference/cli/docker/container/run/) e é morto quando o prazo acaba.

## No CI

```yaml
- run: npx lastorders --slow /report -- node server.js
```

| Código de saída | Significado                                                 |
| --------------- | ----------------------------------------------------------- |
| 0               | Nenhuma requisição foi perdida e o servidor parou sozinho   |
| 1               | Requisições foram perdidas, ou o servidor não parou sozinho |
| 2               | Não foi possível testar. O motivo é impresso                |

O 0 não diz nada sobre uma linha que mostra `not observed`, então use `--slow` aqui. O código de saída do seu servidor também não muda o resultado: se não for 0, uma nota avisa.

## Opções

| Opção                 |                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `--slow <caminho>`    | Uma página que leve 200 ms ou mais, para testar requisições em andamento                                                |
| `--busy`              | Também mantém 2 conexões em uso até o servidor fechá-las, como faz um proxy com tráfego constante. Precisa de `--slow`  |
| `--url <url>`         | A página a usar, como `/products` ou `http://localhost:4000/products`. Sem ela, o lastorders descobre a porta e usa `/` |
| `--window <s>`        | Por quanto tempo ainda chegam requisições depois do sinal. Padrão: 3                                                    |
| `--grace <s>`         | Quanto tempo o servidor tem para parar antes de ser morto. Padrão: 30                                                   |
| `--signal <nome>`     | O que enviar. Padrão: `SIGTERM`, ou o `STOPSIGNAL` da imagem                                                            |
| `--start-timeout <s>` | Quanto tempo o servidor tem para iniciar e responder aos primeiros pedidos. Padrão: 30                                  |
| `--logs`              | Mostra o que o servidor imprime                                                                                         |
| `--json`              | Mostra o relatório em JSON                                                                                              |

30 segundos é o padrão do [Kubernetes](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/). O `docker stop` [espera 10](https://docs.docker.com/reference/cli/docker/container/stop/), então use `--grace 10` se é ele que para o seu servidor.

<details>
<summary>O relatório em JSON</summary>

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

- `ok` é `false` quando há `findings`, e `null` quando não foi possível testar. Nesse caso, os únicos outros campos são `lastorders`, `error` e `output`, com as últimas linhas do servidor.
- `status` é o que a página respondeu antes do sinal.
- `how` conta as requisições perdidas por tipo: `refused` (recusada), `closed` (conexão fechada antes de qualquer resposta), `cut` (cortada no meio da resposta) e `error` (status 500 ou mais, ou 400 ou mais em uma página que funcionava antes do sinal).
- `busyConnections` é `null` sem `--busy`. Com ele, traz as mesmas contagens e `closedByServer`, que é 2 quando o servidor fechou as duas.
- `findings[].id` é um destes: `ended-at-once`, `in-progress-cut`, `new-requests-lost`, `reused-connections-cut`, `busy-connections-cut`, `server-left-running`, `signal-sent-to-another-process`, `killed-at-grace-period`. Use-o em scripts, porque os textos podem mudar.
- `process.server` aparece quando o processo que tem a porta não é o que recebeu o sinal.
- `notes` são avisos úteis. Não mudam o `ok`.

</details>

## O que ele não verifica

- **Só HTTP/1.1, sem TLS.** Nada de HTTP/2, WebSocket ou gRPC, e nenhuma página que exija login: ele envia requisições GET simples, sem opção de cabeçalhos.
- **Clientes que nunca param de usar uma conexão**, a não ser com `--busy`. Eles podem manter um servidor ligado até ele ser morto, e isso acontece com o Next.js e o React Router. [Testei cinco servidores](https://github.com/marden-melo/lastorders/blob/main/docs/stopping-node-servers.pt-BR.md) e escrevi como corrigir.
- **O que o seu código faz além de responder**, como tarefas, filas e transações no banco.
- **O seu balanceador de carga real.** 3 segundos é um palpite. Quanto o seu demora depende de como foi configurado. Alguns, [como o nginx](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_next_upstream), tentam outro servidor quando a conexão é recusada, e aí ninguém vê erro.
- **Tráfego pesado.** São cerca de 20 requisições por segundo. Um servidor que para bem com 20 pode falhar com milhares.
- **Plataformas que mandam o sinal a todos os processos de uma vez**, como o systemd. Aqui só o primeiro recebe, como em um container.
- **Causas que ele não consegue ver.** Ele diz o que aconteceu e só aponta uma causa quando pôde conferir. Dentro de um container ele vê menos, e avisa.
- **Windows**, que não tem `SIGTERM`. Use o WSL.
- `podman run` passa pelo mesmo código que `docker run`, mas não foi testado.

## Testado com

Cada um com a sua forma usual de fechar. Esperar alguns segundos antes disso bastou para não perder nada nos quatro em que foi testado: Express, Fastify, NestJS e Go.

| Servidor                             | Em andamento | Conexões novas |
| ------------------------------------ | ------------ | -------------- |
| Express 5.3, `server.close()`        | Respondidas  | Recusadas      |
| Fastify 5.12, `app.close()`          | Respondidas  | Recusadas      |
| NestJS 12.7, `enableShutdownHooks()` | Respondidas  | Recusadas      |
| Hono 2.1 no Node.js, `close()`       | Respondidas  | Recusadas      |
| Next.js 16.5, `next start`           | Respondidas  | Recusadas      |
| Uvicorn 0.58                         | Respondidas  | Recusadas      |
| Gunicorn 27.0, com threads           | Respondidas  | Recusadas      |
| Go 1.27, `Shutdown()`                | Respondidas  | Recusadas      |
| Deno 2.9, `shutdown()`               | Respondidas  | Recusadas      |
| Puma 8.2                             | Respondidas  | Recusadas      |
| Java 17, `HttpServer.stop()`         | Respondidas  | Recusadas      |
| nginx 1.31, imagem oficial           | Não testado  | Recusadas      |
| Caddy 2.11, imagem oficial           | Não testado  | Recusadas      |

## shutdown-check, e quando preferi-lo

O [shutdown-check](https://github.com/re-sohail/shutdown-check) também inicia o seu servidor e manda `SIGTERM`. Use-o quando quiser uma verificação rigorosa de uma requisição demorada que você conhece:

- Ele confirma que a requisição começou de verdade antes de mandar o sinal, e confere o status e o texto no fim. O lastorders só se guia pelo tempo que a página leva.
- Ele verifica se a página de saúde passa a falhar, se as requisições novas são então rejeitadas e se um segundo sinal não atrapalha.
- Ele gera relatórios JUnit e tem uma API para os seus próprios testes.

Ele precisa de um arquivo de configuração e de uma página feita para isso. O lastorders não precisa de nenhum dos dois, e pergunta outra coisa: o que acontece com o tráfego que ainda está chegando. Por isso os dois podem discordar. O shutdown-check 1.0.1 aprovou estes servidores em 5 de 5 execuções, com 3 requisições demoradas em andamento. Depois, duas cópias de cada um rodaram atrás de um pequeno balanceador escrito para esta comparação, com cerca de 115 requisições em 3 segundos, e uma das cópias recebeu o sinal:

| Servidor                            | Perdidas, se o balanceador percebe 1 s depois | Perdidas, se percebe na hora |
| ----------------------------------- | --------------------------------------------- | ---------------------------- |
| Express, `server.close()`           | 11 a 14                                       | 1                            |
| Fastify, `app.close()`              | 13 a 14                                       | 1                            |
| Express, responde 503 ao sair       | 15                                            | 3                            |
| Gunicorn, com threads               | 11 a 28                                       | 0                            |
| Express, espera 5 s antes de fechar | 0                                             | 0                            |

Nenhum dos dois está errado. Rejeitar requisições novas é certo quando ninguém mais as envia. Dá para usar os dois.

Para tratar o sinal em Node.js, veja [http-graceful-shutdown](https://www.npmjs.com/package/http-graceful-shutdown) ou [terminus](https://github.com/godaddy/terminus).

## Como contribuir

O [CONTRIBUTING.md](https://github.com/marden-melo/lastorders/blob/main/CONTRIBUTING.md) mostra onde fica cada coisa. Se o lastorders culpar a coisa errada, abra uma issue: esse é o erro mais importante aqui. Pode ser em português.

Precisa do Node.js 22.18 ou mais novo, no macOS ou no Linux, e não tem dependências.

## Apoio

O lastorders é gratuito e vai continuar assim. Se ele ajudou você, dá para [apoiar pelo Mercado Pago](https://link.mercadopago.com.br/hangup) ou pelo [GitHub Sponsors](https://github.com/sponsors/marden-melo).

## Licença

[MIT](https://github.com/marden-melo/lastorders/blob/main/LICENSE)
