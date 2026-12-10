// Runas v2, F5 (09/12/2026) — afiação e estrutura (src/utils/mmItems/rules/durability.js) e o piso no bônus.
const test = require("node:test");
const assert = require("node:assert");
const D = require("../../src/utils/mmItems/rules/durability");
const RV = require("../../src/utils/mmItems/rules/runesV2");
const Bonus = require("../../src/utils/mmItems/rules/bonus");
const ClassStats = require("../../src/utils/mmItems/rules/classStats");
const Items = require("../../src/utils/mmItems");

const sword = Items.GEAR.find((it) => it.slot === "weapon" && it.shop === "weapons" && it.rank === "E");
const divine = Items.GEAR.find((it) => it.slot === "weapon" && it.rank === "divine");
const bow = Items.GEAR.find((it) => it.shop === "bows");
const gun = Items.GEAR.find((it) => it.shop === "guns");
const staff = Items.GEAR.find((it) => it.shop === "staffs");
const helm = Items.GEAR.find((it) => it.slot === "helm" && it.category === "armor");
const amulet = Items.GEAR.find((it) => it.slot === "amulet");
const V = (o = {}) => ({ win: true, hits: 20, hitsTaken: 5, steps: 1000, dt: 1 / 30, ...o });

test("categoria da manutenção pela peça", () => {
  assert.deepStrictEqual([sword, bow, gun, staff, helm, amulet].map(D.careOf), ["sharpen", "tension", "calibrate", "recharge", "repair", "purify"]);
  assert.strictEqual(D.kindOf({ slot: null }), null);
});

test("resultado: perfeita / normal / difícil (golpes ou duração) / derrota / abandono", () => {
  assert.strictEqual(D.outcomeOf(V({ hitsTaken: 0 })), "perfect");
  assert.strictEqual(D.outcomeOf(V()), "normal");
  assert.strictEqual(D.outcomeOf(V({ hitsTaken: 12 })), "hard");
  assert.strictEqual(D.outcomeOf(V({ steps: 120 * 30 })), "hard");
  assert.strictEqual(D.outcomeOf(V({ win: false })), "loss");
  assert.strictEqual(D.outcomeOf(V({ abandoned: true })), "loss");
});

test("arma perde afiação por golpes dados (estrutura a 40%); proteção por golpes recebidos; acessório metade", () => {
  const w = D.fightLoss(sword, V());
  assert.ok(Math.abs(w.edge - 0.9) < 1e-9, `edge ${w.edge}`);
  assert.ok(Math.abs(w.wear - 0.36) < 1e-9, `wear ${w.wear}`);
  const more = D.fightLoss(sword, V({ hits: 40 }));
  assert.ok(more.edge > w.edge);
  const h = D.fightLoss(helm, V());
  assert.strictEqual(h.edge, 0);
  assert.ok(D.fightLoss(helm, V({ hitsTaken: 10 })).wear > h.wear);
  const a = D.fightLoss({ ...amulet, rank: helm.rank }, V());
  assert.ok(Math.abs(a.wear - h.wear * 0.5) < 0.011);
});

test("perfeita gasta menos que normal < difícil < derrota; classe alta gasta menos; teto por luta", () => {
  const e = (o) => D.fightLoss(sword, V(o)).edge;
  assert.ok(e({ hitsTaken: 0 }) < e({}) && e({}) < e({ hitsTaken: 12 }) && e({ hitsTaken: 12 }) < e({ win: false, hitsTaken: 12 }));
  assert.ok(D.fightLoss(divine, V()).edge < D.fightLoss(sword, V()).edge);
  assert.strictEqual(D.fightLoss(sword, V({ hits: 100000, win: false })).edge, D.DESIGN.capPerFight);
});

