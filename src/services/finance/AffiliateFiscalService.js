// src/services/finance/AffiliateFiscalService.js
// B8 (Projeto B) — afiliados pela regra fiscal da master §12.
//
// Comissão de afiliado é DESPESA nossa. Pagar pessoa física em R$ sem nota obriga a
// RPA (INSS + IRRF retidos), então, com a chave `afiliados_regra_fiscal` LIGADA:
//   * Pix (R$) só para afiliado com CNPJ válido (MEI ou empresa), e o lote só fica
//     PAGO com o número e a data da NFS-e que o afiliado emitiu contra nós;
//   * afiliado sem CNPJ recebe em Gold (1 Gold = R$ 1, arredonda para cima), que não
//     sai em dinheiro.
// Com a chave DESLIGADA (padrão, até o contador confirmar) nada muda: Pix manual como
// antes, lote marcado `fiscal_rule = 'legacy'`.
//
// ⚠️ A chave aqui é FAIL-CLOSED (só liga com `true` explícito), ao contrário do
// `FeatureFlagService.isEnabled`, que é fail-open: uma falha de banco não pode ligar
// uma regra fiscal que o contador ainda não aprovou.

const FeatureFlagService = require("../FeatureFlagService");
const { isValidCnpj } = require("../../utils/companyNormalize");

const FLAG = "afiliados_regra_fiscal";
const GOLD_TX_TYPE = "earn_affiliate_commission";
const GOLD_TX_SOURCE = "affiliate_payout";

class FiscalRuleError extends Error {
  constructor(message, status = 409, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function isRuleOn() {
  try {
    const map = await FeatureFlagService.getMap();
    return map[FLAG] === true;
  } catch {
    return false;
  }
}

function digits(v) {
  return String(v || "").replace(/\D/g, "");
}

// 'cnpj' (válido) · 'cpf' (11 dígitos) · 'none' (vazio ou torto).
function docKind(taxId) {
  const d = digits(taxId);
  if (d.length === 14 && isValidCnpj(d)) return "cnpj";
  if (d.length === 11) return "cpf";
  return "none";
}

// Como o afiliado recebe hoje. `pix_legacy` = regra desligada.
function payoutModeFor(affiliate, ruleOn) {
  if (!ruleOn) return "pix_legacy";
  return docKind(affiliate && affiliate.tax_id) === "cnpj" ? "pix_nfse" : "gold";
}

// 1 Gold = R$ 1; a comissão em centavos vira Gold arredondando para cima (a favor do afiliado).
function centsToGold(cents) {
  const n = Number(cents) || 0;
  if (n <= 0) return 0;
  return Math.ceil(n / 100);
}

// Dados da nota que o afiliado emitiu. Número e data são obrigatórios; data não pode
// ser no futuro.
function parseNfse(body) {
  const b = body || {};
  const number = String(b.nfse_number || "").trim();
  const issued = String(b.nfse_issued_at || "").trim();
  if (!number) throw new FiscalRuleError("Informe o número da NFS-e emitida pelo afiliado.", 400, "NFSE_REQUIRED");
  if (number.length > 60) throw new FiscalRuleError("Número da NFS-e longo demais.", 400, "NFSE_INVALID");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(issued) || Number.isNaN(new Date(`${issued}T00:00:00Z`).getTime())) {
    throw new FiscalRuleError("Informe a data de emissão da NFS-e (AAAA-MM-DD).", 400, "NFSE_REQUIRED");
  }
  const today = new Date().toISOString().slice(0, 10);
  if (issued > today) throw new FiscalRuleError("A data da NFS-e não pode ser no futuro.", 400, "NFSE_INVALID");
  const accessKey = String(b.nfse_access_key || "").trim() || null;
  const url = String(b.nfse_url || "").trim() || null;
  if (url && !/^https?:\/\//i.test(url)) throw new FiscalRuleError("Link da NFS-e inválido.", 400, "NFSE_INVALID");
  return {
    nfse_number: number,
    nfse_issued_at: issued,
    nfse_access_key: accessKey ? accessKey.slice(0, 120) : null,
    nfse_url: url ? url.slice(0, 500) : null,
  };
}

/**
 * Decide como um lote em R$ pode ser pago. Devolve o carimbo fiscal a gravar no lote.
 * `requireNfse` = o lote vai virar PAGO agora (pay-now ou status PAID).
 */
async function pixStamp(affiliate, body, { requireNfse }) {
  const ruleOn = await isRuleOn();
  const kind = docKind(affiliate && affiliate.tax_id);
  if (!ruleOn) {
    return { fiscal_rule: "legacy", payout_method: "pix", payee_doc_kind: kind, payee_tax_id_snapshot: digits(affiliate && affiliate.tax_id) || null };
  }
  if (kind !== "cnpj") {
    throw new FiscalRuleError(
      "Afiliado sem CNPJ (MEI ou empresa) não recebe em R$: pague a comissão em Gold.",
      409,
      "AFFILIATE_NEEDS_CNPJ"
    );
  }
  const stamp = { fiscal_rule: "b8", payout_method: "pix", payee_doc_kind: "cnpj", payee_tax_id_snapshot: digits(affiliate.tax_id) };
  if (requireNfse) Object.assign(stamp, parseNfse(body));
  return stamp;
}

async function writeStamp(conn, id_batch, stamp) {
  const cols = Object.keys(stamp);
  if (!cols.length) return null;
  const sets = cols.map((c, i) => `${c} = $${i + 2}`);
  const { rows } = await conn.query(
    `UPDATE tb_affiliate_payout_batch SET ${sets.join(", ")} WHERE id_batch = $1 RETURNING *`,
    [id_batch, ...cols.map((c) => stamp[c])]
  );
  return rows[0] || null;
}

// Credita o Gold do lote; idempotente pelo índice único (source, source_id).
async function creditGold(conn, { id_user, id_batch, gold, total_cents, id_affiliate }) {
  const PolenStorage = require("../../storages/PolenStorage");
  const dup = await conn.query(
    `SELECT id FROM public.polen_transactions WHERE source = $1 AND source_id = $2 AND status = 'posted' LIMIT 1`,
    [GOLD_TX_SOURCE, String(id_batch)]
  );
  if (dup.rows[0]) return { duplicated: true };
  const wallet = await PolenStorage.getOrCreateWallet(conn, id_user);
  const out = await PolenStorage.credit(conn, {
    user_id: id_user,
    wallet_id: wallet.id,
    amount: gold,
    type: GOLD_TX_TYPE,
    source: GOLD_TX_SOURCE,
    source_id: String(id_batch),
    metadata: { id_affiliate, id_batch, commission_cents: total_cents, rule: "gold_1_brl_ceil" },
  });
  return { duplicated: false, ...out };
}

module.exports = {
  FLAG,
  GOLD_TX_TYPE,
  GOLD_TX_SOURCE,
  FiscalRuleError,
  isRuleOn,
  docKind,
  payoutModeFor,
  centsToGold,
  parseNfse,
  pixStamp,
  writeStamp,
  creditGold,
};
