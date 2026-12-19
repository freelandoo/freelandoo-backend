// test/unit/meuMundoTrainer.test.js — lore v2 F2: curva e ganho do nível do treinador.
const test = require("node:test");
const assert = require("node:assert/strict");
const T = require("../../src/utils/meuMundoTrainer");

test("nível 1 com zero; a curva sobe sempre e o custo nunca cai", () => {
  assert.deepEqual(T.trainerLevelOf(0), { level: 1, into: 0, need: T.xpForLevel(2), total: 0 });
  let prevNeed = 0;
  for (let L = 1; L <= 60; L++) {
    const need = T.xpForLevel(L + 1) - T.xpForLevel(L);
    assert.ok(need >= prevNeed, `custo do nível ${L} (${need}) < anterior (${prevNeed})`);
    prevNeed = need;
  }
});

test("trainerLevelOf bate com a tabela nas bordas", () => {
  for (const L of [2, 3, 5, 8, 11, 14, 17, 20, 23, 27, 30, 45]) {
    const at = T.trainerLevelOf(T.xpForLevel(L));
    assert.equal(at.level, L);
    assert.equal(at.into, 0);
    assert.equal(T.trainerLevelOf(T.xpForLevel(L) - 1).level, L - 1);
  }
});

test("G1 (Alex, 18/12): custo n → n+1 = 120 + 60 × (n − 1); acumulado 120(L−1) + 30(L−1)(L−2)", () => {
  const cost = (n) => T.xpForLevel(n + 1) - T.xpForLevel(n);
  assert.deepEqual([cost(1), cost(2), cost(10), cost(20)], [120, 180, 660, 1260]);
  for (let L = 1; L <= 40; L++) assert.equal(T.xpForLevel(L), 120 * (L - 1) + 30 * (L - 1) * (L - 2), String(L));
  assert.equal(T.trainerTable(30).length, 30);
});

test("G1: luta dá valor FIXO ao treinador (10 vitória, 20 elite, 0 derrota)", () => {
  assert.equal(T.fightGain(true), 10);
  assert.equal(T.fightGain(true, true), 20);
  assert.equal(T.fightGain(false, true), 0);
});

test("fração por fonte e teto do dia", () => {
  assert.equal(T.shareOf("minigame", 10), 10);
  assert.equal(T.shareOf("fight", 45), 0, "luta não é fração: fightGain");
  assert.equal(T.shareOf("quest", 100), 0); // missão não é fração: entra inteira por fora
  assert.equal(T.capRoom(0), T.GAIN.dailyCap);
  assert.equal(T.capRoom(T.GAIN.dailyCap + 50), 0);
});

test("cuidar/treinar: só horas úteis inteiras e refeições até o limite", () => {
  assert.deepEqual(T.dayUnits({ hours: { training: 2.5, studying: 1.2 }, mealsEaten: 2 }), { meals: 2, hours: 3 });
  // treino passa das 4 h úteis, estudo das 5: conta só 9
  assert.deepEqual(T.dayUnits({ hours: { training: 7, studying: 8 }, mealsEaten: 6 }), { meals: 3, hours: 9 });
  assert.deepEqual(T.dayUnits(null), { meals: 0, hours: 0 });
});
