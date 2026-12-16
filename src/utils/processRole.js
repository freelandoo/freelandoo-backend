/**
 * Papel do processo (servidores do jogo, fatia S1).
 *
 * O mesmo repositório sobe em três jeitos, escolhidos por `PROCESS_ROLE`:
 *   - `all` (padrão): tudo num processo só, exatamente como sempre foi.
 *   - `site`: o site inteiro, SEM o Colyseus do Meu Mundo e sem as rotas do jogo.
 *   - `game`: só o jogo — Colyseus, rotas `/meu-mundo/*`, `/health`, `/ready` e
 *     os jobs do jogo; nenhuma outra rota nem job do site.
 *
 * Valor desconhecido cai em `all` (com aviso no boot): um erro de digitação no
 * painel nunca pode desligar metade do produto.
 *
 * A eleição de líder ganha uma chave por papel: o líder do site e o dos jogos
 * não disputam o mesmo lock. `all` e `site` usam a chave de sempre (1), então a
 * troca de `all` para `site` não cria dois líderes de site no meio do deploy.
 *
 * Separação de Política e Fitness (PF1): dois papéis a mais, `politica` e
 * `fitness` — o processo sobe só `/health`, `/ready` e as rotas/jobs daquele
 * módulo (chaves de líder 3 e 4). No processo do site o módulo sai com
 * `SPLIT_OUT=politica,fitness` (variável própria, separada de `PROCESS_ROLE`);
 * vazia = tudo como hoje. Valor desconhecido em `SPLIT_OUT` é ignorado (com
 * aviso no boot). Quem pergunta "este processo serve o módulo X?" usa
 * `runsModule(role, mod, env)`.
 */
const ROLES = Object.freeze(["all", "site", "game", "politica", "fitness"]);

/** Módulos que podem sair do site para um processo próprio. */
const SPLIT_MODULES = Object.freeze(["politica", "fitness"]);

const LEADER_LOCK_KEYS = Object.freeze({ all: 1, site: 1, game: 2, politica: 3, fitness: 4 });

function parseRole(raw) {
  const v = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!v) return { role: "all", invalid: false };
  if (ROLES.includes(v)) return { role: v, invalid: false };
  return { role: "all", invalid: true };
}

function getProcessRole(env = process.env) {
  return parseRole(env.PROCESS_ROLE).role;
}

/** O processo serve o site (rotas, socket.io, jobs do site)? */
function runsSite(role) {
  return role === "all" || role === "site";
}

/** O processo serve o jogo (Colyseus, rotas do Meu Mundo, jobs do jogo)? */
function runsGame(role) {
  return role === "all" || role === "game";
}

function leaderLockKey(role) {
  return LEADER_LOCK_KEYS[role] || LEADER_LOCK_KEYS.all;
}

/**
 * Lê `SPLIT_OUT` (lista separada por vírgula/espaço, sem diferença de caixa).
 * Devolve os módulos válidos (sem repetição, na ordem de SPLIT_MODULES) e os
 * valores desconhecidos, que o boot avisa e ignora.
 */
function parseSplitOut(raw) {
  const parts = String(raw == null ? "" : raw)
    .split(/[\s,;]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const unknown = [];
  for (const p of parts) {
    if (!SPLIT_MODULES.includes(p) && !unknown.includes(p)) unknown.push(p);
  }
  const modules = SPLIT_MODULES.filter((m) => parts.includes(m));
  return { modules, unknown };
}

function getSplitOut(env = process.env) {
  return parseSplitOut(env.SPLIT_OUT).modules;
}

/**
 * O processo serve o módulo `mod` (`politica` | `fitness`)?
 *  - papel do próprio módulo: sim;
 *  - `all`/`site`: sim, a não ser que `SPLIT_OUT` tire o módulo;
 *  - `game` e o papel do outro módulo: não.
 * Módulo desconhecido: lança (erro de programação, não de configuração).
 */
function runsModule(role, mod, env = process.env) {
  if (!SPLIT_MODULES.includes(mod)) throw new Error(`processRole.runsModule: módulo desconhecido "${mod}"`);
  if (role === mod) return true;
  if (!runsSite(role)) return false;
  return !getSplitOut(env).includes(mod);
}

module.exports = {
  ROLES,
  SPLIT_MODULES,
  parseRole,
  getProcessRole,
  runsSite,
  runsGame,
  runsModule,
  parseSplitOut,
  getSplitOut,
  leaderLockKey,
};
