// src/services/MeuMundoCharSaleService.js — Venda de personagens por R$ (10/12/2026).
//
// Aba "Meus personagens à venda" da plataforma games. Plano: MEU MUNDO 3D/planos/2026-12-10-venda-personagens-reais-PLANO.md.
// Regra pura em utils/mmItems/rules/charSale.js. Tudo atrás da flag MM_CHAR_SALE_ENABLED (sem ela: 503) e do papel
// de admin na rota (o Meu Mundo é só admin, D9).
//  • V0 — mine: os personagens da cápsula do usuário com a elegibilidade e o motivo da recusa.
//  • V2 — list / price / cancel: anunciar em R$ (centavos), mudar o preço e cancelar, por recibo idempotente.
//    O anúncio mora em tb_mm_market_listing com currency 'brl' (mig 490): o índice único de anúncio aberto
//    impede o mesmo personagem nos dois mercados, e a trava `listed` de descongelar/misturar vale sozinha.
// Nada de checkout/webhook aqui: a compra pelo Mercado Pago é a fatia V4 (espera o MP confirmar, D2).

const R = require("../utils/mmItems/rules/charSale");
const { verifiedUserSql } = require("../utils/verifiedBadge");
const Life = require("../utils/meuMundoLife");
const Chars = require("../utils/meuMundoCharacters");
const { speciesOf } = require("../utils/meuMundoSpecies");
const LS = require("../storages/MeuMundoLifeStorage");
const { rowToState } = LS;

const LifeService = () => require("./MeuMundoLifeService");
const CharacterService = () => require("./MeuMundoCharacterService");
const GearService = () => require("./MeuMundoGearService");

const ERRORS = {
  disabled: ["A venda de personagens está desligada por enquanto", 503],
  notFound: ["Personagem não encontrado", 404],
  notCapsule: ["Esse personagem não está na cápsula", 409],
  final: ["Ele já morreu: a Nívea o guardou só para a mistura", 409],
  adminTest: ["Personagem de teste do admin não pode ser vendido", 409],
  listed: ["Esse personagem já está anunciado no Mercado", 409],
  last: ["Você não pode vender o seu último personagem", 409],
  birth: ["Cadastre a sua data de nascimento para vender", 403],
  minor: ["Só maiores de 18 anos podem vender", 403],
  cpf: ["Cadastre o seu CPF para vender", 403],
  verified: ["Só quem tem o selo verificado pode vender", 403],
  openMax: ["Você já tem o máximo de anúncios abertos", 409],
  price: ["Preço fora da faixa (R$ 5,00 a R$ 2.000,00)", 400],
  listing: ["Anúncio não encontrado", 404],
  closed: ["Esse anúncio já foi vendido ou cancelado", 409],
  reserved: ["Alguém está pagando este personagem agora; espere a reserva de 30 minutos acabar", 409],
  // A7 (11/12/2026): personagem comprado em R$ durante a garantia / estornado depois dela
  warranty: ["Personagem comprado em garantia: ele não pode ser descongelado, misturado nem vendido até a garantia acabar", 409],
  lockedDispute: ["Esse personagem está travado por uma contestação de pagamento; a equipe vai decidir", 409],
};
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};

/** A flag (desligada por padrão: o MP ainda não confirmou que aceita a venda, D2). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v) => UUID.test(String(v || ""));

const openBrl = async (c, idUser) =>
  Number((await c.query(`SELECT COUNT(*)::int AS n FROM tb_mm_market_listing WHERE id_seller = $1 AND status = 'open' AND currency = 'brl'`, [idUser])).rows[0].n);

/** Preços pagos (centavos) da espécie nos últimos MEDIAN_DAYS dias: a curva da revisão (D13). */
const recentPrices = async (c, species) =>
  (await c.query(
    `SELECT price_cents FROM tb_mm_market_listing
      WHERE currency = 'brl' AND status = 'sold' AND species = $1 AND price_cents > 0
        AND closed_at > NOW() - ($2::int * INTERVAL '1 day')`,
    [species, R.DESIGN.MEDIAN_DAYS]
  )).rows.map((r) => Number(r.price_cents));

const enabled = () => /^(1|true|on|yes)$/i.test(String(process.env.MM_CHAR_SALE_ENABLED || "").trim());

