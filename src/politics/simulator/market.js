// src/politics/simulator/market.js
// MERCADO DE EMPRESAS (fatia A7) — motor PURO e determinístico.
//
// 60 empresas FICTÍCIAS (5 por setor, 12 setores), geradas por modelo +
// semente: nomes inventados por sílabas, nenhuma marca real, selo "fictícia".
// Cada temporada abre 24 projetos (1 por tipo, 2 tipos por setor), com
// escassez (vagas), janela de candidatura em dias reais, critérios
// eliminatórios e pesos próprios do tipo (data center ≠ montadora).
//
// O mercado é o ÚNICO lugar compartilhado entre os jogadores: todas as
// cidades da temporada disputam as mesmas vagas. A resolução (serviço) trava
// o projeto, ordena as candidaturas compatíveis pela nota da empresa e passa
// cada uma pelos portões do dia da resolução (caixa, renúncia com
// compensação, uma vaga por município); quem cai num portão é RECLASSIFICADO
// e a vaga vai para o próximo da fila. A empresa avalia compatibilidade (70%)
// e viabilidade líquida (30%, com retorno decrescente): o maior incentivo
// sozinho não vence.
//
// Implantação em fases no motor do mês: licenciamento → obra → operação em
// rampa → operação. Empregos, arrecadação, PIB, água e trânsito andam aos
// poucos; a infraestrutura prometida sai do caixa durante licenciamento+obra
// e a capacitação nos 12 primeiros meses. Sem crédito antecipado: o que não
// operou até o fim da temporada aparece só como valor residual (exibição).
//
// Hipóteses de jogo (não calibradas): ver MARKET em model-2027-2.js.

const crypto = require("crypto");

