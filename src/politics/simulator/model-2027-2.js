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
// criadas depois dele (rules.js). As fatias A6 e A7 (12/12/2026) ainda ampliaram ESTE
// modelo, antes de qualquer temporada jogá-lo (a 1ª é a 2027-01): outros 9
// setores, conservação, nível com histerese e bairros sintéticos. Depois de
// 01/01/2027, mudança aqui = versão nova.

const M1 = require("./model");

const VERSION = "2027.2";

/** Ações do hospital. Custos em R$/hab: implantação total (`setup`, espalhada
 * em `setupMonths`) e manutenção por mês (`upkeep`). Efeitos em faixas, como
 * nos programas. `requiresLaw` = vira projeto de lei (fatia A4); sem lei, é ato
 * de rotina dentro da margem da pasta. `stay` = corte na permanência média. */
const A = (key, label, o) => Object.freeze({
  key, label, sector: "saude", building: "hospital", kind: "action", competence: "atencao_basica", minLevel: 1, ...o,
});
/** Ação de outro setor (fatia A6). `conserve` = pontos de conservação do
 * prédio por mês enquanto ligada (depois do `lag` do primeiro efeito, ou do
 * próprio `conserveLag`); a conservação cai `CONSERVATION.decay` por mês. */
const X = (sector, building, competence) => (key, label, o) => Object.freeze({
  key, label, sector, building, kind: "action", competence, minLevel: 1, effects: [], ...o,
});
const EDU = X("educacao", "escola", "educacao_infantil_fundamental");
const HAB = X("habitacao", "bairros", "zoneamento");
const IND = X("industria", "polo_industrial", "incentivo_municipal");
const COM = X("comercio", "centro_comercial", "incentivo_municipal");
const ADM = X("administracao", "prefeitura", "iptu_iss_taxas");
const TRA = X("transporte", "transporte", "transporte_municipal");
const SEG = X("seguranca", "seguranca", "guarda_municipal");
const SAN = X("saneamento", "saneamento", "saneamento_concessao");
const RUR = X("rural", "rural", "incentivo_municipal");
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
    setup: 3, setupMonths: 3, upkeep: 0.5, requiresLaw: false, conserve: 1.2, conserveLag: 3,
    effects: [{ to: "sau.disponibilidade", bands: 0.15, lag: 3, ramp: 6 }],
  }),
  A("ampliar_leitos", "Ampliar a ala de internação", {
    setup: 80, setupMonths: 18, upkeep: 1.2, requiresLaw: true,
    effects: [{ to: "sau.disponibilidade", bands: 0.8, lag: 18, ramp: 6 }],
  }),
  // ── Fatia A6: os outros setores (3+ ações cada; hipóteses de jogo) ──
  EDU("reforco_escolar", "Reforço escolar no contraturno", {
    setup: 2, setupMonths: 2, upkeep: 1.5,
    effects: [{ to: "edu.ideb_ai", bands: 0.3, lag: 6, ramp: 12 }, { to: "edu.ideb_af", bands: 0.2, lag: 9, ramp: 12 }, { to: "edu.evasao", bands: 0.2, lag: 3, ramp: 6 }],
  }),
  EDU("formacao_professores", "Formação continuada de professores", {
    setup: 4, setupMonths: 4, upkeep: 1,
    effects: [{ to: "edu.ideb_ai", bands: 0.3, lag: 12, ramp: 12 }, { to: "edu.ideb_af", bands: 0.3, lag: 12, ramp: 18 }],
  }),
  EDU("eja_alfabetizacao", "Alfabetização de jovens e adultos", {
    setup: 3, setupMonths: 2, upkeep: 1,
    effects: [{ to: "edu.alfabetizacao", bands: 0.4, lag: 12, ramp: 24 }],
  }),
  EDU("reforma_escolas", "Reforma e manutenção das escolas", {
    setup: 30, setupMonths: 12, upkeep: 0.3, requiresLaw: true, conserve: 1.2, conserveLag: 3,
    effects: [{ to: "edu.evasao", bands: 0.1, lag: 12, ramp: 6 }],
  }),
  HAB("urbanizacao", "Pavimentação e drenagem dos bairros", {
    setup: 50, setupMonths: 18, upkeep: 0.5, requiresLaw: true, conserve: 1, conserveLag: 6,
    effects: [{ to: "san.lixo", bands: 0.2, lag: 18, ramp: 6 }, { to: "san.agua", bands: 0.2, lag: 18, ramp: 6 }],
  }),
  HAB("busca_ativa_social", "Busca ativa do CRAS nos bairros", {
    setup: 2, setupMonths: 2, upkeep: 1.5,
    effects: [{ to: "ass.pobreza", bands: 0.3, lag: 6, ramp: 12 }],
  }),
  HAB("zeladoria", "Zeladoria e coleta nos bairros", {
    setup: 1, setupMonths: 1, upkeep: 1, conserve: 0.8, conserveLag: 1,
    effects: [{ to: "san.lixo", bands: 0.3, lag: 2, ramp: 4 }],
  }),
  IND("infraestrutura_polo", "Infraestrutura do distrito industrial", {
    setup: 40, setupMonths: 12, upkeep: 0.5, requiresLaw: true, conserve: 1, conserveLag: 6, gdp: 0.0002, gdpLag: 12,
    effects: [{ to: "eco.emprego_formal", bands: 0.3, lag: 12, ramp: 12 }],
  }),
  IND("qualificacao_profissional", "Qualificação profissional", {
    setup: 3, setupMonths: 2, upkeep: 1, gdp: 0.0001, gdpLag: 9,
    effects: [{ to: "eco.emprego_formal", bands: 0.3, lag: 6, ramp: 12 }],
  }),
  IND("licenca_rapida", "Licença rápida para indústria (desburocratização)", {
    setup: 2, setupMonths: 3, upkeep: 0.2, ownRevenue: 0.005, ownRevenueLag: 6, gdp: 0.0001, gdpLag: 6,
    effects: [{ to: "eco.emprego_formal", bands: 0.15, lag: 6, ramp: 6 }],
  }),
  COM("sala_empreendedor", "Sala do Empreendedor (abrir empresa em um dia)", {
    setup: 1, setupMonths: 1, upkeep: 0.3, ownRevenue: 0.005, ownRevenueLag: 6,
    effects: [{ to: "eco.emprego_formal", bands: 0.15, lag: 3, ramp: 6 }],
  }),
  COM("revitalizacao_centro", "Revitalização do centro comercial", {
    setup: 25, setupMonths: 9, upkeep: 0.5, requiresLaw: true, conserve: 1, conserveLag: 3, gdp: 0.0001, gdpLag: 9,
    effects: [{ to: "eco.emprego_formal", bands: 0.1, lag: 9, ramp: 6 }],
  }),
  COM("compras_locais", "Compras públicas de pequenos negócios locais", {
    setup: 0, setupMonths: 1, upkeep: 0.5,
    effects: [{ to: "eco.emprego_formal", bands: 0.15, lag: 3, ramp: 6 }],
  }),
  ADM("governo_digital", "Governo digital (serviços pela internet)", {
    setup: 6, setupMonths: 6, upkeep: 0.3, ownRevenue: 0.01, ownRevenueLag: 6, conserve: 0.5, conserveLag: 6,
  }),
  ADM("recadastramento_iptu", "Recadastramento imobiliário do IPTU", {
    setup: 3, setupMonths: 4, upkeep: 0.1, ownRevenue: 0.02, ownRevenueLag: 9,
  }),
  ADM("manutencao_predios", "Manutenção dos prédios públicos", {
    setup: 4, setupMonths: 3, upkeep: 0.4, conserve: 1.2, conserveLag: 1,
  }),
  TRA("tapa_buraco", "Manutenção das vias (tapa-buraco)", {
    setup: 2, setupMonths: 1, upkeep: 1, conserve: 1.5, conserveLag: 1,
  }),
  TRA("renovacao_frota", "Renovação da frota de ônibus", {
    setup: 30, setupMonths: 12, upkeep: 0.5, requiresLaw: true, conserve: 1, conserveLag: 12,
    effects: [{ to: "eco.emprego_formal", bands: 0.1, lag: 12, ramp: 6 }],
  }),
  TRA("semaforos", "Semáforos e sinalização", {
    setup: 8, setupMonths: 6, upkeep: 0.3, conserve: 0.5, conserveLag: 6, gdp: 0.00005, gdpLag: 6,
  }),
  SEG("iluminacao_led", "Iluminação pública em LED", {
    setup: 15, setupMonths: 6, upkeep: 0.3, requiresLaw: true, conserve: 1, conserveLag: 6,
    effects: [{ to: "seg.homicidios", bands: 0.2, lag: 6, ramp: 12 }],
  }),
  SEG("videomonitoramento", "Videomonitoramento das praças e escolas", {
    setup: 10, setupMonths: 6, upkeep: 0.5,
    effects: [{ to: "seg.homicidios", bands: 0.2, lag: 6, ramp: 12 }],
  }),
  SEG("prevencao_juventude", "Esporte e cultura para a juventude (prevenção)", {
    setup: 2, setupMonths: 2, upkeep: 1,
    effects: [{ to: "seg.homicidios", bands: 0.2, lag: 12, ramp: 18 }, { to: "edu.evasao", bands: 0.1, lag: 6, ramp: 12 }],
  }),
  SAN("caca_vazamentos", "Caça-vazamentos e manutenção das redes", {
    setup: 3, setupMonths: 3, upkeep: 0.5, conserve: 1.2, conserveLag: 3,
    effects: [{ to: "san.agua", bands: 0.15, lag: 6, ramp: 6 }],
  }),
  SAN("coleta_seletiva", "Coleta seletiva e ecopontos", {
    setup: 2, setupMonths: 2, upkeep: 1,
    effects: [{ to: "san.lixo", bands: 0.3, lag: 3, ramp: 6 }],
  }),
  SAN("ligacoes_esgoto", "Ligações domiciliares de esgoto", {
    setup: 40, setupMonths: 18, upkeep: 0.5, requiresLaw: true,
    effects: [{ to: "san.esgoto", bands: 0.5, lag: 18, ramp: 12 }, { to: "san.tratamento", bands: 0.2, lag: 18, ramp: 12 }, { to: "sau.mortalidade_infantil", bands: 0.1, lag: 24, ramp: 12 }],
  }),
  RUR("estradas_vicinais", "Estradas vicinais", {
    setup: 20, setupMonths: 9, upkeep: 0.5, requiresLaw: true, conserve: 1.5, conserveLag: 3, gdp: 0.0001, gdpLag: 9,
  }),
  RUR("assistencia_tecnica", "Assistência técnica ao produtor rural", {
    setup: 1, setupMonths: 1, upkeep: 0.8, gdp: 0.0001, gdpLag: 9,
    effects: [{ to: "eco.emprego_formal", bands: 0.1, lag: 9, ramp: 12 }],
  }),
  RUR("cisternas", "Poços e cisternas na zona rural", {
    setup: 10, setupMonths: 6, upkeep: 0.2,
    effects: [{ to: "san.agua", bands: 0.2, lag: 6, ramp: 6 }],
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
    envelope: "saude",
  }),
  // Fatia A6. `metrics` = indicadores do retrato que contam para o nível;
  // `info` = mostrados sem cor (não entram no nível); `envelope` = de onde sai a verba.
  educacao: Object.freeze({ building: "escola", envelope: "educacao",
    metrics: Object.freeze(["edu.ideb_ai", "edu.ideb_af", "edu.alfabetizacao", "edu.evasao", "edu.creches"]) }),
  habitacao: Object.freeze({ building: "bairros", envelope: "assistencia",
    metrics: Object.freeze(["san.agua", "san.esgoto", "san.lixo", "ass.pobreza"]) }),
  industria: Object.freeze({ building: "polo_industrial", envelope: "economia",
    metrics: Object.freeze(["eco.emprego_formal"]), info: Object.freeze(["eco.vab_industria", "eco.empresas"]) }),
  comercio: Object.freeze({ building: "centro_comercial", envelope: "economia",
    metrics: Object.freeze(["eco.emprego_formal"]), info: Object.freeze(["eco.vab_servicos", "eco.salario_medio"]) }),
  administracao: Object.freeze({ building: "prefeitura", envelope: "maquina",
    metrics: Object.freeze(["fis.resultado", "fis.pessoal_rcl", "fis.dcl_rcl", "fis.investimento_pct"]) }),
  transporte: Object.freeze({ building: "transporte", envelope: "transporte", metrics: Object.freeze([]) }),
  seguranca: Object.freeze({ building: "seguranca", envelope: "seguranca", metrics: Object.freeze(["seg.homicidios"]) }),
  saneamento: Object.freeze({ building: "saneamento", envelope: "saneamento",
    metrics: Object.freeze(["san.agua", "san.esgoto", "san.tratamento", "san.lixo"]) }),
  rural: Object.freeze({ building: "rural", envelope: "economia", metrics: Object.freeze([]), info: Object.freeze(["eco.vab_agro"]) }),
});

