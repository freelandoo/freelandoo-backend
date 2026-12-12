// src/politics/simulator/model.js
// MODELO "2027.1" do Simulador de Governo — nível 1 (Prefeito virtual).
//
// É só tabela: o motor (`engine.js`) lê daqui e não tem número de regra
// escondido. Mudar um número = versão nova do modelo (resultado antigo
// continua reproduzível com a versão dele).
//
// Unidade comum dos efeitos: a FAIXA da regra do indicador (|verde − amarelo|).
// "+1 faixa" = andar, no sentido bom, a distância entre o limite amarelo e o
// verde daquele indicador. Assim IDEB (faixa de 1 ponto) e esgoto (faixa de 30
// pontos percentuais) falam a mesma língua.
//
// Gasto: `perBand` = R$ por habitante ACUMULADOS acima do retrato (com
// depreciação) para andar ~1 faixa; o efeito cresce em log (retorno
// decrescente) e chega com `lag` meses de atraso. Gastar abaixo do retrato
// acumula estoque negativo: o indicador piora do mesmo jeito.

const VERSION = "2027.1";

/** Os 9 envelopes do orçamento (competências do prefeito). */
const ENVELOPES = Object.freeze([
  { key: "educacao", competence: "educacao_infantil_fundamental", from: ["spend.educacao", "edu.gasto"], defaultShare: 25 },
  { key: "saude", competence: "atencao_basica", from: ["spend.saude", "sau.gasto"], defaultShare: 22 },
  { key: "saneamento", competence: "saneamento_concessao", from: ["spend.saneamento", "san.gasto"], defaultShare: 2 },
  { key: "seguranca", competence: "guarda_municipal", from: ["seg.gasto"], defaultShare: 1 },
  { key: "transporte", competence: "transporte_municipal", from: ["spend.transporte"], defaultShare: 3 },
  { key: "assistencia", competence: "iptu_iss_taxas", from: ["ass.gasto"], defaultShare: 3 },
  { key: "economia", competence: "incentivo_municipal", from: ["spend.subsidios_empresas", "spend.turismo"], sum: true, defaultShare: 0.5 },
  { key: "obras", competence: "zoneamento", from: ["spend.investimentos"], defaultShare: 7 },
  // A máquina é o resto da despesa (administração, legislativo, previdência…).
  { key: "maquina", competence: "iptu_iss_taxas", from: null, defaultShare: 30 },
]);

/** Pisos legais. Base legal exata (impostos + transferências) não vem separada
 * na DCA: o piso do jogo é min(lei, retrato), para cidade não nascer multada. */
const FLOORS = Object.freeze({ educacao: 25, saude: 15 });
const LIMITS = Object.freeze({ pessoalRcl: 54, deficitPct: -3, maquinaMinOfBase: 0.5, maquinaEfficiencyOfBase: 0.7, tolerance: 0.5 });

/** Peso de folha de cada envelope (para pessoal ÷ RCL). */
const PAYROLL_WEIGHT = Object.freeze({
  maquina: 0.6, educacao: 0.6, saude: 0.5, seguranca: 0.8, assistencia: 0.4,
  saneamento: 0.1, transporte: 0.1, economia: 0.05, obras: 0.05,
});

const DEPRECIATION = 0.01; // por mês, sobre o estoque de gasto extra

/** Relações gasto → indicador. */
const R = (from, to, perBand, lag) => Object.freeze({ from, to, perBand, lag });
const RELATIONSHIPS = Object.freeze([
  R("educacao", "edu.ideb_ai", 500, 12),
  R("educacao", "edu.ideb_af", 700, 18),
  R("educacao", "edu.evasao", 300, 6),
  R("educacao", "edu.creches", 250, 6),
  R("educacao", "edu.alfabetizacao", 2000, 24),
  R("saude", "sau.atencao_basica", 200, 3),
  R("saude", "sau.mortalidade_infantil", 400, 9),
  R("saude", "sau.internacoes_evitaveis", 300, 6),
  R("saude", "sau.disponibilidade", 600, 12),
  R("saneamento", "san.agua", 300, 9),
  R("saneamento", "san.esgoto", 300, 12),
  R("saneamento", "san.tratamento", 250, 12),
  R("saneamento", "san.lixo", 150, 3),
  R("saneamento", "sau.mortalidade_infantil", 1200, 12),
  R("seguranca", "seg.homicidios", 250, 6),
  R("assistencia", "sau.mortalidade_infantil", 1500, 6),
  R("assistencia", "edu.evasao", 1200, 6),
  R("assistencia", "seg.homicidios", 1500, 12),
  R("transporte", "eco.emprego_formal", 1500, 6),
  R("economia", "eco.emprego_formal", 400, 6),
  R("obras", "eco.emprego_formal", 800, 3),
]);

