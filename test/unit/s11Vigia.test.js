// Servidores do jogo S11: o vigia (ligar, drenar, teto, nunca derrubar com gente dentro).
const test = require("node:test");
const assert = require("node:assert");

const V = require("../../src/realtime/gameServerVigia");
const { createRailwayAdapter, createLocalAdapter } = require("../../src/realtime/gameServerVigiaAdapters");
const adm = require("../../src/realtime/meuMundoAdmission");

const MIN = 60 * 1000;
const T0 = Date.parse("2026-12-15T12:00:00Z");
const cfg = (o = {}) => ({ ...V.readConfig({ MM_VIGIA: "on", MM_VIGIA_MAX: "3" }), ...o });
const srv = (id, status, jogadores, extra = {}) => ({
  id,
  status,
  jogadores,
  vaga_publica: 100,
  online: status !== "off",
  age_ms: status === "off" ? Infinity : 1000,
  ...extra,
});
const types = (acts) => acts.map((a) => `${a.type}${a.id ? ":" + a.id : ""}`);

test("padrão = desligado, teto 0; valor estranho cai no seguro", () => {
  const c = V.readConfig({});
  assert.strictEqual(c.mode, "off");
  assert.strictEqual(c.max, 0);
  assert.strictEqual(c.upPct, 0.8);
  assert.strictEqual(c.downPct, 0.2);
  assert.strictEqual(c.lowMs, 30 * MIN);
  assert.strictEqual(c.intervalMs, 30 * 1000);
  const w = V.readConfig({ MM_VIGIA: "ligado", MM_VIGIA_MAX: "-4" });
  assert.strictEqual(w.mode, "off");
  assert.strictEqual(w.invalidMode, true);
  assert.strictEqual(w.max, 0);
  assert.strictEqual(V.readConfig({ MM_VIGIA: "DRY" }).mode, "dry");
});

test("ligar: só quando TODOS os ligados passam de 80 %; liga o próximo off por id", () => {
  const mem = V.newMemory();
  // um abaixo de 80 % → nada
  let a = V.decide({ servers: [srv("jogo-1", "on", 95), srv("jogo-2", "on", 79), srv("jogo-3", "off", 0)], now: T0, cfg: cfg(), mem });
  assert.deepStrictEqual(types(a), []);
  // todos ≥ 80 % → liga jogo-3 (e só um)
  a = V.decide({ servers: [srv("jogo-1", "on", 95), srv("jogo-2", "on", 80), srv("jogo-4", "off", 0), srv("jogo-3", "off", 0)], now: T0, cfg: cfg(), mem });
  assert.deepStrictEqual(types(a), ["ligar:jogo-3"]);
  // enquanto jogo-3 sobe, não liga outro
  a = V.decide({ servers: [srv("jogo-1", "on", 99), srv("jogo-2", "on", 99), srv("jogo-3", "off", 0), srv("jogo-4", "off", 0)], now: T0 + 30e3, cfg: cfg(), mem });
  assert.deepStrictEqual(types(a), []);
  // apareceu no ar → "ligou"
  a = V.decide({ servers: [srv("jogo-1", "on", 99), srv("jogo-2", "on", 99), srv("jogo-3", "on", 0)], now: T0 + 60e3, cfg: cfg(), mem });
  assert.deepStrictEqual(types(a), ["ligou:jogo-3"]);
});

test("ligar: servidor que o adaptador não controla é pulado; sem nenhum = sem_servidor", () => {
  const mem = V.newMemory();
  const servers = [srv("jogo-1", "on", 90), srv("jogo-2", "off", 0), srv("jogo-3", "off", 0)];
  let a = V.decide({ servers, now: T0, cfg: cfg(), mem, controllable: new Set(["jogo-1", "jogo-3"]) });
  assert.deepStrictEqual(types(a), ["ligar:jogo-3"]);
  a = V.decide({ servers, now: T0, cfg: cfg(), mem: V.newMemory(), controllable: new Set(["jogo-1"]) });
  assert.deepStrictEqual(types(a), ["sem_servidor"]);
});

test("ligar: um draining no ar volta a on antes de ligar outro (não custa nada)", () => {
  const mem = V.newMemory();
  const a = V.decide({ servers: [srv("jogo-1", "on", 90), srv("jogo-2", "draining", 3), srv("jogo-3", "off", 0)], now: T0, cfg: cfg(), mem });
  assert.deepStrictEqual(types(a), ["reativar:jogo-2"]);
});

