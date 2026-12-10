// src/utils/mmItems/rules/designConfig.js — Runas v2 F8 (10/12/2026): CONFIG CENTRAL DE DESIGN.
//
// Um registro só dos números de design que o admin pode trocar sem deploy: engastes por classe, afinidades das
// casas, custos das runas, desgaste e manutenção (F5), saque de runas (F3b) e mercado (F7). Os números moram nos
// DESIGN de cada regra (runesV2.js, durability.js, market.js); aqui fica a lista do que é editável, a faixa de
// cada um e a aplicação da versão gravada (tb_mm_design_config, mig 489) por cima do padrão do código.
//
// Regra PURA (sem banco). O serviço é MeuMundoDesignConfigService.
//
// "Nunca reescreve status de jogador em silêncio":
//  • cada número diz o seu `effect`: "future" (só pesa no que acontecer daqui para frente: chance, custo, preço,
//    perda por luta) ou "current" (muda como algo JÁ guardado é lido: casas abertas de peças existentes,
//    afinidade das casas, rendimento de peça já gasta). Mudar um "current" pede confirmação explícita (`ack`)
//    e fica marcado no histórico.
//  • casas por classe só SOBEM e afinidades só AMPLIAM (nunca fecham casa com runa nem expulsam runa engastada);
//  • nenhuma linha de jogador é reescrita: a config só muda a leitura e as próximas contas.
"use strict";

const RV = require("./runesV2");
const D = require("./durability");
const M = require("./market");

const CONFIG_VERSION = "design-config-v1";

const ROOTS = Object.freeze({ runes: RV.DESIGN, drop: RV.DROP, affinity: RV.AFFINITY, wear: D.DESIGN, market: M.DESIGN });
const RANKS = Object.freeze(["E", "D", "C", "B", "A", "S", "SS", "SSR", "legendary", "divine"]);
const FAMILY_IDS = Object.freeze(Object.keys(RV.FAMILIES));

const reg = [];
/** int | num | families. `mono`: "up" (só sobe) | "superset" (só amplia). */
function add(key, group, label, type, min, max, effect = "future", mono = null) {
  reg.push(Object.freeze({ key, group, label, type, min, max, effect, mono }));
}

// engastes e afinidades (mudam a leitura de peças já existentes → "current", e só abrem)
for (const r of RANKS) add(`runes.socketsByRank.${r}`, "sockets", `Casas abertas na classe ${r}`, "int", 1, RV.DESIGN.maxSockets, "current", "up");
for (const a of ["off", "def", "util"]) add(`affinity.${a}`, "affinity", `Casa "${a}" aceita as famílias`, "families", null, null, "current", "superset");

// custos das runas (Pó Rúnico)
add("runes.levelBase", "costs", "Subir nível: base do custo", "int", 0, 100);
add("runes.refineBase", "costs", "Refinar: base do custo", "int", 0, 500);
for (let i = 0; i < 3; i++) add(`runes.awakenCost.${i}`, "costs", `Despertar ${i + 1}: custo`, "int", 0, 100000);
add("runes.dissolveBack", "costs", "Dissolver: fração do pó investido que volta", "num", 0, 1);
for (let i = 0; i < 5; i++) add(`runes.gradeDust.${i}`, "costs", `Dissolver: pó do grau ${["I", "II", "III", "IV", "V"][i]}`, "int", 0, 100000);
add("runes.fuseIn", "costs", "Fusão: runas iguais por 1 do grau seguinte", "int", 2, 10);

