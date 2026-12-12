// Simulador 3D — fatia A3: hospital piloto (setor saúde), ações, ledger em centavos e prévia sem commit.
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const S = require("../../src/politics/simulator/sectors");
const Rules = require("../../src/politics/simulator/rules");
const { fakeStatus } = require("../helpers/simFixture");

const M1 = Rules.modelFor("2027.1");
const M2 = Rules.modelFor("2027.2");

const snap = (over, model = M2) => {
  const s = E.snapshotFromStatus(fakeStatus(over), model);
  assert.ok(!s.error, s.error);
  return s;
};
/** Joga `months` meses com um plano fixo e devolve o estado. */
const play = (s, decisions, months, model = M2, seed = 7) => {
  let st = E.initState(s, seed, model);
  for (let m = 1; m <= months; m++) {
    const v = E.validateDecisions(typeof decisions === "function" ? decisions(m) : decisions, s, st, model);
    assert.ok(!v.error, v.error);
    st = E.stepMonth(s, st, v.decisions, model);
  }
  return st;
};

test("A3: o 2027.1 continua reproduzível (mesmo selo de antes da fatia)", () => {
  const s = E.snapshotFromStatus(fakeStatus(), M1);
  const golden = {
    1: "5b6bf807418715c1d75ac0e49bd78016bb58cd0120a15e953f21161551f90fcd",
    42: "643277aefc60ebb9b6edbbb0e2db881bf9eb16049557db2390b6737d2ed8ce7b",
    777: "dcb44e0650770f33713f5431a581c3f26966b0da420d426fc86f562e9769c488",
  };
  for (const [seed, hash] of Object.entries(golden)) {
    const r = E.simulate(s, { seed: Number(seed), model: M1, plan: (st) => ({
      shares: { educacao: 28, saude: 24, obras: 9 }, taxDelta: 3,
      programs: st.month > 5 ? ["saude_familia", "creche_mutirao"] : ["busca_ativa"],
    }) });
    assert.equal(r.result.auditHash, hash, `semente ${seed}`);
  }
  assert.equal(s.raw, undefined, "retrato do 2027.1 não ganha campos novos");
  assert.equal(E.initState(s, 1, M1).cashCents, undefined, "2027.1 não tem ledger");
});

test("A3: ação de setor não existe no 2027.1 e ação desconhecida é recusada no 2027.2", () => {
  const s1 = E.snapshotFromStatus(fakeStatus(), M1);
  assert.match(E.validateDecisions({ actions: ["abastecimento"] }, s1, E.initState(s1, 1, M1), M1).error, /modelo 2027\.1/);
  const s2 = snap({ hospital: true });
  const st = E.initState(s2, 1, M2);
  assert.match(E.validateDecisions({ actions: ["teleporte"] }, s2, st, M2).error, /desconhecida/);
  assert.deepEqual(E.validateDecisions({ actions: ["manutencao", "abastecimento", "manutencao"] }, s2, st, M2).decisions.actions,
    ["abastecimento", "manutencao"]);
});

test("A3: capacidade = leitos do CNES + APS; demanda = internações do SIH × permanência", () => {
  const s = snap({ hospital: true });
  assert.equal(s.raw["sau.internacoes_sus_n"], 6000);
  assert.equal(s.meta["sau.disponibilidade"].year, 2024);
  const st = E.initState(s, 1, M2);
  const h = S.healthSector(s, st, E.defaultDecisions(s), M2);
  assert.equal(h.capacity.beds, 200);
  assert.equal(h.capacity.aps_people, 70000);
  assert.equal(h.demand.admissions_origin, "oficial");
  assert.equal(h.demand.beds_needed, Math.round((6000 * 5) / 365));
  assert.ok(Math.abs(h.demand.occupancy - (6000 * 5) / 365 / 200) < 0.001);
  assert.equal(h.status, "atencao", "atenção básica amarela");
  assert.ok(h.level >= 1 && h.level <= 5);
  const disp = h.metrics.find((m) => m.key === "sau.disponibilidade");
  assert.equal(disp.origin, "oficial");
  assert.equal(disp.period, 2024);
  assert.equal(disp.source, "DATASUS — CNES");
  assert.equal(h.actions.length >= 4, true);
});