/** Fatos do VENDEDOR (D4): idade, CPF e selo. O CPF nunca sai daqui, só se existe. */
async function sellerFacts(db, idUser, now = new Date()) {
  const r = await db.query(
    `SELECT u.data_nascimento, (u.cpf IS NOT NULL) AS has_cpf, ${verifiedUserSql("u.id_user")} AS verified
       FROM tb_user u WHERE u.id_user = $1`,
    [idUser]
  );
  const u = r.rows[0] || {};
  return { age: R.ageYears(u.data_nascimento || null, now), cpf: !!u.has_cpf, verified: !!u.verified };
}

/** Quantos OUTROS personagens vivos-ou-congelados (não finais, sem anúncio aberto) a pessoa tem. */
async function othersOf(c, idUser, exceptId, active) {
  const rows = (await c.query(
    `SELECT ch.* FROM tb_mm_character ch
      WHERE ch.id_user = $1 AND ch.status IN ('alive', 'capsule') AND ch.id_character <> $2
        AND NOT EXISTS (SELECT 1 FROM tb_mm_market_listing l WHERE l.id_character = ch.id_character AND l.status = 'open')`,
    [idUser, exceptId]
  )).rows;
  let n = 0;
  for (const row of rows) {
    const st = active && row.id_character === active.id ? active.s : rowToState(row);
    if (st.status === "dead" || Life.isFinal(st)) continue;
    n++;
  }
  return n;
}

class MeuMundoCharSaleService {
  static enabled() {
    return enabled();
  }

