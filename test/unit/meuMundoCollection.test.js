// Runas v2 F6 (09/12/2026): coleção de personagens — progresso e rota de obtenção gerada do catálogo.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../../src/utils/mmItems/rules/collection");
const Loot = require("../../src/utils/mmItems/catalog/loot");
const Bestiary = require("../../src/utils/mmItems/catalog/bestiary");
const Gacha = require("../../src/utils/mmItems/rules/gacha");

test("coleção: todo jogável tem rota e nenhuma rota aponta para tabela inexistente", () => {
  assert.deepEqual(C.validate(), []);
  assert.equal(C.catalog().length, [...Bestiary.PLAYABLE].length);
});

test("coleção: progresso (Íris 143/250 faltam 107) e pronto quando completa", () => {
  const list = C.collection({ frag_deus_iris: 143, frag_personagem_ciborgue: 250 }, { iris: 2 });
  const iris = list.find((x) => x.species === "iris");
  assert.deepEqual([iris.have, iris.need, iris.left, iris.ready, iris.owned], [143, 250, 107, false, 2]);
  const cib = list.find((x) => x.species === "ciborgue");
  assert.deepEqual([cib.need, cib.left, cib.ready], [200, 0, true]);
  assert.equal(list.find((x) => x.species === "noctis").have, 0);
});

test("coleção: rota do deus = setor 10 do Domínio (sure + first), banner e loja", () => {
  const r = C.routesOf("iris");
  assert.ok(r.some((x) => x.kind === "loot" && x.table === "domain:orbital:10" && x.mode === "sure"));
  assert.ok(r.some((x) => x.kind === "loot" && x.table === "domain:orbital:10" && x.mode === "first" && x.qty[0] === 5));
  const g = r.find((x) => x.kind === "gacha");
  assert.equal(g.top.qty, Gacha.CHARACTER_QTY.top);
  assert.equal(g.top.pity, Gacha.PITY.top);
  assert.ok(g.chancePerPull > 0 && g.chancePerPull < 1);
  assert.ok(r.some((x) => x.kind === "shop" && x.price > 0));
});

test("coleção: elite jogável = chance 25% nos setores 7 e 8", () => {
  const loot = C.routesOf("ciborgue").filter((x) => x.kind === "loot");
  assert.deepEqual(loot.map((x) => x.sector).sort(), [7, 8]);
  assert.ok(loot.every((x) => x.mode === "chance" && x.p === Bestiary.ELITE_CHANCE));
});

test("coleção: linhagem (vampiros/raposas) fora do banner, só loja", () => {
  const r = C.routesOf("vampiro_brasa");
  assert.ok(!r.some((x) => x.kind === "gacha"));
  assert.ok(r.some((x) => x.kind === "shop"));
});

test("coleção: a rota acompanha a tabela de saque (nada escrito à mão)", () => {
  const t = Loot.TABLES["domain:orbital:10"];
  const n = ["sure", "chance", "first"].reduce((a, m) => a + (t[m] || []).filter((e) => e.id === "frag_deus_iris").length, 0);
  assert.equal(C.lootRoutes("frag_deus_iris").length, n);
});
