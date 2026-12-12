// Simulador 3D — fatia A6: todos os setores, nível 1–5 com histerese, conservação, alertas persistentes e bairros sintéticos.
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
const play = (s, decisions, months, { model = M2, seed = 7, from } = {}) => {
  let st = from || E.initState(s, seed, model);
  const end = st.month + months;
  while (st.month < end) {
    const d = typeof decisions === "function" ? decisions(st.month + 1) : decisions;
    const v = E.validateDecisions(d, s, st, model);
    assert.ok(!v.error, v.error);
    st = E.stepMonth(s, st, v.decisions, model);
  }
  return st;
};
const withActions = (s, actions) => ({ ...E.defaultDecisions(s), actions });

test("A6: cada setor de gestão tem 3+ ações válidas, com custo inteiro, atraso finito e dentro da competência", () => {
  const s = snap();
  const st = E.initState(s, 1, M2);
  for (const sec of S.MANAGED) {
    const acts = M2.ACTIONS.filter((a) => a.sector === sec);
    assert.ok(acts.length >= 3, `${sec}: ${acts.length} ações`);
    const p = S.sectorPanel(sec, s, st, E.defaultDecisions(s), M2);
    for (const a of p.actions) {
      assert.ok(Number.isInteger(a.cost_initial_cents) && Number.isInteger(a.cost_recurring_cents), a.key);
      assert.ok(Number.isFinite(a.lag_months), a.key);
      assert.ok(a.effects.length > 0, `${a.key} sem efeito`);
    }
    for (const a of acts) assert.equal(a.building, S.BUILDING_OF[sec]);
  }
  const all = M2.ACTIONS.map((a) => a.key);
  assert.equal(new Set(all).size, all.length, "chave de ação repetida");
  assert.ok(!E.validateDecisions(withActions(s, all), s, st, M2).error);
});

test("A6: todos os prédios têm entrada; painel para cada setor aberto; os de depois ficam fechados", () => {
  const s = snap();
  const st = E.initState(s, 1, M2);
  const city = S.cityBuildings(s, st, E.defaultDecisions(s), M2);
  assert.deepEqual(city.map((b) => b.id), S.BUILDINGS.map((b) => b.id));
  for (const b of city.filter((x) => S.MANAGED.includes(x.sector))) {
    assert.ok(b.level === null || (b.level >= 1 && b.level <= 5), b.id);
    assert.ok(["ok", "atencao", "saturado", "sem_dados"].includes(b.status), `${b.id}: ${b.status}`);
  }
  for (const sec of S.READY) assert.ok(S.sectorPanel(sec, s, st, E.defaultDecisions(s), M2), sec);
  for (const sec of Object.keys(S.LATER)) assert.equal(S.sectorPanel(sec, s, st, E.defaultDecisions(s), M2), null);
  const leg = S.sectorPanel("legislativo", s, st, E.defaultDecisions(s), M2);
  assert.equal(leg.context.kind, "propostas");
  // Transporte não tem indicador oficial: o nível vem só da conservação (estimada).
  const tr = S.sectorPanel("transporte", s, st, E.defaultDecisions(s), M2);
  assert.equal(tr.conservation.origin, "estimado");
  assert.ok(tr.level >= 1);
});

test("A6: cortes do nível e histerese (não pisca perto do corte)", () => {
  const L = M2.LEVELS;
  assert.deepEqual([0, 0.19, 0.2, 0.39, 0.4, 0.6, 0.8, 1].map((q) => S.levelFor(q, null, L)), [1, 1, 2, 2, 3, 4, 5, 5]);
  assert.equal(S.levelFor(0.41, 2, L), 2, "subir exige passar a histerese");
  assert.equal(S.levelFor(0.44, 2, L), 3);
  assert.equal(S.levelFor(0.37, 3, L), 3, "descer também");
  assert.equal(S.levelFor(0.35, 3, L), 2);
  assert.equal(S.levelFor(0.95, 1, L), 5, "salto grande atravessa vários níveis");
  assert.equal(S.levelFor(null, 3, L), null);
  // Oscilando em volta do corte, o nível não alterna.
  let lv = 3;
  const seen = new Set();
  for (const q of [0.41, 0.39, 0.42, 0.38, 0.41, 0.37]) { lv = S.levelFor(q, lv, L); seen.add(lv); }
  assert.deepEqual([...seen], [3]);
});

