// Plataforma Política (migs 474/475): as contas que não podem errar em silêncio.
const test = require("node:test");
const assert = require("node:assert/strict");

const { pct, classify, areaColor, overallColor, buildStatus, validateRule } = require("../../src/utils/politicsStatus");
const { deriveFiscal } = require("../../src/integrations/politics/siconfi");
const { parseSidra } = require("../../src/integrations/politics/sidra");
const T = require("../../src/integrations/politics/transparencia");
const { canChangeResidence, parseIbge, CHANGE_COOLDOWN_DAYS } = require("../../src/utils/politicsResidence");
const { parseTopic } = require("../../src/utils/politicsTopics");
const { canExecute, LEVELS } = require("../../src/politics/simulator/contracts");
const Catalog = require("../../src/utils/politicsCatalog");

const REC = "Receitas Brutas Realizadas";
const LIQ = "Despesas Liquidadas";
const ic = (cod_conta, valor, coluna = REC) => ({ cod_conta, valor, coluna, conta: cod_conta });
const ie = (conta, valor) => ({ cod_conta: "TotalDespesas", conta, valor, coluna: LIQ });
const id = (cod_conta, valor) => ({ cod_conta, conta: cod_conta, valor, coluna: LIQ });
const get = (rows, key) => rows.find((r) => r.key === key)?.value ?? null;

test("pct: denominador zero ou ausente não vira número", () => {
  assert.equal(pct(85, 0), null);
  assert.equal(pct(null, 100), null);
  assert.equal(pct(30, 85), 35.29);
  assert.equal(pct(3, 85), 3.53);
});

test("exemplo do pedido: emendas por área somam 100%", () => {
  const parts = [30, 20, 15, 12, 5, 3];
  const ps = parts.map((p) => pct(p, 85));
  assert.deepEqual(ps, [35.29, 23.53, 17.65, 14.12, 5.88, 3.53]);
  assert.ok(Math.abs(ps.reduce((a, b) => a + b, 0) - 100) < 0.05);
});

test("classify: maior-é-melhor, menor-é-melhor, sem dado = cinza, descritivo = sem cor", () => {
  assert.equal(classify(96, "higher", { green: 95, yellow: 90 }), "green");
  assert.equal(classify(92, "higher", { green: 95, yellow: 90 }), "yellow");
  assert.equal(classify(80, "higher", { green: 95, yellow: 90 }), "red");
  assert.equal(classify(25, "lower", { green: 25, yellow: 50 }), "green");
  assert.equal(classify(50.01, "lower", { green: 25, yellow: 50 }), "red");
  assert.equal(classify(null, "lower", { green: 25, yellow: 50 }), "gray");
  assert.equal(classify(10, "none", null), null);
});

test("área e nota geral: cinza com pouco dado, vermelho não se esconde na média", () => {
  assert.equal(areaColor([null, "gray"]), "gray");
  assert.equal(areaColor(["green", "yellow"]), "green");
  assert.equal(areaColor(["green", "red"]), "yellow");
  assert.equal(overallColor(["green", "green", "gray"]).color, "gray");
  assert.equal(overallColor(["green", "green", "yellow"]).color, "green");
  assert.equal(overallColor(["green", "green", "red", "yellow"]).color, "yellow");
  assert.equal(overallColor(["red", "red", "green", "yellow"]).color, "red");
});

test("dependência financeira NÃO entra na nota geral", () => {
  const obs = [
    { key: "dep.total", year: 2025, value: 90 }, // vermelho
    { key: "edu.alfabetizacao", year: 2022, value: 99 },
    { key: "san.agua", year: 2022, value: 99.5 },
    { key: "san.esgoto", year: 2022, value: 95 },
    { key: "san.lixo", year: 2022, value: 99 },
    { key: "fis.resultado", year: 2025, value: 4 },
  ];
  const s = buildStatus({ observations: obs, rules: {} });
  const dep = s.areas.find((a) => a.key === "dependencia");
  assert.equal(dep.color, "red");
  assert.equal(dep.in_overall, false);
  assert.equal(s.overall.color, "green");
});

