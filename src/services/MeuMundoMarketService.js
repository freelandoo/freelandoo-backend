// src/services/MeuMundoMarketService.js — Runas v2 F7 (09/12/2026): MERCADO DE PERSONAGENS CONGELADOS (virtual).
//
// Regra em utils/mmItems/rules/market.js. Moeda: Marcos do Mercado (não se compra com Gold nem vira Gold).
// Tudo por recibo idempotente (GearService.withReceipt → withLife do jogador que age):
//  • ANUNCIAR (market_list): personagem da cápsula, do dono, não morto/final, sem anúncio aberto, e o vendedor
//    fica com pelo menos outro vivo-ou-congelado. Anunciado = travado (descongelar e misturar recusam).
//  • CANCELAR (market_cancel): o anúncio fecha e o personagem volta a ser só dele, como estava.
//  • COMPRAR (market_buy): UMA transação — anúncio e personagem com FOR UPDATE, Marcos pelo livro (débito do
//    comprador, crédito do vendedor menos a taxa, que some), dono antigo fechado (until) e novo aberto
//    (reason 'market'), id_user muda, a certidão NÃO muda (só ganha o evento). Dois compradores ao mesmo tempo:
//    o lock do anúncio deixa um só.
// O que é da CONTA fica com o vendedor: equipamento (o loadout do personagem é desfeito), runas, moedas.

const pool = require("../databases");
const M = require("../utils/mmItems/rules/market");
const Life = require("../utils/meuMundoLife");
const Chars = require("../utils/meuMundoCharacters");
const { speciesOf } = require("../utils/meuMundoSpecies");
const LS = require("../storages/MeuMundoLifeStorage");
const { rowToState } = require("../storages/MeuMundoLifeStorage");
const GearStore = require("../storages/MeuMundoGearStorage");
const AdvStore = require("../storages/MeuMundoAdventureStorage");
const Adv = require("../utils/meuMundoAdventure");

const GearService = () => require("./MeuMundoGearService");
const LifeService = () => require("./MeuMundoLifeService");
const CharacterService = () => require("./MeuMundoCharacterService");

const ERRORS = {
  notFound: ["Personagem não encontrado", 404],
  notCapsule: ["Esse personagem não está na cápsula", 409],
  final: ["Ele já morreu: a Nívea o guardou só para a mistura", 409],
  listed: ["Esse personagem já está anunciado no Mercado", 409],
  // A7 (11/12/2026): personagem comprado em R$ durante a garantia / estornado depois dela
  warranty: ["Personagem comprado em garantia: ele não pode ser descongelado, misturado nem vendido até a garantia acabar", 409],
  lockedDispute: ["Esse personagem está travado por uma contestação de pagamento; a equipe vai decidir", 409],
  last: ["Você não pode vender o seu último personagem", 409],
  openMax: ["Você já tem o máximo de anúncios abertos", 409],
  price: ["Preço fora da faixa do Mercado", 400],
  listing: ["Anúncio não encontrado", 404],
  closed: ["Esse anúncio já foi vendido ou cancelado", 409],
  own: ["Esse anúncio é seu", 409],
  version: ["O anúncio mudou; confira e tente de novo", 409],
  full: ["A cápsula está cheia", 409],
  marks: ["Marcos do Mercado insuficientes", 402],
  gone: ["Esse personagem não pode mais ser vendido", 409],
};
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v) => UUID.test(String(v || ""));
const iso = (v) => (v ? new Date(v).toISOString() : null);

async function clanOf(db, idUser) {
  const r = await db.query(`SELECT clan, sex FROM tb_mm_clan WHERE id_user = $1`, [idUser]);
  return r.rows[0] || { clan: null, sex: null };
}

/** Saldo de Marcos (pilha). */
async function marksOf(db, idUser) {
  const r = await db.query(`SELECT qty FROM tb_mm_gear WHERE id_user = $1 AND item_id = $2`, [idUser, M.MARK]);
  return r.rows[0] ? Number(r.rows[0].qty) : 0;
}

