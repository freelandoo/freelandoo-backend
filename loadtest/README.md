# Suíte de carga (k6) — preparada, NÃO executada

Auditoria global, fatia F7 (2026-12-15). Os testes de estresse ficam para **janeiro/2027**, com autorização
do Alex. Nada aqui foi rodado contra servidor online; o k6 nem está instalado nesta máquina, então nem o smoke
rodou. Não há dependência nova no `package.json`: o k6 é um binário à parte (gratuito, AGPL, roda local).
**Nenhum resultado desta suíte existe ainda — não afirmar capacidade (ex.: "aguenta 50 mil") sem rodar.**

## Arquivos

| arquivo | o que faz |
|---|---|
| `smoke.js` | 1 VU × 10 s em `/health`, `/ready`, `/feature-flags`, `/countries`. Único que pode rodar a qualquer hora |
| `main.js` | mistura HTTP por pesos: feed 35 · notificações/conversas 18 · pesquisa 15 · comunidades 12 · eventos 12 · login 3 · upload (mock) 3 · externos (mock) 2 |
| `realtime.js` | conexões longas no socket.io `/realtime` (Engine.IO v4 cru, sem lib), com auth por token |
| `lib/config.js` | trava de destino, estágios, perfis, thresholds, teto de bytes |
| `lib/cenarios.js` | os cenários (caminhos conferidos em `src/routes/index.js`) |
| `lib/auth.js` | contas de carga; login no `setup()` e rodízio de tokens |
| `mocks/externos.js` | mock local (porta 4010) de R2, Mercado Pago, Resend, Melhor Envio, com latência e erro injetável |
| `seed/preparar-usuarios.js` | põe senha de teste nos usuários sintéticos `@f5.sintetico` do banco LOCAL e grava `data/usuarios.json` |

`data/` é gerado e fica fora do git (`.gitignore` desta pasta).

## Variáveis

| variável | padrão | uso |
|---|---|---|
| `LOADTEST_TARGET` | `http://127.0.0.1:3999` | alvo. Fora de localhost/`*.localhost`/`*.test` **recusa** |
| `LOADTEST_ALLOW_REMOTE` | — | `sim` libera destino online (imprime aviso de custo). Só com autorização escrita do Alex |
| `LOADTEST_VUS` | `100` | estágio: 100 · 500 · 1000 · 5000 · 10000 · 25000 · 50000 |
| `LOADTEST_ALLOW_BIG` | — | `sim` libera > 5.000 VUs (exige gerador distribuído) |
| `LOADTEST_PERFIL` | `constante` | `constante` · `pico` · `resistencia` · `recuperacao` |
| `LOADTEST_ESCALA_TEMPO` | `1` | multiplica as durações (ex.: `0.1` para ensaio curto) |
| `LOADTEST_CENARIOS` | todos | lista: `feed,comunidades,eventos,pesquisa,notificacoes,login,upload,externos` |
| `LOADTEST_CONTAS` | `200` | contas logadas no `setup()` |
| `LOADTEST_SENHA` | `carga-local-123` | senha das contas sintéticas (só banco local) |
| `LOADTEST_TETO_GB` | 500 local / **20 online** | teto de bytes recebidos; passou = aborta (teto financeiro) |
| `LOADTEST_MOCK_URL` | `http://127.0.0.1:4010` | mock dos externos |
| `LOADTEST_UPLOAD_KB` | `256` | tamanho do upload mockado |
| `LOADTEST_WS_SEGUNDOS` | `120` | quanto cada socket fica aberto |

## Perfis

| perfil | forma | o que responde |
|---|---|---|
| constante | sobe (1 min/mil VUs), segura 10 min, desce | p95/p99 e erro em regime |
| pico | 10 % → 100 % em 30 s, segura 3 min, volta a 10 % | o que quebra no salto (pool, fila do event loop, rate limit) |
| resistencia | 60 % por 2 h | vazamento de memória, conexões e timers, crescimento de log |
| recuperacao | 150 % por 3 min e queda para 20 % | quanto tempo leva para o p95 voltar ao normal |

## Aprovação e parada

Aprovação (não abortam): leitura p95 < 800 ms e p99 < 2 s · escrita p95 < 1,5 s · login p95 < 1,5 s ·
checks > 98 % · socket conectado > 95 % e conexão p95 < 1,5 s.

**Parada automática** (`abortOnFail`): erro HTTP > 5 % por 1 min · leitura p95 > 5 s por 2 min · bytes
recebidos acima de `LOADTEST_TETO_GB` · bytes enviados acima de ¼ do teto · socket conectado < 95 %.

**Parada manual** (Ctrl+C) se: RAM do Railway > 90 % do teto da réplica, Postgres com conexões no máximo
(`too many clients` no log), 5xx em rota de dinheiro, ou qualquer alerta de gasto do Railway.

