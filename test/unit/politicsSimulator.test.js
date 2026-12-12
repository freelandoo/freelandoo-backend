// Simulador de Governo (Prefeito, modelo 2027.1): o motor puro.
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const MODEL = require("../../src/politics/simulator/model");
const { SCORE_COMPONENTS } = require("../../src/politics/simulator/contracts");

const ind = (key, value, color, direction, green, yellow, unit = "pct") => ({
  key, value, color, direction, unit, rule: green == null ? null : { green, yellow, version: 1 },
});
const none = (key, value, unit = "brl") => ({ key, value, color: null, direction: "none", unit, rule: null });

/** Cidade sintética de 100 mil habitantes, R$ 500 mi de receita. */
function fakeStatus(over = {}) {
  return {
    municipio: { cod_municipio: 9999999, nome: "Cidade Teste", uf: "SP" },
    areas: [
      { key: "educacao", indicators: [
        ind("edu.ideb_ai", 5.5, "yellow", "higher", 6, 5, "index"),
        ind("edu.ideb_af", 4.6, "yellow", "higher", 5.5, 4.5, "index"),
        ind("edu.evasao", 3, "yellow", "lower", 2, 5),
        ind("edu.creches", 30, "red", "higher", 50, 35),
        none("edu.gasto", 120e6),
      ] },
      { key: "saude", indicators: [
        ind("sau.mortalidade_infantil", 14, "yellow", "lower", 12, 20, "index"),
        ind("sau.atencao_basica", 70, "yellow", "higher", 80, 60),
        none("sau.gasto", 110e6),
      ] },
      { key: "seguranca", indicators: [ind("seg.homicidios", 25, "yellow", "lower", 10, 30, "index"), none("seg.gasto", 5e6)] },
      { key: "saneamento", indicators: [
        ind("san.esgoto", over.esgoto === undefined ? 70 : over.esgoto, over.esgoto === null ? "gray" : "yellow", "higher", 90, 60),
        ind("san.tratamento", 50, "red", "higher", 90, 60),
        none("san.gasto", 10e6),
      ] },
      { key: "economia", indicators: [none("pop", 100000, "people"), ind("eco.emprego_formal", 25, "yellow", "higher", 30, 15)] },
      { key: "assistencia", indicators: [ind("ass.pobreza", null, "gray", "lower", 10, 25), none("ass.gasto", 15e6)] },
      { key: "fiscal", indicators: [
        none("fis.receita_total", 500e6), none("fis.arrecadacao", 150e6), none("fis.transf_total", 330e6),
        none("fis.despesa_total", 480e6),
        ind("fis.resultado", 4, "green", "higher", 0, -3),
        ind("fis.pessoal_rcl", 50, "green", "lower", 54, 60),
        ind("fis.investimento_pct", 6, "yellow", "higher", 10, 5),
        ind("fis.dcl_rcl", 20, "green", "lower", 60, 108),
      ] },
      { key: "dependencia", indicators: [ind("dep.total", 66, "red", "lower", 25, 50)] },
    ],
    spending: { items: [
      { key: "spend.educacao", value: 120e6, unit: "brl" },
      { key: "spend.saude", value: 110e6, unit: "brl" },
      { key: "spend.saneamento", value: 10e6, unit: "brl" },
      { key: "spend.transporte", value: 12e6, unit: "brl" },
      { key: "spend.investimentos", value: 30e6, unit: "brl" },
      { key: "spend.gabinetes", value: 300, unit: "people" },
    ] },
  };
}

const snap = (over) => {
  const s = E.snapshotFromStatus(fakeStatus(over));
  assert.ok(!s.error, s.error);
  return s;
};

test("simulador: retrato copia o orçamento real e deixa a dependência de fora", () => {
  const s = snap();
  assert.equal(s.pop, 100000);
  assert.equal(s.base.educacao.share, 24);
  assert.equal(s.base.educacao.estimated, false);
  assert.equal(s.base.economia.estimated, true, "sem subsídio publicado = estimado e marcado");
  // máquina = despesa − os outros envelopes
  const others = Object.entries(s.base).filter(([k]) => k !== "maquina").reduce((a, [, b]) => a + b.annual, 0);
  assert.equal(Math.round(s.base.maquina.annual), Math.round(480e6 - others));
  assert.ok(!("dep.total" in s.indicators), "dependência nunca entra no jogo");
  for (const keys of Object.values(MODEL.SCORE_MAP)) for (const k of keys) assert.ok(!k.startsWith("dep."));
  assert.deepEqual(Object.keys(MODEL.SCORE_MAP).sort(), [...SCORE_COMPONENTS].sort());
});

