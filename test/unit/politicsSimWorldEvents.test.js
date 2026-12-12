// Contrato RPG v1 (A2): acontecimentos do mundo (balões) — puro.
const test = require("node:test");
const assert = require("node:assert");
const W = require("../../src/politics/simulator/worldEvents");
const Sectors = require("../../src/politics/simulator/sectors");

const IDS = new Set(Sectors.BUILDINGS.map((b) => b.id));
const FIELDS = ["id", "group_key", "building", "sector", "severity", "kind", "text_key", "text_fallback", "params", "since_month", "valid_until_month", "href_sector"];

test("world-events: alerta crítico = grave, aviso = atenção, info (sem dado) não vira balão", () => {
  const out = W.worldEvents({
    month: 5,
    buildings: [
      { id: "hospital", alerts: [
        { id: "saude.leitos_lotados", severity: "critico", title: "Leitos lotados", cause: "Demanda em 120%", since_month: 4 },
        { id: "saude.sem_dado_leitos", severity: "info", title: "Sem dado de leitos" },
      ] },
      { id: "escola", alerts: [{ id: "educacao.edu.ideb", severity: "aviso", title: "Ideb no vermelho", since_month: 5 }] },
      { id: "rural", alerts: [{ id: "rural.sem_dados", severity: "info", title: "Sem dado deste setor" }] },
    ],
  });
  assert.strictEqual(out.length, 2);
  const [h, e] = out;
  assert.deepStrictEqual(Object.keys(h), FIELDS);
  assert.strictEqual(h.severity, "grave");
  assert.strictEqual(h.text_key, "sim3dEvt_alerta_leitos_lotados");
  assert.strictEqual(h.text_fallback, "Fila muito grande!");
  assert.strictEqual(h.href_sector, "saude");
  assert.strictEqual(h.group_key, "hospital:grave");
  assert.strictEqual(h.valid_until_month, null);
  assert.strictEqual(e.severity, "atencao");
  assert.strictEqual(e.text_key, "sim3dEvt_indicador_vermelho");
  assert.strictEqual(e.params.indicador, "Ideb");
  assert.strictEqual(e.text_fallback, "Ideb no vermelho!");
});

test("world-events: sem dado nenhum = lista vazia", () => {
  assert.deepStrictEqual(W.worldEvents({ month: 1 }), []);
  assert.deepStrictEqual(W.worldEvents({ month: 1, buildings: [{ id: "hospital", alerts: [] }], lastTick: { population: { popularity_delta: null } } }), []);
});

test("world-events: eventos do tique (votação, resolvido, mercado) e janela de 1 mês", () => {
  const ev = (id, dedup, extra = {}) => ({ id, dedup_key: dedup, kind: "elogio", building: "legislativo", status: "informativo", month: 6, title: "t", cause: "c", facts: {}, ...extra });
  const out = W.worldEvents({
    month: 7,
    events: [
      ev("1", "votacao:9:approved", { kind: "oportunidade", facts: { proposal: { id: "9", code: "PL 3/2027", result: "approved" } } }),
      ev("2", "votacao:8:rejected", { kind: "reclamacao", facts: { proposal: { id: "8", code: "PL 2/2027", result: "rejected" } } }),
      ev("3", "resolvido:hospital:saude.piso:2", { building: "hospital" }),
      ev("4", "mercado:77", { kind: "oportunidade", building: "polo_industrial", facts: { project: { company: { name: "Acme" } } } }),
      ev("5", "entrega:3", { building: "prefeitura", month: 5 }), // velho: fora da janela
      ev("6", "alerta:hospital:saude.piso:2", { kind: "crise", status: "aberto", building: "hospital", source: { kind: "alerta" } }), // já vem pelo alerta vivo
    ],
  });
  const by = Object.fromEntries(out.map((e) => [e.id, e]));
  assert.deepStrictEqual(Object.keys(by).sort(), ["evento:1", "evento:2", "evento:3", "evento:4"]);
  assert.strictEqual(by["evento:1"].severity, "melhora");
  assert.strictEqual(by["evento:1"].text_fallback, "Proposta aprovada!");
  assert.strictEqual(by["evento:1"].params.code, "PL 3/2027");
  assert.strictEqual(by["evento:2"].severity, "atencao");
  assert.strictEqual(by["evento:2"].text_key, "sim3dEvt_proposta_rejeitada");
  assert.strictEqual(by["evento:3"].text_fallback, "Problema resolvido!");
  assert.strictEqual(by["evento:4"].params.company, "Acme");
  assert.strictEqual(by["evento:4"].valid_until_month, 7);
});

test("world-events: pauta, dilema, jornal, popularidade e convite do mercado", () => {
  const out = W.worldEvents({
    month: 3, queued: 2, dilemmas: 1,
    lastTick: { news: { date: "2027-01-03", headline: "Câmara vota hoje" }, population: { popularity_delta: -2.4 } },
    invites: [{ project_id: "12", building: "polo_industrial", company: "Acme", label: "Fábrica", closes_at: "x" }, { project_id: "13", building: "lua" }],
  });
  const codes = out.map((e) => e.text_key).sort();
  assert.deepStrictEqual(codes, ["sim3dEvt_dilema", "sim3dEvt_empresa_interessada", "sim3dEvt_noticia", "sim3dEvt_pauta", "sim3dEvt_popularidade_queda"]);
  const pop = out.find((e) => e.kind === "popularidade");
  assert.strictEqual(pop.building, "imprensa");
  assert.strictEqual(pop.severity, "atencao");
  const up = W.worldEvents({ month: 3, lastTick: { population: { popularity_delta: 1.2 } } });
  assert.strictEqual(up[0].severity, "melhora");
  assert.deepStrictEqual(W.worldEvents({ month: 3, lastTick: { population: { popularity_delta: 0.4 } } }), []);
});

test("world-events: ordem por gravidade e depois o mais novo; teto por prédio e prédio sempre válido", () => {
  const alerts = [];
  for (let i = 0; i < 6; i++) alerts.push({ id: `saude.x${i}`, severity: i % 2 ? "critico" : "aviso", title: `A${i}`, since_month: i });
  const out = W.worldEvents({ month: 9, buildings: [{ id: "hospital", alerts }, { id: "inexistente", alerts: [{ id: "a.b", severity: "critico", title: "x" }] }], queued: 1 });
  const hosp = out.filter((e) => e.building === "hospital");
  assert.strictEqual(hosp.length, W.MAX_PER_BUILDING);
  assert.deepStrictEqual(hosp.map((e) => e.since_month), [5, 3, 1]);
  for (const e of out) {
    assert.ok(IDS.has(e.building));
    assert.ok(W.SEVERITIES.includes(e.severity));
  }
  for (let i = 1; i < out.length; i++) {
    const r = (s) => W.SEVERITIES.indexOf(s);
    assert.ok(r(out[i - 1].severity) <= r(out[i].severity));
  }
});

test("world-events: determinístico (mesma entrada, mesma saída)", () => {
  const input = { month: 4, queued: 1, buildings: [{ id: "escola", alerts: [{ id: "educacao.piso", severity: "critico", title: "Abaixo do piso", since_month: 2 }] }] };
  assert.deepStrictEqual(W.worldEvents(input), W.worldEvents(JSON.parse(JSON.stringify(input))));
});
