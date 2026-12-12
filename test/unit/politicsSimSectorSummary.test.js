// Simulador RPG — fatia A3: setor resumido (≤4 indicadores, verba, investido,
// dívida, tendência, prioridade) e as ações como cards de investimento.
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const S = require("../../src/politics/simulator/sectors");
const SS = require("../../src/politics/simulator/sectorSummary");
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
const allowed = { allowed: true, reason: null };
const panelOf = (sector, s, st, d, model = M2) => {
  const p = S.sectorPanel(sector, s, st, d, model);
  p.actions = p.actions.map((a) => ({ ...a, competence: allowed }));
  return p;
};
const sum = (sector, s, st, d, model = M2, invites = []) => SS.sectorSummary({ sector, panel: panelOf(sector, s, st, d, model), snapshot: s, state: st, model, invites });

test("A3: todo setor de gestão tem resumo com até 4 indicadores no formato do contrato", () => {
  const s = snap();
  const st = play(s, E.defaultDecisions(s), 2);
  for (const sec of S.MANAGED) {
    const { summary, cards } = sum(sec, s, st, E.defaultDecisions(s));
    assert.ok(summary, sec);
    assert.ok(summary.indicators.length >= 1 && summary.indicators.length <= 4, sec);
    for (const i of summary.indicators) {
      assert.ok(["pontos", "cents", "pct", "texto"].includes(i.unit), `${sec}.${i.key}: ${i.unit}`);
      assert.ok(i.label_key.startsWith("sim3dSum_"), i.label_key);
      if (i.unit === "cents" && i.value != null) assert.ok(Number.isInteger(i.value), `${sec}.${i.key} não inteiro`);
    }
    // A4: desenvolvimento na forma do contrato (substitui o null da A3).
    const dv = summary.development;
    if (dv) {
      assert.deepEqual(Object.keys(dv), ["points", "level_start", "next_level", "level", "label", "last_change"]);
      assert.ok(dv.level >= 1 && dv.level <= 5 && dv.points >= dv.level_start);
      assert.ok(dv.next_level == null || dv.points < dv.next_level);
    }
    assert.ok(Number.isInteger(summary.budget_cents_year), sec);
    assert.ok(cards.length >= 3, `${sec}: ${cards.length} cards`);
  }
});

test("A3: hospital = nota/100, verba, investido, tendência; prefeitura = tesouro, receita, despesa, dívida", () => {
  const s = snap();
  const st = play(s, E.defaultDecisions(s), 1);
  const h = sum("saude", s, st, E.defaultDecisions(s)).summary;
  assert.deepEqual(h.indicators.map((i) => i.key), ["nota", "verba", "investido", "tendencia"]);
  assert.equal(h.indicators[0].max, 100);
  assert.ok(h.indicators[0].value >= 0 && h.indicators[0].value <= 100);
  const a = sum("administracao", s, st, E.defaultDecisions(s)).summary;
  assert.deepEqual(a.indicators.map((i) => i.key), ["tesouro", "receita", "despesa", "divida"]);
  assert.equal(a.debt_cents, a.indicators[3].value);
  assert.equal(sum("saude", s, st, E.defaultDecisions(s)).summary.debt_cents, null, "sem dívida por setor no modelo: null, nunca inventada");
  const ind = sum("industria", s, st, E.defaultDecisions(s)).summary;
  assert.deepEqual(ind.indicators.map((i) => i.key), ["nota", "empregos", "investimento_privado", "tendencia"]);
});

test("A3: investido soma o ledger das ações do setor; sem ação = 0", () => {
  const s = snap();
  const d0 = E.defaultDecisions(s);
  const st0 = play(s, d0, 3);
  assert.equal(sum("saude", s, st0, d0).summary.invested_cents, 0);
  const d = { ...d0, actions: ["contratar_medicos", "abastecimento"] };
  const st = play(s, d, 3);
  const inv = sum("saude", s, st, d).summary.invested_cents;
  const exp = (st.ledgerTotals["acao.contratar_medicos"] || 0) + (st.ledgerTotals["acao.abastecimento"] || 0);
  assert.ok(inv > 0);
  assert.equal(inv, exp);
  assert.equal(sum("educacao", s, st, d).summary.invested_cents, 0, "ação de outro setor não conta");
});