/** O anúncio aberto do personagem (o serviço de personagens usa para travar descongelar/misturar). */
// (qualquer moeda: um personagem anunciado em R$ também fica travado — mig 490)
async function openListing(db, idCharacter) {
  const r = await db.query(`SELECT id_listing FROM tb_mm_market_listing WHERE id_character = $1 AND status = 'open'`, [idCharacter]);
  return r.rows[0] ? r.rows[0].id_listing : null;
}

/** Quantos OUTROS personagens o vendedor ainda tem vivos-ou-congelados (sem os finais e os já anunciados). */
async function othersOf(c, idUser, exceptId, active) {
  const rows = (await c.query(
    `SELECT ch.* FROM tb_mm_character ch
      WHERE ch.id_user = $1 AND ch.status IN ('alive', 'capsule') AND ch.id_character <> $2
        AND NOT EXISTS (SELECT 1 FROM tb_mm_market_listing l WHERE l.id_character = ch.id_character AND l.status = 'open')`,
    [idUser, exceptId]
  )).rows;
  let n = 0;
  for (const row of rows) {
    // o ativo vale pelo estado simulado agora (pode ter morrido desde a última gravação)
    const st = active && row.id_character === active.id ? active.s : rowToState(row);
    if (st.status === "dead" || Life.isFinal(st)) continue;
    n++;
  }
  return n;
}

/**
 * V3 (10/12/2026): A TROCA DE DONO, uma só para o mercado em Marcos (F7) e a venda em R$ (V4). Dentro da
 * transação de quem chama, com o personagem já travado (FOR UPDATE). O personagem vai para a conta `to` com
 * `generation` nova; a aventura muda de dono; o loadout é desfeito (o equipamento é da conta de quem vendeu);
 * fecha o dono antigo (until) e abre o novo com `reason` (CHECK da mig 340). Com `trade`, grava a linha no
 * registro append-only (tb_mm_character_trade, mig 490) que a certidão lê. A certidão em si não muda.
 */
