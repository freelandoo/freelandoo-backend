// test/unit/sellerOnboarding.test.js
//
// A conta de recebimento (A4): as regras puras do cadastro e as três chamadas
// novas do provedor, com a rede DUBLADA. Segura: CPF é o do titular (não se
// digita outro), menor de idade não abre conta, KYC só vira APPROVED pela
// análise geral, link de envio só https, chave da subconta nunca em log.
const test = require("node:test");
const assert = require("node:assert");

process.env.SECRET_BOX_KEY = "chave-de-teste-do-secretbox";
process.env.ASAAS_API_KEY = "$aact_CHAVE_MAE_DE_TESTE_123";
process.env.ASAAS_ENV = "sandbox";
delete process.env.ASAAS_API_URL;

const S = require("../../src/services/payments/SellerOnboardingService");
const asaas = require("../../src/integrations/payments/providers/asaas");
const secretBox = require("../../src/utils/secretBox");
const contract = require("../../src/integrations/payments/contract");

const SELLER_KEY = "$aact_CHAVE_DA_SUBCONTA_SECRETA_999";
const CPF_OK = "52998224725";

function fakeFetch(routes) {
  const calls = [];
  global.fetch = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v3/, "") + u.search;
    const req = { method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers };
    calls.push(req);
    for (const [pattern, handler] of routes) {
      const [m, p] = pattern.split(" ");
      if (m === req.method && new RegExp(`^${p}$`).test(path)) {
        const { status = 200, json = {} } = await handler(req);
        return { status, json: async () => json };
      }
    }
    throw new Error(`rota não dublada: ${req.method} ${path}`);
  };
  return calls;
}

async function captureLogs(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map(String).join(" "));
  try {
    try {
      return { result: await fn(), lines };
    } catch (err) {
      return { err, lines };
    }
  } finally {
    Object.assign(console, orig);
  }
}

const USER = { nome: "Fulana de Tal", email: "fulana@exemplo.com", cpf: CPF_OK, telefone: "(11) 98765-4321" };
const FORM = {
  postalCode: "01310-100",
  address: "Av. Paulista",
  addressNumber: "1000",
  province: "Bela Vista",
  incomeValueCents: 300000,
};

// ───────────────────────────────── Puros ───────────────────────────────────

test("CPF: dígitos verificadores e repetidos", () => {
  assert.strictEqual(S.isValidCpf(CPF_OK), true);
  assert.strictEqual(S.isValidCpf("529.982.247-25"), true);
  assert.strictEqual(S.isValidCpf("52998224724"), false);
  assert.strictEqual(S.isValidCpf("11111111111"), false);
  assert.strictEqual(S.isValidCpf(null), false);
});

test("idade: aniversário conta só no dia", () => {
  const now = new Date("2026-12-10T15:00:00Z");
  assert.strictEqual(S.ageAt("2008-12-10", now), 18);
  assert.strictEqual(S.ageAt("2008-12-11", now), 17);
  assert.strictEqual(S.ageAt(null, now), null);
  assert.strictEqual(S.ageAt("lixo", now), null);
});

test("documento mascarado nunca mostra o número inteiro", () => {
  assert.strictEqual(S.maskDoc("CPF", CPF_OK), "***.982.247-**");
  assert.strictEqual(S.maskDoc("CNPJ", "11222333000181"), "**.***.***/0001-**");
  assert.strictEqual(S.maskDoc("CPF", "123"), null);
});

test("KYC: só a análise GERAL aprova; documento faltando = a pessoa tem o que fazer", () => {
  assert.strictEqual(S.summarizeKyc({ general: "APPROVED", documentation: "PENDING" }), "APPROVED");
  assert.strictEqual(S.summarizeKyc({ general: "REJECTED" }), "REJECTED");
  assert.strictEqual(S.summarizeKyc({ general: "PENDING", documentation: "NOT_SENT" }), "AWAITING_DOCS");
  assert.strictEqual(S.summarizeKyc({ general: "AWAITING_APPROVAL", documentation: "REJECTED" }), "AWAITING_DOCS");
  assert.strictEqual(S.summarizeKyc({ general: "AWAITING_APPROVAL", documentation: "AWAITING_APPROVAL" }), "PENDING");
  assert.strictEqual(S.summarizeKyc({ documentation: "APPROVED", commercialInfo: "APPROVED" }), "PENDING");
  assert.strictEqual(S.summarizeKyc(null), "PENDING");
});