test("A3: sem dado de leitos fica cinza (nada de zero inventado) e a demanda sai estimada", () => {
  const s = snap();
  const h = S.healthSector(s, E.initState(s, 1, M2), E.defaultDecisions(s), M2);
  assert.equal(h.capacity.beds, null);
  assert.equal(h.demand.occupancy, null);
  assert.equal(h.demand.admissions_origin, "estimado");
  assert.equal(h.metrics.find((m) => m.key === "sau.disponibilidade").color, "gray");
  assert.ok(h.alerts.some((a) => a.id === "saude.sem_dado_leitos"));
});

test("A3: hospital lotado vira 'saturado' com alerta crítico estável", () => {
  const s = snap({ hospital: { internacoes: 20000 } });
  const st = E.initState(s, 1, M2);
  const buildings = S.cityBuildings(s, st, E.defaultDecisions(s), M2);
  assert.equal(buildings.length, 15);
  assert.deepEqual(buildings.map((b) => b.id), S.BUILDINGS.map((b) => b.id));
  const h = buildings.find((b) => b.id === "hospital");
  assert.equal(h.status, "saturado");
  assert.equal(h.alerts[0].id, "saude.leitos_lotados");
  assert.equal(h.alerts[0].severity, "critico");
  // A9: nenhum prédio em_breve; fiscalização e residência abriram (função de contexto), praça tem nível pela popularidade.
  const later = buildings.filter((b) => b.status === "em_breve").map((b) => b.id).sort();
  assert.deepEqual(later, []);
  assert.equal(buildings.find((b) => b.id === "fiscalizacao").status, "funcional");
  assert.equal(buildings.find((b) => b.id === "residencia").status, "funcional");
  assert.equal(buildings.find((b) => b.id === "legislativo").status, "funcional");
  assert.equal(buildings.find((b) => b.id === "imprensa").status, "funcional");
  assert.ok(["ok", "atencao"].includes(buildings.find((b) => b.id === "praca").status));
});

test("A3: cada ação tem custo em centavos (inteiro), atraso e efeito; 4+ no hospital", () => {
  const s = snap({ hospital: true });
  const acts = S.healthSector(s, E.initState(s, 1, M2), E.defaultDecisions(s), M2).actions;
  assert.ok(acts.length >= 4);
  for (const a of acts) {
    assert.ok(Number.isSafeInteger(a.cost_initial_cents) && Number.isSafeInteger(a.cost_recurring_cents), a.key);
    assert.ok(a.cost_recurring_cents > 0, a.key);
    assert.ok(a.lag_months >= 1, a.key);
    assert.ok(a.effects.length >= 1, a.key);
  }
  const amp = acts.find((a) => a.key === "ampliar_leitos");
  assert.equal(amp.cost_initial_cents, 80 * 100000 * 100);
  assert.equal(amp.requires_law, true);
});

test("A3: efeito chega com atraso (nada antes do lag, algo depois)", () => {
  const s = snap({ hospital: true });
  const base = { actions: [] };
  const on = { actions: ["contratar_medicos"] };
  // ligada no mês 1; atenção básica tem lag 2 → meses 1–3 iguais, depois sobe
  for (const m of [1, 2, 3]) {
    assert.equal(play(s, on, m).values["sau.atencao_basica"], play(s, base, m).values["sau.atencao_basica"], `mês ${m}`);
  }
  assert.ok(play(s, on, 8).values["sau.atencao_basica"] > play(s, base, 8).values["sau.atencao_basica"]);
});

test("A3: saturação — com o hospital lotado, a mesma ação rende menos", () => {
  const gain = (internacoes) => {
    const s = snap({ hospital: { internacoes } });
    const a = play(s, { actions: ["abastecimento"] }, 12).values["sau.internacoes_evitaveis"];
    const b = play(s, { actions: [] }, 12).values["sau.internacoes_evitaveis"];
    return b - a; // menor é melhor: ganho = quanto caiu
  };
  const livre = gain(6000);
  const lotado = gain(20000);
  assert.ok(livre > 0 && lotado > 0);
  assert.ok(lotado < livre * 0.8, `lotado ${lotado} × livre ${livre}`);
  const s = snap({ hospital: { internacoes: 20000 } });
  assert.ok(S.capacityFactor(s, E.initState(s, 1, M2), M2) < 1);
});

test("A3: saturação — leito novo rende menos perto do teto físico", () => {
  const gain = (dispo) => {
    const s = snap({ hospital: { dispo } });
    return play(s, { actions: ["ampliar_leitos"] }, 36).values["sau.disponibilidade"]
      - play(s, { actions: [] }, 36).values["sau.disponibilidade"];
  };
  assert.ok(gain(5.5) < gain(2) * 0.6);
  const s = snap({ hospital: { dispo: 5.5 } });
  assert.ok(play(s, { actions: ["ampliar_leitos"] }, 48).values["sau.disponibilidade"] <= 6);
});

