/**
 * Cliente Redis OPCIONAL e compartilhado (rate limit, cache, adapter do socket.io).
 *
 * Hoje a Freelandoo roda com UMA réplica e sem Redis: tudo fica em memória e
 * este módulo devolve `null`. Ele só liga quando as DUAS coisas existirem:
 *   1. a variável `REDIS_URL` (Railway: serviço Redis no mesmo projeto);
 *   2. um cliente instalado — `ioredis` ou `redis` (v4+). Nenhum dos dois está
 *      no package.json de propósito: instalar é a decisão de escalar.
 * Faltou qualquer uma, os chamadores ficam na memória do processo (com um aviso
 * no log quando pediram Redis e não deu).
 *
 * `command(args)` é a ponte única: os dois clientes mandam comando cru, então os
 * stores não dependem de qual biblioteca foi instalada.
 */
const { createLogger } = require("./logger");

const log = createLogger("redis");

let state = null; // { client, command, kind } | false (tentado e indisponível)

function loadClient(url) {
  try {
    const IORedis = require("ioredis");
    const client = new IORedis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false });
    client.on("error", (err) => log.warn("redis.error", { kind: "ioredis", message: err?.message }));
    return { client, kind: "ioredis", command: (args) => client.call(...args) };
  } catch (err) {
    if (err?.code !== "MODULE_NOT_FOUND") throw err;
  }
  try {
    const { createClient } = require("redis");
    const client = createClient({ url });
    client.on("error", (err) => log.warn("redis.error", { kind: "redis", message: err?.message }));
    client.connect().catch((err) => log.warn("redis.connect_fail", { message: err?.message }));
    return { client, kind: "redis", command: (args) => client.sendCommand(args.map(String)) };
  } catch (err) {
    if (err?.code !== "MODULE_NOT_FOUND") throw err;
  }
  return null;
}

/** Cliente compartilhado ou `null` (sem REDIS_URL ou sem biblioteca instalada). */
function getRedis() {
  if (state !== null) return state || null;
  const url = String(process.env.REDIS_URL || "").trim();
  if (!url) {
    state = false;
    return null;
  }
  let loaded = null;
  try {
    loaded = loadClient(url);
  } catch (err) {
    log.warn("redis.init_fail", { message: err?.message });
  }
  if (!loaded) {
    log.warn("redis.unavailable", { reason: "REDIS_URL definido, mas nem ioredis nem redis estão instalados" });
    state = false;
    return null;
  }
  log.info("redis.enabled", { kind: loaded.kind });
  state = loaded;
  return state;
}

/** Só para testes: esquece o cliente (ou injeta um falso). */
function _setRedisForTests(fake) {
  state = fake === undefined ? null : fake;
}

module.exports = { getRedis, _setRedisForTests };