test("teto: ligados (no ar + subindo) no teto → avisa, não liga; teto 0 nunca liga", () => {
  const servers = [srv("jogo-1", "on", 90), srv("jogo-2", "on", 85), srv("jogo-3", "off", 0)];
  let a = V.decide({ servers, now: T0, cfg: cfg({ max: 2 }), mem: V.newMemory() });
  assert.deepStrictEqual(a.map((x) => x.type), ["teto"]);
  assert.strictEqual(a[0].ligados, 2);
  a = V.decide({ servers: [srv("jogo-1", "off", 0), srv("jogo-2", "off", 0)], now: T0, cfg: cfg({ max: 0 }), mem: V.newMemory() });
  assert.deepStrictEqual(a.map((x) => x.type), ["teto"]);
  // draining no ar conta no teto
  a = V.decide({ servers: [srv("jogo-1", "on", 90), srv("jogo-2", "off", 0)], now: T0, cfg: cfg({ max: 1 }), mem: V.newMemory() });
  assert.deepStrictEqual(a.map((x) => x.type), ["teto"]);
});

test("drenar: abaixo de 20 % por 30 min, nunca o último on, um por vez, o mais vazio", () => {
  const mem = V.newMemory();
  const servers = [srv("jogo-1", "on", 50), srv("jogo-2", "on", 10), srv("jogo-3", "on", 5)];
  assert.deepStrictEqual(types(V.decide({ servers, now: T0, cfg: cfg(), mem })), []);
  assert.deepStrictEqual(types(V.decide({ servers, now: T0 + 29 * MIN, cfg: cfg(), mem })), []);
  const a = V.decide({ servers, now: T0 + 30 * MIN, cfg: cfg(), mem });
  assert.deepStrictEqual(types(a), ["drenar:jogo-3"]);
  // subiu acima do piso no meio do caminho → o relógio zera
  const m2 = V.newMemory();
  V.decide({ servers, now: T0, cfg: cfg(), mem: m2 });
  V.decide({ servers: [srv("jogo-1", "on", 50), srv("jogo-2", "on", 10), srv("jogo-3", "on", 30)], now: T0 + 10 * MIN, cfg: cfg(), mem: m2 });
  assert.deepStrictEqual(types(V.decide({ servers, now: T0 + 31 * MIN, cfg: cfg(), mem: m2 })), ["drenar:jogo-2"]);
  // o último on nunca drena
  const m3 = V.newMemory();
  const one = [srv("jogo-1", "on", 1), srv("jogo-2", "draining", 0)];
  V.decide({ servers: one, now: T0, cfg: cfg(), mem: m3 });
  assert.ok(!types(V.decide({ servers: one, now: T0 + 60 * MIN, cfg: cfg(), mem: m3 })).some((t) => t.startsWith("drenar")));
});

test("drenar: não drena se os que ficam passariam de 80 % (senão ligaria de novo)", () => {
  const mem = V.newMemory();
  const servers = [srv("jogo-1", "on", 79), srv("jogo-2", "on", 15)];
  V.decide({ servers, now: T0, cfg: cfg(), mem });
  assert.deepStrictEqual(types(V.decide({ servers, now: T0 + 31 * MIN, cfg: cfg(), mem })), []);
  const ok = [srv("jogo-1", "on", 40), srv("jogo-2", "on", 15)];
  const m2 = V.newMemory();
  V.decide({ servers: ok, now: T0, cfg: cfg(), mem: m2 });
  assert.deepStrictEqual(types(V.decide({ servers: ok, now: T0 + 31 * MIN, cfg: cfg(), mem: m2 })), ["drenar:jogo-2"]);
});

test("nunca derruba com gente: draining só desliga com 0 jogadores por 60 s seguidos", () => {
  const mem = V.newMemory();
  const base = (n) => [srv("jogo-1", "on", 40), srv("jogo-2", "draining", n)];
  for (let i = 0; i <= 120; i++) {
    const a = V.decide({ servers: base(1), now: T0 + i * MIN, cfg: cfg(), mem });
    assert.ok(!a.some((x) => x.type === "desligar"), "com 1 jogador nunca desliga");
  }
  let t = T0 + 200 * MIN;
  assert.deepStrictEqual(types(V.decide({ servers: base(0), now: t, cfg: cfg(), mem })), []);
  // voltou alguém antes dos 60 s → o relógio zera
  V.decide({ servers: base(1), now: t + 30e3, cfg: cfg(), mem });
  assert.deepStrictEqual(types(V.decide({ servers: base(0), now: t + 60e3, cfg: cfg(), mem })), []);
  assert.deepStrictEqual(types(V.decide({ servers: base(0), now: t + 119e3, cfg: cfg(), mem })), []);
  assert.deepStrictEqual(types(V.decide({ servers: base(0), now: t + 121e3, cfg: cfg(), mem })), ["desligar:jogo-2"]);
});