const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
function mulberry32(a) {
  return function rand() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rngOf = (tag) => mulberry32(fnv1a(tag));
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Fatores de compatibilidade da cidade (0–1). `origin` diz de onde vêm. */
const FACTORS = Object.freeze({
  porte: "Porte do mercado (população)",
  agua: "Cobertura de água",
  saneamento: "Coleta de esgoto",
  qualificacao: "Qualificação da mão de obra",
  emprego: "Emprego formal",
  logistica: "Logística e vias",
  energia: "Energia disponível",
  fiscal: "Saúde fiscal",
  terreno: "Terreno",
});

const SECTOR_LABEL = Object.freeze({
  automotivo: "Automotivo", data_center: "Data centers", semicondutores: "Semicondutores", eletronicos: "Eletrônicos",
  logistica: "Logística", varejo_digital: "Varejo digital", farmaceutico: "Farmacêutico", alimentos: "Alimentos",
  energia: "Energia", industria_pesada: "Indústria pesada", aeroespacial: "Aeroespacial", tecnologia: "Tecnologia",
});
const SECTORS = Object.freeze(Object.keys(SECTOR_LABEL));
const NAME_TAIL = Object.freeze({
  automotivo: "Motores", data_center: "Dados", semicondutores: "Chips", eletronicos: "Eletrônica", logistica: "Logística",
  varejo_digital: "Comércio Digital", farmaceutico: "Farma", alimentos: "Alimentos", energia: "Energia",
  industria_pesada: "Metais", aeroespacial: "Aeroespacial", tecnologia: "Sistemas",
});

/**
 * Tipos de projeto (2 por setor). Valores em R$ milhões (capex) e por unidade
 * física; `jobs` por R$ mi de capex; `months` = [licenciamento, obra, rampa];
 * `taxYieldPct` = tributo municipal por ano em % do capex (ISS 70% / IPTU 30%);
 * `elim` = mínimos eliminatórios por fator; `weights` = pesos da nota de
 * compatibilidade; `slots` = vagas na temporada [mín, máx]; `minScore` = nota
 * mínima da empresa; `building` = onde aparece no mapa.
 */
const T = (sector, key, label, o) => Object.freeze({ sector, key, label, building: "polo_industrial", needsLand: false, ...o });
const TYPES = Object.freeze([
  T("automotivo", "montadora", "Montadora de veículos", {
    capex: [1500, 3000], jobs: 1.3, jobsBuild: 0.5, energia_mw: 40, agua_m3_dia: 2500, caminhoes_dia: 300, terreno_ha: 120,
    qualificacao: "tecnica", months: [3, 18, 12], taxYieldPct: 0.5, gdpLift: 4, slots: [1, 2], minScore: 55, needsLand: true,
    elim: { porte: 0.35, logistica: 0.45, qualificacao: 0.45 },
    weights: { logistica: 0.3, qualificacao: 0.25, porte: 0.15, emprego: 0.1, energia: 0.1, terreno: 0.1 },
    externalities: ["trafego_pesado", "fornecedores_locais"],
  }),
  T("automotivo", "autopecas", "Fábrica de autopeças", {
    capex: [80, 200], jobs: 3, jobsBuild: 0.8, energia_mw: 6, agua_m3_dia: 300, caminhoes_dia: 40, terreno_ha: 10,
    qualificacao: "tecnica", months: [2, 8, 6], taxYieldPct: 0.6, gdpLift: 3, slots: [3, 5], minScore: 45,
    elim: { logistica: 0.3, qualificacao: 0.35 },
    weights: { logistica: 0.3, qualificacao: 0.3, emprego: 0.2, energia: 0.1, porte: 0.1 },
    externalities: ["trafego_pesado"],
  }),
  T("data_center", "dc_hiperescala", "Data center de hiperescala", {
    capex: [2000, 5000], jobs: 0.06, jobsBuild: 0.3, energia_mw: 150, agua_m3_dia: 4000, caminhoes_dia: 10, terreno_ha: 40,
    qualificacao: "superior", months: [4, 16, 8], taxYieldPct: 0.35, gdpLift: 8, slots: [1, 2], minScore: 55,
    elim: { energia: 0.6, agua: 0.6, fiscal: 0.3 },
    weights: { energia: 0.35, agua: 0.25, fiscal: 0.15, qualificacao: 0.15, porte: 0.1 },
    externalities: ["consumo_energia", "consumo_agua"],
  }),
  T("data_center", "dc_regional", "Data center regional (borda)", {
    capex: [100, 300], jobs: 0.25, jobsBuild: 0.4, energia_mw: 10, agua_m3_dia: 300, caminhoes_dia: 2, terreno_ha: 3,
    qualificacao: "superior", months: [2, 8, 4], taxYieldPct: 0.4, gdpLift: 6, slots: [3, 5], minScore: 45,
    elim: { energia: 0.45 },
    weights: { energia: 0.35, qualificacao: 0.25, fiscal: 0.15, agua: 0.15, porte: 0.1 },
    externalities: ["consumo_energia"],
  }),
  T("semicondutores", "fab_chips", "Fábrica de semicondutores", {
    capex: [3000, 6000], jobs: 0.25, jobsBuild: 0.3, energia_mw: 100, agua_m3_dia: 8000, caminhoes_dia: 30, terreno_ha: 60,
    qualificacao: "superior", months: [6, 24, 12], taxYieldPct: 0.35, gdpLift: 8, slots: [1, 1], minScore: 60, needsLand: true,
    elim: { qualificacao: 0.55, agua: 0.7, energia: 0.6, porte: 0.4 },
    weights: { qualificacao: 0.35, agua: 0.2, energia: 0.2, porte: 0.1, fiscal: 0.15 },
    externalities: ["consumo_agua", "consumo_energia", "cadeia_alta_tecnologia"],
  }),
  T("semicondutores", "encapsulamento", "Encapsulamento e teste de chips", {
    capex: [200, 500], jobs: 1.2, jobsBuild: 0.4, energia_mw: 15, agua_m3_dia: 800, caminhoes_dia: 10, terreno_ha: 8,
    qualificacao: "tecnica", months: [3, 10, 6], taxYieldPct: 0.45, gdpLift: 5, slots: [2, 3], minScore: 50,
    elim: { qualificacao: 0.45, energia: 0.45 },
    weights: { qualificacao: 0.35, energia: 0.2, logistica: 0.15, agua: 0.15, emprego: 0.15 },
    externalities: ["consumo_energia"],
  }),
  T("eletronicos", "montagem_eletronicos", "Montagem de eletrônicos", {
    capex: [300, 700], jobs: 2.2, jobsBuild: 0.5, energia_mw: 12, agua_m3_dia: 400, caminhoes_dia: 60, terreno_ha: 15,
    qualificacao: "tecnica", months: [2, 10, 6], taxYieldPct: 0.5, gdpLift: 4, slots: [2, 3], minScore: 50,
    elim: { logistica: 0.35, qualificacao: 0.4 },
    weights: { qualificacao: 0.3, logistica: 0.25, emprego: 0.2, energia: 0.15, porte: 0.1 },
    externalities: ["trafego_pesado"],
  }),
  T("eletronicos", "placas", "Fábrica de placas eletrônicas", {
    capex: [60, 150], jobs: 2, jobsBuild: 0.6, energia_mw: 4, agua_m3_dia: 150, caminhoes_dia: 10, terreno_ha: 4,
    qualificacao: "tecnica", months: [2, 6, 4], taxYieldPct: 0.6, gdpLift: 3, slots: [3, 5], minScore: 45,
    elim: { qualificacao: 0.35 },
    weights: { qualificacao: 0.35, emprego: 0.2, energia: 0.2, logistica: 0.15, fiscal: 0.1 },
    externalities: [],
  }),
  T("logistica", "centro_distribuicao", "Centro de distribuição", {
    capex: [150, 400], jobs: 3, jobsBuild: 0.6, energia_mw: 3, agua_m3_dia: 100, caminhoes_dia: 400, terreno_ha: 30,
    qualificacao: "basica", months: [2, 9, 4], taxYieldPct: 0.6, gdpLift: 3, slots: [2, 4], minScore: 45, building: "centro_comercial",
    elim: { logistica: 0.4 },
    weights: { logistica: 0.45, porte: 0.25, terreno: 0.15, emprego: 0.15 },
    externalities: ["trafego_pesado"],
  }),
  T("logistica", "porto_seco", "Porto seco (terminal alfandegado)", {
    capex: [300, 800], jobs: 0.8, jobsBuild: 0.6, energia_mw: 4, agua_m3_dia: 150, caminhoes_dia: 600, terreno_ha: 80,
    qualificacao: "basica", months: [6, 14, 6], taxYieldPct: 0.55, gdpLift: 4, slots: [1, 2], minScore: 55, needsLand: true,
    elim: { logistica: 0.5, porte: 0.3 },
    weights: { logistica: 0.5, porte: 0.2, terreno: 0.2, fiscal: 0.1 },
    externalities: ["trafego_pesado"],
  }),
  T("varejo_digital", "fulfillment", "Centro de fulfillment do varejo digital", {
    capex: [200, 500], jobs: 4, jobsBuild: 0.5, energia_mw: 5, agua_m3_dia: 200, caminhoes_dia: 250, terreno_ha: 25,
    qualificacao: "basica", months: [2, 9, 4], taxYieldPct: 0.6, gdpLift: 3, slots: [2, 3], minScore: 50, building: "centro_comercial",
    elim: { porte: 0.35, logistica: 0.4 },
    weights: { porte: 0.35, logistica: 0.35, emprego: 0.15, qualificacao: 0.15 },
    externalities: ["trafego_pesado"],
  }),
  T("varejo_digital", "last_mile", "Base de entrega de última milha", {
    capex: [20, 60], jobs: 4, jobsBuild: 0.6, energia_mw: 1, agua_m3_dia: 30, caminhoes_dia: 80, terreno_ha: 2,
    qualificacao: "basica", months: [1, 3, 3], taxYieldPct: 0.7, gdpLift: 2, slots: [4, 6], minScore: 40, building: "centro_comercial",
    elim: { porte: 0.2 },
    weights: { porte: 0.4, logistica: 0.4, emprego: 0.2 },
    externalities: ["trafego_urbano"],
  }),
  T("farmaceutico", "fabrica_medicamentos", "Fábrica de medicamentos", {
    capex: [400, 1000], jobs: 0.9, jobsBuild: 0.4, energia_mw: 15, agua_m3_dia: 1500, caminhoes_dia: 30, terreno_ha: 20,
    qualificacao: "superior", months: [4, 14, 8], taxYieldPct: 0.5, gdpLift: 5, slots: [1, 2], minScore: 55,
    elim: { qualificacao: 0.5, agua: 0.6, saneamento: 0.5 },
    weights: { qualificacao: 0.35, agua: 0.2, saneamento: 0.15, logistica: 0.15, fiscal: 0.15 },
    externalities: ["consumo_agua", "efluente_tratado"],
  }),
  T("farmaceutico", "laboratorio_pd", "Laboratório de pesquisa farmacêutica", {
    capex: [80, 200], jobs: 1, jobsBuild: 0.3, energia_mw: 3, agua_m3_dia: 100, caminhoes_dia: 3, terreno_ha: 2,
    qualificacao: "superior", months: [2, 6, 4], taxYieldPct: 0.5, gdpLift: 5, slots: [2, 4], minScore: 45,
    elim: { qualificacao: 0.5 },
    weights: { qualificacao: 0.5, saneamento: 0.15, fiscal: 0.15, porte: 0.2 },
    externalities: ["cadeia_alta_tecnologia"],
  }),
  T("alimentos", "processamento_alimentos", "Indústria de processamento de alimentos", {
    capex: [200, 600], jobs: 2.5, jobsBuild: 0.5, energia_mw: 10, agua_m3_dia: 3000, caminhoes_dia: 150, terreno_ha: 25,
    qualificacao: "basica", months: [3, 10, 6], taxYieldPct: 0.5, gdpLift: 3, slots: [2, 3], minScore: 50,
    elim: { agua: 0.55, logistica: 0.3 },
    weights: { agua: 0.3, logistica: 0.25, emprego: 0.15, saneamento: 0.15, terreno: 0.15 },
    externalities: ["consumo_agua", "trafego_pesado"],
  }),
  T("alimentos", "agroindustria", "Agroindústria de pequeno porte", {
    capex: [50, 150], jobs: 2.5, jobsBuild: 0.6, energia_mw: 3, agua_m3_dia: 600, caminhoes_dia: 30, terreno_ha: 8,
    qualificacao: "basica", months: [2, 6, 4], taxYieldPct: 0.6, gdpLift: 3, slots: [4, 6], minScore: 40,
    elim: {},
    weights: { terreno: 0.25, logistica: 0.25, agua: 0.2, emprego: 0.15, fiscal: 0.15 },
    externalities: ["consumo_agua"],
  }),
  T("energia", "parque_solar", "Parque solar", {
    capex: [500, 1500], jobs: 0.05, jobsBuild: 1, energia_mw: 0, agua_m3_dia: 20, caminhoes_dia: 15, terreno_ha: 300,
    qualificacao: "tecnica", months: [6, 12, 3], taxYieldPct: 0.3, gdpLift: 6, slots: [2, 3], minScore: 45, needsLand: true,
    elim: {},
    weights: { terreno: 0.4, fiscal: 0.25, logistica: 0.2, porte: 0.15 },
    externalities: ["uso_do_solo"],
  }),
  T("energia", "biogas", "Usina de biogás", {
    capex: [100, 300], jobs: 0.3, jobsBuild: 0.6, energia_mw: 0, agua_m3_dia: 100, caminhoes_dia: 30, terreno_ha: 6,
    qualificacao: "tecnica", months: [3, 9, 3], taxYieldPct: 0.4, gdpLift: 4, slots: [3, 4], minScore: 40,
    elim: { saneamento: 0.3 },
    weights: { saneamento: 0.35, terreno: 0.2, fiscal: 0.2, logistica: 0.25 },
    externalities: ["residuos_viram_energia"],
  }),
  T("industria_pesada", "siderurgica", "Usina siderúrgica", {
    capex: [2000, 5000], jobs: 0.6, jobsBuild: 0.4, energia_mw: 200, agua_m3_dia: 10000, caminhoes_dia: 500, terreno_ha: 200,
    qualificacao: "tecnica", months: [6, 24, 12], taxYieldPct: 0.4, gdpLift: 5, slots: [1, 1], minScore: 60, needsLand: true,
    elim: { energia: 0.65, agua: 0.6, logistica: 0.5, porte: 0.35 },
    weights: { energia: 0.25, logistica: 0.25, agua: 0.2, qualificacao: 0.15, terreno: 0.15 },
    externalities: ["trafego_pesado", "consumo_agua", "emissoes"],
  }),
  T("industria_pesada", "cimenteira", "Fábrica de cimento", {
    capex: [500, 1200], jobs: 0.4, jobsBuild: 0.4, energia_mw: 60, agua_m3_dia: 1000, caminhoes_dia: 300, terreno_ha: 80,
    qualificacao: "tecnica", months: [5, 16, 6], taxYieldPct: 0.45, gdpLift: 4, slots: [1, 2], minScore: 55, needsLand: true,
    elim: { logistica: 0.45, energia: 0.5 },
    weights: { logistica: 0.35, energia: 0.25, terreno: 0.25, fiscal: 0.15 },
    externalities: ["trafego_pesado", "emissoes"],
  }),
  T("aeroespacial", "montagem_aeronaves", "Montagem de aeronaves", {
    capex: [1500, 4000], jobs: 0.8, jobsBuild: 0.3, energia_mw: 30, agua_m3_dia: 600, caminhoes_dia: 40, terreno_ha: 100,
    qualificacao: "superior", months: [6, 20, 12], taxYieldPct: 0.4, gdpLift: 6, slots: [1, 1], minScore: 60, needsLand: true,
    elim: { qualificacao: 0.6, porte: 0.45, logistica: 0.45 },
    weights: { qualificacao: 0.4, logistica: 0.2, porte: 0.15, energia: 0.1, terreno: 0.15 },
    externalities: ["cadeia_alta_tecnologia"],
  }),
  T("aeroespacial", "manutencao_aeronaves", "Centro de manutenção de aeronaves", {
    capex: [150, 400], jobs: 1.5, jobsBuild: 0.4, energia_mw: 5, agua_m3_dia: 150, caminhoes_dia: 10, terreno_ha: 15,
    qualificacao: "tecnica", months: [3, 10, 6], taxYieldPct: 0.5, gdpLift: 4, slots: [2, 3], minScore: 50,
    elim: { qualificacao: 0.5, logistica: 0.35 },
    weights: { qualificacao: 0.45, logistica: 0.25, porte: 0.15, fiscal: 0.15 },
    externalities: [],
  }),
  T("tecnologia", "centro_software", "Centro de desenvolvimento de software", {
    capex: [30, 100], jobs: 8, jobsBuild: 0.2, energia_mw: 2, agua_m3_dia: 50, caminhoes_dia: 1, terreno_ha: 1,
    qualificacao: "superior", months: [1, 4, 6], taxYieldPct: 1.2, gdpLift: 5, slots: [3, 5], minScore: 45, building: "centro_comercial",
    elim: { qualificacao: 0.5 },
    weights: { qualificacao: 0.5, porte: 0.2, fiscal: 0.15, saneamento: 0.15 },
    externalities: [],
  }),
  T("tecnologia", "hub_inovacao", "Hub de inovação e startups", {
    capex: [20, 60], jobs: 6, jobsBuild: 0.3, energia_mw: 1, agua_m3_dia: 30, caminhoes_dia: 1, terreno_ha: 1,
    qualificacao: "superior", months: [1, 4, 6], taxYieldPct: 1, gdpLift: 4, slots: [4, 6], minScore: 40, building: "centro_comercial",
    elim: { qualificacao: 0.4 },
    weights: { qualificacao: 0.45, porte: 0.25, fiscal: 0.15, emprego: 0.15 },
    externalities: [],
  }),
]);
const TYPE_OF = Object.freeze(Object.fromEntries(TYPES.map((t) => [t.key, t])));

// Sílabas inventadas: os nomes saem daqui por semente (nenhuma marca real).
const SYL_A = ["Ar", "Bel", "Cal", "Dor", "Eld", "Fen", "Gar", "Hal", "Ilv", "Jor", "Kav", "Lun", "Mar", "Nor", "Orv", "Pral", "Quel", "Rav", "Sol", "Tal", "Ulm", "Ver", "Xal", "Zer"];
const SYL_B = ["vena", "tris", "mond", "quira", "deno", "lume", "rath", "sora", "vik", "tano", "brel", "zia"];

/** Catálogo (60 empresas), igual em toda execução para a mesma semente. */
function buildCatalog(seedTag = "catalogo-2027.2") {
  const rand = rngOf(seedTag);
  const used = new Set();
  const out = [];
  for (const sector of SECTORS) {
    for (let i = 0; i < 5; i++) {
      let name;
      do { name = SYL_A[Math.floor(rand() * SYL_A.length)] + SYL_B[Math.floor(rand() * SYL_B.length)]; } while (used.has(name));
      used.add(name);
      const types = TYPES.filter((t) => t.sector === sector);
      const prefers = Object.keys(types[0].weights)[Math.floor(rand() * Object.keys(types[0].weights).length)];
      out.push(Object.freeze({
        id: `${sector}_${i + 1}`,
        name: `${name} ${NAME_TAIL[sector]}`,
        sector,
        selo: "ficticia",
        prefers, // a empresa dá +0,05 de peso a este fator (perfis distintos no mesmo setor)
        size: ["regional", "nacional", "global"][Math.floor(rand() * 3)],
      }));
    }
  }
  return Object.freeze(out);
}
const CATALOG = buildCatalog();
const COMPANY_OF = Object.freeze(Object.fromEntries(CATALOG.map((c) => [c.id, c])));

/**
 * Os 24 projetos de uma temporada: um por tipo, empresa sorteada no setor,
 * capex/vagas pela semente da temporada; janelas espalhadas pelos dias reais
 * (`days` = dias da temporada), 3 dias (porte pequeno) ou 4 (grande).
 * Saída pura: `{ key, company_id, sector, type, slots, open_day, close_day, seed, spec }`.
 */
function seasonProjects(seasonId, days, market) {
  const rand = rngOf(`mercado:${seasonId}`);
  const order = TYPES.map((t) => ({ t, r: rand() })).sort((a, b) => a.r - b.r).map((x) => x.t);
  const n = order.length;
  return order.map((t, i) => {
    const pr = rngOf(`mercado:${seasonId}:${t.key}`);
    const companies = CATALOG.filter((c) => c.sector === t.sector);
    const company = companies[Math.floor(pr() * companies.length)];
    const capexMi = Math.round(t.capex[0] + pr() * (t.capex[1] - t.capex[0]));
    const slots = t.slots[0] + Math.floor(pr() * (t.slots[1] - t.slots[0] + 1));
    const big = t.minScore >= 55;
    const window = big ? market.windowDaysBig : market.windowDaysSmall;
    const open = 1 + Math.floor((i * Math.max(1, days - window - 2)) / n);
    const jobs = Math.max(5, Math.round(capexMi * t.jobs));
    const spec = {
      type: t.key, label: t.label, sector: t.sector, building: t.building,
      company: { id: company.id, name: company.name, sector: company.sector, selo: company.selo, size: company.size, prefers: company.prefers },
      capex_cents: capexMi * 1e6 * 100,
      jobs, jobs_build: Math.max(5, Math.round(jobs * t.jobsBuild + capexMi * 0.4)),
      demands: { energia_mw: t.energia_mw, agua_m3_dia: t.agua_m3_dia, caminhoes_dia: t.caminhoes_dia, terreno_ha: t.terreno_ha, qualificacao: t.qualificacao },
      months: { licenciamento: t.months[0], obra: t.months[1], rampa: t.months[2] },
      tax_year_cents: Math.round(capexMi * 1e6 * 100 * (t.taxYieldPct / 100)),
      gdp_lift: t.gdpLift, needs_land: t.needsLand, externalities: t.externalities,
      criteria: { eliminatory: Object.entries(t.elim).map(([factor, min]) => ({ factor, label: FACTORS[factor], min })), weights: weightsOf(t, company), min_score: t.minScore },
    };
    return { key: `${seasonId}:${t.key}`, company_id: company.id, sector: t.sector, type: t.key, slots, open_day: open, close_day: open + window, seed: fnv1a(`${seasonId}:${t.key}:proj`), spec };
  });
}

/** Pesos do tipo + o fator preferido da empresa (+0,05), renormalizados. */
function weightsOf(t, company) {
  const w = { ...t.weights };
  if (company && w[company.prefers] != null) w[company.prefers] += 0.05;
  const sum = Object.values(w).reduce((a, b) => a + b, 0);
  return Object.fromEntries(Object.entries(w).map(([k, v]) => [k, round(v / sum, 4)]));
}

// ─── Oferta (validada por cargo e orçamento) ─────────────────────────────────

const OFFER_KEYS = ["infra_cents", "training_monthly_cents", "iss_cut_pts", "iptu_years", "land", "local_hiring_pct"];
/** Tributos que não são do município: oferecer = fora da competência do prefeito. */
const NOT_MUNICIPAL = ["icms_cut_pts", "ipi_cut_pts", "irpj_cut_pts", "pis_cofins_cut_pts", "icms", "ipi", "irpj"];

/**
 * Valida a oferta. Erros: `fora_da_competencia` (tributo estadual/federal),
 * `condicao_ilegal` (ISS abaixo do mínimo de 2%, isenção além do teto, valor
 * negativo), `campo_desconhecido`. Devolve `{ offer, requires_law, renuncia_year_cents, cost }`.
 */
function validateOffer(raw, spec, market) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Envie offer: { … }.", code: "oferta_invalida" };
  const L = market.legal;
  for (const k of Object.keys(raw)) {
    if (NOT_MUNICIPAL.includes(k)) return { error: `${k}: tributo estadual ou federal está fora da competência do prefeito.`, code: "fora_da_competencia" };
    if (!OFFER_KEYS.includes(k)) return { error: `Campo desconhecido na oferta: ${k}.`, code: "campo_desconhecido" };
  }
  const int = (k, lo, hi, illegalMsg) => {
    const v = raw[k] == null ? 0 : Number(raw[k]);
    if (!Number.isInteger(v)) return { error: `${k} deve ser inteiro.`, code: "oferta_invalida" };
    if (v < lo || v > hi) return { error: illegalMsg, code: "condicao_ilegal" };
    return { v };
  };
  const capex = spec.capex_cents;
  const checks = {
    infra_cents: int("infra_cents", 0, Math.floor(capex * (L.infra_max_capex_pct / 100)), `Infraestrutura pública limitada a ${L.infra_max_capex_pct}% do investimento da empresa.`),
    training_monthly_cents: int("training_monthly_cents", 0, Math.floor((capex * (L.training_max_capex_pct / 100)) / market.trainingMonths), `Capacitação limitada a ${L.training_max_capex_pct}% do investimento (em ${market.trainingMonths} meses).`),
    iss_cut_pts: int("iss_cut_pts", 0, L.iss_base_pct - L.iss_min_pct, `O ISS não pode ficar abaixo de ${L.iss_min_pct}% (alíquota mínima legal): corte máximo de ${L.iss_base_pct - L.iss_min_pct} pontos.`),
    iptu_years: int("iptu_years", 0, L.iptu_years_max, `Isenção de IPTU limitada a ${L.iptu_years_max} anos.`),
    local_hiring_pct: int("local_hiring_pct", 0, L.local_hiring_max_pct, `Contratação local exigida de 0 a ${L.local_hiring_max_pct}%.`),
  };
  for (const c of Object.values(checks)) if (c.error) return c;
  if (raw.land != null && typeof raw.land !== "boolean") return { error: "land deve ser true/false.", code: "oferta_invalida" };
  const offer = {
    infra_cents: checks.infra_cents.v, training_monthly_cents: checks.training_monthly_cents.v, iss_cut_pts: checks.iss_cut_pts.v,
    iptu_years: checks.iptu_years.v, land: raw.land === true, local_hiring_pct: checks.local_hiring_pct.v,
  };
  const renuncia = renunciaYear(spec, offer, market);
  return {
    offer,
    requires_law: offer.iss_cut_pts > 0 || offer.iptu_years > 0 || offer.land,
    renuncia_year_cents: renuncia,
    cost: { upfront_cents: offer.infra_cents, monthly_cents: offer.training_monthly_cents, months: market.trainingMonths, renuncia_year_cents: renuncia },
  };
}

