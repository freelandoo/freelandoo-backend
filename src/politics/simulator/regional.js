// src/politics/simulator/regional.js — Simulador 3D, fatia A11: governador e presidente.
//
// PURO (sem banco, sem rede). Três coisas:
//   1. CARGO de cada jogador na temporada (`roleFor`): promovido a presidente →
//      presidente; promovido a governador, ou governador/presidente na temporada
//      anterior → governador (o cargo acumula; o presidente cumpre UMA temporada e
//      volta ao pool de governadores com título); senão prefeito. O estado do
//      governador é a UF da cidade de origem do jogador (a do mandato que o
//      promoveu), registrada na sessão.
//   2. MATRIZ DE COMPETÊNCIAS (`officeOf`, `competenceCheck`): o que cada esfera
//      pode decidir, o Legislativo certo (Câmara Municipal, Assembleia
//      Legislativa, Câmara Legislativa do DF, Congresso Nacional), o tributo da
//      própria base (sem duplicar a mesma base em duas esferas). O DF acumula as
//      competências de estado e de município. Instituições autônomas (Banco
//      Central, Judiciário, tribunais de contas) são restrições, nunca botões.
//   3. RETRATO ESTADUAL/FEDERAL (`statusFromEnte`, `coverage`, `panorama`): do
//      SICONFI do PRÓPRIO ente, nunca a soma de municípios. Faltou dado =
//      cinza; faltou o essencial (população ou receita) = lacuna, sem instância.
//
// No MVP as instâncias são independentes: nenhum efeito fiscal cruzado entre
// esferas e nenhuma transferência simulada entre elas.

const { buildStatus } = require("../../utils/politicsStatus");

const SELO = "SIMULAÇÃO";
const ROLE_ORDER = Object.freeze(["prefeito", "governador", "presidente"]);
const ROLE_LABEL = Object.freeze({ prefeito: "Prefeito(a)", governador: "Governador(a)", presidente: "Presidente" });

/** As 27 UFs (código IBGE) e a União. */
const UFS = Object.freeze([
  [11, "RO", "Rondônia", "N"], [12, "AC", "Acre", "N"], [13, "AM", "Amazonas", "N"], [14, "RR", "Roraima", "N"],
  [15, "PA", "Pará", "N"], [16, "AP", "Amapá", "N"], [17, "TO", "Tocantins", "N"],
  [21, "MA", "Maranhão", "NE"], [22, "PI", "Piauí", "NE"], [23, "CE", "Ceará", "NE"], [24, "RN", "Rio Grande do Norte", "NE"],
  [25, "PB", "Paraíba", "NE"], [26, "PE", "Pernambuco", "NE"], [27, "AL", "Alagoas", "NE"], [28, "SE", "Sergipe", "NE"], [29, "BA", "Bahia", "NE"],
  [31, "MG", "Minas Gerais", "SE"], [32, "ES", "Espírito Santo", "SE"], [33, "RJ", "Rio de Janeiro", "SE"], [35, "SP", "São Paulo", "SE"],
  [41, "PR", "Paraná", "S"], [42, "SC", "Santa Catarina", "S"], [43, "RS", "Rio Grande do Sul", "S"],
  [50, "MS", "Mato Grosso do Sul", "CO"], [51, "MT", "Mato Grosso", "CO"], [52, "GO", "Goiás", "CO"], [53, "DF", "Distrito Federal", "CO"],
].map(([cod, uf, nome, regiao]) => Object.freeze({ cod, uf, nome, regiao, esfera: "E" })));
const UNIAO = Object.freeze({ cod: 1, uf: "BR", nome: "Brasil", regiao: "BR", esfera: "U" });
const UF_BY_COD = new Map(UFS.map((u) => [u.cod, u]));
const UF_BY_SIGLA = new Map(UFS.map((u) => [u.uf, u]));

const ufOfMunicipio = (cod) => UF_BY_COD.get(Math.floor(Number(cod) / 100000)) || null;
const enteOf = (cod) => (Number(cod) === 1 ? UNIAO : UF_BY_COD.get(Number(cod)) || null);
const enteName = (e) => (e.esfera === "M" ? `Município de ${e.nome}` : e.cod === 1 ? "União (Governo Federal)" : e.uf === "DF" ? "Distrito Federal" : `Estado de ${e.nome}`);

