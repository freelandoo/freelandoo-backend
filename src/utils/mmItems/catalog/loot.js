// src/utils/mmItems/catalog/loot.js — SAQUE.
//
// Trilha E, fatia E3: TABELAS NOMEADAS por fonte (`fight:laminas`, `fight:boxe`, `minigame:<jogo>`;
// depois `mob:<tipo>`, `domain:<id>:<setor>`, `quest:<id>`, `chest:<id>`). Todo saque passa por
// `Items.rollTable` (regra pura) e `MeuMundoRewardService.grant` (porta única). As 7 famílias de
// antes foram escritas como tabelas com as MESMAS quantidades, chances e ordem de sorteio — o
// unit `meuMundoSaque.test.js` compara com a regra antiga em milhares de sorteios.
//
// Forma de uma tabela:
//   label    nome da fonte no "onde conseguir" (linha do garantido)
//   winLabel nome da fonte nas linhas de chance
//   sure     [{ id, qty }]            sempre (qty: [a, b] ou { byMinutes: true, win: n })
//   chance   [{ id, qty, p, win, note }] sorteio na ordem; `win: true` = só na vitória
//   first    [{ id, qty }]            só na primeira vitória (E12; `tb_mm_loot_first`, mig 449)
//   domain/sector  (E12) a tabela é um setor de Domínio: o "onde conseguir" agrupa os setores
// `win: true` também vale no `sure` (E12: o Domínio paga por vitória).
// `qty.byMinutes`: max(1, min(4, round(minutos ativos / 2))) + `win` se venceu (a regra de antes).
"use strict";

const { DOMAIN_NAME } = require("./lines");
const WP = require("../rules/weaponProgress");
const Chests = require("./chests");
const Bestiary = require("./bestiary");
const Protections = require("./protections");
const WeekPrize = require("./weekPrize");
const { MAT_TO_FRAGMENT } = require("./consumables");

// ── E12: o Domínio como masmorra (GDD, tabela L) ──
// Material comum por vitória = 1 + ⌊setor ÷ 3⌋ · raro = 5% + 3% × setor (garantido no chefão) ·
// Lingote do setor 4 · Catalisador do setor 8 · fragmento de conjunto (2 a 3) do 7 · chefão do 10:
// 3 a 5 fragmentos da arma de linha + 1 Selo + Essência (25%); primeira vitória: projeto no 7,
// 10 fragmentos + a receita no 10. A quantidade nunca cresce com o nível (§6.6).
const DOMAIN_SECTORS = 10;
// 24/11/2026 (regra nova do Alex: tudo por fragmento): o material do Domínio saiu. No MESMO lugar da lista
// (os sorteios de antes não mudam) o comum virou o fragmento do preparo daquele material e o raro virou
// o fragmento do amuleto do Domínio. A Floresta Vermelha (sem preparo próprio) paga o Óleo de Lâmina.
const OLD_DOMAIN_MATS = Object.freeze({
  floresta: ["po_de_lua", "seiva_de_prata"], canion: ["areia_de_raio", "pena_de_tempestade"], gelo: ["gelo_negro", "perola_de_afogado"],
  fabrica: ["engrenagem_fina", "coracao_de_corda"], vulcao: ["escoria", "ferro_de_basalto"], orbital: ["vidro_colorido", "prisma_vivo"],
  vermelha: ["folha_rubra", "brasa_de_estandarte"],
});
const DOMAIN_MATS = Object.freeze(Object.fromEntries(Object.entries(OLD_DOMAIN_MATS).map(([d, [common]]) => [d, Object.freeze({
  common: MAT_TO_FRAGMENT[common] || MAT_TO_FRAGMENT.escoria, rare: `frag_amuleto_${d}`,
})])));
// weapon-v1 (24/11/2026): o Domínio paga a progressão nova das armas — pó da faixa do Domínio (o seguinte
// com chance; o chefão garante dois degraus acima) e fragmentos de classe do setor 7 em diante. Saíram a
// Pedra, o Catalisador, o Lingote, o Minério, o Cristal, a Essência, o Selo, as runas, os fragmentos de
// arma/conjunto específicos e os projetos (catalog/retired.js). A ordem é a dos níveis da porta.
const DOMAIN_ORDER = Object.freeze(["floresta", "canion", "gelo", "fabrica", "vulcao", "orbital", "vermelha"]);
/** Classes de fragmento do Domínio: [setores 7–9, chefão do 10]. */
const DOMAIN_FRAG = Object.freeze({
  floresta: ["C", "B"], canion: ["B", "A"], gelo: ["A", "S"], fabrica: ["S", "SS"],
  vulcao: ["SS", "SSR"], orbital: ["SSR", "legendary"], vermelha: ["legendary", "divine"],
});
const domainPowderQty = (sector) => 1 + Math.floor(sector / 4);
const domainNextPowder = (sector) => Math.round((0.1 + 0.03 * sector) * 100) / 100;
const domainCommonQty = (sector) => 1 + Math.floor(sector / 3);
const domainRareChance = (sector) => (5 + 3 * sector) / 100;