async function transferOwnership(c, { idCharacter, from, to, reason = "market", trade = null }) {
  const gen = await LS.nextGeneration(c, to);
  await c.query(`UPDATE tb_mm_character SET id_user = $2, generation = $3 WHERE id_character = $1`, [idCharacter, to, gen]);
  await c.query(`UPDATE tb_mm_char_adventure SET id_user = $2 WHERE id_character = $1`, [idCharacter, to]);
  await c.query(`DELETE FROM tb_mm_loadout WHERE id_character = $1`, [idCharacter]);
  await c.query(`UPDATE tb_mm_character_owner SET until = NOW() WHERE id_character = $1 AND until IS NULL`, [idCharacter]);
  await c.query(`INSERT INTO tb_mm_character_owner (id_character, id_user, reason) VALUES ($1, $2, $3)`, [idCharacter, to, reason]);
  if (trade) {
    await c.query(
      `INSERT INTO tb_mm_character_trade (id_character, kind, id_from, id_to, currency, price, id_listing, id_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [idCharacter, trade.kind || "sale", from || null, to, trade.currency, Math.max(0, Math.round(Number(trade.price) || 0)), trade.idListing || null, trade.idOrder || null]
    );
  }
  return { generation: gen };
}

const openCount = async (c, idUser) =>
  Number((await c.query(`SELECT COUNT(*)::int AS n FROM tb_mm_market_listing WHERE id_seller = $1 AND status = 'open' AND currency = 'marks'`, [idUser])).rows[0].n);

/** Vitrine: uma linha do anúncio com o que é público do personagem. */
function card(r) {
  return {
    id: r.id_listing,
    character: r.id_character,
    species: r.species,
    sex: r.sex,
    price: r.price,
    status: r.status,
    version: r.version,
    createdAt: iso(r.created_at),
    closedAt: iso(r.closed_at),
    seller: r.seller_nick || null,
    serialText: r.serial != null ? Chars.serialText(r.serial) : null,
    certCode: r.cert_code || null,
    lineage: r.lineage_gen != null ? Number(r.lineage_gen) : null,
    summonSeries: r.summon_series == null ? null : Number(r.summon_series),
    origin: r.origin || null,
    // CLASSE (10/12/2026): é do indivíduo, vai junto na venda
    rank: require("./MeuMundoCharacterService").rankOf({ seed: r.ch_seed, genetics: r.ch_genetics }, r.species),
  };
}

const CARD_SQL = `SELECT l.*, ch.serial, ch.cert_code, ch.lineage_gen, ch.summon_series, ch.origin, ch.seed AS ch_seed, ch.genetics AS ch_genetics, pl.nickname AS seller_nick
                    FROM tb_mm_market_listing l
                    JOIN tb_mm_character ch ON ch.id_character = l.id_character
                    LEFT JOIN tb_mm_player pl ON pl.id_user = l.id_seller`;

class MeuMundoMarketService {
  /** GET /market?species=&sort=price|new — anúncios abertos + regras + saldo de Marcos. */
  static async browse(idUser, query = {}) {
    const species = query.species && Chars.speciesById(String(query.species)) ? String(query.species) : null;
    const order = query.sort === "new" ? "l.created_at DESC" : "l.price ASC, l.created_at ASC";
    const r = await pool.query(
      `${CARD_SQL} WHERE l.status = 'open' AND l.currency = 'marks' ${species ? "AND l.species = $1" : ""} ORDER BY ${order} LIMIT 60`,
      species ? [species] : []
    );
    return {
      rules: M.publicRules(),
      marks: await marksOf(pool, idUser),
      listings: r.rows.map((x) => ({ ...card(x), mine: x.id_seller === idUser })),
    };
  }

  /**
   * GET /market/:id — o anúncio, a certidão pública (ficha, picos, pais, origem, série) e o histórico de donos
   * (só apelidos do jogo e datas: nada privado). Vale também para anúncio fechado (o comprador revê o que levou).
   */
  static async detail(idUser, rawId) {
    if (!uuid(rawId)) return fail("listing");
    const r = await pool.query(`${CARD_SQL} WHERE l.id_listing = $1 AND l.currency = 'marks'`, [rawId]);
    const x = r.rows[0];
    if (!x) return fail("listing");
    // anúncio fechado só para quem vendeu ou comprou
    if (x.status !== "open" && x.id_seller !== idUser && x.id_buyer !== idUser) return fail("listing");
    const cert = await CharacterService().certificate(x.cert_code);
    const owners = await pool.query(
      `SELECT o.since, o.until, o.reason, pl.nickname
         FROM tb_mm_character_owner o LEFT JOIN tb_mm_player pl ON pl.id_user = o.id_user
        WHERE o.id_character = $1 ORDER BY o.since ASC, o.id_owner ASC`,
      [x.id_character]
    );
    const sales = await pool.query(
      `SELECT price, closed_at FROM tb_mm_market_listing WHERE id_character = $1 AND status = 'sold' AND currency = 'marks' ORDER BY closed_at ASC`,
      [x.id_character]
    );
    return {
      rules: M.publicRules(),
      marks: await marksOf(pool, idUser),
      listing: { ...card(x), mine: x.id_seller === idUser },
      certificate: cert && !cert.error ? cert.certificate : null,
      owners: owners.rows.map((o) => ({ nickname: o.nickname || null, since: iso(o.since), until: iso(o.until), reason: o.reason })),
      sales: sales.rows.map((s) => ({ price: s.price, at: iso(s.closed_at) })),
    };
  }

  /** GET /market/mine — os personagens da pessoa com o que impede anunciar, os anúncios e o que ela comprou. */
  static async mine(idUser) {
    return LifeService().withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const chars = await CharacterService().mine(c, idUser, s, ctx);
      const open = await openCount(c, idUser);
      const active = { id: ctx.row.id_character, s };
      const listed = new Map((await c.query(`SELECT id_character, id_listing FROM tb_mm_market_listing WHERE id_seller = $1 AND status = 'open'`, [idUser])).rows.map((x) => [x.id_character, x.id_listing]));
      const list = [];
      for (const ch of chars.list) {
        const others = await othersOf(c, idUser, ch.id, active);
        const code = M.canList({ status: ch.status, final: !!(ch.age && ch.age.final), mine: true, listed: listed.has(ch.id), others, open });
        list.push({ id: ch.id, status: ch.status, species: ch.species, sex: ch.sex, serialText: ch.serialText, certCode: ch.certCode, stage: ch.stage, activeDays: ch.activeDays, peaks: ch.peaks, petName: ch.petName, lineage: ch.lineage, rank: ch.rank ?? null, block: code, listing: listed.get(ch.id) || null, minPrice: M.minPrice(ch.species) });
      }
      const mineRows = await c.query(`${CARD_SQL} WHERE (l.id_seller = $1 OR l.id_buyer = $1) AND l.currency = 'marks' ORDER BY COALESCE(l.closed_at, l.created_at) DESC LIMIT 40`, [idUser]);
      return {
        rules: M.publicRules(),
        marks: await marksOf(c, idUser),
        characters: list,
        listings: mineRows.rows.map((x) => ({ ...card(x), fee: x.fee, role: x.id_seller === idUser ? "seller" : "buyer" })),
      };
    });
  }

  /** POST /market/list { key, character, price } — anunciar. */
  static async list(idUser, body = {}) {
    const id = String(body.character || "");
    if (!uuid(id)) return fail("notFound");
    const price = Number(body.price);
    return GearService().withReceipt(idUser, "market_list", body.key, async (s, ctx) => {
      const c = ctx.client;
      const row = await LS.lockCharacter(c, idUser, id);
      if (!row) return fail("notFound");
      const st = rowToState(row);
      const others = await othersOf(c, idUser, id, { id: ctx.row.id_character, s });
      const code = M.canList({ status: row.status, final: Life.isFinal(st), mine: true, listed: !!(await openListing(c, id)), others, open: await openCount(c, idUser) });
      if (code) return fail(code);
      // A7: comprado em R$ na garantia (ou travado por estorno tardio) não vai ao Mercado
      const held = await require("./MeuMundoCharSaleCheckoutService").lockOf(c, id);
      if (held) return fail(held);
      // a espécie de quem não tem (personagem antigo da classe) fica gravada: depois de vendido, não depende do dono
      const k = await clanOf(c, idUser);
      const species = speciesOf(row.species, k.clan);
      const sex = Chars.speciesSex(species, row.sex || k.sex);
      if (M.priceError(species, price)) return fail("price");
      await c.query(`UPDATE tb_mm_character SET species = COALESCE(species, $2), sex = COALESCE(sex, $3) WHERE id_character = $1`, [id, species, sex]);
      const ins = await c.query(
        `INSERT INTO tb_mm_market_listing (id_character, id_seller, price, species, sex) VALUES ($1, $2, $3, $4, $5) RETURNING id_listing`,
        [id, idUser, price, species, sex]
      );
      const idListing = ins.rows[0].id_listing;
      await LS.insertEvents(c, id, [{ at: ctx.now, kind: "market_listed", data: { listing: idListing, price } }]);
      return { result: { op: "list", listing: idListing, character: id, species, price, rules: M.MARKET_VERSION } };
    }, (res) => res.op === "list" && res.character === id);
  }

  /** POST /market/:id/cancel { key } — cancelar (o personagem volta a ser só dele, como estava). */
  static async cancel(idUser, rawId, body = {}) {
    if (!uuid(rawId)) return fail("listing");
    return GearService().withReceipt(idUser, "market_cancel", body.key, async (s, ctx) => {
      const c = ctx.client;
      const l = (await c.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1 AND id_seller = $2 FOR UPDATE`, [rawId, idUser])).rows[0];
      if (!l || l.currency !== "marks") return fail("listing");
      if (l.status !== "open") return fail("closed");
      await c.query(`UPDATE tb_mm_market_listing SET status = 'canceled', closed_at = NOW(), version = version + 1 WHERE id_listing = $1`, [rawId]);
      await LS.insertEvents(c, l.id_character, [{ at: ctx.now, kind: "market_canceled", data: { listing: rawId } }]);
      return { result: { op: "cancel", listing: rawId, character: l.id_character } };
    }, (res) => res.op === "cancel" && res.listing === rawId);
  }

  /** POST /market/:id/buy { key, version? } — comprar (uma transação; o lock do anúncio deixa um só comprador). */
  static async buy(idUser, rawId, body = {}) {
    if (!uuid(rawId)) return fail("listing");
    return GearService().withReceipt(idUser, "market_buy", body.key, async (s, ctx) => {
      const c = ctx.client;
      const l = (await c.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1 FOR UPDATE`, [rawId])).rows[0];
      if (!l || l.currency !== "marks") return fail("listing"); // R$ não se compra com Marcos (V4: Mercado Pago)
      if (l.status !== "open") return fail("closed");
      if (l.id_seller === idUser) return fail("own");
      if (body.version != null && body.version !== "" && Number(body.version) !== Number(l.version)) return fail("version");
      const seller = l.id_seller;
      const row = (await c.query(`SELECT * FROM tb_mm_character WHERE id_character = $1 AND id_user = $2 FOR UPDATE`, [l.id_character, seller])).rows[0];
      if (!row || row.status !== "capsule" || Life.isFinal(rowToState(row))) return fail("gone");
      if ((await LS.capsuleCount(c, idUser)) >= Chars.CAPSULE.SLOTS) return fail("full");
      const have = (await GearStore.lockItem(c, idUser, M.MARK))?.qty || 0;
      if (have < l.price) return fail("marks");
      const { fee, seller: sellerGets } = M.split(l.price);

      // Marcos pelo livro: débito do comprador (vai para o recibo dele pelo attachLedger do withReceipt)…
      if ((await GearStore.addStack(c, idUser, M.MARK, -l.price)) == null) return fail("marks");
      // …e crédito do vendedor com recibo próprio (no personagem que ele joga agora), teto alto: venda não perde Marcos
      const sellerActive = (await c.query(
        `SELECT id_character FROM tb_mm_character WHERE id_user = $1 AND id_character <> $2 ORDER BY (status = 'alive') DESC, generation DESC LIMIT 1`,
        [seller, l.id_character]
      )).rows[0];
      const saleRec = await AdvStore.insertReceipt(c, {
        idUser: seller,
        idCharacter: sellerActive ? sellerActive.id_character : l.id_character,
        source: "market_sale",
        actionKey: `sale:${rawId}`,
        rules: Adv.RULES_VERSION,
        result: { op: "sale", listing: rawId, character: l.id_character, species: l.species, price: l.price, fee },
        deltas: { marks: sellerGets },
        items: [],
      });
      await GearStore.addStack(c, seller, M.MARK, sellerGets, saleRec ? saleRec.eventId : null, M.DESIGN.STACK_MAX);

      // o dono muda (equipamento é da conta do vendedor; a certidão fica como está) + linha no registro de trocas
      await transferOwnership(c, { idCharacter: l.id_character, from: seller, to: idUser, reason: "market",
        trade: { kind: "sale", currency: "marks", price: l.price, idListing: rawId } });
      await c.query(
        `UPDATE tb_mm_market_listing SET status = 'sold', id_buyer = $2, fee = $3, closed_at = NOW(), version = version + 1 WHERE id_listing = $1`,
        [rawId, idUser, fee]
      );
      await LS.insertEvents(c, l.id_character, [{ at: ctx.now, kind: "market_sold", data: { listing: rawId, price: l.price } }]);
      return {
        result: { op: "buy", listing: rawId, character: l.id_character, species: l.species, sex: l.sex, price: l.price, certCode: row.cert_code },
        deltas: { marks: -l.price },
      };
    }, (res) => res.op === "buy" && res.listing === rawId);
  }

  /**
   * Marcos de uma vitória conferida (chamado do fim da luta, na transação do recibo). Teto por dia (dia de
   * Brasília) contado pelos recibos que já pagaram Marcos hoje. Devolve quantos entraram.
   */
  static async earnFromFight(c, idUser, spec, idReceipt) {
    const today = Number((await c.query(
      `SELECT COALESCE(SUM((result->>'marks')::int), 0) AS n FROM tb_mm_receipt
        WHERE id_user = $1 AND result ? 'marks'
          AND created_at >= (date_trunc('day', NOW() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')`,
      [idUser]
    )).rows[0].n);
    const n = M.capped(M.fightMarks(spec), today);
    if (n <= 0) return 0;
    await GearStore.addStack(c, idUser, M.MARK, n, idReceipt, M.DESIGN.STACK_MAX);
    return n;
  }
}

MeuMundoMarketService.openListing = openListing;
MeuMundoMarketService.transferOwnership = transferOwnership;
MeuMundoMarketService.ERRORS = ERRORS;

module.exports = MeuMundoMarketService;
