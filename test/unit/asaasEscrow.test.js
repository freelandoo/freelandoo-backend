// test/unit/asaasEscrow.test.js
//
// O trilho de custódia (subconta do vendedor + split + garantia), com a rede
// DUBLADA: nenhum teste aqui fala com o gateway. O que eles seguram é a classe
// de erro que não levanta exceção sozinha — centavo virando real errado, tarifa
// "zero" que era "não apurada", chave aparecendo num log, garantia que dá para
// desligar.
const test = require("node:test");
const assert = require("node:assert");

process.env.SECRET_BOX_KEY = "chave-de-teste-do-secretbox";
process.env.ASAAS_API_KEY = "$aact_CHAVE_MAE_DE_TESTE_123";
process.env.ASAAS_ENV = "sandbox";
process.env.ASAAS_PLATFORM_WALLET_ID = "wallet-plataforma-1";
delete process.env.ASAAS_API_URL;

const asaas = require("../../src/integrations/payments/providers/asaas");
const secretBox = require("../../src/utils/secretBox");
const contract = require("../../src/integrations/payments/contract");
const gateway = require("../../src/integrations/payments/index");

const SELLER_KEY = "$aact_CHAVE_DA_SUBCONTA_SECRETA_999";
const MASTER_KEY = process.env.ASAAS_API_KEY;

// ───────────────────────── HTTP falso + captura de log ──────────────────────

/** Troca o fetch por um roteiro. Cada handler recebe { method, path, body, headers }. */
function fakeFetch(routes) {
  const calls = [];
  global.fetch = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v3/, "") + u.search;
    const req = {
      method: init.method,
      path,
      body: init.body ? JSON.parse(init.body) : undefined,
      headers: init.headers,
    };
    calls.push(req);
    for (const [pattern, handler] of routes) {
      const [m, p] = pattern.split(" ");
      if (m === req.method && (p instanceof RegExp ? p.test(path) : new RegExp(`^${p}$`).test(path))) {
        const out = await handler(req);
        if (out instanceof Error) throw out;
        const { status = 200, json = {} } = out;
        return { status, json: async () => json };
      }
    }
    throw new Error(`rota não dublada: ${req.method} ${path}`);
  };
  return calls;
}

/** Roda fn capturando tudo que vai ao console. */
async function captureLogs(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map(String).join(" "));
  try {
    let err = null;
    try {
      await fn();
    } catch (e) {
      err = e;
    }
    return { lines, err };
  } finally {
    Object.assign(console, orig);
  }
}

const sealed = () => secretBox.seal(SELLER_KEY);

// ─────────────────────────────── Dinheiro ───────────────────────────────────

test("centavos viram reais com duas casas, sem cauda de ponto flutuante", () => {
  assert.strictEqual(asaas.centsToReais(1990), 19.9);
  assert.strictEqual(String(asaas.centsToReais(1990)), "19.9");
  assert.strictEqual(asaas.centsToReais(1), 0.01);
  for (let c = 1; c <= 2000; c++) {
    assert.strictEqual(asaas.reaisToCentsOrNull(asaas.centsToReais(c)), c, `quebrou em ${c}`);
  }
});

test("valor ausente ou torto estoura em vez de virar R$0,00", () => {
  for (const bad of [null, undefined, "", "abc", 19.9, -100, 0, true, NaN]) {
    assert.throws(() => asaas.centsToReais(bad), (e) => e instanceof asaas.AsaasError && e.code === "invalid_amount", `aceitou ${bad}`);
  }
});

test("Number(null) não vira zero na volta", () => {
  assert.strictEqual(asaas.reaisToCentsOrNull(null), null);
  assert.strictEqual(asaas.reaisToCentsOrNull(undefined), null);
  assert.strictEqual(asaas.reaisToCentsOrNull(""), null);
  assert.strictEqual(asaas.reaisToCentsOrNull("x"), null);
  assert.strictEqual(asaas.reaisToCentsOrNull(0), 0);
  assert.strictEqual(asaas.reaisToCentsOrNull("19.90"), 1990);
});

// ────────────────────────── Contrato e capacidades ──────────────────────────

test("o provedor cumpre as capacidades do trilho de custódia", () => {
  assert.doesNotThrow(() => contract.assertCapabilities(asaas, contract.SELLER_ESCROW_CAPABILITIES));
  assert.strictEqual(gateway.escrowRail(), asaas);
});