// ─── Matriz de competências ───────────────────────────────────────────────────
// Ações e programas do modelo 2027.2 que NÃO cabem na esfera (o resto cabe).
// Base: CF arts. 21–30 e 144 (serviços locais e IPTU/ISS = município; ensino
// médio, polícia, saneamento regional e rodovias = estado; programas nacionais
// e financiamento = União). Execução local nunca é da União.
const MUNICIPAL_ONLY_ACTIONS = ["iluminacao_led", "tapa_buraco", "semaforos", "coleta_seletiva", "estradas_vicinais", "licenca_rapida",
  "sala_empreendedor", "revitalizacao_centro", "recadastramento_iptu", "zeladoria"];
const MUNICIPAL_ONLY_PROGRAMS = ["creche_mutirao", "guarda_iluminacao", "incentivo_iss"];
const NOT_FEDERAL_ACTIONS = [...MUNICIPAL_ONLY_ACTIONS, "reforco_escolar", "reforma_escolas", "videomonitoramento", "renovacao_frota",
  "caca_vazamentos", "manutencao"];
const NOT_FEDERAL_PROGRAMS = [...MUNICIPAL_ONLY_PROGRAMS, "corredor_onibus", "regularizacao"];

const RESTRICOES = Object.freeze({
  prefeito: ["Juros (Selic), câmbio e moeda são do Banco Central: fora do jogo municipal.", "Polícias Civil e Militar são do estado: a prefeitura age em prevenção, iluminação e guarda."],
  governador: ["Juros (Selic) e câmbio são do Banco Central, autônomo: não há botão para isso.", "Serviço local (iluminação pública, zeladoria, IPTU/ISS) é do município."],
  presidente: ["O Banco Central é autônomo: a Selic e o câmbio entram como cenário, nunca como decisão do jogador.", "A União não executa serviço municipal nem estadual (escola, posto, rua): age por programa nacional e financiamento.", "Decisões do Judiciário e dos tribunais de contas são restrições, não botões."],
});

/** O cargo do jogador para a UF/ente dado: casa legislativa, documentos, tributo e o que pode decidir. */
function officeOf(role, ente) {
  const r = ROLE_ORDER.includes(role) ? role : "prefeito";
  const df = r === "governador" && ente?.uf === "DF";
  const base = {
    prefeito: {
      esfera: "municipal", casa: "Câmara Municipal (simulação)", cargo: "Prefeito(a) virtual",
      ato: { prefix: "PORTARIA", label: "Ato administrativo (portaria)", noun: "portaria" },
      tributo: { label: "IPTU e ISS", texto: "das alíquotas de IPTU e ISS" },
      forbidden: { actions: [], programs: [] }, market: true,
    },
    governador: {
      esfera: df ? "distrital" : "estadual",
      casa: df ? "Câmara Legislativa do Distrito Federal (simulação)" : `Assembleia Legislativa do ${enteName(ente || { uf: "", nome: "" })} (simulação)`,
      cargo: "Governador(a) virtual",
      ato: { prefix: "DECRETO", label: "Ato do Executivo (decreto)", noun: "decreto" },
      tributo: df ? { label: "ICMS, IPVA, ISS e IPTU", texto: "das alíquotas de ICMS, IPVA, ISS e IPTU (o DF acumula as bases de estado e de município)" }
        : { label: "ICMS e IPVA", texto: "das alíquotas de ICMS e IPVA" },
      // O DF acumula as competências de estado e de município (CF art. 32 §1º).
      forbidden: df ? { actions: [], programs: [] } : { actions: MUNICIPAL_ONLY_ACTIONS, programs: MUNICIPAL_ONLY_PROGRAMS },
      market: false,
    },
    presidente: {
      esfera: "federal", casa: "Congresso Nacional (simulação)", cargo: "Presidente virtual",
      ato: { prefix: "DECRETO", label: "Ato do Executivo (decreto)", noun: "decreto" },
      tributo: { label: "IR e IPI", texto: "das alíquotas de IR e IPI" },
      forbidden: { actions: NOT_FEDERAL_ACTIONS, programs: NOT_FEDERAL_PROGRAMS }, market: false,
    },
  }[r];
  return {
    role: r, label: ROLE_LABEL[r], ...base, df,
    ente: ente ? { cod: ente.cod, uf: ente.uf, nome: ente.nome, label: enteName(ente), esfera: ente.esfera || "M" } : null,
    restricoes: RESTRICOES[r],
  };
}

