// Simulador RPG — fatia A6: proposta de lei para a interface (efeitos, chance de aprovação, resultado com motivo).
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const L = require("../../src/politics/simulator/legislative");
const U = require("../../src/politics/simulator/proposalUi");
const Rules = require("../../src/politics/simulator/rules");
const { fakeStatus } = require("../helpers/simFixture");

const M2 = Rules.modelFor("2027.2");
const snap = () => {
  const s = E.snapshotFromStatus(fakeStatus({ hospital: true }), M2);
  assert.ok(!s.error, s.error);
  return s;
};
const start = (s) => ({ state: E.initState(s, 7, M2), current: E.defaultDecisions(s) });
const norm = (kind, sector, changes) => {
  const r = L.normalizeChanges(kind, sector, changes, M2);
  assert.ok(!r.error, r.error);
  return r.changes;
};
const P = (id, kind, sector, changes, extra = {}) => ({ id, code: `${kind}-${id}`, kind, sector, status: "submitted", changes: norm(kind, sector, changes), ...extra });

test("A6: efeitos resumidos — nota do setor, população e tesouro, todos projeção, com tom", () => {
  const s = snap();
  const { state, current } = start(s);
  const e = U.effectsOf(s, state, current, norm("pl", "saude", { actions: ["contratar_medicos"] }), "saude", M2);
  assert.ok(e && e.months >= 1 && e.months <= 12);
  assert.ok(e.effects.length >= 2 && e.effects.length <= 6, JSON.stringify(e.effects));
  for (const x of e.effects) {
    assert.equal(x.projecao, true);
    assert.ok(["bom", "ruim"].includes(x.tone));
    assert.ok(Number.isFinite(x.delta) && x.delta !== 0);
  }
  const nota = e.effects.find((x) => x.metric === "nota");
  assert.ok(nota && nota.sector === "saude" && nota.delta > 0 && nota.tone === "bom", JSON.stringify(e.effects));
  const tes = e.effects.find((x) => x.metric === "tesouro");
  assert.ok(tes && tes.unit === "cents" && tes.delta < 0 && tes.tone === "ruim"); // contratar custa
  // indicador "quanto menor melhor" caindo = bom
  for (const x of e.effects.filter((y) => s.indicators[y.metric])) {
    const dir = s.indicators[x.metric].direction === "lower" ? -1 : 1;
    assert.equal(x.tone, dir * x.delta > 0 ? "bom" : "ruim", x.metric);
  }
  // determinístico
  assert.deepEqual(U.effectsOf(s, state, current, norm("pl", "saude", { actions: ["contratar_medicos"] }), "saude", M2), e);
  // não mexe na entrada
  assert.deepEqual(current.actions || [], []);
});

test("A6: chance — portão duro = mínimo, emenda aceita = máximo, ato e votada = null", () => {
  const s = snap();
  const { state, current } = start(s);
  const piso = P(1, "orcamento", "saude", { shares: { saude: 5, obras: s.base.obras.share + s.base.saude.share - 5 } });
  assert.equal(U.approvalChance(s, state, current, piso, [], { model: M2 }), U.CHANCE_MIN);
  const ok = P(2, "pl", "saude", { actions: ["contratar_medicos"] });
  const c = U.approvalChance(s, state, current, ok, [], { model: M2 });
  assert.ok(c > 0.5 && c <= U.CHANCE_MAX, String(c));
  assert.equal(U.approvalChance(s, state, current, { ...ok, status: "accepted" }, [], { model: M2 }), U.CHANCE_MAX);
  assert.equal(U.approvalChance(s, state, current, { ...ok, kind: "ato" }, [], { model: M2 }), null);
  assert.equal(U.approvalChance(s, state, current, { ...ok, status: "rejected" }, [], { model: M2 }), null);
  // a fila conta: a da frente gasta o caixa
  state.cashCents = -600_000_000;
  const a = P(3, "pl", "saude", { actions: ["ampliar_leitos"] });
  const b = P(4, "pl", "educacao", { programs: ["creche_mutirao"] });
  assert.ok(U.approvalChance(s, state, current, b, [], { model: M2 }) > U.CHANCE_MIN);
  assert.equal(U.approvalChance(s, state, current, b, [a], { model: M2 }), U.CHANCE_MIN);
});