test("SICONFI: intra fora, emenda Pix dentro da União (sem somar de novo), FUNDEB à parte", () => {
  const rows = deriveFiscal({
    ic: [
      ic("ReceitasExcetoIntraOrcamentarias", 1000),
      ic("TotalReceitas", 1300), // inclui intra — NÃO é o denominador
      ic("RO1.1.0.0.00.0.0", 300),
      ic("RO1.7.0.0.00.0.0", 500),
      ic("RO1.7.1.0.00.0.0", 100),
      ic("RO1.7.2.0.00.0.0", 250),
      ic("RO1.7.5.0.00.0.0", 150),
      ic("RO2.4.0.0.00.0.0", 100),
      ic("RO2.4.1.0.00.0.0", 60),
      ic("RO2.4.2.0.00.0.0", 40),
      ic("RO2.4.1.9.51.0.0", 20), // transferência especial: parte dos 60 acima
      ic("RO1.7.0.0.00.0.0", 999, "Deduções - FUNDEB"), // outra coluna: ignorada
    ],
    ie: [ie("Despesas Exceto Intraorçamentárias", 950), ie("12 - Educação", 300), ie("12.365 - Educação Infantil", 120), ie("13.392 - Difusão Cultural", 7), ie("04.131 - Comunicação Social", 2), ie("24.131 - Comunicação Social", 3)],
    id: [
      id("DO3.1.00.00.00.00", 400),
      id("DO3.2.00.00.00.00", 10),
      id("DO4.4.00.00.00.00", 80),
      id("DO4.6.00.00.00.00", 30),
      id("DO3.3.90.35.00.00", 5),
      id("DO4.4.90.35.00.00", 2),
      id("DO3.3.90.00.00.00", 999), // agregado da modalidade: não entra no elemento
      id("DI3.3.90.35.00.00", 50), // intra: fora
    ],
    rgf: [
      { cod_conta: "RGF2ReceitaCorrenteLiquida", coluna: "Até o 3º Quadrimestre", valor: 800 },
      { cod_conta: "PercentualDaDCLSobreARCL", coluna: "Até o 3º Quadrimestre", valor: 12.5 },
    ],
  });
  assert.equal(get(rows, "fis.receita_total"), 1000);
  assert.equal(get(rows, "fis.transf_total"), 600);
  assert.equal(get(rows, "fis.transf_uniao"), 160);
  assert.equal(get(rows, "fis.transf_estado"), 290);
  assert.equal(get(rows, "fis.transf_fundeb"), 150);
  assert.equal(get(rows, "fis.emendas_especiais"), 20);
  // União + Estado + FUNDEB = total; a emenda NÃO é uma quarta parcela.
  assert.equal(160 + 290 + 150, get(rows, "fis.transf_total"));
  assert.equal(get(rows, "fis.receita_propria"), 400);
  assert.equal(get(rows, "dep.total"), 60);
  assert.equal(get(rows, "dep.emendas"), 2);
  assert.equal(get(rows, "fis.resultado"), 5);
  assert.equal(get(rows, "edu.gasto"), 300); // função, não subfunção somada junto
  assert.equal(get(rows, "spend.shows"), 7);
  assert.equal(get(rows, "spend.publicidade"), 5);
  assert.equal(get(rows, "spend.consultorias"), 7);
  assert.equal(get(rows, "spend.investimentos"), 80);
  assert.equal(get(rows, "fis.pessoal_rcl"), 50);
  assert.equal(get(rows, "fis.investimento_pct"), 8);
  assert.equal(get(rows, "fis.obrigatorias_pct"), 44);
  assert.equal(get(rows, "fis.dcl_rcl"), 12.5);
  // DCA entregue sem a conta = a prefeitura não lançou nada nela: zero é dado.
  assert.equal(get(rows, "spend.turismo"), 0);
});

test("radar: emenda por categoria é 'sem evidência', nunca presumida", () => {
  const s = buildStatus({
    observations: [
      { key: "fis.receita_total", year: 2025, value: 1000 },
      { key: "spend.shows", year: 2025, value: 50 },
      { key: "fis.emendas_especiais", year: 2025, value: 20 },
      { key: "fis.transf_uniao", year: 2025, value: 160 },
    ],
    rules: {},
  });
  const shows = s.spending.items.find((i) => i.key === "spend.shows");
  assert.equal(shows.pct_receita, 5);
  assert.equal(shows.emendas.value, null);
  assert.equal(shows.emendas.reason, "sem_evidencia");
  assert.equal(s.amendments.pct_das_transferencias_uniao, 12.5);
  assert.equal(s.amendments.pct_da_receita, 2);
  const ev = s.spending.items.find((i) => i.key === "spend.eventos");
  assert.equal(ev.available, false);
  assert.equal(ev.value, null);
});

test("derivações entre fontes usam a população do ano (ou do anterior mais próximo)", () => {
  const s = buildStatus({
    observations: [
      { key: "pop", year: 2023, value: 1000 },
      { key: "pop", year: 2026, value: 2000 },
      { key: "eco.pib", year: 2023, value: 5_000_000 },
    ],
    rules: {},
  });
  assert.equal(s.header.pib_pc.value, 5000);
  assert.equal(s.header.pib_pc.year, 2023);
});

