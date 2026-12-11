// src/services/payments/DisputeService.js
//
// Trilho de custódia (Projeto A, fatia A5): CONTESTAÇÃO de uma compra em garantia.
//
//   1. O COMPRADOR abre, com motivo, só enquanto a garantia está HELD e antes do dia da liberação. Congela:
//      o EscrowGuard não libera garantia DISPUTED.
//   2. O VENDEDOR responde uma vez, em até 48 h (passado o prazo, ainda pode responder enquanto não houver
//      decisão; a fila do admin mostra que foi fora do prazo).
//   3. O ADMIN decide: RELEASE (o dinheiro fica com o vendedor) ou REFUND (volta ao comprador). A decisão é
//      gravada primeiro e executada em seguida pelo EscrowGuard; se o gateway falhar, a varredura executa depois.
//
// Quem é quem vem SEMPRE da linha da garantia (comprador/vendedor gravados no pagamento), nunca do corpo do pedido.

const { createLogger } = require("../../utils/logger");

const log = createLogger("DisputeService");

const SELLER_RESPONSE_HOURS = 48;
const REASON_MIN = 10;
const TEXT_MAX = 1000;
const NOTE_MAX = 500;

class DisputeError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = "DisputeError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function cleanText(s, max) {
  return String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, max);
}

function iso(d) {
  return d ? new Date(d).toISOString() : null;
}

/** O que comprador e vendedor veem (sem ids do gateway). */
function publicHold(h, { viewer, now }) {
  const releaseAt = new Date(h.release_at);
  const isBuyer = viewer && String(viewer) === String(h.buyer_user_id);
  const isSeller = viewer && String(viewer) === String(h.seller_user_id);
  return {
    id_hold: Number(h.id_hold),
    flow_type: h.flow_type,
    source_id: String(h.source_id),
    role: isBuyer ? "buyer" : isSeller ? "seller" : null,
    amount_cents: Number(h.amount_cents),
    platform_fee_cents: Number(h.platform_fee_cents || 0),
    status: h.status,
    release_at: iso(h.release_at),
    created_at: iso(h.created_at),
    dispute_opened_at: iso(h.dispute_opened_at),
    dispute_reason: h.dispute_reason || null,
    seller_response_due_at: iso(h.seller_response_due_at),
    seller_response: h.seller_response || null,
    seller_responded_at: iso(h.seller_responded_at),
    decision: h.decision || null,
    decided_at: iso(h.decided_at),
    decision_note: h.decision_note || null,
    resolved_at: iso(h.resolved_at),
    can_dispute: !!isBuyer && h.status === "HELD" && releaseAt.getTime() > now.getTime(),
    can_respond: !!isSeller && h.status === "DISPUTED" && !h.decision && !h.seller_responded_at,
  };
}

/** O que o admin vê na fila (com ids do gateway e o estado das tentativas). */
function adminHold(h, now) {
  const due = h.seller_response_due_at ? new Date(h.seller_response_due_at) : null;
  return {
    ...publicHold(h, { viewer: null, now }),
    buyer_user_id: h.buyer_user_id,
    seller_user_id: h.seller_user_id,
    buyer_name: h.buyer_name || null,
    seller_name: h.seller_name || null,
    asaas_payment_id: h.asaas_payment_id,
    asaas_escrow_id: h.asaas_escrow_id || null,
    attempts: Number(h.attempts || 0),
    last_attempt_at: iso(h.last_attempt_at),
    last_error: h.last_error || null,
    seller_response_late:
      !!due && (h.seller_responded_at ? new Date(h.seller_responded_at) > due : now > due),
    alert_d1: !!h.alert_d1_at,
    alert_expiry: !!h.alert_expiry_at,
    can_decide: h.status === "DISPUTED" && !h.decision,
  };
}

function defaultDeps() {
  return {
    pool: require("../../databases"),
    guard: () => require("./EscrowGuard"),
    notify: (n) => require("../NotificationService").notifyEscrowDispute(n),
    alert: (a) => require("../OpsAlertService").send(a),
    now: () => new Date(),
  };
}

