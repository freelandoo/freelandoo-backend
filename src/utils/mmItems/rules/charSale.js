// src/utils/mmItems/rules/charSale.js — Venda de personagens por R$ (10/12/2026, fatia V1).
//
// Regra PURA (sem banco) do "Meus personagens à venda" da plataforma games. Decisões do Alex no plano
// MEU MUNDO 3D/planos/2026-12-10-venda-personagens-reais-PLANO.md (D0–D9):
//  • D0: a Faísca sai só por drop, então qualquer personagem da cápsula pode ser vendido por R$, menos o
//    `admin_test` (personagem de teste do admin nunca vira dinheiro).
//  • Elegível = dono atual, na cápsula (congelado), não morto/final, sem anúncio aberto (nos dois mercados),
//    e o vendedor fica com pelo menos outro personagem (o "último personagem" do F7 continua valendo).
//  • D4: quem vende tem o selo (verifiedUserSql), CPF cadastrado e 18+.
//  • D8: preço em CENTAVOS entre R$ 5,00 e R$ 2.000,00 (editável depois de anunciado); taxa da plataforma 10%;
//    a tarifa do Mercado Pago sai de quem vende; nenhum líquido negativo e as partes fecham o que foi pago.
// O serviço é MeuMundoCharSaleService. Nada de checkout aqui (V4+).
"use strict";

const { computeOrder } = require("../../listingOrder");

const CHAR_SALE_VERSION = "char-sale-v1";

const DESIGN = {
  PRICE_MIN_CENTS: 500,
  PRICE_MAX_CENTS: 200000,
  // taxa da plataforma sobre o preço (D8); a tela de admin (V7) vai poder trocar
  PLATFORM_FEE_PCT: 10,
  MIN_AGE: 18,
  // anúncios em R$ abertos por pessoa
  OPEN_MAX: 5,
  // A7 (D13, antifraude): vendas pagas por conta em 24 h (e compras, do lado de quem compra)
  DAILY_MAX: 5,
  // preço acima de REVIEW_MULT × a mediana da espécie → revisão manual antes de poder ser comprado
  REVIEW_MULT: 3,
  // a mediana só vale com pelo menos isso de vendas da espécie nos últimos MEDIAN_DAYS dias
  MEDIAN_MIN_SAMPLES: 3,
  MEDIAN_DAYS: 90,
};

/** Origem que nunca vende por R$. */
const BLOCKED_ORIGINS = new Set(["admin_test"]);

/** Idade em anos completos na data `now` (data de nascimento "AAAA-MM-DD" ou Date). null = sem data. */
function ageYears(birth, now = new Date()) {
  if (!birth) return null;
  let y, m, d;
  if (birth instanceof Date) {
    if (Number.isNaN(birth.getTime())) return null;
    y = birth.getUTCFullYear(); m = birth.getUTCMonth() + 1; d = birth.getUTCDate();
  } else {
    const r = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birth));
    if (!r) return null;
    y = Number(r[1]); m = Number(r[2]); d = Number(r[3]);
  }
  const n = now instanceof Date ? now : new Date(now);
  // dia de Brasília (UTC-3): o aniversário vira à meia-noite daqui
  const br = new Date(n.getTime() - 3 * 3600 * 1000);
  let age = br.getUTCFullYear() - y;
  const mm = br.getUTCMonth() + 1, dd = br.getUTCDate();
  if (mm < m || (mm === m && dd < d)) age--;
  return age;
}

/**
 * Pode anunciar por R$? Recebe só fatos (o serviço lê do banco). null = pode; senão o código do motivo.
 * Ordem: o que é do personagem primeiro (o vendedor entende por que aquele não vai), depois o que é da pessoa.
 *  mine, status, final, origin, listed (anúncio aberto em qualquer moeda), others (outros vivos-ou-congelados),
 *  open (anúncios em R$ abertos), age (anos ou null), cpf (tem CPF), verified (selo).
 */
function canSell({ mine, status, final, origin, listed, others, open, age, cpf, verified }) {
  if (!mine) return "notFound";
  if (status !== "capsule") return "notCapsule";
  if (final) return "final";
  if (BLOCKED_ORIGINS.has(origin)) return "adminTest";
  if (listed) return "listed";
  if (!(others >= 1)) return "last";
  return sellerBlock({ open, age, cpf, verified });
}

/** O que é da PESSOA (vale para todos os personagens dela). */
function sellerBlock({ open, age, cpf, verified }) {
  if (age == null) return "birth";
  if (age < DESIGN.MIN_AGE) return "minor";
  if (!cpf) return "cpf";
  if (!verified) return "verified";
  if (open != null && open >= DESIGN.OPEN_MAX) return "openMax";
  return null;
}

