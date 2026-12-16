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
 *   - `postgres` (o escolhido, sem serviço novo): `@socket.io/postgres-adapter`
 *     sobre o Postgres que já existe, por LISTEN/NOTIFY. Usa um pool PRÓPRIO e
 *     pequeno (`SOCKET_IO_PG_POOL_MAX`, padrão 3: 1 conexão fica presa no LISTEN,
 *     as outras gravam/leem anexos) para não morder o pool da plataforma.
 *     Mensagem > 8 KB vai para a tabela `socket_io_attachments` (migration 780)
 *     e o NOTIFY leva só o id; cada instância apaga os anexos com mais de 30 s.
 * Só ligar com 2+ réplicas do site: com 1 réplica é custo sem ganho. O pacote
 * postgres já vem instalado; o do Redis não. Faltou pacote ou conexão, fica sem
 * adapter e avisa no log — o boot nunca cai por isso.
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

/** Opções do adapter Postgres (exportadas para o teste). */
const PG_ADAPTER_OPTS = Object.freeze({
  channelPrefix: "fl_socket",
  tableName: "socket_io_attachments",
  payloadThreshold: 8_000,
  cleanupInterval: 30_000,
  heartbeatInterval: 10_000,
  heartbeatTimeout: 30_000,
});

function postgresAdapter({ mod = tryRequire("@socket.io/postgres-adapter"), makePool } = {}) {
  if (!mod) return { reason: "@socket.io/postgres-adapter não instalado" };
  if (!process.env.DATABASE_URL && !makePool) return { reason: "sem DATABASE_URL" };
  const pool = makePool
    ? makePool()
    : require("../databases/pool").createPool({
        name: "socket-io-pg",
        connectionString: process.env.DATABASE_URL,
        maxEnv: "SOCKET_IO_PG_POOL_MAX",
        maxDefault: 3,
      });
  // A conexão do LISTEN fica fora do pool (checada para sempre): um erro nela
  // sem ouvinte derrubaria o processo. Loga; o adapter reconecta sozinho no "end".
  pool.on("connect", (client) =>
    client.on("error", (err) => log.warn("adapter.pg_client_error", { message: err?.message })),
  );
  const adapter = mod.createAdapter(pool, {
    ...PG_ADAPTER_OPTS,
    errorHandler: (err) => log.warn("adapter.pg_error", { message: err?.message }),
  });
  return { adapter };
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

module.exports = { applySocketAdapter, postgresAdapter, PG_ADAPTER_OPTS };