/** Receita que o município deixa de arrecadar por ano com os incentivos (operação plena). */
function renunciaYear(spec, offer, market) {
  const L = market.legal;
  const iss = spec.tax_year_cents * market.issShare * (offer.iss_cut_pts / L.iss_base_pct);
  const iptu = offer.iptu_years > 0 ? spec.tax_year_cents * (1 - market.issShare) : 0;
  return Math.round(iss + iptu);
}

// ─── Avaliação da empresa ────────────────────────────────────────────────────

/** Fatores da cidade (0–1 | null) com a origem. A oferta mexe em logística, energia e terreno. */
function cityFactors(snapshot, state, spec, offer = {}) {
  const v = (k) => num(state.values?.[k] ?? snapshot.indicators?.[k]?.value);
  const pop = snapshot.pop || 0;
  const porte = clamp((Math.log10(Math.max(1, pop)) - 3.7) / 2.8, 0, 1);
  const infraBoost = spec ? Math.min(0.3, (3 * (offer.infra_cents || 0)) / spec.capex_cents) : 0;
  const cons = num(state.conservation?.transporte);
  const ideb = v("edu.ideb_af");
  const alfa = v("edu.alfabetizacao");
  const qual = [ideb == null ? null : clamp(ideb / 7, 0, 1), alfa == null ? null : clamp((alfa - 80) / 20, 0, 1)].filter((x) => x != null);
  const agua = v("san.agua");
  const esg = v("san.esgoto");
  const emp = v("eco.emprego_formal");
  const res = v("fis.resultado");
  const f = (value, origin) => ({ value: value == null ? null : round(value, 4), origin: value == null ? "sem_dado" : origin });
  return {
    porte: f(porte, "oficial"),
    agua: f(agua == null ? null : clamp(agua / 100, 0, 1), "simulado"),
    saneamento: f(esg == null ? null : clamp(esg / 100, 0, 1), "simulado"),
    qualificacao: f(qual.length ? qual.reduce((a, b) => a + b, 0) / qual.length : null, "simulado"),
    emprego: f(emp == null ? null : clamp(emp / 40, 0, 1), "simulado"),
    logistica: f(clamp(0.5 * porte + 0.5 * ((cons ?? 50) / 100) + infraBoost, 0, 1), "estimado"),
    energia: f(clamp(0.35 + 0.45 * porte + infraBoost, 0, 1), "estimado"),
    fiscal: f(res == null ? null : clamp((res + 5) / 10, 0, 1), "simulado"),
    terreno: f(offer.land ? 1 : 0.4, "oferta"),
  };
}

