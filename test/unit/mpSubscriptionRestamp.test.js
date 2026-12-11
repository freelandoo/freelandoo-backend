// B10: o aviso `payment` de uma mensalidade não pode trocar o id do preapproval da intenção.
const test = require("node:test");
const assert = require("node:assert/strict");
const { isSubscriptionPayment } = require("../../src/services/MercadoPagoWebhookService");

test("pagamento recorrente não re-carimba a intenção da assinatura", () => {
  assert.equal(isSubscriptionPayment({ provider_ref: "x" }, { id: 1, operation_type: "recurring_payment" }), true);
  assert.equal(isSubscriptionPayment({ provider_ref: "x" }, { id: 1, metadata: { preapproval_id: "abc" } }), true);
  assert.equal(isSubscriptionPayment({ provider_ref: "2c9380848d7e1f3d018d8a3b2c1d4e5f" }, { id: 1 }), true);
});

test("avulso (preferência) continua sendo re-carimbado", () => {
  assert.equal(isSubscriptionPayment({ provider_ref: "123456789-1a2b3c4d-aaaa-bbbb" }, { id: 1, operation_type: "regular_payment" }), false);
  assert.equal(isSubscriptionPayment({ provider_ref: null }, { id: 1 }), false);
});
