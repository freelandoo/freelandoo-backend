const pool = require("../databases");
const AffiliateStorage = require("../storages/AffiliateStorage");
const AffiliateFiscal = require("./finance/AffiliateFiscalService");

class ServiceError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

async function summaryByAffiliate({ threshold_days, from, to } = {}) {
  const days = Number.isFinite(parseInt(threshold_days, 10)) ? parseInt(threshold_days, 10) : 20;
  const fromIso = from ? new Date(from) : null;
  const toIso = to ? new Date(to) : null;
  const items = await AffiliateStorage.summaryByAllAffiliates(pool, {
    threshold_days: days,
    from: fromIso && !Number.isNaN(fromIso.getTime()) ? fromIso.toISOString() : null,
    to: toIso && !Number.isNaN(toIso.getTime()) ? toIso.toISOString() : null,
  });
  return { threshold_days: days, from: from || null, to: to || null, items };
}

async function listConversionsForAffiliate(id_affiliate, { from, to, q } = {}) {
  if (!id_affiliate) throw new ServiceError("id_affiliate obrigatório", 400);
  const affiliate = await AffiliateStorage.getAffiliateById(pool, id_affiliate);
  if (!affiliate) throw new ServiceError("Afiliado não encontrado", 404);
  const items = await AffiliateStorage.listConversionsForAffiliate(pool, id_affiliate, { from, to, q });
  return { affiliate, items, fiscal: await fiscalInfo(affiliate) };
}

/**
 * Marca uma lista de conversões como pagas, criando um batch PAID em uma transação.
 * Atalho usado pelo painel admin de afiliados (1 clique = lote pago).
 */
// B8: como este afiliado recebe agora (Pix com nota, Gold, ou Pix como antes).
async function fiscalInfo(affiliate) {
  const rule_on = await AffiliateFiscal.isRuleOn();
  return {
    rule_on,
    doc_kind: AffiliateFiscal.docKind(affiliate && affiliate.tax_id),
    mode: AffiliateFiscal.payoutModeFor(affiliate, rule_on),
  };
}

async function payConversionsNow(actor, { id_affiliate, conversion_ids, notes = null, nfse = null }) {
  if (!id_affiliate) throw new ServiceError("id_affiliate obrigatório", 400);
  if (!Array.isArray(conversion_ids) || conversion_ids.length === 0) {
    throw new ServiceError("conversion_ids vazio", 400);
  }
  const affiliate = await AffiliateStorage.getAffiliateById(pool, id_affiliate);
  if (!affiliate) throw new ServiceError("Afiliado não encontrado", 404);
  // B8: com a regra ligada, R$ só para CNPJ e com a NFS-e do afiliado (recusa antes de abrir transação).
  const stamp = await AffiliateFiscal.pixStamp(affiliate, nfse, { requireNfse: true });

  const today = new Date().toISOString().slice(0, 10);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const batch = await AffiliateStorage.createPayoutBatch(client, {
      id_affiliate,
      period_start: null,
      period_end: today,
      conversion_ids,
      pix_key_snapshot: affiliate.pix_key || null,
      notes,
      created_by: actor.id_user,
    });
    await AffiliateFiscal.writeStamp(client, batch.id_batch, stamp);
    const after = await AffiliateStorage.markBatchStatus(client, {
      id_batch: batch.id_batch,
      status: "PAID",
      receipt_url: null,
      paid_by: actor.id_user,
    });
    await AffiliateStorage.setConversionsPaidForBatch(client, batch.id_batch);
    await AffiliateStorage.writeAudit(client, {
      entity: "affiliate_payout_batch",
      entity_id: batch.id_batch,
      action: "pay_now",
      after_state: { ...after, ...stamp },
      reason: notes,
      actor_user_id: actor.id_user,
    });
    await client.query("COMMIT");
    return after;
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.status) throw err;
    throw new ServiceError(err.message || "Erro ao marcar como pago", 500);
  } finally {
    client.release();
  }
}