test("A6: o nível só muda no fim do mês (depois dos resultados) e ler não mexe nele", () => {
  const s = snap();
  const st = play(s, E.defaultDecisions(s), 3);
  const before = JSON.stringify(st.levels);
  // Ler com outra decisão (ainda não votada) não muda o nível gravado.
  const d = withActions(s, ["tapa_buraco", "manutencao_predios"]);
  S.cityBuildings(s, st, d, M2);
  assert.equal(JSON.stringify(st.levels), before);
  const city = S.cityBuildings(s, st, d, M2);
  assert.equal(city.find((b) => b.id === "transporte").level, st.levels.transporte.level);
});

test("A6: sem manutenção o prédio degrada e alerta; com manutenção recupera e o alerta resolve sozinho", () => {
  const s = snap();
  const C = M2.CONSERVATION;
  const st0 = E.initState(s, 3, M2);
  const start = st0.conservation.transporte;
  const months = Math.ceil((start - C.critical) / C.decay) + 2;
  const bad = play(s, E.defaultDecisions(s), months, { seed: 3 });
  assert.ok(bad.conservation.transporte < C.critical);
  const tb = () => S.cityBuildings(s, bad, E.defaultDecisions(s), M2).find((b) => b.id === "transporte");
  assert.ok(tb().alerts.some((a) => a.id === "transporte.deteriorado" && a.severity === "critico"));
  assert.equal(tb().status, "atencao");
  const lvBad = bad.levels.transporte.level;
  const good = play(s, withActions(s, ["tapa_buraco", "semaforos"]), 30, { from: bad });
  assert.ok(good.conservation.transporte > C.low, `conservação ${good.conservation.transporte}`);
  const tg = S.cityBuildings(s, good, withActions(s, ["tapa_buraco", "semaforos"]), M2).find((b) => b.id === "transporte");
  assert.ok(!tg.alerts.some((a) => a.id.startsWith("transporte.deteriorado") || a.id.startsWith("transporte.conservacao")));
  assert.ok(good.levels.transporte.level > lvBad);
  assert.ok(!Object.keys(good.alertSince).some((k) => k.startsWith("transporte:transporte.deteriorado")));
});

test("A6: alerta aberto guarda desde quando (deduplicado por id, não reabre a cada mês)", () => {
  const s = snap();
  const C = M2.CONSERVATION;
  const st0 = E.initState(s, 3, M2);
  const toLow = Math.ceil((st0.conservation.rural - C.low) / C.decay) + 1;
  const a = play(s, E.defaultDecisions(s), toLow, { seed: 3 });
  const k = "rural:rural.conservacao_baixa";
  assert.ok(k in a.alertSince, Object.keys(a.alertSince).join(","));
  const since = a.alertSince[k];
  const b = play(s, E.defaultDecisions(s), 3, { from: a });
  assert.equal(b.alertSince[k], since);
  const view = S.cityBuildings(s, b, E.defaultDecisions(s), M2).find((x) => x.id === "rural").alerts;
  assert.equal(view.filter((x) => x.id === "rural.conservacao_baixa").length, 1);
  assert.equal(view.find((x) => x.id === "rural.conservacao_baixa").since_month, since);
});

test("A6: melhorar o hospital não eleva a escola artificialmente", () => {
  const s = snap();
  const none = play(s, E.defaultDecisions(s), 24, { seed: 9 });
  const hosp = play(s, withActions(s, ["contratar_medicos", "abastecimento", "manutencao"]), 24, { seed: 9 });
  assert.ok(S.sectorQuality("saude", s, hosp, M2) > S.sectorQuality("saude", s, none, M2));
  assert.equal(S.sectorQuality("educacao", s, hosp, M2), S.sectorQuality("educacao", s, none, M2));
  assert.equal(hosp.levels.escola.level, none.levels.escola.level);
});

