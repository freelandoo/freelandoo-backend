// Runas v2 (09/12/2026) — regra pura (src/utils/mmItems/rules/runesV2.js) e a soma no bônus da peça.
const test = require("node:test");
const assert = require("node:assert");
const R = require("../../src/utils/mmItems/rules/runesV2");
const B = require("../../src/utils/mmItems/rules/budget");
const Bonus = require("../../src/utils/mmItems/rules/bonus");
const Items = require("../../src/utils/mmItems");

const full = (key, extra = {}) => ({ key, grade: 5, level: 30, refine: 10, awaken: 3, ...extra });
const weapon = Items.GEAR.find((it) => it.slot === "weapon" && it.rank === "E");
const divineWeapon = Items.GEAR.find((it) => it.slot === "weapon" && it.rank === "divine");
const helm = Items.GEAR.find((it) => it.slot === "helm");
const amulet = Items.GEAR.find((it) => it.slot === "amulet");

test("runa cheia vale no máximo CAP × fatia de runas × 1,15 ÷ 8 e a secundária 35% (na escala da chave dela)", () => {
  for (const k of R.COMBAT_KEYS) {
    const v = R.mainValue(full(k));
    assert.ok(Math.abs(v - (B.CAP[k] * B.SHARE.runes * 1.15) / 8) < 1e-6, `${k}: ${v}`);
  }
  const s = R.runeStats(full("dmg", { secondary: "hp" }));
  assert.ok(Math.abs(s.hp - (s.dmg / B.CAP.dmg) * B.CAP.hp * 0.35) < 1e-6);
});

test("valor cresce com grau, nível, refino e despertar (monótono) e nunca é negativo", () => {
  const base = { key: "def", grade: 1, level: 1, refine: 0, awaken: 0 };
  let prev = R.mainValue(base);
  assert.ok(prev > 0);
  for (const step of [{ grade: 2 }, { level: 15 }, { refine: 5 }, { grade: 3 }, { awaken: 1 }, { level: 30 }, { refine: 10 }]) {
    Object.assign(base, step);
    const v = R.mainValue(base);
    assert.ok(v > prev, JSON.stringify(base));
    prev = v;
  }
  assert.strictEqual(R.mainValue({ key: "xyz", grade: 5 }), 0);
});

test("48 runas cheias numa chave não passam do subteto de runas nem do teto da chave", () => {
  const runes = Array.from({ length: 6 }, () => full("dmg", { set: "kragor" }));
  const pieces = ["weapon", "offhand", "helm", "chest", "gloves", "boots", "amulet", "relic"]
    .map((slot) => Items.GEAR.find((it) => it.slot === slot && it.rank === "divine") || Items.GEAR.find((it) => it.slot === slot))
    .map((item) => ({ item, plus: 15, grade: 5, runesV2: runes }));
  const { bonus, sources } = Bonus.bonusOf(pieces, { sets: [], steps: {} });
  assert.ok(sources.dmg.runes > B.sourceCap("dmg", "runes"), "a soma crua passa do subteto (o corte é que segura)");
  for (const k of B.KEYS) assert.ok(bonus[k] <= B.CAP[k] + 1e-9, `${k}: ${bonus[k]}`);
});

test("engastes abertos pela classe (E 1 … Divina 6) e +1 com 3★ e com 5★ na arma, teto 6", () => {
  assert.strictEqual(R.socketsOpen(weapon, 1), 1);
  assert.strictEqual(R.socketsOpen(weapon, 3), 2);
  assert.strictEqual(R.socketsOpen(weapon, 5), 3);
  if (divineWeapon) assert.strictEqual(R.socketsOpen(divineWeapon, 5), 6);
  assert.strictEqual(R.socketsOpen({ slot: "helm", rank: "S" }, 5), 3, "estrela não abre casa fora da arma");
  assert.strictEqual(R.socketsOpen({ slot: null }), 0);
  assert.strictEqual(R.socketLayout(weapon, 1).length, 6);
});