## Teto financeiro (projeção, não medida)

Contra o **local** o custo é zero. Contra um ambiente **online** o custo dominante é o **egress do Railway**
(US$ 0,05/GB; CPU/RAM com teto de 4 vCPU/4 GB por réplica custam ≈ US$ 0,16/h — `autoscaling.md`). Hipótese
para dimensionar (a medir no primeiro ensaio de 100 VUs, com `data_received` do resumo do k6): cada VU faz
~0,3 req/s com resposta média de ~15 KB → ~16 MB/h por VU.

| VUs | egress/h (projeção) | US$/h | R$/h (US$ 1 = R$ 5,50) |
|---|---|---|---|
| 100 | 1,6 GB | 0,08 | 0,45 |
| 1.000 | 16 GB | 0,80 | 4,40 |
| 10.000 | 160 GB | 8 | 44 |
| 50.000 | 800 GB | 40 | 220 |

Regra: `LOADTEST_TETO_GB` = orçamento do ensaio em US$ ÷ 0,05 (ex.: US$ 5 → 100 GB). O padrão online é
20 GB (US$ 1). **Nunca** apontar o teste para o domínio da Vercel: cada requisição a `app/api/*` vira função
cobrada; o alvo é o backend (staging) direto. O gerador também custa: 25k–50k VUs exigem várias máquinas
(k6 usa ~1–5 MB de RAM por VU; 50 mil ≈ 50–250 GB) — VMs na nuvem são gasto novo, decisão do Alex.
Executar 25k/50k com **1 réplica** (Colyseus no processo, `autoscaling.md` § 3) serve para achar o ponto de
quebra, não para provar capacidade.

## Roteiro de janeiro/2027

0. **Antes:** publicar a auditoria (F6a-1, F6a-2, F6b, F5) e aplicar à mão a migration preparada 752
   (`src/databases/migrations-preparadas/`); sem os índices o feed não escala (`f5-banco.md`).
1. **Local, sem custo** (esta máquina):
   ```
   pg_ctl start (Postgres portátil 55432)
   DATABASE_URL=postgres://postgres@127.0.0.1:55432/freelandoo_dev node loadtest/seed/preparar-usuarios.js 2000
   node loadtest/mocks/externos.js
   PORT=3999 node index.js
   k6 run loadtest/smoke.js
   k6 run -e LOADTEST_VUS=100 loadtest/main.js
   k6 run -e LOADTEST_VUS=500 -e LOADTEST_PERFIL=pico loadtest/main.js
   k6 run -e LOADTEST_VUS=1000 loadtest/realtime.js
   ```
   O local mede o código e o banco (planos, N+1, pool), não a rede do Railway. Com `NODE_ENV` ≠ `production`
   os rate limits ficam desligados (o back pula em dev) — bom para medir capacidade; para medir o limitador,
   `NODE_ENV=production` (o gerador é 1 IP: vai bater no teto global de 1.200/min de propósito).
2. **Staging online** (só com autorização escrita do Alex, ambiente de teste com banco de teste, **nunca
   produção**): ajustar no Railway o teto vertical (4 vCPU/4 GB) e o alerta de gasto; então
   `LOADTEST_ALLOW_REMOTE=sim LOADTEST_TARGET=https://<staging> LOADTEST_TETO_GB=<orçamento>` subindo os
   estágios na ordem 100 → 500 → 1k → 5k, parando no primeiro que reprovar.
3. **10k/25k/50k:** só se 5k passar; gerador distribuído (`k6 run --execution-segment` em N máquinas, cada uma
   com uma fatia; ou o k6-operator num Kubernetes) e `LOADTEST_ALLOW_BIG=sim`. Antes, ligar réplicas conforme
   `docs/auditoria-global/autoscaling.md` § 6 — com 1 réplica o resultado já é conhecido: satura.
4. **Durante:** painel do Railway (CPU/RAM/egress), log (`rate_limit.hit`, 5xx, `pool`), `pg_stat_statements`
   no banco de teste. **Depois:** anotar p95/p99/erro/egress real por estágio no relatório da auditoria e
   corrigir a hipótese de 16 MB/h por VU da tabela acima.
5. **Recalibrar G-03** (`headersTimeout`/`keepAliveTimeout`) com o idle do proxy do Railway medido aqui.

## Fora do escopo desta suíte

Colyseus/Meu Mundo (`/mm-ws/`, salas em memória, 1 réplica por desenho), webhooks de pagamento (testados
pela suíte e2e com assinatura; carga neles não faz sentido sem o provedor) e o front na Vercel (custo por
invocação; medir no máximo com 100 VUs e com autorização).