function createDisputeService(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };

  function parseId(id) {
    const n = Number(id);
    if (!Number.isSafeInteger(n) || n <= 0) throw new DisputeError(404, "not_found", "Compra não encontrada.");
    return n;
  }

  /** Abre uma transação, trava a garantia e entrega ao `fn`. */
  async function withLockedHold(idHold, fn) {
    const client = await deps.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "SELECT * FROM public.tb_escrow_hold WHERE id_hold = $1 FOR UPDATE",
        [idHold]
      );
      if (!rows[0]) throw new DisputeError(404, "not_found", "Compra não encontrada.");
      const out = await fn(client, rows[0]);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  function notify(n) {
    return Promise.resolve()
      .then(() => deps.notify(n))
      .catch((err) => log.warn("notify.fail", { type: n.type, message: err && err.message }));
  }

  /** Comprador abre a contestação. */
  async function openDispute(buyerUserId, idHoldRaw, { reason } = {}) {
    const idHold = parseId(idHoldRaw);
    const text = cleanText(reason, TEXT_MAX);
    if (text.length < REASON_MIN) {
      throw new DisputeError(422, "reason_too_short", `Conte o que aconteceu (pelo menos ${REASON_MIN} letras).`);
    }
    const now = deps.now();
    const row = await withLockedHold(idHold, async (client, h) => {
      // Não é o comprador: responde como se não existisse (não revela compras alheias).
      if (String(h.buyer_user_id) !== String(buyerUserId)) throw new DisputeError(404, "not_found", "Compra não encontrada.");
      if (h.status === "DISPUTED") throw new DisputeError(409, "already_disputed", "Esta compra já está em contestação.");
      if (h.status !== "HELD") throw new DisputeError(409, "not_in_guarantee", "Esta compra não está mais em garantia.");
      if (new Date(h.release_at).getTime() <= now.getTime()) {
        throw new DisputeError(409, "window_closed", "O prazo para contestar esta compra terminou.");
      }
      const due = new Date(now.getTime() + SELLER_RESPONSE_HOURS * 3600 * 1000);
      const { rows } = await client.query(
        `UPDATE public.tb_escrow_hold
            SET status = 'DISPUTED', dispute_opened_at = $2, dispute_reason = $3,
                seller_response_due_at = $4, updated_at = now()
          WHERE id_hold = $1
          RETURNING *`,
        [idHold, now, text, due]
      );
      return rows[0];
    });
    log.info("dispute.opened", { id_hold: idHold });
    await notify({
      recipient_user_id: row.seller_user_id,
      actor_user_id: buyerUserId,
      type: "escrow_dispute_opened",
      id_hold: idHold,
      payload: { due_at: iso(row.seller_response_due_at) },
    });
    // Equipe sabe na hora: a decisão do admin tem prazo (antes do dia da liberação).
    await Promise.resolve()
      .then(() =>
        deps.alert({
          subject: `Nova contestação — garantia ${idHold}`,
          summary: "contestação aberta pelo comprador, aguardando decisão",
          ref: idHold,
          lines: [
            `O comprador contestou a compra em garantia nº ${idHold}.`,
            `O vendedor tem até ${iso(row.seller_response_due_at)} para responder.`,
            `Decidir antes de ${iso(row.release_at)} em /admin/garantias.`,
          ],
        })
      )
      .catch((err) => log.warn("alert.fail", { id_hold: idHold, message: err && err.message }));
    return publicHold(row, { viewer: buyerUserId, now });
  }

  /** Vendedor responde (uma vez). */
  async function respond(sellerUserId, idHoldRaw, { text } = {}) {
    const idHold = parseId(idHoldRaw);
    const body = cleanText(text, TEXT_MAX);
    if (!body) throw new DisputeError(422, "response_empty", "Escreva a sua resposta.");
    const now = deps.now();
    const row = await withLockedHold(idHold, async (client, h) => {
      if (String(h.seller_user_id) !== String(sellerUserId)) throw new DisputeError(404, "not_found", "Venda não encontrada.");
      if (h.status !== "DISPUTED" || h.decision) throw new DisputeError(409, "not_open", "Esta contestação não está aberta.");
      if (h.seller_responded_at) throw new DisputeError(409, "already_answered", "Você já respondeu esta contestação.");
      const { rows } = await client.query(
        `UPDATE public.tb_escrow_hold
            SET seller_response = $2, seller_responded_at = $3, updated_at = now()
          WHERE id_hold = $1
          RETURNING *`,
        [idHold, body, now]
      );
      return rows[0];
    });
    await notify({
      recipient_user_id: row.buyer_user_id,
      actor_user_id: sellerUserId,
      type: "escrow_dispute_answered",
      id_hold: idHold,
      payload: {},
    });
    return publicHold(row, { viewer: sellerUserId, now });
  }

  /** Admin decide; a ordem ao gateway sai logo em seguida (e a varredura repete se falhar). */
  async function decide(adminUserId, idHoldRaw, { decision, note } = {}) {
    const idHold = parseId(idHoldRaw);
    const d = String(decision || "").toUpperCase();
    if (d !== "RELEASE" && d !== "REFUND") throw new DisputeError(422, "invalid_decision", "Decisão inválida.");
    if (!adminUserId) throw new DisputeError(403, "forbidden", "Sem permissão.");
    const now = deps.now();
    await withLockedHold(idHold, async (client, h) => {
      if (h.status !== "DISPUTED") throw new DisputeError(409, "not_disputed", "Esta garantia não está em contestação.");
      if (h.decision) throw new DisputeError(409, "already_decided", "Esta contestação já foi decidida.");
      await client.query(
        `UPDATE public.tb_escrow_hold
            SET decision = $2, decision_note = $3, decided_at = $4, resolved_by = $5, updated_at = now()
          WHERE id_hold = $1`,
        [idHold, d, cleanText(note, NOTE_MAX) || null, now, adminUserId]
      );
    });
    log.info("dispute.decided", { id_hold: idHold, decision: d });
    const exec = await deps.guard().executeHold(idHold);
    const hold = await getForAdmin(idHold);
    return { hold, executed: !!exec.done, error: exec.failed ? exec.code : null };
  }

  async function listMine(userId, role) {
    const col = role === "seller" ? "seller_user_id" : "buyer_user_id";
    const { rows } = await deps.pool.query(
      `SELECT * FROM public.tb_escrow_hold WHERE ${col} = $1 ORDER BY created_at DESC LIMIT 100`,
      [userId]
    );
    const now = deps.now();
    return rows.map((h) => publicHold(h, { viewer: userId, now }));
  }

  const ADMIN_SELECT = `
    SELECT h.*, bu.nome AS buyer_name, su.nome AS seller_name
      FROM public.tb_escrow_hold h
      LEFT JOIN public.tb_user bu ON bu.id_user = h.buyer_user_id
      LEFT JOIN public.tb_user su ON su.id_user = h.seller_user_id`;

  async function getForAdmin(idHold) {
    const { rows } = await deps.pool.query(`${ADMIN_SELECT} WHERE h.id_hold = $1`, [idHold]);
    if (!rows[0]) throw new DisputeError(404, "not_found", "Garantia não encontrada.");
    return adminHold(rows[0], deps.now());
  }

  /** Fila do admin: contestações abertas/decididas sem execução e garantias vencidas que não liberaram. */
  async function adminQueue() {
    const now = deps.now();
    const { rows } = await deps.pool.query(
      `${ADMIN_SELECT}
        WHERE h.status = 'DISPUTED' OR (h.status = 'HELD' AND h.attempts > 0)
        ORDER BY (h.alert_expiry_at IS NOT NULL) DESC, h.release_at ASC
        LIMIT 200`
    );
    return rows.map((h) => adminHold(h, now));
  }

  return { openDispute, respond, decide, listMine, adminQueue, getForAdmin };
}

const defaultService = createDisputeService();

module.exports = {
  DisputeError,
  SELLER_RESPONSE_HOURS,
  publicHold,
  createDisputeService,
  openDispute: defaultService.openDispute,
  respond: defaultService.respond,
  decide: defaultService.decide,
  listMine: defaultService.listMine,
  adminQueue: defaultService.adminQueue,
};