/** Conservação dos prédios (fatia A6), 0–100, só visual e de alerta: não entra
 * na nota. Começa ESTIMADA pela capacidade de investimento do retrato (a rede
 * física real não vem publicada): `start + perInvPoint × (invest% − 5)`, entre
 * `min` e `max`. Cai `decay` por mês; as ações de manutenção repõem. */
const CONSERVATION = Object.freeze({ start: 60, perInvPoint: 2, min: 35, max: 80, decay: 0.5, low: 40, critical: 25 });

/** Nível visual 1–5 (fatia A6). Qualidade composta q ∈ [0,1] = média da régua
 * dos indicadores (peso `wIndicators`) + conservação (resto). Cortes entre os
 * níveis em `cuts`; histerese = para mudar, q precisa passar `hysteresis` do corte. */
const LEVELS = Object.freeze({ cuts: Object.freeze([0.2, 0.4, 0.6, 0.8]), hysteresis: 0.04, wIndicators: 0.75, saturationPenalty: 0.15 });
/** RPG A4 (ampliação do 2027.2 antes de 31/12/2026): desenvolvimento do setor,
 * hipótese de jogo. Pontos = ptsPerQuality × ganho de qualidade (0–1) acima da
 * marca já paga; perda só depois de persistMonths meses seguidos de queda.
 * Nível a cada perLevel pontos (1–5), teto maxPoints. Não entra na nota. */
