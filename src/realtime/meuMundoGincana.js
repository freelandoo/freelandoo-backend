// src/realtime/meuMundoGincana.js — MEU MUNDO 3D: Gincana em grupo (mm3d-47)
//
// Corrida de obstáculos sobre o mar (pedido do Alex: a dinâmica do vídeo,
// com os nossos personagens). Mesmo molde do Rolê Noturno: uma sala por
// largada, do MESMO centro (filterBy centerRoomId, a mais cheia primeiro),
// espera até LOBBY_MS desde que abriu (ou larga na hora com 8) → tranca →
// contagem → prova → resultado → fecha.
//
// Diferente do Rolê, as vagas que sobram ficam com o COMPUTADOR, rodado AQUI
// com a regra única (src/utils/meuMundoGincana.js, GERADO do TS do front). O
// percurso é função do tempo da prova: barras, pêndulos, luvas e bolas ficam
// no mesmo lugar em todos os aparelhos sem viajar. O corpo de cada pessoa é
// do APARELHO dela (pose a 20 Hz); a sala recusa o impossível (andar mais do
// que o mergulho e a pancada empurram, chegar sem passar pela subida, posto
// pulado) e devolve todas as poses a 20 Hz. A prova acaba quando todas as
// pessoas chegaram ou saíram, ou no tempo limite; quem não chegou fica pela
// distância. Sem moeda da vida (como os outros minijogos do centro).
//
// A pessoa continua presente no centro (como no Rolê/Paint/corrida).
//
// Gincana 2.0 (2026-11-16): uma sala por FASE (filterBy centro + fase; a fase
// vem na reserva e vai no "start"); a pose leva `g` (vaga que a pessoa está
// agarrando — a sala aplica o "segurado" nos computadores) e o resultado leva
// `q` (classificou: chegou dentro da vaga, GINCANA.qualify das 8).

const { Room, ServerError, matchMaker } = require("@colyseus/core");
const { schema, t } = require("@colyseus/schema");
const pool = require("../databases");
const AuthStorage = require("../storages/AuthStorage");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const presence = require("./meuMundoPresence");
const G = require("../utils/meuMundoGincana");
const { createLogger } = require("../utils/logger");

const log = createLogger("meuMundo.gincana");
const { PracticeMeter, topHalfWinners } = require("./meuMundoPractice");
const { isArcadeKey, lobbyMsFor, arcadeHurry, seatIn, guestPass, arcadeStart, arcadeFinish } = require("../utils/meuMundoArcade");

const GINCANA_ROOM = "gincana";
const SEATS = 8;
const CLOSE = { REPLACED: 4009, FORBIDDEN: 4003, ABUSE: 4029 };
const TICK_MS = 50; // 20 Hz
const MAX_MSG_PER_SEC = 45;
const ABUSE_DROPS = 300;
const COUNTDOWN_S = G.GINCANA.countdown;
/** Mais rápido possível no chão/ar (mergulho embalado ou pancada), com folga. */
const MAX_V = 18;
/** Sem pose por este tempo no meio da prova = saiu (aba fechada, rede morta). */
const SILENT_S = 8;

/** Computadores: nomes de doce (iguais nos três idiomas) e corpos variados. */
const BOT_NAMES = ["Pipoca", "Jujuba", "Paçoca", "Cocada", "Quindim", "Bolacha", "Brigadeiro", "Pudim", "Canjica", "Suspiro"];
const BOT_BODIES = ["sergio", "ekaterina", "sergio", "ekaterina", "sergio", "ekaterina", "sergio", "ekaterina"];

/** Prazos (a suíte e2e encurta). */
const timing = { lobbyMs: 20000, closeMs: 20000 }; // espera de 20 s em todos os minijogos (Alex, 2026-11-08; antes 1 min)

const GnPlayer = schema(
  {
    slot: t.uint8(),
    name: t.string(),
    online: t.boolean(),
  },
  "GNPlayer"
);

const GnState = schema(
  {
    phase: t.string(), // "lobby" | "countdown" | "run" | "end"
    until: t.float64(), // ms (epoch): fim da espera ou fechamento depois do fim
    time: t.float32(), // s de prova (negativo na contagem)
    players: t.map(GnPlayer),
    result: t.string(), // JSON do resultado (fim)
  },
  "GNState"
);

