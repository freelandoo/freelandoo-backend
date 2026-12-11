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
        const block = R.canSell({ mine: true, status: ch.status, final: !!(ch.age && ch.age.final), origin, listed: listed.has(ch.id), others, open: openN, ...seller });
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
      return {
        rules: R.publicRules(),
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
      const k = (await c.query(`SELECT clan, sex FROM tb_mm_clan WHERE id_user = $1`, [idUser])).rows[0] || { clan: null, sex: null };
      const species = speciesOf(row.species, k.clan);
      const sex = Chars.speciesSex(species, row.sex || k.sex);
      await c.query(`UPDATE tb_mm_character SET species = COALESCE(species, $2), sex = COALESCE(sex, $3) WHERE id_character = $1`, [id, species, sex]);
      const fee = R.platformFee(cents);
      const ins = await c.query(
        `INSERT INTO tb_mm_market_listing (id_character, id_seller, price, price_cents, fee, currency, species, sex)
         VALUES ($1, $2, $3, $3, $4, 'brl', $5, $6) RETURNING id_listing`,
        [id, idUser, cents, fee, species, sex]
      );
      const idListing = ins.rows[0].id_listing;
      await LS.insertEvents(c, id, [{ at: ctx.now, kind: "char_sale_listed", data: { listing: idListing, priceCents: cents } }]);
      return { result: { op: "char_sale_list", listing: idListing, character: id, species, priceCents: cents, rules: R.CHAR_SALE_VERSION } };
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
      await c.query(
        `UPDATE tb_mm_market_listing SET price = $2, price_cents = $2, fee = $3, version = version + 1 WHERE id_listing = $1`,
        [rawId, cents, R.platformFee(cents)]
      );
      await LS.insertEvents(c, l.id_character, [{ at: ctx.now, kind: "char_sale_price", data: { listing: rawId, priceCents: cents } }]);
      return { result: { op: "char_sale_price", listing: rawId, character: l.id_character, priceCents: cents } };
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


MeuMundoCharSaleService.ERRORS = ERRORS;
MeuMundoCharSaleService.sellerFacts = sellerFacts;
MeuMundoCharSaleService.othersOf = othersOf;

module.exports = MeuMundoCharSaleService;
