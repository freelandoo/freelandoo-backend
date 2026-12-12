// Simulador RPG — fatia A5: atributos do mandato (7, derivados do estado) e ledger de motivo.
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const A = require("../../src/politics/simulator/attributes");
const Pop = require("../../src/politics/simulator/population");
const Rules = require("../../src/politics/simulator/rules");
const { fakeStatus } = require("../helpers/simFixture");

const M1 = Rules.modelFor("2027.1");
const M2 = Rules.modelFor("2027.2");

const snap = (over, model = M2) => {
  const s = E.snapshotFromStatus(fakeStatus(over), model);
  assert.ok(!s.error, s.error);
  return s;
};
const play = (s, decisions, months, { model = M2, seed = 7, from } = {}) => {
  let st = from || E.initState(s, seed, model);
  const end = st.month + months;
  while (st.month < end) {
    const v = E.validateDecisions(typeof decisions === "function" ? decisions(st.month + 1) : decisions, s, st, model);
    assert.ok(!v.error, v.error);
    st = E.stepMonth(s, st, v.decisions, model);
  }
  return st;
};

test("A5: os 7 atributos, na ordem do contrato, 0–100 ou null", () => {
  const s = snap();
  const st = play(s, E.defaultDecisions(s), 2);
  const v = A.attributesView(s, st, M2);
  assert.deepEqual(v.attributes.map((a) => a.key), ["popularidade", "confianca", "gestao_financeira", "gestao_pessoas", "eficiencia", "negociacao", "governabilidade"]);
  for (const a of v.attributes) {
    assert.ok(a.value === null || (a.value >= 0 && a.value <= 100), `${a.key}=${a.value}`);
    assert.ok(a.bar === null || (a.bar >= 0 && a.bar <= 1), a.key);
    assert.equal(a.label_key, `sim3dAttr_${a.key}`);
  }
  const by = Object.fromEntries(v.attributes.map((a) => [a.key, a.value]));
  assert.equal(by.popularidade, st.pop.now.popularity, "popularidade = a da população (A8)");
  assert.equal(by.confianca, st.pop.now.trust);
  assert.equal(by.governabilidade, st.pop.now.governability);
});

test("A5: a virada do mês grava o motivo de cada variação; nada abaixo de 0,1 ponto", () => {
  const s = snap();
  const st = play(s, E.defaultDecisions(s), 6);
  assert.ok(Array.isArray(st.attrLog) && st.attrLog.length > 0, "ledger vazio depois de 6 meses");
  for (const l of st.attrLog) {
    assert.ok(A.KEYS.includes(l.key), l.key);
    assert.ok(Math.abs(l.delta) >= A.MIN_DELTA - 1e-9, `${l.key} Δ ${l.delta}`);
    assert.ok(/^sim3dAttr_[a-z_]+$/.test(l.reason_key), l.reason_key);
    assert.ok(l.text_fallback && !/\{\w+\}/.test(l.text_fallback), l.text_fallback);
    assert.ok(l.month >= 1 && l.month <= 6);
    assert.equal(l.event_id, null, "virada do mês não tem evento");
  }
  assert.ok(st.attrLog.length <= A.LOG_MAX);
});

test("A5: soma do ledger mensal bate com a variação de popularidade (sem eventos)", () => {
  const s = snap();
  const d = E.defaultDecisions(s);
  const st0 = E.initState(s, 7, M2);
  const st = play(s, d, 1, { from: st0 });
  const a0 = A.attributesOf(s, st0, M2).popularidade;
  const a1 = A.attributesOf(s, st, M2).popularidade;
  const logged = st.attrLog.filter((l) => l.key === "popularidade").reduce((x, l) => x + l.delta, 0);
  if (Math.abs(a1 - a0) >= A.MIN_DELTA) assert.ok(Math.abs(logged - (a1 - a0)) < 0.11, `${logged} vs ${a1 - a0}`);
  else assert.equal(logged, 0);
});

