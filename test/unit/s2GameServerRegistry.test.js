// Servidores do jogo S2: registro dos servidores (batimento em mm_game_server).
const test = require("node:test");
const assert = require("node:assert");

const reg = require("../../src/realtime/gameServerRegistry");

const silent = { info() {}, warn() {} };
const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";

function fakePool({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      if (fail) throw new Error("banco fora");
      return { rows: [] };
    },
  };
}

test("readConfig: sem GAME_SERVER_ID não registra; id validado; nome e url opcionais", () => {
  assert.strictEqual(reg.readConfig({}), null);
  assert.strictEqual(reg.readConfig({ GAME_SERVER_ID: "  " }), null);
  assert.deepStrictEqual(reg.readConfig({ GAME_SERVER_ID: " Jogo-1 " }), { id: "jogo-1", nome: "jogo-1", url: null });
  assert.deepStrictEqual(
    reg.readConfig({ GAME_SERVER_ID: "jogo-2", GAME_SERVER_NAME: "Servidor 2", GAME_SERVER_PUBLIC_URL: "https://j2.example" }),
    { id: "jogo-2", nome: "Servidor 2", url: "https://j2.example" },
  );
  assert.deepStrictEqual(reg.readConfig({ GAME_SERVER_ID: "jogo 1;drop" }), { invalid: true, value: "jogo 1;drop" });
  assert.strictEqual(reg.readConfig({ GAME_SERVER_ID: "a".repeat(41) }).invalid, true);
});

test("isOnline: 20 s sem batimento = fora do ar; off nunca está no ar", () => {
  const now = Date.parse("2026-12-15T12:00:30Z");
  assert.strictEqual(reg.HEARTBEAT_MS, 5000);
  assert.strictEqual(reg.STALE_MS, 20000);
  assert.strictEqual(reg.isOnline({ status: "on", heartbeat_at: "2026-12-15T12:00:25Z" }, now), true);
  assert.strictEqual(reg.isOnline({ status: "draining", heartbeat_at: "2026-12-15T12:00:10Z" }, now), true);
  assert.strictEqual(reg.isOnline({ status: "on", heartbeat_at: "2026-12-15T12:00:09Z" }, now), false);
  assert.strictEqual(reg.isOnline({ status: "off", heartbeat_at: "2026-12-15T12:00:29Z" }, now), false);
  assert.strictEqual(reg.isOnline({ status: "on", heartbeat_at: null }, now), false);
  assert.strictEqual(reg.isOnline(null, now), false);
});

test("batimento: grava servidor e jogadores (conta todos; tabela só com UUIDs, sem repetição); stop marca off e limpa", async () => {
  const pool = fakePool();
  const cfg = { id: "jogo-1", nome: "Jogo 1", url: "https://j1.example" };
  const hb = reg.start({ pool, config: cfg, listUsers: () => [U1, U1, U2, "robo-7"], intervalMs: 60000, logger: silent });
  await hb.first;
  assert.strictEqual(pool.calls.length, 2);
  assert.match(pool.calls[0].sql, /INSERT INTO public\.mm_game_server/);
  assert.deepStrictEqual(pool.calls[0].params.slice(0, 5), ["jogo-1", "Jogo 1", "https://j1.example", 3, 20]);
  // S12: CPU e eco do processo vão junto (número ou null, nunca erro)
  for (const v of pool.calls[0].params.slice(5)) assert.ok(v === null || Number.isFinite(v), String(v));
  assert.match(pool.calls[1].sql, /mm_player_server/);
  assert.match(pool.calls[1].sql, /INSERT INTO public\.mm_player_server_history/);
  assert.deepStrictEqual(pool.calls[1].params, ["jogo-1", [U1, U2]]);
  await hb.stop();
  const tail = pool.calls.slice(-2).map((c) => c.sql);
  assert.match(tail[0], /SET status = 'off', jogadores = 0 WHERE id = \$1/);
  assert.match(tail[1], /DELETE FROM public\.mm_player_server WHERE server_id = \$1/);
  const n = pool.calls.length;
  await hb.beat(); // depois de parar, não bate mais
  assert.strictEqual(pool.calls.length, n);
});

test("batimento repete no intervalo e banco fora só avisa (nunca derruba o jogo)", async () => {
  const warns = [];
  const pool = fakePool({ fail: true });
  const hb = reg.start({
    pool,
    config: { id: "jogo-1", nome: "jogo-1", url: null },
    listUsers: () => [],
    intervalMs: 10,
    logger: { info() {}, warn: (ev) => warns.push(ev) },
  });
  await hb.first;
  await new Promise((r) => setTimeout(r, 60));
  await hb.stop();
  const beats = pool.calls.filter((c) => /INSERT INTO public\.mm_game_server/.test(c.sql)).length;
  assert.ok(beats >= 3, `bateu ${beats} vezes`);
  assert.strictEqual(warns.filter((w) => w === "heartbeat.failed").length, 1); // avisa uma vez, não a cada 5 s
  assert.ok(warns.includes("heartbeat.stop_failed"));
});

test("listOnline consulta a janela de 20 s no relógio do banco", async () => {
  const pool = fakePool();
  await reg.listOnline(pool);
  assert.match(pool.calls[0].sql, /status <> 'off' AND heartbeat_at > now\(\) - make_interval\(secs => \$1\)/);
  assert.deepStrictEqual(pool.calls[0].params, [20]);
});