// Teste de CALIBRAÇÃO (o PLANO exige: a chance só sai se acertar). Propostas
// variadas em meses variados; entre o cálculo e a votação a governabilidade
// anda até ±4 pontos (eventos e dilemas do dia). Mede acerto e Brier contra o
// resultado da votação de verdade.
test("A6: calibração da chance de aprovação contra a votação real", () => {
  const s = snap();
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const actions = M2.ACTIONS;
  const samples = [];
  let { state, current } = start(s);
  for (let i = 0; i < 90; i++) {
    if (i % 15 === 0 && i) {
      const v = E.validateDecisions(current, s, state, M2);
      for (let k = 0; k < 2; k++) state = E.stepMonth(s, state, v.decisions, M2);
    }
    const t = rnd();
    let p;
    if (t < 0.45) {
      const a = pick(actions);
      const more = rnd() < 0.4 ? actions.filter((x) => x.sector === a.sector && x.key !== a.key) : [];
      p = P(i, "pl", a.sector, { actions: [a.key, ...(more.length ? [pick(more).key] : [])] });
    } else if (t < 0.7) {
      p = P(i, "pl", "administracao", { taxDelta: Math.round(rnd() * 24) - 12 || 1 });
    } else {
      const env = pick(["saude", "educacao", "saneamento", "seguranca", "transporte"]);
      const d = Math.round((rnd() * 8 - 2) * 100) / 100 || 1;
      const to = Math.max(0, Math.round((current.shares[env] + d) * 100) / 100);
      const obras = Math.max(0, Math.round((current.shares.obras - (to - current.shares[env])) * 100) / 100);
      const r = L.normalizeChanges("orcamento", env, { shares: { [env]: to, obras } }, M2);
      if (r.error) continue;
      p = { id: i, code: `o-${i}`, kind: "orcamento", sector: env, status: "submitted", changes: r.changes };
    }
    const recentMagnitude = Math.round(rnd() * 16);
    const chance = U.approvalChance(s, state, current, p, [], { recentMagnitude, model: M2 });
    // o dia anda: governabilidade ±4
    const st = JSON.parse(JSON.stringify(state));
    if (st.pop?.now?.governability != null) st.pop.now.governability = Math.min(100, Math.max(0, st.pop.now.governability + (rnd() * 8 - 4)));
    const r = L.vote(s, st, current, [{ ...p, accepted: false }], { recentMagnitude, model: M2 });
    samples.push({ chance, approved: r.results[0].result === "approved" ? 1 : 0 });
  }
  assert.ok(samples.length >= 70, String(samples.length));
  const n = samples.length;
  const rate = samples.reduce((a, x) => a + x.approved, 0) / n;
  assert.ok(rate > 0.15 && rate < 0.85, `amostra sem variedade: ${rate}`);
  const acc = samples.filter((x) => (x.chance >= 0.5 ? 1 : 0) === x.approved).length / n;
  const brier = samples.reduce((a, x) => a + (x.chance - x.approved) ** 2, 0) / n;
  const brierBase = samples.reduce((a, x) => a + (rate - x.approved) ** 2, 0) / n;
  assert.ok(acc >= 0.9, `acerto ${acc}`);
  assert.ok(brier <= 0.08 && brier < brierBase / 2, `Brier ${brier} (base ${brierBase})`);
  assert.equal(U.CHANCE_VALIDATED, true);
});

test("A6: resultado com motivo em 4 códigos", () => {
  const s = snap();
  const { state, current } = start(s);
  const one = (p, opts = {}) => {
    const r = L.vote(s, state, current, [p], { model: M2, ...opts });
    return U.resultOf({ opinion: r.results[0].opinion, voted_at: "2027-01-02T03:00:00.000Z" });
  };
  const ok = one(P(1, "pl", "saude", { actions: ["contratar_medicos"] }));
  assert.equal(ok.outcome, "aprovada");
  assert.equal(ok.reason, null);
  assert.equal(ok.route, "camara");
  const piso = one(P(2, "orcamento", "saude", { shares: { saude: 5, obras: s.base.obras.share + s.base.saude.share - 5 } }));
  assert.deepEqual([piso.outcome, piso.reason, piso.reason_key], ["rejeitada", "obrigatorias_comprometidas", "sim3dLeg_motivo_obrigatorias_comprometidas"]);
  assert.ok(piso.text_fallback && piso.detail);
  state.cashCents = -10_000_000_000;
  const caixa = one(P(3, "pl", "saude", { actions: ["ampliar_leitos"] }));
  assert.deepEqual([caixa.outcome, caixa.reason], ["rejeitada", "recursos_insuficientes"]);
  state.cashCents = 0;
  const big = one(P(4, "pl", "administracao", { taxDelta: 12 }), { recentMagnitude: 6 });
  assert.equal(big.outcome, "emendada");
  assert.ok(U.REASONS.includes(big.reason));
  // reasonOf direto: magnitude pior que o resto = alteração excessiva; apoio = baixo apoio
  const comp = (m, a) => ({ result: "rejected", gates: [{ code: "caixa", ok: true }], score: { components: [
    { key: "viabilidade", value: 60, weight: 0.35 }, { key: "magnitude", value: m, weight: 0.25 },
    { key: "coerencia", value: 100, weight: 0.2 }, { key: "apoio", value: a, weight: 0.2 }] } });
  assert.equal(U.reasonOf(comp(0, 60)), "alteracao_excessiva");
  assert.equal(U.reasonOf(comp(100, 0)), "baixo_apoio");
  assert.equal(U.reasonOf({ result: "rejected", gates: [{ code: "competencia", ok: false }] }), null);
  assert.equal(U.resultOf({ opinion: null }), null);
});

test("A6: proposalUi — aberta projeta; encerrada só traz resultado; prazo de implantação", () => {
  const s = snap();
  const { state, current } = start(s);
  const p = { ...P(1, "pl", "saude", { actions: ["contratar_medicos", "ampliar_leitos"] }), status: "generated", opinion: null, duration_months: null };
  const ctx = { snapshot: s, state, current, model: M2, ahead: [], recentMagnitude: 0 };
  const u = U.proposalUi(p, ctx);
  assert.ok(Array.isArray(u.effects) && u.effects.length);
  assert.ok(u.approval_chance > 0 && u.approval_chance <= 1);
  assert.equal(u.implementation_months, L.durationMonths(p.changes, M2));
  assert.equal(u.result, null);
  const r = L.vote(s, state, current, [p], { model: M2 });
  const done = U.proposalUi({ ...p, status: "executing", opinion: r.results[0].opinion, duration_months: 4 }, ctx);
  assert.equal(done.effects, null);
  assert.equal(done.approval_chance, null);
  assert.equal(done.implementation_months, 4);
  assert.equal(done.result.outcome, "aprovada");
});