test("aviso ACCOUNT_STATUS_*: parte e situação pelo nome; o resto não é lido", () => {
  assert.deepStrictEqual(S.partFromEvent("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED"), { part: "general", status: "APPROVED" });
  assert.deepStrictEqual(S.partFromEvent("ACCOUNT_STATUS_DOCUMENT_REJECTED"), { part: "documentation", status: "REJECTED" });
  assert.deepStrictEqual(S.partFromEvent("ACCOUNT_STATUS_BANK_ACCOUNT_INFO_AWAITING_APPROVAL"), {
    part: "bankAccountInfo",
    status: "AWAITING_APPROVAL",
  });
  assert.strictEqual(S.partFromEvent("ACCOUNT_STATUS_GENERAL_APPROVAL_EXPLODED"), null);
  assert.strictEqual(S.partFromEvent("PAYMENT_RECEIVED"), null);
});

test("mergeKyc: valor esquisito não entra, parte ausente não apaga a anterior", () => {
  const m = S.mergeKyc({ general: "PENDING", documentation: "NOT_SENT" }, { general: "APPROVED", documentation: null, bankAccountInfo: "<script>" });
  assert.deepStrictEqual(m, { commercialInfo: null, bankAccountInfo: null, documentation: "NOT_SENT", general: "APPROVED" });
});

test("formulário: CPF é o da conta, não o digitado", () => {
  const f = S.validateForm({ ...FORM, cnpj: "11222333000181", cpf: "00000000000" }, USER);
  assert.strictEqual(f.docType, "CPF");
  assert.strictEqual(f.docNumber, CPF_OK);
  assert.strictEqual(f.mobilePhone, "11987654321");
  assert.strictEqual(f.postalCode, "01310100");
  assert.strictEqual(f.email, "fulana@exemplo.com");
});

test("formulário: sem CPF válido na conta → 409 cpf_required", () => {
  assert.throws(() => S.validateForm(FORM, { ...USER, cpf: null }), (e) => e.statusCode === 409 && e.code === "cpf_required");
});

test("formulário: CNPJ exige dígitos certos e tipo de empresa", () => {
  const ok = S.validateForm({ ...FORM, docType: "CNPJ", cnpj: "11.222.333/0001-81", companyType: "mei" }, USER);
  assert.deepStrictEqual([ok.docType, ok.docNumber, ok.companyType], ["CNPJ", "11222333000181", "MEI"]);
  assert.throws(() => S.validateForm({ ...FORM, docType: "CNPJ", cnpj: "11222333000182", companyType: "MEI" }, USER), (e) => e.code === "invalid_cnpj");
  assert.throws(() => S.validateForm({ ...FORM, docType: "CNPJ", cnpj: "11222333000181", companyType: "SA" }, USER), (e) => e.code === "invalid_company_type");
});

test("formulário: cada campo recusado diz qual (422)", () => {
  const cases = [
    [{ postalCode: "123" }, "invalid_postal_code"],
    [{ address: "" }, "invalid_address"],
    [{ addressNumber: "" }, "invalid_address_number"],
    [{ province: "" }, "invalid_province"],
    [{ incomeValueCents: 0 }, "invalid_income"],
    [{ incomeValueCents: 10.5 }, "invalid_income"],
    [{ mobilePhone: "1199" }, "invalid_mobile_phone"],
    [{ email: "x@" }, "invalid_email"],
  ];
  for (const [patch, code] of cases) {
    const user = patch.mobilePhone ? { ...USER, telefone: null } : patch.email ? { ...USER, email: null } : USER;
    assert.throws(() => S.validateForm({ ...FORM, ...patch }, user), (e) => e.statusCode === 422 && e.code === code, code);
  }
});

test("URL do aviso: só https; explícita vence; prazo da garantia entre 8 e 45 (padrão 30)", () => {
  assert.strictEqual(S.webhookUrl({ ASAAS_WEBHOOK_URL: "https://api.x.com/webhooks/asaas" }), "https://api.x.com/webhooks/asaas");
  assert.strictEqual(S.webhookUrl({ ASAAS_WEBHOOK_URL: "http://api.x.com/w" }), null);
  assert.strictEqual(S.webhookUrl({ RAILWAY_PUBLIC_DOMAIN: "api.x.com" }), "https://api.x.com/webhooks/asaas");
  assert.strictEqual(S.webhookUrl({ BASE_URL: "http://localhost:3000" }), null);
  assert.strictEqual(S.webhookUrl({}), null);
  assert.strictEqual(S.escrowDays({}), 30);
  assert.strictEqual(S.escrowDays({ ASAAS_ESCROW_DAYS_TO_EXPIRE: "45" }), 45);
  assert.strictEqual(S.escrowDays({ ASAAS_ESCROW_DAYS_TO_EXPIRE: "46" }), 30);
  assert.strictEqual(S.escrowDays({ ASAAS_ESCROW_DAYS_TO_EXPIRE: "7" }), 30);
});