/** userId → { room, sessionId } (uma sessão por pessoa entre as salas da Gincana). */
const byUser = new Map();
/** roomId → sala viva. */
const rooms = new Map();

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : NaN);
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

class GincanaRoom extends Room {
  async onCreate(options) {
    this.centerRoomId = String(options.centerRoomId || "");
    // Arcade (18/12): sala por código, fora do RPG (sem centro, energia, medidor nem recorde)
    this.arcade = isArcadeKey(this.centerRoomId);
    this.phase = G.GINCANA_PHASES.includes(options.phase) ? options.phase : "cidade";
    this.course = G.courseOf(this.phase);
    this.maxClients = SEATS;
    this.patchRate = 100;
    this.seatReservationTimeout = 15;
    this.setState(new GnState());
    this.state.phase = "lobby";
    this.state.until = Date.now() + lobbyMsFor(this.arcade, timing.lobbyMs);
    /** sessionId → { userId, slot, body, look, at, bucket, ... } */
    this.seats = new Map();
    /** A prova (regra única) e os nomes das vagas. */
    this.race = null;
    this.names = new Map();
    this.bots = new Set();
    this.startedAt = 0;
    this.closeTimer = null;
    rooms.set(this.roomId, this);
    this.onMessage("p", (client, msg) => this.onPose(client, msg));
    this.onMessage("ping", (client, msg) => this.onPing(client, msg));
    this.setSimulationInterval(() => this.loop(), TICK_MS);
    log.info("gincana.create", { roomId: this.roomId, phase: this.phase });
  }

  async onJoin(client, options) {
    const userId = options.userId;
    const here = userId ? presence.get(userId) : null;
    const admin = userId && (guestPass(this, options) || (await AuthStorage.isAdmin(pool, userId)));
    const sameCenter = this.arcade || (here && here.scene === "center" && here.id === this.centerRoomId);
    if (!admin || !sameCenter || this.state.phase !== "lobby") {
      log.warn("gincana.join_denied", { roomId: this.roomId });
      throw new ServerError(CLOSE.FORBIDDEN, "acesso negado à gincana");
    }
    // SPENT (03/12/2026): sem energia não entra em minijogo (só dormindo)
    if (!this.arcade && (await require("../services/MeuMundoLifeService").playBlock(userId))) throw new ServerError(CLOSE.FORBIDDEN, "sem energia");
    const prev = byUser.get(userId);
    if (prev && !(prev.room === this && prev.sessionId === client.sessionId)) prev.room.replace(prev.sessionId);
    const body = MeuMundoStorage.BODIES.includes(options.body) ? options.body : "sergio";
    const look = "";
    const slot = this.freeSlot();
    this.state.players.set(client.sessionId, new GnPlayer({ slot, name: String(options.name || "jogador").slice(0, 24), online: true }));
    this.seats.set(client.sessionId, { userId, slot, body, look, at: 0, gone: false, bucket: MAX_MSG_PER_SEC, lastRefill: Date.now(), drops: 0, dropsSince: Date.now() });
    byUser.set(userId, { room: this, sessionId: client.sessionId });
    if (this.arcade) arcadeHurry(this, client);
    client.send("welcome", { slot, left: Math.max(0, this.state.until - Date.now()) });
    if (this.seats.size >= SEATS) this.start();
    log.info("gincana.join", { roomId: this.roomId, people: this.seats.size, slot });
  }

  onLeave(client) {
    const s = this.seats.get(client.sessionId);
    const p = this.state.players.get(client.sessionId);
    if (!s || !p) return;
    const mine = byUser.get(s.userId);
    if (mine && mine.room === this && mine.sessionId === client.sessionId) byUser.delete(s.userId);
    if (this.race) {
      // na prova: fica com o que tinha, como "saiu"
      p.online = false;
      this.markGone(s);
      if (this.meter) this.meter.settle(s.userId);
      if (!this.clients.length) this.disconnect();
      return;
    }
    this.seats.delete(client.sessionId);
    this.state.players.delete(client.sessionId);
  }