// desgaste (F5)
add("wear.edge.base", "wear", "Afiação: perda base por luta", "num", 0, 5);
add("wear.edge.perHit", "wear", "Afiação: perda por golpe dado", "num", 0, 1);
add("wear.weaponWear", "wear", "Estrutura da arma: fração da afiação", "num", 0, 1);
add("wear.armor.base", "wear", "Proteção: perda base por luta", "num", 0, 5);
add("wear.armor.perHitTaken", "wear", "Proteção: perda por golpe recebido", "num", 0, 1);
add("wear.trinketWear", "wear", "Acessório: fração da proteção", "num", 0, 1);
add("wear.capPerFight", "wear", "Teto de perda numa luta", "num", 0, 20);
for (const o of ["perfect", "normal", "hard", "loss"]) add(`wear.outcome.${o}`, "wear", `Multiplicador: ${o}`, "num", 0, 5);
add("wear.hardHitsTaken", "wear", "Vitória difícil: golpes recebidos", "int", 1, 200);
add("wear.hardSeconds", "wear", "Vitória difícil: segundos", "int", 10, 3600);
add("wear.rankStep", "wear", "Resistência por classe (corte da perda)", "num", 0, 0.09);
add("wear.floor", "wear", "Piso: abaixo disto a peça rende menos", "int", 0, 100, "current");
add("wear.maxPenalty", "wear", "Perda máxima de rendimento (em 0)", "num", 0, 0.9, "current");
add("wear.coinsPerPoint", "care", "Manutenção: moedas por ponto", "num", 0, 20);
add("wear.rankCost", "care", "Manutenção: acréscimo por classe", "num", 0, 5);

// saque de runas (F3b)
for (const s of [7, 8, 9]) add(`drop.sectorChance.${s}`, "drop", `Domínio setor ${s}: chance de runa`, "num", 0, 1);
for (const d of Object.keys(RV.DROP.domainGrade)) add(`drop.domainGrade.${d}`, "drop", `Grau base do Domínio ${d}`, "int", 1, RV.DESIGN.grades);
add("drop.eliteChance", "drop", "Elite da rua: chance de runa", "num", 0, 1);
add("drop.eliteGradeII", "drop", "Elite da rua: chance do grau II", "num", 0, 1);
add("drop.eliteConservation", "drop", "Elite da rua: fração de Conservação", "num", 0, 1);
add("drop.setKeyShare", "drop", "Runa de conjunto: fração na chave do conjunto", "num", 0, 1);

// mercado (F7) — o mínimo 2 e a taxa ≤ 50% garantem a CHECK fee < price da mig 488
for (const t of ["common", "special", "god"]) add(`market.PRICE_MIN.${t}`, "market", `Preço mínimo (${t})`, "int", 2, 1000000);
add("market.PRICE_MAX", "market", "Preço máximo", "int", 2, 1000000);
add("market.FEE_PCT", "market", "Taxa do mercado (%) que some", "int", 0, 50);
add("market.EARN.WIN", "market", "Marcos por vitória", "int", 0, 1000);
add("market.EARN.DOMAIN_HIGH", "market", "Marcos por vitória no Domínio 7+", "int", 0, 1000);
add("market.EARN.BOSS", "market", "Marcos por chefe", "int", 0, 1000);
add("market.EARN.DAILY_CAP", "market", "Teto de Marcos por dia", "int", 0, 10000);
add("market.OPEN_MAX", "market", "Anúncios abertos por pessoa", "int", 1, 50);

const REGISTRY = Object.freeze(reg);
const BY_KEY = new Map(REGISTRY.map((e) => [e.key, e]));

// ── caminho ──────────────────────────────────────────────────────────────────
function locate(key) {
  const parts = key.split(".");
  let obj = ROOTS[parts[0]];
  for (let i = 1; i < parts.length - 1; i++) obj = obj && obj[parts[i]];
  if (!obj) throw new Error(`designConfig: caminho inexistente ${key}`);
  return { obj, prop: parts[parts.length - 1] };
}
const read = (key) => {
  const { obj, prop } = locate(key);
  const v = obj[prop];
  return Array.isArray(v) ? [...v] : v;
};
function write(key, v) {
  const { obj, prop } = locate(key);
  if (!(prop in obj)) throw new Error(`designConfig: ${key} não existe no DESIGN`);
  obj[prop] = Array.isArray(v) ? Object.freeze([...v]) : v;
}

