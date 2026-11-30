// src/politics/simulator/contracts.js
// "Freelandoo — Simulador de Governo": os CONTRATOS da etapa futura.
//
// ⚠️ NÃO HÁ MOTOR AQUI, e não há tabela no banco (o pedido proíbe tabela vazia
// e infraestrutura para cumprir lista). Este arquivo fixa as formas e as
// regras que o motor vai ter que respeitar, para a comunidade e o front já
// nascerem falando a mesma língua. Spec §4 Q17.
//
// Três invariantes que o motor herda:
//   1. DADO OFICIAL É SÓ LEITURA. O estado inicial é um RETRATO copiado de
//      `tb_pol_observation`; nenhum resultado do jogo escreve em tb_pol_*.
//   2. A CIDADE INICIAL É A DE RESIDÊNCIA (tb_user_municipio), congelada na
//      inscrição da temporada. Não existe escolha livre para fins competitivos.
//   3. RESULTADO REPRODUZÍVEL: mesma versão do modelo + mesma semente + mesmas
//      decisões = mesmo resultado. IA pode EXPLICAR, nunca produzir número.

/** Temporada: 1 mês real = 4 anos simulados (48 meses de jogo). */
const SEASON = Object.freeze({ realDays: 30, simulatedYears: 4, simulatedMonthsPerRealDay: 48 / 30 });

/**
 * Os 5 níveis da carreira. Regional e macrorregional são categorias DO JOGO
 * (não existem como cargo no Brasil). `territory` diz o recorte do IBGE:
 *   municipio → tb_ibge_municipio
 *   regiao    → região geográfica intermediária (cod_rgint)
 *   uf        → estado
 *   macro     → grande região (N, NE, CO, SE, S)
 *   brasil    → União
 */
const LEVELS = Object.freeze([
  {
    level: 1, key: "prefeito", label: "Prefeito virtual", territory: "municipio",
    competences: ["iptu_iss_taxas", "educacao_infantil_fundamental", "atencao_basica", "saneamento_concessao",
      "transporte_municipal", "zoneamento", "guarda_municipal", "incentivo_municipal"],
  },
  {
    level: 2, key: "gestor_regional", label: "Gestor regional", territory: "regiao",
    competences: ["consorcio_intermunicipal", "saude_regional", "residuos_regionais", "transporte_intermunicipal"],
  },
  {
    level: 3, key: "governador", label: "Governador virtual", territory: "uf",
    competences: ["icms_ipva", "ensino_medio", "hospitais_regionais", "policia_militar_civil", "rodovias_estaduais",
      "saneamento_estadual"],
  },
  {
    level: 4, key: "gestor_macro", label: "Gestor macrorregional", territory: "macro",
    competences: ["desenvolvimento_regional", "infraestrutura_logistica", "fundos_regionais"],
  },
  {
    level: 5, key: "presidente", label: "Presidente virtual", territory: "brasil",
    competences: ["tributos_federais", "previdencia", "transferencias_constitucionais", "politica_monetaria_contexto",
      "programas_sociais_federais", "policia_federal", "ensino_superior"],
  },
]);

/**
 * Promoção ao fim da temporada: avança quem fica no topo do ranking do seu
 * território, medido pela EVOLUÇÃO relativa ao ponto de partida e ajustado à
 * dificuldade estrutural (cidade pobre não começa atrás). Os demais ficam.
 */
const PROMOTION = Object.freeze({ topPercent: 10, minParticipants: 5, keepHistory: true });

/** Componentes da pontuação (pesos definidos pela versão do modelo). */
const SCORE_COMPONENTS = Object.freeze([
  "crescimento_economico", "produtividade", "emprego_renda", "educacao", "saude", "seguranca",
  "saneamento", "sustentabilidade_fiscal", "reducao_pobreza", "capacidade_investimento",
]);

/**
 * @typedef {object} SimulationModelVersion
 * @property {string} id               ex.: "2027.1"
 * @property {CausalRelationship[]} relationships
 * @property {Record<string, number>} scoreWeights  SCORE_COMPONENTS → peso
 * @property {string} calibrationNotes  evidência usada (referências)
 *
 * @typedef {object} CausalRelationship
 * @property {string} from             ex.: "invest.saneamento"
 * @property {string} to               ex.: "san.esgoto"
 * @property {number} elasticity       efeito por unidade
 * @property {number} lagMonths        efeito atrasado
 * @property {"linear"|"diminishing"} shape   retornos decrescentes
 * @property {number} stdError         incerteza estatística
 * @property {number} maintenanceCost  custo recorrente por unidade instalada
 *
 * @typedef {object} PolicyDefinition
 * @property {string} key
 * @property {number} minLevel         competência mínima (LEVELS.level)
 * @property {string} competence       uma das `competences` do nível
 * @property {{min:number,max:number}} budget
 * @property {boolean} needsLegislature
 *
 * @typedef {object} PolicyDecision
 * @property {string} sessionId
 * @property {string} policyKey
 * @property {number} amount
 * @property {number} simulatedMonth
 *
 * @typedef {object} SimulationSeason
 * @property {string} id
 * @property {string} startsAt
 * @property {string} endsAt
 * @property {string} modelVersion
 *
 * @typedef {object} SimulationSession     uma instância independente da cidade por jogador
 * @property {string} id
 * @property {string} seasonId
 * @property {string} idUser
 * @property {number} level
 * @property {number} territoryCode        cod IBGE (nível 1) / cod_rgint / uf / macro / 0
 * @property {number} seed
 * @property {Record<string, number>} snapshot   retrato oficial na inscrição (somente leitura)
 *
 * @typedef {object} SimulationEvent  { sessionId, simulatedMonth, kind, payload }
 * @typedef {object} SimulationResult { sessionId, score, components: Record<string, number>, auditHash }
 * @typedef {object} RankingEntry     { seasonId, territory, territoryCode, idUser, score, position }
 * @typedef {object} PoliticalCareer  { idUser, level, seasonsPlayed, promotions, achievements: string[] }
 */

/** O jogador pode executar esta política no nível dele? (Regra pura, já testável.) */
function canExecute(level, policy) {
  const lv = LEVELS.find((l) => l.level === Number(level));
  if (!lv || !policy) return false;
  if (Number(level) < Number(policy.minLevel)) return false;
  return lv.competences.includes(policy.competence);
}

module.exports = { SEASON, LEVELS, PROMOTION, SCORE_COMPONENTS, canExecute };