  onDispose() {
    rooms.delete(this.roomId);
    for (const s of this.seats.values()) {
      const mine = byUser.get(s.userId);
      if (mine && mine.room === this) byUser.delete(s.userId);
    }
    if (this.closeTimer) this.closeTimer.clear();
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  freeSlot() {
    const used = new Set([...this.seats.values()].map((s) => s.slot));
    for (let i = 0; i < SEATS; i++) if (!used.has(i)) return i;
    return 0;
  }

  markGone(s) {
    if (s.gone) return;
    s.gone = true;
    if (this.race) this.race.setGone(s.slot);
  }

  replace(sessionId) {
    const client = this.clients.find((c) => c.sessionId === sessionId);
    if (client) {
      client.send("replaced", {});
      client.leave(CLOSE.REPLACED);
    } else {
      const s = this.seats.get(sessionId);
      if (s && this.race) this.markGone(s);
      else {
        this.seats.delete(sessionId);
        this.state.players.delete(sessionId);
      }
    }
  }

  takeToken(client, s) {
    const now = Date.now();
    s.bucket = Math.min(MAX_MSG_PER_SEC, s.bucket + ((now - s.lastRefill) / 1000) * MAX_MSG_PER_SEC);
    s.lastRefill = now;
    if (s.bucket >= 1) {
      s.bucket -= 1;
      return true;
    }
    if (now - s.dropsSince > 10000) {
      s.drops = 0;
      s.dropsSince = now;
    }
    s.drops += 1;
    if (s.drops > ABUSE_DROPS) client.leave(CLOSE.ABUSE);
    return false;
  }

  /**
   * Só o possível: anda no máximo MAX_V (folga de 2 m); volta para trás só
   * para um posto já alcançado (caiu na água); posto um de cada vez e só
   * passando por ele; chegada só no alto, depois do mínimo de tempo.
   */
  accept(s, msg) {
    const b = this.race.runner(s.slot);
    // chegou ou ficou fora (Gincana 3): a pose não muda mais nada
    if (!b || b.fin >= 0 || b.out >= 0) return;
    const now = Date.now();
    const dt = s.at ? Math.min(3, (now - s.at) / 1000) : 0.5;
    let x = num(msg.x);
    let y = num(msg.y);
    let z = num(msg.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    x = Math.max(-40, Math.min(40, x));
    y = Math.max(-12, Math.min(30, y));
    const C = this.course;
    z = Math.max(-12, Math.min(C.finishZ + 12, z));
    const d = Math.hypot(x - b.x, z - b.z);
    const reach = MAX_V * dt + 2;
    if (d > reach) {
      // volta ao posto (caiu na água): até o posto alcançado
      const back = [];
      for (let cp = 0; cp <= b.cp; cp++) back.push(G.spawnAt(C, cp, s.slot));
      if (!back.some((p) => Math.hypot(p.x - x, p.z - z) < 4)) {
        const k = reach / d;
        x = b.x + (x - b.x) * k;
        z = b.z + (z - b.z) * k;
      }
    }
    let cp = Math.max(0, Math.floor(num(msg.cp) || 0));
    if (cp > b.cp) cp = C.checkpoints[b.cp + 1] && z >= C.checkpoints[b.cp + 1].z - 3 ? b.cp + 1 : b.cp;
    else cp = b.cp;
    const a = Math.max(0, Math.min(8, Math.floor(num(msg.a) || 0)));
    let fin = -1;
    const n = num(msg.n);
    const t = this.state.time;
    if (Number.isFinite(n) && n >= 0 && z >= C.finishZ - 2 && y >= C.finishY - 1 && t >= C.minFinish && cp >= C.checkpoints.length - 1) {
      // o tempo é o da sala (o aparelho só atrasa ~meia volta da rede)
      fin = Math.max(t - 0.6, Math.min(t, n));
    }
    // agarrando alguém (outra vaga que existe)
    const gv = Math.floor(num(msg.g));
    const g = Number.isFinite(gv) && gv >= 0 && gv < SEATS && gv !== s.slot ? gv : -1;
    s.at = now;
    this.race.setRemote(s.slot, { x, y, z, f: num(msg.f) || 0, a, cp, fin, g });
    if (fin >= 0) log.info("gincana.finish", { roomId: this.roomId, slot: s.slot, t: r2(fin) });
  }

  // ── mensagens ──────────────────────────────────────────────────────────────

  onPose(client, msg) {
    const s = this.seats.get(client.sessionId);
    if (!s || s.gone || !this.race || this.state.phase !== "run" || !msg || !this.takeToken(client, s)) return;
    this.accept(s, msg);
    if (this.meter) this.meter.pose(s.userId, msg);
  }

  onPing(client, msg) {
    const s = this.seats.get(client.sessionId);
    if (!s || !this.takeToken(client, s)) return;
    client.send("pong", { c: Number(msg && msg.c) || 0, t: this.state.time });
  }

  // ── prova ──────────────────────────────────────────────────────────────────

  start() {
    if (this.startedAt) return;
    const seed = (Math.floor(Math.random() * 0x7fffffff) | 1) >>> 0;
    const humans = new Map([...this.seats.values()].map((s) => [s.slot, s]));
    const seats = [];
    let bot = 0;
    for (let slot = 0; slot < SEATS; slot++) {
      const h = humans.get(slot);
      if (h) {
        const p = [...this.state.players.values()].find((q) => q.slot === slot);
        const name = p ? p.name : "";
        this.names.set(slot, name);
        seats.push({ slot, name, body: h.body, look: h.look, bot: false });
        continue;
      }
      const name = BOT_NAMES[(seed + bot++) % BOT_NAMES.length];
      const look = "";
      this.names.set(slot, name);
      this.bots.add(slot);
      seats.push({ slot, name, body: BOT_BODIES[slot % BOT_BODIES.length], look, bot: true });
    }
    // mm3d-59: a sala mede a prática de cada pessoa (tempo ativo de verdade)
    this.meter = this.arcade ? null : new PracticeMeter("gincana", `gincana:${this.roomId}:${Date.now()}`, log);
    if (this.arcade) arcadeStart(this);
    this.race = new G.GincanaRace(
      seed,
      seats.map((s) => ({ slot: s.slot, ctl: s.bot ? "bot" : "remote" })),
      COUNTDOWN_S,
      this.phase
    );
    this.startedAt = Date.now();
    this.state.phase = "countdown";
    this.state.time = -COUNTDOWN_S;
    this.state.until = 0;
    void this.lock();
    for (const client of this.clients) {
      const s = this.seats.get(client.sessionId);
      if (s) client.send("start", { me: s.slot, seed, countdown: COUNTDOWN_S, seats, phase: this.phase });
    }
    log.info("gincana.start", { roomId: this.roomId, phase: this.phase, people: humans.size, bots: this.bots.size });
  }

  loop() {
    if (!this.startedAt) {
      if (this.state.phase === "lobby" && Date.now() >= this.state.until && this.seats.size > 0) this.start();
      return;
    }
    if (this.state.phase === "end") return;
    this.state.time = (Date.now() - this.startedAt) / 1000 - COUNTDOWN_S;
    if (this.state.phase === "countdown" && this.state.time >= 0) this.state.phase = "run";
    // computadores (e os ladrilhos) andam no relógio da sala
    this.race.advance(this.state.time, undefined, null, 12);
    if (this.state.phase !== "run") return this.snapshot();
    const now = Date.now();
    for (const s of this.seats.values()) {
      if (s.gone) continue;
      const since = s.at || this.startedAt + COUNTDOWN_S * 1000;
      const b = this.race.runner(s.slot);
      if (b && b.fin < 0 && b.out < 0 && now - since > SILENT_S * 1000) this.markGone(s);
    }
    this.snapshot();
    if (this.race.over() || this.state.time > this.race.limit() + 2) this.finish();
  }

  /** Todos a 20 Hz: [vaga, x, y, z, rumo, animação, posto, chegada, agarrando] por corredor. */
  snapshot() {
    const c = [];
    for (const b of this.race.runners) {
      const p = this.race.pose(b.slot);
      c.push(b.slot, r3(p.x), r3(p.y), r2(p.z), r2(p.f), p.a, p.cp, r2(p.fin), p.g);
    }
    this.broadcast("s", { t: r3(this.state.time), c });
  }

  finish() {
    const gone = new Set([...this.seats.values()].filter((s) => s.gone).map((s) => s.slot));
    const rows = this.race.standings().map((r) => ({
      slot: r.slot,
      name: this.names.get(r.slot) || "",
      bot: this.bots.has(r.slot),
      fin: r.fin >= 0 ? r2(r.fin) : -1,
      dist: Math.round(r.dist),
      gone: gone.has(r.slot),
      q: !!r.q,
      // Gincana 3: pontos (coleta/zona) e quando ficou fora
      pts: r.pts || 0,
      out: r.out >= 0 ? r2(r.out) : -1,
    }));
    this.state.result = JSON.stringify({ rows, phase: this.phase });
    this.state.phase = "end";
    this.state.until = Date.now() + timing.closeMs;
    log.info("gincana.end", { roomId: this.roomId, phase: this.phase, people: this.seats.size, first: rows[0] ? rows[0].slot : -1 });
    // prática de quem jogou (vitória = chegou em 1º)
    if (this.arcade) arcadeFinish(this, "gincana", rows.filter((r) => !r.bot && !r.gone).map((r) => ([...this.seats.values()].find((s) => s.slot === r.slot) || {}).userId), { log });
    if (this.meter) {
      // R9: vence a metade de cima da classificação, classificado (corrida: chegou; sobrevivência: em pé;
      // coleta/zona: com ponto), pessoa e sem ter saído
      const seatOf = (slot) => [...this.seats.values()].find((s) => s.slot === slot);
      const wins = topHalfWinners(rows.map((r) => (r.q && !r.bot && !r.gone ? { userId: (seatOf(r.slot) || {}).userId } : null)));
      // N1: placar da semana = o tempo de chegada (ms; menor é melhor; quem não chegou fica de fora)
      const scores = new Map();
      for (const s of this.seats.values()) {
        const r = rows.find((x) => x.slot === s.slot);
        if (this.course.mode === "race" && s.userId && r && r.fin >= 0 && !r.gone) scores.set(s.userId, Math.round(r.fin * 1000));
      }
      this.meter.settle(null, wins, scores);
    }
    this.closeTimer = this.clock.setTimeout(() => this.disconnect(), timing.closeMs);
  }
}

// ── API para o serviço ───────────────────────────────────────────────────────

let ready = false;
function define(gameServer) {
  gameServer.define(GINCANA_ROOM, GincanaRoom).filterBy(["centerRoomId", "phase"]).sortBy({ clients: -1 });
  ready = true;
}

/** Reserva o lugar na próxima largada do centro em que a pessoa está (quem chama já conferiu papel, centro e porta). */
async function reserveGincanaSeat({ userId, name, centerRoomId, body, phase, guestRoom = null }) {
  if (!ready) throw Object.assign(new Error("multiplayer indisponível"), { statusCode: 503 });
  const options = { centerRoomId, userId, name, body, phase: G.GINCANA_PHASES.includes(phase) ? phase : "cidade" };
  let last = null;
  for (let i = 0; i < 4; i++) {
    try {
      return await seatIn(matchMaker, GINCANA_ROOM, options, guestRoom);
    } catch (err) {
      last = err;
      if (!/full|SeatReservation|locked/i.test(String(err && err.name + err.message))) throw err;
    }
  }
  throw last;
}

/** A pessoa saiu do centro (voltou para casa): sai da gincana também. */
function leaveGincana(userId) {
  const mine = byUser.get(userId);
  if (!mine) return;
  byUser.delete(userId);
  mine.room.replace(mine.sessionId);
}

async function gincanaStatus() {
  const list = await matchMaker.query({ name: GINCANA_ROOM });
  return { gincanaRooms: list.length, gincanaClients: list.reduce((n, r) => n + (r.clients || 0), 0) };
}

/** Quem está numa sala deste minijogo agora (S7: conta como dentro do servidor). */
function playingUsers() {
  return [...byUser.keys()];
}

module.exports = {
  playingUsers,
  define,
  reserveGincanaSeat,
  leaveGincana,
  gincanaStatus,
  GINCANA_ROOM,
  // só para a suíte e2e
  _gincanaRooms: () => [...rooms.values()],
  _gincanaTiming: timing,
};
