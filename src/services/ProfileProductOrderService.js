const pool = require("../databases");
const ProfileProductStorage = require("../storages/ProfileProductStorage");
const ProfileProductOrderStorage = require("../storages/ProfileProductOrderStorage");
const SellerBalanceStorage = require("../storages/SellerBalanceStorage");
const PaymentGateway = require("../integrations/payments");
const StoreGovernanceService = require("./StoreGovernanceService");
const NotificationService = require("./NotificationService");
const { purchaseLabel } = require("../integrations/melhorenvio/purchaseLabel");
const { isFullRefund } = require("../utils/refunds");
const { normalizeDocument } = require("../utils/documents");
const { createLogger, runWithLogs } = require("../utils/logger");
const StoreEscrow = require("./payments/StoreEscrowService");

const log = createLogger("ProfileProductOrderService");

const HOLDBACK_DAYS = 8;
const FLOW = "profile_product_order";

function sanitizeText(v, max = 200) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

class ProfileProductOrderService {
  /**
   * Cria o pedido pendente e devolve a URL do pagamento.
   *
   * ⚠️ SÓ RETIRADA (mig 264): a Loja voltou sem frete. O comprador paga o
   * produto na plataforma e combina a retirada com o vendedor na conversa que
   * abre sozinha depois do pagamento (`_openPickupConversation`). Não há CEP,
   * opção de frete, CPF de envio nem etiqueta — tudo isso existia para o
   * Melhor Envio. O dinheiro continua passando pela plataforma, com o mesmo
   * holdback de 8 dias: é o que protege quem paga antes de ver o produto.
   */
  static async createCheckout(user, body = {}) {
    return runWithLogs(log, "createCheckout", () => ({ id_user: user?.id_user, product_id: body?.id_profile_product }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };

      const id_profile_product = Number(body.id_profile_product);
      if (!id_profile_product) return { error: "Produto inválido" };

      const quantity = Math.max(1, Math.min(99, Number(body.quantity) || 1));

      // Nome e e-mail: o que o comprador digitou, senão os da conta. Sem
      // endereço de entrega, eles servem só para o recibo e para o vendedor
      // saber com quem está falando.
      const account = await pool.query(
        `SELECT * FROM public.tb_user WHERE id_user = $1 LIMIT 1`,
        [user.id_user]
      );
      const acc = account.rows[0] || {};
      const buyer = {
        buyer_name: sanitizeText(body.buyer_name, 160) || sanitizeText(acc.nome, 160),
        buyer_email: sanitizeText(body.buyer_email, 160) || sanitizeText(acc.email, 160),
        buyer_whatsapp: sanitizeText(body.buyer_whatsapp, 40),
        buyer_document: body.buyer_document ? normalizeDocument(body.buyer_document) : null,
      };
      if (!buyer.buyer_email) return { error: "E-mail do comprador é obrigatório" };

      const product = await ProfileProductStorage.getWithOwner(pool, id_profile_product);
      if (!product || !product.is_active || product.deleted_at) {
        return { error: "Produto não encontrado" };
      }
      if (product.profile_is_clan) return { error: "Produto não encontrado" };
      if (!product.profile_is_paid) return { error: "Loja indisponível" };
      // Mig 479: a Loja não cobra mais — `own` é negociado com o vendedor e
      // `link` é comprado na outra loja. Só `sale` passa por aqui.
      if (product.listing_kind !== "sale") {
        return { error: "Este produto é negociado direto com o vendedor.", statusCode: 409 };
      }
      if (String(product.owner_id_user) === String(user.id_user)) {
        return { error: "Você não pode comprar o seu próprio produto." };
      }
      if (product.stock_quantity < quantity) return { error: "Estoque insuficiente" };

      const unit_seller = Number(product.price_amount) || 0;
      // Opt-in de afiliado por item (mig 090). Só quando ligado a comissão aditiva
      // é embutida no preço e o cupom passa a gerar conversão.
      const affiliatesAllowed = product.affiliates_allowed === true;
      const pricing = await StoreGovernanceService.computeFeesFor(unit_seller, {
        affiliatesAllowed,
        affiliatePercent: product.affiliate_percent,
      });
      const unit_display = pricing.display_price_cents;
      const shipping_cents = 0;
      const total_cents = unit_display * quantity;
      const seller_amount_total = unit_seller * quantity;
      const service_fee_total = pricing.service_fee_cents * quantity;
      const processor_fee_total = pricing.processor_fee_cents * quantity;
      const affiliate_commission_total = (pricing.affiliate_commission_cents || 0) * quantity;

      // A9: rota da Loja no trilho de custódia = Pix na subconta do vendedor, em garantia. O pedido guarda o
      // trilho em que nasceu; o legado (Mercado Pago + holdback) termina os pedidos antigos.
      const escrow = await StoreEscrow.checkoutState({
        flow: FLOW,
        sellerUserId: product.owner_id_user,
        amountCents: total_cents,
      });
      if (escrow.rail === StoreEscrow.RAIL) {
        if (!escrow.available) return StoreEscrow.unavailableError(escrow);
        const doc = StoreEscrow.cleanDocument(body.buyer_document) || StoreEscrow.cleanDocument(acc.cpf);
        if (!doc) return StoreEscrow.buyerDocumentError();
        return ProfileProductOrderService._createEscrowCheckout({
          user,
          product,
          quantity,
          buyer: { ...buyer, buyer_document: doc },
          seller: escrow.seller,
          unit_display,
          total_cents,
          seller_amount_total,
          service_fee_total,
          processor_fee_total,
          couponMeta:
            affiliatesAllowed && body.coupon_code && affiliate_commission_total > 0
              ? {
                  coupon_code: String(body.coupon_code).trim().toUpperCase().slice(0, 40),
                  affiliate_commission_cents: String(affiliate_commission_total),
                }
              : {},
        });
      }

      const frontend = String(process.env.FRONTEND_URL || "https://freelandoo.com").replace(/\/$/, "");
      const successUrl = `${frontend}/account/compras?status=success&session_id={CHECKOUT_SESSION_ID}`;
      const cancelUrl = `${frontend}/p/${product.id_profile}/produto/${id_profile_product}?status=cancel`;

      const session = await PaymentGateway.createCheckout({
        lineItems: [{ name: `${product.name} (retirada com o vendedor)`, amount_cents: unit_display, quantity }],
        currency: "BRL",
        customerEmail: buyer.buyer_email,
        clientReferenceId: user.id_user,
        successUrl,
        cancelUrl,
        metadata: {
          type: "profile_product_order",
          id_profile_product: String(id_profile_product),
          id_buyer_user: String(user.id_user),
          quantity: String(quantity),
          ...(affiliatesAllowed && body.coupon_code && affiliate_commission_total > 0
            ? {
                coupon_code: String(body.coupon_code).trim().toUpperCase().slice(0, 40),
                affiliate_commission_cents: String(affiliate_commission_total),
              }
            : {}),
        },
      });

      const order = await ProfileProductOrderStorage.create(pool, {
        id_buyer_user: user.id_user,
        id_profile_product,
        id_seller_profile: product.id_profile,
        id_seller_user: product.owner_id_user,
        quantity,
        unit_price_cents: unit_display,
        shipping_cents,
        total_cents,
        seller_amount_cents: seller_amount_total,
        service_fee_cents: service_fee_total,
        processor_fee_cents: processor_fee_total,
        processor_fee_source: "fallback",
        delivery_mode: "local_pickup",
        destination_zipcode: null,
        destination_full_address: null,
        ...buyer,
        stripe_session_id: session.id,
        status: "pending",
      });

      return { checkout_url: session.url, session_id: session.id, order };
    });
  }

  /**
   * A9 — checkout no trilho de custódia. Ordem: intenção + pedido (transação) → Pix na subconta do vendedor →
   * grava a cobrança no pedido. Falhou a cobrança = pedido cancelado. O comprador paga o MESMO preço da régua da
   * Loja; a comissão (taxa de serviço + afiliado) vai por split, o resto fica na subconta do vendedor.
   */
  static async _createEscrowCheckout(a) {
    const { user, product, quantity, buyer, seller } = a;
    const platform_fee = Math.max(0, a.total_cents - a.seller_amount_total - a.processor_fee_total);
    const client = await pool.connect();
    let order;
    let intent;
    try {
      await client.query("BEGIN");
      intent = await StoreEscrow.createIntent(client, {
        flow: FLOW,
        idUser: user.id_user,
        amountCents: a.total_cents,
        payload: {
          id_profile_product: String(product.id_profile_product),
          id_buyer_user: String(user.id_user),
          quantity: String(quantity),
          ...a.couponMeta,
        },
      });
      order = await ProfileProductOrderStorage.create(client, {
        id_buyer_user: user.id_user,
        id_profile_product: product.id_profile_product,
        id_seller_profile: product.id_profile,
        id_seller_user: product.owner_id_user,
        quantity,
        unit_price_cents: a.unit_display,
        shipping_cents: 0,
        total_cents: a.total_cents,
        seller_amount_cents: a.seller_amount_total,
        service_fee_cents: a.service_fee_total,
        processor_fee_cents: a.processor_fee_total,
        processor_fee_source: "fallback",
        delivery_mode: "local_pickup",
        ...buyer,
        stripe_session_id: intent.id_payment_intent,
        status: "pending",
      });
      await client.query(
        `UPDATE public.tb_profile_product_order SET payment_rail = $2 WHERE id_order = $1`,
        [order.id_order, StoreEscrow.RAIL]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    let created;
    try {
      created = await StoreEscrow.charge({
        intentId: intent.id_payment_intent,
        seller,
        amountCents: a.total_cents,
        platformFeeCents: platform_fee,
        customer: { name: buyer.buyer_name, email: buyer.buyer_email, cpfCnpj: buyer.buyer_document },
        description: `${product.name} (retirada com o vendedor)`.slice(0, 200),
      });
    } catch (err) {
      log.error("escrow.charge_fail", { id_order: order.id_order, code: (err && (err.code || err.statusCode)) || null });
      await ProfileProductOrderStorage.markCanceled(pool, order.id_order).catch(() => {});
      if (err && err.code === "invalid_document") return StoreEscrow.buyerDocumentError();
      return { error: "Não foi possível gerar o Pix. Tente de novo.", statusCode: 502 };
    }
    const { rows } = await pool.query(
      `UPDATE public.tb_profile_product_order
          SET pay_url = $2, pix_payload = $3, updated_at = NOW()
        WHERE id_order = $1
        RETURNING *`,
      [order.id_order, created.payUrl, created.pix ? created.pix.payload : null]
    );
    log.info("escrow.order_created", { id_order: order.id_order });
    return {
      checkout_url: created.payUrl,
      session_id: intent.id_payment_intent,
      order: rows[0] || order,
      pix: created.pix,
      rail: StoreEscrow.RAIL,
    };
  }

  /**
   * Confirmação do webhook checkout.session.completed para orders da Loja.
   * Decrementa estoque, marca pago, cria saldo do vendedor com holdback.
   */
  static async confirmStripeSession(session) {
    const meta = session.metadata || {};
    if (meta.type !== "profile_product_order") return { ignored: true };

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const existing = await ProfileProductOrderStorage.getByStripeSession(client, session.id);
      if (!existing) {
        await client.query("ROLLBACK");
        log.warn("confirm.order_not_found", { session_id: session.id });
        return { error: "order_not_found" };
      }
      if (existing.status === "paid" || existing.status === "shipped" ||
          existing.status === "delivered") {
        await client.query("COMMIT");
        return { order: existing, duplicate: true };
      }

      const payment_intent_id = typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || null;
      const escrow = existing.payment_rail === StoreEscrow.RAIL;
      if (escrow && existing.status === "refunded") {
        await client.query("COMMIT");
        return { order: existing, duplicate: true };
      }
      // charge_id só fica disponível via PI; pode ser preenchido em charge.refunded.
      let charge_id = null;
      let stripe_fee_cents = null;
      let fee_source = null;
      // ⚠️ A TAXA REAL AGORA É APURADA NOS DOIS PROVEDORES.
      //
      // Antes, este bloco só rodava quando o id começava com `pi_` — ou seja,
      // só no Stripe. Toda venda cobrada pelo Asaas ficava presa na taxa
      // ESTIMADA, que está calibrada para a tarifa do Stripe. E isso não é
      // detalhe contábil: `processor_fee_cents` é DESCONTADO DO REPASSE, então
      // a diferença entre as duas tarifas virava retenção indevida do dinheiro
      // do vendedor (ou prejuízo nosso, no outro sentido) em cada venda.
      //
      // O gateway resolve o provedor pela intenção e pergunta na língua certa:
      // `balance_transaction.fee` no Stripe, `value - netValue` no Asaas.
      // No trilho de custódia a tarifa sai da subconta do vendedor (D4): não há taxa nossa a apurar aqui.
      if (payment_intent_id && !escrow) {
        try {
          const fee = await PaymentGateway.getChargeFee(payment_intent_id);
          charge_id = fee.charge_id || null;
          // ⚠️ `null` aqui significa "não deu para apurar", e a estimativa TEM
          // que ficar de pé. Tratar como zero zeraria a taxa e pagaria ao
          // vendedor um dinheiro que o provedor já reteve.
          if (Number.isFinite(fee.fee_cents)) {
            stripe_fee_cents = Number(fee.fee_cents);
            fee_source = fee.source;
          }
        } catch (err) {
          log.warn("confirm.fee_lookup_fail", { payment_intent_id, message: err.message });
        }
      }

      // Decrementa estoque atomicamente
      const decremented = await ProfileProductStorage.decrementStock(
        client,
        existing.id_profile_product,
        existing.quantity
      );

      if (!decremented) {
        // Estoque insuficiente na hora do webhook — cancela e dispara refund.
        await ProfileProductOrderStorage.markCanceled(client, existing.id_order);
        // Persiste as refs Stripe ANTES de fechar: assim um charge.refunded
        // posterior localiza o pedido (e não cria comissão de afiliado fantasma).
        if (payment_intent_id || charge_id) {
          await client.query(
            `UPDATE public.tb_profile_product_order
                SET stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, $2),
                    stripe_charge_id = COALESCE(stripe_charge_id, $3),
                    updated_at = NOW()
              WHERE id_order = $1`,
            [existing.id_order, payment_intent_id || null, charge_id || null]
          );
        }
        await client.query("COMMIT");
        log.warn("confirm.out_of_stock_canceled", { id_order: existing.id_order });
        if (escrow) {
          await StoreEscrow.refundPayment({
            sellerUserId: existing.id_seller_user,
            paymentId: payment_intent_id,
            description: "Produto esgotado: pagamento devolvido",
            why: "out_of_stock",
          });
          return { error: "out_of_stock", canceled: true };
        }
        // Devolve o dinheiro: por charge se disponível, senão pelo PaymentIntent
        // (não deixa o comprador pagando por um pedido cancelado).
        try {
          if (charge_id) await PaymentGateway.refund({ provider_ref: charge_id });
          else if (payment_intent_id) await PaymentGateway.refund({ payment_intent_id: payment_intent_id });
          else log.error("confirm.refund_no_ref", { id_order: existing.id_order });
        } catch (err) {
          log.error("confirm.refund_fail", { id_order: existing.id_order, message: err.message });
        }
        return { error: "out_of_stock", canceled: true };
      }

      let paid = await ProfileProductOrderStorage.markPaid(client, existing.id_order, {
        payment_intent_id,
        charge_id,
      });

      // Substitui o processor_fee ESTIMADO pela taxa REAL apurada no provedor
      // que cobrou (balance_transaction.fee no Stripe, value - netValue no
      // Asaas). Vendedor recebe seller_amount_cents fixo; a diferença entre
      // estimado e real é absorvida pela plataforma.
      if (Number.isFinite(stripe_fee_cents) && stripe_fee_cents >= 0 && fee_source) {
        const updated = await ProfileProductOrderStorage.settleProcessorFee(
          client, paid.id_order, stripe_fee_cents, fee_source
        );
        if (updated) paid = updated;
      }

      // Vendedor recebe o seller_amount_cents cravado no checkout (taxas já foram
      // embutidas no display que o comprador pagou). Frete fica retido com a plataforma
      // — ela compra a etiqueta no Melhor Envio.
      const gross = Number(paid.total_cents) || 0;
      const shipping = Number(paid.shipping_cents) || 0;
      const seller_amount = Number(paid.seller_amount_cents) || 0;
      const service_fee = Number(paid.service_fee_cents) || 0;
      // platform_fee_cents do tb_seller_balance representa a taxa de serviço
      // que a plataforma reteve (não inclui a maquininha — essa fica fora).
      const platform_fee = service_fee;
      const net = seller_amount;
      const available_at = new Date(Date.now() + HOLDBACK_DAYS * 24 * 60 * 60 * 1000);

      if (escrow) {
        // A9: o dinheiro está na subconta do vendedor, em garantia. Nada de saldo com holdback aqui.
        await StoreEscrow.recordSale(client, {
          flow: FLOW,
          sourceId: paid.id_order,
          sellerUserId: paid.id_seller_user,
          buyerUserId: paid.id_buyer_user,
          paymentId: payment_intent_id,
          grossCents: gross,
          platformFeeCents: Math.max(0, gross - seller_amount - (Number(paid.processor_fee_cents) || 0)),
          itemRef: `profile_product:${paid.id_profile_product}`,
        });
      } else {
        await SellerBalanceStorage.create(client, {
          id_seller_user: paid.id_seller_user,
          id_seller_profile: paid.id_seller_profile,
          id_order: paid.id_order,
          gross_cents: gross,
          platform_fee_cents: platform_fee,
          shipping_cents: shipping,
          net_cents: net,
          status: "aguardando",
          available_at,
        });
      }

      await client.query("COMMIT");

      // Notifica o vendedor (fire-and-forget). Só chega aqui na transição real
      // pra 'paid' (o guard no topo barra reprocessamento do webhook).
      NotificationService.notifyProductSale({
        seller_user_id: paid.id_seller_user,
        seller_profile_id: paid.id_seller_profile,
        buyer_user_id: paid.id_buyer_user,
        id_order: paid.id_order,
        amount_cents: net,
      }).catch(() => {});

      if (paid.delivery_mode === "local_pickup") {
        // Retirada (mig 264): a conversa comprador↔vendedor abre sozinha, é
        // nela que os dois combinam onde e quando. Fire-and-forget: o pedido já
        // está pago e nada aqui pode devolver erro ao webhook.
        setImmediate(() => {
          ProfileProductOrderService._openPickupConversation(paid).catch((err) => {
            log.warn("confirm.pickup_chat_fail", { id_order: paid.id_order, message: err.message });
          });
        });
      } else {
        // Pedido de ENVIO anterior à mig 264: compra a etiqueta no Melhor
        // Envio. Falhas não bloqueiam o webhook — vão pro job de retry.
        setImmediate(() => {
          ProfileProductOrderService.purchaseLabelForOrder(paid.id_order).catch((err) => {
            log.warn("confirm.label_dispatch_fail", { id_order: paid.id_order, message: err.message });
          });
        });
      }

      return { order: paid };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Abre (ou reaproveita) a conversa entre quem comprou e quem vende, com a
   * primeira mensagem assinada pelo COMPRADOR — é o que deixa o vendedor
   * responder direto ("pode buscar amanhã às 10h?"). Mesmo caminho da
   * mensagem de agendamento (`InboxDropService`).
   */
  static async _openPickupConversation(order) {
    const InboxDropService = require("./InboxDropService");
    const product = await ProfileProductStorage.getWithOwner(pool, order.id_profile_product);
    const name = product?.name || "o produto";
    const qty = Number(order.quantity) > 1 ? `${order.quantity}× ` : "";
    const text =
      `Olá! Acabei de comprar ${qty}${name} pela Freelandoo (pedido #${order.id_order}). ` +
      `Quando e onde posso retirar?`;
    return InboxDropService.send({
      from_user_id: order.id_buyer_user,
      to_user_id: order.id_seller_user,
      to_profile_id: order.id_seller_profile,
      text,
    });
  }

  /**
   * Compra etiqueta no Melhor Envio para um pedido pago. Idempotente:
   * se já comprou, retorna {already:true}. Em falha, marca o erro e
   * incrementa attempts pra o job de retry pegar depois.
   */
  static async purchaseLabelForOrder(id_order) {
    return runWithLogs(log, "purchaseLabelForOrder", () => ({ id_order }), async () => {
      const order = await ProfileProductOrderStorage.getById(pool, id_order);
      if (!order) return { error: "Pedido não encontrado" };
      if (!["paid", "shipped", "delivered"].includes(order.status)) {
        return { error: "Pedido não está em status pagável" };
      }
      if (order.label_purchased_at && order.melhor_envio_order_id) {
        return {
          already: true,
          melhor_envio_order_id: order.melhor_envio_order_id,
          label_pdf_url: order.label_pdf_url,
        };
      }

      const product = await ProfileProductStorage.getWithOwner(pool, order.id_profile_product);
      if (!product) {
        await ProfileProductOrderStorage.markLabelFailure(pool, id_order, "Produto não encontrado para etiqueta");
        return { error: "Produto não encontrado" };
      }

      const sellerRow = await pool.query(
        `SELECT nome, email, telefone FROM public.tb_user WHERE id_user = $1 LIMIT 1`,
        [order.id_seller_user]
      );
      const seller = sellerRow.rows[0] || {};

      try {
        const result = await purchaseLabel({
          order,
          product,
          seller: {
            nome: seller.nome,
            email: seller.email,
            telefone: seller.telefone,
            origin_zipcode: product.origin_zipcode_override || product.profile_origin_zipcode,
            origin_document: product.profile_origin_document,
            origin_number: product.profile_origin_number,
            origin_complement: product.profile_origin_complement,
          },
        });
        const updated = await ProfileProductOrderStorage.markLabelPurchased(pool, id_order, result);
        log.info("label.purchased", { id_order, melhor_envio_order_id: result.melhor_envio_order_id });
        return { order: updated, ...result };
      } catch (err) {
        await ProfileProductOrderStorage.markLabelFailure(pool, id_order, err.message || "Falha desconhecida");
        log.warn("label.purchase_fail", { id_order, message: err.message });
        return { error: err.message };
      }
    });
  }

  /**
   * Job CDC: tenta etiquetas pendentes (≤5 tentativas, ≥30min entre tentativas).
   * Chamado pelo agendador no boot do servidor.
   */
  static async processPendingLabels() {
    return runWithLogs(log, "processPendingLabels", () => ({}), async () => {
      const ids = await ProfileProductOrderStorage.listPendingLabels(pool, { limit: 20 });
      if (ids.length === 0) return { processed: 0, ok: 0, fail: 0 };
      let ok = 0;
      let fail = 0;
      for (const id of ids) {
        const r = await ProfileProductOrderService.purchaseLabelForOrder(id);
        if (r.error) fail++; else ok++;
      }
      return { processed: ids.length, ok, fail };
    });
  }

  /**
   * Endpoint do vendedor: devolve a label_pdf_url, tentando comprar se
   * ainda não foi comprada e nenhum job de retry pegou.
   */
  static async getLabelForSeller(user, id_order) {
    return runWithLogs(log, "getLabelForSeller", () => ({ id_user: user?.id_user, id_order }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const order = await ProfileProductOrderStorage.getForSeller(pool, Number(id_order), user.id_user);
      if (!order) return { error: "Pedido não encontrado" };
      if (order.delivery_mode === "local_pickup") {
        return { error: "Pedido de retirada não tem etiqueta: combine a retirada na conversa." };
      }
      if (order.label_purchased_at && order.label_pdf_url) {
        return {
          label_pdf_url: order.label_pdf_url,
          melhor_envio_order_id: order.melhor_envio_order_id,
          tracking_code: order.tracking_code,
        };
      }
      if (order.status !== "paid" && order.status !== "shipped" && order.status !== "delivered") {
        return { error: "Pedido ainda não pago" };
      }
      // Tenta comprar agora (sob demanda — se webhook falhou e retry ainda não rodou)
      const r = await ProfileProductOrderService.purchaseLabelForOrder(order.id_order);
      if (r.error) return { error: r.error };
      return {
        label_pdf_url: r.label_pdf_url || r.order?.label_pdf_url,
        melhor_envio_order_id: r.melhor_envio_order_id || r.order?.melhor_envio_order_id,
        tracking_code: r.tracking_code || r.order?.tracking_code,
      };
    });
  }

  /**
   * O vendedor marca que o comprador RETIROU (mig 264). Só vale para pedido de
   * retirada já pago; é o equivalente do "entregue" do rastreio do envio. Não
   * mexe no dinheiro: o repasse segue o holdback de sempre.
   */
  static async markPickedUp(user, id_order) {
    return runWithLogs(log, "markPickedUp", () => ({ id_user: user?.id_user, id_order }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const order = await ProfileProductOrderStorage.getForSeller(pool, Number(id_order), user.id_user);
      if (!order) return { error: "Pedido não encontrado" };
      if (order.delivery_mode !== "local_pickup") {
        return { error: "Este pedido é de envio, não de retirada.", statusCode: 409 };
      }
      if (order.status === "delivered") return { order, already: true };
      if (order.status !== "paid") return { error: "Pedido ainda não pago", statusCode: 409 };
      const { rows } = await pool.query(
        `UPDATE public.tb_profile_product_order
            SET status = 'delivered', delivered_at = NOW(), updated_at = NOW()
          WHERE id_order = $1 AND status = 'paid'
          RETURNING *`,
        [order.id_order]
      );
      return { order: rows[0] || order };
    });
  }

  static async listMySales(user, { limit = 50, offset = 0 } = {}) {
    return runWithLogs(log, "listMySales", () => ({ id_user: user?.id_user }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
      const off = Math.max(Number(offset) || 0, 0);
      const orders = await ProfileProductOrderStorage.listForSeller(pool, user.id_user, { limit: lim, offset: off });
      return { orders };
    });
  }

  /**
   * Tratamento de charge.refunded — devolve estoque, marca order como refunded,
   * reverte saldo do vendedor.
   */
  static async handleChargeRefunded(charge) {
    const payment_intent_id = typeof charge.payment_intent === "string"
      ? charge.payment_intent
      : charge.payment_intent?.id || null;

    let order = null;
    if (payment_intent_id) {
      order = await ProfileProductOrderStorage.getByPaymentIntent(pool, payment_intent_id);
    }
    if (!order) return { ignored: true };

    // Reembolso parcial (ex.: só o frete) não reverte estoque/saldo inteiros.
    if (!isFullRefund(charge)) {
      log.warn("refund.partial_ignored", {
        id_order: order.id_order,
        amount: charge.amount,
        amount_refunded: charge.amount_refunded,
      });
      return { partial: true };
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (order.status === "paid" || order.status === "shipped") {
        await client.query(
          `UPDATE public.tb_profile_product
              SET stock_quantity = stock_quantity + $2, updated_at = NOW()
            WHERE id_profile_product = $1`,
          [order.id_profile_product, order.quantity]
        );
      }
      if (order.status === "refunded") {
        await client.query("COMMIT");
        return { ok: true, duplicate: true };
      }
      const wasPaid = ["paid", "shipped", "delivered"].includes(order.status);
      await ProfileProductOrderStorage.markRefunded(client, order.id_order);
      if (order.payment_rail === StoreEscrow.RAIL) {
        if (wasPaid) {
          await StoreEscrow.reverseSale(client, {
            flow: FLOW,
            sourceId: order.id_order,
            refundCents: Number(order.total_cents) || 0,
          });
        }
      } else {
        await SellerBalanceStorage.revertByOrder(client, order.id_order);
      }
      await client.query("COMMIT");
      return { ok: true };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  static async listMyOrders(user, { limit = 50, offset = 0 } = {}) {
    return runWithLogs(log, "listMyOrders", () => ({ id_user: user?.id_user }), async () => {
      if (!user?.id_user) return { error: "Não autenticado" };
      const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
      const off = Math.max(Number(offset) || 0, 0);
      const orders = await ProfileProductOrderStorage.listForBuyer(pool, user.id_user, { limit: lim, offset: off });
      return { orders };
    });
  }
}

module.exports = ProfileProductOrderService;
module.exports.HOLDBACK_DAYS = HOLDBACK_DAYS;
