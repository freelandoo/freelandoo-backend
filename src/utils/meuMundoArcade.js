// src/utils/meuMundoArcade.js — MEU MUNDO 3D: ARCADE (18/12/2026).
//
// Minijogos com amigos FORA do RPG: a pessoa escolhe Vampiro ou Raposa (os jovens
// clássicos), um minijogo e uma sala por código. A sala de Arcade é uma sala comum
// do minijogo cuja chave de agrupamento (`centerRoomId`, já usada no filterBy de
// todas) é `arcade:<CÓDIGO>` — só quem tem o mesmo código cai nela, e ninguém do RPG.
//
// Numa sala de Arcade: não precisa estar no centro nem perto da porta, não confere
// energia, NÃO cria o medidor de prática (é por ele que passam todos os prêmios:
// aventura, atributo, recibo, placar) e o Paint não grava recorde do lugar.

const ARCADE_PREFIX = "arcade:";
/** Minijogos do Arcade (os que têm sala em grupo). */
const ARCADE_GAMES = Object.freeze(["jetpack", "paint", "noturno", "corrida", "gincana"]);
/** Só os dois clássicos (regra do Alex). */
const ARCADE_BODIES = Object.freeze(["vampiro", "raposa"]);
/** Espera pelo amigo (a sala comum espera 20 s). */
const ARCADE_LOBBY_MS = 120000;
/** Chegou o segundo humano: larga logo. */
const ARCADE_GO_MS = 6000;
const CODE_RE = /^[A-Z0-9]{4,8}$/;

/** Código digitado → normalizado (maiúsculo, sem espaço/traço) ou null. */
function normalizeCode(raw) {
  if (typeof raw !== "string") return null;
  const c = raw.toUpperCase().replace(/[\s-]/g, "");
  return CODE_RE.test(c) ? c : null;
}

const arcadeKey = (code) => ARCADE_PREFIX + code;
const isArcadeKey = (centerRoomId) => typeof centerRoomId === "string" && centerRoomId.startsWith(ARCADE_PREFIX) && !!normalizeCode(centerRoomId.slice(ARCADE_PREFIX.length));
const lobbyMsFor = (arcade, normalMs) => (arcade ? ARCADE_LOBBY_MS : normalMs);

/** Sala de Arcade em espera com `humans` pessoas: com 2 ou mais, a largada chega em ARCADE_GO_MS. */
function hurryUntil(until, humans, now = Date.now()) {
  if (humans < 2) return until;
  return Math.min(until, now + ARCADE_GO_MS);
}

module.exports = {
  ARCADE_PREFIX,
  ARCADE_GAMES,
  ARCADE_BODIES,
  ARCADE_LOBBY_MS,
  ARCADE_GO_MS,
  normalizeCode,
  arcadeKey,
  isArcadeKey,
  lobbyMsFor,
  hurryUntil,
};
