// src/services/MeuMundoArcadeService.js — MEU MUNDO 3D: ARCADE (18/12/2026).
//
// Lugar numa sala de minijogo do Arcade (fora do RPG): a sala é a do código
// (`arcade:<CÓDIGO>`, ver utils/meuMundoArcade.js). Não confere centro, porta,
// energia nem vida do personagem; o corpo é só Vampiro ou Raposa. As salas não
// premiam ninguém em modo Arcade (sem medidor de prática), então nada daqui
// mexe no save do RPG.

const pool = require("../databases");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const { ARCADE_GAMES, ARCADE_BODIES, arcadeKey, normalizeCode } = require("../utils/meuMundoArcade");
const { PAINT_MODES } = require("../utils/meuMundoPaint");
const Party = require("./MeuMundoArcadePartyService");
const { createLogger } = require("../utils/logger");

const log = createLogger("mm.arcade");
const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : undefined);

/** Reservas por minijogo (injetáveis no teste). */
const defaultSeats = () => ({
  jetpack: (o) => require("../realtime/meuMundoJetpack").reserveJetpackSeat(o),
  paint: (o) => require("../realtime/meuMundoPaint").reservePaintSeat(o),
  noturno: (o) => require("../realtime/meuMundoNoturno").reserveNoturnoSeat(o),
  corrida: (o) => require("../realtime/meuMundoCorrida").reserveCorridaSeat(o),
  gincana: (o) => require("../realtime/meuMundoGincana").reserveGincanaSeat(o),
});

/** O id da sala de uma reserva do Colyseus. */
const roomIdOf = (r) => (r && (r.roomId || (r.room && r.room.roomId))) || null;

/** Reserva o lugar de `who` no minijogo. `guestRoom` = convidado: só na sala do anfitrião. */
async function seat({ game, code, body, mode, who, extra, roomId = null, guestRoom = null }, seats) {
  const base = { ...who, centerRoomId: arcadeKey(code), guestRoom };
  const opts = {
    jetpack: () => ({ ...base, body, solo: false, speed: 0, phase: extra.phase }),
    paint: () => ({ ...base, body, mode, map: extra.map || null, roomId }),
    noturno: () => ({ ...base, body, ride: extra.ride || "", phase: extra.phase || "" }),
    corrida: () => ({ ...base, ship: extra.ship, track: extra.track }),
    gincana: () => ({ ...base, body, phase: extra.phase || "cidade" }),
  }[game]();
  return seats[game](opts);
}

class MeuMundoArcadeService {
  /**
   * `game` = minijogo, `code` = código da sala, `body` = vampiro|raposa; o resto é do minijogo
   * (phase, mode, map, roomId, ride, ship, track).
   */
  static async join(idUser, input = {}, deps = {}) {
    const game = String(input.game || "");
    if (!ARCADE_GAMES.includes(game)) return { error: "Minijogo inválido", statusCode: 400 };
    const code = normalizeCode(input.code);
    if (!code) return { error: "Código da sala inválido", statusCode: 400 };
    const body = String(input.body || "");
    if (!ARCADE_BODIES.includes(body)) return { error: "Personagem inválido", statusCode: 400 };
    let mode;
    if (game === "paint") {
      mode = String(input.mode || "1v1");
      if (mode === "solo" || !Object.prototype.hasOwnProperty.call(PAINT_MODES, mode)) return { error: "Modo inválido", statusCode: 400 };
    }
    const seats = deps.seats || defaultSeats();
    const getName = deps.getName || ((id) => MeuMundoStorage.getPublicName(pool, id));
    const multiplayerFor = deps.multiplayerFor || require("./MeuMundoService").multiplayerFor;
    const name = await getName(idUser);
    const extra = { phase: str(input.phase, 24), map: str(input.map, 24), ride: str(input.ride, 24), ship: str(input.ship, 24), track: str(input.track, 40), ...(mode ? { mode } : {}) };
    const back = str(input.roomId, 64) || null;
    let reservation;
    try {
      reservation = await seat({ game, code, body, mode, who: { userId: idUser, name }, extra, roomId: back }, seats);
    } catch (err) {
      log.error("arcade.reserve_fail", { game, message: err.message });
      return { error: "A sala do Arcade não abriu agora.", statusCode: 503 };
    }
    // dupla (mig 786): a partida aberta pelo anfitrião chama o convidado (a volta de uma queda não)
    let launch = null;
    const roomId = roomIdOf(reservation);
    if (!back && roomId) {
      try {
        launch = await (deps.party || Party).launch(idUser, { code, game, body, extra, roomId });
      } catch (err) {
        log.error("arcade.launch_fail", { game, message: err.message });
      }
    }
    log.info("arcade.join", { game, party: launch != null });
    return { multiplayer: multiplayerFor(reservation), code, ...(mode ? { mode } : {}), ...(launch != null ? { launch } : {}) };
  }

  /**
   * O convidado entra na partida que o anfitrião abriu. Tudo (minijogo, fase, modo, veículo) vem
   * do que o anfitrião escolheu; do convidado só o passe da dupla.
   */
  static async guestJoin(input = {}, deps = {}) {
    const p = await Party.guestRow(input);
    if (!p) return { error: "Você saiu desta dupla. Entre de novo com o código.", statusCode: 409, code: "arcade_lost" };
    const late = { error: "Esta partida já começou. Espere a próxima.", statusCode: 409, code: "arcade_late" };
    if (!p.launch_open || !p.launch || !p.launch_room || Number(input.seq) !== p.launch_seq) return late;
    const { game, extra = {} } = p.launch;
    const seats = deps.seats || defaultSeats();
    const multiplayerFor = deps.multiplayerFor || require("./MeuMundoService").multiplayerFor;
    let reservation;
    try {
      const back = input.roomId && input.roomId === p.launch_room ? p.launch_room : null;
      reservation = await seat({ game, code: p.code, body: p.guest_body, mode: extra.mode, who: await Party.seatIdentity(p), extra, roomId: back, guestRoom: p.launch_room }, seats);
    } catch (err) {
      // a sala largou, encheu ou fechou entre o convite e a chegada
      if (err.statusCode !== 503) return late;
      return { error: "A sala do Arcade não abriu agora.", statusCode: 503 };
    }
    log.info("arcade.guest_join", { game, registered: !!p.guest_user });
    return { multiplayer: multiplayerFor(reservation), ...(extra.mode ? { mode: extra.mode } : {}) };
  }
}

module.exports = MeuMundoArcadeService;