test("assertCapabilities aponta o que falta", () => {
  assert.throws(() => contract.assertCapabilities({ name: "x", refund() {} }, contract.SELLER_ESCROW_CAPABILITIES), /createSellerAccount/);
});

test("não existe disableEscrow (D7) e configureEscrow só liga", async () => {
  assert.strictEqual(asaas.disableEscrow, undefined);
  assert.ok(!contract.SELLER_ESCROW_CAPABILITIES.includes("disableEscrow"));
  const calls = fakeFetch([["POST /accounts/acc_123/escrow", () => ({ json: { enabled: true, daysToExpire: 30 } })]]);
  const out = await asaas.configureEscrow("acc_123", { daysToExpire: 30, enabled: false });
  assert.deepStrictEqual(calls[0].body, { enabled: true, daysToExpire: 30 });
  assert.deepStrictEqual(out, { enabled: true, daysToExpire: 30 });
  await assert.rejects(asaas.configureEscrow("acc_123", { daysToExpire: 0 }), /Prazo/);
  await assert.rejects(asaas.configureEscrow("acc_123", {}), /Prazo/);
});

test("o trilho de custódia não entra no registry de receita própria", () => {
  assert.ok(!Object.keys(gateway.PROVIDERS).includes("asaas"));
});

// ─────────────────────────────── Configuração ───────────────────────────────

test("produção só por extenso; qualquer outro valor é sandbox", () => {
  const prev = process.env.ASAAS_ENV;
  try {
    process.env.ASAAS_ENV = "producao";
    assert.strictEqual(asaas.environment(), "sandbox");
    assert.strictEqual(asaas.config().url, asaas.BASE_URLS.sandbox);
    process.env.ASAAS_ENV = "PRODUCTION";
    assert.strictEqual(asaas.environment(), "production");
    assert.strictEqual(asaas.config().url, asaas.BASE_URLS.production);
  } finally {
    process.env.ASAAS_ENV = prev;
  }
});

test("sem ASAAS_API_KEY: erro tipado 503, sem rede", async () => {
  const prev = process.env.ASAAS_API_KEY;
  delete process.env.ASAAS_API_KEY;
  const calls = fakeFetch([]);
  try {
    await assert.rejects(asaas.getChargeFee("pay_1"), (e) => e instanceof asaas.AsaasError && e.statusCode === 503);
    assert.strictEqual(calls.length, 0);
  } finally {
    process.env.ASAAS_API_KEY = prev;
  }
});

// ─────────────────────────────── Subconta ───────────────────────────────────

test("createSellerAccount devolve a chave SELADA, nunca aberta", async () => {
  const calls = fakeFetch([
    ["POST /accounts", () => ({ json: { id: "acc_9", walletId: "wal_9", apiKey: SELLER_KEY, accountStatus: "PENDING" } })],
  ]);
  const out = await asaas.createSellerAccount({
    name: "Fulana", email: "f@x.com", cpfCnpj: "123.456.789-09", birthDate: "1990-01-01",
    mobilePhone: "(11) 99999-0000", postalCode: "01001-000", incomeValueCents: 300000,
  });
  assert.strictEqual(out.accountId, "acc_9");
  assert.strictEqual(out.walletId, "wal_9");
  assert.ok(!JSON.stringify(out).includes(SELLER_KEY), "chave aberta no retorno");
  assert.strictEqual(secretBox.open(out.apiKeyEnc), SELLER_KEY);
  assert.strictEqual(calls[0].headers.access_token, MASTER_KEY, "subconta nasce pela conta-mãe");
  assert.strictEqual(calls[0].body.cpfCnpj, "12345678909");
  assert.strictEqual(calls[0].body.incomeValue, 3000);
  assert.strictEqual(calls[0].body.birthDate, "1990-01-01");
});

test("createSellerAccount recusa CPF sem nascimento e resposta sem chave", async () => {
  await assert.rejects(asaas.createSellerAccount({ name: "a", email: "a@a", cpfCnpj: "12345678909", incomeValueCents: 100 }), /nascimento/);
  fakeFetch([["POST /accounts", () => ({ json: { id: "acc_9", walletId: "wal_9" } })]]);
  await assert.rejects(
    asaas.createSellerAccount({ name: "a", email: "a@a", cpfCnpj: "12345678909", birthDate: "1990-01-01", incomeValueCents: 100 }),
    (e) => e.code === "incomplete_account"
  );
});

// ──────────────────────────────── Cobrança ──────────────────────────────────

