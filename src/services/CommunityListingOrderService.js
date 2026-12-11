// src/services/CommunityListingOrderService.js
//
// VENDER DENTRO DA VITRINE (mig 249) — o checkout vizinho-a-vizinho.
//
// Até aqui o anúncio da mig 198 NÃO VENDIA: ele tinha um campo `contact` e a
// venda acontecia fora da plataforma. O pedido do Alex — "uma venda foi feita
// de um serviço ou produto; se precisar que alguém busque na recepção, quem
// comprou pode pagar R$3 a mais" — pressupunha um checkout que não existia.
//
// ─── ⚠️ O HOLDBACK DE 8 DIAS VOLTA A VALER AQUI ─────────────────────────────
//
// E é o OPOSTO do delivery (mig 248), de propósito. Não é uma inconsistência:
//
//   delivery  → serviço EM MÃOS no prédio, confirmado na hora. Não há
//               arrependimento de uma corrida que terminou, e segurar R$1,01
//               por oito dias mataria a feature.
//   venda     → compra de bem/serviço. CDC: 7 dias de arrependimento, e o
//               dinheiro precisa estar disponível para voltar.
//
// NÃO UNIFICAR OS DOIS. Quem "consertar" um deles por simetria está trocando
// uma decisão jurídica por elegância de código.
//
// ─── A DISPUTA É O QUE TORNA ISTO ENTREGÁVEL ────────────────────────────────
//
// Pôr dinheiro entre vizinhos sem um caminho de "não chegou / não era isso" é
// pior que não ter checkout: a plataforma vira a culpada de uma briga de
// corredor sem ter como resolvê-la. Abrir disputa CONGELA o repasse; quem
// decide é o ADMIN DA PLATAFORMA — não o síndico, que é vizinho dos dois lados.
//
// ─── O "+R$3" É UM ADD-ON DO MESMO CHECKOUT ─────────────────────────────────
//
// Quem compra marca "preciso que tragam" e paga `preço + entrega` DE UMA VEZ.
// Quando o pagamento cai, abre-se um chamado da mig 248 **já pago**
// (`id_listing_order` preenchido), e o aceite dele NÃO cobra de novo. Sem essa
// marca, o vizinho pagaria a entrega duas vezes.

const pool = require("../databases");
const CommunityListingOrderStorage = require("../storages/CommunityListingOrderStorage");
const CommunityListingStorage = require("../storages/CommunityListingStorage");
const CommunityDeliveryStorage = require("../storages/CommunityDeliveryStorage");
const StoreGovernanceService = require("./StoreGovernanceService");
const NotificationService = require("./NotificationService");
const PaymentGateway = require("../integrations/payments");
const { providerOf } = require("../integrations/payments/contract");
const { isFullRefund } = require("../utils/refunds");
// A4 (mig 338): a venda com retenção de 8 dias vale em toda comunidade.
const { vitrineContext: territorialContext } = require("../utils/vitrineCommunity");
const { isTerritorialKind } = require("../utils/territorialCommunity");
const {
  getListingSettings,
  platformFeeFor,
  computeOrder,
} = require("../utils/listingOrder");
const {
  estimateProcessorFee,
  getDeliveryType,
  isDeliveryKind,
  deliveryPlatformFee: deliveryPlatformFeeFor,
} = require("../utils/deliveryPricing");
const { createLogger, runWithLogs } = require("../utils/logger");
const realtime = require("../realtime/socket");
const StoreEscrow = require("./payments/StoreEscrowService");

const log = createLogger("CommunityListingOrderService");

const FLAG = "vitrine_venda";
const MAX_NOTE = 500;
const DISPUTE_REASONS = ["not_received", "not_as_described", "other"];

// ─── A11: TRILHO DE CUSTÓDIA ─────────────────────────────────────────────────
// Rota de `community_listing_order` em `asaas_escrow` = Pix emitido pela
// SUBCONTA de quem vende, com split da taxa da plataforma, e o dinheiro fica
// em garantia (tb_escrow_hold) até o EscrowGuard liberar. Não há repasse com
// holdback nesse trilho: o dinheiro não passa pela conta da empresa. A
// contestação congela a GARANTIA (DisputeService), não um repasse.
//
// ⚠️ A ENTREGA "+R$3" FICA FORA DESSE PIX. Ela é dinheiro do entregador, que
// nem existe na hora da compra; somá-la à cobrança do vendedor deixaria o
// dinheiro de um terceiro na subconta errada. No trilho novo o chamado de
// entrega abre SEM pagamento e o fluxo da entrega cobra no aceite.
const FLOW = "community_listing_order";
const PAID_STATES = ["paid", "delivered", "disputed", "completed"];
/** O motivo vira o texto da contestação da garantia (o DisputeService pede ≥ 10 letras). */
const DISPUTE_REASON_TEXT = {
  not_received: "Não recebi o pedido",
  not_as_described: "Não era o que foi anunciado",
  other: "Outro problema com o pedido",
};

function communityIdOf(params) {
  return params?.id_profile || params?.id_community || null;
}

function clean(value, max) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.slice(0, max);
}

function push(userIds, payload) {
  try {
    for (const id of new Set((userIds || []).filter(Boolean).map(String))) {
      realtime.emitToUser(id, "listing-order:changed", payload);
    }
  } catch {
    /* realtime é best-effort */
  }
}

