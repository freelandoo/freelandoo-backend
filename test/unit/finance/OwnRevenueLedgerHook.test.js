// Gancho central do livro (B2): só receita própria, base 100%, tarifa null ≠ 0.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  OWN_REVENUE_TYPES,
  isOwnRevenue,
  buildSaleEntry,
  recordOwnRevenueSale,
  recordOwnRevenueRefund,
} = require("../../../src/services/finance/OwnRevenueLedgerHook");

const UUID = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";

function mpSession(over = {}) {
  return {
    id: "pi-intent-1",
    provider: "mercadopago",
    metadata: { type: "polen_purchase", id_polen_product: 7 },
    client_reference_id: UUID,
    payment_intent: "123456",
    amount_total: 2990,
    mercadopago_payment: {
      date_approved: "2026-12-10T12:00:00.000-03:00",
      payer: { first_name: "Ana", last_name: "Souza", identification: { type: "CPF", number: "123.456.789-09" } },
    },
    ...over,
  };
}

test("lista fechada: os 16 fluxos de receita própria e nenhum intermediado", () => {
  assert.equal(OWN_REVENUE_TYPES.length, 16);
  for (const t of ["polen_purchase", "function_purchase", "premium", "verified_badge", "xp_boost", "manifestation",
    "atendimento_ia", "bank_access", "space_slot", "clan_slot", "community_slot", "condo_listing_slot",
    "casa_hologram", "casa_participant_order", "ads_impulso", "ads_wallet_topup"]) assert.ok(isOwnRevenue(t), t);
  for (const t of ["profile_product_order", "store_cart", "booking_deposit", "course_purchase", "community_delivery",
    "vaquinha_sponsorship", "feed_bau", "academy_fee", "mm_char_sale", undefined]) assert.equal(isOwnRevenue(t), false, t);
  assert.throws(() => { OWN_REVENUE_TYPES.push("x"); });
});

test("a lista bate com o seed das migs 740/742/713: todo fluxo próprio está no trilho mp, fora de INTERMEDIATION", () => {
  const dir = path.join(__dirname, "../../../src/databases/migrations");
  // Ordem de aplicação (a 713 corrige a Casa Views): vale a ÚLTIMA linha semeada de cada fluxo.
  const sql = ["740_payment_route_tax_ledger.sql", "742_ads_wallet.sql", "713_casa_views_own_sale.sql"].map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  for (const t of OWN_REVENUE_TYPES) {
    const all = [...sql.matchAll(new RegExp(`\\('${t}',\\s*'([a-z_]+)',\\s*'([A-Z_]+)'`, "g"))];
    const m = all[all.length - 1];
    assert.ok(m, `rota de ${t} semeada`);
    assert.equal(m[1], "mp", t);
    assert.notEqual(m[2], "INTERMEDIATION", t);
    assert.notEqual(m[2], "DELIVERY_FEE", t);
  }
});

test("venda do MP vira SALE com base 100%, tarifa real, tomador e comprador", () => {
  const e = buildSaleEntry(mpSession(), { fee_cents: 149 });
  assert.equal(e.entryKind, "SALE");
  assert.equal(e.flowType, "polen_purchase");
  assert.equal(e.sourceId, "pi-intent-1");
  assert.equal(e.providerPaymentId, "123456");
  assert.equal(e.grossCents, 2990);
  assert.equal(e.thirdPartyCents, 0);
  assert.equal(e.gatewayFeeCents, 149);
  assert.equal(e.gatewayFeePayer, "platform");
  assert.equal(e.takerDoc, "12345678909");
  assert.equal(e.takerName, "Ana Souza");
  assert.equal(e.buyerUserId, UUID);
  assert.equal(e.itemRef, "polen_purchase:7");
  assert.equal(e.occurredAt.toISOString(), "2026-12-10T15:00:00.000Z");
});

test("tarifa não apurada fica NULL (nunca zero) e sem pagador", () => {
  for (const fee of [{ fee_cents: null }, undefined, { fee_cents: -5 }, { fee_cents: "x" }]) {
    const e = buildSaleEntry(mpSession(), fee);
    assert.equal(e.gatewayFeeCents, null);
    assert.equal(e.gatewayFeePayer, null);
  }
  assert.equal(buildSaleEntry(mpSession(), { fee_cents: 0 }).gatewayFeeCents, 0);
});

test("id de comprador fora do formato UUID não derruba a linha", () => {
  const e = buildSaleEntry(mpSession({ client_reference_id: "42" }), null);
  assert.equal(e.buyerUserId, null);
});

test("sessão sem valor, sem id ou de terceiro não vira linha", () => {
  assert.equal(buildSaleEntry(mpSession({ amount_total: null }), null), null);
  assert.equal(buildSaleEntry(mpSession({ amount_total: -1 }), null), null);
  assert.equal(buildSaleEntry(mpSession({ id: null }), null), null);
  assert.equal(buildSaleEntry(mpSession({ metadata: { type: "store_cart" } }), null), null);
});

test("fluxo intermediado é pulado sem perguntar a tarifa nem abrir banco", async () => {
  let asked = false;
  const out = await recordOwnRevenueSale(mpSession({ metadata: { type: "profile_product_order" } }), {
    feeLookup: async () => { asked = true; return { fee_cents: 1 }; },
    client: { query: async () => { throw new Error("não devia ler o banco"); } },
  });
  assert.deepEqual(out, { skipped: "not_own_revenue" });
  assert.equal(asked, false);
});

test("estorno sem id de pagamento é pulado", async () => {
  const out = await recordOwnRevenueRefund({ id: "x" }, { client: { query: async () => { throw new Error("banco"); } } });
  assert.deepEqual(out, { skipped: "no_payment_id" });
});

test("estorno de venda que não está no livro (intermediado) é pulado", async () => {
  const calls = [];
  const client = { query: async (sql, params) => { calls.push(params); return { rows: [] }; } };
  const out = await recordOwnRevenueRefund({ payment_intent: "999", amount_refunded: 100 }, { client });
  assert.deepEqual(out, { skipped: "sale_not_in_ledger" });
  assert.deepEqual(calls[0][1], [...OWN_REVENUE_TYPES]);
});
