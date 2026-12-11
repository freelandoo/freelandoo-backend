// src/services/MeuMundoCharSaleMarketService.js — venda de personagens por R$: o lado do comprador e do admin
// (Projeto A, fatia A8). A compra em si (reserva + Pix + webhook) mora em MeuMundoCharSaleCheckoutService.
//
//  • open: anúncios em R$ abertos de OUTRAS pessoas (fora os que estão em revisão), com o que é público do
//    personagem e só o apelido do jogo de quem vende (D6). O anúncio reservado para o próprio comprador volta
//    com o pedido, para a tela retomar o Pix.
//  • orders: "minhas compras e vendas" (privado): valor, comissão e líquido (só do lado do vendedor), estado da
//    garantia e se dá para contestar (a contestação em si é a rota de /recebimentos).
//  • adminOverview: taxa e faixa vigentes (a rota é editada no painel fiscal), fila de revisão (D13) e pedidos
//    estornados depois da garantia ('chargeback').
//  • chargebackDecide: o admin tira o personagem da trava: devolve ao vendedor (troca 'admin' no registro) ou
//    deixa com o comprador. Uma vez só (o pedido sai de 'chargeback').

const { createLogger } = require("../utils/logger");
const R = require("../utils/mmItems/rules/charSale");
const Chars = require("../utils/meuMundoCharacters");

const log = createLogger("MeuMundoCharSaleMarket");

const FLOW = "mm_char_sale";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v) => UUID.test(String(v || ""));
const iso = (d) => (d ? new Date(d).toISOString() : null);
const num = (v) => (v == null ? null : Number(v));

const ERRORS = {
  disabled: ["A venda de personagens está desligada por enquanto", 503],
  order: ["Pedido não encontrado", 404],
  decision: ["Decisão inválida", 400],
  decided: ["Esse pedido já foi decidido", 409],
  gone: ["O personagem não está mais com o comprador", 409],
};
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};

function defaultDeps() {
  return {
    pool: require("../databases"),
    now: () => new Date(),
    enabled: () => require("./MeuMundoCharSaleService").enabled(),
    routeFor: (flow, opts) => require("./payments/PaymentRouter").routeFor(flow, opts),
    receivingAccount: (db, userId) => require("./payments/SellerOnboardingService").receivingAccount(db, userId),
    transferOwnership: (c, a) => require("./MeuMundoMarketService").transferOwnership(c, a),
    insertEvents: (c, id, ev) => require("../storages/MeuMundoLifeStorage").insertEvents(c, id, ev),
    rankOf: (r) => require("./MeuMundoCharacterService").rankOf({ seed: r.ch_seed, genetics: r.ch_genetics }, r.species),
  };
}

/** O que é público do personagem (como o cartão do mercado em Marcos). */
const CHAR_COLS = `ch.serial, ch.cert_code, ch.lineage_gen, ch.origin, ch.seed AS ch_seed, ch.genetics AS ch_genetics,
                   (ch.soul::jsonb)->>'petName' AS pet_name`;

function charOf(r, deps) {
  let rank = null;
  try {
    rank = deps.rankOf(r);
  } catch (_) {
    rank = null;
  }
  return {
    id: r.id_character,
    species: r.species || null,
    sex: r.sex || null,
    petName: r.pet_name || null,
    serialText: r.serial != null ? Chars.serialText(r.serial) : null,
    certCode: r.cert_code || null,
    lineage: num(r.lineage_gen),
    origin: r.origin || null,
    rank: rank ?? null,
  };
}

