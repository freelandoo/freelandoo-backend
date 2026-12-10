// src/utils/mmItems/rules/collection.js — Runas v2 F6 (09/12/2026): COLEÇÃO DE PERSONAGENS.
//
// Para cada jogável que desperta por fragmento no Laboratório (Bestiary.PLAYABLE): quantos fragmentos a pessoa
// tem, quantos pede (especial 200, deus 250 — Chars.FRAGMENT_NEED) e a ROTA DE OBTENÇÃO. A rota NÃO é escrita
// à mão: sai das tabelas de saque (catalog/loot.js TABLES), do banner Personagens (rules/gacha.js) e da loja da
// Dra. Nívea (Chars.FRAGMENT_SHOP). Mudou uma tabela, a rota muda junto. Regra pura (sem banco).
"use strict";

const Loot = require("../catalog/loot");
const Bestiary = require("../catalog/bestiary");
const Gacha = require("./gacha");
const Chars = require("../../meuMundoCharacters");

const COLLECTION_VERSION = "collection-v1";

const NAME = new Map([...Bestiary.CHARACTERS, ...Bestiary.LINES, ...Bestiary.GODS].map((c) => [c.id, c.name]));

/** O item de fragmento do jogável (deus = frag_deus_, os outros = frag_personagem_). */
function fragmentOf(species) {
  const d = Chars.speciesById(species);
  if (!d) return null;
  return d.kind === "god" ? `frag_deus_${species}` : `frag_personagem_${species}`;
}

const MODES = Object.freeze(["sure", "chance", "first"]);

/** Todas as linhas das tabelas de saque que dão o item: { table, domain?, sector?, mode, qty:[min,max], p? }. */
function lootRoutes(item) {
  const out = [];
  for (const [table, t] of Object.entries(Loot.TABLES)) {
    for (const mode of MODES) {
      for (const e of t[mode] || []) {
        if (e.id !== item || !Array.isArray(e.qty)) continue;
        out.push({
          kind: "loot", table, mode, qty: [e.qty[0], e.qty[1]],
          ...(t.domain ? { domain: t.domain, sector: t.sector } : {}),
          ...(e.p != null ? { p: e.p } : {}),
        });
      }
    }
  }
  return out;
}

/**
 * O que o banner Personagens dá deste jogável: comum/raro = um especial qualquer, épico = um deus qualquer, Topo =
 * o ALVO (50/50, garantido no seguinte). `chancePerPull` = chance de UM giro sem garantia dar este, sem ser alvo.
 */
function gachaRoute(species) {
  const c = Gacha.CHARACTER_BY_ID.get(species);
  if (!c) return null;
  const W = Gacha.CHARACTER_WEIGHT;
  const total = Object.values(W).reduce((a, b) => a + b, 0);
  const tiers = c.kind === "god" ? ["epic"] : ["common", "rare"];
  const pool = c.kind === "god" ? Gacha.GODS.length : Gacha.SPECIALS.length;
  const others = Gacha.CHARACTERS.length - 1;
  // fora do alvo: o tier dele ÷ tamanho do grupo + metade do Topo ÷ os outros (perdeu o 50/50)
  const chance = tiers.reduce((a, t) => a + W[t] / total / pool, 0) + (W.top / total) * 0.5 / others;
  return {
    kind: "gacha", banner: "characters",
    tiers: tiers.map((t) => ({ tier: t, qty: Gacha.CHARACTER_QTY[t] })),
    top: { qty: Gacha.CHARACTER_QTY.top, pity: Gacha.PITY.top },
    chancePerPull: Math.round(chance * 1e6) / 1e6,
  };
}

function shopRoute(species) {
  const price = Chars.fragmentPrice(species);
  if (price == null) return null;
  return { kind: "shop", price, daily: Chars.FRAGMENT_SHOP.DAILY, batch: [...Chars.FRAGMENT_SHOP.BATCH] };
}

/** A rota inteira de um jogável (lista vazia = só por evento/prêmio). */
function routesOf(species) {
  const item = fragmentOf(species);
  if (!item) return [];
  return [...lootRoutes(item), gachaRoute(species), shopRoute(species)].filter(Boolean);
}

/** O catálogo da coleção (sem a pessoa): um registro por jogável, na ordem do bestiário. */
function catalog() {
  return [...Bestiary.PLAYABLE].map((species) => {
    const d = Chars.speciesById(species);
    const need = Chars.fragmentNeed(species);
    if (!d || need == null) return null;
    return { species, name: NAME.get(species) || species, kind: d.kind === "god" ? "god" : "special", item: fragmentOf(species), need, routes: routesOf(species) };
  }).filter(Boolean);
}

/**
 * A coleção da pessoa: `have` = { item: qtd } da mochila; `owned` = { species: quantos ela tem (vivo/cápsula) }.
 * `left` = quanto falta para o próximo despertar; `ready` = já dá para despertar.
 */
function collection(have = {}, owned = {}) {
  return catalog().map((c) => {
    const qty = Math.max(0, Number(have[c.item]) || 0);
    return { ...c, have: qty, left: Math.max(0, c.need - qty), ready: qty >= c.need, owned: Number(owned[c.species]) || 0 };
  });
}

/** Confere (unit): todo jogável tem ao menos uma rota, e toda rota de saque aponta para tabela que existe. */
function validate() {
  const errs = [];
  for (const c of catalog()) {
    if (!c.routes.length) errs.push(`sem rota: ${c.species}`);
    for (const r of c.routes) if (r.kind === "loot" && !Loot.TABLES[r.table]) errs.push(`tabela inexistente ${r.table}`);
  }
  return errs;
}

module.exports = { COLLECTION_VERSION, fragmentOf, lootRoutes, gachaRoute, shopRoute, routesOf, catalog, collection, validate };
