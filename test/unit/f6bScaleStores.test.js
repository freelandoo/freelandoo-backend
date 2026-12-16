// Auditoria global F6b: store do rate limit, cache abstrato e adapter do socket.io
// são plugáveis — memória por padrão; Redis só com REDIS_URL + cliente.
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const redisClient = require("../../src/utils/redisClient");
const { createRateLimitStore, storeMode, RedisRateStore } = require("../../src/utils/rateLimitStore");
const { createCache } = require("../../src/utils/cache");
const { applySocketAdapter, postgresAdapter, PG_ADAPTER_OPTS } = require("../../src/realtime/socketAdapter");
const { EventEmitter } = require("node:events");

// Redis falso: só os comandos que os stores usam.
function fakeRedis() {
  const data = new Map(); // key → { v, exp }
  const live = (k) => {
    const e = data.get(k);
    if (e && e.exp !== null && e.exp <= Date.now()) data.delete(k);
    return data.get(k);
  };
  const command = async (args) => {
    const [cmd, ...rest] = args;
    switch (cmd) {
      case "GET":
        return live(rest[0])?.v ?? null;
      case "SET": {
        const [k, v, px, ms] = rest;
        data.set(k, { v, exp: px === "PX" ? Date.now() + Number(ms) : null });
        return "OK";
      }
      case "DEL":
        data.delete(rest[0]);
        return 1;
      case "DECR": {
        const e = live(rest[0]);
        if (e) e.v = String(Number(e.v) - 1);
        return e ? Number(e.v) : -1;
      }
      case "PTTL": {
        const e = live(rest[0]);
        if (!e) return -2;
        return e.exp === null ? -1 : e.exp - Date.now();
      }
      case "EVAL": {
        const [, , key, windowMs] = rest;
        const e = live(key) || { v: "0", exp: null };
        e.v = String(Number(e.v) + 1);
        if (e.exp === null) e.exp = Date.now() + Number(windowMs);
        data.set(key, e);
        return [Number(e.v), e.exp - Date.now()];
      }
      default:
        throw new Error(`comando não simulado: ${cmd}`);
    }
  };
  return { command, kind: "fake", client: null, data };
}

function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) {
    old[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of Object.keys(old)) {
        if (old[k] === undefined) delete process.env[k];
        else process.env[k] = old[k];
      }
      redisClient._setRedisForTests();
    });
}

test("rate limit: padrão é memória (store undefined = MemoryStore do express-rate-limit)", () =>
  withEnv({ RATE_LIMIT_STORE: undefined, REDIS_URL: undefined }, () => {
    redisClient._setRedisForTests();
    assert.equal(storeMode(), "memory");
    assert.equal(createRateLimitStore("auth"), undefined);
  }));

test("rate limit: pediu redis sem REDIS_URL → volta para memória sem quebrar", () =>
  withEnv({ RATE_LIMIT_STORE: "redis", REDIS_URL: undefined }, () => {
    redisClient._setRedisForTests();
    assert.equal(storeMode(), "memory");
    assert.equal(createRateLimitStore("auth"), undefined);
  }));

test("rate limit: REDIS_URL sem biblioteca instalada → getRedis null", () =>
  withEnv({ REDIS_URL: "redis://127.0.0.1:6399" }, () => {
    redisClient._setRedisForTests();
    let hasLib = true;
    try {
      require.resolve("ioredis");
    } catch {
      try {
        require.resolve("redis");
      } catch {
        hasLib = false;
      }
    }
    if (hasLib) return; // ambiente com cliente instalado: este caso não se aplica
    assert.equal(redisClient.getRedis(), null);
  }));

test("rate limit: store Redis conta na janela, prefixa por limitador e reseta", () =>
  withEnv({ RATE_LIMIT_STORE: "redis" }, async () => {
    const fake = fakeRedis();
    redisClient._setRedisForTests(fake);
    assert.equal(storeMode(), "redis");
    const a = createRateLimitStore("auth");
    const b = createRateLimitStore("chat");
    assert.ok(a instanceof RedisRateStore);
    assert.equal(a.localKeys, false);
    a.init({ windowMs: 60_000 });
    b.init({ windowMs: 60_000 });
    assert.equal((await a.increment("1.2.3.4")).totalHits, 1);
    const second = await a.increment("1.2.3.4");
    assert.equal(second.totalHits, 2);
    assert.ok(second.resetTime.getTime() > Date.now());
    assert.equal((await b.increment("1.2.3.4")).totalHits, 1, "limitadores não dividem contador");
    assert.ok(fake.data.has("rl:auth:1.2.3.4") && fake.data.has("rl:chat:1.2.3.4"));
    await a.decrement("1.2.3.4");
    assert.equal((await a.get("1.2.3.4")).totalHits, 1);
    await a.resetKey("1.2.3.4");
    assert.equal(await a.get("1.2.3.4"), undefined);
  }));

