// Servidores do jogo S4: endereço absoluto do servidor do jogo nas respostas (multiplayer.endpoint).
const test = require("node:test");
const assert = require("node:assert");

const reg = require("../../src/realtime/gameServerRegistry");

const silent = { info() {}, warn() {} };

test("toWsEndpoint: https → wss, http → ws, sem esquema = wss, barra final e caminho", () => {
  assert.strictEqual(reg.toWsEndpoint("https://jogo-1.up.railway.app", "/mm-ws"), "wss://jogo-1.up.railway.app/mm-ws");
  assert.strictEqual(reg.toWsEndpoint("https://jogo-1.up.railway.app/", "/mm-ws"), "wss://jogo-1.up.railway.app/mm-ws");
  assert.strictEqual(reg.toWsEndpoint("http://localhost:4001", "/mm-ws"), "ws://localhost:4001/mm-ws");
  assert.strictEqual(reg.toWsEndpoint("jogo-2.exemplo.com", "mm-ws"), "wss://jogo-2.exemplo.com/mm-ws");
  assert.strictEqual(reg.toWsEndpoint("wss://j.exemplo/base/", "/mm-ws"), "wss://j.exemplo/base/mm-ws");
  assert.strictEqual(reg.toWsEndpoint(" https://j.exemplo ", ""), "wss://j.exemplo");
  assert.strictEqual(reg.toWsEndpoint("", "/mm-ws"), null);
  assert.strictEqual(reg.toWsEndpoint(null, "/mm-ws"), null);
  assert.strictEqual(reg.toWsEndpoint("ftp://j.exemplo", "/mm-ws"), null);
  assert.strictEqual(reg.toWsEndpoint("https://", "/mm-ws"), null);
});

test("endpoint: sem servidor registrado = null; com GAME_SERVER_PUBLIC_URL vale na hora", async () => {
  reg._setPublicUrl(null);
  assert.strictEqual(reg.endpoint("/mm-ws"), null);
  const pool = { async query() { return { rows: [] }; } };
  const hb = reg.start({ pool, config: { id: "jogo-1", nome: "Jogo 1", url: "https://j1.exemplo" }, listUsers: () => [], intervalMs: 60000, logger: silent });
  assert.strictEqual(reg.endpoint("/mm-ws"), "wss://j1.exemplo/mm-ws");
  await hb.first;
  assert.strictEqual(reg.endpoint("/mm-ws"), "wss://j1.exemplo/mm-ws");
  await hb.stop();
  reg._setPublicUrl(null);
});

test("endpoint: sem GAME_SERVER_PUBLIC_URL usa a url_publica do banco (devolvida pelo batimento)", async () => {
  reg._setPublicUrl(null);
  const calls = [];
  const pool = {
    async query(sql) {
      calls.push(sql);
      return /INSERT INTO public\.mm_game_server/.test(sql) ? { rows: [{ url_publica: "https://j2.exemplo" }] } : { rows: [] };
    },
  };
  const hb = reg.start({ pool, config: { id: "jogo-2", nome: "jogo-2", url: null }, listUsers: () => [], intervalMs: 60000, logger: silent });
  assert.strictEqual(reg.endpoint("/mm-ws"), null);
  await hb.first;
  assert.match(calls[0], /RETURNING url_publica/);
  assert.strictEqual(reg.endpoint("/mm-ws"), "wss://j2.exemplo/mm-ws");
  await hb.stop();
  reg._setPublicUrl(null);
});

test("multiplayerFor: sem endereço só wsPath (front antigo igual); com endereço leva endpoint", () => {
  const MeuMundoService = require("../../src/services/MeuMundoService");
  const reservation = { roomId: "r1", sessionId: "s1" };
  reg._setPublicUrl(null);
  const a = MeuMundoService.multiplayerFor(reservation);
  assert.deepStrictEqual(a, { wsPath: "/mm-ws", reservation });
  assert.strictEqual("endpoint" in a, false);
  reg._setPublicUrl("https://jogo-1.up.railway.app");
  assert.deepStrictEqual(MeuMundoService.multiplayerFor(reservation), {
    wsPath: "/mm-ws",
    endpoint: "wss://jogo-1.up.railway.app/mm-ws",
    reservation,
  });
  reg._setPublicUrl(null);
});