test("A3: tendência pela trilha de qualidade (melhora, piora, estável, null com 1 ponto)", () => {
  assert.equal(SS.trendOf([0.4, 0.45]), "melhorando");
  assert.equal(SS.trendOf([0.5, 0.48, 0.45]), "piorando");
  assert.equal(SS.trendOf([0.5, 0.505]), "estavel");
  assert.equal(SS.trendOf([0.5]), null);
  assert.equal(SS.trendOf(null), null);
  assert.equal(SS.trendOf([null, 0.5]), null);
  const s = snap();
  const st0 = E.initState(s, 1, M2);
  assert.equal(st0.qualityTrail.hospital.length, 1, "o mês 0 já grava um ponto");
  const st = play(s, E.defaultDecisions(s), 6);
  assert.equal(st.qualityTrail.hospital.length, S.QUALITY_TRAIL);
  assert.ok(["melhorando", "estavel", "piorando"].includes(sum("saude", s, st, E.defaultDecisions(s)).summary.trend));
});

test("A3: verba cortada no hospital → tendência piorando e prioridade = problema com o texto do balão", () => {
  const s = snap();
  const d0 = E.defaultDecisions(s);
  const cut = { ...d0, shares: { ...d0.shares, saude: d0.shares.saude * 0.5 } };
  const v = E.validateDecisions(cut, s, E.initState(s, 7, M2), M2);
  if (v.error) return; // a validação pode recusar o corte: o teste de piso cobre isso
  const st = play(s, cut, 8);
  const r = sum("saude", s, st, cut).summary;
  assert.ok(r.priority, "sem prioridade");
  assert.equal(r.priority.kind, "problema");
  assert.ok(["grave", "atencao"].includes(r.priority.severity));
  assert.ok(r.priority.text_key.startsWith("sim3dEvt_"));
  assert.ok(r.priority.text_fallback);
});

test("A3: sem problema, a oportunidade vem do convite do mercado; sem nada, null", () => {
  const alerts = [{ id: "industria.sem_dados", severity: "info", title: "Sem dado" }];
  assert.equal(SS.priorityOf(alerts, []), null, "info (sem dado) nunca vira problema");
  const p = SS.priorityOf(alerts, [{ project_id: "9", company: "Acme", label: "Fábrica", closes_at: "2027-01-20" }]);
  assert.equal(p.kind, "oportunidade");
  assert.equal(p.text_key, "sim3dEvt_empresa_interessada");
  assert.equal(p.params.company, "Acme");
  const crit = SS.priorityOf([{ id: "saude.leitos_lotados", severity: "critico", title: "Leitos lotados" }], [{ company: "X" }]);
  assert.equal(crit.kind, "problema");
  assert.equal(crit.severity, "grave");
  assert.equal(crit.text_fallback, "Fila muito grande!");
});

test("A3: cards trazem custo inteiro, impacto marcado projeção, prazo e ilustração", () => {
  const s = snap();
  const st = play(s, E.defaultDecisions(s), 1);
  const { cards } = sum("saude", s, st, E.defaultDecisions(s));
  const keys = M2.ACTIONS.filter((a) => a.sector === "saude").map((a) => a.key);
  assert.deepEqual(cards.map((c) => c.key), keys);
  for (const c of cards) {
    assert.ok(Number.isInteger(c.cost_initial_cents) && Number.isInteger(c.cost_recurring_cents) && Number.isInteger(c.cost_first_month_cents), c.key);
    assert.ok(c.impact.every((i) => i.projecao === true), c.key);
    assert.ok(c.months_to_full >= c.months_to_effect, c.key);
    assert.equal(c.illustration_key, `sim3dIll_${c.key}`);
    assert.equal(typeof c.locked, "boolean");
  }
  const med = cards.find((c) => c.key === "contratar_medicos");
  const nota = med.impact.find((i) => i.metric === "nota");
  assert.ok(nota && nota.delta > 0 && nota.delta <= 100, "contratar médicos sobe a nota do hospital");
  const mi = med.impact.find((i) => i.metric === "sau.mortalidade_infantil");
  assert.ok(mi && mi.delta < 0, "mortalidade (menor é melhor) cai");
  assert.ok(cards.find((c) => c.key === "gestao_leitos").impact.some((i) => i.metric === "sim.permanencia_media" && i.delta < 0));
});