/** Economia: PIB cresce a tendência + o que o jogador faz. Por mês. */
const ECONOMY = Object.freeze({
  trend: 0.0015,                 // ~1,8% ao ano
  perObras: 0.00002,             // por R$/hab/mês extra em obras (lag 6)
  perEconomia: 0.00003,          // por R$/hab/mês extra em desenvolvimento (lag 6)
  perTaxPoint: -0.00002,         // por ponto % de aumento de IPTU/ISS
  lag: 6,
  taxRevenueElasticity: 0.9,     // +10% de alíquota = +9% de arrecadação própria
  employmentFromGdp: 0.6,        // emprego formal acompanha 60% do desvio do PIB
  maxTaxDelta: 20,
});

/** Programas (cartas). Custos em R$/hab; efeitos em faixas, em rampa. */
const P = (key, competence, o) => Object.freeze({ key, competence, minLevel: 1, ...o });
const PROGRAMS = Object.freeze([
  P("creche_mutirao", "educacao_infantil_fundamental", {
    setup: 60, setupMonths: 6, upkeep: 2,
    effects: [{ to: "edu.creches", bands: 1.5, lag: 6, ramp: 12 }],
  }),
  P("busca_ativa", "educacao_infantil_fundamental", {
    setup: 5, setupMonths: 2, upkeep: 1,
    effects: [{ to: "edu.evasao", bands: 1, lag: 3, ramp: 6 }, { to: "edu.ideb_af", bands: 0.3, lag: 12, ramp: 24 }],
  }),
  P("saude_familia", "atencao_basica", {
    setup: 20, setupMonths: 4, upkeep: 4,
    effects: [
      { to: "sau.atencao_basica", bands: 1, lag: 3, ramp: 12 },
      { to: "sau.internacoes_evitaveis", bands: 0.8, lag: 9, ramp: 18 },
      { to: "sau.mortalidade_infantil", bands: 0.5, lag: 12, ramp: 24 },
    ],
  }),
  P("concessao_esgoto", "saneamento_concessao", {
    setup: 0, setupMonths: 1, upkeep: 0, cashIn: 30,
    effects: [{ to: "san.esgoto", bands: 0.6, lag: 12, ramp: 36 }, { to: "san.tratamento", bands: 1, lag: 12, ramp: 36 }],
  }),
  P("guarda_iluminacao", "guarda_municipal", {
    setup: 25, setupMonths: 6, upkeep: 2,
    effects: [{ to: "seg.homicidios", bands: 0.6, lag: 6, ramp: 12 }],
  }),
  P("corredor_onibus", "transporte_municipal", {
    setup: 80, setupMonths: 12, upkeep: 1, gdp: 0.0002, gdpLag: 12,
    effects: [{ to: "eco.emprego_formal", bands: 0.4, lag: 12, ramp: 18 }],
  }),
  P("incentivo_iss", "incentivo_municipal", {
    setup: 0, setupMonths: 1, upkeep: 0, ownRevenue: -0.03, gdp: 0.0003, gdpLag: 6,
    effects: [{ to: "eco.emprego_formal", bands: 0.6, lag: 6, ramp: 12 }],
  }),
  P("regularizacao", "zoneamento", {
    setup: 10, setupMonths: 6, upkeep: 0.5, ownRevenue: 0.02, ownRevenueLag: 12,
    effects: [{ to: "san.agua", bands: 0.3, lag: 12, ramp: 24 }],
  }),
]);
const PROGRAM_OFF_DECAY = 0.02; // por mês, depois de desligado

/**
 * Imprevistos. A chance é sorteada pela semente da cidade×temporada, nunca
 * pelo que o jogador fez: todos que jogam a mesma cidade enfrentam os mesmos.
 * A 1ª opção é a padrão (vale se o jogador não responder até o próximo tique).
 * `shock` em faixas (negativo = piora), decai `SHOCK_DECAY` por mês.
 */
