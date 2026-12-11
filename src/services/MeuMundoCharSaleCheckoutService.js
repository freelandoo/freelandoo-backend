// src/services/MeuMundoCharSaleCheckoutService.js — compra de personagem do Meu Mundo por R$ (Projeto A, fatia A6).
//
// Trilho de CUSTÓDIA: o Pix é emitido pela SUBCONTA Asaas do vendedor, com split da comissão para a plataforma
// (tb_payment_route 'mm_char_sale'), e o dinheiro fica em garantia (tb_escrow_hold) até o EscrowGuard liberar.
//
//  • buy: reserva o anúncio por 30 min (no próprio anúncio, que continua 'open'), o PEDIDO nasce antes da rede,
//    a intenção de pagamento leva metadata.type='mm_char_sale', e só então a cobrança vai ao gateway. Falhou a
//    cobrança = solta a reserva e cancela o pedido. Dois compradores no mesmo anúncio: o FOR UPDATE do anúncio
//    deixa um só reservar; o outro recebe `reserved`.
//  • confirmPaidSession (webhook, via confirmador): idempotente pelo pedido. Pedido pendente e anúncio ainda
//    reservado para ele = entrega (transferOwnership + registro de troca), garantia e livro. Qualquer outra coisa
//    (pagou depois do prazo, outro comprador já levou, anúncio cancelado) = ESTORNO na hora, pedido
//    'refunded_late', e o confirmador recebe `{ error }` (não entregou).
//  • expireSession: pedido pendente vira 'expired' e a reserva sai (se ainda for dele).
// O que devolve o personagem num estorno DENTRO da garantia é a fatia A7.

const { createLogger } = require("../utils/logger");
const R = require("../utils/mmItems/rules/charSale");

const log = createLogger("MeuMundoCharSaleCheckout");

const FLOW = "mm_char_sale";
const RESERVE_MIN = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v) => UUID.test(String(v || ""));

const ERRORS = {
  disabled: ["A venda de personagens está desligada por enquanto", 503],
  listing: ["Anúncio não encontrado", 404],
  closed: ["Esse personagem já foi vendido ou o anúncio saiu", 409],
  own: ["Você não pode comprar o seu próprio personagem", 409],
  reserved: ["Outra pessoa está pagando este personagem agora. Tente de novo em alguns minutos", 409],
  gone: ["Esse personagem não está mais disponível", 409],
  full: ["A sua cápsula está cheia", 409],
  price: ["Preço fora da faixa aceita para pagamento", 409],
  buyerAccount: ["Para comprar, ative a sua conta de recebimentos (maior de 18 anos, com documentos aprovados)", 403],
  sellerAccount: ["O vendedor ainda não pode receber por este anúncio", 409],
  rail: ["O pagamento por Pix não está disponível agora", 503],
  charge: ["Não foi possível gerar o Pix. Tente de novo", 502],
  order: ["Pedido não encontrado", 404],
};
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};

const iso = (d) => (d ? new Date(d).toISOString() : null);

/** 'AAAA-MM-DD' no horário de Brasília (vencimento do Pix = hoje). */
function brDate(d) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

function defaultDeps() {
  return {
    pool: require("../databases"),
    now: () => new Date(),
    enabled: () => require("./MeuMundoCharSaleService").enabled(),
    rail: () => require("../integrations/payments/index").escrowRail(),
    routeFor: (flow, opts) => require("./payments/PaymentRouter").routeFor(flow, opts),
    splitAmounts: (gross, route) => require("./tax/TaxEngine").splitAmounts(gross, route),
    receivingAccount: (db, userId) => require("./payments/SellerOnboardingService").receivingAccount(db, userId),
    intents: require("../storages/PaymentIntentStorage"),
    ledger: () => require("./finance/LedgerService"),
    transferOwnership: (c, a) => require("./MeuMundoMarketService").transferOwnership(c, a),
    capsuleCount: (c, idUser) => require("../storages/MeuMundoLifeStorage").capsuleCount(c, idUser),
    capsuleSlots: () => require("../utils/meuMundoCharacters").CAPSULE.SLOTS,
    insertEvents: (c, id, ev) => require("../storages/MeuMundoLifeStorage").insertEvents(c, id, ev),
  };
}

function publicOrder(o) {
  return {
    id: o.id_order,
    listing: o.id_listing,
    character: o.id_character,
    status: o.status,
    priceCents: Number(o.price_cents),
    expiresAt: iso(o.expires_at),
    paidAt: iso(o.paid_at),
    pix: o.status === "pending" && o.pix_payload ? { payload: o.pix_payload } : null,
  };
}

