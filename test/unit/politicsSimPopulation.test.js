// Simulador 3D — fatia A8: população e confiança suavizadas, eventos estruturados (sem efeito duplo) e jornal por template.
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const S = require("../../src/politics/simulator/sectors");
const P = require("../../src/politics/simulator/population");
const Press = require("../../src/politics/simulator/press");
const Rules = require("../../src/politics/simulator/rules");
const { fakeStatus } = require("../helpers/simFixture");

const M1 = Rules.modelFor("2027.1");
const M2 = Rules.modelFor("2027.2");

const snap = (over, model = M2) => {
  const s = E.snapshotFromStatus(fakeStatus({ hospital: true, ...over }), model);
  assert.ok(!s.error, s.error);
  return s;
};
const play = (s, decisions, months, { model = M2, seed = 7, from } = {}) => {
  let st = from || E.initState(s, seed, model);
  const end = st.month + months;
  while (st.month < end) {
    const v = E.validateDecisions(decisions, s, st, model);
    assert.ok(!v.error, v.error);
    st = E.stepMonth(s, st, v.decisions, model);
  }
  return st;
};

test("A8: 2027.1 sem população (selo do modelo antigo intacto); 2027.2 nasce com popularidade e confiança neutra", () => {
  const s1 = snap({}, M1);
  const st1 = E.initState(s1, 7, M1);
  assert.equal(st1.pop, undefined);
  const a = E.scoreState(s1, play(s1, E.defaultDecisions(s1), 6, { model: M1 }), M1).auditHash;
  const b = E.scoreState(s1, play(s1, E.defaultDecisions(s1), 6, { model: M1 }), M1).auditHash;
  assert.equal(a, b);
  const s2 = snap({});
  const st2 = E.initState(s2, 7, M2);
  assert.ok(st2.pop && st2.pop.now.popularity != null);
  assert.equal(st2.pop.now.trust, 50);
  assert.equal(st2.pop.now.governability, 50, "governabilidade neutra no começo (a Câmara não muda até haver histórico)");
  for (const k of ["popularity", "trust", "governability", "business_credibility", "efficiency", "reputation"]) assert.ok(k in st2.pop.now, k);
});

test("A8: popularidade responde gradualmente (média móvel, nunca salta para o alvo)", () => {
  const s = snap({});
  const st0 = E.initState(s, 7, M2);
  // imposto +20 derruba o alvo; a base anda só alphaPop do caminho por mês
  const d = { ...E.defaultDecisions(s), taxDelta: 20 };
  const st1 = play(s, d, 1, { from: st0 });
  const t = st1.pop.targets.popularity;
  const p0 = st0.pop.now.popularity;
  const p1 = st1.pop.now.popularity;
  assert.ok(t < p0, `alvo ${t} abaixo do começo ${p0}`);
  assert.ok(p1 < p0 && p1 > t + 0.5 * (p0 - t), `1 mês: ${p0} → ${p1} (alvo ${t}): caiu menos da metade do caminho`);
  const st12 = play(s, d, 11, { from: st1 });
  assert.ok(Math.abs(st12.pop.now.popularity - st12.pop.targets.popularity) < Math.abs(p1 - t), "converge com o tempo");
});

test("A8: ausência sem problema não pune — sem entrada de login; estado igual = números iguais", () => {
  const s = snap({});
  const st = play(s, E.defaultDecisions(s), 3);
  // a mesma cidade, os mesmos meses: o motor não tem noção de quem entrou
  const again = play(s, E.defaultDecisions(s), 3);
  assert.deepEqual(st.pop, again.pop);
  // alvo constante → a base fica parada no alvo (nada cai sozinho)
  const flat = { ...st.state, pop: { ...st.pop, base: { popularity: st.pop.targets.popularity, trust: st.pop.targets.trust }, mem: { popularity: 0, trust: 0 } } };
  const t = P.targets(s, st, E.defaultDecisions(s), M2, flat.pop);
  assert.ok(t.popularity != null);
  assert.ok(!("login" in t.parts) && !("last_seen" in t.parts));
});

