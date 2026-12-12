// Simulador 3D — fatia A4: Legislativo (propostas, documento, portões, nota, emenda, reserva de caixa).
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const L = require("../../src/politics/simulator/legislative");
const Rules = require("../../src/politics/simulator/rules");
const { fakeStatus } = require("../helpers/simFixture");

const M1 = Rules.modelFor("2027.1");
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
const P = (id, kind, sector, changes, extra = {}) => ({ id, code: `${kind}-${id}`, kind, sector, changes: norm(kind, sector, changes), ...extra });

test("A4: classificação jurídica — orçamento, PL e ato; 2027.1 sem Legislativo", () => {
  assert.equal(L.normalizeChanges("pl", "saude", { actions: ["contratar_medicos"] }, M1).code, "legislativo_indisponivel_no_modelo");
  assert.equal(L.normalizeChanges("ato", "saude", { actions: ["contratar_medicos"] }, M2).code, "exige_lei");
  assert.equal(L.normalizeChanges("pl", "saude", { shares: { saude: 25 } }, M2).code, "tipo_errado");
  assert.equal(L.normalizeChanges("orcamento", "saude", { taxDelta: 2 }, M2).code, "tipo_errado");
  assert.ok(!L.normalizeChanges("ato", "saude", { actions: ["abastecimento"] }, M2).error);
  assert.match(L.normalizeChanges("pl", "educacao", { actions: ["contratar_medicos"] }, M2).error, /setor saude/);
  assert.match(L.normalizeChanges("pl", "saude", { ementa: "x" }, M2).error, /desconhecido/);
  assert.match(L.normalizeChanges("pl", "saude", { actions: ["a"], actions_off: ["a"] }, M2).error, /desconhecid|mesmo tempo/);
  assert.match(L.normalizeChanges("pl", "saude", {}, M2).error, /não muda nada/);
});

test("A4: documento por template, numerado, com selo SIMULAÇÃO e hash estável", () => {
  const s = snap();
  const { state, current } = start(s);
  const c = norm("pl", "saude", { actions: ["contratar_medicos", "abastecimento"] });
  const cost = L.costs(s, state, current, c, M2);
  assert.equal(cost.cost_initial_cents, 1 * s.pop * 100);
  assert.equal(cost.cost_monthly_cents, 3 * s.pop * 100);
  const meta = { code: "PL nº 1/2027-01", number: 1, seasonId: "2027-01", month: 0, municipio: { cod: s.cod, nome: s.nome, uf: s.uf } };
  const d1 = L.buildDocument("pl", "saude", c, cost, meta);
  const d2 = L.buildDocument("pl", "saude", c, cost, meta);
  assert.match(d1.selo, /SIMULAÇÃO/);
  assert.equal(d1.codigo, "PL nº 1/2027-01");
  assert.ok(d1.artigos.length >= 3 && d1.ementa.length > 10);
  assert.equal(L.documentHash(d1), L.documentHash(d2));
  assert.notEqual(L.documentHash(d1), L.documentHash({ ...d1, ementa: `${d1.ementa} adulterado` }));
});

test("A4: máquina de estados — transição inválida lança; ato pula a Câmara", () => {
  const p = { kind: "pl", status: "generated", trail: [] };
  const sub = L.transition(p, "submitted", { month: 1 });
  assert.equal(sub.status, "submitted");
  assert.equal(sub.trail.length, 1);
  assert.throws(() => L.transition(p, "approved"), /Transição inválida/);
  assert.throws(() => L.transition({ ...sub, status: "frozen" }, "cancelled"), /Transição inválida/); // depois do congelamento não retira
  assert.equal(L.transition({ kind: "ato", status: "generated" }, "approved").status, "approved");
});

test("A4: saúde → PL aprovado, decisões só mudam pelo resultado da votação", () => {
  const s = snap();
  const { state, current } = start(s);
  const r = L.vote(s, state, current, [P(1, "pl", "saude", { actions: ["contratar_medicos"] })], { model: M2 });
  assert.equal(r.results[0].result, "approved", JSON.stringify(r.results[0].opinion.reasons));
  assert.deepEqual(r.decisions.actions, ["contratar_medicos"]);
  assert.deepEqual(current.actions || [], []); // a entrada não foi mexida
  assert.ok(r.results[0].opinion.gates.every((g) => g.ok));
  assert.ok(r.results[0].opinion.score.components.length === 4);
});

test("A4: proposta abaixo do piso de saúde é rejeitada pelo portão duro", () => {
  const s = snap();
  const { state, current } = start(s);
  const r = L.vote(s, state, current, [P(1, "orcamento", "saude", { shares: { saude: 5, obras: s.base.obras.share + s.base.saude.share - 5 } })], { model: M2 });
  assert.equal(r.results[0].result, "rejected");
  assert.ok(r.results[0].opinion.gates.some((g) => g.code === "piso_saude" && !g.ok));
  assert.equal(r.results[0].opinion.score, null); // nota branda nem roda
  assert.equal(r.decisions.shares.saude, current.shares.saude);
});