class CommunityListingOrderService {
  /**
   * ⚠️ A FLAG BARRA COMPRAR, NUNCA CONCLUIR. Desligar o kill-switch segura o
   * que ainda não nasceu; prender um pedido já pago faria o dinheiro do vizinho
   * ficar parado porque o admin apertou um interruptor.
   */
  static async _ctx(id_user, params, { require: level = "resident", checkFlag = true } = {}) {
    const ctx = await territorialContext(pool, id_user, communityIdOf(params), { require: level });
    if (ctx.error) return ctx;
    if (checkFlag) {
      const FeatureFlagService = require("./FeatureFlagService");
      let enabled = true;
      try {
        enabled = await FeatureFlagService.isEnabled(FLAG);
      } catch {
        enabled = true; // fail-open, como o requireFeature
      }
      if (!enabled) {
        return { error: "Recurso indisponível no momento.", statusCode: 403, feature_disabled: FLAG };
      }
    }
    return ctx;
  }

  /* ------------------------------- checkout ------------------------------- */

  static async checkout(user, params, body) {
    return runWithLogs(
      log,
      "checkout",
      () => ({ id_user: user?.id_user, id_listing: params?.id_listing }),
      async () => {
        const ctx = await this._ctx(user?.id_user, params, { require: "resident" });
        if (ctx.error) return ctx;

        const listing = await CommunityListingStorage.getById(
          pool,
          ctx.community.id_profile,
          params.id_listing
        );
        // A1-24/A2: só vende o que a vitrine MOSTRA (ativo E pago em dia).
        // Rascunho (paid_until nulo) e anúncio vencido não vendem pelo id.
        if (!listing || !listing.is_live) {
          return { error: "Anúncio não encontrado.", statusCode: 404 };
        }
        if (String(listing.id_user) === String(user.id_user)) {
          // Comprar de si mesmo é um pedido que nasce para ser cancelado — e,
          // pior, uma forma de mover dinheiro em círculo pagando só a tarifa.
          return { error: "Este anúncio é seu.", statusCode: 400 };
        }
        const price = Number(listing.price_cents);
        if (!Number.isFinite(price) || price <= 0) {
          // Anúncio sem preço é convite para conversar, não para comprar. O
          // front já esconde o botão; aqui é a porta que confirma.
          return {
            error: "Este anúncio não tem preço — fale com o vizinho pelo contato do anúncio.",
            statusCode: 400,
          };
        }

        // ── A11: o trilho de custódia ─────────────────────────────────────
        // Abaixo do mínimo da rota (D10) ou vendedor sem conta de recebimento
        // = "a combinar" entre vizinhos, pelo contato do anúncio.
        let escrow = null;
        const st = await StoreEscrow.checkoutState({
          flow: FLOW,
          sellerUserId: listing.id_user,
          amountCents: price,
        });
        if (st.rail === StoreEscrow.RAIL) {
          if (!st.available) return this._unavailableError(st);
          const buyer = await this._buyerOf(user.id_user);
          if (!buyer) return { error: "Conta não encontrada.", statusCode: 404 };
          const doc = StoreEscrow.cleanDocument(body?.buyer_document) || StoreEscrow.cleanDocument(buyer.cpf);
          if (!doc) return StoreEscrow.buyerDocumentError();
          escrow = { seller: st.seller, document: doc, buyer };
        }

        // ── o add-on "+R$3" ────────────────────────────────────────────────
        // O preço da entrega sai da MESMA tabela admin-editável do delivery
        // (mig 248). Um segundo lugar guardando esse número faria a vitrine
        // cobrar R$3 no dia em que o painel já dissesse R$4.
        let deliveryCents = 0;
        let deliveryKind = null;
        // Entrega entre vizinhos (mig 248) só existe onde há vizinhos.
        if (body?.delivery_kind && !isTerritorialKind(ctx.community.kind)) {
          return { error: "Entrega entre vizinhos só existe em condomínio e bairro.", statusCode: 400 };
        }
        if (body?.delivery_kind) {
          if (!isDeliveryKind(body.delivery_kind)) {
            return { error: "Tipo de entrega inválido.", statusCode: 400 };
          }
          const type = await getDeliveryType(pool, body.delivery_kind);
          if (!type) {
            return { error: "Esta entrega não está disponível agora.", statusCode: 400 };
          }
          deliveryKind = type.kind;
          // No trilho de custódia a entrega é cobrada à parte, no aceite.
          deliveryCents = escrow ? 0 : Number(type.price_cents) || 0;
        }

        const [settings, governance] = await Promise.all([
          getListingSettings(pool),
          StoreGovernanceService.getSettings(),
        ]);
        const platformFee = platformFeeFor(price, settings);
        const deliveryPlatformFee = deliveryPlatformFeeFor(deliveryCents, settings);
        const estimate = estimateProcessorFee(price + deliveryCents, governance);
        const money = computeOrder({
          priceCents: price,
          deliveryCents,
          platformFeeCents: platformFee,
          processorFeeCents: estimate.cents,
          deliveryPlatformFeeCents: deliveryPlatformFee,
        });
        if (money.shortfall_cents > 0) {
          // Não impede a compra: é sinal de preço mal calibrado para a tarifa
          // vigente, e quem perde é a plataforma, não o vizinho.
          log.warn("listing_order.shortfall", {
            id_listing: listing.id_listing,
            shortfall_cents: money.shortfall_cents,
          });
        }

        // (1) o pedido nasce ANTES da rede — a mesma ordem do PaymentGateway.
        // Invertido, uma falha no meio da criação da cobrança deixaria o
        // checkout de pé no gateway sem linha nenhuma aqui.
        const order = await CommunityListingOrderStorage.create(pool, {
          id_listing: listing.id_listing,
          id_community: ctx.community.id_profile,
          id_buyer: user.id_user,
          id_seller: listing.id_user,
          listing_title: listing.title,
          listing_kind: listing.kind,
          price_cents: price,
          delivery_cents: deliveryCents,
          delivery_kind: deliveryKind,
          amount_cents: money.amount_cents,
          platform_fee_cents: money.platform_fee_cents,
          delivery_platform_fee_cents: money.delivery_platform_fee_cents,
          processor_fee_cents: money.processor_fee_cents,
          processor_fee_source: estimate.source,
          seller_cents: money.seller_cents,
          courier_cents: money.courier_cents,
          note: clean(body?.note, MAX_NOTE),
        });

        if (escrow) {
          return this._chargeEscrow({ order, user, escrow, listing, community: ctx.community, money });
        }

        try {
          const frontend = String(process.env.FRONTEND_URL || "https://freelandoo.com.br").replace(
            /\/$/,
            ""
          );
          const back = `${frontend}/comunidades/${ctx.community.id_profile}/compras`;
          const session = await PaymentGateway.createCheckout({
            amount_cents: money.amount_cents,
            currency: "BRL",
            productName: `${listing.title} — ${ctx.community.display_name}`,
            customerEmail: user.email || undefined,
            clientReferenceId: user.id_user,
            successUrl: `${back}?compra=success&session_id={CHECKOUT_SESSION_ID}`,
            cancelUrl: `${back}?compra=cancel`,
            metadata: {
              type: "community_listing_order",
              user_id: user.id_user,
              id_community: ctx.community.id_profile,
              id_order: String(order.id_order),
            },
          });

          const charged = await CommunityListingOrderStorage.attachCharge(pool, order.id_order, {
            provider: providerOf(session),
            session_id: session.id,
            provider_ref: session.provider_ref || session.id,
            checkout_url: session.url || null,
          });

          return { order: charged, checkout_url: session.url, session_id: session.id };
        } catch (err) {
          log.error("listing_order.charge.fail", {
            id_order: order.id_order,
            message: err?.message,
          });
          await CommunityListingOrderStorage.markCanceled(pool, order.session_id || "");
          return { error: "Não foi possível iniciar o pagamento. Tente de novo.", statusCode: 502 };
        }
      }
    );
  }