function chargeRoutes(extra = []) {
  return [
    ["GET /customers\\?cpfCnpj=98765432100&limit=1", () => ({ json: { data: [] } })],
    ["POST /customers", () => ({ json: { id: "cus_1" } })],
    ["POST /payments", (r) => ({ json: { id: "pay_77", status: "PENDING", value: r.body.value, invoiceUrl: "https://i" } })],
    ["GET /payments/pay_77/pixQrCode", () => ({ json: { payload: "000201...", encodedImage: "b64", expirationDate: "2026-12-11 23:59:59" } })],
    ...extra,
  ];
}
const BUYER = { name: "Comprador", cpfCnpj: "987.654.321-00", email: "c@x.com" };

test("createCharge: Pix pela CHAVE DA SUBCONTA, reais com 2 casas, split fixo", async () => {
  const calls = fakeFetch(chargeRoutes());
  const out = await asaas.createCharge({
    sellerApiKeyEnc: sealed(), amountCents: 1990, platformFeeCents: 199,
    customer: BUYER, externalReference: "ord_1", dueDate: "2026-12-11",
  });
  const pay = calls.find((c) => c.method === "POST" && c.path === "/payments");
  assert.strictEqual(pay.headers.access_token, SELLER_KEY, "a cobrança é emitida pela subconta");
  assert.strictEqual(pay.body.billingType, "PIX");
  assert.strictEqual(pay.body.value, 19.9);
  assert.strictEqual(pay.body.externalReference, "ord_1");
  assert.deepStrictEqual(pay.body.split, [{ walletId: "wallet-plataforma-1", fixedValue: 1.99 }]);
  for (const c of calls) assert.strictEqual(c.headers.access_token, SELLER_KEY);
  assert.strictEqual(out.id, "pay_77");
  assert.strictEqual(out.amountCents, 1990);
  assert.strictEqual(out.pix.payload, "000201...");
  assert.ok(!JSON.stringify(out).includes(SELLER_KEY));
});

test("createCharge: comissão 0 não manda split; percentual vai como percentualValue", async () => {
  let calls = fakeFetch(chargeRoutes());
  await asaas.createCharge({ sellerApiKeyEnc: sealed(), amountCents: 1000, platformFeeCents: 0, customer: BUYER, externalReference: "o", dueDate: "2026-12-11" });
  assert.strictEqual(calls.find((c) => c.path === "/payments").body.split, undefined);

  calls = fakeFetch(chargeRoutes());
  await asaas.createCharge({ sellerApiKeyEnc: sealed(), amountCents: 1000, platformFeePercent: 7.5, customer: BUYER, externalReference: "o", dueDate: "2026-12-11" });
  assert.deepStrictEqual(calls.find((c) => c.path === "/payments").body.split, [{ walletId: "wallet-plataforma-1", percentualValue: 7.5 }]);
});

test("createCharge recusa antes da rede: valor nulo, comissão ≥ venda, fixa+percentual, sem referência", async () => {
  const calls = fakeFetch([]);
  const base = { sellerApiKeyEnc: sealed(), customer: BUYER, externalReference: "o", dueDate: "2026-12-11" };
  await assert.rejects(asaas.createCharge({ ...base, amountCents: null }), (e) => e.code === "invalid_amount");
  await assert.rejects(asaas.createCharge({ ...base, amountCents: 1000, platformFeeCents: 1000 }), (e) => e.code === "invalid_split");
  await assert.rejects(asaas.createCharge({ ...base, amountCents: 1000, platformFeeCents: 10, platformFeePercent: 5 }), (e) => e.code === "invalid_split");
  await assert.rejects(asaas.createCharge({ ...base, amountCents: 1000, externalReference: "" }), (e) => e.code === "missing_reference");
  await assert.rejects(asaas.createCharge({ ...base, amountCents: 1000, sellerApiKeyEnc: null }), (e) => e.code === "seller_without_key");
  assert.strictEqual(calls.length, 0);
});

test("createCharge: QR que falha não derruba a cobrança já criada", async () => {
  fakeFetch(chargeRoutes().filter(([p]) => !p.includes("pixQrCode")).concat([["GET /payments/pay_77/pixQrCode", () => ({ status: 500, json: {} })]]));
  const { lines, err } = await captureLogs(async () => {
    const out = await asaas.createCharge({ sellerApiKeyEnc: sealed(), amountCents: 1000, customer: BUYER, externalReference: "o", dueDate: "2026-12-11" });
    assert.strictEqual(out.id, "pay_77");
    assert.strictEqual(out.pix, null);
  });
  assert.strictEqual(err, null);
  assert.ok(lines.length > 0);
});

