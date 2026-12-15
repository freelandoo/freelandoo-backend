// src/services/CommunityMembershipService.js
// Mensalidade de comunidade PRIVADA: assinatura Stripe mensal por membro.
// Cada fatura paga (invoice.paid) credita o líder (holdback 8 dias, espelha
// tb_vaquinha_payout) menos a taxa da plataforma (community_settings).
//
// Fluxo: checkout (linha pending) → checkout.session.completed ativa a
// assinatura E adiciona o membro → invoice.paid registra o pagamento mensal
// (idempotente por invoice id) → customer.subscription.deleted remove o membro
// (se a comunidade ainda for privada). Tolerante à ordem dos eventos: se o
// invoice.paid chegar antes do completed, resolvemos a linha pela metadata da
// subscription (id_sub) e ativamos por ali mesmo.
//
// ─── Trilho de custódia (Projeto A, fatia A13, mig 710) ─────────────────────
// Com a rota `community_membership` em `asaas_escrow`, a mensalidade NOVA é uma assinatura mensal por Pix emitida
// NA SUBCONTA do líder (split = a taxa da plataforma, travada na assinatura). Cada mês pago = garantia por cobrança
// (tb_escrow_hold, liberada pelo EscrowGuard) + livro SALE; nunca saldo com holdback. O Pix não debita sozinho:
// todo mês a pessoa paga a cobrança nova (aviso `community_membership_due` + "Pagar mensalidade" na comunidade).
//   • o webhook chega como PAYMENT_* com `payment.subscription` (os avisos SUBSCRIPTION_* ficam numa aba separada
//     do painel do Asaas e o webhook das subcontas não os assina — nada aqui depende deles);
//   • cancelar = DELETE da assinatura NA HORA (o Asaas não tem "fim do ciclo"); o mês já pago a plataforma guarda
//     (`access_until`) e a varredura tira o membro quando ele acaba;
//   • mês vencido e não pago depois da carência = assinatura encerrada e membro fora (o que o Stripe fazia sozinho);
//   • estorno total de um mês = a relação acabou: assinatura encerrada, membro fora (comunidade ainda privada);
//   • Pix pago de assinatura já encerrada (cobrança que escapou do DELETE) = devolvido na hora pela subconta.
// A linha diz o trilho (`payment_rail`); renovar, cancelar e estornar nunca leem a rota.
const pool = require("../databases");
const CommunityStorage = require("../storages/CommunityStorage");
const PaymentGateway = require("../integrations/payments");
const SubscriptionEndService = require("./SubscriptionEndService");
const PlanService = require("./PlanService");
const { BUSINESS_GATES } = require("../utils/businessPlan");
const StoreEscrow = require("./payments/StoreEscrowService");
const { createLogger, runWithLogs } = require("../utils/logger");
const { leaderOnly } = require("../utils/schedulerLeader");

const log = createLogger("CommunityMembershipService");
const HOLDBACK_DAYS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
const FLOW = "community_membership";
/** Dias depois do vencimento antes de encerrar a assinatura de quem não pagou o mês. */
const GRACE_DAYS = 5;
/** Quantos dias antes do vencimento a pessoa recebe o aviso para pagar o Pix do mês. */
const REMIND_DAYS = 3;
const LIVE = ["pending", "active", "past_due"];

/** Reais → centavos; `null` quando o campo não veio. */
function toCents(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** Fim do mês pago por uma cobrança que vence em `dueDate` (AAAA-MM-DD): mesmo dia do mês seguinte, 23:59 BRT. */
function periodEndFrom(dueDate, fallbackNow) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dueDate || ""));
  if (!m) return new Date(fallbackNow.getTime() + 30 * DAY_MS);
  let y = Number(m[1]);
  let mo = Number(m[2]) + 1;
  if (mo > 12) { mo = 1; y += 1; }
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const d = Math.min(Number(m[3]), last);
  const pad = (n) => String(n).padStart(2, "0");
  return new Date(`${y}-${pad(mo)}-${pad(d)}T23:59:59-03:00`);
}

class CommunityMembershipService {
  // ─── Checkout (entrada paga em comunidade privada) ─────────────────────────
  static async createCheckout(user, params, body = {}) {
    return runWithLogs(
      log,
      "createCheckout",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };

        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };
        if (community.privacy !== "private" || !Number(community.monthly_cents)) {
          return { error: "Esta comunidade não exige mensalidade.", statusCode: 400 };
        }

        const existing = await CommunityStorage.getMembership(pool, params.id_profile, id_user);
        if (existing) return { error: "Você já é membro desta comunidade.", statusCode: 409 };