  /* -------------------------------- leitura ------------------------------- */

  static async listMine(user, params, query) {
    return runWithLogs(log, "listMine", () => ({ id_user: user?.id_user }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const id_community = communityIdOf(params);
      const [bought, sold, payouts, summary] = await Promise.all([
        CommunityListingOrderStorage.listForUser(pool, user.id_user, {
          role: "buyer",
          id_community,
          limit: query?.limit,
        }),
        CommunityListingOrderStorage.listForUser(pool, user.id_user, {
          role: "seller",
          id_community,
          limit: query?.limit,
        }),
        CommunityListingOrderStorage.listPayoutsForSeller(pool, user.id_user, { limit: 50 }),
        CommunityListingOrderStorage.summaryForSeller(pool, user.id_user),
      ]);
      // ⚠️ A URL DE PAGAMENTO SÓ VAI PARA QUEM COMPROU. Ela é uma sessão de
      // checkout no nome dele; no lado do vendedor, ela seria um link para
      // pagar a própria venda.
      // A11: o CPF de quem paga não sai para ninguém (nem o Pix para quem vende).
      return {
        bought: bought.map((o) => ({ ...o, buyer_document: undefined })),
        sold: sold.map((o) => ({ ...o, checkout_url: undefined, pix_payload: undefined, buyer_document: undefined })),
        payouts,
        summary,
      };
    });
  }

  /* ------------------------ entrega e confirmação ------------------------- */

  static async markDelivered(user, params) {
    return runWithLogs(
      log,
      "markDelivered",
      () => ({ id_user: user?.id_user, id_order: params?.id_order }),
      async () => {
        const ctx = await this._ctx(user?.id_user, params, {
          require: "resident",
          checkFlag: false,
        });
        if (ctx.error) return ctx;

        const settings = await getListingSettings(pool);
        const now = new Date();
        const row = await CommunityListingOrderStorage.markDelivered(
          pool,
          params.id_order,
          user.id_user,
          {
            delivered_at: now,
            confirm_due_at: new Date(now.getTime() + settings.confirm_days * 86400000),
          }
        );
        if (!row) {
          return {
            error: "Só quem vendeu marca a entrega, e só depois do pagamento.",
            statusCode: 403,
          };
        }
        this._notify(row, "listing_order_paid", row.id_buyer, user.id_user).catch(() => {});
        push([row.id_buyer, row.id_seller], { id_order: row.id_order, status: row.status });
        // A11: o CPF de quem pagou não vai para quem vende.
        return { order: { ...row, buyer_document: undefined, pix_payload: undefined } };
      }
    );
  }

  /** Quem COMPROU confirma que recebeu → começa a contar o holdback. */
  static async confirm(user, params) {
    return runWithLogs(
      log,
      "confirm",
      () => ({ id_user: user?.id_user, id_order: params?.id_order }),
      async () => {
        const ctx = await this._ctx(user?.id_user, params, {
          require: "resident",
          checkFlag: false,
        });
        if (ctx.error) return ctx;

        const order = await CommunityListingOrderStorage.getById(pool, params.id_order);
        if (!order || String(order.id_community) !== String(ctx.community.id_profile)) {
          return { error: "Pedido não encontrado.", statusCode: 404 };
        }
        if (String(order.id_buyer) !== String(user.id_user)) {
          return { error: "Só quem comprou pode confirmar.", statusCode: 403 };
        }

        const done = await CommunityListingOrderStorage.markCompleted(pool, params.id_order, {
          completed_at: new Date(),
        });
        if (!done) {
          return {
            error:
              order.status === "disputed"
                ? "Este pedido está em disputa — espere a decisão."
                : "Este pedido ainda não foi marcado como entregue.",
            statusCode: 409,
          };
        }
        this._notify(done, "listing_order_confirmed", done.id_seller, user.id_user).catch(() => {});
        push([done.id_buyer, done.id_seller], { id_order: done.id_order, status: done.status });
        return { order: done };
      }
    );
  }

