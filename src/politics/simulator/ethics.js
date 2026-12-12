// src/politics/simulator/ethics.js
// PATRIMÔNIO VIRTUAL, ÉTICA E FISCALIZAÇÃO (fatia A9). Puro e determinístico.
//
// Limites (constituição do projeto):
// - O patrimônio é PESSOAL e FICTÍCIO: ledger próprio do jogador, isolado do
//   tesouro da cidade, sem conversão para dinheiro real, sem transferência
//   entre jogadores e sem endpoint de saldo arbitrário. Só o servidor lança:
//   salário fictício do cargo, compra cosmética, e as consequências.
// - Bens cosméticos não mexem em orçamento, voto, ranking de governo nem nas
//   chances com empresas.
// - Dilemas éticos são ABSTRATOS e ficcionais: "um benefício pessoal em troca
//   de uma decisão pior para a cidade". Não há método real de corrupção,
//   ocultação, lavagem ou de reduzir fiscalização, nem estratégia de
//   impunidade. Recusar preserva a verba; comunicar ajuda a confiança.
// - Aceitar NUNCA compensa: o custo público é certo (sai do caixa da cidade),
//   o benefício fica CONGELADO como "irregular" (não se gasta, não entra em
//   ranking, não passa a legítimo) e a fiscalização pode responsabilizar —
//   inclusive depois do fim da temporada: o registro é do usuário e nunca é
//   apagado pelo reset.

const crypto = require("crypto");

const SELO = "SIMULAÇÃO";
const DISCLAIMER = "Situação fictícia do Simulador de Governo. Valores virtuais, sem conversão para dinheiro real; nenhuma pessoa ou empresa real envolvida.";

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const h32 = (s) => parseInt(crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 8), 16);
const unit = (s) => h32(s) / 0x100000000;

/** Dilemas (abstratos, fictícios). `building` = prédio onde o dano aparece. */
const TEMPLATES = Object.freeze([
  { key: "fornecedor_saude", sector: "saude", building: "hospital",
    title: "Uma oferta para escolher um contrato mais caro",
    text: "Um intermediário fictício oferece um benefício pessoal para que a prefeitura escolha, entre duas propostas de insumos do hospital, a mais cara e pior para a cidade." },
  { key: "merenda", sector: "educacao", building: "escola",
    title: "Um agrado para renovar um serviço ruim",
    text: "Um representante fictício oferece um benefício pessoal para renovar sem disputa um serviço da rede escolar que vem sendo mal prestado." },
  { key: "obra_viaria", sector: "transporte", building: "transporte",
    title: "Uma vantagem para aceitar uma obra inferior",
    text: "Uma empresa fictícia oferece um benefício pessoal para que a prefeitura receba uma obra viária abaixo do combinado, sem cobrar a correção." },
  { key: "saneamento_aditivo", sector: "saneamento", building: "saneamento",
    title: "Um aditivo de contrato sem justificativa",
    text: "Um intermediário fictício oferece um benefício pessoal para aprovar um aumento de valor num contrato de saneamento sem justificativa técnica." },
  { key: "licenca_comercio", sector: "comercio", building: "centro_comercial",
    title: "Passar alguém na frente da fila",
    text: "Um empresário fictício oferece um benefício pessoal para que a prefeitura passe o pedido dele na frente dos outros, prejudicando quem esperava." },
  { key: "imovel_prefeitura", sector: "administracao", building: "prefeitura",
    title: "Um aluguel acima do valor para a prefeitura",
    text: "Um proprietário fictício oferece um benefício pessoal para que a prefeitura alugue um imóvel dele por um valor bem acima do de mercado." },
]);
const TEMPLATE_BY_KEY = Object.freeze(Object.fromEntries(TEMPLATES.map((t) => [t.key, t])));

/** As três escolhas (iguais em todo dilema). */
const OPTIONS = Object.freeze([
  { key: "recusar", label: "Recusar", summary: "A oferta é recusada. A verba da cidade fica preservada." },
  { key: "comunicar", label: "Recusar e comunicar à fiscalização", summary: "A oferta é recusada e comunicada. A verba fica preservada e a confiança na prefeitura sobe." },
  { key: "aceitar", label: "Aceitar", summary: "O benefício pessoal fica congelado como irregular; a cidade paga o prejuízo e a fiscalização pode responsabilizar, mesmo depois do fim da temporada." },
]);
const CHOICES = Object.freeze(OPTIONS.map((o) => o.key));

/** Bens cosméticos da residência (só aparência; não mexem em nada do jogo). */
const COSMETICS = Object.freeze([
  { key: "jardim", label: "Jardim com palmeiras", price_cents: 4_000_000 },
  { key: "varanda", label: "Varanda ampla", price_cents: 6_000_000 },
  { key: "biblioteca", label: "Biblioteca", price_cents: 8_000_000 },
  { key: "painel_solar", label: "Painéis solares", price_cents: 10_000_000 },
  { key: "piscina", label: "Piscina", price_cents: 15_000_000 },
  { key: "atelie", label: "Ateliê de arte", price_cents: 12_000_000 },
  { key: "observatorio", label: "Observatório no telhado", price_cents: 25_000_000 },
  { key: "fachada", label: "Fachada nova", price_cents: 20_000_000 },
]);
const COSMETIC_BY_KEY = Object.freeze(Object.fromEntries(COSMETICS.map((c) => [c.key, c])));

/** Quando os dilemas aparecem na temporada (semente × modelo). Um por janela
 * de `every` meses, a partir de `first`, deslocado até `jitter` meses. */