/** Confere o preço em centavos: null = ok; senão "price". */
function priceError(cents) {
  if (!Number.isInteger(cents)) return "price";
  if (cents < DESIGN.PRICE_MIN_CENTS || cents > DESIGN.PRICE_MAX_CENTS) return "price";
  return null;
}

/** Taxa da plataforma (D8) sobre o preço, arredondada para o centavo mais perto. */
const platformFee = (cents) => Math.round((Math.max(0, Math.round(Number(cents) || 0)) * DESIGN.PLATFORM_FEE_PCT) / 100);

/**
 * A conta da venda: comprador paga o preço; a plataforma tira a taxa; a tarifa do MP (estimada antes, apurada
 * no webhook com getChargeFee) sai de quem vende. Usa o computeOrder da vitrine (fonte única).
 * ⚠️ Nenhum líquido negativo E as partes fecham: se a tarifa + taxa passarem do preço, a taxa da plataforma
 * cede primeiro (a plataforma absorve; o vendedor fica com zero, nunca com dívida).
 */
function split(priceCents, processorFeeCents = 0) {
  const price = Math.max(0, Math.round(Number(priceCents) || 0));
  const proc = Math.min(price, Math.max(0, Math.round(Number(processorFeeCents) || 0)));
  const platform = Math.min(platformFee(price), price - proc);
  const o = computeOrder({ priceCents: price, platformFeeCents: platform, processorFeeCents: proc });
  return {
    amount_cents: o.amount_cents,
    price_cents: o.price_cents,
    platform_fee_cents: o.platform_fee_cents,
    processor_fee_cents: o.processor_fee_cents,
    seller_cents: o.seller_cents,
  };
}

/** O que o aparelho mostra (números do servidor). */
function publicRules() {
  return {
    version: CHAR_SALE_VERSION,
    priceMinCents: DESIGN.PRICE_MIN_CENTS,
    priceMaxCents: DESIGN.PRICE_MAX_CENTS,
    platformFeePct: DESIGN.PLATFORM_FEE_PCT,
    minAge: DESIGN.MIN_AGE,
    openMax: DESIGN.OPEN_MAX,
  };
}

// ───────────── A7 (11/12/2026): garantia no jogo e antifraude (D13/D14 do master de pagamentos) ─────────────

/** Mediana de uma lista de centavos (inteiro, arredondado). null = lista vazia. */
function median(list) {
  const xs = (list || []).map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((x, y) => x - y);
  if (!xs.length) return null;
  const m = xs.length >> 1;
  return xs.length % 2 ? xs[m] : Math.round((xs[m - 1] + xs[m]) / 2);
}

/**
 * Preço fora da curva da espécie? Com menos de MEDIAN_MIN_SAMPLES vendas não há curva: não revisa.
 * Devolve { review, medianCents }.
 */
function reviewOf(priceCents, recentPrices) {
  const prices = (recentPrices || []).filter((n) => Number(n) > 0);
  if (prices.length < DESIGN.MEDIAN_MIN_SAMPLES) return { review: false, medianCents: null };
  const med = median(prices);
  return { review: Number(priceCents) > DESIGN.REVIEW_MULT * med, medianCents: med };
}

/**
 * A trava do personagem comprado (D14). Recebe o pedido mais recente em que o DONO ATUAL é o comprador:
 *  orderStatus 'paid' + garantia HELD/DISPUTED → 'warranty' (não descongela, não mistura, não revende);
 *  orderStatus 'chargeback' (estorno depois de liberado) → 'lockedDispute' (até o admin decidir).
 */
function lockOf({ orderStatus, holdStatus } = {}) {
  if (orderStatus === "chargeback") return "lockedDispute";
  if (orderStatus === "paid" && (holdStatus === "HELD" || holdStatus === "DISPUTED")) return "warranty";
  return null;
}

const digits = (v) => String(v || "").replace(/\D/g, "");

/**
 * Antifraude na hora de comprar (D13): mesmo documento dos dois lados, ou o teto de 5 por dia
 * (vendas pagas de quem vende; compras pagas de quem compra). null = pode.
 */
function dealBlock({ sellerDoc, buyerDoc, sellerSales24h, buyerBuys24h } = {}) {
  const a = digits(sellerDoc), b = digits(buyerDoc);
  if (a && b && a === b) return "sameOwner";
  if (Number(sellerSales24h) >= DESIGN.DAILY_MAX) return "sellerDaily";
  if (Number(buyerBuys24h) >= DESIGN.DAILY_MAX) return "buyerDaily";
  return null;
}

module.exports = {
  CHAR_SALE_VERSION, DESIGN, BLOCKED_ORIGINS, ageYears, canSell, sellerBlock, priceError, platformFee, split, publicRules,
  median, reviewOf, lockOf, dealBlock,
};
