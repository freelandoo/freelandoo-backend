const pool = require("../databases");
const PaymentGateway = require("../integrations/payments");
const { providerOf } = require("../integrations/payments/contract");
const ProfileSubscriptionStorage = require("../storages/ProfileSubscriptionStorage");
const StripeWebhookEventStorage = require("../storages/StripeWebhookEventStorage");
const ProfileStorage = require("../storages/ProfileStorage");
const AffiliateStorage = require("../storages/AffiliateStorage");
const AffiliateProgramStorage = require("../storages/AffiliateProgramStorage");
const AffiliateConversionService = require("./AffiliateConversionService");
const ReferralService = require("./ReferralService");
const ContentReferralService = require("./ContentReferralService");
const BookingService = require("./BookingService");
const ClanService = require("./ClanService");
const ManifestationService = require("./ManifestationService");
const PolenProductService = require("./PolenProductService");
const PremiumService = require("./PremiumService");
const ProfileProductOrderService = require("./ProfileProductOrderService");
const CasaParticipantService = require("./CasaParticipantService");
const CommunitySlotService = require("./CommunitySlotService");
const CommunityMembershipService = require("./CommunityMembershipService");
const AtendimentoIaService = require("./AtendimentoIaService");
const XpBoostService = require("./XpBoostService");
const XpBoostStorage = require("../storages/XpBoostStorage");
const CommunityStorage = require("../storages/CommunityStorage");
const XpStorage = require("../storages/XpStorage");
const BookingStorage = require("../storages/BookingStorage");
const ProfileProductOrderStorage = require("../storages/ProfileProductOrderStorage");
const PolenProductStorage = require("../storages/PolenProductStorage");
const PremiumStorage = require("../storages/PremiumStorage");
const CasaProductStorage = require("../storages/CasaProductStorage");
const { isFullRefund } = require("../utils/refunds");
const { createLogger } = require("../utils/logger");
const { isMeuMundoSale, MM_AFFILIATE_CONTEXT } = require("../utils/meuMundoAffiliate");
const OwnRevenueLedgerHook = require("./finance/OwnRevenueLedgerHook");

const log = createLogger("StripeWebhookService");

async function getStatusIdByDesc(conn, desc) {
  const { rows } = await conn.query(
    `SELECT id_status FROM public.tb_status WHERE desc_status = $1 LIMIT 1`,
    [desc]
  );
  return rows[0]?.id_status || null;
}

async function applyProfileActivation(conn, { id_profile, id_user }) {
  if (!id_profile) return;
  const taxaPendenteId = await getStatusIdByDesc(conn, "taxa_pendente");
  const feePaidId = await getStatusIdByDesc(conn, "fee_paid");
  if (taxaPendenteId) {
    await ProfileStorage.deleteProfileStatus(conn, {
      id_profile,
      id_status: taxaPendenteId,
    });
  }
  if (feePaidId) {
    await ProfileStorage.insertProfileStatus(conn, {
      id_profile,
      id_status: feePaidId,
      created_by: id_user,
    });
  }

  // Registra afiliado automaticamente se ainda não existir
  const existing = await AffiliateStorage.getAffiliateByUserId(conn, id_user);
  if (!existing) {
    await AffiliateStorage.upsertAffiliate(conn, {
      id_user,
      status: "ACTIVE",
      created_by: id_user,
    });
    log.info("affiliate.auto_registered", { id_user });
  }
}

async function revertProfileActivation(conn, { id_profile, id_user }) {
  if (!id_profile) return;
  const taxaPendenteId = await getStatusIdByDesc(conn, "taxa_pendente");
  const feePaidId = await getStatusIdByDesc(conn, "fee_paid");
  if (feePaidId) {
    await ProfileStorage.deleteProfileStatus(conn, {
      id_profile,
      id_status: feePaidId,
    });
  }
  if (taxaPendenteId) {
    await ProfileStorage.insertProfileStatus(conn, {
      id_profile,
      id_status: taxaPendenteId,
      created_by: id_user,
    });
  }
}

async function handleCheckoutCompleted(conn, session) {
  const row = await ProfileSubscriptionStorage.findBySessionId(conn, session.id);
  if (!row) {
    log.warn("checkout.completed.row_missing", { session_id: session.id });
    return;
  }

  const isOneTime = session.mode === "payment";

  const subscriptionId = !isOneTime && (
    typeof session.subscription === "string"
      ? session.subscription
      : session.subscription?.id || null
  );

  const paymentIntentId = isOneTime && (
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id || null
  );

  const customerId =
    typeof session.customer === "string"
      ? session.customer
      : session.customer?.id || null;

  // Ativação one-time: charge via PI; vitalício (current_period_end=NULL).
  // Subscription legacy: charge via invoice/subscription; período recorrente.
  let chargeId = null;
  let periodStart = null;
  let periodEnd = null;

  if (isOneTime && paymentIntentId) {
    try {
      // ⚠️ PELO GATEWAY. Antes isto perguntava direto ao Stripe, e numa
      // ativação cobrada pelo Asaas o id era DELE: estourava, caía no catch e
      // `stripe_charge_id` ficava NULL. O estrago só aparecia depois, no
      // pedido de reembolso — que não achava a cobrança e respondia 500 para
      // quem tinha direito a receber de volta, dentro do prazo de 7 dias.
      const fee = await PaymentGateway.getChargeFee(paymentIntentId);
      chargeId = fee.charge_id || null;
    } catch (err) {
      log.warn("checkout.completed.charge_lookup_fail", { paymentIntentId, message: err.message });
    }
    periodStart = new Date();
    periodEnd = null; // vitalício
  } else if (subscriptionId) {
    try {
      // Mesma razão: o Asaas não tem `current_period_*`, e o gateway deriva a
      // janela na língua de cada provedor.
      const period = await PaymentGateway.getSubscriptionPeriod(subscriptionId);
      periodStart = period.period_start || null;
      periodEnd = period.period_end || null;
    } catch (err) {
      log.warn("checkout.completed.sub_lookup_fail", { subscriptionId, message: err.message });
    }
  }

  const updatedSubscription = await ProfileSubscriptionStorage.updateBySessionId(
    conn,
    session.id,
    {
      status: "active",
      stripe_subscription_id: subscriptionId || null,
      stripe_payment_intent_id: paymentIntentId || null,
      stripe_charge_id: chargeId || null,
      stripe_customer_id: customerId,
      paid_at: new Date(),
      current_period_start: periodStart,
      current_period_end: periodEnd,
      raw_event: session,
    }
  );

  await applyProfileActivation(conn, {
    id_profile: row.id_profile,
    id_user: row.id_user,
  });

  // XP por ativação paga — source_id = checkout session para idempotência
  XpStorage.award(pool, {
    id_profile: row.id_profile,
    event_type: "profile_activated",
    source_type: "stripe_checkout",
    source_id: session.id,
  }).catch(() => {});

  await AffiliateConversionService.createFromProfileSubscription(conn, {
    subscription: updatedSubscription || row,
    session,
  });
}

// Livro (B2b): mensalidade paga de receita própria vira SALE depois que o
// serviço dono tratou a fatura (renovação aplicada ou repetida). Fatura que o
// dono não reconheceu ou recusou (sem id, erro) não entra. Falhar aqui sobe: o
// evento fica failed, o reenvio cai no "duplicate" do dono e grava de novo.
async function recordRenewalLedger(invoice, flowType, result) {
  if (!result || result.ignored || result.error || result.handled === false) return;
  try {
    await OwnRevenueLedgerHook.recordOwnRevenueRenewal(invoice, { flowType, log });
  } catch (err) {
    log.error("ledger.renewal_record_fail", { invoice_id: invoice && invoice.id, flow_type: flowType, message: err.message });
    // Marca para o catch do caminho "por metadata" não engolir este erro.
    if (err && typeof err === "object") err.ledgerRenewal = true;
    throw err;
  }
}

