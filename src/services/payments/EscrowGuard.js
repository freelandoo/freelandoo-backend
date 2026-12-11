// src/services/payments/EscrowGuard.js
//
// Trilho de custódia (Projeto A, fatia A5): quem LIBERA e quem EXECUTA a decisão.
//
// O dinheiro de cada venda fica na subconta do vendedor, travado pela garantia do gateway (configurada com
// prazo folgado, 30 dias — sonda S2). Quem decide quando destrava é a plataforma:
//
//   • garantia HELD com `release_at` vencido (dia 8) e sem contestação → `finishEscrow` (o saldo destrava NA
//     CONTA DO VENDEDOR; nada passa pela conta da empresa) e uma linha ESCROW_RELEASE no livro;
//   • garantia DISPUTED com decisão do admin gravada → executa a decisão (RELEASE = `finishEscrow`;
//     REFUND = estorno da cobrança, pela chave da subconta);
//   • contestação sem decisão no D-1 → alerta alto (uma vez); perto do vencimento da garantia NO GATEWAY →
//     alerta crítico (uma vez): se esse prazo passar, o gateway libera sozinho e a contestação perde o objeto.
//
// ⚠️ A ordem ao gateway sai com a linha TRAVADA (FOR UPDATE SKIP LOCKED): duas instâncias do backend não
// liberam a mesma garantia duas vezes. Antes de mandar, LÊ o estado no gateway: se a ordem anterior chegou lá e o
// COMMIT daqui é que falhou, a volta seguinte só fecha a linha, sem repetir a ordem.
// ⚠️ Falha do gateway não derruba nada: a linha ganha uma tentativa e o erro, sai da varredura por 30 minutos e
// aparece na fila do admin (nunca some num log).
// ⚠️ O estorno de verdade (desfazer o pedido do fluxo, livro REFUND) chega pelo aviso PAYMENT_REFUNDED, pela
// mesma cadeia de estorno dos outros pagamentos. Aqui só se pede o estorno e se fecha a garantia.

const { createLogger } = require("../../utils/logger");

const log = createLogger("EscrowGuard");

const ONE_HOUR = 60 * 60 * 1000;
const RETRY_AFTER_MIN = 30;
const EXPIRY_ALERT_DAYS = 3;
const DEFAULT_GATEWAY_DAYS = 30;

class EscrowGuardError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "EscrowGuardError";
    this.code = code;
  }
}

/** O que esta garantia pede agora: 'RELEASE', 'REFUND' ou null. */
function actionFor(hold, now) {
  if (!hold) return null;
  if (hold.status === "HELD" && new Date(hold.release_at).getTime() <= now.getTime()) return "RELEASE";
  if (hold.status === "DISPUTED" && (hold.decision === "RELEASE" || hold.decision === "REFUND")) return hold.decision;
  return null;
}

/**
 * Estado da garantia no gateway → o que fazer.
 *   'finish'  = ativa, mandar a ordem;
 *   'already' = já encerrada por liberação (ordem anterior chegou, ou venceu o prazo no gateway);
 *   'blocked' = qualquer outra coisa (encerrada por estorno, estado desconhecido): não mexe, vai para o admin.
 */
function escrowVerdict(esc) {
  if (!esc) return "missing";
  const status = String(esc.status || "").toUpperCase();
  const reason = String(esc.finishReason || "").toUpperCase();
  if (status === "ACTIVE" && !esc.finishDate) return "finish";
  if (esc.finishDate && !/REFUND|CANCEL|CHARGEBACK/.test(`${status} ${reason}`)) return "already";
  return "blocked";
}

function errCode(err) {
  if (!err) return "unknown";
  return String(err.code || err.statusCode || err.name || "error").slice(0, 60);
}

function errText(err) {
  // Mensagem do gateway é curta e não traz chave (o cliente já higieniza); corta por segurança.
  return `${errCode(err)}: ${String((err && err.message) || "").slice(0, 300)}`;
}

function defaultDeps() {
  return {
    pool: require("../../databases"),
    rail: () => require("../../integrations/payments/index").escrowRail(),
    ledger: () => require("../finance/LedgerService"),
    notify: (n) => require("../NotificationService").notifyEscrowDispute(n),
    alert: (a) => require("../OpsAlertService").send(a),
    now: () => new Date(),
  };
}

