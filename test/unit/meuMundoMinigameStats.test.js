// R9 (2026-12-03, regra do Alex) — status dos minijogos: cada jogo dá dois status, todos juntos cobrem
// os seis (até o HP = vigor); só multiplayer; vitória +3 para cima, derrota −1/−2; metade de cima vence.
const test = require("node:test");
const assert = require("node:assert");
const L = require("../../src/utils/meuMundoLife");
const A = require("../../src/utils/meuMundoAdventure");
const F = require("../../src/utils/meuMundoFight");
const Power = require("../../src/utils/meuMundoPower");
const { topHalfWinners } = require("../../src/realtime/meuMundoPractice");

const NOON = Date.parse("2026-11-02T18:00:00Z");
const seq = (...xs) => {
  let i = 0;
  return () => xs[i++ % xs.length];
};

test("tabela: os 5 minijogos da sala cobrem os 6 status, dois por jogo", () => {
  const all = new Set(Object.values(A.MINIGAME_STATS).flat());
  assert.deepEqual([...all].sort(), ["accuracy", "dexterity", "intelligence", "speed", "strength", "vigor"]);
  for (const [g, ks] of Object.entries(A.MINIGAME_STATS)) {
    assert.equal(ks.length, 2, g);
    assert.ok(A.ACTIVITIES[g], `${g} é uma atividade`);
    for (const k of ks) assert.ok(L.ATTRS.includes(k), `${k} é atributo da vida`);
  }
  assert.deepEqual(A.MINIGAME_STATS.paint, ["intelligence", "accuracy"]);
});

test("sorteio: vitória 3…6 (sorte +2), derrota −1/−2, sem resultado = nada", () => {
  assert.deepEqual(A.rollMinigameStats("paint", { win: true, decided: true }, seq(0, 0.9, 0.999, 0.9)), { intelligence: 3, accuracy: 6 });
  assert.deepEqual(A.rollMinigameStats("paint", { win: true, decided: true }, seq(0.999, 0.01)), { intelligence: 8, accuracy: 8 });
  assert.deepEqual(A.rollMinigameStats("jetpack", { win: false, decided: true }, seq(0, 0.99)), { speed: -1, dexterity: -2 });
  assert.deepEqual(A.rollMinigameStats("jetpack", { win: true, decided: false }, Math.random), {});
  assert.deepEqual(A.rollMinigameStats("laminas", { win: true, decided: true }, Math.random), {}, "luta tem o drop da luta");
  for (let i = 0; i < 500; i++) {
    for (const v of Object.values(A.rollMinigameStats("noturno", { win: true, decided: true }, Math.random))) assert.ok(v >= 3 && v <= 8);
    for (const v of Object.values(A.rollMinigameStats("noturno", { win: false, decided: true }, Math.random))) assert.ok(v === -1 || v === -2);
  }
});

test("vigor nasce em 0, aparece no retrato e personagem de antes ganha 0", () => {
  const s = L.birth(5, NOON);
  assert.equal(s.vigor, 0);
  assert.equal(s.peaks.vigor, 0);
  assert.equal(L.dropAttr(s, "vigor", 5), 5);
  assert.equal(s.peaks.vigor, 5);
});

test("derrota tira, mas nunca abaixo do piso (60% do pico)", () => {
  const s = L.birth(5, NOON);
  s.simAt = NOON;
  L.dropAttr(s, "vigor", 10);
  assert.equal(L.loseAttr(s, "vigor", 2), -2);
  assert.equal(s.vigor, 8);
  s.vigor = 6.5; // perto do piso (6)
  assert.equal(L.loseAttr(s, "vigor", 2), -0.5);
  assert.equal(s.vigor, 6);
  assert.equal(L.loseAttr(s, "vigor", 2), 0, "no piso não cai mais");
  const z = L.birth(9, NOON);
  assert.equal(L.loseAttr(z, "vigor", 2), 0, "zero não fica negativo");
});

test("metade de cima vence: Jetpack de 4 = os dois primeiros (computador ocupa lugar)", () => {
  const p = (userId) => ({ userId });
  assert.deepEqual([...topHalfWinners([p(1), p(2), p(3), p(4)])], [1, 2]);
  assert.deepEqual([...topHalfWinners([p(1), { userId: null }, p(3), p(4)])], [1], "bot em 2º leva a vaga");
  assert.deepEqual([...topHalfWinners([p(1), p(2), p(3)])], [1]);
  assert.deepEqual([...topHalfWinners([p(1), p(2)])], [1]);
  assert.deepEqual([...topHalfWinners([p(1), p(2), p(3), p(4)], (x) => x.userId !== 2)], [1], "quem saiu não vence");
  assert.deepEqual([...topHalfWinners([null, p(2), p(3), p(4)])], [2]);
});

test("vigor soma no HP da luta (ficha com e sem classe) e no Poder", () => {
  const st = { strength: 100, speed: 100, intelligence: 100, dexterity: 100 };
  const cls = { flat: {}, pct: {} };
  assert.equal(F.heroSheet("aurion", 5, { ...st, vigor: 7.4 }).hp - F.heroSheet("aurion", 5, st).hp, 7);
  assert.equal(F.heroSheet("aurion", 5, { ...st, vigor: 12 }, undefined, undefined, cls).hp - F.heroSheet("aurion", 5, st, undefined, undefined, cls).hp, 12);
  const base = Power.powerScore(F, { attrs: { strength: 10 }, level: 3 });
  const more = Power.powerScore(F, { attrs: { strength: 10, vigor: 9 }, level: 3 });
  assert.equal(more.total - base.total, 9);
  assert.equal(more.parts.hp - base.parts.hp, 9);
});