test("A3: ledger — caixa anda exatamente pela soma dos lançamentos, sem dupla contagem", () => {
  const s = snap({ hospital: true });
  const plan = (m) => ({ shares: { saude: 26, obras: 9 }, taxDelta: 2,
    programs: m > 3 ? ["saude_familia"] : [], actions: m > 2 ? ["ampliar_leitos", "abastecimento"] : ["manutencao"] });
  let st = E.initState(s, 99, M2);
  let cash = 0;
  for (let m = 1; m <= 48; m++) {
    const v = E.validateDecisions(plan(m), s, st, M2);
    const before = st.cashCents;
    st = E.stepMonth(s, st, v.decisions, M2);
    const month = st.ledger[st.ledger.length - 1];
    let d = 0;
    for (const e of month.entries) {
      assert.ok(Number.isSafeInteger(e.cents) && e.cents > 0);
      assert.ok((e.to === "caixa") !== (e.from === "caixa"), "todo lançamento passa pelo caixa uma vez");
      d += e.to === "caixa" ? e.cents : -e.cents;
    }
    assert.equal(st.cashCents - before, d, `mês ${m}`);
    // o fluxo do mês bate com o resultado do motor (diferença só de arredondamento por lançamento)
    const { rec, spend } = st.cash12[st.cash12.length - 1];
    assert.ok(Math.abs(d - Math.round((rec - spend) * 100)) <= month.entries.length, `mês ${m}`);
    cash += d;
  }
  assert.equal(st.cashCents, cash);
  assert.ok(st.ledger.length === 12);
  let net = 0;
  for (const [acc, c] of Object.entries(st.ledgerTotals)) net += acc.startsWith("receita.") ? c : -c;
  assert.equal(net, st.cashCents, "totais por conta conciliam com o caixa");
  assert.ok(st.ledgerTotals["acao.ampliar_leitos"] > 0 && st.ledgerTotals["programa.saude_familia"] > 0);
  assert.ok(!Object.keys(st.ledgerTotals).some((k) => k.includes("pib")), "PIB nunca vira caixa");
});

test("A3: prévia não muda o estado, é determinística e mostra o custo no caixa", () => {
  const s = snap({ hospital: true });
  const st = play(s, { actions: [] }, 5);
  const frozen = JSON.stringify(st);
  const cur = E.validateDecisions({ actions: [] }, s, st, M2).decisions;
  const p = E.project(s, st, cur, { actions: ["ampliar_leitos"] }, { months: 12, model: M2 });
  assert.equal(JSON.stringify(st), frozen, "estado intacto");
  assert.deepEqual(E.project(s, st, cur, { actions: ["ampliar_leitos"] }, { months: 12, model: M2 }), p);
  assert.equal(p.month_from, 5);
  assert.equal(p.month_to, 17);
  assert.ok(p.treasury_after_cents < p.treasury_baseline_cents, "a obra sai do caixa");
  const zero = E.project(s, st, cur, {}, { months: 12, model: M2 });
  assert.ok(zero.deltas.every((d) => d.delta === 0));
  assert.equal(zero.treasury_after_cents, zero.treasury_baseline_cents);
});

test("A3: prévia aponta piso e ação fora do modelo; erro estrutural é erro", () => {
  const s = snap({ hospital: true });
  const st = E.initState(s, 3, M2);
  const cur = E.defaultDecisions(s);
  const p = E.project(s, st, cur, { shares: { saude: 10 } }, { months: 6, model: M2 });
  assert.ok(p.violations.some((v) => v.code === "piso_saude" && v.severity === "bloqueia"));
  assert.match(E.project(s, st, cur, { shares: { lua: 3 } }, { months: 6, model: M2 }).error, /desconhecido/);

  const s1 = E.snapshotFromStatus(fakeStatus(), M1);
  const p1 = E.project(s1, E.initState(s1, 3, M1), E.defaultDecisions(s1), { actions: ["abastecimento"], shares: { saude: 25 } }, { months: 6, model: M1 });
  assert.ok(p1.violations.some((v) => v.code === "acao_indisponivel_no_modelo"));
  assert.equal(p1.treasury_after_cents, null, "2027.1 sem ledger: caixa nulo, não zero");
  assert.ok(p1.deltas.some((d) => d.key === "sau.atencao_basica" && d.delta > 0), "envelope ainda projeta no 2027.1");
});