/** Valor líquido do pacote para a empresa (centavos): incentivo − contrapartida. */
function packageValue(spec, offer, market) {
  const L = market.legal;
  const iss = spec.tax_year_cents * market.issShare * (offer.iss_cut_pts / L.iss_base_pct) * market.horizonYears;
  const iptu = spec.tax_year_cents * (1 - market.issShare) * Math.min(offer.iptu_years, market.horizonYears);
  const land = offer.land ? spec.capex_cents * market.landValuePct / 100 : 0;
  const hiring = spec.capex_cents * market.hiringCostPerPct * offer.local_hiring_pct;
  return offer.infra_cents + offer.training_monthly_cents * market.trainingMonths + iss + iptu + land - hiring;
}

/**
 * Nota da empresa para uma candidatura: compatibilidade (fatores × pesos) e
 * viabilidade líquida (retorno decrescente), mais o bônus de convite.
 * Eliminado = algum mínimo não atingido (ou sem dado), ou terreno exigido e não oferecido.
 */
function evaluate(spec, factors, offer, { invited = false, market }) {
  const eliminated = [];
  for (const c of spec.criteria.eliminatory) {
    const fv = factors[c.factor]?.value;
    if (fv == null) eliminated.push({ factor: c.factor, label: c.label, min: c.min, value: null, reason: "sem_dado" });
    else if (fv < c.min) eliminated.push({ factor: c.factor, label: c.label, min: c.min, value: fv, reason: "abaixo_do_minimo" });
  }
  if (spec.needs_land && !offer.land) eliminated.push({ factor: "terreno", label: FACTORS.terreno, min: null, value: null, reason: "terreno_exigido" });
  let wSum = 0;
  let acc = 0;
  const missing = [];
  for (const [k, w] of Object.entries(spec.criteria.weights)) {
    const fv = factors[k]?.value;
    if (fv == null) { missing.push(k); continue; }
    wSum += w; acc += w * fv;
  }
  const fit = wSum ? acc / wSum : 0;
  const value = packageValue(spec, offer, market);
  const net = 1 - Math.exp(-Math.max(0, value) / (spec.capex_cents * market.netRefCapexPct / 100));
  const bonus = invited ? market.inviteBonus : 0;
  const score = round(100 * (market.wFit * fit + (1 - market.wFit) * net) + bonus, 2);
  return {
    fit: round(fit, 4), net: round(net, 4), invite_bonus: bonus, score, min_score: spec.criteria.min_score,
    compatible: eliminated.length === 0 && score >= spec.criteria.min_score,
    eliminated, missing, package_value_cents: Math.round(value),
    factors: Object.fromEntries(Object.entries(factors).map(([k, x]) => [k, { label: FACTORS[k], ...x }])),
  };
}

