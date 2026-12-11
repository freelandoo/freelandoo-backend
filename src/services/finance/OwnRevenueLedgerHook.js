// src/services/finance/OwnRevenueLedgerHook.js
//
// O gancho central do livro (B2): o confirmador chama isto DEPOIS da entrega
// de cada pagamento e em cada estorno. Só os fluxos de RECEITA PRÓPRIA (100%
// nossa) são gravados aqui — a lista é FECHADA de propósito. Os fluxos
// intermediados (dinheiro de terceiro) gravam o próprio livro nos serviços
// deles, com a parte do vendedor; gravar aqui com base 100% faria o imposto
// incidir sobre dinheiro que não é nosso.
//
//  - Venda: `SALE` com base 100% (thirdParty = 0). Tarifa real pelo gateway
//    (`getChargeFee`); se não der para apurar, fica NULL (≠ zero).
//  - Estorno: `REFUND` via `LedgerService.reverse` (mesma alíquota da venda,
//    imposto negativo). Estorno parcial vira uma linha por valor acumulado:
//    só o que ainda não foi estornado no livro entra.
//  - Idempotente: o livro já é único por (entryKind, flowType, sourceId), e o
//    sourceId é o id da sessão/intenção — o mesmo que cada confirmador usa.
//
// A entrega já foi confirmada na transação dela quando isto roda; a linha do
// livro vai numa transação própria logo depois. Se a gravação falhar, o erro
// sobe: o evento fica `failed`, o reenvio refaz a entrega (idempotente) e o
// livro é gravado na segunda vez.

const { record, reverse } = require("./LedgerService");

const OWN_REVENUE_TYPES = Object.freeze([
  "polen_purchase", // Gold
  "function_purchase",
  "premium",
  "verified_badge",
  "xp_boost",
  "manifestation",
  "atendimento_ia",
  "bank_access",
  "space_slot",
  "clan_slot",
  "community_slot",
  "condo_listing_slot",
  "casa_hologram",
  // Conveniência da Casa Views (mig 713): a casa vende a mercadoria e fica com
  // 100%; o participante só recebe o produto. Categoria GOODS_SALE (sem NFS-e).
  "casa_participant_order",
  "ads_impulso",
  // Recarga da carteira de anúncios (mig 742): a receita é reconhecida NA
  // RECARGA (master D11). O consumo depois é só movimento da carteira.
  "ads_wallet_topup",
]);

// Fluxos cujo estorno NÃO vira REFUND aqui: a devolução mexe em saldo (carteira)
// e grava ADS_REFUND no serviço dono, que também concilia estorno feito fora.
const SELF_REFUND_TYPES = new Set(["ads_wallet_topup"]);
const OWN_SET = new Set(OWN_REVENUE_TYPES);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isOwnRevenue(flowType) {
  return OWN_SET.has(flowType);
}

function paymentIdOf(obj) {
  const pi = obj && obj.payment_intent;
  if (typeof pi === "string") return pi || null;
  return (pi && pi.id) || null;
}

function buyerUserIdOf(session, meta) {
  const raw = meta.id_buyer_user || meta.user_id || meta.id_user || session.client_reference_id || null;
  if (raw == null) return null;
  const s = String(raw).trim();
  // A coluna é UUID (mig 741): id em outro formato (sessão antiga do Stripe)
  // não derruba a gravação — fica sem comprador.
  return UUID_RE.test(s) ? s : null;
}

function occurredAtOf(session) {
  const mp = session.mercadopago_payment;
  const approved = mp && (mp.date_approved || mp.date_created);
  if (approved && !Number.isNaN(new Date(approved).getTime())) return new Date(approved);
  if (Number.isFinite(session.created)) return new Date(session.created * 1000);
  return new Date();
}