async function handleInvoicePaid(conn, invoice) {
  const subscriptionId =
    typeof invoice.subscription === "string"
      ? invoice.subscription
      : invoice.subscription?.id || null;
  if (!subscriptionId) return;

  // Assinaturas recorrentes próprias (comunidade privada / bolsa patrocínio)
  // têm linha própria — roteia por elas antes da assinatura de perfil.
  const membership = await CommunityMembershipService.handleInvoicePaid(invoice, subscriptionId);
  if (membership && !membership.ignored) return;
  const VaquinhaService = require("./VaquinhaService");
  if (typeof VaquinhaService.handleSponsorshipInvoicePaid === "function") {
    const sponsorship = await VaquinhaService.handleSponsorshipInvoicePaid(invoice, subscriptionId);
    if (sponsorship && !sponsorship.ignored) return;
  }
  const atendimentoIa = await AtendimentoIaService.handleInvoicePaid(invoice, subscriptionId);
  if (atendimentoIa && !atendimentoIa.ignored) {
    await recordRenewalLedger(invoice, "atendimento_ia", atendimentoIa);
    return;
  }
  // Mensalidade de anúncio da vitrine territorial (mig 252): a renovação
  // empurra o `paid_until` do anúncio, deduplicada pelo id da fatura.
  const CommunityListingServiceInv = require("./CommunityListingService");
  const listingPaid = await CommunityListingServiceInv.handleInvoicePaid(invoice, subscriptionId);
  if (listingPaid && !listingPaid.ignored) {
    await recordRenewalLedger(invoice, "condo_listing_slot", listingPaid);
    return;
  }
  // Selo verificado (mig 268): a renovação empurra o selo um mês,
  // deduplicada pelo id da fatura.
  const VerificationServiceInv = require("./VerificationService");
  const verifiedPaid = await VerificationServiceInv.handleInvoicePaid(invoice, subscriptionId);
  if (verifiedPaid && !verifiedPaid.ignored) {
    await recordRenewalLedger(invoice, "verified_badge", verifiedPaid);
    return;
  }
  // Bancos conectados (mig 462): mesma mecânica do selo.
  const BankAccessServiceInv = require("./BankAccessService");
  const bankPaid = await BankAccessServiceInv.handleInvoicePaid(invoice, subscriptionId);
  if (bankPaid && !bankPaid.ignored) {
    await recordRenewalLedger(invoice, "bank_access", bankPaid);
    return;
  }
  const PlanService = require("./PlanService");
  const planSub = await PlanService.handleInvoicePaid(invoice, subscriptionId);
  if (planSub && !planSub.ignored) return;

  const row = await ProfileSubscriptionStorage.findBySubscriptionId(
    conn,
    subscriptionId
  );
  if (!row) {
    // invoice.paid pode chegar ANTES do checkout.session.completed — nesse caso
    // nossa linha ainda não tem o subscription id. A metadata da subscription
    // (subscription_data.metadata) diz de quem é a fatura.
    try {
      // ⚠️ O `metadata` JÁ VIAJA NA FATURA: quem monta o objeto é o
      // `buildInvoiceLike` do MercadoPagoWebhookService, a partir do payload da
      // intenção. Aqui havia uma ida ao Stripe para o caso do objeto CRU dele,
      // que não carrega metadata na invoice — esse caso não existe mais.
      //
      // ⚠️ Sem metadata não há o que buscar: seguir sem `type` deixa o `return`
      // de baixo tratar como fatura que não é nossa, que é a verdade. Inventar
      // um tipo aqui entregaria produto pela fatura errada.
      const subscription =
        invoice && invoice.metadata && invoice.metadata.type
          ? { id: subscriptionId, metadata: invoice.metadata }
          : { id: subscriptionId, metadata: {} };
      const metaType = subscription?.metadata?.type || null;
      if (metaType === "community_membership") {
        await CommunityMembershipService.handleInvoicePaidByMetadata(invoice, subscription);
        return;
      }
      if (metaType === "vaquinha_sponsorship" && typeof VaquinhaService.handleSponsorshipInvoicePaidByMetadata === "function") {
        await VaquinhaService.handleSponsorshipInvoicePaidByMetadata(invoice, subscription);
        return;
      }
      if (metaType === "atendimento_ia") {
        const iaByMeta = await AtendimentoIaService.handleInvoicePaidByMetadata(invoice, subscription);
        await recordRenewalLedger(invoice, "atendimento_ia", iaByMeta);
        return;
      }
      if (metaType === "plan_subscription") {
        const PlanService = require("./PlanService");
        await PlanService.handleInvoicePaidByMetadata(invoice, subscription);
        return;
      }
    } catch (err) {
      if (err && err.ledgerRenewal) throw err;
      log.warn("invoice.paid.subscription_lookup_fail", { subscriptionId, message: err.message });
    }
    log.warn("invoice.paid.row_missing", { subscriptionId });
    return;
  }

  // ⚠️ ESTAVA SEM try/catch E FALANDO DIRETO COM O STRIPE — o pior par
  // possível: com uma assinatura do Asaas o id era DELE, a chamada estourava, e
  // como ninguém pegava, o webhook inteiro falhava. O Asaas é at-least-once,
  // então ele re-tentaria a mesma renovação para sempre, e a mensalidade nunca
  // seria creditada.
  let period = { period_start: null, period_end: null };
  try {
    period = await PaymentGateway.getSubscriptionPeriod(subscriptionId);
  } catch (err) {
    log.warn("invoice.paid.period_lookup_fail", { subscriptionId, message: err.message });
  }

  await ProfileSubscriptionStorage.updateBySubscriptionId(conn, subscriptionId, {
    status: "active",
    paid_at: new Date(),
    current_period_start: period.period_start || null,
    current_period_end: period.period_end || null,
    raw_event: invoice,
  });

  await applyProfileActivation(conn, {
    id_profile: row.id_profile,
    id_user: row.id_user,
  });

  // XP por renovação anual — apenas subscription_cycle, não a primeira cobrança
  if (invoice.billing_reason === "subscription_cycle") {
    XpStorage.award(pool, {
      id_profile: row.id_profile,
      event_type: "profile_renewed",
      source_type: "stripe_invoice",
      source_id: invoice.id,
    }).catch(() => {});

    // Comissão recorrente do vínculo (X2). Vínculo vitalício sem isto seria
    // meia promessa: só a primeira cobrança pagava o afiliado.
    // A primeira fatura (subscription_create) não entra — ela já foi
    // comissionada pelo checkout.session.completed.
    await attributeRecurringCommission(conn, { invoice, row });
  }
}

/**
 * Renovação de assinatura de perfil: o vínculo do titular recebe comissão em
 * cada ciclo, respeitando recurring_allowed/max_recurring_cycles da regra.
 * Idempotente por invoice id (o próprio payment_provider_ref).
 *
 * Hoje a ativação é one-time vitalícia, então isto só alcança as assinaturas
 * recorrentes legadas — mas fica pronto para qualquer produto de plataforma
 * recorrente futuro.
 */