        // Mesmo gate do join gratuito (mig 234): o negócio do líder sem Plano
        // Negócio não recebe membro — nem pagante. Sem isto a porta paga
        // seria a porta dos fundos da porta grátis.
        if (community.kind === "common") {
          const gates = await PlanService.businessGates(community.id_leader_user);
          if (!gates.members_enabled) {
            return await PlanService.planRefusal(
              BUSINESS_GATES.members,
              "Este negócio ainda não aceita membros."
            );
          }
        }

        // Mesmos requisitos do join gratuito: perfil + teto de participação.
        const sub = await CommunityStorage.getHighestSubprofile(pool, id_user);
        if (!sub.has_subprofile) {
          return { error: "Você precisa de pelo menos um perfil para entrar." };
        }
        const ent = await CommunityStorage.getEntitlement(pool, id_user);
        const memberships = await CommunityStorage.countMemberships(pool, id_user);
        if (memberships >= ent.member_cap) {
          return {
            error: "Limite de participação atingido. Compre um ingresso para entrar em mais comunidades.",
            member_cap: ent.member_cap,
            memberships,
          };
        }

        const live = await CommunityStorage.getLiveMemberSub(pool, params.id_profile, id_user);
        if (live && live.status !== "pending") {
          return { error: "Você já tem uma assinatura desta comunidade.", statusCode: 409 };
        }

        const monthly_cents = Number(community.monthly_cents);

        // A13: rota no trilho de custódia = assinatura na subconta do líder.
        const escrowState = await StoreEscrow.checkoutState({
          flow: FLOW,
          sellerUserId: community.id_leader_user,
          amountCents: monthly_cents,
        });
        if (escrowState.rail === StoreEscrow.RAIL) {
          return CommunityMembershipService._escrowCheckout({ user, community, live, body, state: escrowState, monthly_cents });
        }
        // Voltou ao trilho antigo com um Pix abandonado do novo: a assinatura de lá não fica gerando cobrança.
        if (live && live.payment_rail === StoreEscrow.RAIL) {
          await CommunityMembershipService._dropAsaasSubscription(live);
          await CommunityStorage.resetMemberSubToLegacy(pool, live.id_sub);
        }

        // Reusa a linha pending (checkout abandonado) ou cria uma nova.
        const subRow =
          live ||
          (await CommunityStorage.createPendingMemberSub(pool, {
            id_community_profile: params.id_profile,
            id_user,
            monthly_cents,
          }));

