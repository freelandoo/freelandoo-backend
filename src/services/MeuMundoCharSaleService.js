// src/services/MeuMundoCharSaleService.js — Venda de personagens por R$ (10/12/2026).
//
// Aba "Meus personagens à venda" da plataforma games. Plano: MEU MUNDO 3D/planos/2026-12-10-venda-personagens-reais-PLANO.md.
// Regra pura em utils/mmItems/rules/charSale.js. Tudo atrás da flag MM_CHAR_SALE_ENABLED (sem ela: 503) e do papel
// de admin na rota (o Meu Mundo é só admin, D9).
//  • V0 — mine: os personagens da cápsula do usuário com a elegibilidade e o motivo da recusa.
// Nada de checkout/webhook aqui: a compra pelo Mercado Pago é a fatia V4 (espera o MP confirmar, D2).

const R = require("../utils/mmItems/rules/charSale");
const { verifiedUserSql } = require("../utils/verifiedBadge");
const Life = require("../utils/meuMundoLife");
const { rowToState } = require("../storages/MeuMundoLifeStorage");

const LifeService = () => require("./MeuMundoLifeService");
const CharacterService = () => require("./MeuMundoCharacterService");

const ERRORS = {
  disabled: ["A venda de personagens está desligada por enquanto", 503],
};
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};

/** A flag (desligada por padrão: o MP ainda não confirmou que aceita a venda, D2). */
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
        `SELECT id_character, id_listing, price FROM tb_mm_market_listing WHERE id_seller = $1 AND status = 'open'`,
        [idUser]
      )).rows;
      const listed = new Map(open.map((x) => [x.id_character, x]));
      const origins = new Map((await c.query(`SELECT id_character, origin FROM tb_mm_character WHERE id_user = $1`, [idUser])).rows.map((x) => [x.id_character, x.origin]));
      const active = { id: ctx.row.id_character, s };
      const list = [];
      for (const ch of chars.list) {
        if (ch.status !== "capsule") continue; // a aba é do FREEZER
        const others = await othersOf(c, idUser, ch.id, active);
        const origin = origins.get(ch.id) || null;
        const block = R.canSell({ mine: true, status: ch.status, final: !!(ch.age && ch.age.final), origin, listed: listed.has(ch.id), others, open: 0, ...seller });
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
          listing: listed.has(ch.id) ? { id: listed.get(ch.id).id_listing } : null,
        });
      }
      return {
        rules: R.publicRules(),
        seller: { block: R.sellerBlock({ open: 0, ...seller }), age18: seller.age != null && seller.age >= R.DESIGN.MIN_AGE, cpf: seller.cpf, verified: seller.verified },
        characters: list,
      };
    });
  }
}

MeuMundoCharSaleService.ERRORS = ERRORS;
MeuMundoCharSaleService.sellerFacts = sellerFacts;
MeuMundoCharSaleService.othersOf = othersOf;

module.exports = MeuMundoCharSaleService;