async function attributeRecurringCommission(conn, { invoice, row }) {
  try {
    const rule = await AffiliateProgramStorage.getRule(conn, "profile_subscription");
    if (!rule || rule.is_enabled !== true || rule.recurring_allowed !== true) return;

    const referral = await ReferralService.resolve(conn, row.id_user);
    if (!referral) return;

    if (rule.max_recurring_cycles != null) {
      const { rows } = await conn.query(
        `SELECT COUNT(*)::int AS n
           FROM tb_affiliate_conversion
          WHERE id_referral = $1
            AND rule_snapshot->>'source_context' = 'profile_subscription_renewal'`,
        [referral.id_referral]
      );
      if ((rows[0]?.n || 0) >= Number(rule.max_recurring_cycles)) return;
    }

    const total_cents = Number(invoice.amount_paid || invoice.total || 0);
    if (!total_cents) return;

    await AffiliateConversionService.createFromGenericPaidOrder(conn, {
      coupon_code: null,
      id_user_buyer: row.id_user,
      id_profile: row.id_profile || null,
      total_cents,
      source_context: "profile_subscription",
      payment_provider: providerOf(invoice),
      payment_provider_ref: invoice.id,
      raw_webhook: invoice,
      id_affiliate_resolved: referral.id_affiliate,
      id_referral: referral.id_referral,
      attribution_mode: "referral",
    });

    log.info("affiliate.recurring_commission", {
      invoice_id: invoice.id,
      id_referral: referral.id_referral,
    });
  } catch (err) {
    log.error("affiliate.recurring_commission.fail", { message: err.message });
  }
}

async function handleInvoiceFailed(conn, invoice) {
  const subscriptionId =
    typeof invoice.subscription === "string"
      ? invoice.subscription
      : invoice.subscription?.id || null;
  if (!subscriptionId) return;

  const membership = await CommunityMembershipService.handleInvoiceFailed(subscriptionId);
  if (membership && !membership.ignored) return;
  const VaquinhaService = require("./VaquinhaService");
  if (typeof VaquinhaService.handleSponsorshipInvoiceFailed === "function") {
    const sponsorship = await VaquinhaService.handleSponsorshipInvoiceFailed(subscriptionId);
    if (sponsorship && !sponsorship.ignored) return;
  }
  const atendimentoIa = await AtendimentoIaService.handleInvoiceFailed(subscriptionId);
  if (atendimentoIa && !atendimentoIa.ignored) return;
  const CommunityListingServiceFailed = require("./CommunityListingService");
  const listingFailed = await CommunityListingServiceFailed.handleInvoiceFailed(subscriptionId);
  if (listingFailed && !listingFailed.ignored) return;
  const VerificationServiceFailed = require("./VerificationService");
  const verifiedFailed = await VerificationServiceFailed.handleInvoiceFailed(subscriptionId);
  if (verifiedFailed && !verifiedFailed.ignored) return;
  const BankAccessServiceFailed = require("./BankAccessService");
  const bankFailed = await BankAccessServiceFailed.handleInvoiceFailed(subscriptionId);
  if (bankFailed && !bankFailed.ignored) return;
  const PlanServiceFailed = require("./PlanService");
  const planFailed = await PlanServiceFailed.handleInvoiceFailed(subscriptionId);
  if (planFailed && !planFailed.ignored) return;

  await ProfileSubscriptionStorage.updateBySubscriptionId(conn, subscriptionId, {
    status: "past_due",
    raw_event: invoice,
  });
}

/**
 * Reembolso de cobrança Stripe (charge.refunded). Reverte a comissão do afiliado
 * quando o estorno acontece dentro da janela de holdback (ou ainda não pago).
 * Se já foi pago, a lógica em onOrderStatusChange marca como disputed.
 */
async function handleChargeRefunded(conn, charge) {
  // Reembolso parcial não reverte a ativação inteira — tratamento manual.
  if (!isFullRefund(charge)) {
    log.warn("charge.refunded.partial_ignored", {
      charge_id: charge.id,
      amount: charge.amount,
      amount_refunded: charge.amount_refunded,
    });
    return;
  }

  const paymentIntentId =
    typeof charge.payment_intent === "string"
      ? charge.payment_intent
      : charge.payment_intent?.id || null;

  // Bundle de comunidade (R$100): estorno total reverte o teto +1/+1.
  // Encerra cedo — não é assinatura/pedido com comissão de afiliado.
  const communityReverted = await CommunitySlotService.revertRefundByPaymentIntent(
    conn,
    paymentIntentId,
    charge.id
  );
  if (communityReverted) return;

  let profileSubscription =
    (await ProfileSubscriptionStorage.findByChargeId(conn, charge.id)) ||
    (paymentIntentId
      ? await ProfileSubscriptionStorage.findByPaymentIntentId(conn, paymentIntentId)
      : null);

  if (!profileSubscription && (charge.subscription || charge.invoice)) {
    const invoiceId = typeof charge.invoice === "string" ? charge.invoice : charge.invoice?.id;
    try {
      // ⚠️ A ASSINATURA VEM NO PRÓPRIO CHARGE: quem monta é o `buildChargeLike`
      // do MercadoPagoWebhookService. No Mercado Pago a cobrança É a fatura —
      // não existe a viagem charge → invoice → subscription do Stripe, e era
      // essa viagem que morava aqui.
      const subscriptionId =
        typeof charge.subscription === "string" ? charge.subscription : charge.subscription?.id || null;
      if (subscriptionId) {
        profileSubscription = await ProfileSubscriptionStorage.findBySubscriptionId(
          conn,
          subscriptionId
        );
      }
    } catch (err) {
      log.warn("charge.refunded.profile_invoice_lookup_fail", { invoiceId, error: err.message });
    }
  }

  if (profileSubscription) {
    await conn.query(
      `UPDATE public.tb_profile_subscription
       SET status = 'expired',
           refunded_at = COALESCE(refunded_at, NOW()),
           canceled_at = COALESCE(canceled_at, NOW()),
           stripe_charge_id = COALESCE(stripe_charge_id, $2),
           raw_event = $3,
           updated_at = NOW()
       WHERE id_subscription = $1`,
      [profileSubscription.id_subscription, charge.id, charge]
    );

    await revertProfileActivation(conn, {
      id_profile: profileSubscription.id_profile,
      id_user: profileSubscription.id_user,
    });

    if (profileSubscription.stripe_checkout_session_id) {
      const bySession = await conn.query(
        `SELECT * FROM tb_order WHERE payment_provider_ref = $1 LIMIT 1`,
        [profileSubscription.stripe_checkout_session_id]
      );
      const subscriptionOrder = bySession.rows[0] || null;
      if (subscriptionOrder) {
        await AffiliateConversionService.onOrderStatusChange(conn, {
          order: subscriptionOrder,
          newStatus: "CANCELED",
          source: "stripe_webhook",
          source_event_id: `charge.refunded:${charge.id}`,
          payload: { charge_id: charge.id, amount_refunded: charge.amount_refunded },
        });
      }
    }

    return;
  }

  // Tenta achar a order pela invoice → subscription → session, ou por payment_intent direto.
  let order = null;
  if (paymentIntentId) {
    const byPi = await conn.query(
      `SELECT * FROM tb_order WHERE payment_provider_ref = $1 LIMIT 1`,
      [paymentIntentId]
    );
    order = byPi.rows[0] || null;
  }

  if (!order && (charge.subscription || charge.invoice)) {
    // Mesma razão do bloco acima: a assinatura chega no próprio charge.
    const subscriptionId =
      typeof charge.subscription === "string" ? charge.subscription : charge.subscription?.id || null;
    if (subscriptionId) {
      const sub = await ProfileSubscriptionStorage.findBySubscriptionId(conn, subscriptionId);
      if (sub?.stripe_checkout_session_id) {
        const bySession = await conn.query(
          `SELECT * FROM tb_order WHERE payment_provider_ref = $1 LIMIT 1`,
          [sub.stripe_checkout_session_id]
        );
        order = bySession.rows[0] || null;
      }
    }
  }

  if (!order) {
    log.warn("charge.refunded.order_not_found", { charge_id: charge.id });
    return;
  }

  await AffiliateConversionService.onOrderStatusChange(conn, {
    order,
    newStatus: "CANCELED",
    source: "stripe_webhook",
    source_event_id: `charge.refunded:${charge.id}`,
    payload: { charge_id: charge.id, amount_refunded: charge.amount_refunded },
  });
}