test("rate limit: o middleware monta com o store padrão", () => {
  const rl = require("../../src/middlewares/rateLimit");
  for (const k of ["auth", "lookup", "upload", "chat", "checkout", "mmItems", "politics", "productLink", "global"]) {
    assert.equal(typeof rl[k], "function", k);
  }
});

test("cache: memória com TTL, teto e wrap que não recalcula", () =>
  withEnv({ CACHE_STORE: undefined }, async () => {
    const c = createCache({ name: "t", ttlMs: 50, max: 2 });
    let calls = 0;
    const fn = async () => ++calls;
    assert.equal(await c.wrap("a", fn), 1);
    assert.equal(await c.wrap("a", fn), 1);
    await c.set("b", 2);
    await c.set("c", 3);
    assert.equal(c._memory.size(), 2, "teto despeja o mais antigo");
    assert.equal(await c.get("a"), undefined);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await c.get("c"), undefined, "expira no TTL");
    await c.set("d", 4);
    await c.del("d");
    assert.equal(await c.get("d"), undefined);
  }));

test("cache: wrap não guarda undefined", async () => {
  const c = createCache({ name: "u", ttlMs: 1000 });
  let calls = 0;
  await c.wrap("x", async () => {
    calls++;
    return undefined;
  });
  await c.wrap("x", async () => {
    calls++;
    return undefined;
  });
  assert.equal(calls, 2);
});

test("cache: CACHE_STORE=redis grava em JSON com prefixo; erro do Redis cai na memória", () =>
  withEnv({ CACHE_STORE: "redis" }, async () => {
    const fake = fakeRedis();
    redisClient._setRedisForTests(fake);
    const c = createCache({ name: "ads", ttlMs: 1000 });
    await c.set("k", { n: 7 });
    assert.equal(fake.data.get("c:ads:k").v, JSON.stringify({ n: 7 }));
    assert.deepEqual(await c.get("k"), { n: 7 });
    redisClient._setRedisForTests({
      kind: "broken",
      client: null,
      command: async () => {
        throw new Error("redis fora");
      },
    });
    await c.set("z", 9);
    assert.equal(await c.get("z"), 9);
  }));

test("cache: exige nome e ttl", () => {
  assert.throws(() => createCache({ name: "", ttlMs: 10 }));
  assert.throws(() => createCache({ name: "x", ttlMs: 0 }));
});

test("socket.io: adapter desligado por padrão e falta de pacote não liga nada", () =>
  withEnv({ SOCKET_IO_ADAPTER: undefined }, async () => {
    let applied = 0;
    const io = { adapter: () => applied++ };
    assert.equal(applySocketAdapter(io), "none");
    process.env.SOCKET_IO_ADAPTER = "inexistente";
    assert.equal(applySocketAdapter(io), "none");
    process.env.SOCKET_IO_ADAPTER = "redis";
    redisClient._setRedisForTests(false);
    assert.equal(applySocketAdapter(io), "none");
    assert.equal(applied, 0);
  }));

test("socket.io: postgres sem DATABASE_URL não liga (boot segue sem adapter)", () =>
  withEnv({ SOCKET_IO_ADAPTER: "postgres", DATABASE_URL: undefined }, async () => {
    let applied = 0;
    assert.equal(applySocketAdapter({ adapter: () => applied++ }), "none");
    assert.equal(applied, 0);
  }));

test("socket.io: postgres monta o adapter com pool próprio, tabela da 780 e erros no log", () => {
  const pool = new EventEmitter();
  let got;
  const mod = { createAdapter: (p, opts) => ((got = { p, opts }), "ADAPTER") };
  const out = postgresAdapter({ mod, makePool: () => pool });
  assert.equal(out.adapter, "ADAPTER");
  assert.equal(got.p, pool);
  assert.equal(got.opts.tableName, "socket_io_attachments");
  assert.equal(got.opts.channelPrefix, "fl_socket");
  assert.equal(got.opts.payloadThreshold, PG_ADAPTER_OPTS.payloadThreshold);
  assert.equal(typeof got.opts.errorHandler, "function");
  assert.doesNotThrow(() => got.opts.errorHandler(new Error("x")));
  // conexão nova ganha ouvinte de erro: erro na conexão do LISTEN não derruba o processo
  const client = new EventEmitter();
  pool.emit("connect", client);
  assert.equal(client.listenerCount("error"), 1);
  assert.doesNotThrow(() => client.emit("error", new Error("conexão caiu")));
});

test("socket.io: postgres sem o pacote devolve motivo", () => {
  assert.match(postgresAdapter({ mod: null }).reason, /não instalado/);
});

test("socket.io: migration 780 cria a tabela do adapter, idempotente", () => {
  const sql = fs.readFileSync(
    path.join(__dirname, "../../src/databases/migrations/780_socket_io_attachments.sql"),
    "utf8",
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.socket_io_attachments/);
  assert.match(sql, /payload\s+BYTEA/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS/);
});