test("desligou: saiu do ar → marcar_off; morto sem aviso há > 2 min → limpar", () => {
  const mem = V.newMemory();
  mem.stopping.set("jogo-2", T0);
  let a = V.decide({ servers: [srv("jogo-1", "on", 40), srv("jogo-2", "draining", 0, { online: false, age_ms: 25e3 })], now: T0 + 30e3, cfg: cfg(), mem });
  assert.deepStrictEqual(types(a), ["marcar_off:jogo-2", "desligou:jogo-2"]);
  a = V.decide({ servers: [srv("jogo-1", "on", 40), srv("jogo-3", "on", 7, { online: false, age_ms: 130e3 })], now: T0, cfg: cfg(), mem: V.newMemory() });
  assert.deepStrictEqual(types(a), ["limpar:jogo-3"]);
});

// ── tick() com banco falso: releitura antes de desligar, dry, avisos ─────────

function fakePool(state) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim().slice(0, 40), params });
      if (/FROM public\.mm_game_server s\s+ORDER BY/.test(sql)) return { rows: state.servers.map((s) => ({ ...s })) };
      if (/AS presos/.test(sql)) {
        const s = state.servers.find((x) => x.id === params[0]);
        return { rows: s ? [{ status: s.status, jogadores: s.jogadores, online: s.online, presos: state.presos || 0 }] : [] };
      }
      if (/SET status = 'draining'/.test(sql)) {
        const s = state.servers.find((x) => x.id === params[0] && x.status === "on");
        if (s) s.status = "draining";
        return { rows: s ? [{ id: s.id }] : [] };
      }
      return { rows: [] };
    },
  };
}
const fakeAdapter = () => {
  const log = [];
  return { log, name: "fake", controls: () => true, ligar: async (s) => log.push(`ligar:${s.id}`), desligar: async (s) => log.push(`desligar:${s.id}`) };
};
const quietLogger = { info() {}, warn() {}, error() {} };

test("tick: releitura no banco barra o desligar se alguém ainda está em mm_player_server", async () => {
  const state = { servers: [srv("jogo-1", "on", 40), srv("jogo-2", "draining", 0)], presos: 1 };
  const pool = fakePool(state);
  const adapter = fakeAdapter();
  let now = T0;
  const v = V.createVigia({ pool, adapter, cfg: cfg(), logger: quietLogger, clock: () => now });
  await v.tick();
  now += 61e3;
  await v.tick();
  assert.deepStrictEqual(adapter.log, [], "1 preso em mm_player_server: não desliga");
  state.presos = 0;
  await v.tick(); // relógio zerou na recusa: conta de novo
  now += 61e3;
  await v.tick();
  assert.deepStrictEqual(adapter.log, ["desligar:jogo-2"]);
});

test("tick: modo dry decide e não age; teto avisa o admin uma vez por janela", async () => {
  const state = { servers: [srv("jogo-1", "on", 99), srv("jogo-2", "off", 0)] };
  const adapter = fakeAdapter();
  const v = V.createVigia({ pool: fakePool(state), adapter, cfg: cfg({ mode: "dry" }), logger: quietLogger });
  const a = await v.tick();
  assert.deepStrictEqual(types(a), ["ligar:jogo-2"]);
  assert.deepStrictEqual(adapter.log, []);

  const avisos = [];
  let now = T0;
  const v2 = V.createVigia({ pool: fakePool(state), adapter, cfg: cfg({ max: 1 }), logger: quietLogger, clock: () => now, notify: async (x) => avisos.push(x) });
  for (let i = 0; i < 10; i++) {
    await v2.tick();
    now += 30e3;
  }
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(avisos.length, 1);
  assert.strictEqual(avisos[0].motivo, "teto");
  assert.match(V.alertPayload(avisos[0]).text, /teto de 1 servidor/);
  assert.deepStrictEqual(adapter.log, []);
});

