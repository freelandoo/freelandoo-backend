// Servidores do jogo S1: papel do processo (PROCESS_ROLE=all|site|game).
const test = require("node:test");
const assert = require("node:assert");

const {
  parseRole,
  getProcessRole,
  runsSite,
  runsGame,
  leaderLockKey,
} = require("../../src/utils/processRole");
const { createScheduler, LOCK_NS, LOCK_KEY } = require("../../src/utils/schedulerLeader");

test("PROCESS_ROLE: vazio = all; valores válidos; desconhecido cai em all com aviso", () => {
  assert.deepStrictEqual(parseRole(undefined), { role: "all", invalid: false });
  assert.deepStrictEqual(parseRole(""), { role: "all", invalid: false });
  assert.deepStrictEqual(parseRole(" Site "), { role: "site", invalid: false });
  assert.deepStrictEqual(parseRole("GAME"), { role: "game", invalid: false });
  assert.deepStrictEqual(parseRole("all"), { role: "all", invalid: false });
  assert.deepStrictEqual(parseRole("jogo"), { role: "all", invalid: true });
  assert.strictEqual(getProcessRole({}), "all");
  assert.strictEqual(getProcessRole({ PROCESS_ROLE: "game" }), "game");
});

test("o que cada papel sobe", () => {
  assert.deepStrictEqual([runsSite("all"), runsGame("all")], [true, true]);
  assert.deepStrictEqual([runsSite("site"), runsGame("site")], [true, false]);
  assert.deepStrictEqual([runsSite("game"), runsGame("game")], [false, true]);
});

test("chave do líder: all e site = a de sempre; game = outra", () => {
  assert.strictEqual(leaderLockKey("all"), LOCK_KEY);
  assert.strictEqual(leaderLockKey("site"), LOCK_KEY);
  assert.notStrictEqual(leaderLockKey("game"), LOCK_KEY);
  assert.strictEqual(leaderLockKey("???"), LOCK_KEY);
});

function fakePool(calls) {
  return {
    async connect() {
      return {
        async query(sql, params) {
          calls.push({ sql, params });
          return { rows: [{ ok: true }] };
        },
        on() {},
        release() {},
      };
    },
  };
}

test("o agendador disputa e solta o lock com a chave do papel", async () => {
  const calls = [];
  const s = createScheduler({ pool: fakePool(calls), enabled: true, lockKey: leaderLockKey("game") });
  assert.strictEqual(await s._tryAcquire(), true);
  await s.stop({ waitMs: 0 });
  assert.deepStrictEqual(calls.map((c) => c.params), [
    [LOCK_NS, leaderLockKey("game")],
    [LOCK_NS, leaderLockKey("game")],
  ]);

  const calls2 = [];
  const d = createScheduler({ pool: fakePool(calls2), enabled: true });
  await d._tryAcquire();
  await d.stop({ waitMs: 0 });
  assert.deepStrictEqual(calls2[0].params, [LOCK_NS, LOCK_KEY], "padrão = chave de sempre");
});

// As rotas montadas por papel, num app de mentira que só anota os caminhos.
function mounted(role) {
  const paths = [];
  const app = {
    use: (p) => paths.push(typeof p === "string" ? p : "(mw)"),
    get: (p) => paths.push(`GET ${p}`),
  };
  require("../../src/routes")(app, role ? { role } : undefined);
  return paths;
}

const GAME = ["/meu-mundo/admin", "/meu-mundo/public"];
// S5: a lista de servidores sobe em todos os papéis, logo depois de /ready.
const SERVERS = "/meu-mundo/servers";

test("rotas: game monta só /health, /ready, a lista de servidores e as do jogo", () => {
  assert.deepStrictEqual(mounted("game"), ["GET /health", "GET /ready", SERVERS, ...GAME]);
});

test("rotas: site monta tudo menos as do jogo", () => {
  const site = mounted("site");
  for (const p of GAME) assert.ok(!site.includes(p), p);
  assert.ok(site.includes("/auth"));
  assert.ok(site.includes("/communities"));
  assert.ok(site.includes("GET /health") && site.includes("GET /ready"));
  assert.deepStrictEqual(site.slice(0, 3), ["GET /health", "GET /ready", SERVERS]);
});

test("rotas: all (e sem papel) = site + jogo, na MESMA ordem de antes", () => {
  const all = mounted("all");
  assert.deepStrictEqual(mounted(undefined), all);
  const site = mounted("site");
  assert.deepStrictEqual(all.filter((p) => !GAME.includes(p)), site);
  // o jogo continua entre /admin/polens e /admin/whatsapp, como sempre esteve
  const i = all.indexOf("/meu-mundo/admin");
  assert.deepStrictEqual(all.slice(i - 1, i + 3), ["/admin/polens", ...GAME, "/admin/whatsapp"]);
});
