// src/politics/simulator/model-2027-2.js
// MODELO "2027.2" do Simulador de Governo: o 2027.1 inteiro, mais três coisas.
//
//   1. AÇÕES DE SETOR (fatia A3, hospital piloto). São cartas como os programas,
//      só que de um prédio. Têm custo de implantação e de manutenção em
//      R$/hab, atraso, rampa e, quando dependem do hospital, efeito limitado
//      pela lotação (`capacityBound`).
//   2. ESTADO DO SETOR SAÚDE: leitos (CNES) e atenção básica são a capacidade;
//      internações × permanência são a demanda.
//   3. LEDGER PÚBLICO EM CENTAVOS (`LEDGER`): todo mês, cada real que entra ou
//      sai do caixa vira um lançamento origem → destino. O caixa começa em 0
//      ("resultado acumulado desde a posse"), porque o saldo de caixa real não
//      vem publicado. O PIB nunca entra no caixa.
//
// O 2027.1 continua congelado em `model.js`. Este só vale nas temporadas
// criadas depois dele (rules.js).

const M1 = require("./model");

const VERSION = "2027.2";

/** Ações do hospital. Custos em R$/hab: implantação total (`setup`, espalhada
 * em `setupMonths`) e manutenção por mês (`upkeep`). Efeitos em faixas, como
 * nos programas. `requiresLaw` = vira projeto de lei (fatia A4); sem lei, é ato
 * de rotina dentro da margem da pasta. `stay` = corte na permanência média. */
const A = (key, label, o) => Object.freeze({
  key, label, sector: "saude", building: "hospital", kind: "action", competence: "atencao_basica", minLevel: 1, ...o,
});
const ACTIONS = Object.freeze([
  A("contratar_medicos", "Contratar médicos e enfermagem", {
    setup: 1, setupMonths: 1, upkeep: 2, requiresLaw: true,
    effects: [
      { to: "sau.internacoes_evitaveis", bands: 0.4, lag: 3, ramp: 9, capacityBound: true },
      { to: "sau.mortalidade_infantil", bands: 0.25, lag: 6, ramp: 12, capacityBound: true },
      { to: "sau.atencao_basica", bands: 0.3, lag: 2, ramp: 6 },
    ],
  }),
  A("abastecimento", "Garantir remédios e insumos", {
    setup: 0, setupMonths: 1, upkeep: 1, requiresLaw: false,
    effects: [
      { to: "sau.internacoes_evitaveis", bands: 0.3, lag: 1, ramp: 3, capacityBound: true },
      { to: "sau.mortalidade_infantil", bands: 0.1, lag: 3, ramp: 6, capacityBound: true },
    ],
  }),
  A("gestao_leitos", "Regulação e gestão de leitos", {
    setup: 2, setupMonths: 2, upkeep: 0.3, requiresLaw: false,
    stay: { cut: 0.12, lag: 2, ramp: 6 },
    effects: [{ to: "sau.internacoes_evitaveis", bands: 0.1, lag: 3, ramp: 6 }],
  }),
  A("manutencao", "Manutenção de equipamentos e leitos parados", {
    setup: 3, setupMonths: 3, upkeep: 0.5, requiresLaw: false,
    effects: [{ to: "sau.disponibilidade", bands: 0.15, lag: 3, ramp: 6 }],
  }),
  A("ampliar_leitos", "Ampliar a ala de internação", {
    setup: 80, setupMonths: 18, upkeep: 1.2, requiresLaw: true,
    effects: [{ to: "sau.disponibilidade", bands: 0.8, lag: 18, ramp: 6 }],
  }),
]);

/** Hipóteses do setor (não calibradas; ver calibrationNotes). */
const SECTORS = Object.freeze({
  saude: Object.freeze({
    building: "hospital",
    avgStayDays: 5,             // permanência média de uma internação SUS
    admissionsPerCapita: 0.055, // internações/hab/ano quando o SIH não tem a cidade
    targetOccupancy: 0.85,      // acima disto o hospital perde rendimento
    minFactor: 0.4,             // pior rendimento de uma ação com o hospital lotado
    metrics: Object.freeze(["sau.disponibilidade", "sau.atencao_basica", "sau.internacoes_evitaveis", "sau.mortalidade_infantil"]),
  }),
});

/** Teto físico dos leitos: perto dele, cada leito novo rende menos (saturação). */
const BOUNDS = Object.freeze({ ...M1.BOUNDS, "sau.disponibilidade": [0, 6] });

const MODEL = Object.freeze({
  ...M1,
  VERSION,
  ACTIONS,
  SECTORS,
  BOUNDS,
  LEDGER: true,
  /** Legislativo (fatia A4). Limiar e pesos da nota branda; `creditPct` = linha
   * de crédito em % da receita anual somada ao caixa no portão de caixa;
   * `magnitudeRef` = pontos de mudança acumulada (12 meses) que custam 50 da nota;
   * `viabilityPerPoint` = quanto cada ponto de nota projetada vale na viabilidade. */
  LEGISLATIVE: Object.freeze({
    threshold: 50, amendBand: 15, creditPct: 3, magnitudeRef: 10, viabilityPerPoint: 5,
    weights: Object.freeze({ viabilidade: 0.35, magnitude: 0.25, coerencia: 0.2, apoio: 0.2 }),
  }),
  calibrationNotes: `${M1.calibrationNotes} 2027.2: ações do hospital, lotação (internações × 5 dias ÷ leitos; meta de 85%) e ledger em centavos, também como hipóteses de jogo.`,
});

module.exports = MODEL;