test("A4: duas propostas disputando a mesma verba não gastam em duplicidade", () => {
  const s = snap();
  const { state, current } = start(s);
  state.cashCents = -600_000_000; // caixa −R$ 6 mi; crédito 3% de R$ 500 mi = R$ 15 mi → R$ 9 mi livres
  const cap = L.capacity(s, state, M2);
  assert.equal(cap.available_cents, 900_000_000);
  const r = L.vote(s, state, current, [
    P(1, "pl", "saude", { actions: ["ampliar_leitos"] }), // R$ 8 mi
    P(2, "pl", "educacao", { programs: ["creche_mutirao"] }), // R$ 6 mi: cabia sozinha
  ], { model: M2 });
  assert.equal(r.results[0].result, "approved", JSON.stringify(r.results[0].opinion.reasons));
  assert.equal(r.results[1].result, "rejected");
  assert.ok(r.results[1].opinion.gates.some((g) => g.code === "caixa" && !g.ok && /comprometida/.test(g.message)));
  // sozinha, a 2ª passaria
  const alone = L.vote(s, state, current, [P(2, "pl", "educacao", { programs: ["creche_mutirao"] })], { model: M2 });
  assert.equal(alone.results[0].opinion.gates.find((g) => g.code === "caixa").ok, true);
  // a verba aprovada vira reserva (sai do disponível até ser paga)
  const v = E.validateDecisions(r.decisions, s, state, M2);
  const st1 = E.stepMonth(s, state, v.decisions, M2);
  assert.ok(L.reservedCents(s, st1, M2) > 0 && L.reservedCents(s, st1, M2) < 800_000_000);
});

test("A4: conflito no mesmo item dentro do lote — a segunda cai", () => {
  const s = snap();
  const { state, current } = start(s);
  const r = L.vote(s, state, current, [P(1, "pl", "administracao", { taxDelta: 1 }), P(2, "pl", "administracao", { taxDelta: -1 })], { model: M2 });
  assert.equal(r.results[1].result, "rejected");
  assert.ok(r.results[1].opinion.gates.some((g) => g.code === "conflito" && !g.ok));
});

test("A4: emenda — nota logo abaixo do limiar devolve metade, e só vale com aceite e nova validação", () => {
  const s = snap();
  const { state, current } = start(s);
  // Aumento grande de imposto: apoio cai, magnitude pesa.
  const p = P(1, "pl", "administracao", { taxDelta: 12 });
  const r = L.vote(s, state, current, [p], { recentMagnitude: 6, model: M2 });
  const x = r.results[0];
  assert.equal(x.result, "amended", JSON.stringify(x.opinion.score));
  assert.equal(x.amendment.taxDelta, 6);
  assert.equal(r.decisions.taxDelta, current.taxDelta); // sem aceite, nada entra
  const again = L.vote(s, state, current, [{ ...p, changes: x.amendment, accepted: true }], { model: M2 });
  assert.equal(again.results[0].result, "approved");
  assert.equal(again.decisions.taxDelta, 6);
  assert.equal(again.results[0].opinion.score, null); // aceite = só portões
});

test("A4: replay determinístico — mesmo lote, mesmo parecer (hash)", () => {
  const s = snap();
  const { state, current } = start(s);
  const batch = [P(1, "pl", "saude", { actions: ["contratar_medicos"] }), P(2, "orcamento", "saude", { shares: { saude: current.shares.saude + 2 } })];
  const a = L.vote(s, state, current, batch, { model: M2 });
  const b = L.vote(s, state, current, batch, { model: M2 });
  assert.deepEqual(a.results.map((x) => x.opinion.hash), b.results.map((x) => x.opinion.hash));
  assert.deepEqual(a.decisions, b.decisions);
});

test("A4: ato de rotina é autorizado na hora e ato sem caixa é negado", () => {
  const s = snap();
  const { state, current } = start(s);
  const ok = L.authorizeAct(s, state, current, norm("ato", "saude", { actions: ["gestao_leitos"] }), M2);
  assert.equal(ok.result, "approved");
  assert.equal(ok.opinion.route, "ato_rotina");
  assert.deepEqual(ok.decisions.actions, ["gestao_leitos"]);
  state.cashCents = -2_000_000_000;
  const no = L.authorizeAct(s, state, current, norm("ato", "saude", { actions: ["manutencao"] }), M2);
  assert.equal(no.result, "rejected");
  assert.deepEqual(no.decisions.actions || [], []);
});