test("regra nova: direção coerente e indicador descritivo recusado", () => {
  assert.ok(validateRule("dep.total", { green: 20, yellow: 40 }).green === 20);
  assert.ok(validateRule("dep.total", { green: 50, yellow: 20 }).error);
  assert.ok(validateRule("edu.alfabetizacao", { green: 80, yellow: 90 }).error);
  assert.ok(validateRule("eco.pib", { green: 1, yellow: 0 }).error);
  assert.ok(validateRule("nao.existe", { green: 1, yellow: 0 }).error);
});

test("SIDRA: '...', '-' e 'X' são ausência, nunca zero", () => {
  const head = { V: "Valor", D1C: "Município (Código)", D3C: "Ano (Código)" };
  const rows = parseSidra([
    head,
    { V: "11911337", D1C: "3550308", D3C: "2026" },
    { V: "...", D1C: "3550308", D3C: "2025" },
    { V: "X", D1C: "1100015", D3C: "2026" },
    { V: "97.42", D1C: "1100015", D3C: "2022" },
  ]);
  assert.deepEqual(rows, [
    { cod: 3550308, year: 2026, value: 11911337 },
    { cod: 1100015, year: 2022, value: 97.42 },
  ]);
});

test("Portal da Transparência: valor em texto e localidade", () => {
  assert.equal(T.parseBrl("1.234.567,89"), 1234567.89);
  assert.equal(T.parseBrl(""), null);
  assert.deepEqual(T.parseLocalidade("SÃO PAULO - SP"), { norm: "sao paulo", uf: "SP" });
  assert.equal(T.parseLocalidade("NACIONAL"), null);
  assert.equal(T.areaOfFuncao("Saúde"), "saude");
  delete process.env.PORTAL_TRANSPARENCIA_API_KEY;
  assert.equal(T.status(), "needs_key");
});

test("Portal: emendas agrupam por cidade e área, 429 espera e tenta de novo", async () => {
  process.env.PORTAL_TRANSPARENCIA_API_KEY = "teste";
  try {
    const pages = {
      1: [
        { localidadeDoGasto: "MARÍLIA - SP", funcao: "Saúde", valorPago: "100.000,00" },
        { localidadeDoGasto: "MARÍLIA - SP", funcao: "Saúde", valorPago: "50,50" },
        { localidadeDoGasto: "BAHIA (UF)", funcao: "Saúde", valorPago: "9,00" },
        { localidadeDoGasto: "Nacional", funcao: "Saúde", valorPago: "9,00" },
        { localidadeDoGasto: "LASTRO - PB", funcao: "Educação", valorPago: "0,00" },
      ],
    };
    let calls = 0;
    let hit429 = false;
    const fetchImpl = async (url, opts) => {
      calls++;
      assert.equal(opts.headers["chave-api-dados"], "teste");
      if (!hit429) {
        hit429 = true;
        return { ok: false, status: 429, json: async () => ({}) };
      }
      const p = Number(new URL(url).searchParams.get("pagina"));
      return { ok: true, status: 200, json: async () => pages[p] || [] };
    };
    const resolve = (norm, uf) => (norm === "marilia" && uf === "SP" ? 3529005 : norm === "lastro" ? 2508208 : null);
    const r = await T.fetchAmendmentsYear(2025, resolve, { fetchImpl, gapMs: 0, retryMs: 0 });
    assert.equal(r.status, "active");
    assert.deepEqual(r.observations, [
      { cod: 3529005, key: "amend.area.saude", year: 2025, value: 100050.5, source_ref: r.observations[0].source_ref },
    ]);
    assert.equal(calls, 3); // 429 + página 1 + página 2 vazia

    const bf = await T.fetchBolsaFamilia(3550308, "202510", {
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => [{ valor: 386606568.0, quantidadeBeneficiados: 570542 }] }),
      gapMs: 0,
    });
    assert.deepEqual(bf, { status: "active", familias: 570542, valor: 386606568 });
    await assert.rejects(
      T.fetchBolsaFamilia(1, "202510", { fetchImpl: async () => ({ ok: false, status: 500 }), gapMs: 0 }),
      /500/
    );
  } finally {
    delete process.env.PORTAL_TRANSPARENCIA_API_KEY;
  }
});

test("status ao vivo da fonte com chave substitui o do catálogo", () => {
  const ind = (s) => s.areas.find((a) => a.key === "assistencia").indicators.find((i) => i.key === "ass.bf_familias");
  assert.equal(ind(buildStatus({ observations: [], rules: {} })).source.status, "needs_key");
  assert.equal(ind(buildStatus({ observations: [], rules: {}, live: { portal_transparencia: "active" } })).source.status, "active");
});

