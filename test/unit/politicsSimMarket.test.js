// test/unit/politicsSimMarket.test.js — Simulador 3D, fatia A7: mercado de empresas (motor puro).
const test = require("node:test");
const assert = require("node:assert");
const Market = require("../../src/politics/simulator/market");
const M2 = require("../../src/politics/simulator/model-2027-2");
const E = require("../../src/politics/simulator/engine");
const Legis = require("../../src/politics/simulator/legislative");
const { fakeStatus } = require("../helpers/simFixture");

const MK = M2.MARKET;
const NONE = { infra_cents: 0, training_monthly_cents: 0, iss_cut_pts: 0, iptu_years: 0, land: false, local_hiring_pct: 0 };

function city(over = {}) {
  const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true, ...over }), M2);
  const state = E.initState(snapshot, 7, M2);
  return { snapshot, state };
}
const project = (type, season = "2027-01") => Market.seasonProjects(season, 31, MK).find((p) => p.type === type);
const evalOf = (c, spec, offer, invited = false) =>
  Market.evaluate(spec, Market.cityFactors(c.snapshot, c.state, spec, offer), offer, { invited, market: MK });

test("catálogo: 60 empresas fictícias, 5 por setor nos 12 setores, nomes únicos e estáveis", () => {
  assert.strictEqual(Market.CATALOG.length, 60);
  assert.strictEqual(Market.SECTORS.length, 12);
  for (const s of Market.SECTORS) assert.strictEqual(Market.CATALOG.filter((c) => c.sector === s).length, 5);
  assert.strictEqual(new Set(Market.CATALOG.map((c) => c.name)).size, 60);
  assert.ok(Market.CATALOG.every((c) => c.selo === "ficticia"));
  assert.deepStrictEqual(Market.buildCatalog(), Market.CATALOG, "mesma semente = mesmo catálogo");
  for (const s of Market.SECTORS) assert.ok(Market.TYPES.filter((t) => t.sector === s).length >= 2, `2 tipos em ${s}`);
});

test("projetos da temporada: 24, janelas dentro do mês (28 a 31 dias), determinísticos por temporada", () => {
  for (const days of [28, 29, 30, 31]) {
    const ps = Market.seasonProjects("2027-02", days, MK);
    assert.strictEqual(ps.length, 24);
    for (const p of ps) {
      assert.ok(p.open_day >= 1 && p.close_day > p.open_day && p.close_day <= days, `${p.type} ${p.open_day}-${p.close_day}/${days}`);
      assert.ok(p.slots >= 1 && p.slots <= 6);
      assert.ok(Number.isInteger(p.spec.capex_cents) && p.spec.capex_cents > 0);
    }
  }
  assert.deepStrictEqual(Market.seasonProjects("2027-01", 31, MK), Market.seasonProjects("2027-01", 31, MK));
  assert.notDeepStrictEqual(Market.seasonProjects("2027-01", 31, MK).map((p) => p.spec.capex_cents),
    Market.seasonProjects("2027-03", 31, MK).map((p) => p.spec.capex_cents));
});

test("data center e montadora têm critérios e pesos distintos", () => {
  const dc = project("dc_hiperescala").spec.criteria;
  const car = project("montadora").spec.criteria;
  const f = (c) => c.eliminatory.map((x) => x.factor).sort().join(",");
  assert.notStrictEqual(f(dc), f(car));
  assert.ok(dc.eliminatory.some((x) => x.factor === "energia") && dc.eliminatory.some((x) => x.factor === "agua"));
  assert.ok(car.eliminatory.some((x) => x.factor === "logistica") && car.eliminatory.some((x) => x.factor === "qualificacao"));
  assert.ok(dc.weights.energia > (car.weights.energia || 0));
  assert.ok(car.weights.logistica > (dc.weights.logistica || 0));
  // A mesma cidade: o data center cai num mínimo, a montadora não (com terreno).
  const c = city({ agua: 95 });
  assert.ok(evalOf(c, project("dc_hiperescala").spec, NONE).eliminated.some((e) => e.factor === "energia"));
  assert.strictEqual(evalOf(c, project("montadora").spec, { ...NONE, land: true }).eliminated.length, 0);
});

