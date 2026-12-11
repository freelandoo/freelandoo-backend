// src/services/finance/LedgerService.js
//
// Livro financeiro transação a transação (tb_fin_ledger, mig 740). Imutável:
// o banco recusa UPDATE/DELETE por trigger; correção = linha de estorno.
//
// Contrato (o Projeto A usa exatamente esta forma; mudar = avisar no Progresso):
//   record(client, { entryKind, flowType, sourceId, rail, providerPaymentId, revenueStream,
//                    occurredAt, grossCents, thirdPartyCents, gatewayFeeCents, gatewayFeePayer,
//                    takerDoc, takerName, sellerDoc, buyerUserId, itemRef })
//
//  - Chamar DENTRO da transação do fulfill (o `client` dela): a linha do livro
//    nasce ou morre junto com a entrega.
//  - Idempotente por (entryKind, flowType, sourceId): webhook repetido devolve a
//    linha que já existe, sem gravar de novo ({ created:false }).
//  - Sinal: SALE com valores ≥ 0; REFUND / CHARGEBACK / ADS_REFUND com valores ≤ 0
//    (o imposto sai negativo e abate o mês).
//  - gatewayFeeCents null = tarifa não apurada (≠ zero); o líquido fica null.
//  - ADS_SPEND e ESCROW_RELEASE são movimento, não receita: base e imposto zero
//    (o anúncio é receita na recarga; a comissão do intermediado, na venda).
//  - A alíquota é resolvida na data da operação e gravada na linha.
//  - SALE com base > 0 entra na fila de NFS-e na mesma transação; o estorno que
//    zera a venda cancela a nota pendente (NfseQueueService, B6).

const { computeBreakdown, resolveRate } = require("../tax/TaxEngine");
const NfseQueue = require("./NfseQueueService");
// PaymentRouter puxa o pool: carregado só quando a rota é lida (unit test não abre banco).
const routeFor = (...args) => require("../payments/PaymentRouter").routeFor(...args);

const ENTRY_KINDS = ["SALE", "REFUND", "CHARGEBACK", "ADS_SPEND", "ADS_REFUND", "ESCROW_RELEASE"];
const NEGATIVE_KINDS = new Set(["REFUND", "CHARGEBACK", "ADS_REFUND"]);
const NON_REVENUE_KINDS = new Set(["ADS_SPEND", "ESCROW_RELEASE"]);
const RAILS = ["mp", "mp_split", "asaas_escrow", "legacy_mp_holdback"];

function fail(message, code) {
  const err = new Error(message);
  err.code = code || "LEDGER_INVALID";
  return err;
}

