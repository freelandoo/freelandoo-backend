// Runas v2 F8: config central de design — registro, faixa, "só sobe"/"só amplia", aplicar e voltar ao padrão.
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../../src/utils/mmItems/rules/designConfig");
const RV = require("../../src/utils/mmItems/rules/runesV2");
const D = require("../../src/utils/mmItems/rules/durability");
const M = require("../../src/utils/mmItems/rules/market");

test.afterEach(() => C.apply({}));

test("F8: todo número do registro existe no DESIGN e é gravável (aplica o máximo e volta)", () => {
  assert.ok(C.REGISTRY.length >= 60);
  for (const e of C.REGISTRY) {
    const v = e.type === "families" ? C.FAMILY_IDS : e.max;
    C.apply({ [e.key]: v });
    assert.deepEqual(C.current()[e.key], v, e.key);
  }
  C.apply({});
  assert.deepEqual(C.current(), { ...C.DEFAULTS });
});

test("F8: padrão = números do código (F3b, F5, F7)", () => {
  assert.equal(C.DEFAULTS["market.FEE_PCT"], 10);
  assert.equal(C.DEFAULTS["wear.floor"], 40);
  assert.equal(C.DEFAULTS["drop.sectorChance.9"], 0.3);
  assert.equal(C.DEFAULTS["runes.socketsByRank.divine"], 6);
  assert.deepEqual(C.DEFAULTS["affinity.off"], ["off", "mys"]);
});

test("F8: aplicar muda a regra viva (mercado, desgaste, saque, casas)", () => {
  C.apply({ "market.PRICE_MIN.god": 400, "wear.coinsPerPoint": 1, "drop.eliteChance": 0.1, "runes.socketsByRank.E": 3 });
  assert.equal(M.DESIGN.PRICE_MIN.god, 400);
  assert.equal(D.DESIGN.coinsPerPoint, 1);
  assert.equal(RV.DROP.eliteChance, 0.1);
  assert.equal(RV.DESIGN.socketsByRank.E, 3);
});

test("F8: faixa, inteiro, família e desconhecido", () => {
  const p = C.plan({ "market.FEE_PCT": 51, "market.OPEN_MAX": 2.5, "affinity.def": ["xyz"], "nada.disso": 1 });
  const codes = Object.fromEntries(p.errors.map((e) => [e.key, e.code]));
  assert.deepEqual(codes, { "market.FEE_PCT": "range", "market.OPEN_MAX": "int", "affinity.def": "family", "nada.disso": "unknown" });
  assert.equal(p.ok, false);
});

test("F8: casas só sobem, afinidade só amplia (contra o que vale hoje)", () => {
  const up = C.plan({ "runes.socketsByRank.C": 3, "affinity.util": ["util", "off"] });
  assert.equal(up.ok, true);
  assert.ok(up.diff.every((d) => d.effect === "current"));
  C.apply(up.next);
  const down = C.plan({ "runes.socketsByRank.C": null, "affinity.util": ["off"] }, up.next);
  assert.deepEqual(down.errors.map((e) => e.code).sort(), ["onlyUp", "onlyWiden"]);
});

test("F8: voltar ao padrão (null) tira a chave; igual ao padrão não fica gravado", () => {
  const a = C.plan({ "market.FEE_PCT": 20 });
  C.apply(a.next);
  const b = C.plan({ "market.FEE_PCT": null }, a.next);
  assert.equal(b.ok, true);
  assert.deepEqual(b.next, {});
  assert.deepEqual(C.plan({ "market.FEE_PCT": 10 }).next, {});
});

test("F8: mínimo do mercado acima do máximo é recusado", () => {
  assert.ok(C.plan({ "market.PRICE_MAX": 100 }).errors.some((e) => e.code === "minOverMax"));
});

test("F8: aplicar ignora chave estranha ou fora da faixa (versão gravada antiga não quebra)", () => {
  const { skipped } = C.apply({ "market.FEE_PCT": 999, "sumiu.daqui": 1, "market.OPEN_MAX": 7 });
  assert.deepEqual(skipped.sort(), ["market.FEE_PCT", "sumiu.daqui"]);
  assert.equal(M.DESIGN.OPEN_MAX, 7);
  assert.equal(M.DESIGN.FEE_PCT, 10);
});

test("F8: mm-balance --runas lê os números que valem agora (perfis iniciante/médio/avançado)", () => {
  const Bal = require("../../scripts/mm-balance");
  const base = Bal.runesWearMarket();
  assert.deepEqual(base.profiles.map((p) => p.profile), ["iniciante", "medio", "avancado"]);
  assert.deepEqual(base.configChanged, []);
  const med = base.profiles[1];
  assert.ok(med.runes.perDay > 0 && med.powder.perDay > 0 && med.wear.winsToFloorWeapon > 0 && med.market.marksPerDay > 0);
  C.apply({ "market.EARN.DAILY_CAP": 10, "drop.sectorChance.7": 1, "drop.sectorChance.8": 1, "drop.sectorChance.9": 1 });
  const after = Bal.runesWearMarket();
  assert.deepEqual(after.configChanged.sort(), ["drop.sectorChance.7", "drop.sectorChance.8", "drop.sectorChance.9", "market.EARN.DAILY_CAP"]);
  assert.equal(after.profiles[2].market.marksPerDay, 10);
  assert.ok(after.profiles[1].runes.perDay > med.runes.perDay);
});