test("A6: ação da escola mexe na escola (atraso respeitado) e custa no caixa", () => {
  const s = snap();
  const none = play(s, E.defaultDecisions(s), 24, { seed: 5 });
  const edu = play(s, withActions(s, ["reforco_escolar", "formacao_professores"]), 24, { seed: 5 });
  assert.ok(edu.values["edu.ideb_ai"] > none.values["edu.ideb_ai"]);
  assert.ok(edu.cashCents < none.cashCents);
  const early = play(s, withActions(s, ["formacao_professores"]), 6, { seed: 5 });
  const early0 = play(s, E.defaultDecisions(s), 6, { seed: 5 });
  assert.equal(early.values["edu.ideb_ai"], early0.values["edu.ideb_ai"], "nada antes do atraso de 12 meses");
});

test("A6: bairros sintéticos somam a população e reconciliam a média de cada indicador com a cidade", () => {
  for (const pop of [8000, 100000, 600000]) {
    const s = snap();
    s.pop = pop;
    const st = play(s, E.defaultDecisions(s), 5, { seed: 11 });
    const nb = S.neighborhoods(s, st, M2);
    const n = nb.items.length;
    assert.ok(n >= M2.NEIGHBORHOODS.min && n <= M2.NEIGHBORHOODS.max);
    assert.equal(nb.items.reduce((a, b) => a + b.pop, 0), pop);
    for (const [k, r] of Object.entries(nb.reconciliation.metrics)) {
      if (r == null) { assert.ok(nb.items.every((it) => it.values[k] === null), k); continue; }
      const wm = nb.items.reduce((a, it) => a + it.values[k] * it.pop, 0) / pop;
      assert.ok(Math.abs(wm - st.values[k]) < 1e-3, `${k}: ${wm} × ${st.values[k]}`);
      assert.ok(nb.items.every((it) => it.values[k] >= 0 && it.values[k] <= 100), k);
    }
    assert.ok(nb.items.every((it) => /^Bairro \d+$/.test(it.label)), "nome fictício, sem lugar real");
    assert.deepEqual(S.neighborhoods(s, st, M2), nb, "determinístico");
  }
  // Pobreza sem dado na fixture: cinza nos bairros também.
  const s = snap();
  const p = S.sectorPanel("habitacao", s, E.initState(s, 1, M2), E.defaultDecisions(s), M2);
  assert.equal(p.neighborhoods.reconciliation.metrics["ass.pobreza"], null);
});

test("A6: verba do setor aponta o envelope e quem divide com ele; corte forte vira aviso", () => {
  const s = snap();
  const st = E.initState(s, 1, M2);
  const ind = S.sectorPanel("industria", s, st, E.defaultDecisions(s), M2);
  assert.equal(ind.budget.envelope, "economia");
  assert.deepEqual(ind.budget.shared_with.sort(), ["comercio", "rural"]);
  const cut = { ...E.defaultDecisions(s) };
  cut.shares = { ...cut.shares, seguranca: s.base.seguranca.share * 0.5 };
  const seg = S.sectorPanel("seguranca", s, st, cut, M2);
  assert.ok(seg.alerts.some((a) => a.id === "seguranca.verba_cortada"));
});

test("A6: sessões do 2027.1 não ganham estado novo (motor intacto), só a exibição", () => {
  const s = snap({}, M1);
  const st = play(s, E.defaultDecisions(s), 4, { model: M1 });
  assert.equal(st.conservation, undefined);
  assert.equal(st.levels, undefined);
  const city = S.cityBuildings(s, st, E.defaultDecisions(s), M1);
  assert.equal(city.length, 15);
  assert.equal(city.find((b) => b.id === "transporte").status, "sem_dados");
  assert.ok(city.find((b) => b.id === "escola").level >= 1);
});
