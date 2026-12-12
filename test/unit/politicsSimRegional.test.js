// test/unit/politicsSimRegional.test.js — Simulador 3D, fatia A11: governador e presidente (puro).
const test = require("node:test");
const assert = require("node:assert");
const R = require("../../src/politics/simulator/regional");
const E = require("../../src/politics/simulator/engine");
const Rules = require("../../src/politics/simulator/rules");
const Legis = require("../../src/politics/simulator/legislative");

const model = Rules.modelFor("2027.2");
const SP = R.UF_BY_SIGLA.get("SP");
const DF = R.UF_BY_SIGLA.get("DF");

const fiscal = (over = {}) => Object.entries({
  "fis.receita_total": 400e9, "fis.despesa_total": 390e9, "fis.arrecadacao": 300e9, "fis.transf_total": 60e9, "fis.receita_propria": 340e9,
  "fis.resultado": 2.5, "fis.pessoal_rcl": 41, "fis.dcl_rcl": 120, "fis.investimento_pct": 6, "sau.gasto": 50e9, "edu.gasto": 70e9, "seg.gasto": 30e9, ...over,
}).filter(([, v]) => v != null).map(([key, value]) => ({ key, year: 2025, value, source_ref: "dca" }));

test("as 27 UFs e a União, com o código IBGE certo", () => {
  assert.strictEqual(R.UFS.length, 27);
  assert.strictEqual(new Set(R.UFS.map((u) => u.uf)).size, 27);
  assert.strictEqual(R.ufOfMunicipio(3550308).uf, "SP");
  assert.strictEqual(R.ufOfMunicipio(5300108).uf, "DF");
  assert.strictEqual(R.enteOf(1), R.UNIAO);
  assert.strictEqual(R.enteName(SP), "Estado de São Paulo");
  assert.strictEqual(R.enteName(DF), "Distrito Federal");
});

test("cargo na temporada: promoção, acúmulo de governador e volta do ex-presidente", () => {
  assert.deepStrictEqual(R.roleFor({}), { role: "prefeito", granted: null, available: ["prefeito"] });
  const gov = R.roleFor({ promos: [{ category: "governador", status: "promovido" }] });
  assert.strictEqual(gov.role, "governador");
  assert.deepStrictEqual(gov.available, ["governador", "prefeito"]);
  assert.strictEqual(gov.granted.by, "promocao");
  assert.strictEqual(R.roleFor({ promos: [{ category: "presidente", status: "promovido" }] }).role, "presidente");
  assert.strictEqual(R.roleFor({ promos: [{ category: "governador", status: "anulado" }] }).role, "prefeito");
  const acc = R.roleFor({ prev: { role: "governador" } });
  assert.deepStrictEqual([acc.role, acc.granted.by], ["governador", "mandato_anterior"]);
  const ex = R.roleFor({ prev: { role: "presidente" } });
  assert.deepStrictEqual([ex.role, ex.granted.by], ["governador", "ex_presidente"]);
  assert.strictEqual(R.roleFor({ prev: { role: "prefeito" } }).role, "prefeito");
  assert.strictEqual(R.enteFor("governador", 3550308).uf, "SP");
  assert.strictEqual(R.enteFor("presidente", 3550308), R.UNIAO);
  assert.strictEqual(R.enteFor("prefeito", 3550308), null);
});

test("matriz de competências: Legislativo certo, tributo da própria base, DF acumula", () => {
  const pre = R.officeOf("prefeito", { cod: 3550308, uf: "SP", nome: "São Paulo", esfera: "M" });
  assert.strictEqual(pre.casa, "Câmara Municipal (simulação)");
  assert.strictEqual(pre.tributo.label, "IPTU e ISS");
  assert.strictEqual(pre.market, true);
  const gov = R.officeOf("governador", SP);
  assert.match(gov.casa, /^Assembleia Legislativa do Estado de São Paulo/);
  assert.strictEqual(gov.tributo.label, "ICMS e IPVA");
  assert.strictEqual(gov.ato.prefix, "DECRETO");
  assert.strictEqual(gov.market, false);
  const df = R.officeOf("governador", DF);
  assert.match(df.casa, /^Câmara Legislativa do Distrito Federal/);
  assert.strictEqual(df.esfera, "distrital");
  assert.deepStrictEqual(df.forbidden, { actions: [], programs: [] });
  assert.match(df.tributo.label, /ISS e IPTU/);
  const pres = R.officeOf("presidente", R.UNIAO);
  assert.match(pres.casa, /^Congresso Nacional/);
  assert.strictEqual(pres.tributo.label, "IR e IPI");
  assert.ok(pres.restricoes.some((r) => /Banco Central/.test(r)), "Selic é restrição, não botão");
});

