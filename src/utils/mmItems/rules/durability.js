/**
 * Afiação e estrutura das peças (runas v2, F5) — regra PURA, sem banco.
 *
 * - `edge` (afiação, só arma) e `wear` (estrutura, toda peça) vão de 0 a 100. Cópia nova ou de antes da
 *   migration = 100.
 * - Só a LUTA conferida gasta (o servidor calcula no fechamento da luta re-simulada). Nada gasta por
 *   tempo: quem fica meses fora volta com tudo igual.
 * - Arma: afiação pelos golpes dados (e a estrutura a uma fração disso). Proteção: estrutura pelos golpes
 *   recebidos. Acessório: metade da proteção.
 * - Resultado da luta (perfeita/normal/difícil/derrota) multiplica; classe alta gasta menos; o conjunto
 *   de Conservação (runas na MESMA peça) corta a perda.
 * - Piso: abaixo de 40 a peça rende menos, linear até −25% em 0. Nunca zera, nunca quebra, nunca tira
 *   nível, estrelas nem runas.
 * - Manutenção (Ferreiro da Forja / Arsenal): devolve a 100 por moedas do jogo, barato.
 */
const { RANK_ORDER } = require("./rank");

const RULES_VERSION = "durability-v1";
const MAX = 100;

// F8: objetos abertos (não congelados) para a config central (rules/designConfig.js) aplicar a versão
// gravada pelo admin. Ninguém fora dela escreve aqui.
const DESIGN = {
  /** Abaixo disto a peça começa a render menos. */
  floor: 40,
  /** Perda máxima de rendimento (em 0). */
  maxPenalty: 0.25,
  /** Perda por luta: base + por golpe, antes dos multiplicadores. */
  edge: { base: 0.3, perHit: 0.03 },
  /** A estrutura da arma gasta esta fração da afiação. */
  weaponWear: 0.4,
  armor: { base: 0.3, perHitTaken: 0.05 },
  /** Acessório gasta esta fração da proteção. */
  trinketWear: 0.5,
  /** Teto da perda numa luta só (por medida). */
  capPerFight: 2.5,
  /** Resultado → multiplicador. */
  outcome: { perfect: 0.5, normal: 1, hard: 1.4, loss: 1.6 },
  /** Vitória difícil: tomou ao menos isto de golpes OU durou ao menos isto (s). */
  hardHitsTaken: 12,
  hardSeconds: 120,
  /** Classe → resistência: perda × (1 − rankStep × índice da classe). E = 1, Divina = 0,55. */
  rankStep: 0.05,
  /** Manutenção: moedas por ponto que falta, × (1 + rankCost × índice da classe), arredondado para cima. */
  coinsPerPoint: 0.2,
  rankCost: 0.3,
};

/** Conjunto de Conservação: nº de runas dele na peça → corte da perda. */
const CONSERVATION_STEPS = Object.freeze({ 2: 0.15, 4: 0.35, 6: 0.6 });

const WEAPON_SHOP_CARE = Object.freeze({ weapons: "sharpen", hammers: "sharpen", bows: "tension", guns: "calibrate", staffs: "recharge" });
const ARMOR_SLOTS = Object.freeze(["offhand", "helm", "chest", "gloves", "boots"]);

const r2 = (v) => Math.round(v * 100) / 100;
const clamp = (v) => Math.max(0, Math.min(MAX, Number.isFinite(Number(v)) ? Number(v) : MAX));

/** Que tipo de peça para o desgaste: "weapon" | "armor" | "trinket" | null. */
function kindOf(item) {
  if (!item || !item.slot) return null;
  if (item.slot === "weapon") return "weapon";
  if (ARMOR_SLOTS.includes(item.slot)) return "armor";
  return "trinket";
}

/** Manutenção pela categoria: afiar / ajustar tensão / calibrar / recarga mágica / reparar / purificar. */
function careOf(item) {
  const kind = kindOf(item);
  if (kind === "weapon") return WEAPON_SHOP_CARE[item.shop] || "sharpen";
  if (kind === "armor") return "repair";
  if (kind === "trinket") return "purify";
  return null;
}