/** Uma ação/programa cabe no cargo? `{ allowed, reason }`. */
function allows(office, kind, key) {
  const list = kind === "program" ? office.forbidden.programs : office.forbidden.actions;
  if (!list.includes(key)) return { allowed: true, reason: null };
  return { allowed: false, reason: office.role === "presidente" ? "A União não executa este serviço: é de estado ou município." : "Serviço local: é competência do município." };
}

/**
 * Confere se a mudança (proposta ou prévia) só LIGA o que é da esfera. Desligar
 * é sempre permitido (nada fora da competência chega a estar ligado).
 * null = ok; senão `{ error, statusCode:400, code:"fora_da_competencia", items }`.
 */
function competenceCheck(office, changes = {}) {
  const bad = [];
  for (const k of Array.isArray(changes.actions) ? changes.actions : []) if (!allows(office, "action", String(k)).allowed) bad.push({ kind: "action", key: String(k) });
  for (const k of Array.isArray(changes.programs) ? changes.programs : []) if (!allows(office, "program", String(k)).allowed) bad.push({ kind: "program", key: String(k) });
  if (!bad.length) return null;
  return {
    error: `Fora da competência de ${office.label.toLowerCase()} (${office.esfera}): ${bad.map((b) => b.key).join(", ")}.`,
    statusCode: 400, code: "fora_da_competencia", items: bad,
  };
}

// ─── Regras fiscais por esfera (LRF e Senado) ─────────────────────────────────
// Pessoal ÷ RCL (LRF art. 19, limite global): União 50%, estados e municípios
// 60% (alerta a 90%). Dívida (Res. Senado 40/2001): estados 200% da RCL
// (alerta 180%), municípios 120%; a União não tem limite fixado = sem régua.
const ESFERA_RULES = Object.freeze({
  E: { "fis.pessoal_rcl": { green: 54, yellow: 60 }, "fis.dcl_rcl": { green: 100, yellow: 180 } },
  U: { "fis.pessoal_rcl": { green: 45, yellow: 50 }, "fis.dcl_rcl": null },
});

/**
 * O "status" de um ente no mesmo formato do status municipal (para o motor),
 * só com o que o SICONFI do ente publica + a população oficial. `obs` =
 * [{key, year, value, source_ref, fetched_at}]; `rules` = regras ativas do
 * observatório (as fiscais são trocadas pelas da esfera).
 */
function statusFromEnte({ ente, obs = [], populacao = null, popYear = null, popRef = null, rules = {} }) {
  const r = { ...rules };
  for (const [k, v] of Object.entries(ESFERA_RULES[ente.esfera] || {})) {
    if (v) r[k] = { ...v, version: "esfera" };
    else delete r[k];
  }
  const observations = [...obs];
  if (populacao) observations.push({ key: "pop", year: popYear, value: Number(populacao), source_ref: popRef || "SICONFI /entes (população IBGE)" });
  const st = buildStatus({ observations, rules: r });
  // Sem régua na esfera = sem nota (cinza), mesmo que o catálogo municipal tenha uma.
  for (const a of st.areas) for (const i of a.indicators) {
    if (ESFERA_RULES[ente.esfera] && i.key in ESFERA_RULES[ente.esfera] && !ESFERA_RULES[ente.esfera][i.key]) { i.rule = null; i.color = "gray"; }
  }
  return { ...st, municipio: { cod_municipio: ente.cod, nome: enteName(ente), uf: ente.uf } };
}

/** Quanto do retrato é oficial; o resto da nota é "laboratório" (cinza, não pontua). */
function coverage(snapshot, model) {
  const official = [];
  const missing = [];
  for (const keys of Object.values(model.SCORE_MAP || {})) {
    for (const k of keys) {
      if (k.startsWith("sim.")) continue;
      (snapshot.indicators?.[k]?.value != null ? official : missing).push(k);
    }
  }
  const estimatedEnvelopes = Object.entries(snapshot.base || {}).filter(([, b]) => b.estimated).map(([k]) => k);
  return {
    official, missing, estimated_envelopes: estimatedEnvelopes,
    lab: missing.length > 0,
    note: missing.length
      ? "Indicadores sem base oficial por ente ficam cinza e não pontuam (laboratório rotulado). A nota usa só o que o SICONFI do ente publica e o crescimento simulado."
      : "Todos os indicadores da nota vêm de base oficial do próprio ente.",
  };
}

/** Lacuna essencial: sem população ou sem receita, não há instância (reportar, nunca inventar). */
function essentialGap(snapshot) {
  if (snapshot && !snapshot.error) return null;
  return { error: "O ente não tem população ou receita publicada no SICONFI: não dá para montar o orçamento. Jogue como prefeito(a) enquanto o dado não sai.", statusCode: 422, code: "sem_dados_ente" };
}