test("competência: prefeito não decide fora; governador não faz serviço local; União não executa escola", () => {
  const gov = R.officeOf("governador", SP);
  const bad = R.competenceCheck(gov, { actions: ["contratar_medicos", "iluminacao_led"], programs: ["incentivo_iss"] });
  assert.strictEqual(bad.code, "fora_da_competencia");
  assert.strictEqual(bad.statusCode, 400);
  assert.deepStrictEqual(bad.items.map((i) => i.key), ["iluminacao_led", "incentivo_iss"]);
  assert.strictEqual(R.competenceCheck(gov, { actions: ["contratar_medicos", "reforma_escolas"], actions_off: ["iluminacao_led"] }), null, "desligar é sempre permitido");
  assert.strictEqual(R.competenceCheck(R.officeOf("governador", DF), { actions: ["iluminacao_led"] }), null);
  const pres = R.officeOf("presidente", R.UNIAO);
  assert.strictEqual(R.competenceCheck(pres, { actions: ["reforma_escolas"] }).code, "fora_da_competencia");
  assert.strictEqual(R.competenceCheck(pres, { actions: ["formacao_professores"], programs: ["saude_familia"] }), null);
  assert.strictEqual(R.competenceCheck(R.officeOf("prefeito", null), { actions: ["iluminacao_led", "reforma_escolas"] }), null);
  assert.deepStrictEqual(R.allows(pres, "action", "tapa_buraco").allowed, false);
});

test("toda chave bloqueada existe no modelo (sem erro de digitação)", () => {
  const actions = new Set(model.ACTIONS.map((a) => a.key));
  const programs = new Set(model.PROGRAMS.map((p) => p.key));
  for (const role of ["governador", "presidente"]) {
    const o = R.officeOf(role, role === "governador" ? SP : R.UNIAO);
    for (const k of o.forbidden.actions) assert.ok(actions.has(k), `ação ${k}`);
    for (const k of o.forbidden.programs) assert.ok(programs.has(k), `programa ${k}`);
    assert.ok(o.forbidden.actions.length < actions.size, `${role} ainda tem o que decidir`);
  }
});

test("retrato estadual: SICONFI do próprio ente, régua da esfera, motor joga 48 meses", () => {
  const st = R.statusFromEnte({ ente: SP, obs: fiscal(), populacao: 46e6, popYear: 2026 });
  const snap = E.snapshotFromStatus(st, model);
  assert.ok(!snap.error, snap.error);
  assert.strictEqual(snap.cod, 35);
  assert.strictEqual(snap.nome, "Estado de São Paulo");
  assert.strictEqual(snap.pop, 46e6);
  assert.strictEqual(snap.receita, 400e9);
  assert.deepStrictEqual(snap.indicators["fis.dcl_rcl"].rule, { green: 100, yellow: 180 }, "dívida do estado: alerta 180% da RCL");
  const cov = R.coverage(snap, model);
  assert.ok(cov.official.includes("fis.resultado"));
  assert.ok(cov.missing.includes("edu.ideb_ai"));
  assert.strictEqual(cov.lab, true);
  let state = E.initState(snap, E.seedFor("2048-01", snap.cod), model);
  const d = E.defaultDecisions(snap);
  for (let m = 0; m < model.months; m++) { const x = E.stepMonth(snap, state, d, model); state = x.state || x; }
  const sc = E.scoreState(snap, state, model);
  assert.ok(Number.isFinite(sc.score));
  assert.strictEqual(sc.components.educacao, null, "cinza não pontua");
});