test("residência: primeiro livre, mesma cidade não conta, troca respeita o intervalo", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  assert.deepEqual(canChangeResidence({ current: null, next: 3550308, now }), { ok: true, kind: "first" });
  const current = { cod_municipio: 3550308, changed_at: "2026-10-01T00:00:00Z" };
  assert.equal(canChangeResidence({ current, next: 3550308, now }).kind, "same");
  const blocked = canChangeResidence({ current, next: 3304557, now });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.next_change_at > now.toISOString());
  const later = new Date(new Date(current.changed_at).getTime() + CHANGE_COOLDOWN_DAYS * 86400000);
  assert.equal(canChangeResidence({ current, next: 3304557, now: later }).ok, true);
});

test("parseIbge e temas", () => {
  assert.equal(parseIbge("3550308"), 3550308);
  assert.equal(parseIbge("355030"), null);
  assert.equal(parseIbge("9950308"), null);
  assert.equal(parseIbge("35503O8"), null);
  assert.equal(parseTopic("SAUDE"), "saude");
  assert.equal(parseTopic("partido_x"), null);
});

test("simulador: competência fora do nível é recusada", () => {
  assert.equal(LEVELS.length, 5);
  assert.equal(canExecute(1, { minLevel: 1, competence: "iptu_iss_taxas" }), true);
  assert.equal(canExecute(1, { minLevel: 3, competence: "icms_ipva" }), false);
  assert.equal(canExecute(3, { minLevel: 3, competence: "iptu_iss_taxas" }), false);
});

test("catálogo: toda fonte citada existe; regra só em indicador com direção", () => {
  for (const i of Catalog.INDICATORS) {
    assert.ok(Catalog.SOURCES[i.source], `fonte ${i.source} de ${i.key}`);
    if (i.rule) assert.notEqual(i.direction, "none", i.key);
  }
  for (const s of Catalog.SPENDING) if (!s.match) assert.ok(Catalog.SOURCES[s.source], s.key);
  assert.equal(new Set(Catalog.INDICATORS.map((i) => i.key)).size, Catalog.INDICATORS.length);
});

// ─── SIM / SINASC (DATASUS) ──────────────────────────────────────────────────
const DS = require("../../src/integrations/politics/datasus");
const { crossDerive } = require("../../src/utils/politicsStatus");

test("SIM: menor de 1 ano pela IDADE codificada", () => {
  for (const s of ["010", "105", "212", "311", "400"]) assert.equal(DS.isInfant(s), true, s);
  for (const s of ["401", "435", "512", "", null, "4"]) assert.equal(DS.isInfant(s), false, String(s));
});

test("SIM: homicídio = X85–Y09 + Y35–Y36 (Atlas da Violência)", () => {
  for (const c of ["X850", "X99", "Y00", "Y099", "Y350", "Y36"]) assert.equal(DS.isHomicide(c), true, c);
  for (const c of ["X84", "Y10", "Y34", "Y37", "V010", "W00", "", null]) assert.equal(DS.isHomicide(c), false, String(c));
});

test("SIM/SINASC: toda cidade recebe contagem, zero é dado", () => {
  const deaths = new Map([["355030", { infant: 3, homic: 7 }]]);
  const births = new Map([["355030", 200]]);
  const rows = DS.toObservations(2024, deaths, births, [3550308, 1100015]);
  assert.equal(rows.length, 6);
  assert.equal(get(rows.filter((r) => r.cod === 3550308), "seg.homicidios_n"), 7);
  assert.equal(get(rows.filter((r) => r.cod === 1100015), "sau.nascidos_vivos"), 0);
  assert.ok(rows.every((r) => /^ftp:\/\/ftp\.datasus\.gov\.br/.test(r.source_ref)));
});

test("taxas: cidade grande usa o ano; pequena soma 3 anos e só com os 3", () => {
  const big = [
    { key: "pop", year: 2024, value: 200000 },
    { key: "sau.obitos_infantis", year: 2024, value: 30 },
    { key: "sau.nascidos_vivos", year: 2024, value: 2500 },
    { key: "seg.homicidios_n", year: 2024, value: 40 },
  ];
  const b = crossDerive(big);
  assert.equal(get(b, "sau.mortalidade_infantil"), 12);
  assert.equal(get(b, "seg.homicidios"), 20);

  const small = [
    { key: "pop", year: 2021, value: 10000 },
    { key: "pop", year: 2024, value: 10000 },
    ...[2022, 2023, 2024].flatMap((y) => [
      { key: "sau.obitos_infantis", year: y, value: y === 2024 ? 3 : 0 },
      { key: "sau.nascidos_vivos", year: y, value: 100 },
      { key: "seg.homicidios_n", year: y, value: 1 },
    ]),
  ];
  const s = crossDerive(small);
  assert.equal(get(s, "sau.mortalidade_infantil"), 10); // 3 ÷ 300 × 1000
  assert.equal(get(s, "seg.homicidios"), 10); // 3 ÷ 30.000 × 100 mil
  assert.equal(s.find((r) => r.key === "seg.homicidios").year, 2024);

  const gap = small.filter((o) => !(o.year === 2023 && o.key !== "pop"));
  assert.equal(get(crossDerive(gap), "sau.mortalidade_infantil"), null);
  const noBirths = big.map((o) => (o.key === "sau.nascidos_vivos" ? { ...o, value: 0 } : o));
  assert.equal(get(crossDerive(noBirths), "sau.mortalidade_infantil"), null);
});