test("afinidade: arma 3 ofensivas à esquerda; proteção 3 defensivas; acessório aceita tudo", () => {
  const w = { slot: "weapon", rank: "divine" };
  assert.strictEqual(R.fits(w, 1, 0, { key: "dmg", grade: 1 }), null);
  assert.strictEqual(R.fits(w, 1, 0, { key: "int", grade: 1 }), null, "mística entra na casa ofensiva");
  assert.strictEqual(R.fits(w, 1, 0, { key: "def", grade: 1 }), "affinity");
  assert.strictEqual(R.fits(w, 1, 3, { key: "def", grade: 1 }), null, "casa livre");
  assert.strictEqual(R.fits(w, 1, 4, { key: "spd", grade: 1 }), null);
  assert.strictEqual(R.fits(w, 1, 4, { key: "dmg", grade: 1 }), "affinity");
  assert.strictEqual(R.fits({ slot: "chest", rank: "divine" }, 1, 1, { key: "hp", grade: 1 }), null);
  assert.strictEqual(R.fits({ slot: "chest", rank: "divine" }, 1, 1, { key: "dmg", grade: 1 }), "affinity");
  if (amulet) for (let i = 0; i < 6; i++) assert.notStrictEqual(R.fits({ ...amulet, rank: "divine" }, 1, i, { key: "dex", grade: 1 }), "affinity");
  assert.strictEqual(R.fits({ slot: "weapon", rank: "E" }, 1, 2, { key: "dmg", grade: 1 }), "socketclosed");
  assert.strictEqual(R.fits(w, 1, 6, { key: "dmg", grade: 1 }), "socketindex");
});

test("conjunto na mesma peça: 2 → 15%, 4 → 35%, 6 → 60% do subteto `set` (o 6 pede uma runa no despertar 3)", () => {
  const two = R.setBonusOfPiece([full("dmg", { set: "kragor" }), full("acc", { set: "kragor" })]);
  assert.ok(Math.abs(two.dmg - B.sourceCap("dmg", "set") * 0.15) < 1e-6);
  const six = Array.from({ length: 6 }, () => ({ key: "dmg", grade: 5, set: "kragor", awaken: 0 }));
  assert.ok(Math.abs(R.setBonusOfPiece(six).dmg - B.sourceCap("dmg", "set") * 0.35) < 1e-6, "sem despertar 3 fica no degrau de 4");
  six[0].awaken = 3;
  assert.ok(Math.abs(R.setBonusOfPiece(six).dmg - B.sourceCap("dmg", "set") * 0.6) < 1e-6);
  assert.deepStrictEqual(R.setBonusOfPiece([full("dmg", { set: "nada" })]), {});
});

test("custos determinísticos: nível, refino, despertar; dissolver devolve 80% + o grau; fusão 3 → 1", () => {
  assert.deepStrictEqual(R.levelCost(1, 1), { powder: 4, to: 2 });
  assert.strictEqual(R.levelCost(1, 30), null);
  assert.strictEqual(R.levelCost(1, 5, 3), null);
  assert.strictEqual(R.levelCost(5, 1, 30).powder, R.levelCost(5, 1, 15).powder + R.levelCost(5, 15, 30).powder);
  assert.deepStrictEqual(R.refineCost(1, 0), { powder: 12, donors: 1, to: 1 });
  assert.strictEqual(R.refineCost(1, 10), null);
  assert.strictEqual(R.awakenCost({ key: "dmg", grade: 2, level: 30 }).error, "awakengrade");
  assert.deepStrictEqual(R.awakenCost({ key: "dmg", grade: 3, level: 9 }), { error: "awakenlevel", need: 10 });
  assert.deepStrictEqual(R.awakenCost({ key: "dmg", grade: 3, level: 10 }), { powder: 330, to: 1 });
  assert.strictEqual(R.awakenCost(full("dmg")).error, "max");
  const r = { key: "dmg", grade: 2, level: 10, refine: 2, awaken: 0 };
  assert.strictEqual(R.dissolveValue(r), Math.floor(R.invested(r) * 0.8) + 15);
  assert.strictEqual(R.dissolveValue({ key: "dmg", grade: 1 }), 5);
  const f = R.fusePreview([r, { key: "dmg", grade: 2 }, { key: "dmg", grade: 2 }]);
  assert.deepStrictEqual(f, { key: "dmg", grade: 3, powderBack: Math.floor(R.invested(r) * 0.8) });
  assert.strictEqual(R.fusePreview([r, r]).error, "fusecount");
  assert.strictEqual(R.fusePreview([r, r, { key: "def", grade: 2 }]).error, "fusesame");
  assert.strictEqual(R.fusePreview([full("dmg"), full("dmg"), full("dmg")]).error, "max");
});