/** Resposta da empresa (mensagem e contraproposta dentro do universo simulado). */
function feedback(spec, ev, offer, factorsFor, market) {
  const name = spec.company.name;
  if (ev.eliminated.length) {
    const e = ev.eliminated[0];
    const why = e.reason === "terreno_exigido" ? "o projeto exige terreno cedido pelo município"
      : e.reason === "sem_dado" ? `não há dado publicado de ${e.label.toLowerCase()}`
        : `${e.label.toLowerCase()} está abaixo do mínimo (${e.value} < ${e.min})`;
    return { message: `A ${name} não pode instalar aqui: ${why}.`, counter: null };
  }
  if (ev.score >= spec.criteria.min_score) {
    return { message: ev.net < 0.25 ? `A ${name} considera a cidade compatível; um pacote de apoio maior aumenta a chance na disputa.` : `A ${name} registrou a proposta e vai comparar com as outras cidades no fim da janela.`, counter: null };
  }
  // Contraproposta: menor infraestrutura que leva à nota mínima (se existir dentro do teto legal).
  const max = Math.floor(spec.capex_cents * (market.legal.infra_max_capex_pct / 100));
  const at = (infra) => evaluate(spec, factorsFor({ ...offer, infra_cents: infra }), { ...offer, infra_cents: infra }, { invited: ev.invite_bonus > 0, market }).score;
  if (at(max) < spec.criteria.min_score) return { message: `A ${name} acha a cidade pouco compatível com o projeto, mesmo com mais infraestrutura.`, counter: null };
  let lo = offer.infra_cents;
  let hi = max;
  for (let i = 0; i < 40 && hi - lo > 100; i++) { const mid = Math.floor((lo + hi) / 2); if (at(mid) >= spec.criteria.min_score) hi = mid; else lo = mid; }
  const counter = Math.ceil(hi / 100000) * 100000; // arredonda para R$ 1.000
  return { message: `A ${name} faz uma contraproposta: infraestrutura de acesso de R$ ${(Math.min(counter, max) / 100).toLocaleString("pt-BR")} torna a proposta viável.`, counter: { infra_cents: Math.min(counter, max) } };
}

