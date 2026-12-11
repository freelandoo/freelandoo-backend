// Venda de mercadoria (Conveniência da Casa Views, mig 713) não entra na fila de NFS-e.
const test = require("node:test");
const assert = require("node:assert/strict");
const { enqueueSale } = require("../../../src/services/finance/NfseQueueService");

function fakeClient() {
  const calls = [];
  return { calls, query: async (sql, params) => { calls.push([sql, params]); return { rows: [{ id_ledger: params && params[0] }] }; } };
}

test("GOODS_SALE fica fora da fila de NFS-e", async () => {
  const c = fakeClient();
  const out = await enqueueSale(c, { entry_kind: "SALE", id_ledger: 7, platform_gross_revenue_cents: 3000, revenue_stream: "GOODS_SALE", taker_doc: "52998224725" });
  assert.equal(out, null);
  assert.equal(c.calls.length, 0);
});

test("receita própria de serviço continua entrando na fila", async () => {
  const c = fakeClient();
  const out = await enqueueSale(c, { entry_kind: "SALE", id_ledger: 8, platform_gross_revenue_cents: 3000, revenue_stream: "DIGITAL_LICENSE", taker_doc: "52998224725" });
  assert.ok(out);
  assert.equal(c.calls.length, 1);
});