  /* -------------------------------- disputa ------------------------------- */

  static async openDispute(user, params, body) {
    return runWithLogs(
      log,
      "openDispute",
      () => ({ id_user: user?.id_user, id_order: params?.id_order }),
      async () => {
        const ctx = await this._ctx(user?.id_user, params, {
          require: "resident",
          checkFlag: false,
        });
        if (ctx.error) return ctx;

        const order = await CommunityListingOrderStorage.getById(pool, params.id_order);
        if (!order || String(order.id_community) !== String(ctx.community.id_profile)) {
          return { error: "Pedido não encontrado.", statusCode: 404 };
        }
        if (String(order.id_buyer) !== String(user.id_user)) {
          return { error: "Só quem comprou pode abrir uma disputa.", statusCode: 403 };
        }
        // ⚠️ A JANELA DA DISPUTA É A DO HOLDBACK. Depois que o dinheiro foi
        // liberado, não há o que congelar — e prometer disputa fora da janela
        // seria um botão que aceita o clique e não faz nada.
        const escrowRail = order.payment_rail === StoreEscrow.RAIL;
        if (!escrowRail) {
          const payout = await CommunityListingOrderStorage.getPayoutByOrder(pool, order.id_order);
          if (payout && payout.status !== "aguardando") {
            return {
              error: "O prazo de contestação deste pedido já passou. Fale com o suporte.",
              statusCode: 409,
            };
          }
        }
        // ⚠️ `completed` ESTÁ NA LISTA, e a ausência dele era um buraco de UM
        // DIA INTEIRO. A confirmação vence em 7 dias (o pedido conclui sozinho)
        // e o holdback só termina em 8: entre um e outro existe um dia em que o
        // dinheiro ainda está retido e o comprador — justamente o que não
        // confirmou porque nada chegou — ficava sem poder contestar. Quem manda
        // na janela é o REPASSE (a checagem logo acima), não o status do
        // pedido.
        if (!["paid", "delivered", "disputed", "completed"].includes(order.status)) {
          return { error: "Este pedido não pode ser contestado.", statusCode: 409 };
        }

        const reason = DISPUTE_REASONS.includes(body?.reason) ? body.reason : "other";
        if (escrowRail) {
          // A11: quem manda na janela é a GARANTIA. Congelá-la primeiro: se o
          // prazo dela passou, nada de linha de disputa que não segura nada.
          const frozen = await this._freezeHold(user.id_user, order, reason, body?.detail);
          if (frozen.error) return frozen;
        }
        const dispute = await CommunityListingOrderStorage.openDispute(pool, {
          id_order: order.id_order,
          id_opener: user.id_user,
          reason,
          detail: clean(body?.detail, 1000),
        });
        await CommunityListingOrderStorage.markDisputed(pool, order.id_order);

        this._notify(order, "listing_order_disputed", order.id_seller, user.id_user).catch(() => {});
        push([order.id_buyer, order.id_seller], { id_order: order.id_order, status: "disputed" });
        return { dispute };
      }
    );
  }

  /** A fila do admin da PLATAFORMA (não do síndico — ver o cabeçalho). */
  static async listDisputes() {
    return runWithLogs(log, "listDisputes", () => ({}), async () => {
      const items = await CommunityListingOrderStorage.listOpenDisputes(pool);
      return { disputes: items };
    });
  }

