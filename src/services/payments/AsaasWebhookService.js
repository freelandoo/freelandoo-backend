// src/services/payments/AsaasWebhookService.js
// O webhook do trilho de CUSTÓDIA (subconta do vendedor + garantia).
//
// ─── A MESMA IDEIA DO MERCADO PAGO (mig 236): NADA DE CONFIRMADOR NOVO ──────
//
// Este serviço não entrega produto. Ele acha a NOSSA intenção (tb_payment_intent)
// a partir da cobrança, REIDRATA o objeto "session" que os confirmadores leem e
// chama o MESMO `fulfillCheckoutSession` / `dispatchEvent` do confirmador. Um
// fluxo intermediado entrega igual, cobre quem cobrir.
//
// ─── ⚠️ O ESTADO DA GARANTIA NÃO VEM DESTE WEBHOOK ─────────────────────────
//
// `PAYMENT_SPLIT_DONE` / `PAYMENT_SPLIT_*` dizem que o split foi FEITO, não que o
// dinheiro do vendedor está livre. Marcar "Liberado" por eles liberaria na tela
// um saldo que o gateway ainda segura. Quem diz o estado da garantia é
// `getEscrow` (consulta), e quem libera é o EscrowGuard (`finish`). Aqui só se
// CARIMBA o id da garantia na linha de tb_escrow_hold quando ele já existe.
//
// ─── Eventos tratados ───────────────────────────────────────────────────────
//
//  PAYMENT_RECEIVED                  → pago (Pix: o dinheiro está na subconta)
//  PAYMENT_REFUNDED / _PARTIALLY_…   → estorno
//  PAYMENT_OVERDUE / PAYMENT_DELETED → expira o que ainda não foi pago
//  PAYMENT_CONFIRMED                 → ignorado: só Pix na fase 1 (D8), e em Pix
//                                      o que vale é o RECEIVED. Se cartão entrar
//                                      um dia, a decisão volta para cá.
//  cobrança de ASSINATURA            → `payment.subscription` preenchido: não há intenção por cobrança; quem
//  (payment.subscription)              responde é o dono da assinatura (A13: comunidade paga,
//                                      CommunityMembershipService; A14b: patrocínio de bolsa, VaquinhaService).
//                                      Não sendo de nenhum, segue o caminho de sempre.
//  ACCOUNT_STATUS_*                  → situação do cadastro da conta de recebimento
//                                      (SellerOnboardingService; KYC, fatia A4).
//  todo o resto                      → ignorado com motivo, 2xx (re-entrega
//                                      infinita de evento que não lemos travaria
//                                      a fila dos que importam).

const pool = require("../../databases");
const PaymentIntentStorage = require("../../storages/PaymentIntentStorage");
const StripeWebhookEventStorage = require("../../storages/StripeWebhookEventStorage");
const { EVENT_KIND } = require("../../integrations/payments/contract");
const { createLogger } = require("../../utils/logger");

const log = createLogger("AsaasWebhookService");

const PROVIDER = "asaas";

const EVENT_TO_KIND = Object.freeze({
  PAYMENT_RECEIVED: EVENT_KIND.CHECKOUT_PAID,
  PAYMENT_REFUNDED: EVENT_KIND.REFUNDED,
  PAYMENT_PARTIALLY_REFUNDED: EVENT_KIND.REFUNDED,
  PAYMENT_OVERDUE: EVENT_KIND.CHECKOUT_EXPIRED,
  PAYMENT_DELETED: EVENT_KIND.CHECKOUT_EXPIRED,
});

function kindOfEvent(name) {
  return EVENT_TO_KIND[String(name || "").toUpperCase()] || EVENT_KIND.IGNORED;
}

