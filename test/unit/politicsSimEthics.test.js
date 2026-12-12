// Simulador 3D — fatia A9: patrimônio virtual, dilemas éticos abstratos e fiscalização.
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const S = require("../../src/politics/simulator/sectors");
const Eth = require("../../src/politics/simulator/ethics");
const Rules = require("../../src/politics/simulator/rules");
const { fakeStatus } = require("../helpers/simFixture");

const M1 = Rules.modelFor("2027.1");
const M2 = Rules.modelFor("2027.2");
const X = M2.ETHICS;

const snap = (model = M2) => {
  const s = E.snapshotFromStatus(fakeStatus({ hospital: true }), model);
  assert.ok(!s.error, s.error);
  return s;
};
const step = (s, st, model = M2) => E.stepMonth(s, st, E.validateDecisions({}, s, st, model).decisions, model);

test("calendário de dilemas: determinístico, dentro da temporada, com prazo antes do fim", () => {
  const a = Eth.schedule(123, 48, X);
  assert.deepEqual(a, Eth.schedule(123, 48, X));
  assert.notDeepEqual(a.map((x) => x.month), Eth.schedule(999, 48, X).map((x) => x.month));
  assert.ok(a.length >= 4 && a.length <= 7, `${a.length} dilemas`);
  for (const d of a) {
    assert.ok(d.month >= X.first && d.month + X.answerMonths <= 48);
    assert.ok(Eth.TEMPLATE_BY_KEY[d.template]);
  }
  assert.equal(new Set(a.map((d) => d.dkey)).size, a.length);
});

test("oferta: custo público = 3× benefício, chance transparente e crescente, com teto", () => {
  const o = Eth.offerFor({ template: "merenda", month: 6, receitaAnual: 3e8, seed: 1, dkey: "d0", priorAccepts: 0 }, X).offer;
  assert.equal(o.benefit_cents, 150_000_00);
  assert.equal(o.public_cost_cents, 3 * o.benefit_cents);
  assert.equal(o.detection.probability, 0.5);
  assert.equal(o.selo, "SIMULAÇÃO");
  assert.deepEqual(o.options.map((x) => x.key), ["recusar", "comunicar", "aceitar"]);
  const o2 = Eth.offerFor({ template: "merenda", month: 6, receitaAnual: 3e8, seed: 1, dkey: "d0", priorAccepts: 2 }, X).offer;
  assert.equal(o2.detection.probability, 0.8);
  const o9 = Eth.offerFor({ template: "merenda", month: 6, receitaAnual: 3e8, seed: 1, dkey: "d0", priorAccepts: 9 }, X).offer;
  assert.equal(o9.detection.probability, X.detectMax);
  // cidade pequena e grande ficam entre o mínimo e o máximo
  assert.equal(Eth.offerFor({ template: "merenda", month: 6, receitaAnual: 1e6, seed: 1, dkey: "d0" }, X).offer.benefit_cents, X.benefitMin * 100);
  assert.equal(Eth.offerFor({ template: "merenda", month: 6, receitaAnual: 1e12, seed: 1, dkey: "d0" }, X).offer.benefit_cents, X.benefitMax * 100);
  // o texto é abstrato: sem método real (nada de lavagem, fachada, ocultação)
  for (const t of Eth.TEMPLATES) assert.doesNotMatch(`${t.title} ${t.text}`, /lavage|fachada|laranja|propina|ocult|offshore|caixa dois/i);
});

test("auditoria: sorteio da semente, prazo dentro da temporada", () => {
  const o = Eth.offerFor({ template: "obra_viaria", month: 40, receitaAnual: 3e8, seed: 5, dkey: "d4" }, X).offer;
  const p = Eth.auditPlan({ seed: 5, dkey: "d4", offer: o, month: 44, months: 48 });
  assert.deepEqual(p, Eth.auditPlan({ seed: 5, dkey: "d4", offer: o, month: 44, months: 48 }));
  assert.ok(p.auditMonth <= 48);
  let hits = 0;
  for (let i = 0; i < 400; i++) if (Eth.auditPlan({ seed: i, dkey: "d0", offer: o, month: 6, months: 48 }).detected) hits++;
  assert.ok(hits > 150 && hits < 250, `${hits}/400 com chance 0,5`);
});