const PANORAMA_KEYS = ["pop", "fis.receita_total", "fis.despesa_total", "fis.resultado", "fis.arrecadacao", "fis.transf_total", "fis.pessoal_rcl",
  "fis.dcl_rcl", "fis.investimento_pct", "sau.gasto", "edu.gasto", "seg.gasto", "san.gasto", "ass.gasto"];

/** Painel de um ente: métricas oficiais com fonte e ano (cinza quando não há). */
function panorama(ente, status, { fetchedAt = null, year = null } = {}) {
  const ind = {};
  for (const a of status?.areas || []) for (const i of a.indicators || []) ind[i.key] = i;
  return {
    ente: { cod: ente.cod, uf: ente.uf, nome: ente.nome, label: enteName(ente), regiao: ente.regiao, esfera: ente.esfera },
    year, fetched_at: fetchedAt,
    metrics: PANORAMA_KEYS.map((k) => {
      const i = ind[k];
      const has = i && i.value != null;
      return {
        key: k, label: i?.label || k, unit: i?.unit || null, value: has ? Number(i.value) : null, period: has ? i.year : null,
        origin: has ? "oficial" : null, color: has ? i.color || "gray" : "gray",
        source: has ? (k === "pop" ? "IBGE (cadastro de entes do SICONFI)" : "SICONFI (Tesouro Nacional), DCA do próprio ente") : null,
        source_ref: has ? i.source_ref || null : null,
      };
    }),
  };
}

// ─── Cargo na temporada ──────────────────────────────────────────────────────
/**
 * `promos` = promoções com for_season = a temporada e status promovido, do
 * usuário; `prev` = a sessão dele na temporada anterior (ou null).
 * → `{ role, granted:{role, by}, available:[roles] }`.
 */
function roleFor({ promos = [], prev = null } = {}) {
  const got = (cat) => promos.find((p) => p.category === cat && p.status === "promovido");
  let role = "prefeito";
  let by = null;
  if (got("presidente")) { role = "presidente"; by = "promocao"; }
  else if (got("governador")) { role = "governador"; by = "promocao"; }
  else if (prev && prev.role === "presidente") { role = "governador"; by = "ex_presidente"; }
  else if (prev && prev.role === "governador") { role = "governador"; by = "mandato_anterior"; }
  const available = role === "presidente" ? ["presidente", "governador", "prefeito"] : role === "governador" ? ["governador", "prefeito"] : ["prefeito"];
  return { role, granted: role === "prefeito" ? null : { role, by }, available };
}

/** O ente que o cargo governa: UF da cidade de origem (governador) ou a União. */
function enteFor(role, codMunicipio) {
  if (role === "presidente") return UNIAO;
  if (role === "governador") return ufOfMunicipio(codMunicipio);
  return null;
}

function rules() {
  return {
    roles: ROLE_ORDER.map((r) => ({ role: r, label: ROLE_LABEL[r] })),
    promotion: [
      "Top 1 nacional elegível de prefeitos vira governador(a) na temporada seguinte; o top 1 elegível de governadores vira presidente.",
      "O cargo de governador acumula: quem governou segue governador(a) (pode escolher jogar como prefeito).",
      "O presidente cumpre UMA temporada e volta ao pool de governadores com o título.",
      "O estado do governador é a UF da cidade de origem (a do mandato que o promoveu).",
    ],
    instances: "Instâncias independentes por jogador e temporada, sem efeitos fiscais cruzados entre esferas nem transferências duplicadas.",
    data: "Estados e União usam o SICONFI do próprio ente (DCA/RGF) e a população oficial do cadastro de entes; nunca a soma de municípios. Sem dado = cinza; sem o essencial = lacuna (sem instância).",
    fiscal_rules: { estado: ESFERA_RULES.E, uniao: ESFERA_RULES.U, base: "LRF art. 19 (pessoal) e Resolução do Senado 40/2001 (dívida)." },
  };
}

module.exports = {
  SELO, ROLE_ORDER, ROLE_LABEL, UFS, UNIAO, UF_BY_COD, UF_BY_SIGLA, ESFERA_RULES, MUNICIPAL_ONLY_ACTIONS, NOT_FEDERAL_ACTIONS,
  ufOfMunicipio, enteOf, enteName, officeOf, allows, competenceCheck, statusFromEnte, coverage, essentialGap, panorama, roleFor, enteFor, rules,
};
