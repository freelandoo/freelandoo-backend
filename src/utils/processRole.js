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
 */
const ROLES = Object.freeze(["all", "site", "game"]);

const LEADER_LOCK_KEYS = Object.freeze({ all: 1, site: 1, game: 2 });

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

module.exports = { ROLES, parseRole, getProcessRole, runsSite, runsGame, leaderLockKey };
