/**
 * Store plugável do rate limit (auditoria global G-04).
 *
 * `RATE_LIMIT_STORE`:
 *   - `memory` (padrão): contador na memória do processo — o comportamento de
 *     sempre. Com N réplicas o limite efetivo vira N× e um deploy zera tudo.
 *   - `redis`: contador no Redis, igual em todas as réplicas. Só liga se houver
 *     `REDIS_URL` e cliente instalado (ver redisClient.js); senão volta para a
 *     memória com aviso no log, sem derrubar o boot.
 *
 * Cada limitador recebe o SEU store (o express-rate-limit recusa store
 * compartilhado) com prefixo próprio: `rl:<nome>:<ip>`.
 * Redis fora do ar = o limitador deixa passar (`passOnStoreError` no
 * rateLimit.js): rate limit é proteção, não pode virar indisponibilidade.
 */
const { getRedis } = require("./redisClient");
const { createLogger } = require("./logger");

const log = createLogger("rate-limit-store");

// INCR atômico; a janela começa no primeiro acerto (PEXPIRE só quando não há TTL).
const INCR_LUA = `
local c = redis.call('INCR', KEYS[1])
local t = redis.call('PTTL', KEYS[1])
if t < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  t = tonumber(ARGV[1])
end
return {c, t}`;

class RedisRateStore {
  constructor(command, prefix) {
    this.command = command;
    this.prefix = prefix;
    this.localKeys = false;
    this.windowMs = 60_000;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  key(k) {
    return `${this.prefix}${k}`;
  }

  async get(k) {
    const [hits, ttl] = await Promise.all([this.command(["GET", this.key(k)]), this.command(["PTTL", this.key(k)])]);
    if (hits === null || hits === undefined) return undefined;
    return { totalHits: Number(hits), resetTime: new Date(Date.now() + Math.max(0, Number(ttl))) };
  }

  async increment(k) {
    const [hits, ttl] = await this.command(["EVAL", INCR_LUA, "1", this.key(k), String(this.windowMs)]);
    return { totalHits: Number(hits), resetTime: new Date(Date.now() + Math.max(0, Number(ttl))) };
  }

  async decrement(k) {
    await this.command(["DECR", this.key(k)]);
  }

  async resetKey(k) {
    await this.command(["DEL", this.key(k)]);
  }
}

let warned = false;

/** Modo efetivo: "redis" só quando pedido E disponível. */
function storeMode() {
  const wanted = String(process.env.RATE_LIMIT_STORE || "memory").trim().toLowerCase();
  if (wanted !== "redis") return "memory";
  if (getRedis()) return "redis";
  if (!warned) {
    warned = true;
    log.warn("store.fallback_memory", { wanted, reason: "sem REDIS_URL ou sem cliente Redis instalado" });
  }
  return "memory";
}

/**
 * Store para um limitador. `undefined` = deixa o express-rate-limit usar o
 * MemoryStore dele (padrão, idêntico ao de antes).
 */
function createRateLimitStore(name) {
  if (storeMode() !== "redis") return undefined;
  return new RedisRateStore(getRedis().command, `rl:${name}:`);
}

module.exports = { createRateLimitStore, storeMode, RedisRateStore };
