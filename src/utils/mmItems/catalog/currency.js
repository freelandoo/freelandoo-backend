// src/utils/mmItems/catalog/currency.js — FICHAS (pilha mostrada como saldo; nunca carteira nova).
// Pó de Refino e Selo de Domínio moram em lines.js (E8). Trilha E17: a ficha de cada minijogo e a do
// Hall (o Hall é PvP: só paga ficha, A10). Trocam-se na loja de troca (catalog/exchange.js).
"use strict";

const { G } = require("./_base");
const { GAMES, GAME_NAME } = require("./exchange");

// E19: a ficha de evento (paga por toda atividade validada com um evento ligado)
const TOKENS = [...GAMES, "hall", "evento"];
const ARTICLE = Object.freeze({ corrida: "da", gincana: "da" });
const ITEMS = Object.freeze(TOKENS.map((g) => G(`ficha_${g}`, "currency", `Ficha ${ARTICLE[g] || "do"} ${GAME_NAME[g]}`, "common", {
  stack: true, sell: 0, use: null, action: null, token: g,
  notes: Object.freeze([g === "evento" ? "Troque na loja do evento enquanto ele estiver ligado; fora dele, a ficha fica guardada." : `Troque na Loja de troca (dentro da Loja) por materiais, runas e Selos.`]),
  // E19: a de evento não sai de tabela — toda atividade validada paga enquanto o admin deixa o evento ligado
  ...(g === "evento" ? { source: Object.freeze(["Eventos: toda luta, minijogo e Domínio validado paga, enquanto o evento estiver ligado."]) } : {}),
})));
// gacha-v1 (24/11/2026, Alex): a FAÍSCA DE ÉTER paga o giro das Convocações (rules/gacha.js). Só se ganha
// jogando (Domínios 7–10 e a Loja de troca); nunca sai de Gold, Esmeralda ou dinheiro.
const SPARK = G("faisca_eter", "currency", "Faísca de Éter", "epic", {
  stack: true, sell: 0, use: null, action: null,
  notes: Object.freeze(["Cada Faísca é um giro nas Convocações (Armas, Proteções ou Personagens). Não se compra com Gold nem com Esmeralda."]),
});
// tickets-v1 (03/12/2026): o TICKET DE FAÍSCA era o giro COMPRADO com Gold no Doutor. D0 (10/12/2026, Alex): saiu
// (sem sorteio pago). Fica no catálogo, sem origem (= aposentado), para recibos antigos; a pilha vira Gold.
const TICKET = G("ticket_faisca", "currency", "Ticket de Faísca", "epic", {
  stack: true, sell: 0, use: null, action: null,
  notes: Object.freeze(["Saiu do jogo em 10/12/2026: o giro se paga só com a Faísca de Éter, ganha jogando. Os Tickets guardados voltaram a ser Gold pelo preço pago."]),
  source: Object.freeze([]),
});
// runas v2 (09/12/2026): o PÓ RÚNICO sobe o nível, o refino e o despertar das runas-entidade (rules/runesV2.js).
// Só se ganha jogando e dissolvendo runa; nunca sai de Gold.
const RUNE_POWDER = G("po_runico", "currency", "Pó Rúnico", "rare", {
  stack: true, sell: 0, use: null, action: null,
  notes: Object.freeze(["Sobe o nível, o refino e o despertar das runas. Dissolver uma runa devolve Pó Rúnico."]),
  source: Object.freeze(["Domínios (setores 7 a 10 e chefes) e dissolvendo runas."]),
});
// runas v2 F7 (09/12/2026): os MARCOS DO MERCADO pagam o mercado de personagens congelados (rules/market.js).
// A única moeda que não se compra com Gold nem vira Gold: só vitória conferida; fora da loja, da troca e do giro.
const MARKET_MARK = G("marco_mercado", "currency", "Marco do Mercado", "rare", {
  stack: true, sell: 0, use: null, action: null,
  notes: Object.freeze(["Paga personagens no Mercado do Laboratório. Não se compra com Gold e não vira Gold."]),
  source: Object.freeze(["Vitórias conferidas (lutas, Domínios e chefes), com teto por dia, e vendendo personagens no Mercado."]),
});
const ALL = Object.freeze([...ITEMS, SPARK, TICKET, RUNE_POWDER, MARKET_MARK]);
const DESCRIPTIONS = Object.freeze(Object.fromEntries(TOKENS.map((g) => [`ficha_${g}`,
  g === "hall" ? "Ficha de quem desafia o Hall dos Campeões. Só serve na Loja de troca." : g === "evento" ? "Ficha que toda atividade paga enquanto um evento está ligado. Só serve na loja do evento." : `Ficha de quem joga ${GAME_NAME[g]}: minutos ativos ÷ 2 por partida, mais 1 se venceu.`])));

module.exports = { ITEMS: ALL, DESCRIPTIONS: Object.freeze({ ...DESCRIPTIONS, faisca_eter: "Paga um giro nas Convocações do Falling Tails. Ganha-se nos Domínios (setores 7 a 10) e na Loja de troca.", marco_mercado: "Moeda do Mercado de personagens do Falling Tails. Ganha-se só jogando; não se compra com Gold nem vira Gold.", po_runico: "Pó que sobe o nível, o refino e o despertar das runas do Falling Tails. Ganha-se nos Domínios e dissolvendo runas.", ticket_faisca: "Saiu do jogo: o giro das Convocações do Falling Tails se paga só com a Faísca de Éter, ganha jogando. O Ticket guardado volta a ser Gold pelo preço pago." }) };
