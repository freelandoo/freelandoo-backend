// src/utils/mmItems/rules/runesV2.js — RUNAS v2 (09/12/2026), regra pura, sem banco.
//
// Plano: MEU MUNDO 3D/planos/2026-12-09-runas-invocacao-PROMPT-MASTER.md (§2-F2). As runas v1 (E13, pilhas
// `runa_<tipo>_<1..5>`) saíram em 24/11 (weapon-v1) e as rotas antigas seguem 410; esta é outra regra:
// cada runa é uma ENTIDADE (tb_mm_rune), com nível, refino, despertar, conjunto e secundária próprios.
//
// ORDEM DOS MODIFICADORES (a mesma para toda peça, rules/bonus.js):
//   1. peça: base pela raridade → plus (arma: nível convertido) → grau (arma: estrelas)   [subteto por fonte]
//   2. conjunto de proteção (peças do mesmo conjunto)                                     [fonte `set`]
//   3. conjunto de RUNAS (runas do mesmo conjunto na MESMA peça; divide a fonte `set`)      [fonte `set`]
//   4. runas: soma das runas engastadas, v1 antigas + v2                                  [fonte `runes`]
//   5. despertar da peça → encanto                                                        [fontes `awaken`, `enchant`]
//   6. cada fonte corta no seu subteto (CAP × SHARE) e a soma corta no teto da chave (CAP).
// Nada multiplica nada: tudo é SOMA de frações com teto — não existe combinação exponencial.
//
// Os números moram em DESIGN (um lugar só). O painel admin (F8) poderá trocar por versão; a regra não lê
// número solto fora dele.
"use strict";

const B = require("./budget");

const RULES_VERSION = "runes-v2";

/** As 7 chaves que a luta usa de verdade (ficha da luta). Runa só nasce numa delas. */
const COMBAT_KEYS = Object.freeze(["dmg", "def", "hp", "acc", "spd", "int", "dex"]);

/** Família → chaves. "Elemental, regenerativa, tecnológica" da diretriz viram CONJUNTOS (abaixo), não família sem efeito. */
const FAMILIES = Object.freeze({
  off: Object.freeze(["dmg", "acc"]),
  def: Object.freeze(["def", "hp"]),
  mys: Object.freeze(["int"]),
  util: Object.freeze(["spd", "dex"]),
});
const FAMILY_OF = Object.freeze(Object.fromEntries(Object.entries(FAMILIES).flatMap(([f, ks]) => ks.map((k) => [k, f]))));

/** Afinidade de uma casa → famílias aceitas. */
// F8: AFFINITY, DESIGN e DROP abertos para a config central (rules/designConfig.js); a lista de cada
// afinidade continua congelada (a config troca a lista inteira, só ampliando).
const AFFINITY = {
  off: Object.freeze(["off", "mys"]),
  def: Object.freeze(["def"]),
  util: Object.freeze(["util"]),
  any: Object.freeze(["off", "def", "mys", "util"]),
};