function domainTable(domain, sector) {
  const { common, rare } = DOMAIN_MATS[domain];
  const boss = sector === DOMAIN_SECTORS;
  const i = DOMAIN_ORDER.indexOf(domain);
  // weapon-v2: o pó é da classe; o Domínio i paga a partir do pó D (Floresta D/C/B … Vermelha SSR/Lendária/Divina)
  const powder = (k) => WP.POWDERS[Math.min(WP.POWDERS.length - 1, 1 + i + k)].id;
  const frag = (k) => WP.fragmentOf(DOMAIN_FRAG[domain][k]);
  const q = (n) => Object.freeze([n, n]);
  // no lugar do material do Domínio: fragmento do preparo (comum) e do amuleto (raro)
  const sure = [{ id: common, qty: q(domainCommonQty(sector)), win: true }, { id: powder(0), qty: q(domainPowderQty(sector)), win: true }];
  if (boss) sure.push({ id: rare, qty: q(1), win: true }, { id: powder(2), qty: q(1), win: true }, { id: frag(1), qty: Object.freeze([3, 5]), win: true });
  else if (sector >= 7) sure.push({ id: frag(0), qty: Object.freeze([2, 3]), win: true });
  const chance = [];
  if (!boss) chance.push({ id: rare, qty: q(1), p: domainRareChance(sector), win: true });
  chance.push({ id: powder(1), qty: q(1), p: domainNextPowder(sector), win: true });
  const first = [];
  if (boss) first.push({ id: frag(1), qty: q(10) });
  else if (sector === 7) first.push({ id: frag(0), qty: q(10) });
  // S14: fragmentos de acessório, de personagem e do deus — sempre no FIM de cada lista
  // 24/11/2026: e depois deles os fragmentos das proteções (catalog/protections.js)
  for (const adds of [Bestiary.domainAdds(domain, sector), Protections.domainAdds(domain, sector)]) {
    sure.push(...adds.sure);
    chance.push(...adds.chance);
    first.push(...adds.first);
  }
  // gacha-v1 (24/11/2026): a Faísca de Éter (giro das Convocações) — sempre no FIM de cada lista
  if (boss) {
    sure.push({ id: "faisca_eter", qty: q(2), win: true });
    first.push({ id: "faisca_eter", qty: q(20) });
  } else if (sector >= 7) chance.push({ id: "faisca_eter", qty: q(1), p: 0.3, win: true });
  const name = `Domínio ${DOMAIN_NAME[domain]}, setor ${sector}`;
  return Object.freeze({
    label: name, winLabel: name, domain, sector,
    sure: Object.freeze(sure.map(Object.freeze)), chance: Object.freeze(chance.map(Object.freeze)),
    ...(first.length ? { first: Object.freeze(first.map(Object.freeze)) } : {}),
  });
}
const DOMAIN_TABLES = Object.fromEntries(
  Object.keys(DOMAIN_MATS).flatMap((d) => Array.from({ length: DOMAIN_SECTORS }, (_, i) => [`domain:${d}:${i + 1}`, domainTable(d, i + 1)])),
);
/** Tabela do setor (`domain:<id>:<setor>`) ou null. */
const domainTableId = (domain, sector) => (DOMAIN_TABLES[`domain:${domain}:${sector}`] ? `domain:${domain}:${sector}` : null);