  /**
   * O veredito.
   *
   * `refund`  → o dinheiro volta INTEIRO ao comprador e o repasse é revertido.
   * `release` → a venda segue e o repasse é liberado na hora (o holdback já
   *             cumpriu o papel dele: o caso foi olhado por gente).
   */
  static async decideDispute(admin, params, body) {
    return runWithLogs(
      log,
      "decideDispute",
      () => ({ id_user: admin?.id_user, id_dispute: params?.id_dispute, verdict: body?.verdict }),
      async () => {
        const verdict = body?.verdict === "refund" ? "refund" : "release";
        const r = await pool.query(
          `SELECT d.*, o.provider_ref, o.id_order, o.id_buyer, o.id_seller, o.payment_rail
             FROM public.tb_community_listing_dispute d
             JOIN public.tb_community_listing_order o ON o.id_order = d.id_order
            WHERE d.id_dispute = $1 AND d.status = 'open'
            LIMIT 1`,
          [params.id_dispute]
        );
        const dispute = r.rows[0];
        if (!dispute) return { error: "Disputa não encontrada ou já decidida.", statusCode: 404 };

        if (dispute.payment_rail === StoreEscrow.RAIL) {
          // A11: a decisão vai para a GARANTIA, que executa no gateway
          // (`finish` ou estorno pela subconta). O estorno volta pelo webhook,
          // e é ele que marca o pedido devolvido e estorna no livro — marcar
          // aqui faria o webhook achar o pedido já devolvido e pular o livro.
          const out = await this._decideHold(admin?.id_user, dispute.id_order, verdict, body?.note);
          if (out.error) return out;
          if (verdict === "release") {
            await CommunityListingOrderStorage.undispute(pool, dispute.id_order);
            await CommunityListingOrderStorage.markCompleted(pool, dispute.id_order, {
              completed_at: new Date(),
            });
          }
        } else if (verdict === "refund") {
          if (dispute.provider_ref) {
            try {
              // ⚠️ O ESTORNO SAI DA INTENÇÃO (`provider_ref`), nunca do
              // prefixo do id: `sub_` colide entre Stripe e Asaas.
              await PaymentGateway.refund({ provider_ref: dispute.provider_ref });
            } catch (err) {
              log.error("dispute.refund.fail", {
                id_order: dispute.id_order,
                message: err?.message,
              });
              return { error: "Não foi possível estornar no gateway.", statusCode: 502 };
            }
          }
          await CommunityListingOrderStorage.revertPayout(pool, dispute.id_order);
          await CommunityListingOrderStorage.markRefunded(pool, dispute.id_order);
        } else {
          await CommunityListingOrderStorage.undispute(pool, dispute.id_order);
          await CommunityListingOrderStorage.markCompleted(pool, dispute.id_order, {
            completed_at: new Date(),
          });
          await CommunityListingOrderStorage.approvePayout(pool, dispute.id_order);
        }

        const decided = await CommunityListingOrderStorage.decideDispute(pool, params.id_dispute, {
          status: verdict === "refund" ? "refunded" : "released",
          decided_by: admin?.id_user || null,
          decision_note: clean(body?.note, 1000),
        });

        const order = await CommunityListingOrderStorage.getById(pool, dispute.id_order);
        for (const target of [dispute.id_buyer, dispute.id_seller]) {
          this._notify(order, "listing_order_resolved", target, admin?.id_user).catch(() => {});
        }
        push([dispute.id_buyer, dispute.id_seller], {
          id_order: dispute.id_order,
          status: order?.status,
        });
        return { dispute: decided, order };
      }
    );
  }

  /* -------------------------------- webhook ------------------------------- */

  /**
   * O pagamento caiu.
   *
   * ⚠️ IDEMPOTENTE POR SESSION ID. A reentrega do webhook (at-least-once) sai
   * por `{ already: true }` — nunca abrindo uma segunda entrega nem um segundo
   * repasse.
   *
   * ⚠️ E A ORDEM É: apura a tarifa → recalcula os DOIS líquidos → escreve o
   * repasse. É o repasse que vira saque; rodando antes, a venda ficaria certa e
   * o dinheiro errado. Mesma ordem do `BookingService`.
   */
  static async confirmStripeSession(session) {
    // A11: pedido nascido no trilho de custódia segue o caminho dele (garantia
    // + livro; sem tarifa a apurar, sem repasse, entrega cobrada à parte).
    const pre = await CommunityListingOrderStorage.getBySession(pool, session.id);
    if (pre && pre.payment_rail === StoreEscrow.RAIL) return this._confirmEscrow(session);

    const paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || null;

    const row = await CommunityListingOrderStorage.markPaid(pool, session.id, paymentIntentId);
    if (!row) {
      const existing = await CommunityListingOrderStorage.getBySession(pool, session.id);
      if (existing && existing.status !== "pending") return { already: true };
      return { error: "Pedido não encontrado para esta sessão." };
    }

    let order = row;
    try {
      const fee = await PaymentGateway.getChargeFee(paymentIntentId || row.provider_ref);
      const cents = Number(fee?.fee_cents);
      if (Number.isFinite(cents)) {
        const money = computeOrder({
          priceCents: row.price_cents,
          deliveryCents: row.delivery_cents,
          platformFeeCents: row.platform_fee_cents,
          processorFeeCents: Math.max(0, Math.round(cents)),
          deliveryPlatformFeeCents: row.delivery_platform_fee_cents,
        });
        const updated = await CommunityListingOrderStorage.applyProcessorFee(pool, row.id_order, {
          fee_cents: money.processor_fee_cents,
          seller_cents: money.seller_cents,
          courier_cents: money.courier_cents,
        });
        if (updated) {
          order = updated;
          log.info("listing_order.processor_fee.applied", {
            id_order: row.id_order,
            estimated_cents: Number(row.processor_fee_cents) || 0,
            real_cents: money.processor_fee_cents,
            seller_cents: money.seller_cents,
            courier_cents: money.courier_cents,
          });
        }
      } else {
        log.warn("listing_order.processor_fee.unavailable", { id_order: row.id_order });
      }
    } catch (err) {
      // Falha de apuração não derruba a confirmação de um pagamento que já
      // aconteceu — a venda vale, e o repasse sai na estimativa.
      log.warn("listing_order.processor_fee.fail", {
        id_order: row.id_order,
        message: err?.message,
      });
    }

    // ── o repasse, com HOLDBACK ───────────────────────────────────────────
    try {
      const settings = await getListingSettings(pool);
      await CommunityListingOrderStorage.createPayout(pool, {
        id_order: order.id_order,
        id_community: order.id_community,
        id_seller: order.id_seller,
        listing_title: order.listing_title,
        charge_cents: Number(order.amount_cents) || 0,
        platform_fee_cents: Number(order.platform_fee_cents) || 0,
        processor_fee_cents: Number(order.processor_fee_cents) || 0,
        net_cents: Number(order.seller_cents) || 0,
        available_at: new Date(Date.now() + settings.holdback_days * 86400000),
      });
    } catch (err) {
      log.error("listing_order.payout.fail", { id_order: order.id_order, message: err?.message });
    }

    // ── o "+R$3": um chamado de entrega JÁ PAGO ───────────────────────────
    if (Number(order.delivery_cents) > 0 && order.delivery_kind && !order.id_delivery) {
      try {
        await this._openPaidDelivery(order);
      } catch (err) {
        log.error("listing_order.delivery.fail", {
          id_order: order.id_order,
          message: err?.message,
        });
      }
    }

    this._notify(order, "listing_order_new", order.id_seller, order.id_buyer).catch(() => {});
    push([order.id_buyer, order.id_seller], { id_order: order.id_order, status: order.status });
    return { order };
  }