async function listEligible(id_affiliate) {
  if (!id_affiliate) throw new ServiceError("id_affiliate obrigatório", 400);
  const affiliate = await AffiliateStorage.getAffiliateById(pool, id_affiliate);
  if (!affiliate) throw new ServiceError("Afiliado não encontrado", 404);
  const items = await AffiliateStorage.listEligibleConversions(pool, id_affiliate);
  const total = items.reduce((s, r) => s + r.commission_cents, 0);
  return { affiliate, items, total_cents: total };
}

async function createBatch(actor, body) {
  const {
    id_affiliate,
    period_start = null,
    period_end,
    conversion_ids,
    notes = null,
  } = body || {};

  if (!id_affiliate) throw new ServiceError("id_affiliate obrigatório", 400);
  if (!period_end) throw new ServiceError("period_end obrigatório", 400);
  if (!Array.isArray(conversion_ids) || conversion_ids.length === 0) {
    throw new ServiceError("conversion_ids vazio", 400);
  }

  const affiliate = await AffiliateStorage.getAffiliateById(pool, id_affiliate);
  if (!affiliate) throw new ServiceError("Afiliado não encontrado", 404);
  // B8: lote em R$ só nasce para CNPJ (a nota é pedida quando o lote vira PAGO).
  const stamp = await AffiliateFiscal.pixStamp(affiliate, null, { requireNfse: false });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const created = await AffiliateStorage.createPayoutBatch(client, {
      id_affiliate,
      period_start,
      period_end,
      conversion_ids,
      pix_key_snapshot: affiliate.pix_key || null,
      notes,
      created_by: actor.id_user,
    });
    const batch = (await AffiliateFiscal.writeStamp(client, created.id_batch, stamp)) || created;
    await AffiliateStorage.writeAudit(client, {
      entity: "affiliate_payout_batch",
      entity_id: batch.id_batch,
      action: "create",
      after_state: batch,
      actor_user_id: actor.id_user,
    });
    await client.query("COMMIT");
    return batch;
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.status) throw err;
    throw new ServiceError(err.message || "Erro ao criar lote", 500);
  } finally {
    client.release();
  }
}

async function listBatches(query) {
  const page = Math.max(parseInt(query.page || "1", 10), 1);
  const limit = Math.min(Math.max(parseInt(query.limit || "20", 10), 1), 100);
  return await AffiliateStorage.listPayoutBatches(
    pool,
    { id_affiliate: query.id_affiliate || null, status: query.status || null },
    { page, limit }
  );
}

async function getBatch(id_batch) {
  const batch = await AffiliateStorage.getPayoutBatchWithItems(pool, id_batch);
  if (!batch) throw new ServiceError("Lote não encontrado", 404);
  return batch;
}

async function markStatus(actor, id_batch, { status, receipt_url = null, reason = null, ...rest } = {}) {
  const allowed = ["SENT", "PAID", "CANCELED", "FAILED"];
  if (!allowed.includes(status)) throw new ServiceError("status inválido", 400);

  const before = await AffiliateStorage.getPayoutBatchWithItems(pool, id_batch);
  if (!before) throw new ServiceError("Lote não encontrado", 404);

  // B8: lote em R$ que vira PAGO passa pela regra (CNPJ + NFS-e) vigente AGORA.
  let stamp = null;
  if (status === "PAID" && before.status !== "PAID" && (before.payout_method || "pix") === "pix") {
    const affiliate = await AffiliateStorage.getAffiliateById(pool, before.id_affiliate);
    stamp = await AffiliateFiscal.pixStamp(affiliate, rest, { requireNfse: true });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (stamp) await AffiliateFiscal.writeStamp(client, id_batch, stamp);

    if (status === "CANCELED" || status === "FAILED") {
      if (before.status === "PAID") {
        throw new ServiceError("Não é possível reverter lote já pago", 400);
      }
      await AffiliateStorage.unlinkBatchItems(client, id_batch);
    }

    const after = await AffiliateStorage.markBatchStatus(client, {
      id_batch,
      status,
      receipt_url,
      paid_by: actor.id_user,
    });

    if (status === "PAID") {
      await AffiliateStorage.setConversionsPaidForBatch(client, id_batch);
    }

    await AffiliateStorage.writeAudit(client, {
      entity: "affiliate_payout_batch",
      entity_id: id_batch,
      action: `status_${status.toLowerCase()}`,
      before_state: { status: before.status },
      after_state: after,
      reason,
      actor_user_id: actor.id_user,
    });

    await client.query("COMMIT");
    return after;
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.status) throw err;
    throw new ServiceError(err.message || "Erro ao atualizar lote", 500);
  } finally {
    client.release();
  }
}

