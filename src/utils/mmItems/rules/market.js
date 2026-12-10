// src/utils/mmItems/rules/market.js — Runas v2 F7 (09/12/2026): MERCADO DE PERSONAGENS CONGELADOS (virtual).
//
// Um jogador anuncia um personagem da cápsula (congelado) e outro compra com MARCOS DO MERCADO, a única moeda
// que não se compra com Gold nem vira Gold: só se ganha jogando (vitória conferida), não tem preço na loja, não
// entra na Loja de troca, não se vende (sell 0) e não paga giro. Saque, Gold, Esmeralda e dinheiro real ficam
// DESLIGADOS (dinheiro real = requisito futuro no GDD: jurídico, classificação etária, provedor, antifraude).
// Regra pura (sem banco); o serviço é MeuMundoMarketService. Números de design: o Alex pode trocar aqui (F8 leva
// para a config central).
"use strict";

const Chars = require("../../meuMundoCharacters");

const MARKET_VERSION = "market-v1";
const MARK = "marco_mercado";

// F8: aberto para a config central (rules/designConfig.js) aplicar a versão do admin.
const DESIGN = {
  // preço em Marcos; o mínimo segue o peso do personagem (especial/deus = os fragmentos que ele pede)
  PRICE_MIN: { common: 30, special: 200, god: 250 },
  PRICE_MAX: 20000,
  // taxa do mercado (sumidouro): sai de quem vende, some do jogo. Arredonda para baixo, mínimo 1.
  FEE_PCT: 10,
  // ganho só jogando: vitória conferida (luta com saque) — Domínio 7+ e chefe pagam mais; teto por dia
  EARN: { WIN: 1, DOMAIN_HIGH: 3, BOSS: 10, DAILY_CAP: 40 },
  // pilha da moeda (venda nunca perde Marcos por teto: o crédito usa este teto, não o 9999 das pilhas)
  STACK_MAX: 999999,
  // quantos anúncios abertos por pessoa
  OPEN_MAX: 5,
};

/** "common" | "special" | "god" — a faixa de preço da espécie. */
function priceTier(species) {
  const d = Chars.speciesById(species);
  if (!d) return "common";
  return d.kind === "god" ? "god" : d.kind === "special" ? "special" : "common";
}

const minPrice = (species) => DESIGN.PRICE_MIN[priceTier(species)];

/** Confere o preço pedido: null = ok; senão o código do erro. */
function priceError(species, price) {
  if (!Number.isInteger(price)) return "price";
  if (price < minPrice(species) || price > DESIGN.PRICE_MAX) return "price";
  return null;
}

/** Taxa e o que o vendedor recebe. */
function split(price) {
  const fee = Math.max(1, Math.floor((price * DESIGN.FEE_PCT) / 100));
  return { price, fee, seller: price - fee };
}

/**
 * Pode anunciar? Recebe só fatos (o serviço lê do banco):
 *  status (linha), final (morto que a Nívea guardou), mine (dono atual), listed (anúncio aberto),
 *  others (quantos OUTROS personagens vivos-ou-congelados, não finais, o vendedor ainda tem),
 *  open (anúncios abertos da pessoa).
 */
function canList({ status, final, mine, listed, others, open }) {
  if (!mine) return "notFound";
  if (status !== "capsule") return "notCapsule";
  if (final) return "final";
  if (listed) return "listed";
  if (!(others >= 1)) return "last";
  if (open >= DESIGN.OPEN_MAX) return "openMax";
  return null;
}

/** Marcos de uma vitória conferida (antes do teto do dia). */
function fightMarks({ origin, sector, boss }) {
  if (boss) return DESIGN.EARN.BOSS;
  if (origin === "domain" && Number(sector) >= 7) return DESIGN.EARN.DOMAIN_HIGH;
  return DESIGN.EARN.WIN;
}

/** O que entra hoje: respeita o teto do dia (já ganho hoje = `today`). */
function capped(n, today) {
  return Math.max(0, Math.min(n, DESIGN.EARN.DAILY_CAP - Math.max(0, Number(today) || 0)));
}

/** O que o aparelho mostra (números do servidor; o cliente não decide nada). */
function publicRules() {
  return {
    version: MARKET_VERSION,
    mark: MARK,
    priceMin: { ...DESIGN.PRICE_MIN },
    priceMax: DESIGN.PRICE_MAX,
    feePct: DESIGN.FEE_PCT,
    earn: { ...DESIGN.EARN },
    openMax: DESIGN.OPEN_MAX,
  };
}

module.exports = { MARKET_VERSION, MARK, DESIGN, priceTier, minPrice, priceError, split, canList, fightMarks, capped, publicRules };