  static async expireBySession(session_id) {
    const row = await CommunityListingOrderStorage.markCanceled(pool, session_id);
    return !!row;
  }

  static async handleChargeRefunded(charge) {
    const paymentIntentId =
      typeof charge.payment_intent === "string"
        ? charge.payment_intent
        : charge.payment_intent?.id || null;
    if (!paymentIntentId) return { ignored: true };

    const order = await CommunityListingOrderStorage.getByProviderRef(pool, paymentIntentId);
    if (!order) return { ignored: true };

    if (!isFullRefund(charge)) {
      log.warn("listing_order.refund.partial_ignored", {
        id_order: order.id_order,
        amount_refunded: charge.amount_refunded,
      });
      return { handled: false, partial: true };
    }
    if (order.refunded_at) return { handled: true, duplicate: true };

    if (order.payment_rail === StoreEscrow.RAIL) {
      // A11: devolvido = pedido devolvido + estorno no livro (só se tinha sido
      // pago: o Pix devolvido de um pedido que já estava cancelado não entrou
      // no livro). A garantia o webhook do estorno fecha.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const wasPaid = PAID_STATES.includes(order.status);
        const done = await CommunityListingOrderStorage.markRefunded(client, order.id_order);
        if (done && wasPaid) {
          await StoreEscrow.reverseSale(client, {
            flow: FLOW,
            sourceId: order.id_order,
            refundCents: Number(order.amount_cents) || 0,
          });
        }
        await client.query(
          `UPDATE public.tb_community_listing_dispute
              SET status = 'refunded', decided_at = COALESCE(decided_at, NOW())
            WHERE id_order = $1 AND status = 'open'`,
          [order.id_order]
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
      log.info("listing_order.refunded", { id_order: order.id_order, rail: StoreEscrow.RAIL });
      push([order.id_buyer, order.id_seller], { id_order: order.id_order, status: "refunded" });
      return { handled: true };
    }

    await CommunityListingOrderStorage.revertPayout(pool, order.id_order);
    await CommunityListingOrderStorage.markRefunded(pool, order.id_order);
    log.info("listing_order.refunded", { id_order: order.id_order });
    return { handled: true };
  }

  /* ------------------------------- sweepers ------------------------------- */

  /**
   * Dois varredores no mesmo tique, porque eles guardam as duas pontas do
   * tempo da venda:
   *  (1) entregue e não confirmado no prazo → conclui sozinho;
   *  (2) holdback vencido → o repasse vira saldo sacável.
   *
   * ⚠️ O (2) PULA O QUE ESTÁ EM DISPUTA (a cláusula EXISTS do storage). Sem
   * ela, o dinheiro de uma briga aberta seria liberado quando o prazo batesse,
   * e a disputa seria um formulário que não segura nada.
   */
  static async sweep() {
    return runWithLogs(log, "sweep", () => ({}), async () => {
      const completed = await CommunityListingOrderStorage.releaseDueConfirmations(pool);
      for (const o of completed) {
        push([o.id_buyer, o.id_seller], { id_order: o.id_order, status: "completed" });
      }
      const released = await CommunityListingOrderStorage.releaseDuePayouts(pool);
      if (completed.length || released.length) {
        log.info("listing_order.sweep", {
          auto_completed: completed.length,
          payouts_released: released.length,
        });
      }
      return { completed: completed.length, released: released.length };
    });
  }

  /* ------------------------------- internos ------------------------------- */

  /**
   * Abre o chamado de entrega que o add-on pagou.
   *
   * ⚠️ ELE NASCE `payment_status = 'paid'` E COM `id_listing_order`. As duas
   * marcas importam: sem a primeira o `_createPayout` do delivery recusaria o
   * repasse por achar que ninguém pagou; sem a segunda, o ACEITE criaria uma
   * segunda cobrança e o vizinho pagaria a entrega duas vezes.
   *
   * O `courier_cents` já vem calculado do pedido (com a tarifa rateada), então
   * quem aceitar recebe exatamente o que a tela prometeu.
   */
  static async _openPaidDelivery(order) {
    const type = await getDeliveryType(pool, order.delivery_kind, { onlyActive: false });
    const minutes = Number(type?.expires_minutes) || 1440;
    const delivery = await CommunityDeliveryStorage.create(pool, {
      id_community: order.id_community,
      id_requester: order.id_buyer,
      kind: order.delivery_kind,
      price_cents: Number(order.delivery_cents) || 0,
      note: `${order.listing_title}`,
      expires_at: new Date(Date.now() + minutes * 60 * 1000),
    });
    await pool.query(
      `UPDATE public.tb_community_delivery_request
          SET id_listing_order = $2,
              payment_status = 'paid',
              payment_provider = $3,
              provider_ref = $4,
              processor_fee_cents = $5,
              processor_fee_source = $6,
              courier_cents = $7,
              platform_fee_cents = $8,
              updated_at = NOW()
        WHERE id_delivery = $1`,
      [
        delivery.id_delivery,
        order.id_order,
        order.payment_provider,
        order.provider_ref,
        Math.max(0, Number(order.processor_fee_cents) || 0),
        order.processor_fee_source || "fallback",
        Math.max(0, Number(order.courier_cents) || 0),
        Math.max(0, Number(order.delivery_platform_fee_cents) || 0),
      ]
    );
    await CommunityListingOrderStorage.attachDelivery(pool, order.id_order, delivery.id_delivery);
    log.info("listing_order.delivery_opened", {
      id_order: order.id_order,
      id_delivery: delivery.id_delivery,
    });
    return delivery;
  }

  /* ------------------------ A11: trilho de custódia ------------------------ */

  /** Fora do checkout = "a combinar" com o vizinho, pelo contato do anúncio. */
  static _unavailableError(st) {
    const err = StoreEscrow.unavailableError(st);
    if (st.reason === "min") {
      err.error = `Abaixo de R$ ${(st.minCents / 100).toFixed(2).replace(".", ",")} o pagamento não passa pela plataforma: combine com o vizinho pelo contato do anúncio.`;
    } else if (st.reason === "seller_receiving") {
      err.error = "Este vizinho ainda não configurou os recebimentos pela plataforma: combine pelo contato do anúncio.";
    }
    return err;
  }

  static async _buyerOf(id_user) {
    const r = await pool.query(`SELECT * FROM public.tb_user WHERE id_user = $1 LIMIT 1`, [id_user]);
    return r.rows[0] || null;
  }

  /**
   * O Pix na subconta de quem vende. O pedido já existe; a intenção nasce
   * antes da rede e vira a "sessão" do pedido. Falhou = pedido cancelado.
   */
  static async _chargeEscrow({ order, user, escrow, listing, community, money }) {
    const intent = await StoreEscrow.createIntent(pool, {
      flow: FLOW,
      idUser: user.id_user,
      amountCents: money.amount_cents,
      payload: {
        user_id: String(user.id_user),
        id_community: String(community.id_profile),
        id_order: String(order.id_order),
      },
    });
    await pool.query(
      `UPDATE public.tb_community_listing_order
          SET payment_rail = $2, buyer_document = $3, payment_provider = 'asaas',
              session_id = $4, updated_at = NOW()
        WHERE id_order = $1`,
      [order.id_order, StoreEscrow.RAIL, escrow.document, intent.id_payment_intent]
    );

    let created;
    try {
      created = await StoreEscrow.charge({
        intentId: intent.id_payment_intent,
        seller: escrow.seller,
        amountCents: money.amount_cents,
        platformFeeCents: money.platform_fee_cents,
        customer: {
          name: String(escrow.buyer.nome || "").trim() || "Comprador",
          ...(escrow.buyer.email || user.email ? { email: escrow.buyer.email || user.email } : {}),
          cpfCnpj: escrow.document,
        },
        description: `${listing.title} — ${community.display_name}`.slice(0, 200),
      });
    } catch (err) {
      log.error("listing_order.escrow_charge_fail", {
        id_order: order.id_order,
        code: (err && (err.code || err.statusCode)) || null,
      });
      await CommunityListingOrderStorage.markCanceled(pool, intent.id_payment_intent).catch(() => {});
      if (err && err.code === "invalid_document") return StoreEscrow.buyerDocumentError();
      return { error: "Não foi possível gerar o Pix. Tente de novo.", statusCode: 502 };
    }

    const r = await pool.query(
      `UPDATE public.tb_community_listing_order
          SET provider_ref = $2, checkout_url = $3, pix_payload = $4, updated_at = NOW()
        WHERE id_order = $1
        RETURNING *`,
      [order.id_order, created.id, created.payUrl, created.pix ? created.pix.payload : null]
    );
    return {
      order: r.rows[0] || order,
      checkout_url: created.payUrl,
      session_id: intent.id_payment_intent,
      pix: created.pix,
      rail: StoreEscrow.RAIL,
      // A entrega pedida é cobrada à parte, quando um vizinho aceitar.
      delivery_separate: !!order.delivery_kind,
    };
  }

  /**
   * Pago no trilho de custódia. Na MESMA transação: pedido pago + garantia
   * (tb_escrow_hold) + livro SALE (savepoint).
   *
   *   • já pago/devolvido → nada (reentrega do aviso);
   *   • `pending` → pago;
   *   • cancelado (o Pix vale o dia; o pedido sem pagamento cancela antes) →
   *     pago se o anúncio AINDA está no ar; senão devolve o Pix pela subconta,
   *     na hora (`refunded_late`).
   */
  static async _confirmEscrow(session) {
    const paymentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || null;
    const client = await pool.connect();
    let order = null;
    let refund = null;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT * FROM public.tb_community_listing_order WHERE session_id = $1 FOR UPDATE`,
        [session.id]
      );
      const o = rows[0];
      if (!o) {
        await client.query("COMMIT");
        return { error: "Pedido não encontrado para esta sessão." };
      }
      if (o.status !== "pending" && o.status !== "canceled") {
        await client.query("COMMIT");
        return { already: true };
      }
      let canConfirm = o.status === "pending";
      if (!canConfirm && !o.refunded_at) {
        const listing = await CommunityListingStorage.getById(client, o.id_community, o.id_listing);
        canConfirm = !!(listing && listing.is_live);
      }
      if (!canConfirm) {
        await client.query(
          `UPDATE public.tb_community_listing_order
              SET status = 'refunded', refunded_at = COALESCE(refunded_at, NOW()),
                  provider_ref = COALESCE($2, provider_ref), updated_at = NOW()
            WHERE id_order = $1`,
          [o.id_order, paymentId]
        );
        await client.query("COMMIT");
        refund = o;
      } else {
        const up = await client.query(
          `UPDATE public.tb_community_listing_order
              SET status = 'paid', paid_at = NOW(), canceled_at = NULL,
                  provider_ref = COALESCE($2, provider_ref), updated_at = NOW()
            WHERE id_order = $1
            RETURNING *`,
          [o.id_order, paymentId]
        );
        order = up.rows[0];
        await StoreEscrow.recordSale(client, {
          flow: FLOW,
          sourceId: order.id_order,
          sellerUserId: order.id_seller,
          buyerUserId: order.id_buyer,
          paymentId,
          grossCents: Number(order.amount_cents) || 0,
          platformFeeCents: Number(order.platform_fee_cents) || 0,
          itemRef: order.id_listing ? `community_listing:${order.id_listing}` : FLOW,
        });
        await client.query("COMMIT");
      }
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    if (refund) {
      log.warn("listing_order.paid_late_refund", { id_order: refund.id_order, status: refund.status });
      await StoreEscrow.refundPayment({
        sellerUserId: refund.id_seller,
        paymentId,
        description: "Anúncio fora do ar: pagamento devolvido",
        why: "listing_unavailable",
      });
      return { error: "refunded_late", id_order: refund.id_order };
    }

    if (order.delivery_kind && !order.id_delivery) {
      try {
        await this._openUnpaidDelivery(order);
      } catch (err) {
        log.error("listing_order.delivery.fail", { id_order: order.id_order, message: err?.message });
      }
    }
    this._notify(order, "listing_order_new", order.id_seller, order.id_buyer).catch(() => {});
    push([order.id_buyer, order.id_seller], { id_order: order.id_order, status: order.status });
    return { order };
  }

  /**
   * Trilho de custódia: o chamado de entrega nasce SEM pagamento e SEM
   * `id_listing_order` — é um chamado comum, cobrado no aceite pelo fluxo da
   * entrega (e estornado por ele se a corrida for solta). Com a marca de
   * pré-pago, o aceite não cobraria e ninguém pagaria o entregador.
   */
  static async _openUnpaidDelivery(order) {
    const type = await getDeliveryType(pool, order.delivery_kind);
    if (!type) {
      log.warn("listing_order.delivery.unavailable", { id_order: order.id_order, kind: order.delivery_kind });
      return null;
    }
    const minutes = Number(type.expires_minutes) || 1440;
    const delivery = await CommunityDeliveryStorage.create(pool, {
      id_community: order.id_community,
      id_requester: order.id_buyer,
      kind: type.kind,
      price_cents: Number(type.price_cents) || 0,
      note: `${order.listing_title}`,
      expires_at: new Date(Date.now() + minutes * 60 * 1000),
    });
    await CommunityListingOrderStorage.attachDelivery(pool, order.id_order, delivery.id_delivery);
    log.info("listing_order.delivery_opened", {
      id_order: order.id_order,
      id_delivery: delivery.id_delivery,
      prepaid: false,
    });
    return delivery;
  }

  static async _holdOf(id_order) {
    const r = await pool.query(
      `SELECT id_hold, status FROM public.tb_escrow_hold WHERE flow_type = $1 AND source_id = $2 LIMIT 1`,
      [FLOW, String(id_order)]
    );
    return r.rows[0] || null;
  }

  /** Erro do DisputeService → resposta do fluxo; outro erro sobe. */
  static _disputeErr(err) {
    if (err && err.name === "DisputeError") {
      return { error: err.message, statusCode: err.statusCode || 409, code: err.code };
    }
    throw err;
  }

  /** Comprador contesta: congela a garantia (o EscrowGuard não libera garantia DISPUTED). */
  static async _freezeHold(id_user, order, reason, detail) {
    const hold = await this._holdOf(order.id_order);
    if (!hold) return { error: "Este pedido não pode ser contestado.", statusCode: 409 };
    const DisputeService = require("./payments/DisputeService");
    const extra = clean(detail, 900);
    try {
      await DisputeService.openDispute(id_user, hold.id_hold, {
        reason: `${DISPUTE_REASON_TEXT[reason] || DISPUTE_REASON_TEXT.other}${extra ? `: ${extra}` : ""}`,
      });
    } catch (err) {
      return this._disputeErr(err);
    }
    return { ok: true };
  }

  /** Admin decide: a garantia executa (`finish` ou estorno pela subconta). */
  static async _decideHold(id_admin, id_order, verdict, note) {
    const hold = await this._holdOf(id_order);
    if (!hold) return { error: "Garantia deste pedido não encontrada.", statusCode: 409 };
    const DisputeService = require("./payments/DisputeService");
    try {
      const out = await DisputeService.decide(id_admin, hold.id_hold, {
        decision: verdict === "refund" ? "REFUND" : "RELEASE",
        note: clean(note, 500),
      });
      if (out && out.error) {
        // A decisão ficou gravada; a varredura do EscrowGuard executa de novo.
        log.warn("listing_order.hold_exec_pending", { id_order, code: out.error });
      }
      return { ok: true };
    } catch (err) {
      return this._disputeErr(err);
    }
  }

  static async _notify(order, type, recipient, actor) {
    if (!order || !recipient) return null;
    return NotificationService.notifyListingOrder({
      recipient_user_id: recipient,
      actor_user_id: actor || null,
      type,
      id_community: order.id_community,
      id_order: order.id_order,
      title: order.listing_title,
      amount_cents: order.amount_cents,
    });
  }
}

module.exports = CommunityListingOrderService;