test("tick: falha do adaptador ao ligar libera para tentar de novo e avisa", async () => {
  const state = { servers: [srv("jogo-1", "on", 99), srv("jogo-2", "off", 0)] };
  let n = 0;
  const adapter = { name: "x", controls: () => true, ligar: async () => { n++; if (n === 1) throw new Error("api fora"); }, desligar: async () => {} };
  const avisos = [];
  const v = V.createVigia({ pool: fakePool(state), adapter, cfg: cfg(), logger: quietLogger, notify: async (x) => avisos.push(x) });
  await v.tick();
  assert.strictEqual(v.mem.starting.size, 0);
  await v.tick();
  assert.strictEqual(n, 2);
  assert.strictEqual(v.mem.starting.has("jogo-2"), true);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(avisos[0].motivo, "falha");
});

// ── Adaptadores ──────────────────────────────────────────────────────────────

test("railway: sem token/ambiente/serviço não controla nada; com tudo chama a API certa", async () => {
  const none = createRailwayAdapter({ env: {}, logger: quietLogger });
  assert.strictEqual(none.controls("jogo-1"), false);
  const sent = [];
  const fetchFn = async (url, opt) => {
    const body = JSON.parse(opt.body);
    sent.push({ url, headers: opt.headers, q: body.query.replace(/\s+/g, " "), v: body.variables });
    if (/deployments\(/.test(body.query)) {
      return { ok: true, json: async () => ({ data: { deployments: { edges: [{ node: { id: "d1", status: "SUCCESS" } }, { node: { id: "d0", status: "REMOVED" } }] } } }) };
    }
    return { ok: true, json: async () => ({ data: { ok: true } }) };
  };
  const svc = "11111111-2222-3333-4444-555555555555";
  const env = { MM_VIGIA_RAILWAY_TOKEN: "tok", RAILWAY_ENVIRONMENT_ID: "env-1", MM_VIGIA_RAILWAY_SERVICES: JSON.stringify({ "jogo-2": svc, "jogo-x": "nao-e-id" }) };
  const r = createRailwayAdapter({ env, fetchFn, logger: quietLogger });
  assert.strictEqual(r.controls("jogo-2"), true);
  assert.strictEqual(r.controls("jogo-x"), false);
  await r.ligar({ id: "jogo-2" });
  assert.match(sent[0].q, /serviceInstanceRedeploy/);
  assert.deepStrictEqual(sent[0].v, { s: svc, e: "env-1" });
  assert.strictEqual(sent[0].headers["Project-Access-Token"], "tok");
  const out = await r.desligar({ id: "jogo-2" });
  assert.strictEqual(out.parados, 1);
  assert.match(sent[2].q, /deploymentStop/);
  assert.deepStrictEqual(sent[2].v, { id: "d1" });
  await assert.rejects(r.ligar({ id: "jogo-9" }), /sem serviço/);
});

test("local: recusa em produção; sem porta não controla", () => {
  const prod = createLocalAdapter({ env: { NODE_ENV: "production", MM_VIGIA_LOCAL_PORTS: '{"jogo-2":4002}' }, logger: quietLogger });
  assert.strictEqual(prod.controls("jogo-2"), false);
  const dev = createLocalAdapter({ env: { MM_VIGIA_LOCAL_PORTS: '{"jogo-2":4002}' }, logger: quietLogger });
  assert.strictEqual(dev.controls("jogo-2"), true);
  assert.strictEqual(dev.controls("jogo-3"), false);
});

// ── Porta da S7 com draining ─────────────────────────────────────────────────

test("draining: porta recusa gente nova (e convite); quem está dentro segue", () => {
  adm._reset();
  process.env.MM_INVITE_SECRET = "k";
  const inside = new Set(["a"]);
  adm.configure({ serverId: "jogo-2", insideFn: () => [...inside], vagaPublica: 100, vagaConvite: 10 });
  assert.strictEqual(adm.admit("b", T0), null); // reserva feita antes de drenar
  adm.setLimits({ status: "draining" });
  assert.strictEqual(adm.admit("a", T0), null);
  assert.strictEqual(adm.admit("b", T0), null);
  assert.strictEqual(adm.admit("c", T0).code, "server_draining");
  const { token } = adm.issueInvite({ serverId: "jogo-2", from: "a", to: "d", now: T0 });
  assert.strictEqual(adm.acceptInvite("d", token, T0).code, "server_draining");
  assert.strictEqual(adm.status(T0).draining, true);
  adm.setLimits({ status: "on" });
  assert.strictEqual(adm.admit("c", T0), null);
  adm._reset();
});