// ─── INEP (planilhas .xlsx) ──────────────────────────────────────────────────
const INEP = require("../../src/integrations/politics/inep");
const { readXlsx } = require("../../src/integrations/politics/xlsx");

/** Zip mínimo (deflate) com as partes dadas — para testar o leitor sem arquivo. */
function tinyZip(files) {
  const zlib = require("zlib");
  const locals = [];
  const centrals = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(text));
    const nb = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, data);
    centrals.push(ch, nb);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

test("xlsx: texto compartilhado, número, célula pulada e entidade", () => {
  const buf = tinyZip({
    "xl/sharedStrings.xml": `<sst><si><t>CO_MUNICIPIO</t></si><si><t>P&#250;blica &amp; cia</t></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="B2"><v>5.9</v></c></row></sheetData></worksheet>`,
  });
  assert.deepEqual(readXlsx(buf), [["CO_MUNICIPIO", null, "Pública & cia"], [null, 5.9]]);
});

test("INEP: IDEB pega a rede pública e o ano mais recente; '-' é sem dado", () => {
  const rows = [
    ["título"],
    ["SG_UF", "CO_MUNICIPIO", "NO_MUNICIPIO", "REDE", "VL_OBSERVADO_2021", "VL_OBSERVADO_2023"],
    ["SP", 3550308, "São Paulo", "Municipal", 5.5, 5.6],
    ["SP", 3550308, "São Paulo", "Pública", 5.8, 5.9],
    ["RO", 1100015, "Alta Floresta", "Pública", 5.1, "-"],
  ];
  assert.deepEqual(INEP.parseIdeb(rows, "ai").map((o) => [o.cod, o.key, o.year, o.value]), [[3550308, "edu.ideb_ai", 2023, 5.9]]);
});

test("INEP: abandono = fundamental, rede pública, localização total", () => {
  const rows = [
    ["NU_ANO_CENSO", "CO_MUNICIPIO", "NO_CATEGORIA", "NO_DEPENDENCIA", "3_CAT_FUN"],
    [2024, 3550308, "Total", "Total", 0.6],
    [2024, 3550308, "Urbana", "Pública", 0.8],
    [2024, 3550308, "Total", "Pública", 0.7],
    [2024, 1100015, "Total", "Pública", "--"],
  ];
  assert.deepEqual(INEP.parseAbandono(rows).map((o) => [o.cod, o.key, o.year, o.value]), [[3550308, "edu.evasao", 2024, 0.7]]);
});

test("CNES: leitos de internação (sem UTI e hospital-dia) e taxa por mil", () => {
  const CNES = require("../../src/integrations/politics/cnes");
  assert.deepEqual([...CNES.INTERNACAO].sort(), ["1", "2", "4", "5", "6"]);
  const rows = CNES.toObservations(2026, "2610", new Map([["355030", 500]]), [3550308, 1100015]);
  assert.deepEqual(rows.map((r) => r.value), [500, 0]);
  const d = crossDerive([{ key: "pop", year: 2026, value: 200000 }, { key: "sau.leitos_n", year: 2026, value: 500 }]);
  assert.equal(get(d, "sau.disponibilidade"), 2.5);
});

test("APS: volta mês a mês até achar a competência publicada", async () => {
  const APS = require("../../src/integrations/politics/aps");
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(/nuCompInicio=(\d+)/.exec(url)[1]);
    const rows = asked.length < 3 ? [] : [{ coMunicipioIbge: "355030", qtCobertura: 59.031 }, { coMunicipioIbge: "999999", qtCobertura: 10 }, { coMunicipioIbge: "110001", qtCobertura: null }];
    return { ok: true, json: async () => rows };
  };
  const { comp, rows } = await APS.fetchLatest({ fetchImpl, now: new Date(Date.UTC(2026, 11, 11)) });
  assert.deepEqual(asked, ["202611", "202610", "202609"]);
  assert.equal(comp, "202609");
  const obs = APS.toObservations(comp, rows, [3550308, 1100015]);
  assert.deepEqual(obs.map((o) => [o.cod, o.key, o.year, o.value]), [[3550308, "sau.atencao_basica", 2026, 59.03]]);
});