function createEscrowGuard(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };

  async function recordRelease(client, h, now) {
    // Savepoint: o livro é a prova contábil, mas a liberação ao vendedor vale mais. Se o livro recusar (rota do
    // fluxo ausente, por exemplo), a garantia fecha do mesmo jeito e o erro fica alto no log.
    await client.query("SAVEPOINT escrow_ledger");
    try {
      const amount = Number(h.amount_cents);
      const fee = Number(h.platform_fee_cents || 0);
      await deps.ledger().record(client, {
        entryKind: "ESCROW_RELEASE",
        flowType: h.flow_type,
        sourceId: String(h.source_id),
        rail: "asaas_escrow",
        providerPaymentId: h.asaas_payment_id,
        occurredAt: now,
        grossCents: amount,
        thirdPartyCents: amount - fee,
        gatewayFeeCents: null,
        sellerDoc: h.seller_doc || null,
        buyerUserId: h.buyer_user_id,
        itemRef: `escrow_hold:${h.id_hold}`,
      });
      await client.query("RELEASE SAVEPOINT escrow_ledger");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT escrow_ledger");
      log.error("ledger.escrow_release_fail", { id_hold: h.id_hold, code: errCode(err) });
    }
  }

  /**
   * Executa o que a garantia pede agora (liberar ou estornar). Idempotente: a linha já fechada, travada por
   * outra instância ou sem nada vencido volta `{ skipped }`.
   */
  async function executeHold(idHold) {
    const now = deps.now();
    const client = await deps.pool.connect();
    let action = null;
    let h = null;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT h.*, sa.asaas_api_key_enc, sa.doc_number AS seller_doc
           FROM public.tb_escrow_hold h
           LEFT JOIN public.tb_seller_account sa ON sa.id_user = h.seller_user_id
          WHERE h.id_hold = $1
          FOR UPDATE OF h SKIP LOCKED`,
        [idHold]
      );
      h = rows[0] || null;
      action = actionFor(h, now);
      if (!action) {
        await client.query("ROLLBACK");
        return { skipped: h ? "nothing_due" : "locked_or_missing", id_hold: idHold };
      }
      if (!h.asaas_api_key_enc) throw new EscrowGuardError("no_seller_account", "Conta de recebimento do vendedor ausente.");
      const keyOpt = { sellerApiKeyEnc: h.asaas_api_key_enc };

      if (action === "RELEASE") {
        const esc = await deps.rail().getEscrow(h.asaas_payment_id, keyOpt);
        const verdict = escrowVerdict(esc);
        // Logo depois do pagamento a garantia pode ainda não existir no gateway (sonda S5): tenta na próxima volta.
        if (verdict === "missing") throw new EscrowGuardError("escrow_not_found", "Garantia ainda não existe no gateway.");
        if (verdict === "blocked") {
          throw new EscrowGuardError(`escrow_state_${String(esc.status || "unknown").toLowerCase()}`,
            `Garantia em estado inesperado no gateway (${esc.status || "?"}${esc.finishReason ? ` / ${esc.finishReason}` : ""}).`);
        }
        if (verdict === "finish") await deps.rail().finishEscrow(esc.id, keyOpt);
        await client.query(
          `UPDATE public.tb_escrow_hold
              SET status = 'RELEASED', asaas_escrow_id = COALESCE(asaas_escrow_id, $2),
                  resolved_at = $3, attempts = attempts + 1, last_attempt_at = $3, last_error = NULL, updated_at = now()
            WHERE id_hold = $1`,
          [h.id_hold, esc.id, now]
        );
        await recordRelease(client, h, now);
      } else {
        const ps = await deps.rail().getPaymentStatus(h.asaas_payment_id, keyOpt);
        if (!ps.refunding) {
          await deps.rail().refund(h.asaas_payment_id, { ...keyOpt, description: "Contestação decidida a favor do comprador" });
        }
        await client.query(
          `UPDATE public.tb_escrow_hold
              SET status = 'REFUNDED', resolved_at = $2, attempts = attempts + 1, last_attempt_at = $2,
                  last_error = NULL, updated_at = now()
            WHERE id_hold = $1`,
          [h.id_hold, now]
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (action && h) {
        await deps.pool
          .query(
            `UPDATE public.tb_escrow_hold
                SET attempts = attempts + 1, last_attempt_at = $2, last_error = $3, updated_at = now()
              WHERE id_hold = $1`,
            [h.id_hold, now, errText(err)]
          )
          .catch((e) => log.error("attempt.stamp_fail", { id_hold: h.id_hold, code: errCode(e) }));
        log.error("execute.fail", { id_hold: h.id_hold, action, code: errCode(err) });
        return { failed: action, id_hold: h.id_hold, code: errCode(err) };
      }
      throw err;
    } finally {
      client.release();
    }

    // Contestação decidida: avisa as duas partes (fora da transação; aviso nunca desfaz dinheiro).
    if (h.decision) {
      for (const who of [h.buyer_user_id, h.seller_user_id]) {
        await Promise.resolve(
          deps.notify({ recipient_user_id: who, type: "escrow_dispute_decided", id_hold: h.id_hold, payload: { outcome: action } })
        ).catch(() => {});
      }
    }
    log.info("execute.done", { id_hold: h.id_hold, action });
    return { done: action, id_hold: h.id_hold };
  }

  /** Alerta à equipe (e-mail/WhatsApp); nunca derruba a varredura. */
  function opsAlert(a) {
    return Promise.resolve()
      .then(() => deps.alert(a))
      .catch((err) => log.error("alert.fail", { id_hold: a.ref, message: err && err.message }));
  }

  /** Avisos de prazo (uma vez cada). */
  async function raiseAlerts(now) {
    const d1 = await deps.pool.query(
      `UPDATE public.tb_escrow_hold
          SET alert_d1_at = $1, updated_at = now()
        WHERE status = 'DISPUTED' AND decision IS NULL AND alert_d1_at IS NULL
          AND release_at - interval '1 day' <= $1
        RETURNING id_hold, release_at`,
      [now]
    );
    for (const r of d1.rows) {
      log.error("ALERTA.contestacao_sem_decisao_d1", { id_hold: r.id_hold, release_at: r.release_at });
      await opsAlert({
        subject: `Contestação sem decisão — garantia ${r.id_hold} vence amanhã`,
        summary: "contestação sem decisão, o prazo da garantia termina amanhã",
        ref: r.id_hold,
        lines: [`Garantia nº ${r.id_hold} está em contestação e ninguém decidiu.`, `Prazo: ${new Date(r.release_at).toISOString()}`, "Decida em /admin/garantias."],
      });
    }

    // Prazo da garantia NO GATEWAY = criação + dias configurados na subconta. Passou disso, o gateway libera sozinho.
    const exp = await deps.pool.query(
      `UPDATE public.tb_escrow_hold h
          SET alert_expiry_at = $1, updated_at = now()
         FROM public.tb_seller_account sa
        WHERE sa.id_user = h.seller_user_id
          AND h.alert_expiry_at IS NULL
          AND (h.status = 'DISPUTED' OR (h.status = 'HELD' AND h.attempts > 0))
          AND h.created_at + make_interval(days => COALESCE(sa.escrow_days_to_expire, $2)) - make_interval(days => $3) <= $1
        RETURNING h.id_hold, h.status`,
      [now, DEFAULT_GATEWAY_DAYS, EXPIRY_ALERT_DAYS]
    );
    for (const r of exp.rows) {
      log.error("CRITICO.garantia_perto_de_vencer_no_gateway", { id_hold: r.id_hold, status: r.status });
      await opsAlert({
        subject: `CRÍTICO — garantia ${r.id_hold} perto de vencer no gateway`,
        summary: "CRÍTICO: a garantia vence no gateway em até 3 dias e o dinheiro será liberado sozinho",
        ref: r.id_hold,
        lines: [`Garantia nº ${r.id_hold} (${r.status}) vence no gateway em até ${EXPIRY_ALERT_DAYS} dias.`, "Depois disso o gateway libera o dinheiro ao vendedor sozinho.", "Resolva em /admin/garantias."],
      });
    }
    return { d1: d1.rowCount, expiry: exp.rowCount };
  }

  /** Uma volta da varredura. */
  async function runDue({ limit = 50 } = {}) {
    const now = deps.now();
    const { rows } = await deps.pool.query(
      `SELECT id_hold FROM public.tb_escrow_hold
        WHERE ((status = 'HELD' AND release_at <= $1) OR (status = 'DISPUTED' AND decision IS NOT NULL))
          AND (last_attempt_at IS NULL OR last_attempt_at <= $1 - make_interval(mins => $2))
        ORDER BY release_at
        LIMIT $3`,
      [now, RETRY_AFTER_MIN, limit]
    );
    const out = { released: 0, refunded: 0, failed: 0, skipped: 0 };
    for (const r of rows) {
      const res = await executeHold(r.id_hold);
      if (res.done === "RELEASE") out.released++;
      else if (res.done === "REFUND") out.refunded++;
      else if (res.failed) out.failed++;
      else out.skipped++;
    }
    out.alerts = await raiseAlerts(now);
    return out;
  }

  /**
   * De hora em hora (a liberação é por dia; uma hora de folga não muda nada para o vendedor). Primeira volta 60 s
   * depois do boot, com o pool e as migrations já de pé.
   */
  function startSweeper() {
    const tick = async () => {
      try {
        const r = await runDue({ limit: 50 });
        if (r.released || r.refunded || r.failed || r.alerts.d1 || r.alerts.expiry) log.info("sweeper.tick", r);
      } catch (err) {
        log.error("sweeper.error", { code: errCode(err) });
      }
    };
    setTimeout(tick, 60 * 1000);
    setInterval(tick, ONE_HOUR);
  }

  return { executeHold, runDue, raiseAlerts, startSweeper };
}

const defaultGuard = createEscrowGuard();

module.exports = {
  EscrowGuardError,
  actionFor,
  escrowVerdict,
  createEscrowGuard,
  executeHold: defaultGuard.executeHold,
  runDue: defaultGuard.runDue,
  startSweeper: defaultGuard.startSweeper,
};
