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
    const base = { userId: idUser, name, centerRoomId: arcadeKey(code) };
    const opts = {
      jetpack: () => ({ ...base, body, solo: false, speed: 0, phase: str(input.phase, 24) }),
      paint: () => ({ ...base, body, mode, map: str(input.map, 24) || null, roomId: str(input.roomId, 64) || null }),
      noturno: () => ({ ...base, body, ride: String(input.ride || "").slice(0, 24), phase: String(input.phase || "").slice(0, 24) }),
      corrida: () => ({ ...base, ship: str(input.ship, 24), track: str(input.track, 40) }),
      gincana: () => ({ ...base, body, phase: String(input.phase || "cidade").slice(0, 24) }),
    }[game]();
    let reservation;
    try {
      reservation = await seats[game](opts);
    } catch (err) {
      log.error("arcade.reserve_fail", { game, message: err.message });
      return { error: "A sala do Arcade não abriu agora.", statusCode: 503 };
    }
    log.info("arcade.join", { game });
    return { multiplayer: multiplayerFor(reservation), code, ...(mode ? { mode } : {}) };
  }
}

module.exports = MeuMundoArcadeService;