test("SINISA: IES2003 do ano de referência; 'Não calculado' é sem dado", () => {
  const S = require("../../src/integrations/politics/sinisa");
  const rows = [
    [null, null, "Ano de referência 2024"],
    ["cod_IBGE", "Município", "IES2002", "IES2003"],
    [3550308, "São Paulo", 76.06, 66.32],
    [1100056, "Cerejeiras", 59.5, "Não calculado (divisão por zero)"],
    [1100015, "X", 10, 104.2],
  ];
  assert.deepEqual(S.parseTratamento(rows).map((o) => [o.cod, o.key, o.year, o.value]), [
    [3550308, "san.tratamento", 2024, 66.32],
    [1100015, "san.tratamento", 2024, 100],
  ]);
});

test("Censo Escolar: creche de todas as redes, rede municipal + conveniadas da prefeitura; cobertura no crossDerive", () => {
  const C = require("../../src/integrations/politics/inepCenso");
  const { crossDerive } = require("../../src/utils/politicsStatus");
  const agg = C.aggregateSchools([
    "NU_ANO_CENSO;CO_MUNICIPIO;TP_DEPENDENCIA;TP_PODER_PUBLICO_PARCERIA;QT_MAT_INF_CRE;QT_MAT_BAS",
    "2024;3550308;3;;100;300",
    "2024;3550308;4;1;30;100",
    "2024;3550308;4;2;10;50",
    "2024;3550308;4;0;10;300",
    "2024;3550308;2;;;200",
    "2024;1100015;4;0;;",
  ]);
  assert.equal(agg.year, 2024);
  assert.deepEqual(C.toObservations(agg).map((o) => [o.cod, o.key, o.value]), [
    [3550308, "edu.creche_matriculas", 150],
    [3550308, "edu.matriculas_municipais", 400],
  ]);
  const pop = C.parsePop03([
    { D1C: "Município (Código)", V: "Valor" },
    { D1C: "3550308", V: "200" },
    { D1C: "3550308", V: "100" },
    { D1C: "1100015", V: "-" },
  ]);
  assert.deepEqual(pop.map((o) => [o.cod, o.key, o.year, o.value]), [[3550308, "edu.pop_0a3", 2022, 300]]);
  const d = crossDerive([
    { key: "edu.creche_matriculas", year: 2024, value: 150 },
    { key: "edu.pop_0a3", year: 2022, value: 300 },
    { key: "edu.gasto", year: 2024, value: 4000 },
    { key: "edu.matriculas_municipais", year: 2024, value: 400 },
  ]);
  assert.equal(d.find((o) => o.key === "edu.creches").value, 50);
  assert.equal(d.find((o) => o.key === "edu.gasto_aluno").value, 10);
});

test("SICONFI: conta ausente em anexo ENTREGUE é zero; anexo não entregue é sem dado", () => {
  const id = [{ cod_conta: "DO3.3.90.39.00.00", conta: "x", valor: 100, coluna: LIQ }, { cod_conta: "DO3.3.90.45.00.00", conta: "x", valor: 9, coluna: "Despesas Empenhadas" }];
  const ie = [{ cod_conta: "TotalDespesas", conta: "10 - Saúde", valor: 50, coluna: LIQ }];
  const rows = deriveFiscal({ ic: [ic("TotalReceitas", 1000)], id, ie, rgf: [] });
  assert.equal(get(rows, "spend.subsidios_empresas"), 0); // só empenhado, nada liquidado
  assert.equal(get(rows, "spend.subsidios_cultura"), 0);
  const none = deriveFiscal({ ic: [ic("TotalReceitas", 1000)], id: [], ie: [], rgf: [] });
  assert.equal(get(none, "spend.subsidios_empresas"), null);
});