function optText(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

const SELECT_COLS = "*";

/**
 * @returns {Promise<{ created:boolean, entry:object }>}
 */
async function record(client, input) {
  if (!client || typeof client.query !== "function") throw fail("ledger_needs_client", "LEDGER_NEEDS_CLIENT");
  const i = input || {};
  if (!ENTRY_KINDS.includes(i.entryKind)) throw fail(`invalid_entry_kind:${i.entryKind}`);
  const flowType = optText(i.flowType);
  const sourceId = optText(i.sourceId);
  if (!flowType) throw fail("missing_flow_type");
  if (!sourceId) throw fail("missing_source_id");

  // Rota só é lida quando o chamador não disse trilho/categoria.
  let rail = optText(i.rail);
  let revenueStream = optText(i.revenueStream);
  if (!rail || !revenueStream) {
    const route = await routeFor(flowType, { client });
    rail = rail || route.rail;
    revenueStream = revenueStream || route.revenueStream;
  }
  if (!RAILS.includes(rail)) throw fail(`invalid_rail:${rail}`);

  const gross = i.grossCents;
  const third = i.thirdPartyCents == null ? 0 : i.thirdPartyCents;
  const fee = i.gatewayFeeCents == null ? null : i.gatewayFeeCents;
  const negative = NEGATIVE_KINDS.has(i.entryKind);
  if (typeof gross === "number" && (negative ? gross > 0 || third > 0 : gross < 0 || third < 0)) {
    throw fail(`wrong_sign_for_${i.entryKind}`, "LEDGER_WRONG_SIGN");
  }
  const feePayer = i.gatewayFeePayer == null ? (fee == null ? null : "platform") : i.gatewayFeePayer;
  if (feePayer != null && feePayer !== "platform" && feePayer !== "seller") throw fail("invalid_fee_payer");

  const occurredAt = i.occurredAt ? new Date(i.occurredAt) : new Date();
  if (Number.isNaN(occurredAt.getTime())) throw fail("invalid_occurred_at");

  // Webhook repetido: devolve o que já está gravado antes de qualquer conta.
  const existing = await findOne(client, i.entryKind, flowType, sourceId);
  if (existing) return { created: false, entry: existing };

  let rateInfo;
  let breakdown;
  if (NON_REVENUE_KINDS.has(i.entryKind)) {
    computeBreakdown({ grossCents: gross, thirdPartyCents: third, gatewayFeeCents: fee, feePayer: feePayer || "platform", rate: 0 }); // só valida
    rateInfo = { rate: 0, anexoApplied: null, idTaxProfile: null };
    breakdown = { platformGross: 0, tax: 0, net: fee == null ? null : -(feePayer === "seller" ? 0 : fee) };
  } else {
    rateInfo = await resolveRate(client, { date: occurredAt, revenueStream });
    breakdown = computeBreakdown({
      grossCents: gross,
      thirdPartyCents: third,
      gatewayFeeCents: fee,
      feePayer: feePayer || "platform",
      rate: rateInfo.rate,
    });
  }

  const { rows } = await client.query(
    `INSERT INTO public.tb_fin_ledger (
        entry_kind, flow_type, source_id, rail, provider_payment_id, revenue_stream, occurred_at,
        gross_amount_cents, third_party_amount_cents, gateway_fee_cents, gateway_fee_payer,
        platform_gross_revenue_cents, tax_rate_applied, tax_provision_cents, anexo_applied,
        platform_net_revenue_cents, id_tax_profile,
        taker_doc, taker_name, seller_doc, buyer_user_id, item_ref, reverses_id_ledger)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
     ON CONFLICT (entry_kind, flow_type, source_id) DO NOTHING
     RETURNING ${SELECT_COLS}`,
    [
      i.entryKind, flowType, sourceId, rail, optText(i.providerPaymentId), revenueStream, occurredAt,
      gross, third, fee, feePayer,
      breakdown.platformGross, rateInfo.rate, breakdown.tax, rateInfo.anexoApplied,
      breakdown.net, rateInfo.idTaxProfile,
      optText(i.takerDoc), optText(i.takerName), optText(i.sellerDoc),
      optText(i.buyerUserId), optText(i.itemRef),
      i.reversesIdLedger == null ? null : Number(i.reversesIdLedger),
    ]
  );
  if (rows.length) {
    // Fila de NFS-e (B6): venda com base > 0 entra na mesma transação.
    await NfseQueue.enqueueSale(client, rows[0]);
    return { created: true, entry: rows[0] };
  }
  // Corrida com outro webhook entre o SELECT e o INSERT: o outro ganhou.
  return { created: false, entry: await findOne(client, i.entryKind, flowType, sourceId) };
}

/**
 * Estorno (total ou parcial) de uma venda já gravada. Usa a MESMA alíquota da
 * venda (o imposto devolvido espelha o reservado) e grava valores negativos,
 * proporcionais quando parcial. Idempotente como record (uma linha por kind).
 * @param {{ flowType:string, sourceId:string, entryKind?:'REFUND'|'CHARGEBACK'|'ADS_REFUND',
 *           originalKind?:string, refundCents?:number, refundSourceId?:string,
 *           occurredAt?:Date, gatewayFeeCents?:number|null, providerPaymentId?:string }} q
 */
async function reverse(client, q) {
  const entryKind = q.entryKind || "REFUND";
  if (!NEGATIVE_KINDS.has(entryKind)) throw fail(`invalid_reverse_kind:${entryKind}`);
  const original = await findOne(client, q.originalKind || "SALE", q.flowType, q.sourceId);
  if (!original) throw fail("original_not_found", "LEDGER_ORIGINAL_NOT_FOUND");
  const sourceId = optText(q.refundSourceId) || original.source_id;
  const already = await findOne(client, entryKind, original.flow_type, sourceId);
  if (already) return { created: false, entry: already };

  const origGross = Number(original.gross_amount_cents);
  const origThird = Number(original.third_party_amount_cents);
  const refund = q.refundCents == null ? origGross : q.refundCents;
  if (!Number.isSafeInteger(refund) || refund <= 0 || refund > origGross) throw fail("invalid_refund_amount");
  const third = origGross === 0 ? 0 : Math.round((origThird * refund) / origGross);
  const rate = Number(original.tax_rate_applied);
  const fee = q.gatewayFeeCents == null ? null : -Math.abs(q.gatewayFeeCents);
  const breakdown = computeBreakdown({
    grossCents: -refund,
    thirdPartyCents: -third,
    gatewayFeeCents: fee,
    feePayer: original.gateway_fee_payer || "platform",
    rate,
  });

  const { rows } = await client.query(
    `INSERT INTO public.tb_fin_ledger (
        entry_kind, flow_type, source_id, rail, provider_payment_id, revenue_stream, occurred_at,
        gross_amount_cents, third_party_amount_cents, gateway_fee_cents, gateway_fee_payer,
        platform_gross_revenue_cents, tax_rate_applied, tax_provision_cents, anexo_applied,
        platform_net_revenue_cents, id_tax_profile,
        taker_doc, taker_name, seller_doc, buyer_user_id, item_ref, reverses_id_ledger)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
     ON CONFLICT (entry_kind, flow_type, source_id) DO NOTHING
     RETURNING ${SELECT_COLS}`,
    [
      entryKind, original.flow_type, sourceId, original.rail,
      optText(q.providerPaymentId) || original.provider_payment_id, original.revenue_stream,
      q.occurredAt ? new Date(q.occurredAt) : new Date(),
      -refund, -third, fee, original.gateway_fee_payer,
      breakdown.platformGross, rate, breakdown.tax, original.anexo_applied,
      breakdown.net, original.id_tax_profile,
      original.taker_doc, original.taker_name, original.seller_doc, original.buyer_user_id, original.item_ref,
      original.id_ledger,
    ]
  );
  if (rows.length) {
    // Estorno que zera a venda cancela a nota que ainda não saiu (B6).
    await NfseQueue.cancelIfFullyReversed(client, original);
    return { created: true, entry: rows[0] };
  }
  return { created: false, entry: await findOne(client, entryKind, original.flow_type, sourceId) };
}

async function findOne(client, entryKind, flowType, sourceId) {
  const { rows } = await client.query(
    `SELECT ${SELECT_COLS} FROM public.tb_fin_ledger WHERE entry_kind = $1 AND flow_type = $2 AND source_id = $3`,
    [entryKind, flowType, String(sourceId)]
  );
  return rows[0] || null;
}

module.exports = { record, reverse, findOne, ENTRY_KINDS };