async function handleSubscriptionDeleted(conn, subscription) {
  const membership = await CommunityMembershipService.handleSubscriptionDeleted(subscription);
  if (membership && !membership.ignored) return;
  const VaquinhaService = require("./VaquinhaService");
  if (typeof VaquinhaService.handleSponsorshipDeleted === "function") {
    const sponsorship = await VaquinhaService.handleSponsorshipDeleted(subscription);
    if (sponsorship && !sponsorship.ignored) return;
  }
  const atendimentoIa = await AtendimentoIaService.handleSubscriptionDeleted(subscription);
  if (atendimentoIa && !atendimentoIa.ignored) return;
  // Assinatura de anúncio encerrada: solta o vínculo e deixa a vigência correr
  // até vencer — o mês já pago é de quem pagou.
  const CommunityListingServiceDel = require("./CommunityListingService");
  const listingDeleted = await CommunityListingServiceDel.handleSubscriptionDeleted(subscription);
  if (listingDeleted && !listingDeleted.ignored) return;
  const VerificationServiceDel = require("./VerificationService");
  const verifiedDeleted = await VerificationServiceDel.handleSubscriptionDeleted(subscription);
  if (verifiedDeleted && !verifiedDeleted.ignored) return;
  const BankAccessServiceDel = require("./BankAccessService");
  const bankDeleted = await BankAccessServiceDel.handleSubscriptionDeleted(subscription);
  if (bankDeleted && !bankDeleted.ignored) return;
  const PlanServiceDeleted = require("./PlanService");
  const planDeleted = await PlanServiceDeleted.handleSubscriptionDeleted(subscription);
  if (planDeleted && !planDeleted.ignored) return;

  const row = await ProfileSubscriptionStorage.findBySubscriptionId(
    conn,
    subscription.id
  );
  if (!row) return;

  await ProfileSubscriptionStorage.updateBySubscriptionId(conn, subscription.id, {
    status: "canceled",
    canceled_at: new Date(),
    raw_event: subscription,
  });

  // Ao cancelar, reverte perfil pro estado taxa_pendente
  const taxaPendenteId = await getStatusIdByDesc(conn, "taxa_pendente");
  const feePaidId = await getStatusIdByDesc(conn, "fee_paid");
  if (row.id_profile) {
    if (feePaidId) {
      await ProfileStorage.deleteProfileStatus(conn, {
        id_profile: row.id_profile,
        id_status: feePaidId,
      });
    }
    if (taxaPendenteId) {
      await ProfileStorage.insertProfileStatus(conn, {
        id_profile: row.id_profile,
        id_status: taxaPendenteId,
        created_by: row.id_user,
      });
    }
  }
}

/**
 * Mapeia metadata.type → identificador semântico para a conversão de afiliado.
 * Retorna null quando o fluxo não deve gerar comissão.
 *
 * Geram comissão: Loja (produto), Cursos e Booking/Serviços (modelo aditivo,
 * opt-in por item, comissão embutida via meta.affiliate_commission_cents) e
 * Conveniência da Casa Views (casa_participant_order, %-base sobre o total).
 * A assinatura usa fluxo próprio (createFromProfileSubscription).
 * NÃO geram comissão: Poléns, Premium (prêmio), Clã e Manifestação.
 */
function resolveCommissionContext(meta) {
  // A8: dinheiro real gasto no Meu Mundo (Gold comprado no jogo; itens em R$ do
  // B4) é um tipo de compra próprio, 10% na regra da mig 350. Vem ANTES do
  // switch: o Gold do jogo também é `polen_purchase`.
  if (isMeuMundoSale(meta)) return { source_context: MM_AFFILIATE_CONTEXT };
  switch (meta?.type) {
    // Regime USUÁRIO — o dono do item define a % (mig 192); só comissão.
    case "profile_product_order":  return { source_context: "loja_produto" };
    case "course_purchase":        return { source_context: "course_purchase" };
    case "booking_deposit":        return { source_context: "booking_deposit" };
    // Regime PLATAFORMA — cria vínculo e (no V3) concede desconto. Todos são
    // gated por tb_affiliate_commission_rule.is_enabled: os que nascem
    // desligados na mig 192 não geram nada até o X1 ligar com o número do Alex.
    case "casa_participant_order": return { source_context: "casa_conveniencia" };
    case "polen_purchase":         return { source_context: "polen_purchase" };
    case "premium":                return { source_context: "premium" };
    case "manifestation":          return { source_context: "manifestation" };
    case "xp_boost":               return { source_context: "xp_boost" };
    case "function_purchase":      return { source_context: "function_purchase" };
    default: return null;
  }
}

function resolveBuyerUserId(session, meta) {
  if (meta?.id_buyer_user) return String(meta.id_buyer_user);
  if (meta?.user_id) return String(meta.user_id);
  if (session?.client_reference_id) return String(session.client_reference_id);
  return null;
}

// Clans não geram comissão de afiliado (nem vendedor nem indicador). Resolve o
// perfil-fonte da venda (serviço/booking ou curso) e diz se é clan.
async function saleIsFromClan(conn, meta) {
  try {
    let profileId = null;
    if (meta?.type === "booking_deposit") {
      profileId = meta.profile_id || null;
    } else if (meta?.type === "course_purchase" && meta.course_id) {
      const r = await conn.query(
        `SELECT profile_id FROM public.courses WHERE id = $1 LIMIT 1`,
        [meta.course_id]
      );
      profileId = r.rows[0]?.profile_id || null;
    }
    if (!profileId) return false;
    const pr = await conn.query(
      `SELECT is_clan FROM public.tb_profile WHERE id_profile = $1 LIMIT 1`,
      [profileId]
    );
    return pr.rows[0]?.is_clan === true;
  } catch {
    return false;
  }
}

/**
 * Dono do item vendido. Sem isso, o vendedor compartilharia o próprio link e
 * embolsaria `seller + pool` — o preço inflou para o comprador e voltou para
 * ele, e o modelo de taxas vira ficção.
 */
async function resolveSellerUserId(conn, meta) {
  try {
    if (meta?.type === "profile_product_order" && meta.id_profile_product) {
      const r = await conn.query(
        `SELECT p.id_user
           FROM public.tb_profile_product pp
           JOIN public.tb_profile p ON p.id_profile = pp.id_profile
          WHERE pp.id_profile_product = $1 LIMIT 1`,
        [Number(meta.id_profile_product)]
      );
      return r.rows[0]?.id_user || null;
    }
    if (meta?.type === "course_purchase" && meta.course_id) {
      const r = await conn.query(
        `SELECT owner_user_id FROM public.courses WHERE id = $1 LIMIT 1`,
        [meta.course_id]
      );
      return r.rows[0]?.owner_user_id || null;
    }
    if (meta?.type === "booking_deposit" && meta.profile_id) {
      const r = await conn.query(
        `SELECT id_user FROM public.tb_profile WHERE id_profile = $1 LIMIT 1`,
        [meta.profile_id]
      );
      return r.rows[0]?.id_user || null;
    }
  } catch (err) {
    log.warn("affiliate.seller_lookup_fail", { type: meta?.type, message: err.message });
  }
  return null;
}