function createCharSaleCheckout(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };

  async function tx(fn) {
    const c = await deps.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  /** O anúncio está reservado para outro pedido, ainda no prazo? */
  const reservedForOther = (l, idOrder, now) =>
    !!(l.reserved_order && l.reserved_until && new Date(l.reserved_until).getTime() > now.getTime() && l.reserved_order !== idOrder);

  /** POST /char-sale/:id/buy — reserva + pedido + Pix. */
  async function buy(idBuyer, rawListing) {
    if (!deps.enabled()) return fail("disabled");
    if (!uuid(rawListing)) return fail("listing");
    const now = deps.now();
    let rail;
    try {
      rail = deps.rail();
    } catch (_) {
      return fail("rail");
    }

    const step = await tx(async (c) => {
      const l = (await c.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1 FOR UPDATE`, [rawListing])).rows[0];
      if (!l || l.currency !== "brl") return fail("listing");
      if (l.status !== "open") return fail("closed");
      if (l.id_seller === idBuyer) return fail("own");

      // Reserva do PRÓPRIO comprador ainda valendo: devolve o mesmo pedido (2 cliques = 1 Pix).
      if (l.reserved_by === idBuyer && l.reserved_until && new Date(l.reserved_until).getTime() > now.getTime()) {
        const mine = (await c.query(`SELECT * FROM tb_mm_char_order WHERE id_order = $1`, [l.reserved_order])).rows[0];
        if (mine && mine.status === "pending" && mine.pix_payload) return { existing: mine };
      }
      if (reservedForOther(l, null, now) && l.reserved_by !== idBuyer) return fail("reserved");

      const ch = (await c.query(`SELECT id_user, status FROM tb_mm_character WHERE id_character = $1`, [l.id_character])).rows[0];
      if (!ch || ch.id_user !== l.id_seller || ch.status !== "capsule") return fail("gone");
      if ((await deps.capsuleCount(c, idBuyer)) >= deps.capsuleSlots()) return fail("full");

      const route = await deps.routeFor(FLOW, { client: c });
      const price = Number(l.price_cents);
      const min = Math.max(R.DESIGN.PRICE_MIN_CENTS, route.minCents || 0);
      const max = route.maxCents == null ? R.DESIGN.PRICE_MAX_CENTS : Math.min(R.DESIGN.PRICE_MAX_CENTS, route.maxCents);
      if (!Number.isInteger(price) || price < min || price > max) return fail("price");
      if (route.rail !== "asaas_escrow") return fail("rail");

      const seller = await deps.receivingAccount(c, l.id_seller);
      if (!seller) return fail("sellerAccount");
      const buyer = await deps.receivingAccount(c, idBuyer);
      if (!buyer) return fail("buyerAccount");
      const u = (await c.query(`SELECT nome, email FROM tb_user WHERE id_user = $1`, [idBuyer])).rows[0] || {};

      const { platformFeeCents } = deps.splitAmounts(price, route);

      // Pedido anterior que perdeu a reserva (venceu): fica 'expired'.
      if (l.reserved_order) {
        await c.query(
          `UPDATE tb_mm_char_order SET status = 'expired', closed_at = $2, updated_at = now() WHERE id_order = $1 AND status = 'pending'`,
          [l.reserved_order, now]
        );
      }
      const expires = new Date(now.getTime() + RESERVE_MIN * 60 * 1000);
      const order = (await c.query(
        `INSERT INTO tb_mm_char_order (id_listing, id_character, id_seller, id_buyer, price_cents, platform_fee_cents, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [l.id_listing, l.id_character, l.id_seller, idBuyer, price, platformFeeCents, expires]
      )).rows[0];
      const intent = await deps.intents.create(c, {
        provider: "asaas",
        flow: FLOW,
        id_user: idBuyer,
        amount_cents: price,
        payload: { type: FLOW, id_order: order.id_order, id_listing: l.id_listing, seller_user_id: l.id_seller },
      });
      await c.query(`UPDATE tb_mm_char_order SET id_payment_intent = $2 WHERE id_order = $1`, [order.id_order, intent.id_payment_intent]);
      await c.query(
        `UPDATE tb_mm_market_listing SET reserved_order = $2, reserved_by = $3, reserved_until = $4 WHERE id_listing = $1`,
        [l.id_listing, order.id_order, idBuyer, expires]
      );
      return {
        order: { ...order, id_payment_intent: intent.id_payment_intent },
        charge: {
          sellerApiKeyEnc: seller.apiKeyEnc,
          amountCents: price,
          platformFeeCents,
          customer: { name: u.nome, email: u.email, cpfCnpj: buyer.docNumber },
          externalReference: intent.id_payment_intent,
          dueDate: brDate(now),
          description: "Meu Mundo — compra de personagem",
        },
      };
    });
    if (step.error) return step;
    if (step.existing) return { order: publicOrder(step.existing) };

    // Fora da transação: a ida ao gateway não segura a linha do anúncio.
    const { order, charge } = step;
    let created;
    try {
      created = await rail.createCharge(charge);
    } catch (err) {
      log.error("charge.fail", { id_order: order.id_order, code: (err && (err.code || err.statusCode)) || null });
      await tx(async (c) => {
        await c.query(
          `UPDATE tb_mm_char_order SET status = 'canceled', closed_at = now(), last_error = $2, updated_at = now()
            WHERE id_order = $1 AND status = 'pending'`,
          [order.id_order, String((err && (err.code || err.message)) || "charge_failed").slice(0, 200)]
        );
        await c.query(
          `UPDATE tb_mm_market_listing SET reserved_order = NULL, reserved_by = NULL, reserved_until = NULL
            WHERE id_listing = $1 AND reserved_order = $2`,
          [order.id_listing, order.id_order]
        );
      }).catch((e) => log.error("charge.fail_cleanup", { id_order: order.id_order, message: e && e.message }));
      return fail("charge");
    }
    const payload = (created.pix && created.pix.payload) || null;
    await tx(async (c) => {
      await c.query(
        `UPDATE tb_mm_char_order SET asaas_payment_id = $2, pix_payload = $3, updated_at = now() WHERE id_order = $1`,
        [order.id_order, created.id, payload]
      );
      await deps.intents.setProviderRef(c, order.id_payment_intent, created.id);
    });
    log.info("order.created", { id_order: order.id_order });
    return {
      order: publicOrder({ ...order, asaas_payment_id: created.id, pix_payload: payload }),
      pix: created.pix ? { payload, encodedImage: created.pix.encodedImage || null } : null,
      invoiceUrl: created.invoiceUrl || null,
    };
  }

  /** Estorno de pagamento que não pode virar entrega (atrasado, duplicado, anúncio já fora). */
  async function refundLate(order, paymentId, why) {
    try {
      const seller = await deps.receivingAccount(deps.pool, order.id_seller);
      const keyOpt = seller ? { sellerApiKeyEnc: seller.apiKeyEnc } : {};
      await deps.rail().refund(paymentId, { ...keyOpt, description: "Personagem indisponível: pagamento devolvido" });
      log.warn("order.refunded_late", { id_order: order.id_order, why });
      return true;
    } catch (err) {
      log.error("order.refund_late_fail", { id_order: order.id_order, why, code: (err && (err.code || err.statusCode)) || null });
      return false;
    }
  }

  /** Webhook (via confirmador): pagou. Idempotente pelo pedido. */
  async function confirmPaidSession(session) {
    const meta = (session && session.metadata) || {};
    const idOrder = meta.id_order;
    if (!uuid(idOrder)) return { error: "order_not_found" };
    const paymentId = String(session.payment_intent || "") || null;
    const now = deps.now();

    const out = await tx(async (c) => {
      const o = (await c.query(`SELECT * FROM tb_mm_char_order WHERE id_order = $1 FOR UPDATE`, [idOrder])).rows[0];
      if (!o) return { error: "order_not_found" };
      if (o.status === "paid") {
        // Mesmo pagamento chegando de novo = nada. OUTRO pagamento do mesmo pedido = duplicado, devolve.
        if (paymentId && o.asaas_payment_id && paymentId !== o.asaas_payment_id) return { refund: o, why: "duplicate" };
        return { ok: true, already: true, id_order: o.id_order };
      }
      if (o.status === "refunded_late") return { ok: true, already: true, id_order: o.id_order, refunded: true };

      const l = (await c.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1 FOR UPDATE`, [o.id_listing])).rows[0];
      const stillMine = l && l.status === "open" && l.reserved_order === o.id_order && (o.status === "pending" || o.status === "expired");
      // Pagou depois do prazo mas ninguém tomou o lugar: entrega mesmo assim (ele pagou, o anúncio é dele).
      const ch = l ? (await c.query(`SELECT id_user, status FROM tb_mm_character WHERE id_character = $1 FOR UPDATE`, [o.id_character])).rows[0] : null;
      const charOk = ch && ch.id_user === o.id_seller && ch.status === "capsule";
      if (!stillMine || !charOk) {
        await c.query(
          `UPDATE tb_mm_char_order SET status = 'refunded_late', closed_at = $2, asaas_payment_id = COALESCE(asaas_payment_id, $3), updated_at = now()
            WHERE id_order = $1`,
          [o.id_order, now, paymentId]
        );
        return { refund: o, why: !stillMine ? "not_reserved" : "character_gone" };
      }

      await deps.transferOwnership(c, {
        idCharacter: o.id_character,
        from: o.id_seller,
        to: o.id_buyer,
        reason: "sale",
        trade: { kind: "sale", currency: "brl", price: Number(o.price_cents), idListing: o.id_listing, idOrder: o.id_order },
      });
      await c.query(
        `UPDATE tb_mm_market_listing
            SET status = 'sold', id_buyer = $2, fee = $3, closed_at = $4, version = version + 1,
                reserved_order = NULL, reserved_by = NULL, reserved_until = NULL
          WHERE id_listing = $1`,
        [o.id_listing, o.id_buyer, Number(o.platform_fee_cents), now]
      );
      await c.query(
        `UPDATE tb_mm_char_order SET status = 'paid', paid_at = $2, asaas_payment_id = COALESCE(asaas_payment_id, $3), updated_at = now()
          WHERE id_order = $1`,
        [o.id_order, now, paymentId]
      );
      await deps.insertEvents(c, o.id_character, [
        { at: now, kind: "char_sale_sold", data: { listing: o.id_listing, order: o.id_order, priceCents: Number(o.price_cents) } },
      ]);

      const route = await deps.routeFor(FLOW, { client: c });
      const releaseAt = new Date(now.getTime() + (Number(route.releaseDays) || 8) * 86400 * 1000);
      await c.query(
        `INSERT INTO public.tb_escrow_hold
           (flow_type, source_id, seller_user_id, buyer_user_id, asaas_payment_id, amount_cents, platform_fee_cents, release_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (flow_type, source_id) DO NOTHING`,
        [FLOW, o.id_order, o.id_seller, o.id_buyer, paymentId || o.asaas_payment_id, Number(o.price_cents), Number(o.platform_fee_cents), releaseAt]
      );

      // Livro (contrato com o B). Savepoint: o livro falhar não desfaz a entrega de quem pagou.
      await c.query("SAVEPOINT char_sale_ledger");
      try {
        const seller = await deps.receivingAccount(c, o.id_seller);
        await deps.ledger().record(c, {
          entryKind: "SALE",
          flowType: FLOW,
          sourceId: String(o.id_order),
          rail: "asaas_escrow",
          providerPaymentId: paymentId || o.asaas_payment_id,
          revenueStream: route.revenueStream,
          occurredAt: now,
          grossCents: Number(o.price_cents),
          thirdPartyCents: Number(o.price_cents) - Number(o.platform_fee_cents),
          gatewayFeeCents: null,
          gatewayFeePayer: "seller",
          sellerDoc: seller ? seller.docNumber : null,
          buyerUserId: o.id_buyer,
          itemRef: `mm_character:${o.id_character}`,
        });
        await c.query("RELEASE SAVEPOINT char_sale_ledger");
      } catch (err) {
        await c.query("ROLLBACK TO SAVEPOINT char_sale_ledger");
        log.error("ledger.sale_fail", { id_order: o.id_order, code: (err && (err.code || err.message)) || null });
      }
      return { ok: true, id_order: o.id_order, delivered: true };
    });

    if (out.refund) {
      const pid = paymentId || out.refund.asaas_payment_id;
      if (pid) await refundLate(out.refund, pid, out.why);
      return { error: "refunded_late", id_order: out.refund.id_order };
    }
    if (out.delivered) log.info("order.delivered", { id_order: out.id_order });
    return out;
  }

  /** Webhook: a cobrança venceu/foi apagada sem pagar. */
  async function expireSession(session) {
    const idOrder = ((session && session.metadata) || {}).id_order;
    if (!uuid(idOrder)) return { ignored: true };
    return tx(async (c) => {
      const o = (await c.query(`SELECT * FROM tb_mm_char_order WHERE id_order = $1 FOR UPDATE`, [idOrder])).rows[0];
      if (!o || o.status !== "pending") return { ignored: true };
      await c.query(`UPDATE tb_mm_char_order SET status = 'expired', closed_at = now(), updated_at = now() WHERE id_order = $1`, [idOrder]);
      await c.query(
        `UPDATE tb_mm_market_listing SET reserved_order = NULL, reserved_by = NULL, reserved_until = NULL
          WHERE id_listing = $1 AND reserved_order = $2`,
        [o.id_listing, idOrder]
      );
      return { ok: true, expired: idOrder };
    });
  }

  /** GET /char-sale/orders/:id — o comprador acompanha o pedido (a tela consulta até virar 'paid'). */
  async function getOrder(idUser, rawId) {
    if (!uuid(rawId)) return fail("order");
    const o = (await deps.pool.query(`SELECT * FROM tb_mm_char_order WHERE id_order = $1 AND id_buyer = $2`, [rawId, idUser])).rows[0];
    if (!o) return fail("order");
    return { order: publicOrder(o) };
  }

  return { buy, confirmPaidSession, expireSession, getOrder };
}

const service = createCharSaleCheckout();

module.exports = {
  FLOW,
  RESERVE_MIN,
  ERRORS,
  createCharSaleCheckout,
  buy: (u, id) => service.buy(u, id),
  confirmStripeSession: (s) => service.confirmPaidSession(s),
  expireSession: (s) => service.expireSession(s),
  getOrder: (u, id) => service.getOrder(u, id),
};