/** Convite (prospecção passiva): cidade compatível sem pacote nenhum e com encaixe alto. */
function invites(spec, factors, market) {
  const base = { infra_cents: 0, training_monthly_cents: 0, iss_cut_pts: 0, iptu_years: 0, land: !!spec.needs_land, local_hiring_pct: 0 };
  const ev = evaluate(spec, factors, base, { invited: false, market });
  return ev.eliminated.length === 0 && ev.fit >= market.inviteFit;
}

/**
 * Fila da resolução: só compatíveis, nota desc, desempate auditável por
 * sha256(semente do projeto : id da candidatura) asc.
 */
function rankBids(project, bids) {
  return bids
    .filter((b) => b.evaluation && b.evaluation.compatible)
    .map((b) => ({ ...b, tiebreak: sha(`${project.seed}:${b.id}`) }))
    .sort((a, b) => b.evaluation.score - a.evaluation.score || (a.tiebreak < b.tiebreak ? -1 : a.tiebreak > b.tiebreak ? 1 : 0));
}

// ─── Implantação (motor do mês) ──────────────────────────────────────────────

/** Registro do projeto ganho no estado da cidade (vale do mês seguinte). */
function awardRecord(project, bid, month) {
  const s = project.spec;
  return {
    id: String(project.id), bid_id: String(bid.id), key: project.key, type: s.type, label: s.label, sector: s.sector, building: s.building,
    company: { id: s.company.id, name: s.company.name, selo: s.company.selo },
    start: month + 1, months: s.months, capex_cents: s.capex_cents, jobs: s.jobs, jobs_build: s.jobs_build,
    tax_year_cents: s.tax_year_cents, gdp_lift: s.gdp_lift, demands: s.demands,
    offer: bid.offer, paid_infra_cents: 0,
  };
}