test("SIH: ICSAP pela Portaria 221/2008 (prefixo e subcategoria), DRSAI e partos fora do denominador", () => {
  const S = require("../../src/integrations/politics/sih");
  const { crossDerive } = require("../../src/utils/politicsStatus");
  assert.ok(S.ICSAP("J181") && S.ICSAP("J153") && S.ICSAP("I119") && S.ICSAP("N390") && S.ICSAP("K922") && S.ICSAP("A170"));
  assert.ok(!S.ICSAP("J189") && !S.ICSAP("J156") && !S.ICSAP("N391") && !S.ICSAP("K923") && !S.ICSAP("G001"));
  assert.ok(S.DRSAI("A09") && S.DRSAI("A97") && S.DRSAI("A279") && S.DRSAI("B83") && !S.DRSAI("B84"));
  assert.ok(S.PARTO("O800") && !S.PARTO("O23"));
  const acc = new Map([["355030", { total: 200, icsap: 30, drsai: 12 }]]);
  const obs = S.toObservations(2025, acc, [3550308, 1100015]);
  const v = (cod, key) => obs.find((o) => o.cod === cod && o.key === key)?.value;
  assert.equal(v(3550308, "sau.internacoes_evitaveis"), 15);
  assert.equal(v(1100015, "sau.icsap_n"), 0);
  assert.equal(v(1100015, "sau.internacoes_evitaveis"), undefined);
  const d = crossDerive([{ key: "san.drsai_n", year: 2025, value: 12 }, { key: "pop", year: 2025, value: 24000 }]);
  assert.equal(d.find((o) => o.key === "san.internacoes").value, 50);
});

test("Segurança estadual: SP soma roubos (outros+veículo+banco) e furtos; ano incompleto e RJ sem 12 meses ficam sem dado; fora da nota", () => {
  const S = require("../../src/integrations/politics/segurancaEstadual");
  const { crossDerive } = require("../../src/utils/politicsStatus");
  const Catalog = require("../../src/utils/politicsCatalog");
  const d = (id, total, publicado = 12) => ({ total, publicado, delito: { idDelito: id } });
  assert.deepEqual(S.parseSp({ data: [{ listaDados: [d(38, 9), d(30, 100), d(133, 90), d(37, 10), d(49, 1), d(46, 10), d(21, 300), d(22, 40)] }] }), { roubos: 111, furtos: 340 });
  assert.equal(S.parseSp({ data: [{ listaDados: [d(30, 100, 11), d(21, 5)] }] }), null);
  const head = '"fmun_cod";"fmun";"ano";"mes";"total_roubos";"total_furtos"';
  const rows = [head];
  for (let m = 1; m <= 12; m++) rows.push(`3304557;"Rio";2025;${m};10;20`);
  for (let m = 1; m <= 11; m++) rows.push(`3300100;"Angra";2025;${m};1;2`);
  rows.push(`3304557;"Rio";2024;1;999;999`);
  const rj = S.parseRj(rows.join("\n"), 2025);
  assert.deepEqual([...rj], [[3304557, { roubos: 120, furtos: 240 }]]);
  const out = crossDerive([{ key: "seg.roubos_n", year: 2025, value: 120 }, { key: "pop", year: 2025, value: 60000 }]);
  assert.equal(out.find((o) => o.key === "seg.roubos").value, 200);
  const ind = Catalog.INDICATORS.find((i) => i.key === "seg.roubos");
  assert.equal(ind.rule, null);
});

test("CAGED: por competência, MOV + FOR − EXC; cabeçalho com acento; cidade sem movimentação = 0", () => {
  const C = require("../../src/integrations/politics/caged");
  const acc = C.addFile(["competênciamov;região;uf;município;saldomovimentação", "202503;3;35;355030;1", "202503;3;35;355030;1", "202412;3;35;355030;1", "202503;3;35;355030;-1", "202503;3;35;35503;1"], "MOV", 2025);
  C.addFile(["competênciamov;município;saldomovimentação;competênciadec", "202511;355030;-1;202602"], "FOR", 2025, acc);
  C.addFile(["competênciamov;município;saldomovimentação;indicadordeexclusão", "202503;355030;1;1"], "EXC", 2025, acc);
  assert.deepEqual(acc.get("355030"), { adm: 1, desl: 2 });
  const obs = C.toObservations(2025, acc, [3550308, 1100015]);
  assert.deepEqual(obs.map((o) => [o.cod, o.key, o.value]), [
    [3550308, "eco.admissoes", 1], [3550308, "eco.demissoes", 2],
    [1100015, "eco.admissoes", 0], [1100015, "eco.demissoes", 0],
  ]);
});

test("MUNIC: aba pelo nome; gabinetes = só comissionados (contagem, ano próprio, sem % da receita)", () => {
  const M = require("../../src/integrations/politics/munic");
  const { buildStatus } = require("../../src/utils/politicsStatus");
  const rows = [["CodMun", "UF", "MREH011", "MREH013"], [3550308, "SP", 100, 5693], [1100015, "RO", 1, "-"]];
  assert.deepEqual(M.parseComissionados(rows, 2024).map((o) => [o.cod, o.key, o.year, o.value]), [[3550308, "spend.gabinetes", 2024, 5693]]);
  const st = buildStatus({
    observations: [{ key: "spend.gabinetes", year: 2024, value: 5693 }, { key: "fis.receita_total", year: 2025, value: 1e9 }],
    rules: {},
  });
  const g = st.spending.items.find((i) => i.key === "spend.gabinetes");
  assert.equal(g.unit, "people");
  assert.equal(g.value, 5693);
  assert.equal(g.year, 2024);
  assert.equal(g.pct_receita, null);
  assert.equal(st.spending.items.find((i) => i.key === "spend.saude").unit, "brl");
  const inc = st.spending.items.find((i) => i.key === "spend.incentivos_fiscais");
  assert.equal(inc.source.status, "no_national_source");
});