  /** GET /char-sale/mine — os personagens da cápsula com o que impede vender por R$. */
  static async mine(idUser) {
    if (!enabled()) return fail("disabled");
    return LifeService().withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const chars = await CharacterService().mine(c, idUser, s, ctx);
      const seller = await sellerFacts(c, idUser);
      const open = (await c.query(
        `SELECT id_character, id_listing, currency, price_cents, version FROM tb_mm_market_listing WHERE id_seller = $1 AND status = 'open'`,
        [idUser]
      )).rows;
      const openN = open.filter((x) => x.currency === "brl").length;
      const listed = new Map(open.map((x) => [x.id_character, x]));
      const origins = new Map((await c.query(`SELECT id_character, origin FROM tb_mm_character WHERE id_user = $1`, [idUser])).rows.map((x) => [x.id_character, x.origin]));
      const active = { id: ctx.row.id_character, s };
      const list = [];
      for (const ch of chars.list) {
        if (ch.status !== "capsule") continue; // a aba é do FREEZER
        const others = await othersOf(c, idUser, ch.id, active);
        const origin = origins.get(ch.id) || null;
        const block = R.canSell({ mine: true, status: ch.status, final: !!(ch.age && ch.age.final), origin, listed: listed.has(ch.id), others, open: openN, ...seller })
          // A7: comprado em R$ na garantia (ou travado por estorno tardio)
          || (await require("./MeuMundoCharSaleCheckoutService").lockOf(c, ch.id));
        list.push({
          id: ch.id,
          species: ch.species,
          sex: ch.sex,
          petName: ch.petName || null,
          serialText: ch.serialText,
          certCode: ch.certCode,
          stage: ch.stage,
          lineage: ch.lineage,
          rank: ch.rank ?? null,
          origin,
          block,
          listing: listed.has(ch.id)
            ? (({ id_listing, currency, price_cents, version }) => ({ id: id_listing, currency, priceCents: price_cents == null ? null : Number(price_cents), version }))(listed.get(ch.id))
            : null,
        });
      }
      // A8: a faixa que o Pix aceita (a rota pode ter mínimo maior que o do jogo) — a aba não deixa anunciar fora dela
      const pay = await require("./MeuMundoCharSaleMarketService").payRange();
      return {
        rules: { ...R.publicRules(), payMinCents: pay.payMinCents, payMaxCents: pay.payMaxCents },
        seller: { block: R.sellerBlock({ open: openN, ...seller }), age18: seller.age != null && seller.age >= R.DESIGN.MIN_AGE, cpf: seller.cpf, verified: seller.verified },
        characters: list,
      };
    });
  }

  /** POST /char-sale/list { key, character, priceCents } — anunciar em R$. */
  static async list(idUser, body = {}) {
    if (!enabled()) return fail("disabled");
    const id = String(body.character || "");
    if (!uuid(id)) return fail("notFound");
    const cents = Number(body.priceCents);
    if (R.priceError(cents)) return fail("price");
    return GearService().withReceipt(idUser, "char_sale_list", body.key, async (s, ctx) => {
      const c = ctx.client;
      const row = await LS.lockCharacter(c, idUser, id);
      if (!row) return fail("notFound");
      const st = rowToState(row);
      const others = await othersOf(c, idUser, id, { id: ctx.row.id_character, s });
      const listedNow = !!(await c.query(`SELECT 1 FROM tb_mm_market_listing WHERE id_character = $1 AND status = 'open'`, [id])).rows[0];
      const code = R.canSell({ mine: true, status: row.status, final: Life.isFinal(st), origin: row.origin, listed: listedNow, others, open: await openBrl(c, idUser), ...(await sellerFacts(c, idUser)) });
      if (code) return fail(code);
      // A7: comprado em R$ na garantia (ou travado por estorno tardio) não é revendido
      const held = await require("./MeuMundoCharSaleCheckoutService").lockOf(c, id);
      if (held) return fail(held);
      const k = (await c.query(`SELECT clan, sex FROM tb_mm_clan WHERE id_user = $1`, [idUser])).rows[0] || { clan: null, sex: null };
      const species = speciesOf(row.species, k.clan);
      const sex = Chars.speciesSex(species, row.sex || k.sex);
      await c.query(`UPDATE tb_mm_character SET species = COALESCE(species, $2), sex = COALESCE(sex, $3) WHERE id_character = $1`, [id, species, sex]);
      const fee = R.platformFee(cents);
      // D13: preço acima de 3× a mediana da espécie nasce em revisão (não pode ser comprado até o admin aprovar)
      const rv = R.reviewOf(cents, await recentPrices(c, species));
      const ins = await c.query(
        `INSERT INTO tb_mm_market_listing (id_character, id_seller, price, price_cents, fee, currency, species, sex, review_status, review_median_cents)
         VALUES ($1, $2, $3, $3, $4, 'brl', $5, $6, $7, $8) RETURNING id_listing`,
        [id, idUser, cents, fee, species, sex, rv.review ? "pending" : null, rv.medianCents]
      );
      const idListing = ins.rows[0].id_listing;
      await LS.insertEvents(c, id, [{ at: ctx.now, kind: "char_sale_listed", data: { listing: idListing, priceCents: cents } }]);
      return { result: { op: "char_sale_list", listing: idListing, character: id, species, priceCents: cents, review: rv.review, rules: R.CHAR_SALE_VERSION } };
    }, (res) => res.op === "char_sale_list" && res.character === id);
  }

  /** POST /char-sale/:id/price { key, priceCents } — mudar o preço de um anúncio aberto (editável depois). */
  static async price(idUser, rawId, body = {}) {
    if (!enabled()) return fail("disabled");
    if (!uuid(rawId)) return fail("listing");
    const cents = Number(body.priceCents);
    if (R.priceError(cents)) return fail("price");
    return GearService().withReceipt(idUser, "char_sale_price", body.key, async (s, ctx) => {
      const c = ctx.client;
      const l = (await c.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1 AND id_seller = $2 FOR UPDATE`, [rawId, idUser])).rows[0];
      if (!l || l.currency !== "brl") return fail("listing");
      if (l.status !== "open") return fail("closed");
      if (l.reserved_until && new Date(l.reserved_until).getTime() > Date.now()) return fail("reserved");
      // D13: o preço novo passa de novo pela curva; já aprovado pelo admin só volta à revisão se subir
      const rv = R.reviewOf(cents, await recentPrices(c, l.species));
      const approvedUp = l.review_status === "approved" && cents > Number(l.price_cents);
      const review = rv.review && (l.review_status !== "approved" || approvedUp) ? "pending" : rv.review ? l.review_status : null;
      await c.query(
        `UPDATE tb_mm_market_listing SET price = $2, price_cents = $2, fee = $3, version = version + 1, review_status = $4, review_median_cents = $5
          WHERE id_listing = $1`,
        [rawId, cents, R.platformFee(cents), review, rv.medianCents]
      );
      await LS.insertEvents(c, l.id_character, [{ at: ctx.now, kind: "char_sale_price", data: { listing: rawId, priceCents: cents } }]);
      return { result: { op: "char_sale_price", listing: rawId, character: l.id_character, priceCents: cents, review: review === "pending" } };
    }, (res) => res.op === "char_sale_price" && res.listing === rawId && res.priceCents === cents);
  }

  /** POST /char-sale/:id/cancel { key } — cancelar (o personagem volta a ser só dele, como estava). */
  static async cancel(idUser, rawId, body = {}) {
    if (!enabled()) return fail("disabled");
    if (!uuid(rawId)) return fail("listing");
    return GearService().withReceipt(idUser, "char_sale_cancel", body.key, async (s, ctx) => {
      const c = ctx.client;
      const l = (await c.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1 AND id_seller = $2 FOR UPDATE`, [rawId, idUser])).rows[0];
      if (!l || l.currency !== "brl") return fail("listing");
      if (l.status !== "open") return fail("closed");
      if (l.reserved_until && new Date(l.reserved_until).getTime() > Date.now()) return fail("reserved");
      await c.query(`UPDATE tb_mm_market_listing SET status = 'canceled', closed_at = NOW(), version = version + 1 WHERE id_listing = $1`, [rawId]);
      await LS.insertEvents(c, l.id_character, [{ at: ctx.now, kind: "char_sale_canceled", data: { listing: rawId } }]);
      return { result: { op: "char_sale_cancel", listing: rawId, character: l.id_character } };
    }, (res) => res.op === "char_sale_cancel" && res.listing === rawId);
  }
}