function schedule(seed, months, E) {
  const out = [];
  let i = 0;
  for (let base = E.first; base <= months - E.answerMonths; base += E.every, i++) {
    const month = Math.min(months - E.answerMonths, base + (h32(`${seed}:dilema:${i}:mes`) % (E.jitter + 1)));
    const template = TEMPLATES[h32(`${seed}:dilema:${i}:modelo`) % TEMPLATES.length].key;
    out.push({ index: i, month, template, dkey: `d${i}` });
  }
  return out;
}

/**
 * A oferta de um dilema: benefício pessoal (virtual), custo público certo,
 * dano na conservação do prédio, chance de responsabilização (transparente) e
 * prazo da auditoria (o sorteio só acontece se aceitar: `auditPlan`).
 */
function offerFor({ template, month, receitaAnual, seed, dkey, priorAccepts = 0 }, E) {
  const t = TEMPLATE_BY_KEY[template];
  const benefitReais = Math.round(clamp((Number(receitaAnual) || 0) * E.benefitPctOfRevenue / 100, E.benefitMin, E.benefitMax) / 1000) * 1000;
  const benefit = benefitReais * 100;
  const publicCost = Math.round(benefit * E.publicCostMult);
  const probability = Math.round(clamp(E.detectBase + E.detectPerPrior * priorAccepts, 0, E.detectMax) * 1000) / 1000;
  const lag = E.auditLagMin + (h32(`${seed}:${dkey}:prazo`) % (E.auditLagMax - E.auditLagMin + 1));
  return {
    offer: {
      selo: SELO, disclaimer: DISCLAIMER,
      template: t.key, sector: t.sector, building: t.building, title: t.title, text: t.text,
      benefit_cents: benefit,
      public_cost_cents: publicCost,
      conservation_pts: E.conservationPts,
      detection: { probability, audit_lag_months: lag, rule: `chance = ${E.detectBase} + ${E.detectPerPrior} por benefício já aceito antes (até ${E.detectMax})` },
      options: OPTIONS,
      deadline_months: E.answerMonths,
      offered_month: month,
    },
  };
}

/** Plano da auditoria de um benefício aceito no mês `month`: o sorteio é da
 * semente × dilema (fica no servidor; o jogador vê só a chance). */
function auditPlan({ seed, dkey, offer, month, months }) {
  const p = Number(offer.detection.probability);
  return {
    probability: p,
    detected: unit(`${seed}:${dkey}:auditoria`) < p,
    auditMonth: Math.min(months, month + Number(offer.detection.audit_lag_months)),
  };
}

/**
 * Efeitos de uma escolha (descrição; quem chama grava). Aceitar = entrada
 * irregular na carteira, custo público no caixa da cidade no próximo mês,
 * dano na conservação e um registro na fiscalização. Comunicar = um elogio
 * (confiança). Recusar = nada muda.
 */
function choose(dilemma, choice, E) {
  const o = dilemma.offer;
  if (choice === "aceitar") {
    return {
      choice,
      wallet: { kind: "dilema", class: "irregular", cents: o.benefit_cents },
      public_cost_cents: o.public_cost_cents,
      conservation: { building: o.building, pts: -o.conservation_pts },
      accountability: true,
      event: null,
      summary: "Benefício aceito e congelado como irregular. A cidade arca com o prejuízo; a fiscalização vai apurar.",
    };
  }
  if (choice === "comunicar") {
    return {
      choice, wallet: null, public_cost_cents: 0, conservation: null, accountability: false,
      event: { kind: "elogio", priority: 2, impulse: { popularity: 1, trust: E.reportTrust }, record: { kept: 1 },
        title: "Prefeitura recusa oferta irregular e comunica à fiscalização",
        cause: "A prefeitura recusou um benefício pessoal oferecido por um intermediário fictício e comunicou o caso." },
      summary: "Oferta recusada e comunicada. A verba da cidade fica preservada.",
    };
  }
  return { choice, wallet: null, public_cost_cents: 0, conservation: null, accountability: false, event: null,
    summary: "Oferta recusada. A verba da cidade fica preservada." };
}

/** Sanções de um benefício responsabilizado (fictícias). Restitui o irregular;
 * multa = `fineMult` × benefício, descontada do legítimo até zerar (o resto
 * fica registrado como pendente); inelegível para promoção por N temporadas. */
function sanctions(acc, legitBalanceCents, E) {
  const benefit = Number(acc.benefit_cents);
  const fine = Math.round(benefit * E.fineMult);
  const paid = Math.max(0, Math.min(fine, Number(legitBalanceCents) || 0));
  return {
    restitution_cents: benefit,
    fine_cents: fine,
    fine_paid_cents: paid,
    fine_pending_cents: fine - paid,
    ineligible_seasons: E.ineligibleSeasons,
    event: { kind: "crise", priority: 1, impulse: { popularity: -E.detectPop, trust: -E.detectTrust }, record: { rejected: 1 },
      title: "Fiscalização responsabiliza a prefeitura por benefício irregular",
      cause: "A auditoria fictícia encontrou um benefício pessoal aceito em troca de uma decisão pior para a cidade. Valor restituído e multa aplicada." },
  };
}

/** Nível da residência (1–5) pelo número de bens cosméticos. */
function residenceLevel(ownedCount) {
  return clamp(1 + Math.floor(ownedCount / 2), 1, 5);
}

/** Saldos a partir das entradas (centavos, BigInt-safe em Number até 2^53). */
function balances(rows) {
  const out = { legitimo_cents: 0, irregular_cents: 0 };
  for (const r of rows) out[`${r.class}_cents`] += Number(r.cents);
  return out;
}

module.exports = {
  SELO, DISCLAIMER, TEMPLATES, TEMPLATE_BY_KEY, OPTIONS, CHOICES, COSMETICS, COSMETIC_BY_KEY,
  schedule, offerFor, auditPlan, choose, sanctions, residenceLevel, balances,
};