/** Fase e progresso de um projeto num mês. */
function phaseOf(p, m) {
  const age = m - p.start;
  const { licenciamento: L, obra: B, rampa: R } = p.months;
  if (age < 0) return { phase: "contratado", frac: 0, age };
  if (age < L) return { phase: "licenciamento", frac: 0, age };
  if (age < L + B) return { phase: "obra", frac: 0, age, build: (age - L + 1) / B };
  if (age < L + B + R) return { phase: "rampa", frac: (age - L - B + 1) / R, age };
  return { phase: "operacao", frac: 1, age };
}

/**
 * Um mês do mercado na cidade (muta `s.market` e a conservação do
 * transporte). Devolve os fluxos em reais (o motor lança no ledger),
 * o crescimento do PIB e os pontos por indicador.
 */
function stepMarket(snapshot, s, m, market) {
  const out = { income: 0, infra: 0, training: 0, gdp: 0, points: {} };
  if (!s.market || !s.market.projects.length) return out;
  const pop = snapshot.pop || 1;
  const addPts = (k, v) => { out.points[k] = (out.points[k] || 0) + v; };
  for (const p of s.market.projects) {
    const ph = phaseOf(p, m);
    const { licenciamento: L, obra: B, rampa: R } = p.months;
    const o = p.offer;
    if (ph.age >= 0 && ph.age < L + B && o.infra_cents) {
      const due = ph.age === L + B - 1 ? o.infra_cents - p.paid_infra_cents : Math.round(o.infra_cents / (L + B));
      p.paid_infra_cents += due;
      out.infra += due / 100;
    }
    if (ph.age >= 0 && ph.age < market.trainingMonths && o.training_monthly_cents) out.training += o.training_monthly_cents / 100;
    const local = 0.5 + 0.5 * (o.local_hiring_pct / market.legal.local_hiring_max_pct);
    const infraCover = Math.min(1, o.infra_cents / (p.capex_cents * market.infraCoverCapexPct / 100));
    let jobs = 0;
    if (ph.phase === "obra") {
      jobs = p.jobs_build;
      out.income += (p.capex_cents / 100) * (market.issObraPct / 100) / B; // ISS sobre a obra
    } else if (ph.frac > 0) {
      jobs = p.jobs * ph.frac;
      const opAge = ph.age - L - B;
      const issPart = market.issShare * (1 - o.iss_cut_pts / market.legal.iss_base_pct);
      const iptuPart = opAge < o.iptu_years * 12 ? 0 : 1 - market.issShare;
      out.income += ((p.tax_year_cents / 100) / 12) * ph.frac * (issPart + iptuPart);
      if (ph.phase === "rampa") out.gdp += Math.min(market.gdpCap, p.gdp_lift * (p.jobs / pop)) / R;
      const water = Math.min(market.waterPtsCap, 100 * (p.demands.agua_m3_dia / (pop * 0.15)) * market.waterPressure);
      addPts("san.agua", -water * ph.frac * (1 - infraCover));
    }
    addPts("eco.emprego_formal", (100 * jobs * local) / pop);
    const trucks = ph.phase === "obra" ? Math.max(p.demands.caminhoes_dia, 20) : p.demands.caminhoes_dia * ph.frac;
    if (s.conservation && s.conservation.transporte != null && trucks > 0) {
      const drop = Math.min(market.trafficCap, (trucks / (pop / 1000)) * market.trafficPerTruck) * (1 - 0.5 * infraCover);
      s.conservation.transporte = round(clamp(s.conservation.transporte - drop, 0, 100), 2);
    }
    p.phase = ph.phase;
    p.jobs_now = Math.round(jobs);
  }
  return out;
}