// ─────────────────────────────── Garantia ───────────────────────────────────

test("getEscrow devolve id/estado/validade; 404 = ainda não existe (null)", async () => {
  fakeFetch([["GET /payments/pay_77/escrow", () => ({ json: { id: "esc_5", status: "ACTIVE", expirationDate: "2027-01-09" } })]]);
  assert.deepStrictEqual(await asaas.getEscrow("pay_77"), {
    id: "esc_5", status: "ACTIVE", expirationDate: "2027-01-09", finishDate: null, finishReason: null,
  });
  fakeFetch([["GET /payments/pay_77/escrow", () => ({ status: 404, json: { errors: [{ code: "not_found", description: "x" }] } })]]);
  assert.strictEqual(await asaas.getEscrow("pay_77"), null);
});

test("finishEscrow usa o id DA GARANTIA e 404 é erro (não 'já liberado')", async () => {
  const calls = fakeFetch([["POST /escrow/esc_5/finish", () => ({ json: { id: "esc_5", status: "DONE" } })]]);
  assert.deepStrictEqual(await asaas.finishEscrow("esc_5"), { id: "esc_5", status: "DONE" });
  assert.strictEqual(calls[0].headers.access_token, MASTER_KEY);
  fakeFetch([["POST /escrow/pay_77/finish", () => ({ status: 404, json: { errors: [{ code: "not_found", description: "Escrow não encontrado" }] } })]]);
  await assert.rejects(asaas.finishEscrow("pay_77"), (e) => e instanceof asaas.AsaasError && e.statusCode === 404);
});

test("id com barra/injeção é recusado antes da rede", async () => {
  const calls = fakeFetch([]);
  await assert.rejects(asaas.finishEscrow("../payments/x"), (e) => e.code === "invalid_id");
  await assert.rejects(asaas.getEscrow(""), (e) => e.code === "invalid_id");
  assert.strictEqual(calls.length, 0);
});

// ──────────────────────────── Estorno e tarifa ──────────────────────────────

test("refund: pela subconta, total sem value, parcial em reais", async () => {
  let calls = fakeFetch([["POST /payments/pay_77/refund", () => ({ json: { id: "pay_77", status: "REFUNDED" } })]]);
  await asaas.refund("pay_77", { sellerApiKeyEnc: sealed() });
  assert.deepStrictEqual(calls[0].body, {});
  assert.strictEqual(calls[0].headers.access_token, SELLER_KEY);
  calls = fakeFetch([["POST /payments/pay_77/refund", () => ({ json: { id: "pay_77", status: "REFUNDED" } })]]);
  await asaas.refund("pay_77", { sellerApiKeyEnc: sealed(), amountCents: 505 });
  assert.strictEqual(calls[0].body.value, 5.05);
});

test("getChargeFee: value − netValue em centavos; netValue ausente = null, nunca zero", async () => {
  fakeFetch([["GET /payments/pay_77", () => ({ json: { value: 19.9, netValue: 17.91 } })]]);
  assert.deepStrictEqual(await asaas.getChargeFee("pay_77"), { grossCents: 1990, netCents: 1791, feeCents: 199 });
  for (const netValue of [null, undefined, ""]) {
    fakeFetch([["GET /payments/pay_77", () => ({ json: { value: 19.9, netValue } })]]);
    const r = await asaas.getChargeFee("pay_77");
    assert.strictEqual(r.feeCents, null, `netValue=${netValue} virou ${r.feeCents}`);
  }
  // incoerente (net > gross) também não vira número
  fakeFetch([["GET /payments/pay_77", () => ({ json: { value: 10, netValue: 12 } })]]);
  assert.strictEqual((await asaas.getChargeFee("pay_77")).feeCents, null);
});

// ──────────────────────────── Erros e segredo ───────────────────────────────

test("erro do Asaas vira AsaasError tipado com code e mensagem curta", async () => {
  fakeFetch([["POST /payments/pay_77/refund", () => ({ status: 400, json: { errors: [{ code: "invalid_action", description: "Cobrança não pode ser estornada." }] } })]]);
  await assert.rejects(asaas.refund("pay_77", { sellerApiKeyEnc: sealed() }), (e) =>
    e instanceof asaas.AsaasError && e.statusCode === 400 && e.code === "invalid_action" && e.message === "Cobrança não pode ser estornada."
  );
});

