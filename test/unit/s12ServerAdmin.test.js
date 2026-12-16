// Servidores do jogo S12: painel admin (lista, alertas, ligar, drenar, desligar, vagas).
// Nunca derrubar servidor com gente dentro; nunca drenar o último ligado.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

// Banco falso: `rows` = linhas de mm_game_server (com `online`, `presos`).
const dbPath = path.resolve(__dirname, "../../src/databases/index.js");
const state = { rows: [], calls: [] };
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    async query(sql, params) {
      const q = sql.replace(/\s+/g, " ").trim();
      state.calls.push({ q, params });
      if (/FROM public\.mm_game_server s ORDER BY s\.id/.test(q)) return { rows: state.rows.map((r) => ({ ...r })) };
      if (/SET status = 'draining'/.test(q)) {
        const r = state.rows.find((x) => x.id === params[0] && x.status === "on");
        if (r) r.status = "draining";
        return { rows: r ? [{ id: r.id }] : [] };
      }
      if (/SET status = 'on'/.test(q)) {
        const r = state.rows.find((x) => x.id === params[0] && x.status === "draining");
        if (r) r.status = "on";
        return { rows: r ? [{ id: r.id }] : [] };
      }
      if (/SELECT s\.status, s\.jogadores/.test(q)) {
        const r = state.rows.find((x) => x.id === params[0]);
        return { rows: r ? [{ status: r.status, jogadores: r.jogadores, online: r.online, presos: r.presos || 0 }] : [] };
      }
      if (/SET vaga_publica/.test(q)) {
        const r = state.rows.find((x) => x.id === params[0]);
        if (params[1] != null) r.vaga_publica = params[1];
        if (params[2] != null) r.vaga_convite = params[2];
        return { rows: [{ id: r.id, vaga_publica: r.vaga_publica, vaga_convite: r.vaga_convite, jogadores: r.jogadores }] };
      }
      throw new Error("sql inesperado: " + q.slice(0, 80));
    },
  },
};

const adapters = require("../../src/realtime/gameServerVigiaAdapters");
const fake = { name: "fake", ligados: [], desligados: [], controls: (id) => id !== "jogo-9", async ligar(s) { this.ligados.push(s.id); }, async desligar(s) { this.desligados.push(s.id); } };
adapters.sharedAdapter = () => fake;
const S = require("../../src/services/MeuMundoServerAdminService");

const row = (id, status, jogadores, extra = {}) => ({
  id,
  nome: id,
  url_publica: `https://${id}.exemplo`,
  status,
  jogadores,
  vaga_publica: 100,
  vaga_convite: 10,
  heartbeat_at: new Date().toISOString(),
  online: status !== "off",
  age_ms: 2000,
  presos: jogadores,
  cpu_pct: 37.5,
  laco_ms: 12,
  ...extra,
});
const reset = (rows) => {
  state.rows = rows;
  state.calls = [];
  fake.ligados = [];
  fake.desligados = [];
};

test("lista: ocupação, CPU/eco só no ar, alerta ≥ 90 % e sem batimento", async () => {
  reset([
    row("jogo-1", "on", 95),
    row("jogo-2", "on", 10),
    row("jogo-3", "on", 0, { online: false, age_ms: 45000 }),
    row("jogo-4", "off", 0, { online: false, heartbeat_at: null, age_ms: null }),
  ]);
  const out = await S.listar();
  const by = Object.fromEntries(out.servers.map((s) => [s.id, s]));
  assert.strictEqual(by["jogo-1"].ocupacao, 95);
  assert.deepStrictEqual(by["jogo-1"].alertas, ["lotado"]);
  assert.strictEqual(by["jogo-1"].cpu_pct, 37.5);
  assert.strictEqual(by["jogo-1"].eco_ms, 12);
  assert.deepStrictEqual(by["jogo-2"].alertas, []);
  assert.deepStrictEqual(by["jogo-3"].alertas, ["sem_batimento"]);
  assert.strictEqual(by["jogo-3"].cpu_pct, null); // fora do ar = sem número velho
  assert.strictEqual(by["jogo-3"].batimento_s, 45);
  assert.deepStrictEqual(by["jogo-4"].alertas, []); // desligado não alerta
  assert.deepStrictEqual(out.alertas, [{ id: "jogo-1", tipo: "lotado" }, { id: "jogo-3", tipo: "sem_batimento" }]);
  assert.strictEqual(out.vigia.modo, "off");
  assert.strictEqual(out.limites.alerta_pct, 90);
});

test("alerta: vaga 0 com gente = lotado; exatamente 90 % já alerta", () => {
  const { alertas } = S._pure;
  assert.deepStrictEqual(alertas({ online: true, status: "on", jogadores: 1, vaga_publica: 0 }), ["lotado"]);
  assert.deepStrictEqual(alertas({ online: true, status: "on", jogadores: 90, vaga_publica: 100 }), ["lotado"]);
  assert.deepStrictEqual(alertas({ online: true, status: "on", jogadores: 89, vaga_publica: 100 }), []);
});