// ── E17: tabelas por atividade ──
// Tudo que entrou nas tabelas de antes foi para o FIM da lista (os sorteios de antes não mudam; a
// linha de quantidade fixa não sorteia). Fichas: `qty.tokens` (minutos ativos ÷ 2 + 1 se venceu).
const tokens = (game) => ({ id: `ficha_${game}`, qty: { tokens: true } });
// weapon-v1 (24/11/2026): Lâminas, rua e minijogos pagam Pó D/C e fragmentos das classes baixas; o material
// de forja de antes (fragmento de lâmina, núcleo, selo, pedra, minério, pigmento, mola, capacitor, rolamento) saiu.
// weapon-v2: o pó E (armas E, as do começo) entra no FIM das listas garantidas (não mexe nos sorteios de antes)
const LAMINAS_SURE = [{ id: "po_ref_d", qty: { byMinutes: true, win: 1 } }, { id: "po_ref_e", qty: [1, 2] }];
const LAMINAS_CHANCE = [
  { id: "frag_classe_e", qty: [1, 2], p: 0.5, win: true },
  { id: "po_ref_c", qty: [1, 1], p: 0.35, win: true },
  { id: "frag_classe_d", qty: [1, 1], p: 0.25, win: true },
];
// legend-v1 (24/11/2026, Alex: "por que está dropando lendária pra mim? monstro em qual nível já pode"): o que é
// Lendário na rua e nas Lâminas só cai de monstro de nível LEGEND_LEVEL (27, o da arma Lendária) ou mais —
// `minLevel` na linha (rules/loot.js pula sem sortear). A primeira vitória contra elite paga fragmento B.
const LEGEND = Object.freeze({ minLevel: WeekPrize.LEGEND_LEVEL, note: "só contra monstro de nível 27 ou mais" });
/** E17 (A9): o elite da rua é o monstro sorteado com fator ≥ 1,40 da régua (A15). */
const ELITE_FACTOR = 1.4;
const mobTable = (elite) => ({
  label: elite ? "Monstros de elite da rua" : "Monstros da rua", winLabel: elite ? "Vitórias contra elites da rua" : "Vitórias na rua",
  sure: [...LAMINAS_SURE, ...(elite ? [{ id: "frag_classe_c", qty: [2, 3], win: true }, { id: "po_ref_b", qty: [1, 1], win: true }] : [])],
  chance: [...LAMINAS_CHANCE, { id: "po_ref_e", qty: [1, 1], p: 0.3 }, ...(elite ? [{ id: "frag_classe_legendary", qty: [1, 1], p: 0.08, win: true, ...LEGEND }] : [])],
  ...(elite ? { first: [{ id: "frag_classe_b", qty: [5, 5] }] } : {}),
});
/** Minijogo: ficha, Pó D, chance de fragmento D e de Pó E (o lugar do Pó de Forja e da Madeira de antes). */
const minigame = (label, game, base, extra = {}) => ({
  label,
  sure: [...(base ? [{ id: base, qty: { byMinutes: true, win: 1 } }] : []), tokens(game), { id: "po_ref_d", qty: [1, 2] }, ...(extra.sure || []), { id: "po_ref_e", qty: [1, 2] }],
  chance: [{ id: "po_ref_e", qty: [1, 1], p: 0.3 }, ...(extra.wood ? [{ id: "po_ref_e", qty: [1, 1], p: 0.25 }] : []), { id: "frag_classe_d", qty: [1, 1], p: 0.3, win: true }, ...(extra.chance || [])],
  ...(extra.first ? { first: extra.first } : {}),
});

