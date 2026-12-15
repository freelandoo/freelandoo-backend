/**
 * Adapter OPCIONAL do socket.io (auditoria global G-05).
 *
 * Sem adapter (padrão, hoje), `emitToUser`/`emitToConversation` só alcançam os
 * sockets conectados NESTA instância. Com 2+ réplicas, quem está na réplica B
 * não recebe o evento emitido pela réplica A. O adapter faz o emit atravessar
 * as réplicas.
 *
 * `SOCKET_IO_ADAPTER`:
 *   - `none` (padrão): nada muda.
 *   - `redis`: `@socket.io/redis-adapter` + `REDIS_URL` (cliente de redisClient.js).
 *   - `postgres`: `@socket.io/postgres-adapter` sobre o Postgres que já existe
 *     (LISTEN/NOTIFY; segura 1 conexão do pool por instância). Pacotes grandes
 *     usam a tabela `socket_io_attachments`, que precisa de migration própria
 *     antes de ligar (não criada: sem migration nesta fatia).
 * Nenhum pacote está no package.json: instalar é a decisão de escalar. Faltou
 * pacote ou conexão, fica sem adapter e avisa no log — o boot nunca cai por isso.
 *
 * Sticky session: o Railway NÃO tem afinidade. O cliente do front conecta só por
 * `websocket` (lib/realtime.ts), então o handshake e a conexão ficam no mesmo
 * processo; o fallback `polling` com 2+ réplicas falharia ("Session ID unknown").
 */
const { createLogger } = require("../utils/logger");
const { getRedis } = require("../utils/redisClient");

const log = createLogger("realtime-adapter");

function tryRequire(name) {
  try {
    return require(name);
  } catch (err) {
    if (err?.code === "MODULE_NOT_FOUND") return null;
    throw err;
  }
}

function redisAdapter() {
  const mod = tryRequire("@socket.io/redis-adapter");
  const r = getRedis();
  if (!mod || !r) return { reason: !mod ? "@socket.io/redis-adapter não instalado" : "sem REDIS_URL/cliente" };
  const pub = r.client;
  const sub = pub.duplicate();
  if (r.kind === "redis") sub.connect().catch((err) => log.warn("adapter.sub_connect_fail", { message: err?.message }));
  return { adapter: mod.createAdapter(pub, sub, { key: "fl-socket" }) };
}

function postgresAdapter() {
  const mod = tryRequire("@socket.io/postgres-adapter");
  if (!mod) return { reason: "@socket.io/postgres-adapter não instalado" };
  const pool = require("../databases");
  return { adapter: mod.createAdapter(pool, { channelPrefix: "fl_socket", heartbeatInterval: 10_000 }) };
}

/** Liga o adapter pedido em `io`, se der. Devolve o modo efetivo. */
function applySocketAdapter(io) {
  const wanted = String(process.env.SOCKET_IO_ADAPTER || "none").trim().toLowerCase();
  if (wanted === "none" || !wanted) return "none";
  let out;
  try {
    if (wanted === "redis") out = redisAdapter();
    else if (wanted === "postgres") out = postgresAdapter();
    else out = { reason: `valor desconhecido: ${wanted}` };
  } catch (err) {
    out = { reason: err?.message };
  }
  if (!out.adapter) {
    log.warn("adapter.disabled", { wanted, reason: out.reason });
    return "none";
  }
  io.adapter(out.adapter);
  log.info("adapter.enabled", { mode: wanted });
  return wanted;
}

module.exports = { applySocketAdapter };