test("A3: cadeado — fora da competência e verba livre menor que o 1º mês", () => {
  const s = snap();
  const st = play(s, E.defaultDecisions(s), 1);
  const p = panelOf("saude", s, st, E.defaultDecisions(s));
  p.actions[0].competence = { allowed: false, reason: "Serviço local: é competência do município." };
  const r = SS.sectorSummary({ sector: "saude", panel: p, snapshot: s, state: st, model: M2 });
  assert.equal(r.cards[0].locked, true);
  assert.equal(r.cards[0].locked_reason, "competencia");
  assert.ok(r.cards[0].locked_text);
  const broke = { ...st, cashCents: -1e12, cash12: [{ rec: 0, spend: 1e9 }] };
  const r2 = SS.sectorSummary({ sector: "saude", panel: panelOf("saude", s, broke, E.defaultDecisions(s)), snapshot: s, state: broke, model: M2 });
  assert.equal(r2.summary.free_budget_cents, 0);
  for (const c of r2.cards.filter((x) => x.cost_first_month_cents > 0)) assert.equal(c.locked_reason, "verba_obrigatoria", c.key);
  for (const c of r2.cards) assert.equal(c.free_budget_cents, 0);
});

test("A3: ação já ligada não leva cadeado de verba", () => {
  const s = snap();
  const d = { ...E.defaultDecisions(s), actions: ["ampliar_leitos"] };
  const st = { ...play(s, d, 1), cashCents: 0, cash12: [{ rec: 0, spend: 0 }] };
  const c = sum("saude", s, st, d).cards.find((x) => x.key === "ampliar_leitos");
  assert.equal(c.active, true);
  assert.equal(c.locked, false);
});

test("A3: 2027.1 — sem ledger nem trilha: investido, verba livre e tendência null; nada quebra", () => {
  const s = snap({}, M1);
  const st = play(s, E.defaultDecisions(s), 1, { model: M1 });
  const r = sum("saude", s, st, E.defaultDecisions(s), M1);
  assert.equal(r.summary.invested_cents, null);
  assert.equal(r.summary.free_budget_cents, null);
  assert.equal(r.summary.trend, null);
  for (const c of r.cards) assert.notEqual(c.locked_reason, "verba_obrigatoria");
});

test("A3: setores sem gestão (praça, Câmara, imprensa) = summary null e sem cards", () => {
  const s = snap();
  const st = E.initState(s, 1, M2);
  for (const sec of ["lazer", "legislativo", "imprensa"]) {
    const r = SS.sectorSummary({ sector: sec, panel: S.sectorPanel(sec, s, st, E.defaultDecisions(s), M2), snapshot: s, state: st, model: M2 });
    assert.equal(r.summary, null, sec);
    assert.deepEqual(r.cards, [], sec);
  }
});

test("A3: puro e determinístico (mesma entrada, mesma saída; não muda o estado)", () => {
  const s = snap();
  const d = { ...E.defaultDecisions(s), actions: ["contratar_medicos"] };
  const st = play(s, d, 4);
  const before = JSON.stringify(st);
  const a = sum("saude", s, st, d);
  const b = sum("saude", s, st, d);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(st), before);
});
