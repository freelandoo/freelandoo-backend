// B2b: mensalidade paga de assinatura de receita própria vira SALE no livro.
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildRenewalEntry,
  recordOwnRevenueRenewal,
} = require("../../../src/services/finance/OwnRevenueLedgerHook");

const UUID = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";

function mpInvoice(over = {}) {
  return {
    id: "1319000001",
    object: "invoice",
    provider: "mercadopago",
    subscription: "2c938084-preapproval",
    charge: "1319000001",
    payment_intent: "1319000001",
    amount_paid: 1990,
    total: 1990,
    billing_reason: "subscription_cycle",
    metadata: { type: "verified_badge", user_id: UUID, method: "card" },
    lines: { data: [] },
    ...over,
  };
}

test("mensalidade do selo vira SALE própria: base 100%, sourceId da fatura, tomador pelo cadastro", () => {
  const e = buildRenewalEntry(mpInvoice(), { fee_cents: 99 });
  assert.equal(e.entryKind, "SALE");
  assert.equal(e.flowType, "verified_badge");
  assert.equal(e.sourceId, "invoice:1319000001");
  assert.equal(e.providerPaymentId, "1319000001");
  assert.equal(e.grossCents, 1990);
  assert.equal(e.thirdPartyCents, 0);
  assert.equal(e.gatewayFeeCents, 99);
  assert.equal(e.gatewayFeePayer, "platform");
  assert.equal(e.buyerUserId, UUID);
  assert.equal(e.takerDoc, null);
  assert.ok(e.occurredAt instanceof Date);
});

test("tarifa não apurada fica NULL (nunca zero)", () => {
  const e = buildRenewalEntry(mpInvoice(), { fee_cents: null });
  assert.equal(e.gatewayFeeCents, null);
  assert.equal(e.gatewayFeePayer, null);
  assert.equal(buildRenewalEntry(mpInvoice(), undefined).gatewayFeeCents, null);
});

test("o fluxo reconhecido pelo serviço dono vence a metadata", () => {
  const e = buildRenewalEntry(mpInvoice({ metadata: { user_id: UUID } }), null, { flowType: "bank_access" });
  assert.equal(e.flowType, "bank_access");
  assert.equal(e.itemRef, "bank_access");
});

test("IA: comprador pelo id_user da metadata", () => {
  const e = buildRenewalEntry(mpInvoice({ metadata: { type: "atendimento_ia", id_sub: "7", id_user: UUID } }), null);
  assert.equal(e.buyerUserId, UUID);
});

test("data da fatura: paid_at do Stripe, ISO ou agora", () => {
  const stripe = buildRenewalEntry(mpInvoice({ status_transitions: { paid_at: 1765454400 } }), null);
  assert.equal(stripe.occurredAt.toISOString(), new Date(1765454400 * 1000).toISOString());
  const iso = buildRenewalEntry(mpInvoice({ paid_at: "2026-12-10T12:00:00Z" }), null);
  assert.equal(iso.occurredAt.toISOString(), "2026-12-10T12:00:00.000Z");
});

test("primeira cobrança, terceiro, sem id ou sem valor não viram linha", () => {
  assert.equal(buildRenewalEntry(mpInvoice({ billing_reason: "subscription_create" }), null), null);
  assert.equal(buildRenewalEntry(mpInvoice({ metadata: { type: "community_membership" } }), null), null);
  assert.equal(buildRenewalEntry(mpInvoice({ metadata: { type: "vaquinha_sponsorship" } }), null), null);
  assert.equal(buildRenewalEntry(mpInvoice({ id: null }), null), null);
  assert.equal(buildRenewalEntry(mpInvoice({ amount_paid: null, total: null }), null), null);
  assert.equal(buildRenewalEntry(mpInvoice({ amount_paid: 0, total: 0 }), null), null);
});

test("sem amount_paid usa o total", () => {
  assert.equal(buildRenewalEntry(mpInvoice({ amount_paid: null, total: 350 }), null).grossCents, 350);
});

test("fluxo de terceiro e primeira cobrança são pulados sem perguntar a tarifa nem abrir banco", async () => {
  let asked = false;
  const feeLookup = async () => { asked = true; return { fee_cents: 1 }; };
  const third = await recordOwnRevenueRenewal(mpInvoice({ metadata: { type: "community_membership" } }), { feeLookup });
  assert.deepEqual(third, { skipped: "not_own_revenue" });
  const first = await recordOwnRevenueRenewal(mpInvoice({ billing_reason: "subscription_create" }), { feeLookup });
  assert.deepEqual(first, { skipped: "first_charge_by_checkout" });
  assert.equal(asked, false);
});

test("fatura inútil depois da tarifa = skipped, sem banco", async () => {
  const out = await recordOwnRevenueRenewal(mpInvoice({ amount_paid: null, total: null }), { feeLookup: async () => ({ fee_cents: 1 }) });
  assert.deepEqual(out, { skipped: "unusable_invoice" });
});

test("gravação usa o cliente de quem chama e o record do livro", async () => {
  const seen = [];
  const client = {
    query: async (sql, params) => {
      seen.push(sql);
      throw new Error("parou aqui");
    },
  };
  await assert.rejects(
    recordOwnRevenueRenewal(mpInvoice(), { client, feeLookup: async () => ({ fee_cents: 99 }) }),
    /parou aqui/
  );
  assert.ok(seen.length >= 1);
});
