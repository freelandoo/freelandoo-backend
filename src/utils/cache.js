/**
 * Cache abstrato (auditoria global F6b).
 *
 * Os services guardavam resultado caro em `new Map()` solto: sem teto (cresce
 * até reiniciar), sem TTL comum e preso à instância. Este módulo dá uma forma
 * única — `createCache({ name, ttlMs, max })` → `get/set/del/wrap` assíncronos —
 * para que trocar de memória para Redis seja só configuração.
 *
 * `CACHE_STORE`:
 *   - `memory` (padrão): Map por instância, com TTL e teto (`max`, despeja o
 *     mais antigo). Com réplicas, cada uma tem o seu (aceitável para dado que
 *     já tolera minutos de atraso).
 *   - `redis`: valor em JSON no Redis com expiração (`c:<nome>:<chave>`), igual
 *     em todas as réplicas. Só com `REDIS_URL` + cliente instalado; erro do
 *     Redis cai na memória daquela chamada, nunca quebra a requisição.
 *
 * Não serve para estado vivo (salas, presença) nem para o que precisa ser
 * invalidado na hora em todas as réplicas — isso pede pub/sub (ver
 * docs/auditoria-global/autoscaling.md).
 */
const { getRedis } = require("./redisClient");
const { createLogger } = require("./logger");

const log = createLogger("cache");

function wantsRedis() {
  return String(process.env.CACHE_STORE || "memory").trim().toLowerCase() === "redis";
}

function createMemoryStore(max) {
  const map = new Map(); // chave → { v, exp }
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      if (hit.exp <= Date.now()) {
        map.delete(key);
        return undefined;
      }
      return hit.v;
    },
    set(key, v, ttlMs) {
      if (map.has(key)) map.delete(key);
      map.set(key, { v, exp: Date.now() + ttlMs });
      while (map.size > max) map.delete(map.keys().next().value);
    },
    del(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
    size() {
      return map.size;
    },
  };
}

/**
 * @param {{ name: string, ttlMs: number, max?: number }} opts
 */
function createCache({ name, ttlMs, max = 1000 }) {
  if (!name || !(ttlMs > 0)) throw new Error("createCache: name e ttlMs são obrigatórios");
  const mem = createMemoryStore(max);
  const prefix = `c:${name}:`;
  const redis = () => (wantsRedis() ? getRedis() : null);

  async function get(key) {
    const r = redis();
    if (r) {
      try {
        const raw = await r.command(["GET", prefix + key]);
        return raw === null || raw === undefined ? undefined : JSON.parse(raw);
      } catch (err) {
        log.warn("cache.redis_get_fail", { name, message: err?.message });
      }
    }
    return mem.get(key);
  }

  async function set(key, value, ttl = ttlMs) {
    const r = redis();
    if (r) {
      try {
        await r.command(["SET", prefix + key, JSON.stringify(value), "PX", String(ttl)]);
        return;
      } catch (err) {
        log.warn("cache.redis_set_fail", { name, message: err?.message });
      }
    }
    mem.set(key, value, ttl);
  }

  async function del(key) {
    mem.del(key);
    const r = redis();
    if (r) {
      try {
        await r.command(["DEL", prefix + key]);
      } catch (err) {
        log.warn("cache.redis_del_fail", { name, message: err?.message });
      }
    }
  }

  /** Lê do cache; faltou, calcula com `fn()` e guarda. `undefined` não é guardado. */
  async function wrap(key, fn, ttl = ttlMs) {
    const hit = await get(key);
    if (hit !== undefined) return hit;
    const value = await fn();
    if (value !== undefined) await set(key, value, ttl);
    return value;
  }

  return { name, get, set, del, wrap, _memory: mem };
}

module.exports = { createCache };
