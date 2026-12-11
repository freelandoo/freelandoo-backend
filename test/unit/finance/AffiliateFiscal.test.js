// test/unit/finance/AffiliateFiscal.test.js
// B8: regra fiscal dos afiliados (master §12) — quem recebe em R$, quem recebe em Gold.
const test = require("node:test");
const assert = require("node:assert");

const FeatureFlagService = require("../../../src/services/FeatureFlagService");
const F = require("../../../src/services/finance/AffiliateFiscalService");

const CNPJ = "11.222.333/0001-81"; // dígitos verificadores válidos
const CNPJ_BAD = "11.222.333/0001-00";
const CPF = "111.444.777-35";

test("docKind: CNPJ válido, CPF, vazio e torto", () => {
  assert.strictEqual(F.docKind(CNPJ), "cnpj");
  assert.strictEqual(F.docKind("11222333000181"), "cnpj");
  assert.strictEqual(F.docKind(CNPJ_BAD), "none");
  assert.strictEqual(F.docKind("00000000000000"), "none");
  assert.strictEqual(F.docKind(CPF), "cpf");
  assert.strictEqual(F.docKind(null), "none");
  assert.strictEqual(F.docKind(""), "none");
});

test("payoutModeFor: desligada = Pix como antes; ligada = CNPJ com nota, resto Gold", () => {
  assert.strictEqual(F.payoutModeFor({ tax_id: CPF }, false), "pix_legacy");
  assert.strictEqual(F.payoutModeFor({ tax_id: CNPJ }, false), "pix_legacy");
  assert.strictEqual(F.payoutModeFor({ tax_id: CNPJ }, true), "pix_nfse");
  assert.strictEqual(F.payoutModeFor({ tax_id: CPF }, true), "gold");
  assert.strictEqual(F.payoutModeFor({ tax_id: null }, true), "gold");
  assert.strictEqual(F.payoutModeFor(null, true), "gold");
});

test("centsToGold: 1 Gold = R$ 1, arredonda para cima, nunca negativo", () => {
  assert.strictEqual(F.centsToGold(100), 1);
  assert.strictEqual(F.centsToGold(101), 2);
  assert.strictEqual(F.centsToGold(2599), 26);
  assert.strictEqual(F.centsToGold(1), 1);
  assert.strictEqual(F.centsToGold(0), 0);
  assert.strictEqual(F.centsToGold(-500), 0);
  assert.strictEqual(F.centsToGold(null), 0);
});

test("parseNfse: número e data obrigatórios, data no futuro e link torto recusados", () => {
  const ok = F.parseNfse({ nfse_number: " 123 ", nfse_issued_at: "2026-12-01", nfse_url: "https://nfse.gov.br/x" });
  assert.deepStrictEqual(ok, { nfse_number: "123", nfse_issued_at: "2026-12-01", nfse_access_key: null, nfse_url: "https://nfse.gov.br/x" });
  const code = (fn) => { try { fn(); return null; } catch (e) { return [e.status, e.code]; } };
  assert.deepStrictEqual(code(() => F.parseNfse({})), [400, "NFSE_REQUIRED"]);
  assert.deepStrictEqual(code(() => F.parseNfse(null)), [400, "NFSE_REQUIRED"]);
  assert.deepStrictEqual(code(() => F.parseNfse({ nfse_number: "1" })), [400, "NFSE_REQUIRED"]);
  assert.deepStrictEqual(code(() => F.parseNfse({ nfse_number: "1", nfse_issued_at: "01/12/2026" })), [400, "NFSE_REQUIRED"]);
  assert.deepStrictEqual(code(() => F.parseNfse({ nfse_number: "1", nfse_issued_at: "2999-01-01" })), [400, "NFSE_INVALID"]);
  assert.deepStrictEqual(code(() => F.parseNfse({ nfse_number: "1", nfse_issued_at: "2026-12-01", nfse_url: "javascript:x" })), [400, "NFSE_INVALID"]);
});

test("isRuleOn é FAIL-CLOSED: só liga com true explícito", async (t) => {
  const orig = FeatureFlagService.getMap;
  t.after(() => { FeatureFlagService.getMap = orig; });
  FeatureFlagService.getMap = async () => ({});
  assert.strictEqual(await F.isRuleOn(), false, "flag ausente = desligada (o isEnabled diria ligada)");
  FeatureFlagService.getMap = async () => ({ [F.FLAG]: false });
  assert.strictEqual(await F.isRuleOn(), false);
  FeatureFlagService.getMap = async () => { throw new Error("db fora"); };
  assert.strictEqual(await F.isRuleOn(), false, "erro de banco não liga regra fiscal");
  FeatureFlagService.getMap = async () => ({ [F.FLAG]: true });
  assert.strictEqual(await F.isRuleOn(), true);
});

test("pixStamp: desligada carimba legacy; ligada recusa sem CNPJ e pede a nota", async (t) => {
  const orig = FeatureFlagService.getMap;
  t.after(() => { FeatureFlagService.getMap = orig; });
  FeatureFlagService.getMap = async () => ({ [F.FLAG]: false });
  const legacy = await F.pixStamp({ tax_id: CPF }, null, { requireNfse: true });
  assert.strictEqual(legacy.fiscal_rule, "legacy");
  assert.strictEqual(legacy.payee_doc_kind, "cpf");

  FeatureFlagService.getMap = async () => ({ [F.FLAG]: true });
  await assert.rejects(F.pixStamp({ tax_id: CPF }, null, { requireNfse: false }), (e) => e.status === 409 && e.code === "AFFILIATE_NEEDS_CNPJ");
  await assert.rejects(F.pixStamp({ tax_id: CNPJ }, {}, { requireNfse: true }), (e) => e.code === "NFSE_REQUIRED");
  const draft = await F.pixStamp({ tax_id: CNPJ }, null, { requireNfse: false });
  assert.deepStrictEqual(draft, { fiscal_rule: "b8", payout_method: "pix", payee_doc_kind: "cnpj", payee_tax_id_snapshot: "11222333000181" });
  const paid = await F.pixStamp({ tax_id: CNPJ }, { nfse_number: "77", nfse_issued_at: "2026-12-02" }, { requireNfse: true });
  assert.strictEqual(paid.nfse_number, "77");
  assert.strictEqual(paid.fiscal_rule, "b8");
});
