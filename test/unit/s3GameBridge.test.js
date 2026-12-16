// test/unit/s3GameBridge.test.js — servidores do jogo S3: a ponte site ↔ jogo.
// Banco e socket.io são dublês; a presença é a de verdade (com salas falsas).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const SRC = path.join(__dirname, "..", "..", "src");
const socketFile = require.resolve(path.join(SRC, "realtime", "socket.js"));
const emitted = [];
require.cache[socketFile] = {
  id: socketFile,
  filename: socketFile,
  loaded: true,
  exports: {
    emitToAll: (ev, p) => emitted.push([ev, p]),
    emitToAllLocal: (ev, p) => emitted.push([ev, p]), // PF5: o que chega por mm_site
  },
};

const presence = require(path.join(SRC, "realtime", "meuMundoPresence"));
const bridge = require(path.join(SRC, "realtime", "gameBridge"));

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const D = "44444444-4444-4444-8444-444444444444";

/** Pool falso: `where` = id → servidor; guarda os NOTIFY. */
function fakePool(where = {}) {
  const p = { queries: [], notifies: [] };
  p.query = async (sql, params) => {
    p.queries.push(sql);
    if (/pg_notify/.test(sql)) {
      p.notifies.push({ channel: params[0], body: JSON.parse(params[1]) });
      return { rows: [] };
    }
    if (/mm_player_server/.test(sql)) {
      return { rows: params[0].filter((u) => where[u]).map((u) => ({ u, s: where[u] })) };
    }
    throw new Error("sql inesperado");
  };
  return p;
}

/** Põe `userId` numa sala falsa; devolve o que o cliente recebe. */
function seat(userId, room = { clients: [] }, sessionId = `s-${userId.slice(0, 4)}`) {
  const got = [];
  room.clients.push({ sessionId, send: (t, p) => got.push([t, p]) });
  presence.claim(userId, room, sessionId, "bairro", "nb1");
  return { got, room, sessionId };
}

function reset(role, pool) {
  bridge._reset();
  presence._reset();
  emitted.length = 0;
  bridge.configure({ role, pool: pool || fakePool() });
}

test("all: quem está aqui recebe na hora; quem não está não vira fila nem consulta", async () => {
  const pool = fakePool({ B: "jogo-1" });
  reset("all", pool);
  const a = seat(A);
  assert.equal(bridge.crossProcess(), false);
  assert.equal(bridge.deliver(A, "receipt", { x: 1 }), true);
  assert.deepEqual(a.got, [["receipt", { x: 1 }]]);
  assert.equal(bridge.deliver(B, "receipt", { x: 2 }), false);
  assert.deepEqual(await bridge.flush(), { sent: 0, dropped: 0 });
  assert.equal(pool.queries.length, 0, "modo all não toca no banco");
});

test("all: dm local calcula o balão (sessão de quem mandou na mesma sala)", () => {
  reset("all");
  const room = { clients: [] };
  const a = seat(A, room, "sa");
  seat(B, room, "sb");
  assert.equal(bridge.deliver(A, "dm", { from: B, c: "conv", n: "Bia", t: "oi" }), true);
  assert.deepEqual(a.got, [["dm", { s: "sb", t: "oi", c: "conv", n: "Bia" }]]);
});

test("site: agrupa por servidor de destino, um NOTIFY por servidor; fora do jogo cai sem erro", async () => {
  const pool = fakePool({ [A]: "jogo-1", [B]: "jogo-1", [C]: "jogo-2" });
  reset("site", pool);
  assert.equal(bridge.deliver(A, "dm", { from: D, c: "c1", n: "Dani", t: "oi" }), false);
  bridge.deliver(B, "receipt", { r: 1 });
  bridge.deliver(C, "notice", { n: 1 });
  bridge.deliver(D, "notice", { n: 2 }); // não está jogando
  bridge.deliver("robo-1", "notice", {}); // não é conta: nem entra
  const out = await bridge.flush();
  assert.deepEqual(out, { sent: 2, dropped: 1 });
  assert.equal(pool.queries.filter((q) => /mm_player_server/.test(q)).length, 1, "uma consulta por lote");
  const by = Object.fromEntries(pool.notifies.map((n) => [n.body.s, n]));
  assert.equal(by["jogo-1"].channel, "mm_bridge");
  assert.deepEqual(by["jogo-1"].body.m.map((m) => m.u), [A, B]);
  assert.deepEqual(by["jogo-2"].body.m, [{ u: C, t: "notice", p: { n: 1 } }]);
});

test("site: a consulta só aceita servidor no ar (batimento recente, status <> off)", async () => {
  const pool = fakePool({ [A]: "jogo-1" });
  reset("site", pool);
  bridge.deliver(A, "notice", {});
  await bridge.flush();
  const sql = pool.queries.find((q) => /mm_player_server/.test(q));
  assert.match(sql, /status <> 'off'/);
  assert.match(sql, /heartbeat_at > now\(\)/);
});

