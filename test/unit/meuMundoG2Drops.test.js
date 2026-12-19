// G2 (18/12/2026): drops por nível do treinador, comida fraca e a marca de primeira vez por família.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const LootCat = require("../../src/utils/mmItems/catalog/loot");
const LootRule = require("../../src/utils/mmItems/rules/loot");
const Life = require("../../src/utils/meuMundoLife");
const Reward = require("../../src/services/MeuMundoRewardService");
const Q = require("../../src/utils/meuMundoQuests");

const ids = (rows) => rows.map((r) => r.id);

test("família de cada item e nível de começo", () => {
  assert.equal(LootCat.familyOf("carne_seca"), "food");
  assert.equal(LootCat.familyOf("sangue_velho"), "food");
  assert.equal(LootCat.familyOf("ficha_gincana"), "tokens");
  assert.equal(LootCat.familyOf("frag_classe_e"), "fragments");
  assert.equal(LootCat.familyOf("frag_aprendiz_elmo"), "fragments");
  assert.equal(LootCat.familyOf("frag_oleo_lamina"), "fragments");
  assert.equal(LootCat.familyOf("po_ref_d"), "powders");
  assert.equal(LootCat.familyOf("frag_amuleto_floresta"), "amulet");
  assert.equal(LootCat.familyOf("frag_personagem_golem"), "character");
  assert.equal(LootCat.familyOf("frag_deus_kragor"), "god");
  assert.equal(LootCat.familyOf("faisca_eter"), "spark");
  assert.equal(LootCat.familyOf("prato_feito"), null);
  assert.deepEqual({ ...LootCat.FAMILY_START }, { food: 1, tokens: 3, fragments: 9, powders: 13 });
  assert.equal(LootCat.familyStart("ficha_paint"), 3);
  assert.equal(LootCat.familyStart("frag_amuleto_gelo"), 1);
});

test("o sorteio pula a família que ainda não abriu pelo nível do treinador", () => {
  const ctx = { win: true, activeMs: 10 * 60000 };
  const always = () => 0;
  // sem trainerLevel: igual a antes (Domínio, baú, testes antigos)
  const free = ids(LootRule.rollTable("mob:common", ctx, always));
  assert.ok(free.some((id) => id.startsWith("po_ref_")) && free.some((id) => id.startsWith("frag_")));
  // nv 1–8: na rua não cai nada de fragmento nem pó (só a comida fraca, fora da tabela, e moedas)
  for (const lv of [1, 4, 8]) assert.deepEqual(ids(LootRule.rollTable("mob:common", { ...ctx, trainerLevel: lv }, always)), []);
  // nv 9–12: fragmentos sim, pó não
  const nine = ids(LootRule.rollTable("mob:common", { ...ctx, trainerLevel: 9 }, always));
  assert.ok(nine.length && nine.every((id) => LootCat.familyOf(id) === "fragments"));
  // nv 13: tudo
  assert.deepEqual(ids(LootRule.rollTable("mob:common", { ...ctx, trainerLevel: 13 }, always)).sort(), free.slice().sort());
  // Infinity (admin) = tudo
  assert.deepEqual(ids(LootRule.rollTable("mob:common", { ...ctx, trainerLevel: Infinity }, always)).sort(), free.slice().sort());
  // minijogo: ficha a partir do 3
  assert.ok(!ids(LootRule.rollTable("minigame:gincana", { ...ctx, trainerLevel: 2 }, always)).some((id) => id.startsWith("ficha_")));
  assert.ok(ids(LootRule.rollTable("minigame:gincana", { ...ctx, trainerLevel: 3 }, always)).includes("ficha_gincana"));
});

test("a linha pulada não sorteia (a sequência do sorteio segue igual para as linhas abertas)", () => {
  let calls = 0;
  const R = () => {
    calls++;
    return 0.99;
  };
  LootRule.rollTable("mob:common", { win: true, activeMs: 600000, trainerLevel: 1 }, R);
  assert.equal(calls, 0);
});

test("a esperança respeita a trava", () => {
  const e = LootRule.expectation("mob:common", { win: true, activeMs: 600000, trainerLevel: 9 });
  assert.ok(Object.keys(e).length > 0);
  assert.ok(Object.keys(e).every((id) => LootCat.familyOf(id) === "fragments"));
});

test("comida fraca: ~15 de saciedade, sem humor nem cura, não vende, par por dieta", () => {
  for (const id of ["carne_seca", "sangue_velho", "migalhas_banquete"]) {
    const it = Life.ITEM_BY_ID.get(id);
    assert.ok(it, id);
    assert.equal(it.sat, 15);
    assert.equal(it.mood, 0);
    assert.equal(it.heal, 0);
    assert.equal(it.shop, false);
    assert.equal(it.weak, true);
    assert.equal(it.kind, "food");
  }
  assert.equal(Life.ITEM_BY_ID.get("carne_seca").diet, "carne");
  assert.equal(Life.ITEM_BY_ID.get("sangue_velho").diet, "sangue");
  assert.equal(Life.forDiet("carne_seca", "sangue"), "sangue_velho");
  assert.equal(Life.forDiet("carne_seca", "deus"), "migalhas_banquete");
  // fora dos cardápios e da rotina de compra
  for (const menu of Object.values(Life.MENUS)) assert.ok(!menu.includes("carne_seca") && !menu.includes("sangue_velho"));
});

test("comida fraca cai com 50% e vai para a geladeira da dieta", () => {
  const ctx = { pantry: {}, diet: "sangue" };
  assert.equal(Reward.weakFood(ctx, () => 0.6), null);
  assert.deepEqual(ctx.pantry, {});
  const line = Reward.weakFood(ctx, () => 0.1);
  assert.deepEqual(line, { id: "sangue_velho", qty: 1, rarity: "common", where: "fridge" });
  assert.equal(ctx.pantry.sangue_velho, 1);
  // pilha cheia: não passa do teto
  const full = { pantry: { carne_seca: Life.FRIDGE.MAX_STACK }, diet: "carne" };
  assert.equal(Reward.weakFood(full, () => 0), null);
  assert.equal(full.pantry.carne_seca, Life.FRIDGE.MAX_STACK);
});

test("o passo fome do capítulo 1 entrega comida fraca", () => {
  const fome = Q.CHAPTERS[0].steps.find((s) => s.key === "fome");
  assert.equal(fome.grant, "weak_food");
  assert.equal(fome.check, "ate");
});

test("markFamilies devolve só as famílias novas, na ordem", async () => {
  const seen = new Set(["tokens"]);
  const c = {
    async query(_sql, [, fams]) {
      const rows = fams.filter((f) => !seen.has(f)).map((family) => (seen.add(family), { family }));
      return { rows, rowCount: rows.length };
    },
  };
  const got = await Reward.markFamilies(c, "u", [{ id: "frag_classe_e" }, { id: "ficha_paint" }, { id: "carne_seca" }, { id: "frag_classe_d" }, { id: "x" }]);
  assert.deepEqual(got, ["fragments", "food"]);
  assert.deepEqual(await Reward.markFamilies(c, "u", [{ id: "frag_classe_c" }]), []);
  assert.deepEqual(await Reward.markFamilies(c, "u", []), []);
});