function takerOf(session) {
  const payer = session.mercadopago_payment && session.mercadopago_payment.payer;
  const details = session.customer_details || {};
  const docRaw =
    (payer && payer.identification && payer.identification.number) ||
    (details.tax_ids && details.tax_ids[0] && details.tax_ids[0].value) ||
    null;
  const doc = docRaw ? String(docRaw).replace(/\D/g, "") || null : null;
  const name =
    [payer && payer.first_name, payer && payer.last_name].filter(Boolean).join(" ").trim() ||
    details.name ||
    null;
  return { takerDoc: doc, takerName: name };
}

function itemRefOf(meta) {
  const keys = ["item_ref", "id_topup", "id_polen_product", "product_id", "function_key", "id_campaign", "campaign_id", "id_slot", "slot_id"];
  for (const k of keys) {
    if (meta[k] != null && String(meta[k]).trim()) return `${meta.type}:${String(meta[k]).trim()}`;
  }
  return meta.type || null;
}

/**
 * Monta a entrada SALE (pura — sem banco, sem rede). Devolve null quando a
 * sessão não serve para o livro (fluxo de terceiro, sem id, sem valor).
 * @param {object} session  sessão normalizada (Stripe cru ou `buildSessionLike` do MP)
 * @param {{ fee_cents:number|null }} [fee]
 */
function buildSaleEntry(session, fee) {
  const meta = (session && session.metadata) || {};
  if (!isOwnRevenue(meta.type)) return null;
  if (!session.id) return null;
  // ⚠️ Number(null) é ZERO: valor ausente não vira venda de R$0.
  if (session.amount_total == null) return null;
  const gross = Number(session.amount_total);
  if (!Number.isSafeInteger(gross) || gross < 0) return null;
  const feeCents = fee && Number.isSafeInteger(fee.fee_cents) && fee.fee_cents >= 0 ? fee.fee_cents : null;
  return {
    entryKind: "SALE",
    flowType: meta.type,
    sourceId: String(session.id),
    providerPaymentId: paymentIdOf(session),
    occurredAt: occurredAtOf(session),
    grossCents: gross,
    thirdPartyCents: 0,
    gatewayFeeCents: feeCents,
    gatewayFeePayer: feeCents == null ? null : "platform",
    ...takerOf(session),
    sellerDoc: null,
    buyerUserId: buyerUserIdOf(session, meta),
    itemRef: itemRefOf(meta),
  };
}