test("drenar: nunca o último ligado; nunca se os outros passariam de 80 %", async () => {
  reset([row("jogo-1", "on", 10)]);
  assert.strictEqual((await S.drenar("jogo-1", "a")).code, "last_server");
  reset([row("jogo-1", "on", 50), row("jogo-2", "on", 40)]);
  assert.strictEqual((await S.drenar("jogo-1", "a")).code, "rest_would_overflow"); // 90/100
  reset([row("jogo-1", "on", 10), row("jogo-2", "on", 20)]);
  const ok = await S.drenar("jogo-1", "a");
  assert.strictEqual(ok.acao, "drenando");
  assert.strictEqual(state.rows[0].status, "draining");
  assert.strictEqual((await S.drenar("jogo-1", "a")).code, "not_on");
  reset([row("jogo-1", "on", 0, { online: false }), row("jogo-2", "on", 1)]);
  assert.strictEqual((await S.drenar("jogo-1", "a")).code, "offline");
});

test("desligar: só draining RELIDO vazio; com gente dentro = nunca", async () => {
  reset([row("jogo-1", "on", 0), row("jogo-2", "on", 5)]);
  assert.strictEqual((await S.desligar("jogo-1", "a")).code, "not_draining");
  reset([row("jogo-1", "draining", 0, { presos: 1 }), row("jogo-2", "on", 5)]);
  assert.strictEqual((await S.desligar("jogo-1", "a")).code, "has_players"); // alguém ainda em mm_player_server
  assert.deepStrictEqual(fake.desligados, []);
  reset([row("jogo-1", "draining", 2), row("jogo-2", "on", 5)]);
  assert.strictEqual((await S.desligar("jogo-1", "a")).code, "has_players");
  reset([row("jogo-9", "draining", 0), row("jogo-2", "on", 5)]);
  assert.strictEqual((await S.desligar("jogo-9", "a")).code, "not_controllable");
  reset([row("jogo-1", "draining", 0), row("jogo-2", "on", 5)]);
  const ok = await S.desligar("jogo-1", "a");
  assert.strictEqual(ok.acao, "desligando");
  assert.strictEqual(ok.statusCode, 202);
  assert.deepStrictEqual(fake.desligados, ["jogo-1"]);
});

test("ligar: draining no ar volta a on; desligado pelo adaptador; já ligado = 409", async () => {
  reset([row("jogo-1", "draining", 3)]);
  assert.strictEqual((await S.ligar("jogo-1", "a")).acao, "reativado");
  assert.strictEqual(state.rows[0].status, "on");
  assert.strictEqual((await S.ligar("jogo-1", "a")).code, "already_on");
  reset([row("jogo-2", "off", 0, { online: false })]);
  const r = await S.ligar("jogo-2", "a");
  assert.strictEqual(r.acao, "ligando");
  assert.deepStrictEqual(fake.ligados, ["jogo-2"]);
  reset([row("jogo-9", "off", 0, { online: false })]);
  assert.strictEqual((await S.ligar("jogo-9", "a")).code, "not_controllable");
  assert.strictEqual((await S.ligar("JOGO 1;drop", "a")).code, "bad_id");
  assert.strictEqual((await S.ligar("jogo-77", "a")).statusCode, 404);
});

test("vagas: inteiro 0..100000; só a informada muda; acima da vaga avisa", async () => {
  reset([row("jogo-1", "on", 50)]);
  assert.strictEqual((await S.vagas("jogo-1", {}, "a")).code, "bad_vaga");
  assert.strictEqual((await S.vagas("jogo-1", { vaga_publica: -1 }, "a")).code, "bad_vaga");
  assert.strictEqual((await S.vagas("jogo-1", { vaga_publica: 1.5 }, "a")).code, "bad_vaga");
  const a = await S.vagas("jogo-1", { vaga_publica: 1200 }, "a");
  assert.deepStrictEqual([a.vaga_publica, a.vaga_convite, a.aviso], [1200, 10, null]);
  const b = await S.vagas("jogo-1", { vaga_publica: 20, vaga_convite: "5" }, "a");
  assert.deepStrictEqual([b.vaga_publica, b.vaga_convite, b.aviso], [20, 5, "acima_da_vaga"]);
});

test("medidor de saúde: CPU do intervalo e nunca lança", () => {
  const reg = require("../../src/realtime/gameServerRegistry");
  let t = 0n;
  let c = { user: 0, system: 0 };
  const sm = reg.createHealthSampler({ now: () => t, cpu: () => c });
  t = 1000000000n; // 1 s
  c = { user: 300000, system: 200000 }; // 0,5 s de CPU
  const r = sm.read();
  assert.strictEqual(r.cpuPct, 50);
  assert.ok(r.lacoMs === null || Number.isFinite(r.lacoMs));
  sm.stop();
  let n = 0;
  const bad = reg.createHealthSampler({ now: () => 0n, cpu: () => { if (n++) throw new Error("x"); return { user: 0, system: 0 }; } });
  assert.doesNotThrow(() => bad.read());
});