test("falha de rede vira AsaasError 502; GET tenta de novo, POST não", async () => {
  let n = 0;
  fakeFetch([["GET /payments/pay_77", () => (++n === 1 ? new Error("ECONNRESET") : { json: { value: 1, netValue: 0.5 } })]]);
  const { err } = await captureLogs(async () => {
    assert.strictEqual((await asaas.getChargeFee("pay_77")).feeCents, 50);
  });
  assert.strictEqual(err, null);
  assert.strictEqual(n, 2);

  let m = 0;
  fakeFetch([["POST /payments/pay_77/refund", () => (++m, new Error("ECONNRESET"))]]);
  const r = await captureLogs(() => asaas.refund("pay_77", { sellerApiKeyEnc: sealed() }));
  assert.ok(r.err instanceof asaas.AsaasError && r.err.statusCode === 502);
  assert.strictEqual(m, 1, "POST não pode repetir: criaria o segundo estorno/cobrança");
});

test("a chave (mãe e subconta) nunca aparece em log nem em erro", async () => {
  fakeFetch([
    ["GET /customers.*", () => ({ status: 500, json: { errors: [{ code: "x", description: "erro" }] } })],
    ["POST /payments/pay_77/refund", () => ({ status: 401, json: {} })],
    ["GET /payments/pay_77", () => new Error("down")],
  ]);
  const runs = [
    () => asaas.createCharge({ sellerApiKeyEnc: sealed(), amountCents: 1000, customer: BUYER, externalReference: "o", dueDate: "2026-12-11" }),
    () => asaas.refund("pay_77", { sellerApiKeyEnc: sealed() }),
    () => asaas.getChargeFee("pay_77"),
  ];
  for (const run of runs) {
    const { lines, err } = await captureLogs(run);
    assert.ok(err instanceof asaas.AsaasError);
    const all = lines.join("\n") + String(err.message) + JSON.stringify(err);
    assert.ok(!all.includes(SELLER_KEY), "chave da subconta vazou");
    assert.ok(!all.includes(MASTER_KEY), "chave da conta-mãe vazou");
    assert.ok(!all.includes("98765432100"), "CPF do comprador no log");
  }
});

test("chave selada ilegível vira erro sem o valor", async () => {
  fakeFetch([]);
  await assert.rejects(asaas.refund("pay_77", { sellerApiKeyEnc: "v1:aaa:bbb:ccc" }), (e) => e.code === "seller_key_unreadable" && !e.message.includes("aaa"));
});

test("o log guarda a forma da rota, não ids", () => {
  const { redactPath } = asaas._internal;
  assert.strictEqual(redactPath("/payments/pay_77/escrow"), "/payments/:id/escrow");
  assert.strictEqual(redactPath("/customers?cpfCnpj=98765432100"), "/customers");
  assert.strictEqual(redactPath("/payments"), "/payments");
});

test("carteira da plataforma: sem ENV, busca uma vez na conta-mãe", async () => {
  const prev = process.env.ASAAS_PLATFORM_WALLET_ID;
  delete process.env.ASAAS_PLATFORM_WALLET_ID;
  asaas._internal.resetWalletCache();
  try {
    const calls = fakeFetch(chargeRoutes([["GET /wallets", () => ({ json: { data: [{ id: "wal_mae" }] } })]]));
    const req = { sellerApiKeyEnc: sealed(), amountCents: 1000, platformFeeCents: 100, customer: BUYER, externalReference: "o", dueDate: "2026-12-11" };
    await asaas.createCharge(req);
    await asaas.createCharge(req);
    const w = calls.filter((c) => c.path === "/wallets");
    assert.strictEqual(w.length, 1);
    assert.strictEqual(w[0].headers.access_token, MASTER_KEY);
    assert.deepStrictEqual(calls.find((c) => c.path === "/payments").body.split, [{ walletId: "wal_mae", fixedValue: 1 }]);
  } finally {
    process.env.ASAAS_PLATFORM_WALLET_ID = prev;
    asaas._internal.resetWalletCache();
  }
});

// ─────────────────────────────── Assinatura (A13) ───────────────────────────

