// Carteira de anúncios em R$ (B4): peças sem banco — estados, Pix só, estorno
// parcial no gateway e o gancho do livro entregando o estorno à carteira.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const AdsWalletService = require("../../../src/services/AdsWalletService");
const mpProvider = require("../../../src/integrations/payments/providers/mercadopago");
const { isPaymentFlow, isRecurringFlow } = require("../../../src/utils/paymentFlows");
const { isOwnRevenue, recordOwnRevenueRefund } = require("../../../src/services/finance/OwnRevenueLedgerHook");

test("estados da master em maiúsculas a partir da coluna do impulso", () => {
  const s = AdsWalletService.stateOf;
  assert.equal(s("draft"), "DRAFT");
  assert.equal(s("active"), "ACTIVE");
  assert.equal(s("paused"), "PAUSED");
  assert.equal(s("completed"), "COMPLETED");
  assert.equal(s("canceled"), "CANCELED");
});

test("recarga é fluxo de pagamento avulso e de receita própria, mínimo R$10", () => {
  assert.equal(AdsWalletService.FLOW, "ads_wallet_topup");
  assert.ok(isPaymentFlow("ads_wallet_topup"));
  assert.equal(isRecurringFlow("ads_wallet_topup"), false);
  assert.ok(isOwnRevenue("ads_wallet_topup"));
  assert.equal(AdsWalletService.MIN_TOPUP_CENTS, 1000);
  const sql = fs.readFileSync(path.join(__dirname, "../../../src/databases/migrations/742_ads_wallet.sql"), "utf8");
  assert.match(sql, /\('ads_wallet_topup',\s*'mp',\s*'ADS',\s*0,\s*1000,/);
  assert.match(sql, /CHECK \(amount_cents >= 1000\)/);
  assert.match(sql, /UNIQUE \(kind, source_id\)/);
  assert.match(sql, /CHECK \(balance_cents >= 0\)/);
});

test("pixOnly: a preferência exclui cartão, boleto e afins; sem a opção não muda nada", () => {
  assert.deepEqual(mpProvider.pixOnly({}), {});
  const out = mpProvider.pixOnly({ pixOnly: true });
  const ids = out.payment_methods.excluded_payment_types.map((x) => x.id);
  for (const t of ["credit_card", "debit_card", "ticket"]) assert.ok(ids.includes(t), t);
  assert.ok(!ids.includes("bank_transfer"), "Pix fica");
  assert.equal(out.payment_methods.installments, 1);
});

test("estorno parcial manda o valor em reais e uma chave própria; total segue igual", async () => {
  const mp = require("../../../src/integrations/payments/mercadoPagoClient");
  const calls = [];
  const realFetch = global.fetch;
  const env = { ...process.env };
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-token";
  process.env.MERCADOPAGO_API_URL = "https://mp.invalid";
  global.fetch = async (url, init) => {
    calls.push({ url, body: init.body, key: init.headers["X-Idempotency-Key"] });
    return { status: 201, json: async () => ({ id: 1 }) };
  };
  try {
    await mp.refundPayment("123", { amountCents: 6000, idempotencyKey: "ads-refund:r1" });
    await mp.refundPayment("123");
  } finally {
    global.fetch = realFetch;
    process.env = env;
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[0].body), { amount: 60 });
  assert.equal(calls[0].key, "ads-refund:r1");
  assert.deepEqual(JSON.parse(calls[1].body), {});
  assert.equal(calls[1].key, "refund:123");
});

test("gancho do livro: estorno de recarga vai para a carteira (ADS_REFUND), não vira REFUND", async () => {
  const seen = [];
  const client = {
    query: async (sql, params) => {
      seen.push(sql);
      if (/FROM public\.tb_fin_ledger\s+WHERE entry_kind = 'SALE' AND provider_payment_id/.test(sql)) {
        return { rows: [{ id_ledger: 9, flow_type: "ads_wallet_topup", source_id: "intent-1", gross_amount_cents: 10000 }] };
      }
      if (/SUM\(-gross_amount_cents\)/.test(sql) && /entry_kind = 'REFUND'/.test(sql)) return { rows: [{ refunded: 0 }] };
      if (/FROM public\.tb_ads_wallet_topup WHERE provider_payment_id/.test(sql)) return { rows: [] };
      throw new Error("consulta inesperada: " + sql.slice(0, 80));
    },
  };
  const out = await recordOwnRevenueRefund({ payment_intent: "pay-1", amount_refunded: 6000 }, { client });
  assert.deepEqual(out, { skipped: "topup_not_found" });
  assert.ok(!seen.some((s) => /INSERT INTO public\.tb_fin_ledger/.test(s)), "não grava REFUND");
});