/**
 * Precedência da atribuição (desenho de 2026-08-05, slice V2).
 *
 *   PLATAFORMA vende → o VÍNCULO vence qualquer cupom. Sem vínculo, o cupom da
 *                      sessão atribui E semeia o vínculo (1ª compra).
 *   USUÁRIO vende    → o cupom de quem compartilhou o conteúdo vence; sem ele,
 *                      cai no vínculo. Nunca cria vínculo.
 */
async function resolveAttribution(conn, { source_context, coupon_code, id_user_buyer, meta = null }) {
  const rule = await AffiliateProgramStorage.getRule(conn, source_context).catch(() => null);
  if (!rule || rule.is_enabled !== true) return null;
  const isPlatform = rule.regime === "platform";

  const referral = await ReferralService.resolve(conn, id_user_buyer);

  if (isPlatform && referral) {
    return {
      id_affiliate: referral.id_affiliate,
      id_referral: referral.id_referral,
      attribution_mode: "referral",
      coupon_code: null,
    };
  }

  // Regime usuário: a atribuição PERSISTENTE do conteúdo (mig 194) vence — ela
  // sobrevive a fechar a aba e trocar de dispositivo, ao contrário do cupom que
  // vem na sessão. O cupom da sessão fica como fallback do mesmo toque.
  if (!isPlatform) {
    const item = ContentReferralService.itemFromMeta(meta);
    if (item) {
      const content = await ContentReferralService.resolveForItem(conn, {
        id_user: id_user_buyer,
        ...item,
      });
      if (content) {
        return {
          id_affiliate: content.id_affiliate,
          id_referral: null,
          attribution_mode: "content",
          coupon_code: null,
        };
      }
    }
  }

  if (coupon_code) {
    // Cupom da sessão: no regime usuário é o cupom de quem compartilhou o
    // conteúdo; no regime plataforma é a semente do vínculo.
    return {
      id_affiliate: null,
      id_referral: null,
      attribution_mode: isPlatform ? "coupon" : "content",
      coupon_code,
    };
  }

  if (referral) {
    // Regime usuário sem cupom no link → o vínculo assume.
    return {
      id_affiliate: referral.id_affiliate,
      id_referral: referral.id_referral,
      attribution_mode: "referral",
      coupon_code: null,
    };
  }

  return null;
}

async function maybeAttributeCouponCommission(conn, session, meta) {
  try {
    const ctx = resolveCommissionContext(meta);
    if (!ctx) return;
    // Venda de clan não gera comissão de afiliado.
    if (await saleIsFromClan(conn, meta)) {
      log.info("affiliate.commission.skip_clan", { type: meta.type });
      return;
    }
    const id_user_buyer = resolveBuyerUserId(session, meta);
    const total_cents = Number(session?.amount_total || 0);
    if (!total_cents) return;

    // Precedência vínculo × cupom (V2). Sem atribuição, nada a fazer.
    const attribution = await resolveAttribution(conn, {
      source_context: ctx.source_context,
      coupon_code: meta.coupon_code || null,
      id_user_buyer,
      meta,
    });
    if (!attribution) return;

    // Dono do item não ganha comissão do próprio item.
    if (attribution.id_affiliate) {
      const sellerUserId = await resolveSellerUserId(conn, meta);
      if (sellerUserId) {
        const aff = await AffiliateStorage.getAffiliateById(conn, attribution.id_affiliate);
        if (aff && String(aff.id_user) === String(sellerUserId)) {
          log.info("affiliate.commission.skip_own_item", { type: meta.type });
          return;
        }
      }
    }
    // Aditivo (loja/cursos/serviços/booking): comissão embutida e cravada no
    // checkout via meta.affiliate_commission_cents. Conveniência não manda esse
    // campo → cai no %-base sobre o total.
    const explicitCents = Number(meta.affiliate_commission_cents);
    const explicit_commission_cents = Number.isFinite(explicitCents) && explicitCents > 0
      ? explicitCents
      : null;
    const conversion = await AffiliateConversionService.createFromGenericPaidOrder(conn, {
      coupon_code: attribution.coupon_code,
      id_user_buyer,
      total_cents,
      source_context: ctx.source_context,
      payment_provider: providerOf(session),
      payment_provider_ref: session.id,
      raw_webhook: session,
      explicit_commission_cents,
      id_affiliate_resolved: attribution.id_affiliate,
      id_referral: attribution.id_referral,
      attribution_mode: attribution.attribution_mode,
      // Desconto do vínculo cravado no checkout (V3): sai do mesmo pool.
      referral_discount_cents: Number(meta.referral_discount_cents || 0),
    });

    // Semeia o vínculo quando a compra é de PLATAFORMA e veio por cupom. O
    // ReferralService decide sozinho se o contexto vincula (creates_bond) —
    // compra de item de usuário nunca vincula ninguém.
    if (conversion && attribution.attribution_mode === "coupon") {
      await ReferralService.bind(conn, {
        id_user_buyer,
        id_affiliate: conversion.id_affiliate,
        id_coupon: conversion.id_coupon,
        id_order: conversion.id_order,
        source_context: ctx.source_context,
      });
    }
  } catch (err) {
    log.error("affiliate.commission.attribute.fail", { error: err.message });
  }
}

/**
 * Entrega (fulfillment) de uma checkout session PAGA. Compartilhado entre
 * checkout.session.completed (métodos síncronos: cartão) e
 * checkout.session.async_payment_succeeded (métodos assíncronos: Pix/boleto).
 * Os confirmadores downstream são idempotentes por session id, então receber
 * os dois eventos para a mesma session não duplica nada.
 */