        const frontend = String(process.env.FRONTEND_URL || "https://freelandoo.com").replace(/\/$/, "");
        const session = await PaymentGateway.createCheckout({
          amount_cents: monthly_cents,
          currency: "BRL",
          productName: `Mensalidade — ${community.display_name}`,
          customerEmail: user?.email || undefined,
          clientReferenceId: id_user,
          successUrl: `${frontend}/comunidades/${params.id_profile}?assinatura=sucesso&session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: `${frontend}/comunidades/${params.id_profile}?assinatura=cancelada`,
          metadata: {
            type: "community_membership",
            id_sub: String(subRow.id_sub),
            id_community_profile: String(params.id_profile),
            id_user: String(id_user),
          },
        });

        await CommunityStorage.setMemberSubSession(pool, subRow.id_sub, session.id);
        return { checkout_url: session.url, session_id: session.id };
      }
    );
  }

  // ─── Webhook: checkout.session.completed ────────────────────────────────────
  // Ativa a assinatura e adiciona o membro. Idempotente (status guard + addMember
  // com ON CONFLICT DO NOTHING).
  static async confirmStripeSession(session) {
    const meta = session?.metadata || {};
    if (meta.type !== "community_membership") return { ignored: true };

    const subscriptionId =
      typeof session.subscription === "string" ? session.subscription : session.subscription?.id || null;
    const customerId =
      typeof session.customer === "string" ? session.customer : session.customer?.id || null;

    let row = await CommunityStorage.getMemberSubBySession(pool, session.id);
    if (!row && meta.id_sub) row = await CommunityStorage.getMemberSubById(pool, meta.id_sub);
    if (!row) return { error: "Assinatura de comunidade não encontrada" };

    await CommunityStorage.activateMemberSub(pool, row.id_sub, {
      stripe_subscription_id: subscriptionId,
      stripe_customer_id: customerId,
    });
    await CommunityStorage.addMember(pool, row.id_community_profile, row.id_user, "member");
    log.info("membership.activated", { id_sub: row.id_sub, subscription: subscriptionId });
    return { ok: true, already: row.status === "active" };
  }

  // ─── Webhook: invoice.paid ──────────────────────────────────────────────────
  // Registra o pagamento mensal (idempotente por invoice id) e credita o líder.
  // Retorna { ignored: true } quando a subscription não é de comunidade.
  static async handleInvoicePaid(invoice, subscriptionId) {
    let row = await CommunityStorage.getMemberSubBySubscriptionId(pool, subscriptionId);
    if (!row) return { ignored: true };
    return this._recordInvoice(invoice, subscriptionId, row);
  }

  // Fallback pela metadata da subscription (invoice.paid antes do completed).
  static async handleInvoicePaidByMetadata(invoice, subscription) {
    const meta = subscription?.metadata || {};
    if (meta.type !== "community_membership" || !meta.id_sub) return { ignored: true };
    const row = await CommunityStorage.getMemberSubById(pool, meta.id_sub);
    if (!row) return { error: "Assinatura de comunidade não encontrada" };
    // Ativa por aqui mesmo (o completed pode ainda não ter chegado).
    await CommunityStorage.activateMemberSub(pool, row.id_sub, {
      stripe_subscription_id: subscription.id,
      stripe_customer_id:
        typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id || null,
    });
    await CommunityStorage.addMember(pool, row.id_community_profile, row.id_user, "member");
    return this._recordInvoice(invoice, subscription.id, row);
  }

  static async _recordInvoice(invoice, subscriptionId, row) {
    const gross = Number(invoice.amount_paid) || 0;
    if (gross <= 0) return { ok: true, zero: true };

    const community = await CommunityStorage.getById(pool, row.id_community_profile);
    if (!community) return { error: "Comunidade não encontrada" };

    const settings = await CommunityStorage.getSettings(pool);
    const feePercent = Number(settings.platform_fee_percent) || 0;
    const fee = Math.round((gross * feePercent) / 100);

    const paymentIntentId =
      typeof invoice.payment_intent === "string" ? invoice.payment_intent : invoice.payment_intent?.id || null;
    const chargeId = typeof invoice.charge === "string" ? invoice.charge : invoice.charge?.id || null;

    const inserted = await CommunityStorage.insertMemberPayment(pool, {
      id_sub: row.id_sub,
      id_community_profile: row.id_community_profile,
      id_owner_user: community.id_leader_user,
      gross_cents: gross,
      platform_fee_cents: fee,
      net_cents: Math.max(0, gross - fee),
      stripe_invoice_id: invoice.id,
      stripe_payment_intent_id: paymentIntentId,
      stripe_charge_id: chargeId,
      available_at: new Date(Date.now() + HOLDBACK_DAYS * DAY_MS),
    });
    if (!inserted) return { ok: true, already: true };

    // Renovação em dia → garante status active (pode vir de past_due).
    await CommunityStorage.markMemberSubStatusBySubscriptionId(pool, subscriptionId, "active");
    log.info("membership.invoice_paid", { id_sub: row.id_sub, invoice: invoice.id, gross });
    return { ok: true };
  }

  // ─── Webhook: invoice.payment_failed ────────────────────────────────────────
  static async handleInvoiceFailed(subscriptionId) {
    const row = await CommunityStorage.getMemberSubBySubscriptionId(pool, subscriptionId);
    if (!row) return { ignored: true };
    await CommunityStorage.markMemberSubStatusBySubscriptionId(pool, subscriptionId, "past_due");
    return { ok: true };
  }

  // ─── Webhook: customer.subscription.deleted ─────────────────────────────────
  // Assinatura morreu (cancelada pelo membro, inadimplência…). Remove o membro
  // SÓ se a assinatura ainda estava "viva" e a comunidade segue privada — quando
  // o líder torna a comunidade pública nós cancelamos as assinaturas localmente
  // primeiro, e aí os membros ficam (viraram membros gratuitos).
  static async handleSubscriptionDeleted(subscription) {
    const row = await CommunityStorage.getMemberSubBySubscriptionId(pool, subscription.id);
    if (!row) return { ignored: true };

    const wasLive = ["active", "past_due", "pending"].includes(row.status);
    await CommunityStorage.markMemberSubCanceled(pool, row.id_sub);
    if (!wasLive) return { ok: true, already: true };

    const community = await CommunityStorage.getById(pool, row.id_community_profile);
    if (community && community.privacy === "private") {
      const membership = await CommunityStorage.getMembership(pool, row.id_community_profile, row.id_user);
      if (membership && membership.role === "member") {
        await CommunityStorage.removeMember(pool, row.id_community_profile, row.id_user);
        log.info("membership.removed_on_cancel", { id_sub: row.id_sub, id_user: row.id_user });
      }
    }
    return { ok: true };
  }

  // ─── Webhook: charge.refunded ───────────────────────────────────────────────
  // Estorno de uma fatura mensal → reverte o crédito do líder.
  static async handleChargeRefunded(charge) {
    return runWithLogs(log, "handleChargeRefunded", () => ({ charge: charge?.id }), async () => {
      const paymentIntentId =
        typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id || null;
      const payment = await CommunityStorage.getMemberPaymentByCharge(pool, {
        chargeId: charge.id,
        paymentIntentId,
      });
      if (!payment) return null; // não é uma mensalidade nossa
      await CommunityStorage.revertMemberPayment(pool, payment.id_payment);
      return { reverted: true };
    });
  }

  // ─── Webhook: checkout.session.expired / async_payment_failed ──────────────
  static async expireBySession(sessionId) {
    return CommunityStorage.markMemberSubExpiredBySession(pool, sessionId);
  }

  // ─── Saída / cancelamento ───────────────────────────────────────────────────
  // Cancela a assinatura Stripe do membro (imediato). Usado pelo leave() e pela
  // troca privado→público (aí em modo period-end, sem tirar o membro).
  static async cancelForUser(id_community_profile, id_user) {
    const row = await CommunityStorage.getLiveMemberSub(pool, id_community_profile, id_user);
    if (!row) {
      // Cancelada no fim do ciclo e saindo antes: a varredura não tem mais ninguém a tirar.
      const ending = await CommunityStorage.getViewerEscrowMemberSub(pool, id_community_profile, id_user);
      if (ending) await CommunityStorage.markMemberSubAccessEnded(pool, ending.id_sub);
      return { none: true };
    }
    if (row.payment_rail === StoreEscrow.RAIL) {
      // Saiu (o leave() tira o membro): para de cobrar na hora.
      await CommunityMembershipService._dropAsaasSubscription(row);
      await CommunityStorage.endEscrowMemberSub(pool, row.id_sub, { ended: true });
      return { ok: true };
    }
    if (row.stripe_subscription_id) {
      try {
        await PaymentGateway.cancelSubscription(row.stripe_subscription_id, { immediate: true });
      } catch (err) {
        log.warn("cancelForUser.stripe_fail", { id_sub: row.id_sub, message: err.message });
      }
    }
    await CommunityStorage.markMemberSubCanceled(pool, row.id_sub);
    return { ok: true };
  }

  // Privado→público: para de cobrar todo mundo no fim do ciclo já pago, mas
  // mantém as memberships (comunidade virou gratuita).
  static async releaseAllSubscriptions(id_community_profile) {
    const rows = await CommunityStorage.listLiveMemberSubs(pool, id_community_profile);
    for (const row of rows) {
      if (row.payment_rail === StoreEscrow.RAIL) {
        // A comunidade virou gratuita: para de cobrar e o membro fica (sem data para a varredura tirar).
        await CommunityMembershipService._dropAsaasSubscription(row);
        await CommunityStorage.endEscrowMemberSub(pool, row.id_sub, { ended: true });
        continue;
      }
      if (row.stripe_subscription_id) {
        try {
          // ⚠️ PELO SubscriptionEndService, não pelo gateway direto: fora do
          // Stripe não existe `cancel_at_period_end`, e a chamada crua cortaria
          // NA HORA o mês que o membro já pagou. Aqui isso é pior que no
          // cancelamento normal — quem pediu para sair foi o LÍDER, então o
          // membro perderia acesso pago sem ter feito nada.
          await SubscriptionEndService.cancelAtPeriodEnd({
            subscriptionId: row.stripe_subscription_id,
            id_user: row.id_user || null,
            reason: "comunidade virou gratuita",
          });
        } catch (err) {
          log.warn("releaseAll.stripe_fail", { id_sub: row.id_sub, message: err.message });
        }
      }
      await CommunityStorage.markMemberSubCanceled(pool, row.id_sub);
    }
    return { count: rows.length };
  }

  // ═══ Trilho de custódia (A13) ═══════════════════════════════════════════════

  /** Conta de recebimento de quem tem a assinatura (o líder de quando ela nasceu). */
  static async _sellerOf(row) {
    const SellerOnboardingService = require("./payments/SellerOnboardingService");
    return SellerOnboardingService.receivingAccount(pool, row.seller_user_id);
  }

  /** Apaga a assinatura no Asaas (para de gerar cobrança). Falha = log alto; nunca derruba quem chamou. */
  static async _dropAsaasSubscription(row, seller = null) {
    if (!row || !row.asaas_subscription_id) return false;
    try {
      const acc = seller || (await CommunityMembershipService._sellerOf(row));
      if (!acc) throw Object.assign(new Error("subconta indisponível"), { code: "seller_receiving" });
      await StoreEscrow.rail().cancelSubscription(row.asaas_subscription_id, { sellerApiKeyEnc: acc.apiKeyEnc });
      return true;
    } catch (err) {
      log.error("escrow.subscription_cancel_fail", { id_sub: row.id_sub, code: (err && (err.code || err.statusCode)) || null });
      return false;
    }
  }

  static async _escrowCheckout({ user, community, live, body, state, monthly_cents }) {
    if (!state.available) {
      const err = StoreEscrow.unavailableError(state);
      if (state.reason === "seller_receiving") {
        err.error = "O líder desta comunidade ainda não configurou os recebimentos pela plataforma. Fale com ele para entrar.";
      } else if (state.reason === "min") {
        err.error = `A mensalidade desta comunidade está abaixo do mínimo para pagamento pela plataforma (R$ ${(state.minCents / 100).toFixed(2).replace(".", ",")}). Fale com o líder.`;
      }
      return err;
    }
    const buyerRes = await pool.query(`SELECT * FROM public.tb_user WHERE id_user = $1 LIMIT 1`, [user.id_user]);
    const buyer = buyerRes.rows[0];
    if (!buyer) return { error: "Conta não encontrada", statusCode: 404 };
    const document = StoreEscrow.cleanDocument(body && body.buyer_document) || StoreEscrow.cleanDocument(buyer.cpf);
    if (!document) return StoreEscrow.buyerDocumentError();

    const settings = await CommunityStorage.getSettings(pool);
    const feePercent = Number(settings.platform_fee_percent) || 0;
    const platform_fee_cents = Math.round((monthly_cents * feePercent) / 100);
    if (platform_fee_cents >= monthly_cents) {
      log.error("escrow.fee_too_high", { fee_percent: feePercent });
      return { error: "Mensalidade indisponível no momento.", statusCode: 409 };
    }

    // Pix abandonado do mesmo trilho: a assinatura velha sai antes de nascer a nova.
    if (live && live.asaas_subscription_id) await CommunityMembershipService._dropAsaasSubscription(live, state.seller);
    const subRow =
      live ||
      (await CommunityStorage.createPendingMemberSub(pool, {
        id_community_profile: community.id_profile,
        id_user: user.id_user,
        monthly_cents,
      }));

    const now = StoreEscrow.now();
    let created;
    try {
      created = await StoreEscrow.rail().createSubscription({
        sellerApiKeyEnc: state.seller.apiKeyEnc,
        amountCents: monthly_cents,
        platformFeeCents: platform_fee_cents,
        customer: {
          name: String(buyer.nome || buyer.username || "Membro").trim().slice(0, 120),
          ...(buyer.email ? { email: buyer.email } : {}),
          cpfCnpj: document,
        },
        externalReference: `cms_${subRow.id_sub}`,
        nextDueDate: StoreEscrow.brDate(now),
        description: `Mensalidade - ${community.display_name || "comunidade"}`.slice(0, 200),
      });
    } catch (err) {
      log.error("escrow.subscription_fail", { id_sub: subRow.id_sub, code: (err && (err.code || err.statusCode)) || null });
      if (err && err.code === "invalid_document") return StoreEscrow.buyerDocumentError();
      return { error: "Não foi possível gerar o Pix. Tente de novo.", statusCode: 502 };
    }
    await CommunityStorage.setMemberSubEscrow(pool, subRow.id_sub, {
      asaas_subscription_id: created.id,
      seller_user_id: community.id_leader_user,
      platform_fee_cents,
      monthly_cents,
    });
    const bill = await CommunityMembershipService._openBill(created.id, state.seller);
    return {
      checkout_url: bill ? bill.pay_url : null,
      session_id: `cms_${subRow.id_sub}`,
      pix: bill ? bill.pix : null,
      due_date: bill ? bill.due_date : StoreEscrow.brDate(now),
      rail: StoreEscrow.RAIL,
    };
  }

  /** A cobrança em aberto (a mais antiga pendente/vencida) da assinatura, com o QR. `null` = nada a pagar. */
  static async _openBill(asaasSubscriptionId, seller) {
    try {
      const list = await StoreEscrow.rail().listSubscriptionPayments(asaasSubscriptionId, { sellerApiKeyEnc: seller.apiKeyEnc });
      const open = list
        .filter((p) => p.status === "PENDING" || p.status === "OVERDUE")
        .sort((a, b) => String(a.dueDate || "").localeCompare(String(b.dueDate || "")))[0];
      if (!open) return null;
      let pix = null;
      try {
        pix = await StoreEscrow.rail().getPixQrCode(open.id, { sellerApiKeyEnc: seller.apiKeyEnc });
      } catch (err) {
        log.warn("escrow.pix_qr_missing", { code: (err && (err.code || err.statusCode)) || null });
      }
      return {
        id: open.id,
        due_date: open.dueDate,
        amount_cents: open.amountCents,
        overdue: open.status === "OVERDUE",
        pay_url: open.invoiceUrl,
        pix: pix ? { payload: pix.payload, encodedImage: pix.encodedImage } : null,
      };
    } catch (err) {
      log.warn("escrow.open_bill_fail", { code: (err && (err.code || err.statusCode)) || null });
      return null;
    }
  }

  /** GET /:id/membership/bill — o Pix do mês de quem é membro pagante no trilho novo. */
  static async getBill(user, params) {
    return runWithLogs(log, "getBill", () => ({ id_user: user?.id_user, id_profile: params?.id_profile }), async () => {
      const id_user = user?.id_user;
      if (!id_user) return { error: "Usuário não autenticado" };
      const row = await CommunityStorage.getViewerEscrowMemberSub(pool, params.id_profile, id_user);
      if (!row) return { subscription: null, bill: null };
      const full = await CommunityStorage.getMemberSubById(pool, row.id_sub);
      const subscription = {
        status: full.status,
        monthly_cents: Number(full.monthly_cents),
        paid_until: full.paid_until,
        access_until: full.status === "canceled" ? full.access_until : null,
      };
      if (full.status === "canceled" || !full.asaas_subscription_id) return { subscription, bill: null };
      const seller = await CommunityMembershipService._sellerOf(full);
      if (!seller) return { subscription, bill: null };
      return { subscription, bill: await CommunityMembershipService._openBill(full.asaas_subscription_id, seller) };
    });
  }

  /**
   * POST /:id/membership/cancel — "cancelar a mensalidade": para de cobrar AGORA e o acesso vale até o fim do mês
   * já pago (a varredura tira depois). Ainda sem nenhum mês pago = acaba na hora. Só no trilho novo (no antigo,
   * sair da comunidade cancela, como sempre).
   */
  static async cancelAtPeriodEnd(user, params) {
    return runWithLogs(log, "cancelAtPeriodEnd", () => ({ id_user: user?.id_user, id_profile: params?.id_profile }), async () => {
      const id_user = user?.id_user;
      if (!id_user) return { error: "Usuário não autenticado" };
      const row = await CommunityStorage.getLiveMemberSub(pool, params.id_profile, id_user);
      if (!row) return { error: "Você não tem mensalidade ativa nesta comunidade.", statusCode: 404 };
      if (row.payment_rail !== StoreEscrow.RAIL) {
        return { error: "Para parar de pagar esta mensalidade, saia da comunidade.", statusCode: 409, code: "legacy_rail" };
      }
      await CommunityMembershipService._dropAsaasSubscription(row);
      const now = StoreEscrow.now();
      const paidUntil = row.paid_until ? new Date(row.paid_until) : null;
      if (row.status === "pending" || !paidUntil || paidUntil <= now) {
        await CommunityStorage.endEscrowMemberSub(pool, row.id_sub, { ended: true });
        if (row.status !== "pending") await CommunityMembershipService._removeIfPaidMember(row);
        return { ok: true, access_until: null };
      }
      await CommunityStorage.endEscrowMemberSub(pool, row.id_sub, { access_until: paidUntil });
      log.info("escrow.cancel_at_period_end", { id_sub: row.id_sub });
      return { ok: true, access_until: paidUntil };
    });
  }

  /** Tira o membro pagante (só se a comunidade segue privada e ele é membro comum — igual ao legado). */
  static async _removeIfPaidMember(row, conn = pool) {
    const community = await CommunityStorage.getById(conn, row.id_community_profile);
    if (!community || community.privacy !== "private") return false;
    const membership = await CommunityStorage.getMembership(conn, row.id_community_profile, row.id_user);
    if (!membership || membership.role !== "member") return false;
    await CommunityStorage.removeMember(conn, row.id_community_profile, row.id_user);
    log.info("membership.removed", { id_sub: row.id_sub, rail: StoreEscrow.RAIL });
    return true;
  }

  /**
   * Webhook do Asaas: cobrança de ASSINATURA (`payment.subscription`). `{ ignored: true }` quando não é de
   * comunidade (outro produto segue o caminho de sempre do webhook).
   */
  static async handleAsaasPaymentEvent(eventName, payment) {
    const name = String(eventName || "").toUpperCase();
    const subId = payment && payment.subscription ? String(payment.subscription) : null;
    let row = subId ? await CommunityStorage.getMemberSubByAsaasSubscription(pool, subId) : null;
    if (!row) {
      const ref = /^cms_(\d+)$/.exec(String((payment && payment.externalReference) || ""));
      if (ref) {
        const byRef = await CommunityStorage.getMemberSubById(pool, ref[1]);
        if (byRef && (!subId || byRef.asaas_subscription_id === subId)) row = byRef;
      }
    }
    if (!row || row.payment_rail !== StoreEscrow.RAIL) return { ignored: true, reason: "not_community_membership" };

    if (name === "PAYMENT_RECEIVED") return CommunityMembershipService._escrowPaid(row, payment);
    if (name === "PAYMENT_REFUNDED") return CommunityMembershipService._escrowRefunded(row, payment);
    if (name === "PAYMENT_PARTIALLY_REFUNDED") {
      // Parcial não desfaz o mês (como nos outros fluxos): fica para o admin.
      log.warn("escrow.partial_refund", { id_sub: row.id_sub });
      return { ok: true, partial: true };
    }
    if (name === "PAYMENT_OVERDUE") return CommunityMembershipService._escrowOverdue(row);
    return { ok: true, ignored_event: name };
  }

  static async _escrowPaid(row, payment) {
    const paymentId = String(payment.id);
    const paid = toCents(payment.value);
    if (paid === null || paid < Number(row.monthly_cents)) {
      log.error("escrow.amount_mismatch", { id_sub: row.id_sub, expected_cents: Number(row.monthly_cents), paid_cents: paid });
      return { ignored: true, reason: "amount_mismatch" };
    }
    const already = await CommunityStorage.getMemberPaymentByAsaasId(pool, paymentId);
    if (already) return { ok: true, already: true };

    // Assinatura já encerrada (cobrança que escapou do DELETE) ou comunidade que não cobra mais: devolve na hora.
    const community = await CommunityStorage.getById(pool, row.id_community_profile);
    const settled = !LIVE.includes(row.status);
    if (settled || !community || community.privacy !== "private") {
      const sent = await StoreEscrow.refundPayment({
        sellerUserId: row.seller_user_id,
        paymentId,
        description: "Mensalidade de comunidade já encerrada",
        why: settled ? "community_membership_settled" : "community_not_private",
      });
      if (!settled) {
        await CommunityMembershipService._dropAsaasSubscription(row);
        await CommunityStorage.endEscrowMemberSub(pool, row.id_sub, { ended: true });
      }
      return { ok: true, refunded_late: true, refund_sent: sent };
    }

    const fee = Math.max(0, Number(row.platform_fee_cents) || 0);
    const now = StoreEscrow.now();
    const paidUntil = periodEndFrom(payment.dueDate, now);
    const client = await pool.connect();
    let inserted = null;
    let releaseAt = null;
    try {
      await client.query("BEGIN");
      inserted = await CommunityStorage.insertEscrowMemberPayment(client, {
        id_sub: row.id_sub,
        id_community_profile: row.id_community_profile,
        id_owner_user: row.seller_user_id,
        gross_cents: paid,
        platform_fee_cents: fee,
        net_cents: Math.max(0, paid - fee),
        asaas_payment_id: paymentId,
        available_at: new Date(now.getTime() + HOLDBACK_DAYS * DAY_MS),
      });
      if (inserted) {
        ({ releaseAt } = await StoreEscrow.recordSale(client, {
          flow: FLOW,
          sourceId: paymentId,
          sellerUserId: row.seller_user_id,
          buyerUserId: row.id_user,
          paymentId,
          grossCents: paid,
          platformFeeCents: fee,
          itemRef: `community:${row.id_community_profile}`,
        }));
        await client.query(
          `UPDATE public.tb_community_member_payment SET available_at = $2 WHERE id_payment = $1`,
          [inserted.id_payment, releaseAt]
        );
        await CommunityStorage.activateEscrowMemberSub(client, row.id_sub, paidUntil);
        await CommunityStorage.addMember(client, row.id_community_profile, row.id_user, "member");
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    if (!inserted) return { ok: true, already: true };
    log.info("membership.escrow_paid", { id_sub: row.id_sub, renewal: row.status !== "pending" });
    return { ok: true, renewal: row.status !== "pending", paid_until: paidUntil, release_at: releaseAt };
  }

  static async _escrowRefunded(row, payment) {
    const paymentId = String(payment.id);
    const client = await pool.connect();
    let reverted = null;
    try {
      await client.query("BEGIN");
      const pay = await CommunityStorage.getMemberPaymentByAsaasId(client, paymentId);
      if (pay) reverted = await CommunityStorage.revertMemberPayment(client, pay.id_payment);
      if (reverted) {
        await StoreEscrow.reverseSale(client, {
          flow: FLOW,
          sourceId: paymentId,
          refundCents: toCents(payment.value) ?? Number(reverted.gross_cents),
        });
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    // Devolução que nós mesmos mandamos (Pix de assinatura encerrada) ou reentrega: nada mais a fazer.
    if (!reverted) return { ok: true, already: true };

    // Devolveu o mês: a relação acabou.
    const fresh = await CommunityStorage.getMemberSubById(pool, row.id_sub);
    if (fresh && LIVE.includes(fresh.status)) {
      await CommunityMembershipService._dropAsaasSubscription(fresh);
      await CommunityStorage.endEscrowMemberSub(pool, fresh.id_sub, { ended: true });
      await CommunityMembershipService._removeIfPaidMember(fresh);
    } else if (fresh && fresh.status === "canceled" && !fresh.access_ended_at) {
      await CommunityStorage.markMemberSubAccessEnded(pool, fresh.id_sub);
      await CommunityMembershipService._removeIfPaidMember(fresh);
    }
    log.info("membership.escrow_refunded", { id_sub: row.id_sub });
    return { ok: true, refunded: true };
  }

  static async _escrowOverdue(row) {
    if (row.status === "pending") {
      // O primeiro Pix venceu sem pagamento: a assinatura não segue gerando cobrança.
      await CommunityMembershipService._dropAsaasSubscription(row);
      await CommunityStorage.endEscrowMemberSub(pool, row.id_sub, { status: "expired", ended: true });
      return { ok: true, expired: true };
    }
    const moved = await CommunityStorage.setMemberSubStatus(pool, row.id_sub, "past_due", ["active"]);
    return { ok: true, past_due: moved };
  }

  /**
   * Varredura (de hora em hora): tira quem cancelou e cujo mês pago acabou; encerra quem não pagou o mês depois
   * da carência; avisa quem tem mensalidade vencendo. Uma linha que falha não segura as outras.
   */
  static async sweepEscrow({ now = StoreEscrow.now(), limit = 100 } = {}) {
    const out = { ended: 0, lapsed: 0, reminded: 0, failed: 0 };
    for (const row of await CommunityStorage.listEscrowAccessEnded(pool, now, limit)) {
      try {
        await CommunityMembershipService._removeIfPaidMember(row);
        await CommunityStorage.markMemberSubAccessEnded(pool, row.id_sub);
        out.ended++;
      } catch (err) {
        out.failed++;
        log.error("sweep.access_end_fail", { id_sub: row.id_sub, message: err && err.message });
      }
    }
    const cutoff = new Date(now.getTime() - GRACE_DAYS * DAY_MS);
    for (const row of await CommunityStorage.listEscrowLapsed(pool, cutoff, limit)) {
      try {
        await CommunityMembershipService._dropAsaasSubscription(row);
        await CommunityStorage.endEscrowMemberSub(pool, row.id_sub, { ended: true });
        await CommunityMembershipService._removeIfPaidMember(row);
        out.lapsed++;
      } catch (err) {
        out.failed++;
        log.error("sweep.lapse_fail", { id_sub: row.id_sub, message: err && err.message });
      }
    }
    const NotificationService = require("./NotificationService");
    for (const row of await CommunityStorage.listEscrowDueSoon(pool, now, new Date(now.getTime() + REMIND_DAYS * DAY_MS), limit)) {
      try {
        await NotificationService.notifyCommunityMembershipDue({
          recipient_user_id: row.id_user,
          id_community: row.id_community_profile,
          due_date: row.due_date,
          amount_cents: row.monthly_cents,
        });
        await CommunityStorage.setMemberSubReminded(pool, row.id_sub, row.due_date);
        out.reminded++;
      } catch (err) {
        out.failed++;
        log.error("sweep.remind_fail", { id_sub: row.id_sub, message: err && err.message });
      }
    }
    return out;
  }

  static startEscrowSweeper() {
    const tick = async () => {
      if (!leaderOnly()) return; // auditoria global F6a-2: só a instância líder
      try {
        const r = await CommunityMembershipService.sweepEscrow();
        if (r.ended || r.lapsed || r.reminded || r.failed) log.info("escrow_sweeper.tick", r);
      } catch (err) {
        log.error("escrow_sweeper.error", { message: err && err.message });
      }
    };
    setTimeout(tick, 90 * 1000);
    setInterval(tick, 60 * 60 * 1000);
  }

  // ─── Resumo pro líder (painel da comunidade) ────────────────────────────────
  static async getSummary(user, params) {
    return runWithLogs(
      log,
      "getSummary",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };
        if (String(community.id_leader_user) !== String(id_user)) {
          return { error: "Apenas o líder pode ver as mensalidades.", statusCode: 403 };
        }
        const summary = await CommunityStorage.getMembershipSummary(pool, params.id_profile);
        return { summary };
      }
    );
  }
}

CommunityMembershipService.FLOW = FLOW;
CommunityMembershipService._periodEndFrom = periodEndFrom;

module.exports = CommunityMembershipService;