/** Reais → centavos; `null` quando o campo não veio (Number(null) não é zero aqui). */
function toCents(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/**
 * Chave de dedupe: `(event, payment.id)`.
 *
 * ⚠️ Não o `id` da notificação sozinho: o Asaas re-entrega o MESMO aviso com o
 * mesmo par, e dois eventos diferentes da mesma cobrança (RECEIVED e depois
 * REFUNDED) são legítimos e distintos — a chave composta separa os dois e junta
 * as re-entregas.
 */
function eventKey(body) {
  const name = String((body && body.event) || "unknown").toUpperCase();
  const pid = body && body.payment && body.payment.id ? String(body.payment.id) : null;
  if (pid) return `asaas:${name}:${pid}`;
  if (body && body.id) return `asaas:${name}:evt:${body.id}`;
  return null;
}

/** Fluxos cujo handler sabe receber pagamento depois de a cobrança vencer (entrega ou estorna sozinho). */
const LATE_PAID_FLOWS = new Set([
  "mm_char_sale",
  "profile_product_order",
  "store_cart",
  "booking_deposit",
  "community_listing_order",
  "course_purchase",
  "academy_fee",
  "feed_bau",
  "donation",
]);
/** A12: estes só quando a intenção nasceu no trilho de custódia (o confirmador deles tem os dois caminhos). */
const LATE_PAID_RAIL_ONLY = new Set(["course_purchase", "academy_fee", "feed_bau", "donation"]);

function isLatePaidFlow(payload) {
  if (!payload || !LATE_PAID_FLOWS.has(payload.type)) return false;
  return !LATE_PAID_RAIL_ONLY.has(payload.type) || payload.payment_rail === "asaas_escrow";
}

/** A "Checkout Session" que os confirmadores leem. `id` = o da INTENÇÃO. */
function buildSessionLike(intent, payment) {
  const paymentId = payment && payment.id ? String(payment.id) : null;
  return {
    id: intent.id_payment_intent,
    object: "checkout.session",
    provider: PROVIDER,
    metadata: intent.payload || {},
    client_reference_id: intent.id_user || null,
    payment_intent: paymentId || intent.provider_ref || null,
    amount_total: Number(intent.amount_cents) || toCents(payment && payment.value) || 0,
    currency: String(intent.currency || "BRL").toLowerCase(),
    customer: intent.provider_customer_id || null,
    subscription: null,
    payment_status: "paid",
    mode: "payment",
    asaas_payment: payment || null,
  };
}

/**
 * O "charge" da cadeia de estorno. `amount_refunded` vem do valor estornado
 * de verdade: estorno parcial feito à mão não pode cancelar o pedido inteiro
 * (o `isFullRefund` do confirmador decide).
 */
function buildChargeLike(payment, eventName) {
  const paymentId = payment && payment.id ? String(payment.id) : null;
  const gross = toCents(payment && payment.value);
  let refunded = null;
  if (String(eventName).toUpperCase() === "PAYMENT_PARTIALLY_REFUNDED") {
    const list = Array.isArray(payment && payment.refunds) ? payment.refunds : [];
    const sum = list.reduce((acc, r) => acc + (toCents(r && r.value) || 0), 0);
    refunded = sum > 0 ? sum : null;
  } else {
    refunded = gross;
  }
  return {
    id: paymentId,
    object: "charge",
    provider: PROVIDER,
    payment_intent: paymentId,
    amount: gross,
    // Parcial sem valor conhecido = 0: na dúvida, NÃO cancela o pedido inteiro.
    amount_refunded: refunded === null ? 0 : refunded,
    invoice: null,
    subscription: null,
    asaas_payment: payment || null,
  };
}

/** Pagou menos que a intenção (ou não se sabe quanto)? Devolve o porquê ou null. */
function amountMismatch(intent, payment) {
  const expected = Math.round(Number(intent && intent.amount_cents) || 0);
  if (expected <= 0) return null;
  const paid = toCents(payment && payment.value);
  if (paid === null || paid < expected) return { expected_cents: expected, paid_cents: paid };
  return null;
}

// ─────────────────────────────── Dependências ───────────────────────────────

/** Leitura/escrita de tb_escrow_hold que o webhook precisa. */
const holdsDefault = {
  /** Carimba o id da garantia (só se ainda vazio). */
  async stampEscrowId(conn, paymentId, escrowId) {
    await conn.query(
      `UPDATE public.tb_escrow_hold
          SET asaas_escrow_id = $2, updated_at = now()
        WHERE asaas_payment_id = $1 AND asaas_escrow_id IS NULL`,
      [paymentId, escrowId]
    );
  },
  /** Estorno fecha a garantia que ainda estava aberta. */
  async markRefunded(conn, paymentId) {
    await conn.query(
      `UPDATE public.tb_escrow_hold
          SET status = 'REFUNDED', resolved_at = COALESCE(resolved_at, now()), updated_at = now()
        WHERE asaas_payment_id = $1 AND status IN ('HELD','DISPUTED')`,
      [paymentId]
    );
  },
  /** Chave selada da subconta dona da cobrança (para ler a garantia). */
  async sellerKeyForPayment(conn, paymentId) {
    const { rows } = await conn.query(
      `SELECT sa.asaas_api_key_enc
         FROM public.tb_escrow_hold h
         JOIN public.tb_seller_account sa ON sa.id_user = h.seller_user_id
        WHERE h.asaas_payment_id = $1
        LIMIT 1`,
      [paymentId]
    );
    return rows[0] ? rows[0].asaas_api_key_enc : null;
  },
};

function defaultDeps() {
  return {
    pool,
    intents: PaymentIntentStorage,
    events: StripeWebhookEventStorage,
    // Lazy: o confirmador puxa meio backend; o teste injeta o dele.
    confirmer: () => require("../StripeWebhookService"),
    rail: () => require("../../integrations/payments/index").escrowRail(),
    holds: holdsDefault,
    onboarding: () => require("./SellerOnboardingService"),
    memberships: () => require("../CommunityMembershipService"),
    vaquinhas: () => require("../VaquinhaService"),
  };
}

// ──────────────────────────────── Serviço ───────────────────────────────────

function createAsaasWebhookService(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  // Os dois são GETTERS (função que devolve o módulo): carregados só no uso.
  const confirmer = () => deps.confirmer();
  const rail = () => deps.rail();

  async function findIntent(payment) {
    if (payment && payment.externalReference) {
      const byRef = await deps.intents.getById(deps.pool, String(payment.externalReference)).catch(() => null);
      if (byRef) return byRef;
    }
    if (payment && payment.id) {
      return deps.intents.getByProviderRef(deps.pool, PROVIDER, String(payment.id));
    }
    return null;
  }

  /**
   * Depois de entregar: tenta ler a garantia e carimbar o id dela.
   * ⚠️ Falha aqui NÃO desfaz a entrega nem faz o webhook re-tentar — a garantia
   * pode ainda não existir logo após o pagamento (sonda S5); a varredura do
   * EscrowGuard completa depois.
   */
  async function stampEscrow(paymentId) {
    try {
      const sellerApiKeyEnc = await deps.holds.sellerKeyForPayment(deps.pool, paymentId);
      if (!sellerApiKeyEnc) return null; // fluxo sem garantia (ou hold ainda não gravado)
      const escrow = await rail().getEscrow(paymentId, { sellerApiKeyEnc });
      if (escrow && escrow.id) {
        await deps.holds.stampEscrowId(deps.pool, paymentId, escrow.id);
        return escrow.id;
      }
    } catch (err) {
      log.warn("escrow.stamp_later", { code: (err && (err.code || err.statusCode)) || null });
    }
    return null;
  }

  async function dispatch(body) {
    const name = String((body && body.event) || "").toUpperCase();
    const payment = body && body.payment;
    const kind = kindOfEvent(name);

    // Cadastro da conta de recebimento: não tem cobrança no corpo.
    if (name.startsWith("ACCOUNT_STATUS_")) return deps.onboarding().applyAccountStatusEvent(body);

    if (kind === EVENT_KIND.IGNORED) return { ignored: true, reason: `event_${name || "unknown"}` };
    if (!payment || !payment.id) return { ignored: true, reason: "no_payment" };

    // A13: mensalidade de comunidade (assinatura na subconta do líder). Cada mês é uma cobrança nova da assinatura,
    // sem intenção própria: o serviço da comunidade acha a assinatura e grava o mês (garantia + livro).
    // A14b: patrocínio mensal de bolsa (assinatura na subconta do dono) no mesmo molde.
    if (payment.subscription) {
      const owners = [
        [deps.memberships, "not_community_membership"],
        [deps.vaquinhas, "not_vaquinha_sponsorship"],
      ];
      for (const [owner, notMine] of owners) {
        const sub = await owner().handleAsaasPaymentEvent(name, payment);
        if (sub && sub.ignored && sub.reason === notMine) continue;
        if (kind === EVENT_KIND.CHECKOUT_PAID && sub && sub.ok && !sub.refunded_late) await stampEscrow(String(payment.id));
        return { ...(sub || {}), kind, subscription: true };
      }
    }

    const intent = await findIntent(payment);
    if (!intent) {
      // Cobrança que não passou por aqui (criada à mão no painel, outro produto).
      log.info("intent.not_found", { event: name });
      return { ignored: true, reason: "intent_not_found" };
    }
    if (intent.provider && intent.provider !== PROVIDER) {
      // ⚠️ Prefixo/referência não roteiam provedor: a intenção diz de quem é.
      log.warn("intent.other_provider", { event: name, intent_id: intent.id_payment_intent });
      return { ignored: true, reason: "intent_other_provider" };
    }

    const notYetPaid = intent.status === "created";

    if (kind === EVENT_KIND.CHECKOUT_PAID) {
      if (intent.status === "paid") return { ignored: true, reason: "already_settled" };
      if (!notYetPaid) {
        // Venda de personagem (A6) paga depois de a cobrança vencer: o handler do fluxo decide — entrega se o
        // anúncio ainda é deste pedido, senão ESTORNA na hora.
        // A9: Loja/carrinho também — o fluxo entrega se ainda der (estoque) ou devolve o Pix na hora.
        // A10: sinal do agendamento — confirma se o horário ainda está livre, senão devolve.
        // A11: Vitrine — confirma se o anúncio ainda está no ar, senão devolve.
        // A12: Cursos entregam (não há estoque) se a pessoa ainda não tem o curso; Academia vale se a mensalidade
        // não foi paga por outro pedido — senão devolvem.
        // A14a: Baú — quem recebe foi sorteado na doação; vale (cai no feed dela) ou devolve se ela não pode mais.
        // A14b: doação de vaquinha — vale (é doação), salvo campanha cancelada/dono que não pode mais receber.
        if (intent.status === "expired" && isLatePaidFlow(intent.payload)) {
          const late = await confirmer().fulfillCheckoutSession(buildSessionLike(intent, payment));
          await deps.intents.setStatus(deps.pool, intent.id_payment_intent, "paid");
          if (!(late && late.error)) await stampEscrow(String(payment.id));
          return { ok: true, kind, late: true };
        }
        // ⚠️ Dinheiro na subconta do vendedor e pedido já expirado/cancelado:
        // nada é entregue. O estorno automático do fluxo entra com cada fluxo
        // (A6: venda de personagem, acima); até lá, erro alto para o admin devolver à mão.
        log.error("payment.after_settled", { intent_id: intent.id_payment_intent, intent_status: intent.status });
        return { ignored: true, reason: "paid_after_settled" };
      }
      const mismatch = amountMismatch(intent, payment);
      if (mismatch) {
        log.error("payment.amount_mismatch", { intent_id: intent.id_payment_intent, ...mismatch });
        return { ignored: true, reason: "amount_mismatch" };
      }
      if (intent.provider_ref !== String(payment.id)) {
        await deps.intents.setProviderRef(deps.pool, intent.id_payment_intent, String(payment.id)).catch((err) =>
          log.warn("provider_ref.restamp_fail", { intent_id: intent.id_payment_intent, message: err && err.message })
        );
      }
      await confirmer().fulfillCheckoutSession(buildSessionLike(intent, payment));
      await deps.intents.setStatus(deps.pool, intent.id_payment_intent, "paid");
      const escrowId = await stampEscrow(String(payment.id));
      return { ok: true, kind, escrow_stamped: !!escrowId };
    }

    if (kind === EVENT_KIND.REFUNDED) {
      await confirmer().dispatchEvent({
        id: eventKey(body),
        type: "charge.refunded",
        data: { object: buildChargeLike(payment, name) },
      });
      if (name === "PAYMENT_REFUNDED") {
        await deps.holds.markRefunded(deps.pool, String(payment.id));
        await deps.intents.setStatus(deps.pool, intent.id_payment_intent, "refunded");
      }
      return { ok: true, kind, partial: name !== "PAYMENT_REFUNDED" };
    }

    // CHECKOUT_EXPIRED: só o que ainda não foi pago. Vencido chegando depois de
    // pago (fora de ordem) não cancela pedido entregue.
    if (!notYetPaid) return { ignored: true, reason: "already_settled" };
    await confirmer().expireCheckoutSession(buildSessionLike(intent, payment), `asaas.${name.toLowerCase()}`);
    await deps.intents.setStatus(deps.pool, intent.id_payment_intent, "expired");
    return { ok: true, kind };
  }

  /** At-least-once: reivindica, despacha, e só vira 'done' sem erro. */
  async function processEvent(body) {
    const key = eventKey(body);
    if (!key) return { ignored: true, reason: "no_event_key" };

    const { duplicate } = await deps.events.claim(deps.pool, {
      event_id: key,
      event_type: String((body && body.event) || "unknown"),
      payload: body,
      provider: PROVIDER,
    });
    if (duplicate) {
      log.info("duplicate.skip", { event_id: key });
      return { duplicate: true };
    }
    try {
      const result = await dispatch(body);
      await deps.events.markDone(deps.pool, key);
      return result;
    } catch (err) {
      await deps.events.markFailed(deps.pool, key, err && err.message);
      throw err;
    }
  }

  return { processEvent, dispatch };
}

const defaultService = createAsaasWebhookService();

module.exports = {
  PROVIDER,
  EVENT_TO_KIND,
  kindOfEvent,
  eventKey,
  buildSessionLike,
  buildChargeLike,
  amountMismatch,
  isLatePaidFlow,
  createAsaasWebhookService,
  processEvent: (body) => defaultService.processEvent(body),
};