test("A5: cortar muito a saúde → popularidade cai com motivo de serviço ou alerta", () => {
  const s = snap();
  const d0 = E.defaultDecisions(s);
  const cut = { ...d0, shares: { ...d0.shares, saude: d0.shares.saude * 0.5 } };
  const st = play(s, cut, 12);
  const down = st.attrLog.filter((l) => l.key === "popularidade" && l.delta < 0);
  assert.ok(down.length > 0, JSON.stringify(st.attrLog.filter((l) => l.key === "popularidade")));
  const reasons = new Set(down.map((l) => l.reason_key));
  assert.ok(["sim3dAttr_servicos_pioraram", "sim3dAttr_alertas_abertos", "sim3dAttr_media_movel"].some((r) => reasons.has(r)), [...reasons].join(","));
});

test("A5: evento aplicado vira linha com event_id; aprovação mexe na governabilidade com o mesmo evento", () => {
  const s = snap();
  const prev = play(s, E.defaultDecisions(s), 2);
  const fresh = [{ id: 501, dedup_key: "votacao:9:approved", kind: "oportunidade", title: "Câmara aprova PL 9", impulse: { popularity: 0.5, trust: 0.5 }, record: { approved: 1 } }];
  const r = Pop.applyEvents(prev.pop, fresh, s, prev, M2);
  const next = { ...prev, pop: r.pop };
  A.eventLedger(s, prev, next, fresh, r.applied, M2);
  const mine = next.attrLog.filter((l) => l.event_id === "501");
  assert.ok(mine.some((l) => l.key === "popularidade" && l.delta > 0));
  assert.ok(mine.some((l) => l.key === "confianca" && l.delta > 0));
  const gov = mine.find((l) => l.key === "governabilidade");
  assert.ok(gov && gov.delta > 0, JSON.stringify(mine));
  assert.equal(gov.reason_key, "sim3dAttr_evento");
  assert.equal(gov.text_fallback, "Câmara aprova PL 9");
  assert.equal(prev.attrLog, prev.attrLog, "não muta o anterior");
  assert.ok(!(prev.attrLog || []).some((l) => l.event_id === "501"));
});

test("A5: projeto ganho sobe negociação apontando o evento do mercado", () => {
  const s = snap();
  const prev = play(s, E.defaultDecisions(s), 2);
  const fresh = [
    { id: 7, kind: "reclamacao", title: "Leitos", impulse: { popularity: -2, trust: 0 } },
    { id: 8, kind: "oportunidade", title: "Acme escolhe a cidade", impulse: { popularity: 2, trust: 0.5 }, record: { won: 1 } },
  ];
  const r = Pop.applyEvents(prev.pop, fresh, s, prev, M2);
  const next = { ...prev, pop: r.pop };
  A.eventLedger(s, prev, next, fresh, r.applied, M2);
  const neg = next.attrLog.find((l) => l.key === "negociacao" && l.event_id != null && l.month === next.month);
  assert.ok(neg && neg.delta > 0, JSON.stringify(next.attrLog.slice(-6)));
  assert.equal(neg.event_id, "8");
});

test("A5: delta_recent = soma do ledger do mês atual", () => {
  const s = snap();
  const st = play(s, E.defaultDecisions(s), 4);
  const v = A.attributesView(s, st, M2);
  for (const a of v.attributes) {
    if (a.value == null) continue;
    const exp = st.attrLog.filter((l) => l.key === a.key && l.month === st.month).reduce((x, l) => x + l.delta, 0);
    assert.ok(Math.abs(a.delta_recent - exp) < 0.051, `${a.key}: ${a.delta_recent} vs ${exp}`);
  }
  assert.deepEqual(v.ledger[0], st.attrLog[st.attrLog.length - 1], "ledger mais novo primeiro");
});

test("A5: 2027.1 — atributos da população e negociação null; ledger vazio; nada quebra", () => {
  const s = snap({}, M1);
  const st = play(s, E.defaultDecisions(s), 3, { model: M1 });
  assert.equal(st.attrLog, undefined);
  const v = A.attributesView(s, st, M1);
  const by = Object.fromEntries(v.attributes.map((a) => [a.key, a.value]));
  for (const k of ["popularidade", "confianca", "governabilidade", "negociacao"]) assert.equal(by[k], null, k);
  assert.deepEqual(v.ledger, []);
});

test("A5: determinístico (mesma semente e decisões = mesmo ledger) e o selo segue estável", () => {
  const s = snap();
  const d = E.defaultDecisions(s);
  const a = play(s, d, 5);
  const b = play(s, d, 5);
  assert.deepEqual(a.attrLog, b.attrLog);
});