const DESIGN = {
  maxSockets: 6,
  /** Engastes abertos pela classe da peça (índice = RANK_ORDER: E…Divina). */
  socketsByRank: { E: 1, D: 1, C: 2, B: 2, A: 3, S: 3, SS: 4, SSR: 4, legendary: 5, divine: 6 },
  /** Estrelas da arma que abrem +1 engaste cada (teto maxSockets). */
  starSockets: Object.freeze([3, 5]),
  /** Afinidade das 6 casas: 0–2 à esquerda, 3–5 à direita. */
  layout: Object.freeze({
    weapon: Object.freeze(["off", "off", "off", "any", "util", "any"]),
    armor: Object.freeze(["def", "def", "def", "any", "util", "any"]),
    trinket: Object.freeze(["any", "any", "any", "any", "any", "any"]),
  }),
  grades: 5,
  /** Grau I–V → classe mostrada (selo/cor). */
  gradeRank: Object.freeze(["D", "C", "A", "SS", "legendary"]),
  levelMax: 30,
  refineMax: 10,
  awakenMax: 3,
  /** Nível mínimo de cada estágio de despertar (1, 2, 3) e grau mínimo para despertar. */
  awakenLevel: Object.freeze([10, 20, 30]),
  awakenGrade: 3,
  /** Runas que dividem a fatia `runes` (8 = uma runa cheia por slot chega perto do subteto). */
  divisor: 8,
  /** Composição do valor: piso + nível + refino (soma 1) e o ganho por estágio de despertar. */
  floor: 0.4,
  levelShare: 0.45,
  refineShare: 0.15,
  awakenStep: 0.05,
  /** Secundária: fração do valor da principal. */
  secondary: 0.35,
  /** Pó Rúnico: multiplicador de custo por grau. */
  gradeMult: Object.freeze([1, 1.5, 2.2, 3.2, 4.5]),
  /** Subir de L para L+1 custa round((levelBase + L) × mult). */
  levelBase: 3,
  /** Refinar de r para r+1 custa round(refineBase × (r+1) × mult) + 1 runa doadora (mesma chave, grau ≥). */
  refineBase: 12,
  /** Despertar para o estágio s custa round(awakenCost[s-1] × mult). */
  awakenCost: [150, 400, 900],
  /** Dissolver devolve esta fração do pó investido + o valor do grau. */
  dissolveBack: 0.8,
  gradeDust: [5, 15, 45, 135, 405],
  /** Fusão: N iguais (mesma chave e grau) → 1 do grau seguinte. */
  fuseIn: 3,
  /** Conjunto de runas na MESMA peça: nº de runas → fração do subteto `set` em cada chave do conjunto. */
  setSteps: Object.freeze({ 2: 0.15, 4: 0.35, 6: 0.6 }),
};

/** Conjuntos: um por Domínio (a mitologia do jogo), duas chaves cada. */
const SETS = Object.freeze([
  { id: "noctis", domain: "floresta", keys: ["hp", "dmg"], name: "Lua de Noctis", theme: "trevas e regeneração" },
  { id: "zephyra", domain: "canion", keys: ["spd", "dex"], name: "Tempestade de Zéphyra", theme: "velocidade e golpes seguidos" },
  { id: "maru", domain: "gelo", keys: ["def", "hp"], name: "Maré de Marú", theme: "fortaleza e resistência" },
  { id: "aeryn", domain: "fabrica", keys: ["int", "acc"], name: "Engenharia Arcana de Aeryn", theme: "manoplas e catalisadores" },
  { id: "kragor", domain: "vulcao", keys: ["dmg", "acc"], name: "Chama Eterna de Kragor", theme: "fogo e dano contínuo" },
  { id: "iris", domain: "orbital", keys: ["acc", "int"], name: "Prisma de Íris", theme: "precisão e mente" },
  { id: "varkos", domain: "vermelha", keys: ["dmg", "def"], name: "Estandarte de Varkos", theme: "guerra" },
].map((s) => Object.freeze({ ...s, keys: Object.freeze(s.keys) })));
/**
 * F5: conjunto de UTILIDADE, fora dos Domínios (o banner sorteia só em SETS). Não dá número de luta: as runas
 * dele na MESMA peça cortam o desgaste (rules/durability.js, CONSERVATION_STEPS). Nasce no saque da elite da rua.
 */
const CONSERVATION = "conservacao";
const UTILITY_SETS = Object.freeze([Object.freeze({ id: CONSERVATION, domain: null, keys: Object.freeze([]), name: "Conservação", theme: "peças que duram" })]);
const ALL_SETS = Object.freeze([...SETS, ...UTILITY_SETS]);
const SET_BY_ID = new Map(ALL_SETS.map((s) => [s.id, s]));
const SET_OF_DOMAIN = Object.freeze(Object.fromEntries(SETS.map((s) => [s.domain, s.id])));

const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(Number(v) || 0)));
const r6 = (v) => Math.round(v * 1e6) / 1e6;