test("xlsx: escolhe a aba pelo nome via workbook.xml + rels", () => {
  const zlib = require("zlib");
  const { readXlsx } = require("../../src/integrations/politics/xlsx");
  // zip mínimo com entradas "deflate" (método 8)
  const entries = {
    "xl/workbook.xml": '<workbook><sheets><sheet name="Dicionário" sheetId="1" r:id="rId1"/><sheet name="Recursos humanos" sheetId="2" r:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>dic</t></is></c></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml": '<worksheet><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>',
  };
  const parts = [], central = [];
  let off = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text), comp = zlib.deflateRawSync(raw), nb = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    parts.push(lh, nb, comp); central.push(ch, nb);
    off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(4, 8); eocd.writeUInt16LE(4, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  const buf = Buffer.concat([...parts, cd, eocd]);
  assert.deepEqual(readXlsx(buf, { sheet: "Recursos humanos" }), [[42]]);
  assert.deepEqual(readXlsx(buf), [["dic"]]);
  assert.throws(() => readXlsx(buf, { sheet: "Nada" }), /não encontrada/);
});

test("SICONFI: cidade pequena cai no RGF Simplificado (semestral)", async () => {
  const S = require("../../src/integrations/politics/siconfi");
  assert.match(S.rgfUrl(2025, "S", 2, 3107000, "RGF Simplificado"), /co_tipo_demonstrativo=RGF%20Simplificado&/);
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    const simp = /RGF%20Simplificado/.test(url);
    const dcaIC = /DCA-Anexo%20I-C/.test(url);
    const items = dcaIC
      ? [{ cod_conta: "TotalReceitas", conta: "x", valor: 1000, coluna: "Receitas Brutas Realizadas" }]
      : simp
        ? [{ cod_conta: "PercentualDaDCLSobreARCL", coluna: "Até o 2º Semestre", valor: 8.24 }]
        : [];
    return { ok: true, json: async () => ({ items, hasMore: false }) };
  };
  const res = await S.fetchCity(3107000, { now: new Date(Date.UTC(2026, 5, 1)), fetchImpl });
  assert.equal(get(res.observations, "fis.dcl_rcl"), 8.24);
  assert.ok(asked.some((u) => /RGF%20Simplificado/.test(u)));
});

test("Segurança MG e BA: resumo de MG; BA soma só os tipos de roubo publicados e não tem furto", () => {
  const S = require("../../src/integrations/politics/segurancaEstadual");
  const mg = S.parseMgResumo("cod6;roubos;furtos\n310620;5102;64303\nxx;1;2\n310010;0;22");
  assert.deepEqual([...mg], [["310620", { roubos: 5102, furtos: 64303 }], ["310010", { roubos: 0, furtos: 22 }]]);
  const rows = [
    [null],
    ["PRINCIPAIS OCORRÊNCIAS - BAHIA (QUANTIDADE DE OCORRÊNCIAS) - JANEIRO A DEZEMBRO DE 2025"],
    ["ID", "MUNICÍPIO", "FURTO DE VEÍCULO", "ROUBO EM ONIBUS", "ROUBO A RESIDÊNCIA", "ROUBO A TRANSEUNTE", "ROUBO DE CARGA", "ROUBO DE VEÍCULO", "ESTUPRO"],
    ["292740", "Salvador", 2163, 337, 344, 19799, 19, 3739, 688],
    ["290010", "Abaíra", 0, 0, 0, 0, 0, 0, 8],
    ["TOTAL", null, 1, 1, 1, 1, 1, 1, 1],
  ];
  const ba = S.parseBa(rows);
  assert.equal(ba.year, 2025);
  assert.deepEqual([...ba.byCod6], [["292740", { roubos: 24238 }], ["290010", { roubos: 0 }]]);
  const obs = S.toObservations(2025, new Map([[2927408, { roubos: 24238 }]]), "x");
  assert.deepEqual(obs.map((o) => o.key), ["seg.roubos_n"]);
  assert.ok(S.STATES.includes("BA") && !S.FURTO_STATES.includes("BA"));
  assert.throws(() => S.parseBa([["PRINCIPAIS OCORRÊNCIAS - JANEIRO A JUNHO DE 2026"]]), /ano fechado/);
});