async function fulfillCheckoutSession(session) {
  const meta = session.metadata || {};
  const paymentIntentId = typeof session.payment_intent === "string"
    ? session.payment_intent
    : session.payment_intent?.id || null;

  let result;
  if (meta.type === "booking_deposit") {
    result = await BookingService.confirmBookingFromWebhook(session.id, paymentIntentId);
  } else if (meta.type === "clan_slot") {
    result = await ClanService.confirmSlotPurchaseFromWebhook(session.id, paymentIntentId);
  } else if (meta.type === "community_slot") {
    result = await CommunitySlotService.confirmStripeSession(session);
  } else if (meta.type === "community_membership") {
    result = await CommunityMembershipService.confirmStripeSession(session);
  } else if (meta.type === "plan_subscription") {
    const PlanService = require("./PlanService");
    result = await PlanService.confirmStripeSession(session);
  } else if (meta.type === "atendimento_ia") {
    result = await AtendimentoIaService.confirmStripeSession(session);
  } else if (meta.type === "manifestation") {
    result = await ManifestationService.confirmStripeSession(session);
  } else if (meta.type === "polen_purchase") {
    result = await PolenProductService.confirmStripeSession(session);
  } else if (meta.type === "xp_boost") {
    result = await XpBoostService.confirmStripeSession(session);
  } else if (meta.type === "function_purchase") {
    const FunctionStoreService = require("./FunctionStoreService");
    result = await FunctionStoreService.confirmStripeSession(session);
  } else if (meta.type === "space_slot") {
    // Pet/carro adicional (mig 264): a vaga paga já cria o espaço vazio.
    const SpaceSlotService = require("./SpaceSlotService");
    result = await SpaceSlotService.confirmStripeSession(session);
  } else if (meta.type === "condo_listing_slot") {
    const CommunityListingService = require("./CommunityListingService");
    result = await CommunityListingService.confirmStripeSession(session);
  } else if (meta.type === "verified_badge") {
    // Selo verificado (mig 268): o primeiro mês caiu. Idempotente pela sessão.
    const VerificationService = require("./VerificationService");
    result = await VerificationService.confirmStripeSession(session);
  } else if (meta.type === "bank_access") {
    // Bancos conectados (mig 462): o primeiro mês caiu. Idempotente pela sessão.
    const BankAccessService = require("./BankAccessService");
    result = await BankAccessService.confirmStripeSession(session);
  } else if (meta.type === "managed_site_setup") {
    // Site autoral (mig 263): os R$299 da criação caíram e o pedido entra na
    // fila dos agentes. Idempotente pelo session id.
    const CommunitySiteService = require("./CommunitySiteService");
    result = await CommunitySiteService.confirmSetupSession(session);
  } else if (meta.type === "community_delivery") {
    // Delivery entre vizinhos (mig 248): o pagamento do ACEITE caiu. O
    // confirmador é idempotente por session id e apura a tarifa real ANTES de
    // qualquer repasse existir.
    const CommunityDeliveryService = require("./CommunityDeliveryService");
    result = await CommunityDeliveryService.confirmStripeSession(session);
  } else if (meta.type === "community_listing_order") {
    // Venda na vitrine (mig 249): a compra do vizinho caiu. O confirmador apura
    // a tarifa, reparte entre produto e entrega, escreve o repasse COM
    // holdback e — se houve add-on — abre o chamado de entrega JÁ PAGO.
    const CommunityListingOrderService = require("./CommunityListingOrderService");
    result = await CommunityListingOrderService.confirmStripeSession(session);
  } else if (meta.type === "academy_fee") {
    // Mensalidade de academia (mig 310): apura a tarifa, escreve o repasse com
    // holdback, marca o espelho e dá a baixa na API da academia.
    const AcademyFeeService = require("./AcademyFeeService");
    result = await AcademyFeeService.confirmStripeSession(session);
  } else if (meta.type === "premium") {
    result = await PremiumService.confirmStripeSession(session);
  } else if (meta.type === "course_purchase") {
    const CoursesService = require("./CoursesService");
    result = await CoursesService.confirmStripeSession(session);
  } else if (meta.type === "profile_product_order") {
    result = await ProfileProductOrderService.confirmStripeSession(session);
  } else if (meta.type === "store_cart") {
    // Carrinho da Loja (mig 271): baixa o estoque de todos os itens (tudo ou
    // nada), reparte a tarifa real e escreve o saldo de cada pedido-filho.
    const StoreCartService = require("./StoreCartService");
    result = await StoreCartService.confirmStripeSession(session);
  } else if (meta.type === "casa_participant_order") {
    result = await CasaParticipantService.confirmStripeSession(session);
  } else if (meta.type === "casa_hologram") {
    // Holograma da aba RA (mig 274): a compra vira `paid` e entra na vitrine.
    const CasaHologramService = require("./CasaHologramService");
    result = await CasaHologramService.confirmStripeSession(session);
  } else if (meta.type === "donation") {
    const VaquinhaService = require("./VaquinhaService");
    result = await VaquinhaService.confirmStripeSession(session);
  } else if (meta.type === "ads_impulso") {
    // Freelandoo Ads (mig 461): pago → a campanha entra no ar.
    const AdsService = require("./AdsService");
    result = await AdsService.confirmStripeSession(session);
  } else if (meta.type === "ads_wallet_topup") {
    // Carteira de anúncios em R$ (mig 742): Pix pago → saldo na carteira. O
    // livro (SALE, receita na recarga) sai do gancho logo abaixo.
    const AdsWalletService = require("./AdsWalletService");
    result = await AdsWalletService.confirmTopupSession(session);
  } else if (meta.type === "feed_bau") {
    // Baú de doação (mig 460): pago → entra no poço da região para o sorteio.
    const FeedBauService = require("./FeedBauService");
    result = await FeedBauService.confirmStripeSession(session);
  } else if (meta.type === "vaquinha_sponsorship") {
    const VaquinhaService = require("./VaquinhaService");
    result = await VaquinhaService.confirmSponsorshipSession(session);
  } else if (meta.type === "mm_char_sale") {
    const CharSaleCheckout = require("./MeuMundoCharSaleCheckoutService");
    result = await CharSaleCheckout.confirmStripeSession(session);
  } else {
    // Subscription/ativação — devolve undefined (gera comissão por outro caminho).
    result = await handleCheckoutCompleted(pool, session);
  }

  // A entrega falhou (estoque esgotado, premium já ativo, perfil já ativado…)
  // quando o confirmador devolve error/canceled. Nesse caso NÃO atribui comissão
  // de afiliado — senão o afiliado ganharia por uma venda que foi estornada.
  const delivered =
    !result ||
    (!result.error && !result.canceled && !result.order_canceled);
  if (!delivered) {
    log.info("commission.skip_undelivered", {
      session_id: session.id,
      meta_type: meta.type || null,
      reason: result?.error || (result?.canceled ? "canceled" : "order_canceled"),
    });
    return result;
  }

  // Livro financeiro (B2): venda de RECEITA PRÓPRIA entra com base 100% e a
  // tarifa real. Só a lista fechada OWN_REVENUE_TYPES; os intermediados gravam
  // o livro no próprio serviço. Falhar aqui sobe: o evento fica failed e o
  // reenvio (entrega idempotente) grava de novo.
  try {
    await OwnRevenueLedgerHook.recordOwnRevenueSale(session, { log });
  } catch (err) {
    log.error("ledger.sale_record_fail", { session_id: session.id, meta_type: meta.type || null, message: err.message });
    throw err;
  }

  // A7: cupom Gold usado nesta compra vira "usado" (idempotente).
  if (meta.gold_coupon_id) {
    await require("./GoldCouponService").redeem(meta.gold_coupon_id, session.id);
  }

  // Atribuição de comissão para fluxos não-assinatura quando o cupom veio
  // capturado via ?cupom= no link. Idempotente por (provider, ref).
  await maybeAttributeCouponCommission(pool, session, meta);
  return result;
}

/**
 * Expira/cancela os registros pendentes de uma checkout session que NUNCA foi
 * paga (checkout.session.expired) ou cujo pagamento assíncrono falhou
 * (async_payment_failed). Sem isto, pedidos/poléns/premium/ativações ficavam
 * "pendente" para sempre e o slot da agenda ficava bloqueado. Idempotente:
 * só mexe em linhas ainda pendentes.
 */