const DEVELOPMENT = Object.freeze({ perLevel: 1000, ptsPerQuality: 10000, persistMonths: 2, maxPoints: 5000 });

/** Bairros sintéticos: quantos (pela população) e quanto cada um desvia da média. */
const NEIGHBORHOODS = Object.freeze({ perPop: 25000, min: 3, max: 8, spreadBands: 0.6 });

/** Teto físico dos leitos: perto dele, cada leito novo rende menos (saturação). */
const BOUNDS = Object.freeze({ ...M1.BOUNDS, "sau.disponibilidade": [0, 6] });

const MODEL = Object.freeze({
  ...M1,
  VERSION,
  ACTIONS,
  SECTORS,
  CONSERVATION,
  LEVELS,
  DEVELOPMENT,
  NEIGHBORHOODS,
  BOUNDS,
  LEDGER: true,
  /** População e confiança (fatia A8), hipóteses de jogo. Alvo da popularidade
   * = popBase + popPerQuality × qualidade média dos setores − perAlert por
   * alerta aberto (até alertCap) − taxUpPerPt por ponto de imposto a mais
   * (até taxCap); a base anda `alphaPop` do caminho por mês (confiança
   * `alphaTrust`, reputação `alphaReputation`). Eventos entram na memória curta
   * (cai `memDecay` por mês), com teto `impulseCap` por evento e `dayCap` por
   * dia. Na Câmara, o apoio = 60 + apoioPerGov × (governabilidade − 50). */
  POPULATION: Object.freeze({
    popBase: 20, popPerQuality: 60, perAlert: 1.5, alertCap: 12, taxUpPerPt: 0.8, taxCap: 15, taxDownPerPt: 0.4, min: 5, max: 95,
    commitPrior: 4, trustPerCommit: 40, wTrustPop: 0.4, trustPerPenalty: 3,
    alphaPop: 0.25, alphaTrust: 0.08, alphaReputation: 0.05, memDecay: 0.5,
    wGovTrust: 0.6, businessPerWin: 6, businessPerTrust: 0.3, impulseCap: 4, dayCap: 8, lowPopularity: 35, apoioPerGov: 0.6,
  }),
  /** Patrimônio virtual e ética (fatia A9), hipóteses de jogo. Salário
   * fictício do cargo por mês simulado; um dilema a cada `every` meses a partir
   * de `first` (deslocado até `jitter`), com `answerMonths` para responder
   * (sem resposta = recusa). Benefício = `benefitPctOfRevenue`% da receita
   * anual (entre min e max, em reais); custo público = benefício ×
   * `publicCostMult`, pago no mês seguinte; o prédio perde `conservationPts`.
   * Chance de responsabilização = detectBase + detectPerPrior por benefício já
   * aceito antes (até detectMax); auditoria entre auditLagMin e auditLagMax
   * meses. Multa = fineMult × benefício; inelegível para promoção por
   * `ineligibleSeasons` temporadas. */
  ETHICS: Object.freeze({
    salaryCents: 1_800_000, first: 5, every: 8, jitter: 3, answerMonths: 5,
    benefitPctOfRevenue: 0.05, benefitMin: 20_000, benefitMax: 400_000, publicCostMult: 3, conservationPts: 4,
    detectBase: 0.5, detectPerPrior: 0.15, detectMax: 0.95, auditLagMin: 4, auditLagMax: 10,
    fineMult: 0.5, ineligibleSeasons: 1, reportTrust: 2, detectPop: 3, detectTrust: 4,
  }),
  /** Carreira (fatia A10). XP só por marco validado no servidor (nunca por
   * clique, login ou publicação), com teto por temporada (`cap`) e chave única
   * por usuário (anti-farming). Nível: XP mínimo do nível L = levelBase × L × (L − 1)
   * (L2 = 250, L3 = 750, L4 = 1500…). `topPct` = recorte da conquista "entre os
   * melhores" (mínimo 1 posição). Promoção: top 1 nacional elegível da temporada. */
  CAREER: Object.freeze({
    levelBase: 125, levelMax: 99, topPct: 10, goodScore: 70, veteranMandates: 3,
    milestones: Object.freeze({
      posse: Object.freeze({ xp: 50, cap: 1 }),
      ano_de_mandato: Object.freeze({ xp: 100, cap: 4 }),
      mandato_concluido: Object.freeze({ xp: 300, cap: 1 }),
      lei_aprovada: Object.freeze({ xp: 40, cap: 10 }),
      entrega_concluida: Object.freeze({ xp: 30, cap: 10 }),
      alerta_resolvido: Object.freeze({ xp: 15, cap: 12 }),
      projeto_empresa: Object.freeze({ xp: 80, cap: 3 }),
      setor_subiu: Object.freeze({ xp: 60, cap: 8 }), // RPG A4: setor subiu de nível de desenvolvimento
    }),
  }),
  /** Mercado de empresas (fatia A7). Hipóteses de jogo, não calibradas.
   * `legal`: ISS base 5% e mínimo legal 2% (corte máx. 3 pontos), IPTU isento
   * até 10 anos, infraestrutura até 20% do investimento, capacitação até 1%.
   * Nota da empresa = 100 × (wFit × compatibilidade + (1 − wFit) × viabilidade)
   * + bônus de convite; viabilidade = 1 − e^(−pacote ÷ netRefCapexPct% do capex).
   * Renúncia (ISS+IPTU) acumulada ≤ renunciaMaxPctOwn% da receita própria
   * (compensação, LRF art. 14) — checada pela Câmara no dia da resolução. */
  MARKET: Object.freeze({
    legal: Object.freeze({ iss_base_pct: 5, iss_min_pct: 2, iptu_years_max: 10, infra_max_capex_pct: 20, training_max_capex_pct: 1, local_hiring_max_pct: 70 }),
    windowDaysBig: 4, windowDaysSmall: 3, maxOpenBids: 3, maxRevisions: 3,
    wFit: 0.7, netRefCapexPct: 6, inviteBonus: 2, inviteFit: 0.6, horizonYears: 10,
    issShare: 0.7, landValuePct: 2, hiringCostPerPct: 0.0004, trainingMonths: 12, renunciaMaxPctOwn: 3,
    issObraPct: 0.4, gdpCap: 0.05, infraCoverCapexPct: 5, waterPressure: 0.1, waterPtsCap: 5, trafficPerTruck: 0.02, trafficCap: 0.6,
  }),
  /** Legislativo (fatia A4). Limiar e pesos da nota branda; `creditPct` = linha
   * de crédito em % da receita anual somada ao caixa no portão de caixa;
   * `magnitudeRef` = pontos de mudança acumulada (12 meses) que custam 50 da nota;
   * `viabilityPerPoint` = quanto cada ponto de nota projetada vale na viabilidade. */
  LEGISLATIVE: Object.freeze({
    threshold: 50, amendBand: 15, creditPct: 3, magnitudeRef: 10, viabilityPerPoint: 5,
    weights: Object.freeze({ viabilidade: 0.35, magnitude: 0.25, coerencia: 0.2, apoio: 0.2 }),
  }),
  calibrationNotes: `${M1.calibrationNotes} 2027.2: ações do hospital, lotação (internações × 5 dias ÷ leitos; meta de 85%) e ledger em centavos, também como hipóteses de jogo. A6: ações dos outros 9 setores, conservação dos prédios (estimada) e bairros sintéticos, também hipóteses. A7: mercado de 60 empresas fictícias (pesos, mínimos, arrecadação, água e trânsito dos projetos), hipóteses de jogo. A8: popularidade, confiança e os efeitos dos eventos, hipóteses de jogo (sem pesquisa de opinião real). A9: salário fictício, valores e chances dos dilemas éticos, hipóteses de jogo (patrimônio virtual, sem conversão real). A10: XP, tetos e conquistas da carreira, cosméticos (não mexem na nota).`,
});

module.exports = MODEL;
