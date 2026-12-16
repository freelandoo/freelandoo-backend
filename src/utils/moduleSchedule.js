/**
 * Ritmo dos trabalhos automáticos da Política e do Fitness (PF5b, separação).
 *
 * Decisão do dono (16/12): os módulos ficam em serviço próprio e quase não
 * acordam sozinhos — "a checagem, uma vez por semana". Padrões:
 *  - sincronização das academias com a API da academia: só MANUAL (botão do
 *    ADM ou do dono). `ACADEMY_SYNC_AUTO=on` volta ao varredor de 10 min;
 *  - repasses/baixas das mensalidades de academia (`academy_fees`): 1×/semana
 *    (`ACADEMY_FEES_EVERY_MS`; `ACADEMY_FEES_SWEEP=off` desliga). Não fica
 *    desligado de vez porque libera dinheiro devido às academias;
 *  - varredor de dados oficiais da Política: 1×/semana (`POLITICS_SWEEPER_EVERY_MS`);
 *  - relógio do Simulador de Governo: 1×/dia, à 00:05 de São Paulo (é o dia do
 *    jogo; mais raro quebraria a temporada), com nova tentativa em 10 min só
 *    enquanto o lote do dia não fecha. `POLITICS_SIM_CLOCK=interval` volta aos
 *    10 min de antes.
 */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_MS = 60 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1; // teto do setTimeout/setInterval do Node

/** Milissegundos de `env[name]` (inteiro ≥ 1 min e ≤ ~24,8 dias); senão `def`. */
function envMs(name, def, env = process.env) {
  const raw = String(env[name] == null ? "" : env[name]).trim();
  if (!/^\d+$/.test(raw)) return def;
  const n = Number(raw);
  if (n < MIN_MS || n > MAX_TIMER_MS) return def;
  return n;
}

function academySyncAuto(env = process.env) {
  return String(env.ACADEMY_SYNC_AUTO || "").trim().toLowerCase() === "on";
}

function academyFeesEnabled(env = process.env) {
  return String(env.ACADEMY_FEES_SWEEP || "").trim().toLowerCase() !== "off";
}

/** Modo do relógio do simulador: `daily` (padrão) | `interval` (10 min, o de antes). */
function simClockMode(env = process.env) {
  return String(env.POLITICS_SIM_CLOCK || "").trim().toLowerCase() === "interval" ? "interval" : "daily";
}

module.exports = { WEEK_MS, envMs, academySyncAuto, academyFeesEnabled, simClockMode };