/** Normaliza uma runa (linha do banco ou objeto do teste). Campo inválido = null. */
function norm(r) {
  if (!r || !COMBAT_KEYS.includes(r.key)) return null;
  return {
    key: r.key,
    grade: clampInt(r.grade, 1, DESIGN.grades),
    level: clampInt(r.level || 1, 1, DESIGN.levelMax),
    refine: clampInt(r.refine, 0, DESIGN.refineMax),
    awaken: clampInt(r.awaken, 0, DESIGN.awakenMax),
    secondary: COMBAT_KEYS.includes(r.secondary) && r.secondary !== r.key ? r.secondary : null,
    set: SET_BY_ID.has(r.set) ? r.set : null,
  };
}

/** Valor da chave principal (fração da ficha). */
function mainValue(raw) {
  const r = norm(raw);
  if (!r) return 0;
  const D = DESIGN;
  const q = D.floor + (D.levelShare * (r.level - 1)) / (D.levelMax - 1) + (D.refineShare * r.refine) / D.refineMax;
  return r6(((B.CAP[r.key] || 0) * B.SHARE.runes * (r.grade / D.grades) * q * (1 + D.awakenStep * r.awaken)) / D.divisor);
}

/** { chave: fração } de UMA runa (principal + secundária), sem subteto. */
function runeStats(raw) {
  const r = norm(raw);
  if (!r) return {};
  const v = mainValue(r);
  const out = { [r.key]: v };
  // a secundária vale 35% do que a principal vale NA PRÓPRIA chave dela (proporção pelo teto de cada chave)
  if (r.secondary) out[r.secondary] = r6((v / (B.CAP[r.key] || 1)) * (B.CAP[r.secondary] || 0) * DESIGN.secondary);
  return out;
}

/** Soma de uma lista de runas, por chave, sem subteto (bonus.js corta). */
function runeSumV2(runes) {
  const out = {};
  for (const r of Array.isArray(runes) ? runes : []) for (const [k, v] of Object.entries(runeStats(r))) out[k] = r6((out[k] || 0) + v);
  return out;
}

/**
 * Conjuntos de runas de UMA peça → { chave: fração } (antes do subteto `set`). O degrau de 6 só vale se
 * uma das runas do conjunto estiver no despertar 3.
 */
function setBonusOfPiece(runes) {
  const count = {};
  const awake3 = {};
  for (const raw of Array.isArray(runes) ? runes : []) {
    const r = norm(raw);
    if (!r || !r.set) continue;
    count[r.set] = (count[r.set] || 0) + 1;
    if (r.awaken >= DESIGN.awakenMax) awake3[r.set] = true;
  }
  const out = {};
  for (const [id, n] of Object.entries(count)) {
    const step = n >= 6 && awake3[id] ? 6 : n >= 4 ? 4 : n >= 2 ? 2 : 0;
    const f = DESIGN.setSteps[step] || 0;
    if (!f) continue;
    for (const k of SET_BY_ID.get(id).keys) out[k] = r6((out[k] || 0) + B.sourceCap(k, "set") * f);
  }
  return out;
}

/** Que leiaute de casas uma peça usa. */
function layoutKind(item) {
  if (!item || !item.slot) return null;
  if (item.slot === "weapon") return "weapon";
  if (item.slot === "amulet" || item.slot === "relic") return "trinket";
  return "armor";
}

/** Engastes abertos numa cópia (classe da peça + estrelas da arma). Peça sem slot = 0. */
function socketsOpen(item, stars = 1) {
  const kind = layoutKind(item);
  if (!kind) return 0;
  let n = DESIGN.socketsByRank[item.rank] || 1;
  if (kind === "weapon") for (const s of DESIGN.starSockets) if ((Number(stars) || 1) >= s) n += 1;
  return Math.min(DESIGN.maxSockets, n);
}

/** As 6 casas de uma cópia: [{ index, affinity, open }]. */
function socketLayout(item, stars = 1) {
  const kind = layoutKind(item);
  if (!kind) return [];
  const open = socketsOpen(item, stars);
  return DESIGN.layout[kind].map((affinity, index) => ({ index, affinity, open: index < open }));
}