test("simulador: cidade sem receita não monta retrato", () => {
  const st = fakeStatus();
  st.areas.find((a) => a.key === "fiscal").indicators[0].value = null;
  assert.equal(E.snapshotFromStatus(st).code, "sem_dados_fiscais");
});

test("simulador: mesma semente + mesmas decisões = mesmo resultado; outra semente muda o mundo", () => {
  const s = snap();
  const plan = (st) => ({ shares: { educacao: 28, saude: 24 }, programs: ["creche_mutirao"] });
  const a = E.simulate(s, { seed: 42, plan });
  const b = E.simulate(s, { seed: 42, plan });
  const c = E.simulate(s, { seed: 43, plan });
  assert.ok(!a.error, a.error);
  assert.equal(a.result.auditHash, b.result.auditHash);
  assert.deepEqual(a.state.values, b.state.values);
  assert.notDeepEqual(a.state.values, c.state.values);
});

test("simulador: imprevistos dependem só da semente, nunca das decisões", () => {
  const s = snap();
  const quiet = E.simulate(s, { seed: 7 });
  const busy = E.simulate(s, { seed: 7, plan: () => ({ shares: { saneamento: 8, maquina: s.base.maquina.share - 6 }, taxDelta: 10 }) });
  const when = (r) => r.state.events.map((e) => `${e.month}:${e.key}`);
  assert.deepEqual(when(quiet), when(busy));
});

test("simulador: gastar mais em educação melhora o IDEB, com atraso", () => {
  const s = snap();
  const plan = () => ({ shares: { educacao: 30, maquina: s.base.maquina.share - 6 } });
  let st = E.initState(s, 1);
  const series = [];
  for (let m = 1; m <= 48; m++) {
    const v = E.validateDecisions(plan(), s, st);
    st = E.stepMonth(s, st, v.decisions);
    series.push(st.values["edu.ideb_ai"]);
  }
  const base = E.simulate(s, { seed: 1 });
  // antes do atraso (12 meses) o efeito do gasto ainda não chegou: só ruído
  assert.ok(Math.abs(series[10] - base.state.values["edu.ideb_ai"]) < 1, "sanidade");
  assert.ok(series[47] > base.state.values["edu.ideb_ai"] + 0.1, `IDEB ${series[47]} vs ${base.state.values["edu.ideb_ai"]}`);
  // retorno decrescente: dobrar o gasto extra não dobra o efeito
  const dbl = E.simulate(s, { seed: 1, plan: () => ({ shares: { educacao: 36, maquina: s.base.maquina.share - 12 } }) });
  const g1 = series[47] - base.state.values["edu.ideb_ai"];
  const g2 = dbl.state.values["edu.ideb_ai"] - base.state.values["edu.ideb_ai"];
  assert.ok(g2 > g1 && g2 < 2 * g1, `g1=${g1} g2=${g2}`);
});

test("simulador: cinza continua cinza e não pontua", () => {
  const s = snap({ esgoto: null });
  const r = E.simulate(s, { seed: 3, plan: () => ({ shares: { saneamento: 10, maquina: s.base.maquina.share - 8 } }) });
  assert.equal(r.state.values["san.esgoto"], null);
  assert.ok(!("san.esgoto" in r.result.indicators));
  assert.equal(r.result.components.reducao_pobreza, null, "pobreza sem dado sai da conta");
});

test("simulador: furar o piso da educação e estourar a folha tira pontos", () => {
  const s = snap();
  const ok = E.simulate(s, { seed: 5 });
  assert.equal(ok.state.penalties.total, 0, JSON.stringify(ok.state.penalties));
  const bad = E.simulate(s, { seed: 5, plan: () => ({ shares: { educacao: 15, maquina: s.base.maquina.share + 20 } }) });
  assert.ok(!bad.error, bad.error);
  assert.ok(bad.state.penalties.kinds.piso_educacao >= 48);
  assert.ok(bad.state.penalties.kinds.pessoal_rcl > 0);
  assert.ok(bad.result.score < ok.result.score);
});

test("simulador: validação recusa orçamento impossível e programa desconhecido", () => {
  const s = snap();
  const st = E.initState(s, 1);
  assert.ok(E.validateDecisions({ shares: { educacao: 61 } }, s, st).error);
  assert.ok(E.validateDecisions({ shares: { educacao: 60, saude: 60 } }, s, st).error);
  assert.ok(E.validateDecisions({ shares: { maquina: 1 } }, s, st).error);
  assert.ok(E.validateDecisions({ taxDelta: 21 }, s, st).error);
  assert.ok(E.validateDecisions({ programs: ["ponte_dourada"] }, s, st).error);
  assert.ok(E.validateDecisions({ eventChoice: "reconstruir" }, s, st).error, "sem imprevisto pendente");
  for (const p of MODEL.PROGRAMS) assert.ok(!E.validateDecisions({ programs: [p.key] }, s, st).error, p.key);
});