/** Resultado da luta pelo veredito re-simulado. */
function outcomeOf(verdict) {
  const v = verdict || {};
  if (!v.win || v.abandoned) return "loss";
  const hitsTaken = Number(v.hitsTaken) || 0;
  if (hitsTaken === 0) return "perfect";
  const seconds = (Number(v.steps) || 0) * (Number(v.dt) || 0);
  if (hitsTaken >= DESIGN.hardHitsTaken || seconds >= DESIGN.hardSeconds) return "hard";
  return "normal";
}

/** Corte da perda pelo nº de runas de Conservação na peça. */
function conservationCut(count) {
  let cut = 0;
  for (const [n, f] of Object.entries(CONSERVATION_STEPS)) if ((Number(count) || 0) >= Number(n)) cut = f;
  return cut;
}

const rankFactor = (item) => Math.max(0, 1 - DESIGN.rankStep * (RANK_ORDER[item && item.rank] || 0));

/**
 * Perda de UMA peça numa luta. `verdict` = { win, abandoned, hits, hitsTaken, steps, dt }.
 * Devolve { edge, wear } (pontos a tirar; edge só em arma).
 */
function fightLoss(item, verdict, { conservation = 0 } = {}) {
  const kind = kindOf(item);
  if (!kind) return { edge: 0, wear: 0 };
  const v = verdict || {};
  const mult = DESIGN.outcome[outcomeOf(v)] * rankFactor(item) * (1 - conservationCut(conservation));
  const cap = (x) => r2(Math.min(DESIGN.capPerFight, Math.max(0, x)));
  if (kind === "weapon") {
    const edge = (DESIGN.edge.base + DESIGN.edge.perHit * (Number(v.hits) || 0)) * mult;
    return { edge: cap(edge), wear: cap(edge * DESIGN.weaponWear) };
  }
  const wear = (DESIGN.armor.base + DESIGN.armor.perHitTaken * (Number(v.hitsTaken) || 0)) * mult;
  return { edge: 0, wear: cap(kind === "trinket" ? wear * DESIGN.trinketWear : wear) };
}

/** Aplica a perda (nunca abaixo de 0). */
function applyLoss(state, loss) {
  return { edge: r2(Math.max(0, clamp(state && state.edge) - (loss.edge || 0))), wear: r2(Math.max(0, clamp(state && state.wear) - (loss.wear || 0))) };
}

/** A medida que vale para o rendimento: arma = a menor das duas; o resto = estrutura. */
function conditionOf(item, state) {
  const wear = clamp(state && state.wear);
  return kindOf(item) === "weapon" ? Math.min(wear, clamp(state && state.edge)) : wear;
}

/** Multiplicador do rendimento da peça (0,75…1). */
function factorOf(item, state) {
  const c = conditionOf(item, state);
  if (c >= DESIGN.floor) return 1;
  return Math.round((1 - DESIGN.maxPenalty * ((DESIGN.floor - c) / DESIGN.floor)) * 10000) / 10000;
}

/** Preço da manutenção (moedas) para voltar a 100. 0 = nada a fazer. */
function careCost(item, state) {
  const kind = kindOf(item);
  if (!kind) return 0;
  const missing = (MAX - clamp(state && state.wear)) + (kind === "weapon" ? MAX - clamp(state && state.edge) : 0);
  if (missing <= 0.0001) return 0;
  return Math.ceil(missing * DESIGN.coinsPerPoint * (1 + DESIGN.rankCost * (RANK_ORDER[item.rank] || 0)));
}

/** Para a tela: tudo que o aparelho precisa sem número solto. */
function viewOf(item, state) {
  const kind = kindOf(item);
  if (!kind) return null;
  const edge = kind === "weapon" ? clamp(state && state.edge) : null;
  return { kind, care: careOf(item), edge, wear: clamp(state && state.wear), factor: factorOf(item, state), cost: careCost(item, state) };
}

function publicRules() {
  return { rulesVersion: RULES_VERSION, max: MAX, design: DESIGN, conservation: CONSERVATION_STEPS };
}

module.exports = { RULES_VERSION, MAX, DESIGN, CONSERVATION_STEPS, kindOf, careOf, outcomeOf, conservationCut, fightLoss, applyLoss, conditionOf, factorOf, careCost, viewOf, publicRules };