/** A runa cabe na casa `index` da cópia? Devolve null (cabe) ou o código do motivo. */
function fits(item, stars, index, raw) {
  const r = norm(raw);
  if (!r) return "rune";
  const casa = socketLayout(item, stars)[index];
  if (!casa) return "socketindex";
  if (!casa.open) return "socketclosed";
  return AFFINITY[casa.affinity].includes(FAMILY_OF[r.key]) ? null : "affinity";
}

const mult = (grade) => DESIGN.gradeMult[clampInt(grade, 1, DESIGN.grades) - 1];

/** Pó para subir de `level` até `to` (padrão +1). null = já no teto ou destino inválido. */
function levelCost(grade, level, to = null) {
  const from = clampInt(level, 1, DESIGN.levelMax);
  const dest = to == null ? from + 1 : Math.floor(Number(to));
  if (!Number.isInteger(dest) || dest <= from || dest > DESIGN.levelMax) return null;
  let powder = 0;
  for (let L = from; L < dest; L++) powder += Math.round((DESIGN.levelBase + L) * mult(grade));
  return { powder, to: dest };
}

/** Pó do refino r → r+1 (+ 1 runa doadora). null = no teto. */
function refineCost(grade, refine) {
  const r = clampInt(refine, 0, DESIGN.refineMax);
  if (r >= DESIGN.refineMax) return null;
  return { powder: Math.round(DESIGN.refineBase * (r + 1) * mult(grade)), donors: 1, to: r + 1 };
}

/** Despertar para o próximo estágio: { powder, to } ou { error }. */
function awakenCost(raw) {
  const r = norm(raw);
  if (!r) return { error: "rune" };
  if (r.awaken >= DESIGN.awakenMax) return { error: "max" };
  if (r.grade < DESIGN.awakenGrade) return { error: "awakengrade" };
  const need = DESIGN.awakenLevel[r.awaken];
  if (r.level < need) return { error: "awakenlevel", need };
  return { powder: Math.round(DESIGN.awakenCost[r.awaken] * mult(r.grade)), to: r.awaken + 1 };
}

/** Pó investido numa runa (nível + refino + despertar), para devolver ao dissolver. */
function invested(raw) {
  const r = norm(raw);
  if (!r) return 0;
  let p = r.level > 1 ? levelCost(r.grade, 1, r.level).powder : 0;
  for (let i = 0; i < r.refine; i++) p += refineCost(r.grade, i).powder;
  for (let s = 0; s < r.awaken; s++) p += Math.round(DESIGN.awakenCost[s] * mult(r.grade));
  return p;
}

/** Dissolver: pó devolvido (80% do investido + o valor do grau). */
const dissolveValue = (raw) => {
  const r = norm(raw);
  return r ? Math.floor(invested(r) * DESIGN.dissolveBack) + DESIGN.gradeDust[r.grade - 1] : 0;
};

/** Fusão de 3 runas: { grade, key, powderBack } ou { error }. Mesmas chave e grau; devolve o pó investido nelas. */
function fusePreview(list) {
  const rs = (Array.isArray(list) ? list : []).map(norm);
  if (rs.length !== DESIGN.fuseIn || rs.some((r) => !r)) return { error: "fusecount" };
  const { key, grade } = rs[0];
  if (rs.some((r) => r.key !== key || r.grade !== grade)) return { error: "fusesame" };
  if (grade >= DESIGN.grades) return { error: "max" };
  return { key, grade: grade + 1, powderBack: Math.floor(rs.reduce((a, r) => a + invested(r), 0) * DESIGN.dissolveBack) };
}

/** Secundária sorteada por uma semente inteira (o servidor grava a semente no nascimento). */
function secondaryOf(key, seed) {
  const pool = COMBAT_KEYS.filter((k) => k !== key);
  return pool[Math.abs(Math.floor(Number(seed) || 0)) % pool.length];
}