// ──────────────────────────── Provedor (rede falsa) ─────────────────────────

test("contrato: as três capacidades novas existem no provedor", () => {
  for (const c of ["getAccountStatus", "listAccountDocuments", "registerSellerWebhook"]) {
    assert.ok(contract.SELLER_ESCROW_CAPABILITIES.includes(c), c);
  }
  assert.doesNotThrow(() => contract.assertCapabilities(asaas, contract.SELLER_ESCROW_CAPABILITIES));
});

test("getAccountStatus vai com a chave DA SUBCONTA e não loga a chave", async () => {
  const calls = fakeFetch([
    ["GET /myAccount/status", () => ({ json: { id: "acc_1", general: "PENDING", documentation: "NOT_SENT", commercialInfo: "APPROVED" } })],
  ]);
  const { result, lines } = await captureLogs(() => asaas.getAccountStatus({ sellerApiKeyEnc: secretBox.seal(SELLER_KEY) }));
  assert.deepStrictEqual(result, { id: "acc_1", commercialInfo: "APPROVED", bankAccountInfo: null, documentation: "NOT_SENT", general: "PENDING" });
  assert.strictEqual(calls[0].headers.access_token, SELLER_KEY);
  assert.ok(!lines.join("\n").includes(SELLER_KEY));
});

test("listAccountDocuments: só tipo/título/situação/link; link não-https cai", async () => {
  fakeFetch([
    [
      "GET /myAccount/documents",
      () => ({
        json: {
          data: [
            { id: "d1", type: "IDENTIFICATION", title: "Documento com foto", status: "NOT_SENT", onboardingUrl: "https://asaas.com/onboarding/x", responsible: { name: "Fulana", cpfCnpj: CPF_OK } },
            { id: "d2", type: "SELFIE", title: "Selfie", status: "PENDING", onboardingUrl: "javascript:alert(1)" },
          ],
        },
      }),
    ],
  ]);
  const docs = await asaas.listAccountDocuments({ sellerApiKeyEnc: secretBox.seal(SELLER_KEY) });
  assert.deepStrictEqual(docs, [
    { type: "IDENTIFICATION", title: "Documento com foto", status: "NOT_SENT", onboardingUrl: "https://asaas.com/onboarding/x" },
    { type: "SELFIE", title: "Selfie", status: "PENDING", onboardingUrl: null },
  ]);
  assert.ok(!JSON.stringify(docs).includes(CPF_OK));
});

test("registerSellerWebhook: chave da subconta, eventos de cobrança e de cadastro, token no corpo e fora do log", async () => {
  const calls = fakeFetch([["POST /webhooks", () => ({ json: { id: "wh_1" } })]]);
  const { result, lines } = await captureLogs(() =>
    asaas.registerSellerWebhook({ sellerApiKeyEnc: secretBox.seal(SELLER_KEY), url: "https://api.x.com/webhooks/asaas", authToken: "TOKEN_SECRETO_ABC" })
  );
  assert.deepStrictEqual(result, { id: "wh_1" });
  assert.strictEqual(calls[0].headers.access_token, SELLER_KEY);
  assert.strictEqual(calls[0].body.authToken, "TOKEN_SECRETO_ABC");
  assert.ok(calls[0].body.events.includes("PAYMENT_RECEIVED"));
  assert.ok(calls[0].body.events.includes("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED"));
  assert.ok(!calls[0].body.events.some((e) => e.startsWith("PAYMENT_SPLIT")), "split não é sinal de liberação");
  const all = lines.join("\n");
  assert.ok(!all.includes("TOKEN_SECRETO_ABC") && !all.includes(SELLER_KEY));
  await assert.rejects(
    asaas.registerSellerWebhook({ sellerApiKeyEnc: secretBox.seal(SELLER_KEY), url: "http://x", authToken: "t" }),
    (e) => e.code === "invalid_webhook_url"
  );
});