test("createSubscription: mensal por Pix NA SUBCONTA, reais com 2 casas, split fixo, sem chave no retorno", async () => {
  const calls = fakeFetch(chargeRoutes([
    ["POST /subscriptions", () => ({ json: { id: "sub_9", status: "ACTIVE", nextDueDate: "2026-12-11" } })],
  ]));
  const out = await asaas.createSubscription({
    sellerApiKeyEnc: sealed(), amountCents: 2990, platformFeeCents: 299,
    customer: BUYER, externalReference: "cms_5", nextDueDate: "2026-12-11", description: "Mensalidade",
  });
  const sub = calls.find((c) => c.method === "POST" && c.path === "/subscriptions");
  assert.strictEqual(sub.body.billingType, "PIX");
  assert.strictEqual(sub.body.cycle, "MONTHLY");
  assert.strictEqual(sub.body.value, 29.9);
  assert.strictEqual(sub.body.externalReference, "cms_5");
  assert.deepStrictEqual(sub.body.split, [{ walletId: "wallet-plataforma-1", fixedValue: 2.99 }]);
  for (const c of calls) assert.strictEqual(c.headers.access_token, SELLER_KEY);
  assert.deepStrictEqual(out, { id: "sub_9", status: "ACTIVE", nextDueDate: "2026-12-11", provider: "asaas" });
  assert.ok(!JSON.stringify(out).includes(SELLER_KEY));
});

test("createSubscription recusa antes da rede: sem referência, vencimento torto, comissão ≥ valor", async () => {
  const calls = fakeFetch([]);
  const base = { sellerApiKeyEnc: sealed(), customer: BUYER, externalReference: "cms_1", nextDueDate: "2026-12-11", amountCents: 1000 };
  await assert.rejects(asaas.createSubscription({ ...base, externalReference: "" }), (e) => e.code === "missing_reference");
  await assert.rejects(asaas.createSubscription({ ...base, nextDueDate: "11/12/2026" }), (e) => e.code === "invalid_due_date");
  await assert.rejects(asaas.createSubscription({ ...base, platformFeeCents: 1000 }), (e) => e.code === "invalid_split");
  await assert.rejects(asaas.createSubscription({ ...base, amountCents: null }), (e) => e.code === "invalid_amount");
  assert.strictEqual(calls.length, 0);
});

test("listSubscriptionPayments: centavos, valor ausente = null; getPixQrCode sem payload = null", async () => {
  fakeFetch([
    ["GET /subscriptions/sub_9/payments\\?limit=20", () => ({ json: { data: [
      { id: "pay_2", status: "PENDING", dueDate: "2027-01-11", value: 29.9, invoiceUrl: "https://i/2" },
      { id: "pay_1", status: "RECEIVED", dueDate: "2026-12-11" },
      { status: "X" },
    ] } })],
    ["GET /payments/pay_2/pixQrCode", () => ({ json: { payload: "000201", encodedImage: "img" } })],
    ["GET /payments/pay_1/pixQrCode", () => ({ json: {} })],
  ]);
  const list = await asaas.listSubscriptionPayments("sub_9", { sellerApiKeyEnc: sealed() });
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list[0], { id: "pay_2", status: "PENDING", dueDate: "2027-01-11", amountCents: 2990, invoiceUrl: "https://i/2" });
  assert.strictEqual(list[1].amountCents, null);
  assert.deepStrictEqual(await asaas.getPixQrCode("pay_2", { sellerApiKeyEnc: sealed() }), { payload: "000201", encodedImage: "img", expirationDate: null });
  assert.strictEqual(await asaas.getPixQrCode("pay_1", { sellerApiKeyEnc: sealed() }), null);
});

test("cancelSubscription: DELETE pela subconta; 404 = já apagada; outro erro sobe", async () => {
  let calls = fakeFetch([["DELETE /subscriptions/sub_9", () => ({ json: { deleted: true, id: "sub_9" } })]]);
  assert.deepStrictEqual(await asaas.cancelSubscription("sub_9", { sellerApiKeyEnc: sealed() }), { id: "sub_9", deleted: true, already: false });
  assert.strictEqual(calls[0].headers.access_token, SELLER_KEY);
  fakeFetch([["DELETE /subscriptions/sub_9", () => ({ status: 404, json: { errors: [{ code: "not_found", description: "x" }] } })]]);
  assert.deepStrictEqual(await asaas.cancelSubscription("sub_9", { sellerApiKeyEnc: sealed() }), { id: "sub_9", deleted: true, already: true });
  fakeFetch([["DELETE /subscriptions/sub_9", () => ({ status: 400, json: { errors: [{ code: "invalid", description: "x" }] } })]]);
  await assert.rejects(asaas.cancelSubscription("sub_9", { sellerApiKeyEnc: sealed() }), (e) => e.statusCode === 400);
  await assert.rejects(asaas.cancelSubscription("../x", { sellerApiKeyEnc: sealed() }), (e) => e.code === "invalid_id");
});
