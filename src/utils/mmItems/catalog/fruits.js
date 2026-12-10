// src/utils/mmItems/catalog/fruits.js — STATUS PREMIUM S4 (10/12/2026): os 7 FRUTOS ANCESTRAIS, um por Domínio.
// Comer (ação eat_fruit, MeuMundoGearService.eatFruit) aumenta a expectativa de vida do personagem para sempre
// (meuMundoLife.js LONGEVITY.FRUITS, +pct sobre a original; os 7 somam 80%) — uma vez por personagem.
// Origem: garantido na primeira vitória no setor 10 do Domínio por personagem e 2% depois (Life.fruitDrop).
// Não vende no NPC (sell 0): é da conta até alguém comer.
"use strict";

const { G } = require("./_base");

// [domínio, nome, raridade, nome do Domínio, bônus % (o mesmo de meuMundoLife.js LONGEVITY.FRUITS; o teste confere)]
const FRUITS = Object.freeze([
  ["floresta", "Fruto do Luar Sombrio", "epic", "Floresta da Lua", 3.5],
  ["canion", "Figo dos Ventos", "epic", "Cânion das Tempestades", 6],
  ["gelo", "Baga da Geada Eterna", "epic", "Mar de Gelo", 8.5],
  ["fabrica", "Pera de Engrenagem", "legendary", "Fábrica de Bronze", 11.5],
  ["vulcao", "Romã de Brasa", "legendary", "Vulcão de Kragor", 14],
  ["orbital", "Fruto Estelar", "legendary", "Cidade Orbital", 17],
  ["vermelha", "Maçã do Leão Rubro", "legendary", "Floresta Vermelha", 19.5],
]);

const fruitItemId = (domain) => `fruto_${domain}`;
const pctText = (p) => String(p).replace(".", ",");
const ITEMS = Object.freeze(
  FRUITS.map(([d, name, rarity, where, pct]) =>
    G(fruitItemId(d), "material", name, rarity, {
      stack: true, sell: 0, domain: d, fruit: d,
      source: Object.freeze([`Guardião do setor 10 do ${where}: garantido na primeira vitória de cada personagem; depois, 2% por vitória.`]),
      notes: Object.freeze([`Comer na página Vida do personagem: +${pctText(pct)}% de expectativa de vida para sempre, uma vez por personagem.`]),
    })
  )
);
const FRUIT_OF_ITEM = Object.freeze(Object.fromEntries(FRUITS.map(([d]) => [fruitItemId(d), d])));

const DESCRIPTIONS = Object.freeze(
  Object.fromEntries(FRUITS.map(([d]) => [fruitItemId(d), "Fruto ancestral do Domínio. Comido, aumenta para sempre a expectativa de vida do personagem (uma vez por personagem)."]))
);

module.exports = { FRUITS, ITEMS, FRUIT_OF_ITEM, DESCRIPTIONS, fruitItemId };