test("escolhas: recusar preserva a verba; comunicar = elogio; aceitar = irregular + prejuízo + registro", () => {
  const offer = Eth.offerFor({ template: "fornecedor_saude", month: 6, receitaAnual: 3e8, seed: 1, dkey: "d0" }, X).offer;
  const d = { offer };
  const r = Eth.choose(d, "recusar", X);
  assert.equal(r.public_cost_cents, 0);
  assert.equal(r.wallet, null);
  assert.equal(r.accountability, false);
  const c = Eth.choose(d, "comunicar", X);
  assert.equal(c.public_cost_cents, 0);
  assert.equal(c.event.kind, "elogio");
  assert.ok(c.event.impulse.trust > 0);
  const a = Eth.choose(d, "aceitar", X);
  assert.equal(a.wallet.class, "irregular");
  assert.equal(a.wallet.cents, offer.benefit_cents);
  assert.equal(a.public_cost_cents, offer.public_cost_cents);
  assert.equal(a.conservation.building, "hospital");
  assert.ok(a.conservation.pts < 0);
  assert.equal(a.accountability, true);
});

test("sanções: restitui o irregular, multa até zerar o legítimo, resto pendente, inelegível", () => {
  const sc = Eth.sanctions({ benefit_cents: 1_000_000 }, 200_000, X);
  assert.equal(sc.restitution_cents, 1_000_000);
  assert.equal(sc.fine_cents, 500_000);
  assert.equal(sc.fine_paid_cents, 200_000);
  assert.equal(sc.fine_pending_cents, 300_000);
  assert.equal(sc.ineligible_seasons, 1);
  assert.equal(sc.event.kind, "crise");
  assert.equal(Eth.sanctions({ benefit_cents: 1_000_000 }, 0, X).fine_paid_cents, 0);
});

test("prejuízo do dilema sai do caixa da cidade exatamente uma vez (ledger etica.prejuizo)", () => {
  const s = snap();
  const base = E.initState(s, 7, M2);
  assert.deepEqual(base.ethics, { due: [] });
  const withDue = JSON.parse(JSON.stringify(base));
  withDue.ethics.due.push({ key: "dilema:1", cents: 12_345_67 });
  const a = step(s, base);
  const b = step(s, withDue);
  assert.equal(a.cashCents - b.cashCents, 12_345_67);
  assert.deepEqual(b.ethics.due, []);
  assert.equal(b.ledgerTotals["etica.prejuizo"], 12_345_67);
  assert.equal(a.ledgerTotals["etica.prejuizo"], undefined);
  // no mês seguinte não cobra de novo
  assert.equal(step(s, a).cashCents - step(s, b).cashCents, 12_345_67);
  // o 2027.1 não tem ética
  assert.equal(E.initState(snap(M1), 7, M1).ethics, undefined);
});

test("bens cosméticos e carteira não entram na nota; residência e fiscalização abertas no 2027.2", () => {
  const s = snap();
  const st = E.initState(s, 7, M2);
  const r = E.scoreState(s, st, M2);
  assert.equal(JSON.stringify(r).includes("wallet"), false);
  assert.ok(S.READY.includes("fiscalizacao") && S.READY.includes("patrimonio"));
  const b2 = S.cityBuildings(s, st, E.validateDecisions({}, s, st, M2).decisions, M2);
  assert.equal(b2.find((b) => b.id === "fiscalizacao").status, "funcional");
  assert.equal(b2.find((b) => b.id === "residencia").status, "funcional");
  assert.equal(b2.some((b) => b.status === "em_breve"), false);
  const s1 = snap(M1);
  const st1 = E.initState(s1, 7, M1);
  const b1 = S.cityBuildings(s1, st1, E.validateDecisions({}, s1, st1, M1).decisions, M1);
  assert.equal(b1.find((b) => b.id === "fiscalizacao").status, "sem_dados");
  assert.equal(b1.find((b) => b.id === "residencia").status, "sem_dados");
  assert.equal(Eth.residenceLevel(0), 1);
  assert.equal(Eth.residenceLevel(8), 5);
  assert.deepEqual(Eth.balances([{ class: "legitimo", cents: "100" }, { class: "irregular", cents: "50" }, { class: "legitimo", cents: "-30" }]),
    { legitimo_cents: 70, irregular_cents: 50 });
});