test("secundária: nunca a própria chave e sempre a mesma para a mesma semente", () => {
  for (const k of R.COMBAT_KEYS) for (let seed = 0; seed < 20; seed++) {
    const s = R.secondaryOf(k, seed);
    assert.notStrictEqual(s, k);
    assert.strictEqual(s, R.secondaryOf(k, seed));
  }
});

test("todo conjunto é de um Domínio e só usa chaves da luta; famílias cobrem as 7 chaves uma vez", () => {
  const domains = R.SETS.map((s) => s.domain);
  assert.strictEqual(new Set(domains).size, 7);
  for (const s of R.SETS) for (const k of s.keys) assert.ok(R.COMBAT_KEYS.includes(k), `${s.id}: ${k}`);
  assert.deepStrictEqual(Object.keys(R.FAMILY_OF).sort(), [...R.COMBAT_KEYS].sort());
});

test("pieceBonus da cópia soma as runas v2 com corte no subteto; peça sem runa não muda", () => {
  const before = Bonus.pieceBonus(helm, 0, 1);
  assert.deepStrictEqual(Bonus.pieceBonus(helm, 0, 1, { runesV2: [] }), before);
  const after = Bonus.pieceBonus(helm, 0, 1, { runesV2: [full("def")] });
  assert.ok((after.def || 0) > (before.def || 0));
  const many = Bonus.pieceBonus(helm, 0, 1, { runesV2: Array.from({ length: 20 }, () => full("def")) });
  assert.ok((many.def || 0) - (before.def || 0) <= B.sourceCap("def", "runes") + 1e-4);
});

// ── F3b: origem das runas no jogo ──
const fixedR = (xs, fb = 0.99) => { const q = [...xs]; return () => (q.length ? q.shift() : fb); };
test("saque: Domínio 7–9 por chance (1ª vitória garante), chefe garantido com grau +1, setor 6 nunca", () => {
  assert.strictEqual(R.fightRuneDrop({ origin: "domain", domain: "gelo", sector: 6, first: true }, fixedR([0])), null);
  assert.strictEqual(R.fightRuneDrop({ origin: "domain", domain: "gelo", sector: 8 }, fixedR([0.3])), null);
  const d = R.fightRuneDrop({ origin: "domain", domain: "gelo", sector: 8 }, fixedR([0.2, 0.1, 0.6]));
  assert.deepStrictEqual(d, { key: "hp", grade: 2, set: "maru", origin: "domain" });
  const f = R.fightRuneDrop({ origin: "domain", domain: "floresta", sector: 9, first: true }, fixedR([0.9, 0.5]));
  assert.strictEqual(f.grade, 1);
  assert.ok(R.COMBAT_KEYS.includes(f.key));
  const b = R.fightRuneDrop({ origin: "domain", domain: "vermelha", sector: 10, boss: true }, fixedR([0.1, 0.1]));
  assert.deepStrictEqual(b, { key: "dmg", grade: 5, set: "varkos", origin: "boss" });
  for (const id of Object.keys(R.DROP.domainGrade)) assert.ok(R.SET_OF_DOMAIN[id], id);
});
test("saque: elite da rua raro (grau I–II, sem conjunto); rua comum, Lâminas e derrota não entregam", () => {
  assert.strictEqual(R.fightRuneDrop({ origin: "mob", elite: false }, fixedR([0])), null);
  assert.strictEqual(R.fightRuneDrop({ origin: "mob", elite: true }, fixedR([0.05])), null);
  // F5: chance, grau (0,2 < 0,25 = II), conjunto (0,7 ≥ 0,5 = sem), chave
  const e = R.fightRuneDrop({ origin: "mob", elite: true }, fixedR([0.01, 0.2, 0.7, 0.5]));
  assert.deepStrictEqual([e.set, e.origin, e.grade], [null, "loot", 2]);
  // F5: metade das runas da elite nasce no conjunto de Conservação (chave de luta qualquer: o conjunto não tem chave)
  const k = R.fightRuneDrop({ origin: "mob", elite: true }, fixedR([0.01, 0.9, 0.1, 0.0]));
  assert.deepStrictEqual([k.set, k.grade, R.COMBAT_KEYS.includes(k.key)], ["conservacao", 1, true]);
  assert.strictEqual(R.fightRuneDrop({ origin: "laminas" }, fixedR([0])), null);
});