test("game: quem está noutro servidor vai pela ponte; linha velha apontando para si mesmo cai", async () => {
  const pool = fakePool({ [A]: "jogo-2", [B]: "jogo-1" });
  reset("game", pool);
  bridge.configure({ serverId: "jogo-1" });
  bridge.deliver(A, "notice", { a: 1 });
  bridge.deliver(B, "notice", { b: 1 });
  assert.deepEqual(await bridge.flush(), { sent: 1, dropped: 1 });
  assert.equal(pool.notifies[0].body.s, "jogo-2");
});

test("a fila espera 100 ms e manda tudo num lote só", async () => {
  const pool = fakePool({ [A]: "jogo-1" });
  reset("site", pool);
  for (let i = 0; i < 20; i++) bridge.deliver(A, "receipt", { i });
  await new Promise((r) => setTimeout(r, bridge.FLUSH_MS + 60));
  assert.equal(pool.notifies.length, 1);
  assert.equal(pool.notifies[0].body.m.length, 20);
});

test("lote grande é cortado abaixo de 8000 bytes; item grande demais sozinho cai", () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ u: A, t: "dm", p: { t: "x".repeat(300), i } }));
  items.push({ u: A, t: "dm", p: { t: "y".repeat(9000) } });
  const out = bridge.pack(items, (m) => ({ s: "jogo-1", m }));
  assert.ok(out.length > 1);
  for (const text of out) assert.ok(Buffer.byteLength(text) <= bridge.MAX_NOTIFY_BYTES);
  const total = out.reduce((n, t) => n + JSON.parse(t).m.length, 0);
  assert.equal(total, 50);
});

test("game recebendo: só entrega o que é deste servidor; dm vira balão", () => {
  reset("game");
  const room = { clients: [] };
  const a = seat(A, room, "sa");
  seat(B, room, "sb");
  const text = JSON.stringify({ s: "jogo-1", m: [
    { u: A, t: "dm", p: { from: B, c: "c1", n: "Bia", t: "oi" } },
    { u: A, t: "receipt", p: { r: 1 } },
    { u: C, t: "notice", p: {} }, // saiu daqui no meio do caminho
  ] });
  assert.equal(bridge.handleGameNotify(text, "jogo-2"), 0, "outro servidor");
  assert.equal(bridge.handleGameNotify(text, "jogo-1"), 2);
  assert.deepEqual(a.got, [["dm", { s: "sb", t: "oi", c: "c1", n: "Bia" }], ["receipt", { r: 1 }]]);
  assert.equal(bridge.handleGameNotify("não é json", "jogo-1"), 0);
});

test("jogo → site: all/site emite direto; game manda por mm_site e o site repassa", async () => {
  reset("all");
  assert.equal(bridge.toSite("mm:god", { id: 1 }), true);
  assert.deepEqual(emitted, [["mm:god", { id: 1 }]]);

  const pool = fakePool();
  reset("game", pool);
  assert.equal(bridge.toSite("mm:statue", { w: 3 }), false);
  assert.equal(emitted.length, 0);
  await bridge.flush();
  assert.equal(pool.notifies.length, 1);
  assert.equal(pool.notifies[0].channel, "mm_site");
  assert.equal(bridge.handleSiteNotify(JSON.stringify(pool.notifies[0].body)), 1);
  assert.deepEqual(emitted, [["mm:statue", { w: 3 }]]);
});

test("banco fora: a fila cai sem estourar e o próximo lote funciona", async () => {
  const pool = fakePool({ [A]: "jogo-1" });
  reset("site", pool);
  const real = pool.query;
  pool.query = async () => { throw new Error("ECONNREFUSED"); };
  bridge.deliver(A, "notice", {});
  assert.deepEqual(await bridge.flush(), { sent: 0, dropped: 1 });
  pool.query = real;
  bridge.deliver(A, "notice", {});
  assert.deepEqual(await bridge.flush(), { sent: 1, dropped: 0 });
});

test("listen: conexão própria com LISTEN, reconecta quando cai, para limpo", async () => {
  const clients = [];
  const makeClient = () => {
    const c = new EventEmitter();
    c.n = clients.length;
    c.sql = [];
    c.ended = false;
    c.connect = async () => { if (c.n === 0) throw new Error("ECONNREFUSED"); };
    c.query = async (sql) => { c.sql.push(sql); };
    c.end = async () => { c.ended = true; };
    clients.push(c);
    return c;
  };
  const got = [];
  const quiet = { info() {}, warn() {} };
  const l = bridge.listen({ pool: {}, channel: "mm_bridge", onMessage: (t) => got.push(t), makeClient, logger: quiet });
  await l.ready;
  assert.equal(l.connected(), false, "1ª tentativa falhou");
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(clients.length, 2);
  assert.deepEqual(clients[1].sql, ["LISTEN mm_bridge"]);
  assert.equal(l.connected(), true);
  clients[1].emit("notification", { channel: "mm_bridge", payload: "um" });
  clients[1].emit("notification", { channel: "outro", payload: "dois" });
  assert.deepEqual(got, ["um"]);
  clients[1].emit("error", new Error("conexão caiu"));
  assert.equal(l.connected(), false);
  assert.equal(clients[1].ended, true);
  await new Promise((r) => setTimeout(r, 2100));
  assert.equal(clients.length, 3, "reconectou");
  await l.stop();
  assert.equal(clients[2].ended, true);
  assert.equal(l.connected(), false);
});
