const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const { createScheduler } = require("../../src/utils/schedulerLeader");
const gracefulShutdown = require("../../src/utils/gracefulShutdown");

// Postgres falso: um advisory lock compartilhado entre "instâncias".
function fakeDb() {
  const db = { holder: null };
  db.pool = (id) => ({
    async connect() {
      const c = new EventEmitter();
      c.released = false;
      c.query = async (sql) => {
        if (sql.includes("pg_try_advisory_lock")) {
          if (db.holder === null || db.holder === c) { db.holder = c; return { rows: [{ ok: true }] }; }
          return { rows: [{ ok: false }] };
        }
        if (sql.includes("pg_advisory_unlock")) { if (db.holder === c) db.holder = null; return { rows: [] }; }
        return { rows: [] };
      };
      c.release = () => { c.released = true; };
      c.id = id;
      return c;
    },
  });
  return db;
}

test("só uma instância vira líder e roda o job", async () => {
  const db = fakeDb();
  const a = createScheduler({ pool: db.pool("a"), enabled: true, retryMs: 1e9 });
  const b = createScheduler({ pool: db.pool("b"), enabled: true, retryMs: 1e9 });
  assert.equal(await a._tryAcquire(), true);
  assert.equal(await b._tryAcquire(), false);
  let runs = 0;
  assert.equal(await a.runOnce("j", async () => { runs++; }), true);
  assert.equal(await b.runOnce("j", async () => { runs++; }), false);
  assert.equal(runs, 1);
  await a.stop({ waitMs: 10 });
  assert.equal(db.holder, null, "parar solta o lock");
  assert.equal(await b._tryAcquire(), true, "a outra assume");
  await b.stop({ waitMs: 10 });
});

test("conexão perdida derruba a liderança", async () => {
  const db = fakeDb();
  const a = createScheduler({ pool: db.pool("a"), enabled: true, retryMs: 1e9 });
  await a._tryAcquire();
  db.holder.emit("error", new Error("conexão caiu"));
  assert.equal(a.isLeader(), false);
  await a.stop({ waitMs: 10 });
});

test("não sobrepõe duas execuções do mesmo job e erro não escapa", async () => {
  const s = createScheduler({ pool: null, enabled: false });
  let release;
  const slow = s.runOnce("x", () => new Promise((r) => { release = r; }));
  assert.equal(await s.runOnce("x", async () => {}), false);
  release();
  assert.equal(await slow, true);
  assert.equal(await s.runOnce("y", async () => { throw new Error("boom"); }), true);
  await s.stop({ waitMs: 10 });
});

test("SCHEDULER_LEADER desligado: roda sem lock (comportamento antigo)", async () => {
  const s = createScheduler({ pool: null, enabled: false });
  assert.equal(s.isLeader(), true);
  await s.stop({ waitMs: 10 });
});

test("later reagenda mesmo fora da líder", async () => {
  const db = fakeDb();
  const other = createScheduler({ pool: db.pool("o"), enabled: true, retryMs: 1e9 });
  await other._tryAcquire();
  const s = createScheduler({ pool: db.pool("s"), enabled: true, retryMs: 1e9 });
  let ran = 0;
  await new Promise((resolve) => s.later("c", async () => { ran++; }, 1, resolve));
  assert.equal(ran, 0);
  await s.stop({ waitMs: 10 });
  await other.stop({ waitMs: 10 });
});

test("desligamento: draining, passos em ordem, exit 0", async () => {
  const order = [];
  const server = {
    close(cb) { order.push("close"); setTimeout(cb, 5); },
    closeIdleConnections() {},
  };
  let code;
  const shutdown = gracefulShutdown.install({
    server,
    signals: false,
    graceMs: 1000,
    exit: (c) => { code = c; },
    steps: [{ name: "jobs", run: async () => order.push("jobs") }],
    afterClose: [{ name: "pool", run: async () => order.push("pool") }],
  });
  await shutdown("TEST");
  assert.equal(gracefulShutdown.isDraining(), true);
  assert.deepEqual(order, ["close", "jobs", "pool"]);
  assert.equal(code, 0);
});

test("leaderOnly: sem agendador registrado libera; com agendador segue a liderança", async () => {
  const mod = require("../../src/utils/schedulerLeader");
  assert.equal(mod.leaderOnly(), true);
  const db = fakeDb();
  const other = createScheduler({ pool: db.pool("o"), enabled: true, retryMs: 1e9 });
  await other._tryAcquire();
  const s = createScheduler({ pool: db.pool("s"), enabled: true, retryMs: 1e9 });
  mod.setProcessScheduler(s);
  assert.equal(mod.leaderOnly(), false, "não líder");
  await other.stop({ waitMs: 10 });
  await s._tryAcquire();
  assert.equal(mod.leaderOnly(), true, "virou líder");
  await s.stop({ waitMs: 10 });
  assert.equal(mod.leaderOnly(), false, "desligando");
  mod.setProcessScheduler(null);
});
