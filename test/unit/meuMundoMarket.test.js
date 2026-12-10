// Runas v2 F7 (09/12/2026): mercado de personagens congelados — regra pura e a moeda fechada (Marcos do Mercado).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../../src/utils/mmItems/rules/market");
const Items = require("../../src/utils/mmItems");
const Exchange = require("../../src/utils/mmItems/catalog/exchange");
const Loot = require("../../src/utils/mmItems/catalog/loot");

test("mercado: a moeda é fechada — não se vende, não sai da troca nem do saque", () => {
  const it = Items.GEAR_BY_ID.get(M.MARK);
  assert.ok(it, "marco_mercado no catálogo");
  assert.equal(it.category, "currency");
  assert.equal(it.sell, 0);
  assert.ok(!it.retired, "não é aposentado (a mochila não converte)");
  for (const o of Exchange.OFFERS) assert.ok(!JSON.stringify(o).includes(M.MARK), `troca ${o.id} não dá Marcos`);
  for (const [id, t] of Object.entries(Loot.TABLES)) assert.ok(!JSON.stringify(t).includes(M.MARK), `saque ${id} não dá Marcos`);
});

test("mercado: faixa de preço por peso da espécie", () => {
  assert.equal(M.priceTier("iris"), M.priceTier("iris"));
  const god = Object.keys(M.DESIGN.PRICE_MIN).includes("god");
  assert.ok(god);
  assert.equal(M.priceError("raposa", M.DESIGN.PRICE_MIN.common), null);
  assert.equal(M.priceError("raposa", M.DESIGN.PRICE_MIN.common - 1), "price");
  assert.equal(M.priceError("raposa", M.DESIGN.PRICE_MAX + 1), "price");
  assert.equal(M.priceError("raposa", 50.5), "price");
  assert.equal(M.priceError("raposa", NaN), "price");
});

test("mercado: taxa sai do vendedor (10%, mínimo 1)", () => {
  assert.deepEqual(M.split(100), { price: 100, fee: 10, seller: 90 });
  assert.deepEqual(M.split(30), { price: 30, fee: 3, seller: 27 });
  assert.equal(M.split(5).fee, 1);
  for (const p of [30, 77, 250, 20000]) { const s = M.split(p); assert.equal(s.fee + s.seller, p); assert.ok(s.seller > 0); }
});

test("mercado: quem pode anunciar", () => {
  const ok = { status: "capsule", final: false, mine: true, listed: false, others: 1, open: 0 };
  assert.equal(M.canList(ok), null);
  assert.equal(M.canList({ ...ok, mine: false }), "notFound");
  assert.equal(M.canList({ ...ok, status: "alive" }), "notCapsule");
  assert.equal(M.canList({ ...ok, status: "dead" }), "notCapsule");
  assert.equal(M.canList({ ...ok, status: "fused" }), "notCapsule");
  assert.equal(M.canList({ ...ok, final: true }), "final");
  assert.equal(M.canList({ ...ok, listed: true }), "listed");
  assert.equal(M.canList({ ...ok, others: 0 }), "last");
  assert.equal(M.canList({ ...ok, open: M.DESIGN.OPEN_MAX }), "openMax");
});

test("mercado: Marcos só por vitória, com teto por dia", () => {
  assert.equal(M.fightMarks({ origin: "mob" }), M.DESIGN.EARN.WIN);
  assert.equal(M.fightMarks({ origin: "domain", sector: 3 }), M.DESIGN.EARN.WIN);
  assert.equal(M.fightMarks({ origin: "domain", sector: 7 }), M.DESIGN.EARN.DOMAIN_HIGH);
  assert.equal(M.fightMarks({ origin: "domain", sector: 10, boss: true }), M.DESIGN.EARN.BOSS);
  assert.equal(M.capped(10, 0), 10);
  assert.equal(M.capped(10, M.DESIGN.EARN.DAILY_CAP - 4), 4);
  assert.equal(M.capped(10, M.DESIGN.EARN.DAILY_CAP), 0);
  assert.equal(M.capped(10, M.DESIGN.EARN.DAILY_CAP + 50), 0);
  assert.equal(M.publicRules().mark, M.MARK);
});