/** 24/11/2026: os fragmentos das proteções entram no FIM das listas da tabela (os sorteios de antes não mudam). */
function withProtections(id, t) {
  const add = Protections.TABLE_ADDS[id];
  if (!add) return t;
  const out = { ...t };
  for (const k of ["sure", "chance", "first"]) if (add[k]) out[k] = [...(t[k] || []), ...add[k]];
  return out;
}

const TABLES0 = {
  "fight:laminas": {
    label: "Lâminas e monstros", winLabel: "Vitórias da família forja",
    // E17: o Pó de Forja garantido (quantidade fixa: não sorteia) — 24/11/2026: virou o fragmento do Óleo de Lâmina
    sure: [...LAMINAS_SURE, { id: "frag_oleo_lamina", qty: [1, 1] }],
    chance: [...LAMINAS_CHANCE, { id: "frag_classe_legendary", qty: [1, 1], p: 0.05, win: true, ...LEGEND }],
    first: [{ id: "frag_classe_c", qty: [5, 5] }],
  },
  "fight:boxe": {
    label: "Boxe", winLabel: "Vitórias do Boxe",
    sure: [{ id: "frag_po_garra", qty: { byMinutes: true, win: 1 } }, { id: "po_ref_e", qty: [1, 1] }],
    chance: [
      { id: "po_ref_d", qty: [1, 1], p: 0.5, win: true },
      { id: "frag_classe_e", qty: [1, 1], p: 0.3, win: true },
    ],
  },
  // E17 (A10): o Hall é PvP — só ficha (a troca do Hall vende o caminho de Aurion)
  "fight:hall": { label: "Hall dos Campeões", sure: [tokens("hall")] },
  "mob:common": mobTable(false),
  "mob:elite": mobTable(true),
  "minigame:paint": minigame("Paint", "paint", null, {
    sure: [{ id: "frag_classe_c", qty: [1, 2], win: true }],
    first: [{ id: "frag_classe_b", qty: [5, 5] }],
  }),
  "minigame:gincana": minigame("Gincana", "gincana", null, { wood: true }),
  "minigame:jetpack": minigame("Jetpack", "jetpack", "frag_vapor_folego"),
  "minigame:corrida": minigame("Antigravidade", "corrida", null, { wood: true }),
  "minigame:noturno": minigame("Rolê Noturno", "noturno", null, { chance: [{ id: "po_ref_c", qty: [1, 1], p: 0.25, win: true }] }),
  ...DOMAIN_TABLES,
  // E18: baús (conteúdo fixo, uma vez por conta)
  ...Chests.TABLES,
};
/**
 * 24/11/2026 (Alex: "não existe mais o Boxe, deixa esse item para tudo"): o fragmento do Pó de Garra só caía no Boxe
 * (que virou o Coliseu, sem prêmio). Agora cai com chance em toda vitória — Lâminas, rua, minijogos e Domínios —
 * sempre no FIM da lista de chance (os sorteios de antes não mudam). Hall (só ficha), baús e o Boxe ficam como estão.
 */
const GARRA = Object.freeze({ id: "frag_po_garra", qty: Object.freeze([1, 1]), p: 0.35, win: true });
const garraEverywhere = (id, t) => (/^(fight:laminas|mob:|minigame:|domain:)/.test(id) ? { ...t, chance: Object.freeze([...(t.chance || []), GARRA]) } : t);
const TABLES = Object.freeze(Object.fromEntries(Object.entries(TABLES0).map(([id, t]) => [id, garraEverywhere(id, withProtections(id, t))])));

/** Atividade (Adv.ACTIVITIES) → tabela. Luta: Lâminas/rua/Domínio = laminas; Boxe = boxe. */
const ACTIVITY_TABLE = Object.freeze({
  laminas: "fight:laminas",
  boxe: "fight:boxe",
  paint: "minigame:paint",
  gincana: "minigame:gincana",
  jetpack: "minigame:jetpack",
  corrida: "minigame:corrida",
  noturno: "minigame:noturno",
});