test("União: sem régua de dívida (cinza); pessoal com limite federal", () => {
  const st = R.statusFromEnte({ ente: R.UNIAO, obs: fiscal({ "fis.receita_total": 5.8e12, "fis.despesa_total": 5.9e12 }), populacao: 207e6, popRef: "soma das UFs" });
  const snap = E.snapshotFromStatus(st, model);
  assert.ok(!snap.error);
  assert.strictEqual(snap.indicators["fis.dcl_rcl"], undefined);
  assert.deepStrictEqual(snap.indicators["fis.pessoal_rcl"].rule, { green: 45, yellow: 50 });
  assert.strictEqual(snap.nome, "União (Governo Federal)");
});

test("lacuna essencial: sem população ou receita não há instância", () => {
  const noPop = E.snapshotFromStatus(R.statusFromEnte({ ente: SP, obs: fiscal() }), model);
  assert.strictEqual(R.essentialGap(noPop).code, "sem_dados_ente");
  const noRec = E.snapshotFromStatus(R.statusFromEnte({ ente: SP, obs: fiscal({ "fis.receita_total": null }), populacao: 1e6 }), model);
  assert.strictEqual(R.essentialGap(noRec).statusCode, 422);
  assert.strictEqual(R.essentialGap(E.snapshotFromStatus(R.statusFromEnte({ ente: SP, obs: fiscal(), populacao: 1e6 }), model)), null);
});

test("panorama: oficial com fonte e ano; sem dado = cinza", () => {
  const p = R.panorama(SP, R.statusFromEnte({ ente: SP, obs: fiscal({ "seg.gasto": null }), populacao: 46e6, popYear: 2026 }), { year: 2025 });
  const by = Object.fromEntries(p.metrics.map((m) => [m.key, m]));
  assert.strictEqual(by["fis.receita_total"].origin, "oficial");
  assert.match(by["fis.receita_total"].source, /SICONFI/);
  assert.strictEqual(by.pop.value, 46e6);
  assert.strictEqual(by["seg.gasto"].value, null);
  assert.strictEqual(by["seg.gasto"].color, "gray");
  assert.strictEqual(p.ente.label, "Estado de São Paulo");
  const empty = R.panorama(SP, null);
  assert.ok(empty.metrics.every((m) => m.value === null && m.color === "gray"));
});

test("documento do Legislativo certo por cargo", () => {
  const snap = E.snapshotFromStatus(R.statusFromEnte({ ente: SP, obs: fiscal(), populacao: 46e6 }), model);
  const state = E.initState(snap, 1, model);
  const dec = E.defaultDecisions(snap);
  const n = Legis.normalizeChanges("pl", "saude", { taxDelta: 2, actions: ["contratar_medicos"] }, model);
  assert.ok(!n.error, n.error);
  const cost = Legis.costs(snap, state, dec, n.changes, model);
  const meta = { code: "PL nº 1/2048-01", number: 1, seasonId: "2048-01", month: 0, municipio: { cod: 3550308, nome: snap.nome, uf: "SP" } };
  const gov = Legis.buildDocument("pl", "saude", n.changes, cost, { ...meta, office: R.officeOf("governador", SP) });
  assert.match(gov.casa, /Assembleia Legislativa do Estado de São Paulo/);
  assert.strictEqual(gov.autor.cargo, "Governador(a) virtual");
  assert.strictEqual(gov.autor.ente.uf, "SP");
  assert.ok(gov.artigos.some((a) => /ICMS e IPVA/.test(a.texto)));
  const pre = Legis.buildDocument("pl", "saude", n.changes, cost, meta);
  assert.strictEqual(pre.casa, "Câmara Municipal (simulação)");
  assert.ok(pre.artigos.some((a) => /IPTU e ISS/.test(a.texto)), "prefeitura sem office continua igual");
  const a = Legis.normalizeChanges("ato", "saude", { actions: ["gestao_leitos"] }, model);
  const ato = Legis.buildDocument("ato", "saude", a.changes, Legis.costs(snap, state, dec, a.changes, model), { ...meta, office: R.officeOf("presidente", R.UNIAO) });
  assert.strictEqual(ato.tipo, "Ato do Executivo (decreto)");
  assert.ok(ato.artigos.some((x) => /^Este decreto/.test(x.texto)));
});