test("simulador: dificuldade — melhora a partir do vermelho vale mais que do verde", () => {
  const s = snap();
  const st = E.initState(s, 1);
  st.values = { ...st.values, "edu.creches": 30 + 15, "edu.evasao": 3 - 3 }; // creche: vermelho +1 faixa; evasão: amarelo +1 faixa
  const r = E.scoreState(s, st);
  assert.equal(r.indicators["edu.creches"], 1.5);
  assert.equal(r.indicators["edu.evasao"], 1.25);
});

test("simulador: programa cobra implantação e manutenção e mexe no alvo", () => {
  const s = snap();
  const off = E.simulate(s, { seed: 9 });
  const on = E.simulate(s, { seed: 9, plan: () => ({ programs: ["saude_familia"] }) });
  assert.ok(on.state.values["sau.atencao_basica"] > off.state.values["sau.atencao_basica"] + 5);
  const sp = (r) => r.state.cash12.reduce((a, c) => a + c.spend, 0);
  assert.ok(sp(on) > sp(off));
});

const { seasonOf, targetMonth } = require("../../src/politics/simulator/season");

test("simulador: temporada = mês do calendário em Brasília, 48 meses espalhados", () => {
  // 31/12 22:00 BRT = 01/01 01:00 UTC → ainda dezembro
  const s = seasonOf(new Date("2027-01-01T01:00:00Z"));
  assert.equal(s.id, "2026-12");
  assert.equal(s.startsAt.toISOString(), "2026-12-01T03:00:00.000Z");
  assert.equal(s.endsAt.toISOString(), "2027-01-01T03:00:00.000Z");
  assert.equal(targetMonth(s, new Date("2026-11-30T00:00:00Z")), 0);
  assert.equal(targetMonth(s, s.startsAt), 0);
  // corte à meia-noite: no meio do dia 16 passaram 15 meias-noites → floor(48·15/31)
  const half = new Date((s.startsAt.getTime() + s.endsAt.getTime()) / 2);
  assert.equal(targetMonth(s, half), 23);
  assert.equal(targetMonth(s, s.endsAt), 48);
  assert.equal(targetMonth(seasonOf(new Date("2027-02-10T12:00:00Z")), new Date("2027-03-05T00:00:00Z")), 48);
});

test("simulador: alcançar o mês é idempotente e a resposta ao imprevisto vale uma vez só", () => {
  const { _internal } = require("../../src/services/PoliticsSimulatorService");
  const s = snap();
  // semente com imprevisto cedo
  let seed = 0;
  let firstEvent = null;
  for (seed = 1; seed < 500; seed++) {
    const r = E.simulate(s, { seed, months: 20 });
    if (r.state.events.length) { firstEvent = r.state.events[0]; break; }
  }
  assert.ok(firstEvent, "achou semente com imprevisto");
  const ev = MODEL.EVENTS.find((e) => e.key === firstEvent.key);
  const session = { model_version: MODEL.VERSION, snapshot: s, state: E.initState(s, seed), decisions: E.defaultDecisions(s) };
  const atEvent = _internal.advance(session, firstEvent.month);
  assert.equal(atEvent.state.pending.key, ev.key);
  const choice = ev.options[1].key;
  const after = _internal.advance({ ...atEvent, decisions: { ...atEvent.decisions, eventChoice: choice } }, 20);
  assert.equal(after.state.events[0].choice, choice);
  assert.equal(after.decisions.eventChoice, null, "a resposta sai depois de usada");
  const again = _internal.advance(after, 20);
  assert.deepEqual(again.state, after.state, "mês já jogado não roda de novo");
  // em lotes ou de uma vez dá o mesmo
  const oneShot = _internal.advance({ ...session, decisions: { ...session.decisions } }, 20);
  const steps = _internal.advance(_internal.advance({ ...session }, 7), 20);
  assert.deepEqual(oneShot.state.values, steps.state.values);
});

test("simulador: o selo não depende da ordem das chaves (JSONB reordena)", () => {
  const s = snap();
  const r = E.simulate(s, { seed: 11, plan: () => ({ programs: ["busca_ativa"], shares: { saude: 24 } }) });
  const shuffle = (v) => {
    if (Array.isArray(v)) return v.map(shuffle);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).reverse().map((k) => [k, shuffle(v[k])]));
    return v;
  };
  assert.equal(E.scoreState(s, shuffle(r.state)).auditHash, r.result.auditHash);
});