async function inTransaction(client, fn) {
  if (client) return fn(client);
  const pool = require("../../databases");
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    const out = await fn(conn);
    await conn.query("COMMIT");
    return out;
  } catch (err) {
    await conn.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

async function defaultFeeLookup(session) {
  const PaymentGateway = require("../../integrations/payments");
  const { providerOf } = require("../../integrations/payments/contract");
  const ref = paymentIdOf(session);
  if (!ref) return { fee_cents: null };
  return PaymentGateway.getChargeFee(ref, { provider: providerOf(session) });
}

/**
 * Grava a venda de receita própria. Fluxo de terceiro = { skipped }.
 * @param {object} session
 * @param {{ client?:object, feeLookup?:(session)=>Promise<{fee_cents:number|null}>, log?:object }} [opts]
 *   client: transação de quem chama (testes); sem ele abre uma própria.
 */
async function recordOwnRevenueSale(session, opts = {}) {
  const meta = (session && session.metadata) || {};
  if (!isOwnRevenue(meta.type)) return { skipped: "not_own_revenue" };

  let fee = { fee_cents: null };
  try {
    fee = (await (opts.feeLookup || defaultFeeLookup)(session)) || fee;
  } catch (err) {
    // Tarifa não apurada não impede a linha: fica NULL e o painel mostra "a apurar".
    if (opts.log) opts.log.warn("ledger.fee_lookup_fail", { session_id: session.id, message: err.message });
  }

  const entry = buildSaleEntry(session, fee);
  if (!entry) {
    if (opts.log) opts.log.warn("ledger.sale_unusable", { session_id: session && session.id, meta_type: meta.type });
    return { skipped: "unusable_session" };
  }
  return inTransaction(opts.client, (c) => record(c, entry));
}

// ── Renovação mensal (B2b) ──────────────────────────────────────────────────
//
// A PRIMEIRA cobrança de uma assinatura entra pelo checkout (recordOwnRevenueSale,
// sourceId = intenção). As seguintes chegam como fatura (`invoice.paid`) e caem
// no serviço dono (selo, bancos, Atendimento IA, vaga da vitrine), que empurra o
// `paid_until`. Depois que ELE trata a fatura, cada cobrança paga vira uma SALE
// própria: sourceId = `invoice:<id da fatura>` (no Mercado Pago, o id do
// pagamento da mensalidade — único por cobrança), base 100%, tarifa pelo gateway.
// Tomador: a fatura não traz o pagador; a fila de NFS-e cai no cadastro pelo
// comprador (`buyer_user_id`). O estorno de uma mensalidade acha esta linha pelo
// `provider_payment_id` no `recordOwnRevenueRefund`, como qualquer venda.

function invoicePaidAtOf(invoice) {
  const t = invoice && invoice.status_transitions && invoice.status_transitions.paid_at;
  if (Number.isFinite(t)) return new Date(t * 1000);
  const iso = invoice && invoice.paid_at;
  if (iso && !Number.isNaN(new Date(iso).getTime())) return new Date(iso);
  if (invoice && Number.isFinite(invoice.created)) return new Date(invoice.created * 1000);
  return new Date();
}

function invoicePaymentIdOf(invoice) {
  return paymentIdOf(invoice) || (typeof (invoice && invoice.charge) === "string" ? invoice.charge || null : null);
}

/**
 * Monta a SALE de uma mensalidade paga (pura). Null quando não serve: fluxo de
 * terceiro, primeira cobrança (já gravada pelo checkout), sem id ou sem valor.
 * @param {object} invoice  fatura (`buildInvoiceLike` do MP ou Stripe crua)
 * @param {{ fee_cents:number|null }} [fee]
 * @param {{ flowType?:string }} [opts]  o fluxo que o serviço dono reconheceu (vence a metadata)
 */
function buildRenewalEntry(invoice, fee, opts = {}) {
  const meta = (invoice && invoice.metadata) || {};
  const flowType = opts.flowType || meta.type;
  if (!isOwnRevenue(flowType)) return null;
  if (!invoice.id) return null;
  if (invoice.billing_reason === "subscription_create") return null;
  // ⚠️ Number(null) é ZERO: valor ausente não vira mensalidade de R$0.
  const raw = invoice.amount_paid != null ? invoice.amount_paid : invoice.total;
  if (raw == null) return null;
  const gross = Number(raw);
  if (!Number.isSafeInteger(gross) || gross <= 0) return null;
  const feeCents = fee && Number.isSafeInteger(fee.fee_cents) && fee.fee_cents >= 0 ? fee.fee_cents : null;
  return {
    entryKind: "SALE",
    flowType,
    sourceId: `invoice:${String(invoice.id)}`,
    providerPaymentId: invoicePaymentIdOf(invoice),
    occurredAt: invoicePaidAtOf(invoice),
    grossCents: gross,
    thirdPartyCents: 0,
    gatewayFeeCents: feeCents,
    gatewayFeePayer: feeCents == null ? null : "platform",
    takerDoc: null,
    takerName: null,
    sellerDoc: null,
    buyerUserId: buyerUserIdOf(invoice, { ...meta, type: flowType }),
    itemRef: itemRefOf({ ...meta, type: flowType }),
  };
}

async function defaultInvoiceFeeLookup(invoice) {
  const PaymentGateway = require("../../integrations/payments");
  const { providerOf } = require("../../integrations/payments/contract");
  const ref = invoicePaymentIdOf(invoice);
  if (!ref) return { fee_cents: null };
  return PaymentGateway.getChargeFee(ref, { provider: providerOf(invoice) });
}

/**
 * Grava a mensalidade paga de uma assinatura de receita própria.
 * @param {object} invoice
 * @param {{ flowType?:string, client?:object, feeLookup?:Function, log?:object }} [opts]
 */
async function recordOwnRevenueRenewal(invoice, opts = {}) {
  const meta = (invoice && invoice.metadata) || {};
  const flowType = opts.flowType || meta.type;
  if (!isOwnRevenue(flowType)) return { skipped: "not_own_revenue" };
  if (invoice && invoice.billing_reason === "subscription_create") return { skipped: "first_charge_by_checkout" };

  let fee = { fee_cents: null };
  try {
    fee = (await (opts.feeLookup || defaultInvoiceFeeLookup)(invoice)) || fee;
  } catch (err) {
    if (opts.log) opts.log.warn("ledger.renewal_fee_lookup_fail", { invoice_id: invoice && invoice.id, message: err.message });
  }

  const entry = buildRenewalEntry(invoice, fee, { flowType });
  if (!entry) {
    if (opts.log) opts.log.warn("ledger.renewal_unusable", { invoice_id: invoice && invoice.id, flow_type: flowType });
    return { skipped: "unusable_invoice" };
  }
  return inTransaction(opts.client, (c) => record(c, entry));
}

/**
 * Grava o estorno de uma venda de receita própria. `charge.amount_refunded` é o
 * ACUMULADO (Stripe e `buildChargeLike` do MP): grava só a diferença para o que
 * o livro já estornou. Venda que não está no livro = { skipped }.
 * @param {object} charge  { payment_intent, amount_refunded }
 */
async function recordOwnRevenueRefund(charge, opts = {}) {
  const paymentId = paymentIdOf(charge);
  if (!paymentId) return { skipped: "no_payment_id" };

  return inTransaction(opts.client, async (c) => {
    const { rows } = await c.query(
      `SELECT id_ledger, flow_type, source_id, gross_amount_cents
         FROM public.tb_fin_ledger
        WHERE entry_kind = 'SALE' AND provider_payment_id = $1 AND flow_type = ANY($2::text[])
        ORDER BY id_ledger
        LIMIT 1`,
      [paymentId, OWN_REVENUE_TYPES]
    );
    const sale = rows[0];
    if (!sale) return { skipped: "sale_not_in_ledger" };

    const gross = Number(sale.gross_amount_cents);
    const cumulative = Math.min(
      Number.isSafeInteger(charge.amount_refunded) && charge.amount_refunded > 0 ? charge.amount_refunded : gross,
      gross
    );
    const { rows: done } = await c.query(
      `SELECT COALESCE(SUM(-gross_amount_cents), 0)::bigint AS refunded
         FROM public.tb_fin_ledger
        WHERE reverses_id_ledger = $1 AND entry_kind = 'REFUND'`,
      [sale.id_ledger]
    );
    const delta = cumulative - Number(done[0].refunded);
    if (SELF_REFUND_TYPES.has(sale.flow_type)) {
      // A carteira decide: devolução pedida por aqui já foi debitada e gravada
      // (pula); estorno feito no painel do gateway debita o saldo e grava agora.
      const AdsWalletService = require("../AdsWalletService");
      return AdsWalletService.applyProviderRefund(c, { paymentId, cumulativeCents: cumulative });
    }
    if (delta <= 0) return { skipped: "already_refunded" };

    return reverse(c, {
      entryKind: "REFUND",
      flowType: sale.flow_type,
      sourceId: sale.source_id,
      refundCents: delta,
      refundSourceId: `${sale.source_id}:refund:${cumulative}`,
      providerPaymentId: paymentId,
      gatewayFeeCents: null,
    });
  });
}

module.exports = {
  OWN_REVENUE_TYPES,
  isOwnRevenue,
  buildSaleEntry,
  buildRenewalEntry,
  recordOwnRevenueSale,
  recordOwnRevenueRenewal,
  recordOwnRevenueRefund,
};
