/**
 * Ponte entre o site e os servidores do jogo (servidores do jogo, fatia S3).
 *
 * Sentido site → jogo: `deliver(userId, type, payload)` leva um aviso a quem está
 * jogando. Se a pessoa está numa sala DESTE processo, entrega direto pela presença
 * (é sempre o caso em `PROCESS_ROLE=all`, que fica idêntico ao que sempre foi: sem
 * banco, sem fila). Nos papéis separados (`site`/`game`), quem não está aqui entra
 * numa fila; a cada 100 ms a fila acha o servidor de cada um em `mm_player_server`
 * (só servidores no ar: batimento recente) e manda UM `NOTIFY mm_bridge` por
 * servidor de destino. O processo `game` escuta `mm_bridge` numa conexão própria
 * (fora do pool, com reconexão) e entrega o que é dele.
 *
 * Sentido jogo → site: `toSite(event, payload)` leva um aviso a todos os sockets do
 * site (deus solto, estátua). No papel `game` (sem socket.io) vai por `NOTIFY mm_site`.
 *
 * Quem faz o trabalho pesado é quem manda (o site confere bloqueio e grava antes):
 * a ponte só carrega ids e texto curtos. Se ela atrasar ou cair, o aviso atrasa ou
 * se perde, mas o que foi gravado continua gravado e ninguém recebe erro.
 * Se um dia o Postgres não der conta, troca-se o transporte (Redis pub/sub) atrás
 * desta mesma interface.
 */
const { Client } = require("pg");
const presence = require("./meuMundoPresence");
const relay = require("./meuMundoChatRelay");
const { getProcessRole, runsSite } = require("../utils/processRole");
const { STALE_MS } = require("./gameServerRegistry");
const { createLogger } = require("../utils/logger");

const log = createLogger("mm_bridge");

const CHANNEL_GAME = "mm_bridge";
const CHANNEL_SITE = "mm_site";
const FLUSH_MS = 100;
// O Postgres recusa NOTIFY com mais de 8000 bytes; sobra folga para o envelope.
const MAX_NOTIFY_BYTES = 7800;
const MAX_QUEUE = 5000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Entregas que precisam de conta feita NO processo do jogo (o resto é presence.send).
// `dm`: o balão sai em cima de quem mandou, se estiver na mesma sala do destinatário.
const LOCAL = {
  dm: (u, p) => relay.directInGame(u, p.from, { conversationId: p.c, name: p.n, text: p.t }),
};

function deliverLocal(userId, type, payload) {
  const h = LOCAL[type];
  return h ? !!h(userId, payload || {}) : presence.send(userId, type, payload);
}

const SQL_LOOKUP = `
  SELECT ps.id_user::text AS u, ps.server_id AS s
    FROM public.mm_player_server ps
    JOIN public.mm_game_server g ON g.id = ps.server_id
   WHERE ps.id_user = ANY($1::uuid[])
     AND g.status <> 'off'
     AND g.heartbeat_at > now() - make_interval(secs => $2)`;

const state = {
  role: null, // lido do ambiente no primeiro uso (ou por configure)
  pool: null,
  serverId: null, // este processo é o servidor do jogo X (não manda NOTIFY a si mesmo)
  queue: [], // site → jogo: { u, t, p }
  siteQueue: [], // jogo → site: { ev, p }
  timer: null,
  flushing: null,
  warned: new Set(),
};

function role() {
  if (!state.role) state.role = getProcessRole();
  return state.role;
}

function pool() {
  if (!state.pool) state.pool = require("../databases");
  return state.pool;
}

/** Testes e boot: papel, pool e id deste servidor do jogo. */
function configure({ role: r, pool: p, serverId } = {}) {
  if (r !== undefined) state.role = r;
  if (p !== undefined) state.pool = p;
  if (serverId !== undefined) state.serverId = serverId || null;
}

/** O processo pode ter jogador fora dele? (`all` = não: tudo é local) */
function crossProcess() {
  return role() !== "all";
}

function warnOnce(key, data) {
  if (state.warned.has(key)) return;
  state.warned.add(key);
  log.warn(key, data);
}

function schedule() {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    flush().catch(() => {});
  }, FLUSH_MS);
  if (state.timer.unref) state.timer.unref();
}

/**
 * Leva `type`/`payload` a `userId`, onde quer que ele esteja jogando.
 * Devolve `true` só se entregou agora, neste processo; `false` = não está aqui
 * (nos papéis separados o aviso segue pela fila, sem garantia).
 */