test("rulesVersion: a sessão joga até o fim com o modelo da temporada dela, não com o atual", () => {
  const Rules = require("../../src/politics/simulator/rules");
  const { _internal } = require("../../src/services/PoliticsSimulatorService");
  const s = snap();
  const old = { ...MODEL, VERSION: "teste.0", ECONOMY: { ...MODEL.ECONOMY, trend: 0.01 } };
  const orig = Rules.modelFor;
  Rules.modelFor = (v) => (v === "teste.0" ? old : orig(v));
  try {
    const base = { snapshot: s, state: E.initState(s, 7), decisions: E.defaultDecisions(s) };
    const a = _internal.advance({ ...base, model_version: "teste.0" }, 12);
    const b = _internal.advance({ ...base, model_version: MODEL.VERSION }, 12);
    assert.notEqual(a.state.trendIdx, b.state.trendIdx, "cada sessão usou o seu modelo");
    assert.equal(b.state.trendIdx, E.simulate(s, { seed: 7, months: 12 }).state.trendIdx);
  } finally {
    Rules.modelFor = orig;
  }
  assert.throws(() => _internal.advance({ snapshot: s, state: E.initState(s, 7), decisions: E.defaultDecisions(s), model_version: "2099.9" }, 1), /modelo desconhecido/);
});

test("isolamento: cada jogador só lê e decide a PRÓPRIA sessão", async () => {
  const pool = require("../../src/databases");
  const SimStorage = require("../../src/storages/PoliticsSimStorage");
  const PoliticsStorage = require("../../src/storages/PoliticsStorage");
  const Svc = require("../../src/services/PoliticsSimulatorService");
  const s = snap();
  const now = new Date("2027-01-10T15:00:00Z");
  const rows = new Map(); // "season|user" → sessão
  const mk = (id, user, seed) => ({
    id, season_id: "2027-01", id_user: user, cod_municipio: s.cod, seed, model_version: MODEL.VERSION,
    snapshot: s, state: E.initState(s, seed), decisions: E.defaultDecisions(s), month: 0,
  });
  rows.set("2027-01|A", mk(1, "A", 11));
  rows.set("2027-01|B", mk(2, "B", 22));
  const touched = [];
  const fakeClient = { query: async () => ({ rows: [] }), release() {} };
  const saved = { origConnect: pool.connect, origCity: PoliticsStorage.cityOfUser, ...SimStorage };
  PoliticsStorage.cityOfUser = async () => ({ residence: null });
  pool.connect = async () => fakeClient;
  SimStorage.ensureSeason = async (_db, season) => ({ id: season.id, starts_at: season.startsAt, ends_at: season.endsAt, model_version: MODEL.VERSION });
  SimStorage.getSession = async (_db, seasonId, idUser) => { touched.push(idUser); return rows.get(`${seasonId}|${idUser}`) || null; };
  SimStorage.saveProgress = async (_db, id, p) => { for (const r of rows.values()) if (r.id === id) Object.assign(r, { state: p.state, month: p.month }); };
  SimStorage.saveDecisions = async (_db, id, d) => { for (const r of rows.values()) if (r.id === id) r.decisions = d; };
  try {
    const a = await Svc.me({ id_user: "A" }, { now });
    assert.equal(a.session.id, 1);
    const bBefore = JSON.stringify(rows.get("2027-01|B").decisions);
    const env = Object.keys(a.session.decisions.envelopes || {})[0];
    const body = JSON.parse(JSON.stringify(a.session.decisions));
    if (env) body.envelopes[env] = Math.max(0, body.envelopes[env] - 0.5);
    const r = await Svc.decide({ id_user: "A" }, body, { now });
    assert.ok(!r.error, r.error);
    assert.equal(JSON.stringify(rows.get("2027-01|B").decisions), bBefore, "decisão de A não toca B");
    const c = await Svc.me({ id_user: "C" }, { now }).catch((e) => ({ thrown: e.message }));
    assert.equal(c.session, null, "quem não se inscreveu não vê sessão de ninguém");
    assert.ok(touched.every((u) => u === "A" || u === "C"), "só consultou as sessões de quem pediu");
  } finally {
    pool.connect = saved.origConnect;
    PoliticsStorage.cityOfUser = saved.origCity;
    Object.assign(SimStorage, { ensureSeason: saved.ensureSeason, getSession: saved.getSession, saveProgress: saved.saveProgress, saveDecisions: saved.saveDecisions });
  }
});