// ── F3b: de onde a runa nasce no jogo (saque conferido pelo servidor) ──
/**
 * Saque de runa por luta VENCIDA (o servidor chama depois de conferir a vitória):
 *   • Domínio, setores 7–9: chance por setor; a 1ª vitória do setor garante; grau pelo Domínio; conjunto = o Domínio;
 *   • chefe do Domínio (setor 10): garantida, grau do Domínio +1 (teto V);
 *   • elite da rua: chance pequena, grau I–II, sem conjunto.
 * Chave principal: 70% uma das duas do conjunto, senão qualquer chave de luta. Nunca sai de giro pago aqui.
 */
const DROP = {
  /** Setor → chance (0–1) de cair uma runa na vitória. */
  sectorChance: { 7: 0.2, 8: 0.25, 9: 0.3 },
  /** Grau base do Domínio (o chefe soma 1). Segue a ordem dos Domínios (nível pedido 5…29). */
  domainGrade: { floresta: 1, canion: 2, gelo: 2, fabrica: 3, vulcao: 3, orbital: 4, vermelha: 4 },
  eliteChance: 0.03,
  /** Elite: chance do grau II (o resto é grau I). */
  eliteGradeII: 0.25,
  /** F5: fração das runas da elite que nascem no conjunto de Conservação. */
  eliteConservation: 0.5,
  /** Fração das runas de conjunto que nascem numa chave do próprio conjunto. */
  setKeyShare: 0.7,
};

/** Chave principal pelo conjunto: `R()` em [0,1). */
function pickKey(setId, R) {
  const set = SET_BY_ID.get(setId);
  if (set && set.keys.length && R() < DROP.setKeyShare) return set.keys[Math.min(1, Math.floor(R() * 2))];
  return COMBAT_KEYS[Math.min(COMBAT_KEYS.length - 1, Math.floor(R() * COMBAT_KEYS.length))];
}

/**
 * A runa que esta vitória entrega, ou null. `fight` = { origin, domain?, sector?, boss?, first?, elite? }.
 * Devolve { key, grade, set, origin: "domain"|"boss"|"loot" }.
 */
function fightRuneDrop(fight, R) {
  const f = fight || {};
  if (f.origin === "domain") {
    const base = DROP.domainGrade[f.domain];
    const sector = Number(f.sector) || 0;
    if (!base) return null;
    const set = SET_OF_DOMAIN[f.domain] || null;
    if (f.boss) return { key: pickKey(set, R), grade: Math.min(DESIGN.grades, base + 1), set, origin: "boss" };
    const chance = DROP.sectorChance[sector];
    if (!chance) return null;
    if (!f.first && !(R() < chance)) return null;
    return { key: pickKey(set, R), grade: base, set, origin: "domain" };
  }
  if (f.origin === "mob" && f.elite) {
    if (!(R() < DROP.eliteChance)) return null;
    const grade = R() < DROP.eliteGradeII ? 2 : 1;
    const set = R() < DROP.eliteConservation ? CONSERVATION : null;
    return { key: pickKey(set, R), grade, set, origin: "loot" };
  }
  return null;
}

/** Regras públicas (o aparelho desenha casas, custos e conjuntos sem número solto). */
function publicRules() {
  return { rulesVersion: RULES_VERSION, design: DESIGN, families: FAMILIES, affinity: AFFINITY, sets: ALL_SETS, keys: COMBAT_KEYS, drop: DROP };
}

module.exports = {
  RULES_VERSION, COMBAT_KEYS, FAMILIES, FAMILY_OF, AFFINITY, DESIGN, SETS, UTILITY_SETS, ALL_SETS, CONSERVATION, SET_BY_ID, SET_OF_DOMAIN,
  norm, mainValue, runeStats, runeSumV2, setBonusOfPiece, layoutKind, socketsOpen, socketLayout, fits,
  levelCost, refineCost, awakenCost, invested, dissolveValue, fusePreview, secondaryOf, publicRules,
  DROP, pickKey, fightRuneDrop,
};