/**
 * Família de antes (meuMundoGear.LOOT, ainda exportada pela fachada) → material comum, incomum e
 * raro. Mantida igual para quem lê `Gear.LOOT`; a regra é a das tabelas acima.
 */
const LOOT = Object.freeze({
  // weapon-v1: o material comum de cada família agora é o Pó de Refinamento D (couro e vapor seguem: preparos)
  forja: { base: "po_ref_d", uncommon: "po_ref_c", rare: null },
  couro: { base: "frag_po_garra", uncommon: "po_ref_d", rare: null },
  pigmento: { base: "po_ref_d", uncommon: null, rare: null },
  mola: { base: "po_ref_d", uncommon: null, rare: null },
  vapor: { base: "frag_vapor_folego", uncommon: null, rare: null },
  capacitor: { base: "po_ref_d", uncommon: null, rare: null },
  rolamento: { base: "po_ref_d", uncommon: null, rare: null },
});
/** Família de antes → tabela (para `Gear.rollLoot(family, …)`, que segue existindo). */
const FAMILY_TABLE = Object.freeze({
  forja: "fight:laminas",
  couro: "fight:boxe",
  pigmento: "minigame:paint",
  mola: "minigame:gincana",
  vapor: "minigame:jetpack",
  capacitor: "minigame:corrida",
  rolamento: "minigame:noturno",
});

/**
 * G2 (18/12/2026, decisão do Alex): cada FAMÍLIA de drop começa a cair num nível do TREINADOR — 1 nível antes
 * do lugar que a usa abrir. `rules/loot.js` pula a linha (sem sortear, como o `minLevel`) quando o contexto traz
 * `trainerLevel` abaixo do começo. Domínios e baús ficam como antes (quem chama não manda `trainerLevel`).
 * A comida fraca (Carne seca / Sangue velho) não é item da mochila: vai para a geladeira (meuMundoLife.js).
 */
const FAMILY_START = Object.freeze({ food: 1, tokens: 3, fragments: 9, powders: 13 });
/** Comida fraca que cai (id da Raposa; o par do Vampiro/deus vem de Life.forDiet). */
const WEAK_FOOD_IDS = Object.freeze(["carne_seca", "sangue_velho", "migalhas_banquete"]);
/** Chance da comida fraca em toda vitória na rua e nos minijogos. */
const WEAK_FOOD_CHANCE = 0.5;
/**
 * Família de um item (para o começo por nível e para a marca "primeira vez" do recibo) ou null.
 * amulet/character/god/spark só caem nos Domínios (sem trava por nível; a marca serve à lição).
 */
function familyOf(id) {
  const s = String(id || "");
  if (WEAK_FOOD_IDS.includes(s)) return "food";
  if (s.startsWith("ficha_")) return "tokens";
  if (s.startsWith("po_ref_")) return "powders";
  if (s === "faisca_eter") return "spark";
  if (s.startsWith("frag_amuleto_")) return "amulet";
  if (s.startsWith("frag_personagem_")) return "character";
  if (s.startsWith("frag_deus_")) return "god";
  if (s.startsWith("frag_")) return "fragments";
  return null;
}
/** Nível do treinador em que o item começa a cair (1 = sempre). */
const familyStart = (id) => FAMILY_START[familyOf(id)] || 1;

module.exports = { FAMILY_START, WEAK_FOOD_IDS, WEAK_FOOD_CHANCE, familyOf, familyStart, OLD_DOMAIN_MATS, TABLES, ACTIVITY_TABLE, LOOT, FAMILY_TABLE, DOMAIN_SECTORS, DOMAIN_MATS, DOMAIN_ORDER, DOMAIN_FRAG, ELITE_FACTOR, domainCommonQty, domainRareChance, domainTableId };