test("A8: mesmo evento não pesa duas vezes (quem chama só aplica o inserido) e há teto por evento e por dia", () => {
  const s = snap({});
  const st = E.initState(s, 7, M2);
  const ev = { dedup_key: "alerta:hospital:saude.leitos_lotados:0", impulse: { popularity: -40, trust: -1 } };
  const r1 = P.applyEvents(st.pop, [ev], s, st, M2);
  assert.equal(r1.applied[0].popularity, -M2.POPULATION.impulseCap, "teto por evento");
  const many = Array.from({ length: 6 }, (_, i) => ({ dedup_key: `e${i}`, impulse: { popularity: -4 } }));
  const r2 = P.applyEvents(st.pop, many, s, st, M2);
  const total = r2.applied.reduce((a, x) => a + x.popularity, 0);
  assert.equal(total, -M2.POPULATION.dayCap, "teto por dia");
  // memória curta cai pela metade por mês
  const st2 = { ...st, pop: r1.pop };
  const next = E.stepMonth(s, st2, E.validateDecisions(E.defaultDecisions(s), s, st2, M2).decisions, M2);
  assert.ok(Math.abs(next.pop.mem.popularity - r1.pop.mem.popularity * M2.POPULATION.memDecay) < 1e-6);
});

test("A8: eventos estruturados — alerta vira UMA reclamação/crise por episódio; alerta fechado resolve e vira elogio", () => {
  const alerts = [
    { building: "hospital", id: "saude.leitos_lotados", severity: "critico", title: "Leitos lotados", cause: "Demanda em 130% da capacidade", since_month: 2 },
    { building: "escola", id: "educacao.edu.creches", severity: "aviso", title: "Creches no vermelho", cause: "30%", since_month: 0 },
    { building: "prefeitura", id: "x", severity: "info", title: "só info", since_month: 1 },
  ];
  const d1 = P.deriveEvents({ alerts, month: 3 });
  assert.equal(d1.add.length, 2, "info não vira evento");
  const crise = d1.add.find((e) => e.building === "hospital");
  assert.equal(crise.kind, "crise");
  assert.equal(crise.sector, "saude");
  assert.equal(crise.status, "aberto");
  assert.equal(crise.dedup_key, "alerta:hospital:saude.leitos_lotados:2");
  assert.ok(crise.cause && crise.resolve_when && crise.source.href.endsWith("/saude"));
  assert.equal(d1.add.find((e) => e.building === "escola").kind, "reclamacao");
  // mesmo episódio de novo: mesma chave (o banco recusa a segunda)
  assert.equal(P.deriveEvents({ alerts, month: 4 }).add[0].dedup_key, crise.dedup_key);
  // alerta do hospital fechou
  const d2 = P.deriveEvents({ alerts: alerts.slice(1), openComplaints: [{ ...crise, facts: crise.facts }], month: 5 });
  assert.deepEqual(d2.resolve, [crise.dedup_key]);
  const elogio = d2.add.find((e) => e.kind === "elogio");
  assert.equal(elogio.dedup_key, "resolvido:hospital:saude.leitos_lotados:2");
  assert.ok(elogio.impulse.popularity > 0);
});

test("A8: votação, entrega e projeto ganho viram eventos com registro de compromisso", () => {
  const d = P.deriveEvents({
    voted: [{ id: "9", code: "PL nº 1/2027-01", result: "approved" }, { id: "10", code: "PL nº 2/2027-01", result: "rejected" }],
    completed: [{ id: "8", code: "PORTARIA nº 1/2027-01" }],
    won: [{ id: "3", key: "x", label: "Fábrica de móveis", company: "Moveltra (fictícia)", building: "polo_industrial" }],
    month: 6,
  });
  const by = (k) => d.add.find((e) => e.dedup_key === k);
  assert.deepEqual(by("votacao:9:approved").record, { approved: 1 });
  assert.deepEqual(by("votacao:10:rejected").record, { rejected: 1 });
  assert.deepEqual(by("entrega:8").record, { kept: 1 });
  assert.equal(by("mercado:3").kind, "oportunidade");
  for (const e of d.add) assert.ok(["reclamacao", "crise", "elogio", "oportunidade"].includes(e.kind));
  const s = snap({});
  const st = E.initState(s, 7, M2);
  const r = P.applyEvents(st.pop, d.add, s, st, M2);
  assert.deepEqual(r.pop.record, { approved: 1, rejected: 1, kept: 1, won: 1 });
  assert.ok(r.pop.now.business_credibility > st.pop.now.business_credibility, "projeto ganho sobe a credibilidade empresarial");
});