function deliver(userId, type, payload) {
  const u = String(userId || "");
  if (!u || !type) return false;
  if (presence.get(u)) return deliverLocal(u, type, payload);
  if (!crossProcess() || !UUID_RE.test(u)) return false;
  if (state.queue.length >= MAX_QUEUE) {
    warnOnce("queue.full", { max: MAX_QUEUE });
    return false;
  }
  state.queue.push({ u, t: String(type), p: payload === undefined ? null : payload });
  schedule();
  return false;
}

/** Aviso do jogo a todos os sockets do site (no papel `game`, pela ponte). */
function toSite(event, payload) {
  if (runsSite(role())) {
    require("./socket").emitToAll(event, payload);
    return true;
  }
  if (state.siteQueue.length >= MAX_QUEUE) {
    warnOnce("site_queue.full", { max: MAX_QUEUE });
    return false;
  }
  state.siteQueue.push({ ev: String(event), p: payload === undefined ? null : payload });
  schedule();
  return false;
}

/**
 * S8: aviso do jogo aos sockets de UMA pessoa no site (sino da Freelandoo). No papel
 * que roda o site entrega direto (`all` = igual a hoje); no `game` vai por `mm_site`.
 */
function toSiteUser(userId, event, payload) {
  const u = String(userId || "");
  if (!u || !event) return false;
  if (runsSite(role())) {
    require("./socket").emitToUser(u, event, payload);
    return true;
  }
  if (!UUID_RE.test(u)) return false;
  if (state.siteQueue.length >= MAX_QUEUE) {
    warnOnce("site_queue.full", { max: MAX_QUEUE });
    return false;
  }
  state.siteQueue.push({ ev: String(event), u, p: payload === undefined ? null : payload });
  schedule();
  return false;
}

/** Junta os itens em envelopes de até MAX_NOTIFY_BYTES (item grande demais sozinho cai). */
function pack(items, envelope) {
  const out = [];
  let cur = [];
  let size = 0;
  const base = Buffer.byteLength(JSON.stringify(envelope([])));
  for (const it of items) {
    const n = Buffer.byteLength(JSON.stringify(it)) + 1;
    if (base + n > MAX_NOTIFY_BYTES) {
      warnOnce("payload.too_big", { bytes: base + n, type: it.t || it.ev });
      continue;
    }
    if (cur.length && base + size + n > MAX_NOTIFY_BYTES) {
      out.push(JSON.stringify(envelope(cur)));
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += n;
  }
  if (cur.length) out.push(JSON.stringify(envelope(cur)));
  return out;
}

async function notify(channel, text) {
  await pool().query("SELECT pg_notify($1, $2)", [channel, text]);
}

async function flushGame(items) {
  if (!items.length) return { sent: 0, dropped: 0 };
  const ids = [...new Set(items.map((m) => m.u))];
  const { rows } = await pool().query(SQL_LOOKUP, [ids, STALE_MS / 1000]);
  const where = new Map(rows.map((r) => [String(r.u), String(r.s)]));
  const byServer = new Map();
  let dropped = 0;
  for (const m of items) {
    const s = where.get(m.u);
    // Não está em servidor nenhum (ou só no próprio, linha velha): o aviso cai; o que
    // foi gravado no banco segue lá.
    if (!s || s === state.serverId) {
      dropped++;
      continue;
    }
    if (!byServer.has(s)) byServer.set(s, []);
    byServer.get(s).push(m);
  }
  let sent = 0;
  for (const [s, list] of byServer) {
    for (const text of pack(list, (m) => ({ s, m }))) {
      await notify(CHANNEL_GAME, text);
      sent++;
    }
  }
  return { sent, dropped };
}

async function flushSite(items) {
  let sent = 0;
  for (const text of pack(items, (e) => ({ e }))) {
    await notify(CHANNEL_SITE, text);
    sent++;
  }
  return { sent };
}

/** Esvazia as filas agora (o temporizador chama a cada 100 ms; o desligamento também). */
async function flush() {
  if (state.flushing) await state.flushing.catch(() => {});
  const items = state.queue.splice(0);
  const siteItems = state.siteQueue.splice(0);
  if (!items.length && !siteItems.length) return { sent: 0, dropped: 0 };
  state.flushing = (async () => {
    const out = { sent: 0, dropped: 0 };
    try {
      const g = await flushGame(items);
      out.sent += g.sent;
      out.dropped += g.dropped;
    } catch (err) {
      out.dropped += items.length;
      warnOnce("flush.failed", { message: err?.message });
    }
    try {
      out.sent += (await flushSite(siteItems)).sent;
    } catch (err) {
      out.dropped += siteItems.length;
      warnOnce("flush_site.failed", { message: err?.message });
    }
    return out;
  })();
  try {
    return await state.flushing;
  } finally {
    state.flushing = null;
  }
}

/** O que chega em `mm_bridge` no processo do jogo `serverId`. */
function handleGameNotify(text, serverId = state.serverId) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return 0;
  }
  if (!msg || msg.s !== serverId || !Array.isArray(msg.m)) return 0;
  let n = 0;
  for (const m of msg.m) {
    try {
      if (m && m.u && m.t && deliverLocal(String(m.u), String(m.t), m.p)) n++;
    } catch (err) {
      warnOnce("deliver.failed", { message: err?.message });
    }
  }
  return n;
}