const E = (key, weight, options) => Object.freeze({ key, weight, options: Object.freeze(options) });
const EVENTS = Object.freeze([
  E("enchente", 3, [
    { key: "adiar", shock: { "san.lixo": -0.5, "sau.internacoes_evitaveis": -0.3, "san.agua": -0.2 } },
    { key: "reconstruir", cost: 40 },
  ]),
  E("queda_repasse", 3, [
    { key: "absorver", transfers: { mult: 0.92, months: 6 } },
    { key: "endividar", transfers: { mult: 0.92, months: 6 }, debt: 20 },
  ]),
  E("greve_professores", 2, [
    { key: "negociar", shock: { "edu.ideb_af": -0.2, "edu.evasao": -0.3 } },
    { key: "reajuste", baseRaise: { educacao: 0.03 } },
  ]),
  E("surto_dengue", 3, [
    { key: "nada", shock: { "sau.internacoes_evitaveis": -0.5, "sau.mortalidade_infantil": -0.2 } },
    { key: "mutirao", cost: 15 },
  ]),
  E("crise_economica", 2, [
    { key: "austeridade", gdpShock: { total: -0.015, months: 6 } },
    { key: "estimulo", gdpShock: { total: -0.015, months: 6 }, cost: 20, shock: { "eco.emprego_formal": 0.3 } },
  ]),
  E("fabrica_nova", 2, [
    { key: "recusar" },
    { key: "incentivar", ownRevenue: -0.01, gdpShock: { total: 0.01, months: 12 }, shock: { "eco.emprego_formal": 0.5 } },
  ]),
  E("onda_violencia", 2, [
    { key: "nada", shock: { "seg.homicidios": -0.4 } },
    { key: "forca_tarefa", cost: 10, shock: { "seg.homicidios": 0.1 } },
  ]),
  E("seca", 2, [
    { key: "nada", shock: { "san.agua": -0.3 } },
    { key: "carro_pipa", cost: 8 },
  ]),
  E("verba_extra", 2, [
    { key: "caixa", cashIn: 15 },
    { key: "obras", cashIn: 15, extra: { obras: 15 } },
  ]),
  E("escandalo_contrato", 1, [
    { key: "ignorar", penalty: 30 },
    { key: "auditoria", cost: 3 },
  ]),
]);
const EVENT_CHANCE = 0.08; // por mês, quando não há imprevisto pendente
const SHOCK_DECAY = 0.02;

/** Ruído igual para todos da mesma cidade×temporada (desvio em faixas, por mês). */
const NOISE_BANDS = 0.005;

/** Componentes da pontuação (SCORE_COMPONENTS dos contratos) → indicadores. */
const SCORE_MAP = Object.freeze({
  educacao: ["edu.ideb_ai", "edu.ideb_af", "edu.alfabetizacao", "edu.evasao", "edu.creches"],
  saude: ["sau.mortalidade_infantil", "sau.atencao_basica", "sau.disponibilidade", "sau.internacoes_evitaveis"],
  seguranca: ["seg.homicidios"],
  saneamento: ["san.agua", "san.esgoto", "san.tratamento", "san.lixo"],
  emprego_renda: ["eco.emprego_formal"],
  crescimento_economico: ["sim.pib_crescimento"],
  produtividade: ["sim.produtividade"],
  sustentabilidade_fiscal: ["fis.resultado", "fis.pessoal_rcl", "fis.dcl_rcl"],
  capacidade_investimento: ["fis.investimento_pct"],
  reducao_pobreza: ["ass.pobreza"],
});
const SCORE_WEIGHTS = Object.freeze({
  educacao: 0.15, saude: 0.15, seguranca: 0.1, saneamento: 0.1, emprego_renda: 0.1,
  crescimento_economico: 0.08, produtividade: 0.05, sustentabilidade_fiscal: 0.12,
  capacidade_investimento: 0.05, reducao_pobreza: 0.1,
});
/** Pseudo-indicadores do jogo (crescimento acima da tendência, em p.p. em 4 anos). */
const PSEUDO_BANDS = Object.freeze({ "sim.pib_crescimento": 4, "sim.produtividade": 2 });
const SCORE = Object.freeze({
  maxBands: 3,
  difficulty: { green: 1, yellow: 1.25, red: 1.5 },
  scale: 100,
  penaltyPerMonth: 1,
});

/** Limites físicos dos valores. */
const BOUNDS = Object.freeze({
  "edu.ideb_ai": [0, 10], "edu.ideb_af": [0, 10],
  "fis.resultado": [-100, 100], "fis.pessoal_rcl": [0, 200], "fis.dcl_rcl": [0, 1000],
});

const MODEL = Object.freeze({
  VERSION, ENVELOPES, FLOORS, LIMITS, PAYROLL_WEIGHT, DEPRECIATION, RELATIONSHIPS, ECONOMY,
  PROGRAMS, PROGRAM_OFF_DECAY, EVENTS, EVENT_CHANCE, SHOCK_DECAY, NOISE_BANDS,
  SCORE_MAP, SCORE_WEIGHTS, PSEUDO_BANDS, SCORE, BOUNDS,
  months: 48,
  calibrationNotes:
    "Versão inicial de jogo, NÃO calibrada estatisticamente: ordens de grandeza escolhidas para que +10% de gasto sustentado por 2 anos mova cerca de 1/3 de faixa. Calibração com séries das cidades reais é a fatia 6.",
});

module.exports = MODEL;