/** O padrão do código, lido UMA vez ao carregar (antes de qualquer versão do admin). */
const DEFAULTS = Object.freeze(Object.fromEntries(REGISTRY.map((e) => [e.key, read(e.key)])));

const same = (a, b) => (Array.isArray(a) || Array.isArray(b) ? JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort()) : a === b);

/** Valor normalizado ou { error }. */
function coerce(e, raw) {
  if (e.type === "families") {
    if (!Array.isArray(raw) || !raw.length) return { error: "type" };
    const uniq = [...new Set(raw.map(String))];
    if (uniq.some((f) => !FAMILY_IDS.includes(f))) return { error: "family" };
    return { value: FAMILY_IDS.filter((f) => uniq.includes(f)) };
  }
  const n = typeof raw === "string" ? Number(raw.replace(",", ".")) : Number(raw);
  if (raw === null || raw === "" || !Number.isFinite(n)) return { error: "type" };
  if (e.type === "int" && !Number.isInteger(n)) return { error: "int" };
  if (n < e.min || n > e.max) return { error: "range" };
  return { value: e.type === "num" ? Math.round(n * 1e6) / 1e6 : n };
}

/** { chave: valor } que vale hoje (padrão + versão aplicada). */
function current() {
  return Object.fromEntries(REGISTRY.map((e) => [e.key, read(e.key)]));
}

/**
 * Valida uma troca contra o que vale hoje. `changes` = { chave: valor | null } (null = volta ao padrão).
 * Devolve { ok, errors: [{ key, code }], next: overrides completos, diff: [{ key, before, after, effect }] }.
 */
function plan(changes, overrides = {}, now = current()) {
  const errors = [];
  const next = { ...overrides };
  for (const [key, raw] of Object.entries(changes || {})) {
    const e = BY_KEY.get(key);
    if (!e) {
      errors.push({ key, code: "unknown" });
      continue;
    }
    if (raw === null) {
      delete next[key];
      continue;
    }
    const c = coerce(e, raw);
    if (c.error) errors.push({ key, code: c.error });
    else if (same(c.value, DEFAULTS[key])) delete next[key];
    else next[key] = c.value;
  }
  const after = { ...DEFAULTS, ...next };
  const diff = [];
  for (const e of REGISTRY) {
    const b = now[e.key];
    const a = after[e.key];
    if (same(a, b)) continue;
    if (e.mono === "up" && a < b) errors.push({ key: e.key, code: "onlyUp" });
    if (e.mono === "superset" && !b.every((f) => a.includes(f))) errors.push({ key: e.key, code: "onlyWiden" });
    diff.push({ key: e.key, before: b, after: a, effect: e.effect });
  }
  for (const t of ["common", "special", "god"]) {
    if (after[`market.PRICE_MIN.${t}`] > after["market.PRICE_MAX"]) errors.push({ key: `market.PRICE_MIN.${t}`, code: "minOverMax" });
  }
  return { ok: errors.length === 0, errors, next, diff };
}

/** Põe o padrão de volta e aplica `overrides` (só chaves do registro que passam na faixa). */
function apply(overrides = {}) {
  for (const e of REGISTRY) write(e.key, DEFAULTS[e.key]);
  const skipped = [];
  for (const [key, raw] of Object.entries(overrides || {})) {
    const e = BY_KEY.get(key);
    const c = e ? coerce(e, raw) : { error: "unknown" };
    if (c.error) skipped.push(key);
    else write(key, c.value);
  }
  return { skipped };
}

/** O registro com padrão e valor de hoje (para o painel). */
function view() {
  const now = current();
  return REGISTRY.map((e) => ({ ...e, default: DEFAULTS[e.key], value: now[e.key], changed: !same(now[e.key], DEFAULTS[e.key]) }));
}

module.exports = { CONFIG_VERSION, REGISTRY, DEFAULTS, FAMILY_IDS, current, plan, apply, view };