test("Conservação: 2/4/6 runas na peça cortam 15/35/60% da perda", () => {
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 6].map(D.conservationCut), [0, 0, 0.15, 0.15, 0.35, 0.35, 0.6]);
  const base = D.fightLoss(helm, V()).wear;
  assert.ok(Math.abs(D.fightLoss(helm, V(), { conservation: 6 }).wear - Math.round(base * 0.4 * 100) / 100) <= 0.01);
  assert.ok(RV.SET_BY_ID.has("conservacao") && !RV.SETS.some((s) => s.id === "conservacao"), "fora do banner/Domínios");
  assert.deepStrictEqual(RV.setBonusOfPiece([{ set: "conservacao", key: "dmg", grade: 5, level: 30, refine: 10, awaken: 3 }, { set: "conservacao", key: "def", grade: 5, level: 30, refine: 10, awaken: 3 }]), {}, "sem número de luta");
});

test("aplicar perda nunca passa de 0; sem coluna = 100", () => {
  assert.deepStrictEqual(D.applyLoss({ edge: 1, wear: 0.2 }, { edge: 2.5, wear: 1 }), { edge: 0, wear: 0 });
  assert.deepStrictEqual(D.applyLoss({}, { edge: 1, wear: 0 }), { edge: 99, wear: 100 });
});

test("piso: ≥ 40 rende 100%; em 0 rende 75%; arma usa a menor das duas medidas", () => {
  assert.strictEqual(D.factorOf(helm, { wear: 40 }), 1);
  assert.strictEqual(D.factorOf(helm, { wear: 0 }), 0.75);
  assert.strictEqual(D.factorOf(helm, { wear: 20 }), 0.875);
  assert.strictEqual(D.factorOf(sword, { edge: 0, wear: 100 }), 0.75);
  assert.strictEqual(D.factorOf(sword, { edge: 100, wear: 100 }), 1);
  assert.strictEqual(D.factorOf(sword, {}), 1);
});

test("o fator corta o bônus da peça (nunca zera) e o status da classe; sem fator = igual a antes", () => {
  const p = { item: helm, plus: 10, grade: 3 };
  const full = Bonus.bonusOf([p], { noBase: true }).bonus;
  const same = Bonus.bonusOf([{ ...p, cond: 1 }], { noBase: true }).bonus;
  const worn = Bonus.bonusOf([{ ...p, cond: 0.75 }], { noBase: true }).bonus;
  assert.deepStrictEqual(same, full);
  for (const k of Object.keys(full)) if (full[k] > 0) {
    assert.ok(worn[k] > 0 && worn[k] < full[k], k);
    assert.ok(Math.abs(worn[k] - full[k] * 0.75) < 0.001, k);
  }
  const cg = ClassStats.classGearOf([helm]);
  assert.deepStrictEqual(ClassStats.classGearOf([helm], [1]), cg);
  const cw = ClassStats.classGearOf([helm], [0.75]);
  for (const k of Object.keys(cg.pct)) if (cg.pct[k] > 0) assert.ok(cw.pct[k] < cg.pct[k], k);
});

test("manutenção: barata, sobe com a classe, 0 quando inteira", () => {
  assert.strictEqual(D.careCost(sword, { edge: 100, wear: 100 }), 0);
  assert.strictEqual(D.careCost(sword, { edge: 40, wear: 70 }), Math.ceil(90 * 0.2));
  assert.ok(D.careCost(divine, { edge: 40, wear: 70 }) > D.careCost(sword, { edge: 40, wear: 70 }));
  assert.ok(D.careCost(divine, { edge: 0, wear: 0 }) < 200, "restaurar do zero custa menos que poucas vitórias");
  const v = D.viewOf(helm, { wear: 30 });
  assert.deepStrictEqual([v.kind, v.care, v.edge, v.wear, v.cost > 0, v.factor < 1], ["armor", "repair", null, 30, true, true]);
});

test("ausente por meses: nada gasta sem luta (a regra não tem relógio)", () => {
  const src = require("node:fs").readFileSync(require.resolve("../../src/utils/mmItems/rules/durability.js"), "utf8");
  assert.ok(!/Date\.now|new Date|\bnow\b/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), "durability.js não lê relógio");
});