/**
 * B8: paga as comissões escolhidas em Gold (afiliado sem CNPJ, ou que prefere Gold).
 * Só com a regra fiscal ligada. Lote nasce PAGO, conversões ficam PAID e a carteira
 * Gold recebe ceil(total/100), uma vez só por lote.
 */
async function payConversionsInGold(actor, { id_affiliate, conversion_ids, notes = null }) {
  if (!id_affiliate) throw new ServiceError("id_affiliate obrigatório", 400);
  if (!Array.isArray(conversion_ids) || conversion_ids.length === 0) {
    throw new ServiceError("conversion_ids vazio", 400);
  }
  if (!(await AffiliateFiscal.isRuleOn())) {
    throw new AffiliateFiscal.FiscalRuleError(
      "Pagamento em Gold só existe com a regra fiscal de afiliados ligada.",
      403,
      "FISCAL_RULE_OFF"
    );
  }
  const affiliate = await AffiliateStorage.getAffiliateById(pool, id_affiliate);
  if (!affiliate) throw new ServiceError("Afiliado não encontrado", 404);

  const today = new Date().toISOString().slice(0, 10);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const batch = await AffiliateStorage.createPayoutBatch(client, {
      id_affiliate,
      period_start: null,
      period_end: today,
      conversion_ids,
      pix_key_snapshot: null,
      notes,
      created_by: actor.id_user,
    });
    const gold = AffiliateFiscal.centsToGold(batch.total_cents);
    const stamp = {
      fiscal_rule: "b8",
      payout_method: "gold",
      payee_doc_kind: AffiliateFiscal.docKind(affiliate.tax_id),
      payee_tax_id_snapshot: String(affiliate.tax_id || "").replace(/\D/g, "") || null,
      gold_amount: gold,
    };
    await AffiliateFiscal.writeStamp(client, batch.id_batch, stamp);
    const after = await AffiliateStorage.markBatchStatus(client, {
      id_batch: batch.id_batch,
      status: "PAID",
      receipt_url: null,
      paid_by: actor.id_user,
    });
    await AffiliateStorage.setConversionsPaidForBatch(client, batch.id_batch);
    await AffiliateFiscal.creditGold(client, {
      id_user: affiliate.id_user,
      id_batch: batch.id_batch,
      gold,
      total_cents: batch.total_cents,
      id_affiliate,
    });
    await AffiliateStorage.writeAudit(client, {
      entity: "affiliate_payout_batch",
      entity_id: batch.id_batch,
      action: "pay_gold",
      after_state: { ...after, ...stamp },
      reason: notes,
      actor_user_id: actor.id_user,
    });
    await client.query("COMMIT");
    return { ...after, ...stamp };
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.status) throw err;
    throw new ServiceError(err.message || "Erro ao pagar em Gold", 500);
  } finally {
    client.release();
  }
}

module.exports = {
  ServiceError,
  fiscalInfo,
  payConversionsInGold,
  listEligible,
  createBatch,
  listBatches,
  getBatch,
  markStatus,
  summaryByAffiliate,
  listConversionsForAffiliate,
  payConversionsNow,
};