function createCharSaleMarket(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };

  /** Faixa que o PIX aceita: a do jogo cortada pela rota (a rota em produção pode ter mínimo maior). */
  async function payRange(opts) {
    let route = null;
    try {
      route = await deps.routeFor(FLOW, opts);
    } catch (_) {
      route = null;
    }
    const min = Math.max(R.DESIGN.PRICE_MIN_CENTS, (route && route.minCents) || 0);
    const max = !route || route.maxCents == null ? R.DESIGN.PRICE_MAX_CENTS : Math.min(R.DESIGN.PRICE_MAX_CENTS, route.maxCents);
    return { route, payMinCents: min, payMaxCents: max };
  }

  /** GET /char-sale/open — vitrine do comprador. */
  async function open(idUser) {
    if (!deps.enabled()) return fail("disabled");
    const now = deps.now();
    const { route, payMinCents, payMaxCents } = await payRange();
    const rows = (await deps.pool.query(
      `SELECT l.id_listing, l.id_character, l.id_seller, l.species, l.sex, l.price_cents, l.created_at,
              l.reserved_order, l.reserved_by, l.reserved_until, ${CHAR_COLS}, pl.nickname AS seller_nick
         FROM tb_mm_market_listing l
         JOIN tb_mm_character ch ON ch.id_character = l.id_character
         LEFT JOIN tb_mm_player pl ON pl.id_user = l.id_seller
        WHERE l.currency = 'brl' AND l.status = 'open' AND l.id_seller <> $1
          AND (l.review_status IS NULL OR l.review_status = 'approved')
        ORDER BY l.created_at DESC
        LIMIT 120`,
      [idUser]
    )).rows;
    const buyer = await deps.receivingAccount(deps.pool, idUser).catch(() => null);
    return {
      rules: { payMinCents, payMaxCents, feePct: route ? Number(route.feePercent) || 0 : null },
      buyer: { ready: !!buyer },
      listings: rows.map((r) => {
        const live = !!(r.reserved_order && r.reserved_until && new Date(r.reserved_until).getTime() > now.getTime());
        const mine = live && r.reserved_by === idUser;
        const price = Number(r.price_cents);
        return {
          id: r.id_listing,
          priceCents: price,
          createdAt: iso(r.created_at),
          seller: r.seller_nick || null,
          character: charOf(r, deps),
          // reservado por outra pessoa agora (dá para tentar de novo quando a reserva vencer)
          reserved: live && !mine,
          myOrder: mine ? r.reserved_order : null,
          payable: price >= payMinCents && price <= payMaxCents,
        };
      }),
    };
  }

  /** GET /char-sale/orders — minhas compras e vendas (privado). */
  async function orders(idUser) {
    if (!deps.enabled()) return fail("disabled");
    const now = deps.now();
    const rows = (await deps.pool.query(
      `SELECT o.*, ch.species, ch.sex, ${CHAR_COLS},
              pb.nickname AS buyer_nick, ps.nickname AS seller_nick,
              h.id_hold, h.status AS hold_status, h.release_at, h.dispute_opened_at
         FROM tb_mm_char_order o
         JOIN tb_mm_character ch ON ch.id_character = o.id_character
         LEFT JOIN tb_mm_player pb ON pb.id_user = o.id_buyer
         LEFT JOIN tb_mm_player ps ON ps.id_user = o.id_seller
         LEFT JOIN public.tb_escrow_hold h ON h.flow_type = $2 AND h.source_id = o.id_order::text
        WHERE (o.id_buyer = $1 OR o.id_seller = $1)
          AND NOT (o.status IN ('expired', 'canceled') AND o.id_seller = $1)
        ORDER BY o.created_at DESC
        LIMIT 60`,
      [idUser, FLOW]
    )).rows;
    return {
      orders: rows.map((o) => {
        const role = o.id_buyer === idUser ? "buyer" : "seller";
        const price = Number(o.price_cents);
        const fee = Number(o.platform_fee_cents) || 0;
        const releaseAt = o.release_at ? new Date(o.release_at) : null;
        return {
          id: o.id_order,
          role,
          status: o.status,
          priceCents: price,
          // comissão e líquido só para quem vende (D6: privado)
          feeCents: role === "seller" ? fee : null,
          netCents: role === "seller" ? Math.max(0, price - fee) : null,
          createdAt: iso(o.created_at),
          paidAt: iso(o.paid_at),
          expiresAt: o.status === "pending" ? iso(o.expires_at) : null,
          pix: role === "buyer" && o.status === "pending" && o.pix_payload ? { payload: o.pix_payload } : null,
          counterpart: (role === "buyer" ? o.seller_nick : o.buyer_nick) || null,
          character: charOf(o, deps),
          hold: o.id_hold
            ? {
                id: Number(o.id_hold),
                status: o.hold_status,
                releaseAt: iso(releaseAt),
                disputed: !!o.dispute_opened_at,
                canDispute: role === "buyer" && o.hold_status === "HELD" && !!releaseAt && releaseAt.getTime() > now.getTime(),
              }
            : null,
        };
      }),
    };
  }

  /** GET /char-sale/admin — taxa e faixa vigentes, fila de revisão e estornos tardios para decidir. */
  async function adminOverview() {
    const { route, payMinCents, payMaxCents } = await payRange({ fresh: true });
    const review = (await deps.pool.query(
      `SELECT l.id_listing, l.id_character, l.species, l.sex, l.price_cents, l.review_median_cents, l.created_at,
              ${CHAR_COLS}, pl.nickname AS seller_nick, u.nome AS seller_name
         FROM tb_mm_market_listing l
         JOIN tb_mm_character ch ON ch.id_character = l.id_character
         LEFT JOIN tb_mm_player pl ON pl.id_user = l.id_seller
         LEFT JOIN public.tb_user u ON u.id_user = l.id_seller
        WHERE l.currency = 'brl' AND l.status = 'open' AND l.review_status = 'pending'
        ORDER BY l.created_at`
    )).rows;
    const chargebacks = (await deps.pool.query(
      `SELECT o.*, ch.species, ch.sex, ch.id_user AS owner_now, ${CHAR_COLS},
              pb.nickname AS buyer_nick, ps.nickname AS seller_nick, ub.nome AS buyer_name, us.nome AS seller_name
         FROM tb_mm_char_order o
         JOIN tb_mm_character ch ON ch.id_character = o.id_character
         LEFT JOIN tb_mm_player pb ON pb.id_user = o.id_buyer
         LEFT JOIN tb_mm_player ps ON ps.id_user = o.id_seller
         LEFT JOIN public.tb_user ub ON ub.id_user = o.id_buyer
         LEFT JOIN public.tb_user us ON us.id_user = o.id_seller
        WHERE o.status = 'chargeback'
        ORDER BY o.updated_at`
    )).rows;
    return {
      rules: {
        game: R.publicRules(),
        payMinCents,
        payMaxCents,
        route: route
          ? { rail: route.rail || null, feePercent: Number(route.feePercent) || 0, feeFixedCents: Number(route.feeFixedCents) || 0, minCents: num(route.minCents), maxCents: num(route.maxCents), releaseDays: num(route.releaseDays) }
          : null,
      },
      review: review.map((r) => ({
        id: r.id_listing,
        priceCents: Number(r.price_cents),
        medianCents: num(r.review_median_cents),
        createdAt: iso(r.created_at),
        seller: { nick: r.seller_nick || null, name: r.seller_name || null },
        character: charOf(r, deps),
      })),
      chargebacks: chargebacks.map((o) => ({
        id: o.id_order,
        priceCents: Number(o.price_cents),
        paidAt: iso(o.paid_at),
        updatedAt: iso(o.updated_at),
        buyer: { nick: o.buyer_nick || null, name: o.buyer_name || null },
        seller: { nick: o.seller_nick || null, name: o.seller_name || null },
        withBuyer: o.owner_now === o.id_buyer,
        character: charOf(o, deps),
      })),
    };
  }

  /** POST /char-sale/orders/:id/chargeback { decision: 'return' | 'keep' } — o admin tira o personagem da trava. */
  async function chargebackDecide(idAdmin, rawId, body = {}) {
    if (!uuid(rawId)) return fail("order");
    const decision = body && body.decision;
    if (decision !== "return" && decision !== "keep") return fail("decision");
    const now = deps.now();
    const c = await deps.pool.connect();
    try {
      await c.query("BEGIN");
      const o = (await c.query(`SELECT * FROM tb_mm_char_order WHERE id_order = $1 FOR UPDATE`, [rawId])).rows[0];
      if (!o) {
        await c.query("ROLLBACK");
        return fail("order");
      }
      if (o.status !== "chargeback") {
        await c.query("ROLLBACK");
        return fail("decided");
      }
      if (decision === "return") {
        const ch = (await c.query(`SELECT id_user FROM tb_mm_character WHERE id_character = $1 FOR UPDATE`, [o.id_character])).rows[0];
        if (!ch || ch.id_user !== o.id_buyer) {
          await c.query("ROLLBACK");
          return fail("gone");
        }
        await deps.transferOwnership(c, {
          idCharacter: o.id_character,
          from: o.id_buyer,
          to: o.id_seller,
          reason: "admin",
          trade: { kind: "admin", currency: "brl", price: 0, idListing: o.id_listing, idOrder: o.id_order },
        });
      }
      const status = decision === "return" ? "chargeback_returned" : "chargeback_kept";
      await c.query(
        `UPDATE tb_mm_char_order SET status = $2, decided_by = $3, decided_at = $4, closed_at = COALESCE(closed_at, $4), updated_at = now()
          WHERE id_order = $1`,
        [rawId, status, idAdmin, now]
      );
      await deps.insertEvents(c, o.id_character, [
        { at: now, kind: decision === "return" ? "char_sale_chargeback_returned" : "char_sale_chargeback_kept", data: { order: o.id_order } },
      ]);
      await c.query("COMMIT");
      log.info("chargeback.decided", { id_order: rawId, decision });
      return { ok: true, order: rawId, status };
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  return { open, orders, adminOverview, chargebackDecide, payRange };
}

const service = createCharSaleMarket();

module.exports = {
  ERRORS,
  createCharSaleMarket,
  open: (u) => service.open(u),
  orders: (u) => service.orders(u),
  adminOverview: () => service.adminOverview(),
  chargebackDecide: (a, id, b) => service.chargebackDecide(a, id, b),
  payRange: (o) => service.payRange(o),
};