async function expireCheckoutSession(session, reason) {
  const meta = session.metadata || {};
  // A7: cobrança que não vingou solta o cupom Gold reservado para ela.
  if (meta.gold_coupon_id) {
    try {
      await require("./GoldCouponService").release(meta.gold_coupon_id, session.id);
    } catch (err) {
      log.warn("gold_coupon.release_failed", { session_id: session.id, message: err?.message });
    }
  }
  try {
    switch (meta.type) {
      case "booking_deposit": {
        const expired = await BookingStorage.expireBySessionId(pool, session.id);
        if (expired) log.info("expire.booking", { session_id: session.id, reason });
        break;
      }
      case "polen_purchase": {
        const expired = await PolenProductStorage.markPurchaseExpiredBySession(pool, session.id);
        if (expired) log.info("expire.polen", { session_id: session.id, reason });
        break;
      }
      case "xp_boost": {
        const expired = await XpBoostStorage.markExpiredBySession(pool, session.id);
        if (expired) log.info("expire.xp_boost", { session_id: session.id, reason });
        break;
      }
      case "function_purchase": {
        const FunctionStoreService = require("./FunctionStoreService");
        const expired = await FunctionStoreService.expireBySession(session.id);
        if (expired) log.info("expire.function_purchase", { session_id: session.id, reason });
        break;
      }
      case "space_slot": {
        const SpaceSlotService = require("./SpaceSlotService");
        const expired = await SpaceSlotService.expireBySession(session.id);
        if (expired) log.info("expire.space_slot", { session_id: session.id, reason });
        break;
      }
      case "condo_listing_slot": {
        const CommunityListingService = require("./CommunityListingService");
        const expired = await CommunityListingService.expireBySession(session.id);
        if (expired) log.info("expire.condo_listing_slot", { session_id: session.id, reason });
        break;
      }
      case "verified_badge": {
        const VerificationService = require("./VerificationService");
        const expired = await VerificationService.expireBySession(session.id);
        if (expired) log.info("expire.verified_badge", { session_id: session.id, reason });
        break;
      }
      case "bank_access": {
        const BankAccessService = require("./BankAccessService");
        const expired = await BankAccessService.expireBySession(session.id);
        if (expired) log.info("expire.bank_access", { session_id: session.id, reason });
        break;
      }
      case "community_listing_order": {
        const CommunityListingOrderService = require("./CommunityListingOrderService");
        const ex = await CommunityListingOrderService.expireBySession(session.id);
        if (ex) log.info("expire.community_listing_order", { session_id: session.id, reason });
        break;
      }
      case "academy_fee": {
        // Libera a trava de "um checkout por cobrança" para o aluno tentar de novo.
        const AcademyFeeService = require("./AcademyFeeService");
        const ex = await AcademyFeeService.expireBySession(session.id);
        if (ex) log.info("expire.academy_fee", { session_id: session.id, reason });
        break;
      }
      case "community_delivery": {
        // ⚠️ A sessão caducou sem pagamento: o chamado NÃO morre — ele volta
        // para a fila, aberto, para outra pessoa pegar. Quem pediu continua
        // querendo a entrega, e quem aceitou não fez nada de errado.
        const CommunityDeliveryService = require("./CommunityDeliveryService");
        const released = await CommunityDeliveryService.expireBySession(session.id);
        if (released) log.info("expire.community_delivery", { session_id: session.id, reason });
        break;
      }
      case "premium": {
        const pending = await PremiumStorage.getByStripeSession(pool, session.id);
        if (pending && !pending.is_active) {
          await PremiumStorage.markFailed(pool, pending.id);
          log.info("expire.premium", { session_id: session.id, reason });
        }
        break;
      }
      case "store_cart": {
        const StoreCartService = require("./StoreCartService");
        const expired = await StoreCartService.expireBySession(session.id);
        if (expired) log.info("expire.store_cart", { session_id: session.id, reason });
        break;
      }
      case "profile_product_order": {
        const order = await ProfileProductOrderStorage.getByStripeSession(pool, session.id);
        if (order && order.status === "pending") {
          await ProfileProductOrderStorage.markCanceled(pool, order.id_order);
          log.info("expire.order", { session_id: session.id, reason });
        }
        break;
      }
      case "casa_participant_order": {
        await CasaProductStorage.markOrderCanceled(pool, session.id);
        log.info("expire.casa", { session_id: session.id, reason });
        break;
      }
      case "casa_hologram": {
        const CasaHologramService = require("./CasaHologramService");
        const expired = await CasaHologramService.expireBySession(session.id);
        if (expired) log.info("expire.casa_hologram", { session_id: session.id, reason });
        break;
      }
      case "manifestation":
      case "clan_slot":
        // Sem linha pendente persistida (o registro só nasce na confirmação).
        break;
      case "community_slot": {
        const ex = await CommunityStorage.markSlotPurchaseExpiredBySession(
          pool,
          session.id
        );
        if (ex) log.info("expire.community_slot", { session_id: session.id, reason });
        break;
      }
      case "community_membership": {
        const ex = await CommunityMembershipService.expireBySession(session.id);
        if (ex) log.info("expire.community_membership", { session_id: session.id, reason });
        break;
      }
      case "vaquinha_sponsorship": {
        const VaquinhaService = require("./VaquinhaService");
        const ex = await VaquinhaService.expireSponsorshipBySession(session.id);
        if (ex) log.info("expire.vaquinha_sponsorship", { session_id: session.id, reason });
        break;
      }
      case "ads_impulso": {
        const AdsService = require("./AdsService");
        const ex = await AdsService.expireBySession(session.id);
        if (ex) log.info("expire.ads_impulso", { session_id: session.id, reason });
        break;
      }
      case "ads_wallet_topup": {
        const AdsWalletService = require("./AdsWalletService");
        const ex = await AdsWalletService.expireTopupBySession(session.id);
        if (ex) log.info("expire.ads_wallet_topup", { session_id: session.id, reason });
        break;
      }
      case "feed_bau": {
        const FeedBauService = require("./FeedBauService");
        const ex = await FeedBauService.expireBySession(session.id);
        if (ex) log.info("expire.feed_bau", { session_id: session.id, reason });
        break;
      }
      case "atendimento_ia": {
        const ex = await AtendimentoIaService.expireBySession(session.id);
        if (ex) log.info("expire.atendimento_ia", { session_id: session.id, reason });
        break;
      }
      case "mm_char_sale": {
        const ex = await require("./MeuMundoCharSaleCheckoutService").expireSession(session);
        if (ex && ex.ok) log.info("expire.mm_char_sale", { session_id: session.id, reason });
        break;
      }
      default: {
        // Ativação/assinatura.
        const sub = await ProfileSubscriptionStorage.findBySessionId(pool, session.id);
        if (sub && sub.status === "pending") {
          await ProfileSubscriptionStorage.updateBySessionId(pool, session.id, {
            status: "expired",
          });
          log.info("expire.subscription", { session_id: session.id, reason });
        }
      }
    }
  } catch (err) {
    log.error("expire.fail", { session_id: session.id, reason, message: err.message });
  }
}

/**
 * O switch de roteamento de eventos. Separado de processEvent para que o
 * controle de idempotência/retry (claim → done/failed) e a reconciliação
 * (reprocessEvent) compartilhem exatamente a mesma lógica de despacho.
 */
