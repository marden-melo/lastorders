# Mandei cinco servidores Node.js pararem. Dois não pararam

Por [Marden Melo](https://github.com/marden-melo), 29 de dezembro de 2026. [English](stopping-node-servers.md)

Todo deploy desliga a versão antiga do seu app. A plataforma manda um sinal, o SIGTERM, e um bom servidor termina o que está fazendo e sai. Eu queria saber quais fazem isso sem nenhum código meu. Montei o menor app possível em cinco servidores populares e fiz dois testes.

## Teste 1: cinco pedidos pela metade

Mandei o sinal com 5 pedidos em andamento, cada um na sua conexão.

| Servidor                                         | Pedidos respondidos | Processo          |
| ------------------------------------------------ | ------------------- | ----------------- |
| Next.js 16.5.3, `next start`                     | 5 de 5              | terminou em 1,0 s |
| React Router 8.5.5, `react-router-serve`         | 5 de 5              | terminou em 1,0 s |
| SvelteKit, `@sveltejs/adapter-node` 6.0.8        | 5 de 5              | terminou em 1,0 s |
| Nitro 3.0.26122300                               | 5 de 5              | terminou em 1,0 s |
| Astro, `@astrojs/node` 11.2.3 no modo standalone | **0 de 5**          | terminou em 3 ms  |

O Astro perde os pedidos porque não trata o SIGTERM, e o Node.js então encerra na hora. Já existe [um pull request](https://github.com/withastro/astro/pull/17655) que corrige isso.

Se eu tivesse parado aqui, diria que os outros quatro estão certos.

## Teste 2: conexões que continuam em uso

Em produção, quase sempre há um proxy na frente do app, e ele costuma reaproveitar as conexões. Então repeti o teste com 2 clientes que mandam um pedido atrás do outro, cada um sempre pela mesma conexão.

| Servidor                                  | Depois do sinal                                       |
| ----------------------------------------- | ----------------------------------------------------- |
| Next.js 16.5.3                            | **ainda ligado após 30 s**, respondendo pedidos novos |
| React Router 8.5.5                        | **ainda ligado após 30 s**, respondendo pedidos novos |
| Nitro 3.0.26122300                        | terminou em 5,1 s e cortou 2 pedidos                  |
| SvelteKit, `@sveltejs/adapter-node` 6.0.8 | terminou em 1,0 s, sem cortar nada                    |
| Astro com o pull request                  | terminou em 1,0 s, sem cortar nada                    |

Trinta segundos é o tempo que o Kubernetes espera por padrão antes de matar o processo. O `docker stop` espera 10. Quem estiver sendo atendido nessa hora fica sem resposta.

O Nitro escapa porque tem um limite de 5 segundos, que você pode mudar com `SERVER_SHUTDOWN_TIMEOUT`.

## Por que isso acontece

Os dois chamam `server.close()`. Essa função recusa conexões novas e fecha as que estão paradas naquele instante. Uma conexão em uso continua aberta, e o cliente pode mandar outro pedido por ela. E outro. Enquanto eles chegarem com menos de 5 segundos de intervalo, que é o limite padrão do Node.js 24, o servidor não termina.

A correção é avisar o cliente, em cada resposta, de que aquela conexão acabou:

```js
process.once('SIGTERM', () => {
  server.prependListener('request', (req, res) => {
    res.setHeader('Connection', 'close')
  })
  server.close(() => process.exit())
})
```

Com isso, os dois terminaram em 3,1 s, sem cortar nenhum pedido. No Next.js, medi na versão 16.6.0-canary.39.

- **React Router:** abri [um pull request](https://github.com/remix-run/react-router/pull/16029).
- **Next.js:** a correção e o teste estão [no meu fork](https://github.com/marden-melo/next.js/commit/fbc897ad8135626b7ae2d3ae1e66a0da504e99df). Sem ela, o teste novo falha: o servidor continua ligado após 60 s.

Se você escreve o seu próprio servidor com `node:http` ou Express, confira se ele faz isso.

## Enquanto o Astro não sai

Este arquivo resolve os dois testes:

```js
// server.mjs, iniciado com: node server.mjs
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

A minha primeira versão dele não tinha a linha do `Connection`. Ela passava no teste 1 e nunca terminava no teste 2.

## O que mais segura o processo

Uma conexão de banco aberta mantém o Node.js rodando mesmo depois do último pedido. O React Router tem [um relato disso](https://github.com/remix-run/react-router/issues/16024) com PostgreSQL. Feche o pool depois do último pedido, ou chame `process.exit()`.

## Teste o seu

Eu uso o [lastorders](https://github.com/marden-melo/lastorders), uma ferramenta gratuita que eu escrevi e que funciona com qualquer linguagem:

```sh
npx lastorders --busy --slow /relatorio -- node server.js
```

`--slow` é uma página sua que leva 200 ms ou mais. `--busy` acrescenta o teste 2, a partir da versão 0.3.0.

Medi no macOS com Node.js 24.21, numa página que leva 2 segundos. Se você tiver um resultado diferente, quero ver.