/** Infraestrutura prometida que ainda vai sair do caixa (entra na reserva do Legislativo). */
function unpaidInfraCents(state) {
  return (state.market?.projects || []).reduce((a, p) => a + Math.max(0, (p.offer.infra_cents || 0) - (p.paid_infra_cents || 0)), 0);
}

/** Renúncia anual já comprometida pelos projetos da cidade. */
function committedRenunciaCents(state, market) {
  return (state.market?.projects || []).reduce((a, p) => a + renunciaYear({ tax_year_cents: p.tax_year_cents }, p.offer, market), 0);
}

/** Projetos da cidade como a API devolve (com fase, progresso e valor residual). */
function cityProjects(state) {
  const m = state.month;
  return (state.market?.projects || []).map((p) => {
    const ph = phaseOf(p, m);
    const { licenciamento: L, obra: B, rampa: R } = p.months;
    const progress = clamp((m - p.start + 1) / (L + B + R), 0, 1);
    const built = ph.phase === "obra" ? ph.build : ["rampa", "operacao"].includes(ph.phase) ? 1 : 0;
    return {
      id: p.id, key: p.key, type: p.type, label: p.label, sector: p.sector, building: p.building, company: p.company,
      phase: ph.phase, progress: round(progress, 3), since_month: p.start, operating_from: p.start + L + B,
      jobs: p.jobs, jobs_now: p.jobs_now ?? 0, capex_cents: p.capex_cents,
      residual_value_cents: ph.phase === "operacao" ? null : Math.round(p.capex_cents * built),
      offer: p.offer,
    };
  });
}

module.exports = {
  FACTORS, SECTORS, SECTOR_LABEL, TYPES, TYPE_OF, CATALOG, COMPANY_OF,
  buildCatalog, seasonProjects, weightsOf, validateOffer, renunciaYear, cityFactors, packageValue, evaluate, feedback, invites,
  rankBids, awardRecord, phaseOf, stepMarket, unpaidInfraCents, committedRenunciaCents, cityProjects, OFFER_KEYS, NOT_MUNICIPAL,
};