/**
 * A7 (D13) — fila de revisão do admin: anúncios em R$ abertos com preço fora da curva da espécie.
 * GET /char-sale/review → lista; POST /char-sale/:id/review { approve } → aprova (pode ser comprado) ou recusa
 * (o anúncio é cancelado e o personagem volta a ser só do vendedor). A tela é da A8.
 */
MeuMundoCharSaleService.reviewQueue = async function reviewQueue() {
  const pool = require("../databases");
  const rows = (await pool.query(
    `SELECT l.id_listing, l.id_character, l.id_seller, l.species, l.price_cents, l.review_median_cents, l.created_at
       FROM tb_mm_market_listing l
      WHERE l.currency = 'brl' AND l.status = 'open' AND l.review_status = 'pending'
      ORDER BY l.created_at`
  )).rows;
  return {
    listings: rows.map((r) => ({
      id: r.id_listing,
      character: r.id_character,
      seller: r.id_seller,
      species: r.species,
      priceCents: Number(r.price_cents),
      medianCents: r.review_median_cents == null ? null : Number(r.review_median_cents),
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    })),
  };
};

MeuMundoCharSaleService.reviewDecide = async function reviewDecide(idAdmin, rawId, body = {}) {
  if (!uuid(rawId)) return fail("listing");
  if (typeof body.approve !== "boolean") return fail("listing");
  const pool = require("../databases");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const l = (await c.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1 FOR UPDATE`, [rawId])).rows[0];
    if (!l || l.currency !== "brl" || l.review_status !== "pending") {
      await c.query("ROLLBACK");
      return fail("listing");
    }
    if (l.status !== "open") {
      await c.query("ROLLBACK");
      return fail("closed");
    }
    if (body.approve) {
      await c.query(
        `UPDATE tb_mm_market_listing SET review_status = 'approved', reviewed_at = NOW(), reviewed_by = $2, version = version + 1 WHERE id_listing = $1`,
        [rawId, idAdmin]
      );
    } else {
      await c.query(
        `UPDATE tb_mm_market_listing SET status = 'canceled', closed_at = NOW(), reviewed_at = NOW(), reviewed_by = $2, version = version + 1 WHERE id_listing = $1`,
        [rawId, idAdmin]
      );
    }
    await LS.insertEvents(c, l.id_character, [
      { at: new Date(), kind: body.approve ? "char_sale_review_ok" : "char_sale_review_no", data: { listing: rawId } },
    ]);
    await c.query("COMMIT");
    return { ok: true, listing: rawId, approved: body.approve };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
};

MeuMundoCharSaleService.ERRORS = ERRORS;
MeuMundoCharSaleService.recentPrices = recentPrices;
MeuMundoCharSaleService.sellerFacts = sellerFacts;
MeuMundoCharSaleService.othersOf = othersOf;

module.exports = MeuMundoCharSaleService;