/**
 * O que chega em `mm_site` no processo do site (do jogo, S3/S8, e dos módulos
 * `politica`/`fitness`, PF5). Entrega só aos sockets daqui: cada réplica escuta.
 */
function handleSiteNotify(text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return 0;
  }
  if (!msg || !Array.isArray(msg.e)) return 0;
  const socket = require("./socket");
  for (const e of msg.e) {
    if (!e || !e.ev) continue;
    if (e.u) socket.emitToUserLocal(String(e.u), e.ev, e.p);
    else socket.emitToAllLocal(e.ev, e.p);
  }
  return msg.e.length;
}

/**
 * Escuta um canal numa conexão própria (LISTEN não serve no pool: a conexão volta
 * para o pool e outro a usa). Cai → reconecta com espera crescente (1 s → 30 s).
 */
function listen({ pool: p, channel, onMessage, logger = log, makeClient }) {
  let client = null;
  let stopped = false;
  let retry = null;
  let wait = 1000;
  const create = makeClient || (() => new Client(p.options));

  async function connect() {
    if (stopped) return;
    const c = create();
    client = c;
    const lost = (why) => {
      if (client !== c) return;
      client = null;
      c.removeAllListeners();
      c.on("error", () => {});
      c.end().catch(() => {});
      if (stopped) return;
      logger.warn("listen.lost", { channel, why, retry_ms: wait });
      retry = setTimeout(connect, wait);
      if (retry.unref) retry.unref();
      wait = Math.min(wait * 2, 30000);
    };
    c.on("error", (err) => lost(err?.message || "error"));
    c.on("end", () => lost("end"));
    c.on("notification", (n) => {
      if (n.channel !== channel) return;
      try {
        onMessage(n.payload);
      } catch (err) {
        logger.warn("listen.handler_failed", { channel, message: err?.message });
      }
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${channel}`);
      if (client !== c) return;
      wait = 1000;
      logger.info("listen.ready", { channel });
    } catch (err) {
      lost(err?.message || "connect");
    }
  }

  const ready = connect();

  async function stop() {
    stopped = true;
    if (retry) clearTimeout(retry);
    const c = client;
    client = null;
    if (c) {
      c.removeAllListeners();
      c.on("error", () => {});
      await c.end().catch(() => {});
    }
  }

  return { ready, stop, connected: () => !!client };
}

/** Processo `game`: escuta `mm_bridge` e entrega o que é deste servidor. */
function startGameListener({ pool: p, serverId, ...rest }) {
  configure({ pool: p, serverId });
  return listen({ pool: p, channel: CHANNEL_GAME, onMessage: (t) => handleGameNotify(t, serverId), ...rest });
}

/** Processo `site`: escuta `mm_site` e repassa aos sockets. */
function startSiteListener({ pool: p, ...rest }) {
  configure({ pool: p });
  return listen({ pool: p, channel: CHANNEL_SITE, onMessage: handleSiteNotify, ...rest });
}

// Só para os testes.
function _reset() {
  if (state.timer) clearTimeout(state.timer);
  state.role = null;
  state.pool = null;
  state.serverId = null;
  state.queue = [];
  state.siteQueue = [];
  state.timer = null;
  state.flushing = null;
  state.warned.clear();
}

module.exports = {
  CHANNEL_GAME,
  CHANNEL_SITE,
  FLUSH_MS,
  MAX_NOTIFY_BYTES,
  configure,
  crossProcess,
  deliver,
  toSite,
  toSiteUser,
  flush,
  pack,
  handleGameNotify,
  handleSiteNotify,
  listen,
  startGameListener,
  startSiteListener,
  _reset,
};