test("oferta: tributo estadual fora da competência, ISS abaixo de 2% e excessos são ilegais", () => {
  const spec = project("autopecas").spec;
  assert.strictEqual(Market.validateOffer({ icms_cut_pts: 2 }, spec, MK).code, "fora_da_competencia");
  assert.strictEqual(Market.validateOffer({ iss_cut_pts: 4 }, spec, MK).code, "condicao_ilegal");
  assert.strictEqual(Market.validateOffer({ iptu_years: 11 }, spec, MK).code, "condicao_ilegal");
  assert.strictEqual(Market.validateOffer({ infra_cents: spec.capex_cents }, spec, MK).code, "condicao_ilegal");
  assert.strictEqual(Market.validateOffer({ local_hiring_pct: -1 }, spec, MK).code, "condicao_ilegal");
  assert.strictEqual(Market.validateOffer({ bonus: 1 }, spec, MK).code, "campo_desconhecido");
  assert.strictEqual(Market.validateOffer({ iss_cut_pts: 1.5 }, spec, MK).code, "oferta_invalida");
  const ok = Market.validateOffer({ iss_cut_pts: 3, land: true }, spec, MK);
  assert.ok(!ok.error);
  assert.strictEqual(ok.requires_law, true);
  assert.ok(ok.renuncia_year_cents > 0);
  assert.strictEqual(Market.validateOffer({ infra_cents: 1000 }, spec, MK).requires_law, false);
});

test("proposta incompatível não vence, nem com o pacote máximo", () => {
  const p = { ...project("dc_hiperescala"), id: "1" };
  const weak = city();
  const strong = city({ agua: 98 });
  const max = Market.validateOffer({ infra_cents: Math.floor(p.spec.capex_cents * 0.2), iss_cut_pts: 3, iptu_years: 10, land: true }, p.spec, MK).offer;
  const bids = [
    { id: "1", evaluation: evalOf(weak, p.spec, max) },
    { id: "2", evaluation: evalOf(strong, p.spec, max) },
  ];
  assert.strictEqual(bids[0].evaluation.compatible, false);
  assert.deepStrictEqual(Market.rankBids(p, bids).map((b) => b.id), bids[1].evaluation.compatible ? ["2"] : []);
});

test("maior incentivo sozinho não vence: compatibilidade pesa 70% e o pacote rende no máximo 30 pontos", () => {
  const spec = project("centro_software").spec;
  const good = city({ ideb_af: 6.5 });
  const poor = city({ ideb_af: 3.8 });
  const huge = Market.validateOffer({ infra_cents: Math.floor(spec.capex_cents * 0.2), iss_cut_pts: 3, iptu_years: 10, land: true }, spec, MK).offer;
  const modest = Market.validateOffer({ infra_cents: Math.floor(spec.capex_cents * 0.02) }, spec, MK).offer;
  // mesmo pacote: a cidade mais compatível vence
  assert.ok(evalOf(good, spec, modest).score > evalOf(poor, spec, modest).score);
  assert.ok(evalOf(good, spec, huge).score > evalOf(poor, spec, huge).score);
  // o pacote mexe só na viabilidade: teto de (1 − wFit) × 100 pontos
  const gain = evalOf(poor, spec, huge).score - evalOf(poor, spec, NONE).score;
  assert.ok(gain > 0 && gain <= (1 - MK.wFit) * 100 + 1e-9, `ganho do pacote ${gain}`);
  // e o retorno é decrescente: dobrar o pacote rende menos que o dobro
  const x1 = evalOf(good, spec, { ...NONE, infra_cents: Math.floor(spec.capex_cents * 0.05) }).net;
  const x2 = evalOf(good, spec, { ...NONE, infra_cents: Math.floor(spec.capex_cents * 0.1) }).net;
  assert.ok(x2 < 2 * x1 && x2 > x1);
});

test("convite não garante vitória; desempate auditável por hash", () => {
  const p = { ...project("agroindustria"), id: "9", seed: 123 };
  const c = city();
  const invitedLow = { id: "10", evaluation: evalOf(c, p.spec, NONE, true) };
  const betterOffer = { id: "11", evaluation: evalOf(c, p.spec, { ...NONE, infra_cents: Math.floor(p.spec.capex_cents * 0.05), land: true }) };
  assert.ok(invitedLow.evaluation.invite_bonus > 0);
  assert.strictEqual(Market.rankBids(p, [invitedLow, betterOffer])[0].id, "11");
  // empate exato: ordem pelo sha256(semente:id), igual em qualquer ordem de entrada
  const tie = ["21", "22", "23", "24"].map((id) => ({ id, evaluation: { compatible: true, score: 60 } }));
  const r1 = Market.rankBids(p, tie).map((b) => b.id);
  const r2 = Market.rankBids(p, [...tie].reverse()).map((b) => b.id);
  assert.deepStrictEqual(r1, r2);
});

test("100 candidaturas: a fila é única e sem repetidos", () => {
  const p = { ...project("last_mile"), id: "5", seed: 77 };
  const bids = Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), evaluation: { compatible: i % 7 !== 0, score: 40 + (i % 13) } }));
  const q = Market.rankBids(p, bids);
  assert.strictEqual(new Set(q.map((b) => b.id)).size, q.length);
  assert.ok(q.every((b) => b.evaluation.compatible));
  for (let i = 1; i < q.length; i++) assert.ok(q[i - 1].evaluation.score >= q[i].evaluation.score);
});

