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
//
// 19/12 — DUPLA (mig 786, MeuMundoArcadePartyService): o convidado entra sem conta. A vaga
// dele é reservada pelo SERVIDOR com `arcadeGuest`, só na sala que o anfitrião abriu
// (`seatIn`), e a sala conta no fim quem venceu (`arcadeFinish`).

const crypto = require("crypto");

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

// sem 0/O/1/I (lido em voz alta ou digitado no celular sem confusão)
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Código novo de 6 letras. */
const newCode = () => Array.from({ length: 6 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join("");

const arcadeKey = (code) => ARCADE_PREFIX + code;
const isArcadeKey = (centerRoomId) => typeof centerRoomId === "string" && centerRoomId.startsWith(ARCADE_PREFIX) && !!normalizeCode(centerRoomId.slice(ARCADE_PREFIX.length));
const lobbyMsFor = (arcade, normalMs) => (arcade ? ARCADE_LOBBY_MS : normalMs);

/** Sala de Arcade em espera com `humans` pessoas: com 2 ou mais, a largada chega em ARCADE_GO_MS. */
function hurryUntil(until, humans, now = Date.now()) {
  if (humans < 2) return until;
  return Math.min(until, now + ARCADE_GO_MS);
}

/** Vaga na sala: o convidado SÓ na do anfitrião (`guestRoom`), nunca abre uma; os demais, a do código. */
function seatIn(matchMaker, roomName, options, guestRoom = null) {
  return guestRoom ? matchMaker.joinById(guestRoom, { ...options, arcadeGuest: true }) : matchMaker.joinOrCreate(roomName, options);
}

/**
 * O convidado da dupla entra sem ser admin. `options` vem da reserva feita pelo servidor
 * (o navegador só usa a reserva pronta), então não dá para se declarar convidado de fora.
 */
const guestPass = (room, options) => room.arcade === true && options.arcadeGuest === true;

/** Chegou mais alguém na espera: larga logo, e o relógio de quem já estava acompanha (`welcome` de novo). */
function arcadeHurry(room, joined) {
  if (room.state.phase !== "lobby") return;
  const until = hurryUntil(room.state.until, room.seats.size);
  if (until === room.state.until) return;
  room.state.until = until;
  for (const c of room.clients) {
    const s = c === joined ? null : room.seats.get(c.sessionId);
    if (s) c.send("welcome", { slot: s.slot, until, left: Math.max(0, until - Date.now()), ...(room.mode ? { mode: room.mode } : {}) });
  }
}

/** Largou: quem são as pessoas desta partida (quem sair no meio continua contando como adversário). */
function arcadeStart(room) {
  room.arcadeRoster = [...room.seats.values()].map((s) => s.userId).filter(Boolean);
}

/**
 * Fim da partida de Arcade: vence a pessoa mais bem colocada (`ranked` = ids das pessoas que
 * não saíram, do melhor ao pior). `all` = todos de `ranked` venceram (time do Paint). Sozinho
 * contra computadores não conta. Fora do laço da sala: erro só registrado.
 */
function arcadeFinish(room, game, ranked, { all = false, log } = {}) {
  const players = room.arcadeRoster || [];
  if (players.length < 2) return;
  const ids = ranked.filter(Boolean);
  const code = room.centerRoomId.slice(ARCADE_PREFIX.length);
  require("../services/MeuMundoArcadePartyService")
    .settle({ code, roomId: room.roomId, game, players, winners: all ? ids : ids.slice(0, 1) })
    .catch((err) => log && log.warn("arcade.settle_fail", { game, message: err.message }));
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
  newCode,
  seatIn,
  guestPass,
  arcadeHurry,
  arcadeStart,
  arcadeFinish,
};