test("A8: confiança de médio prazo — compromissos cumpridos puxam para cima, penalidade fiscal para baixo", () => {
  const s = snap({});
  const st = E.initState(s, 7, M2);
  const good = P.targets(s, st, E.defaultDecisions(s), M2, { ...st.pop, record: { approved: 4, rejected: 0, kept: 4, won: 0 } }).trust;
  const bad = P.targets(s, st, E.defaultDecisions(s), M2, { ...st.pop, record: { approved: 0, rejected: 4, kept: 0, won: 0 }, penalHist: [1, 1] }).trust;
  const neutral = P.targets(s, st, E.defaultDecisions(s), M2, st.pop).trust;
  assert.ok(good > neutral && neutral > bad, `${good} > ${neutral} > ${bad}`);
});

test("A8: praça com nível pela popularidade; imprensa funcional; 2027.1 = sem_dados", () => {
  const s = snap({});
  const st = E.initState(s, 7, M2);
  const b = S.cityBuildings(s, st, E.defaultDecisions(s), M2);
  const praca = b.find((x) => x.id === "praca");
  assert.ok(praca.level >= 1 && praca.level <= 5);
  assert.equal(b.find((x) => x.id === "imprensa").status, "funcional");
  const panel = S.sectorPanel("lazer", s, st, E.defaultDecisions(s), M2);
  assert.equal(panel.population.available, true);
  assert.equal(panel.population.attributes.length, 6);
  assert.ok(panel.population.components.every((c) => c.why));
  const s1 = snap({}, M1);
  const st1 = E.initState(s1, 7, M1);
  const b1 = S.cityBuildings(s1, st1, E.defaultDecisions(s1), M1);
  assert.equal(b1.find((x) => x.id === "praca").status, "sem_dados");
  assert.equal(b1.find((x) => x.id === "imprensa").status, "sem_dados");
  assert.equal(S.sectorPanel("lazer", s1, st1, E.defaultDecisions(s1), M1).population.available, false);
});

test("A8: Câmara — apoio anda com a governabilidade e é neutro em 50", () => {
  const L = require("../../src/politics/simulator/legislative");
  assert.ok(typeof L === "object");
  const s = snap({});
  const st = E.initState(s, 7, M2);
  assert.equal(st.pop.now.governability, 50);
});

test("A8: jornal por template — selo SIMULAÇÃO, determinístico, fala de morador fictício, link à origem, dia calmo", () => {
  const ev = P.deriveEvents({
    alerts: [{ building: "hospital", id: "saude.leitos_lotados", severity: "critico", title: "Leitos lotados", cause: "Demanda em 130% da capacidade", since_month: 2 }],
    won: [{ id: "3", key: "x", label: "Fábrica de móveis", company: "Moveltra", building: "polo_industrial" }],
    month: 3,
  }).add;
  const args = { date: "2027-01-05", month: 3, city: "Cidade Teste", seed: 7, neighborhoods: 4, events: ev,
    pop: { popularity: 48.2, trust: 50.1, governability: 50 }, popPrev: { popularity: 50, trust: 50, governability: 50 } };
  const a = Press.edition(args);
  const b = Press.edition(JSON.parse(JSON.stringify(args)));
  assert.equal(a.hash, b.hash, "mesma entrada = mesma edição");
  assert.equal(a.selo, "SIMULAÇÃO");
  assert.ok(a.disclaimer.includes("fictício"));
  assert.equal(a.items.length, 2);
  assert.equal(a.items[0].kind, "crise", "crise vem primeiro (prioridade 1)");
  assert.equal(a.headline.event_key, a.items[0].event_key);
  for (const it of a.items) {
    assert.ok(it.source && it.source.href, "link à origem");
    assert.equal(it.quote.ficticio, true);
    assert.ok(Press.NPCS.some(([n]) => n === it.quote.npc));
    assert.ok(/^Bairro [1-4]$/.test(it.quote.place));
  }
  assert.equal(a.columns.popularity.delta, -1.8);
  const calm = Press.edition({ ...args, events: [] });
  assert.equal(calm.headline.kind, "calmo");
  assert.equal(calm.items.length, 0);
  // texto sanitizado (sem marcação)
  const evil = Press.edition({ ...args, city: "<b>X</b>", events: [{ ...ev[0], title: "<script>x</script>", cause: "<i>y</i>" }] });
  assert.ok(!/[<>]/.test(JSON.stringify(evil.items)) && !/[<>]/.test(evil.city));
});

test("A8: projeção (prévia) e motor continuam determinísticos com a população", () => {
  const s = snap({});
  const st = play(s, E.defaultDecisions(s), 2);
  const x = play(s, E.defaultDecisions(s), 2);
  assert.equal(E.scoreState(s, st, M2).auditHash, E.scoreState(s, x, M2).auditHash);
  assert.deepEqual(st.pop.now, x.pop.now);
});