test("contraproposta: a empresa diz quanta infraestrutura torna a oferta viável", () => {
  const spec = project("montadora").spec;
  const c = city({ ideb_af: 5.5 });
  const offer = { ...NONE, land: true };
  const ev = evalOf(c, spec, offer);
  if (ev.compatible) return; // cidade já compatível: nada a contrapropor
  const fb = Market.feedback(spec, ev, offer, (o) => Market.cityFactors(c.snapshot, c.state, spec, o), MK);
  assert.ok(fb.counter && fb.counter.infra_cents > 0, fb.message);
  assert.ok(evalOf(c, spec, { ...offer, infra_cents: fb.counter.infra_cents }).score >= spec.criteria.min_score);
});

test("implantação em fases: nada antecipado, infraestrutura paga exata, empregos e arrecadação aos poucos, ledger fechado", () => {
  const p = { ...project("autopecas"), id: "42" };
  const c = city();
  const offer = Market.validateOffer({ infra_cents: 50_000_000, training_monthly_cents: 1_000_000, iss_cut_pts: 1 }, p.spec, MK).offer;
  const d = E.defaultDecisions(c.snapshot);
  // cidade sem projeto × com projeto, mesma semente
  let a = c.state;
  let b = { ...c.state, market: { projects: [Market.awardRecord(p, { id: "1", offer }, 0)] } };
  const { licenciamento: L, obra: B, rampa: R } = p.spec.months;
  const reserved0 = Legis.capacity(c.snapshot, b, M2).reserved_cents - Legis.capacity(c.snapshot, a, M2).reserved_cents;
  assert.strictEqual(reserved0, offer.infra_cents, "a infraestrutura prometida entra na reserva");
  let infraPaid = 0;
  let empAt = {};
  for (let m = 1; m <= L + B + R + 2; m++) {
    const cashA = a.cashCents;
    const cashB = b.cashCents;
    a = E.stepMonth(c.snapshot, a, d, M2);
    b = E.stepMonth(c.snapshot, b, d, M2);
    const led = b.ledger[b.ledger.length - 1];
    const net = led.entries.reduce((x, e) => x + (e.to === "caixa" ? e.cents : -e.cents), 0);
    assert.strictEqual(b.cashCents - cashB, net, `ledger fechado no mês ${m}`);
    infraPaid += led.entries.filter((e) => e.to === "mercado.infraestrutura").reduce((x, e) => x + e.cents, 0);
    empAt[m] = b.values["eco.emprego_formal"] - a.values["eco.emprego_formal"];
    if (m <= L) assert.strictEqual(b.market.projects[0].jobs_now, 0, "licenciamento sem emprego");
    void cashA;
  }
  assert.strictEqual(infraPaid, offer.infra_cents);
  assert.strictEqual(b.market.projects[0].paid_infra_cents, offer.infra_cents);
  assert.strictEqual(Legis.capacity(c.snapshot, b, M2).reserved_cents, Legis.capacity(c.snapshot, a, M2).reserved_cents, "infra quitada sai da reserva");
  assert.ok(empAt[L + B + R + 2] > empAt[L + B + 1], "emprego cresce na rampa");
  assert.ok(b.ledgerTotals["receita.empresas"] > 0);
  assert.strictEqual(b.ledgerTotals["mercado.capacitacao"], offer.training_monthly_cents * MK.trainingMonths);
  assert.ok(b.pibIdx > a.pibIdx, "PIB sobe depois da rampa");
  assert.ok(b.conservation.transporte < a.conservation.transporte, "caminhões gastam as vias");
  const view = Market.cityProjects(b)[0];
  assert.strictEqual(view.phase, "operacao");
  assert.strictEqual(view.residual_value_cents, null);
  const mid = Market.cityProjects({ ...b, month: L + 1 })[0];
  assert.strictEqual(mid.phase, "obra");
  assert.ok(mid.residual_value_cents > 0 && mid.residual_value_cents < p.spec.capex_cents, "sem crédito integral antecipado");
});

test("sem projeto, o 2027.2 continua igual (o mercado não mexe no resto)", () => {
  const c = city();
  const d = E.defaultDecisions(c.snapshot);
  const noMarket = { ...c.state };
  delete noMarket.market;
  let a = c.state;
  let b = noMarket;
  for (let m = 1; m <= 12; m++) { a = E.stepMonth(c.snapshot, a, d, M2); b = E.stepMonth(c.snapshot, b, d, M2); }
  assert.deepStrictEqual(a.values, b.values);
  assert.strictEqual(a.cashCents, b.cashCents);
});