async function dispatchEvent(event) {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      // Métodos assíncronos (Pix/boleto): o completed chega com payment_status
      // "unpaid" ANTES do dinheiro cair. A entrega acontece só no
      // async_payment_succeeded — sem este guard, ativaríamos perfil/poléns/
      // pedido sem pagamento confirmado.
      if (session.payment_status === "unpaid") {
        log.info("checkout.completed.awaiting_async_payment", {
          session_id: session.id,
          meta_type: session.metadata?.type || null,
        });
        break;
      }
      await fulfillCheckoutSession(session);
      break;
    }
    case "checkout.session.async_payment_succeeded": {
      await fulfillCheckoutSession(event.data.object);
      break;
    }
    case "checkout.session.async_payment_failed": {
      const session = event.data.object;
      // Pagamento assíncrono falhou (ex.: Pix não pago no prazo). Limpa o
      // registro pendente para o comprador não ver "processando" eternamente.
      log.warn("checkout.async_payment_failed", {
        session_id: session.id,
        meta_type: session.metadata?.type || null,
      });
      await expireCheckoutSession(session, "async_payment_failed");
      break;
    }
    case "checkout.session.expired": {
      const session = event.data.object;
      // Session abandonada/expirada sem pagamento — libera estoque/slot e
      // marca o pendente como expirado.
      log.info("checkout.session.expired", {
        session_id: session.id,
        meta_type: session.metadata?.type || null,
      });
      await expireCheckoutSession(session, "expired");
      break;
    }
    case "invoice.payment_succeeded":
    case "invoice.paid":
      await handleInvoicePaid(pool, event.data.object);
      break;
    case "invoice.payment_failed":
      await handleInvoiceFailed(pool, event.data.object);
      break;
    case "customer.subscription.deleted":
      await handleSubscriptionDeleted(pool, event.data.object);
      break;
    case "charge.refunded": {
      const charge = event.data.object;
      // Livro (B2): estorno de receita própria vira REFUND com imposto
      // negativo, antes da cadeia de handlers (que para no primeiro que trata).
      try {
        await OwnRevenueLedgerHook.recordOwnRevenueRefund(charge);
      } catch (err) {
        log.error("ledger.refund_record_fail", { charge_id: charge.id, message: err.message });
        throw err;
      }
      // A7: venda de personagem do Meu Mundo (pedido achado pelo id do pagamento Asaas).
      const charSaleResult = await require("./MeuMundoCharSaleCheckoutService").handleChargeRefunded(charge);
      if (charSaleResult && !charSaleResult.ignored) break;
      // ⚠️ O CARRINHO VEM ANTES DA LOJA AVULSA (mig 271): os pedidos-filhos não
      // carregam a referência de pagamento, mas se algum dia carregarem, a
      // Loja avulsa trataria UM filho e deixaria os outros pagos.
      const StoreCartService = require("./StoreCartService");
      const storeCartResult = await StoreCartService.handleChargeRefunded(charge);
      if (storeCartResult && !storeCartResult.ignored) break;
      const productOrderResult = await ProfileProductOrderService.handleChargeRefunded(charge);
      if (productOrderResult && !productOrderResult.ignored) break;
      const casaResult = await CasaParticipantService.handleChargeRefunded(charge);
      if (casaResult && !casaResult.ignored) break;
      const CasaHologramService = require("./CasaHologramService");
      const hologramResult = await CasaHologramService.handleChargeRefunded(charge);
      if (hologramResult && !hologramResult.ignored) break;
      const BookingPayoutService = require("./BookingPayoutService");
      const bookingResult = await BookingPayoutService.handleChargeRefunded(charge);
      if (bookingResult && !bookingResult.ignored) break;
      const polenResult = await PolenProductService.handleChargeRefunded(charge);
      if (polenResult && !polenResult.ignored) break;
      const xpBoostResult = await XpBoostService.handleChargeRefunded(charge);
      if (xpBoostResult && !xpBoostResult.ignored) break;
      const FunctionStoreService = require("./FunctionStoreService");
      const functionStoreResult = await FunctionStoreService.handleChargeRefunded(charge);
      if (functionStoreResult && !functionStoreResult.ignored) break;
      const SpaceSlotService = require("./SpaceSlotService");
      const spaceSlotResult = await SpaceSlotService.handleChargeRefunded(charge);
      if (spaceSlotResult && !spaceSlotResult.ignored) break;
      const CommunityListingService = require("./CommunityListingService");
      const condoSlotResult = await CommunityListingService.handleChargeRefunded(charge);
      if (condoSlotResult && !condoSlotResult.ignored) break;
      const VerificationService = require("./VerificationService");
      const verifiedResult = await VerificationService.handleChargeRefunded(charge);
      if (verifiedResult && !verifiedResult.ignored) break;
      const BankAccessService = require("./BankAccessService");
      const bankRefund = await BankAccessService.handleChargeRefunded(charge);
      if (bankRefund && !bankRefund.ignored) break;
      const CommunityDeliveryService = require("./CommunityDeliveryService");
      const deliveryResult = await CommunityDeliveryService.handleChargeRefunded(charge);
      if (deliveryResult && !deliveryResult.ignored) break;
      const CommunityListingOrderService = require("./CommunityListingOrderService");
      const listingOrderResult = await CommunityListingOrderService.handleChargeRefunded(charge);
      if (listingOrderResult && !listingOrderResult.ignored) break;
      const AcademyFeeService = require("./AcademyFeeService");
      const academyFeeResult = await AcademyFeeService.handleChargeRefunded(charge);
      if (academyFeeResult && !academyFeeResult.ignored) break;
      const premiumResult = await PremiumService.handleChargeRefunded(charge);
      if (premiumResult && !premiumResult.ignored) break;
      const CoursesService = require("./CoursesService");
      const courseResult = await CoursesService.handleChargeRefunded(charge);
      if (courseResult && !courseResult.ignored) break;
      const VaquinhaService = require("./VaquinhaService");
      const vaquinhaResult = await VaquinhaService.handleChargeRefunded(charge);
      if (vaquinhaResult && !vaquinhaResult.ignored) break;
      const FeedBauService = require("./FeedBauService");
      const bauResult = await FeedBauService.handleChargeRefunded(charge);
      if (bauResult && !bauResult.ignored) break;
      const AdsService = require("./AdsService");
      const adsResult = await AdsService.handleChargeRefunded(charge);
      if (adsResult && !adsResult.ignored) break;
      const membershipResult = await CommunityMembershipService.handleChargeRefunded(charge);
      if (membershipResult && !membershipResult.ignored) break;
      const atendimentoIaResult = await AtendimentoIaService.handleChargeRefunded(charge);
      if (atendimentoIaResult && !atendimentoIaResult.ignored) break;
      const CommunitySiteService = require("./CommunitySiteService");
      const siteSetupResult = await CommunitySiteService.handleSetupRefunded(charge);
      if (siteSetupResult && !siteSetupResult.ignored) break;
      await handleChargeRefunded(pool, charge);
      break;
    }
    default:
      log.debug("unhandled.event", { type: event.type });
  }
}

/**
 * Processa um evento Stripe já verificado. At-least-once via
 * tb_stripe_webhook_event: o evento é reivindicado como 'pending', e só vira
 * 'done' se o despacho terminar sem erro. Se estourar, fica 'failed' e o
 * retry do Stripe (ou o admin) reprocessa — em vez de perder o pagamento.
 */
async function processEvent(event) {
  const { duplicate } = await StripeWebhookEventStorage.claim(pool, {
    event_id: event.id,
    event_type: event.type,
    payload: event,
  });

  if (duplicate) {
    log.info("duplicate.skip", { event_id: event.id, type: event.type });
    return { duplicate: true };
  }

  try {
    await dispatchEvent(event);
    await StripeWebhookEventStorage.markDone(pool, event.id);
    return { ok: true };
  } catch (err) {
    await StripeWebhookEventStorage.markFailed(pool, event.id, err.message);
    // Re-lança: o controller devolve 500, o Stripe re-tenta e o claim
    // re-reivindica a linha 'failed' para uma nova tentativa.
    throw err;
  }
}

/**
 * Reprocessa um evento já armazenado (botão admin / reconciliação). Usa o
 * payload persistido. Marca 'done' em caso de sucesso, 'failed' caso contrário.
 */
async function reprocessEvent(event_id) {
  const row = await StripeWebhookEventStorage.getByEventId(pool, event_id);
  if (!row) return { error: "event_not_found" };
  try {
    await dispatchEvent(row.payload);
    await StripeWebhookEventStorage.markDone(pool, event_id);
    return { ok: true, event_id };
  } catch (err) {
    await StripeWebhookEventStorage.markFailed(pool, event_id, err.message);
    return { error: err.message, event_id };
  }
}

module.exports = {
  processEvent,
  reprocessEvent,
  fulfillCheckoutSession,
  // Exportado para o webhook do MERCADO PAGO: uma cobranca cancelada la precisa
  // liberar o mesmo estoque, o mesmo slot de agenda e o mesmo pendente que uma
  // checkout session expirada do Stripe. Dois caminhos de expiracao
  // divergiriam no primeiro fluxo novo.
  expireCheckoutSession,
  dispatchEvent,
  // Exportados para teste: a precedência vínculo × cupom é a regra de negócio
  // do programa de afiliados e precisa ser verificável isoladamente.
  resolveAttribution,
  resolveSellerUserId,
};
