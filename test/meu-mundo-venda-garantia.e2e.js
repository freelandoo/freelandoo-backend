// Venda de personagens por R$ — garantia no jogo e antifraude (Projeto A, fatia A7, mig 704).
// Comprado na garantia: não descongela, não mistura, não vai ao Mercado (Marcos) nem é revendido em R$ (`warranty`);
// garantia contestada continua travada; estorno total DENTRO da garantia devolve o personagem ao vendedor (troca
// 'refund', dono com motivo refund, garantia REFUNDED, livro REFUND) e é idempotente; estorno parcial é ignorado;
// estorno DEPOIS de liberado = 'chargeback', personagem fica com o comprador travado (`lockedDispute`) e a equipe é
// avisada. Antifraude (D13): mesmo documento, 5 vendas/compras pagas em 24 h, preço > 3× a mediana → revisão do admin.
// Gateway, rota, contas, intenção, livro e alerta são FALSOS (injetados); o banco é real.
// EXCLUSIVAMENTE banco local descartável (o schema public é recriado):
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/mm_venda_test node test/meu-mundo-venda-garantia.e2e.js
const target = process.env.TEST_DATABASE_URL;
let parsed;
try { parsed = new URL(target); } catch { /* guard below */ }
if (!parsed || !["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/mm_venda_test") {
  console.error("Use somente TEST_DATABASE_URL local com banco descartável mm_venda_test.");
  process.exit(2);
}
process.env.DATABASE_URL = target;
process.env.DATABASE_SSL = "false";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const key = () => crypto.randomUUID();
let checks = 0;
function check(name, condition, info = "") { assert.ok(condition, name + (info ? " — " + info : "")); checks++; console.log(`✓ ${name}`); }

async function bootstrap(pool) {
  await pool.query(`DROP SCHEMA public CASCADE`);
  await pool.query(`CREATE SCHEMA public`);
  await pool.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, nome TEXT, email TEXT, is_minor BOOLEAN NOT NULL DEFAULT FALSE,
                    cpf CHAR(11) NULL, data_nascimento DATE NULL, telefone TEXT NULL)`);
  await pool.query(`CREATE TABLE tb_user_verification (id_user UUID PRIMARY KEY, paid_until TIMESTAMPTZ)`);
  await pool.query(`CREATE TABLE tb_profile (id_profile UUID PRIMARY KEY DEFAULT gen_random_uuid(), id_user UUID, display_name TEXT,
                    avatar_url TEXT, is_user_account BOOLEAN DEFAULT FALSE, deleted_at TIMESTAMPTZ NULL)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  const dir = path.join(__dirname, "../src/databases/migrations");
  for (const file of fs.readdirSync(dir).filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f)).sort()) {
    await pool.query(fs.readFileSync(path.join(dir, file), "utf8"));
  }
  for (const f of ["700_pagamentos_seller_account_escrow.sql", "703_mm_char_sale_checkout.sql", "704_mm_char_sale_warranty.sql"]) {
    await pool.query(fs.readFileSync(path.join(dir, f), "utf8"));
  }
  await pool.query(fs.readFileSync(path.join(dir, "704_mm_char_sale_warranty.sql"), "utf8")); // idempotente
}

async function main() {
  const pool = require("../src/databases");
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Chars = require("../src/services/MeuMundoCharacterService");
  const Market = require("../src/services/MeuMundoMarketService");
  const Sale = require("../src/services/MeuMundoCharSaleService");
  const Checkout = require("../src/services/MeuMundoCharSaleCheckoutService");
  const R = require("../src/utils/mmItems/rules/charSale");

  // ── regra pura ──
  check("mediana ímpar/par", R.median([30, 10, 20]) === 20 && R.median([10, 20, 30, 40]) === 25 && R.median([]) === null);
  check("sem curva (< 3 vendas): não revisa", R.reviewOf(999999, [1000, 1000]).review === false);
  check("3× a mediana ainda passa; acima revisa", !R.reviewOf(3000, [1000, 1000, 1000]).review && R.reviewOf(3001, [1000, 1000, 1000]).review);
  check("trava: pago+HELD/DISPUTED = warranty", R.lockOf({ orderStatus: "paid", holdStatus: "HELD" }) === "warranty" && R.lockOf({ orderStatus: "paid", holdStatus: "DISPUTED" }) === "warranty");
  check("trava: liberado/estornado = livre; chargeback = lockedDispute",
    R.lockOf({ orderStatus: "paid", holdStatus: "RELEASED" }) === null && R.lockOf({ orderStatus: "refunded" }) === null && R.lockOf({ orderStatus: "chargeback" }) === "lockedDispute");
  check("mesmo documento (com pontuação) = sameOwner", R.dealBlock({ sellerDoc: "529.982.247-25", buyerDoc: "52998224725" }) === "sameOwner");
  check("5 por dia de cada lado", R.dealBlock({ sellerSales24h: 5 }) === "sellerDaily" && R.dealBlock({ buyerBuys24h: 5 }) === "buyerDaily" && R.dealBlock({ sellerSales24h: 4, buyerBuys24h: 4 }) === null);

  // ── falsos ──
  const charges = [];
  const ledger = [];
  const alerts = [];
  let seq = 0;
  const rail = {
    async createCharge(req) { seq += 1; charges.push(req); return { id: `pay_${seq}`, status: "PENDING", pix: { payload: `PIX-${seq}` } }; },
    async refund() { return { ok: true }; },
  };
  const fakeIntents = { async create() { return { id_payment_intent: key() }; }, async setProviderRef() {} };
  const approved = new Set();
  const docs = {};
  let now = new Date("2026-12-11T15:00:00Z");
  const svc = Checkout.createCharSaleCheckout({
    pool,
    now: () => now,
    enabled: () => true,
    rail: () => rail,
    routeFor: async () => ({ rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", feePercent: 0, feeFixedCents: 0, minCents: 1000, maxCents: 200000, releaseDays: 8 }),
    receivingAccount: async (db, u) => (approved.has(u) ? { userId: u, apiKeyEnc: `enc:${u}`, docNumber: docs[u], walletId: `w_${u}` } : null),
    intents: fakeIntents,
    ledger: () => ({ async record(c, e) { ledger.push(e); }, async reverse(c, q) { ledger.push({ entryKind: q.entryKind, reverse: q }); } }),
    alert: async (a) => { alerts.push(a); },
  });
  const session = (o, paymentId) => ({ id: "s", metadata: { type: "mm_char_sale", id_order: o.id }, payment_intent: paymentId });
  const owner = async (id) => (await pool.query(`SELECT id_user, status FROM tb_mm_character WHERE id_character = $1`, [id])).rows[0];
  const order = async (id) => (await pool.query(`SELECT * FROM tb_mm_char_order WHERE id_order = $1`, [id])).rows[0];
  const hold = async (idOrder) => (await pool.query(`SELECT * FROM tb_escrow_hold WHERE flow_type = 'mm_char_sale' AND source_id = $1`, [String(idOrder)])).rows[0];
  const charge = (pid, amount, refunded) => ({ id: pid, object: "charge", payment_intent: pid, amount, amount_refunded: refunded });

  try {
    await bootstrap(pool);
    process.env.MM_CHAR_SALE_ENABLED = "1";
    const S = key(), B = key(), C = key();
    const nick = { [S]: "vendedora", [B]: "comprador", [C]: "outra" };
    const cpf = { [S]: "12345678901", [B]: "10987654321", [C]: "11122233344" };
    for (const u of [S, B, C]) {
      docs[u] = cpf[u];
      approved.add(u);
      await pool.query(`INSERT INTO tb_user (id_user, username, nome, email, cpf, data_nascimento) VALUES ($1, $2, $2, $3, $4, '1990-05-05')`,
        [u, nick[u], `${nick[u]}@mm.test`, cpf[u]]);
      await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [u]);
      await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'raposa', 'f') ON CONFLICT DO NOTHING`, [u]);
      await Life.peek(u);
      await pool.query(`INSERT INTO tb_mm_player (id_user, nickname) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [u, nick[u]]);
    }
    for (let i = 0; i < 5; i++) await Chars.testGrant(S, { species: "garras" });
    for (const u of [B, C]) { await Chars.testGrant(u, { species: "garras" }); await Chars.testGrant(u, { species: "garras" }); }
    const caps = (await Chars.list(S)).characters.list.filter((x) => x.status === "capsule");
    await pool.query(`UPDATE tb_mm_character SET origin = 'summon' WHERE origin = 'admin_test'`);
    const [X, Y, Z, W] = caps;
    const list = async (u, ch, cents) => { const r = await Sale.list(u, { key: key(), character: ch.id || ch, priceCents: cents }); return r.receipt ? r.receipt.result : r; };
    const buyPay = async (u, idListing) => {
      const b = await svc.buy(u, idListing);
      assert.ok(b.order, "buy: " + JSON.stringify(b));
      const o = await order(b.order.id);
      const p = await svc.confirmPaidSession(session(b.order, o.asaas_payment_id));
      assert.ok(p.delivered, "pay: " + JSON.stringify(p));
      return o;
    };

    // ── na garantia: travado ──
    const LX = (await list(S, X, 1500)).listing;
    const oX = await buyPay(B, LX);
    check("comprado: é do comprador, congelado", (await owner(X.id)).id_user === B && (await owner(X.id)).status === "capsule");
    check("trava lida: warranty", (await Checkout.lockOf(pool, X.id)) === "warranty");
    const useX = await Chars.use(B, X.id);
    check("descongelar na garantia: warranty", useX.code === "warranty", JSON.stringify(useX).slice(0, 160));
    const otherB = (await Chars.list(B)).characters.list.find((x) => x.id !== X.id && (x.status === "capsule" || x.status === "alive"));
    const fuseX = await Chars.fuse(B, { a: X.id, b: otherB.id, species: "garras" });
    check("misturar na garantia: warranty", fuseX.code === "warranty", JSON.stringify(fuseX).slice(0, 160));
    const fuseX2 = await Chars.fuse(B, { a: otherB.id, b: X.id, species: "garras" });
    check("misturar (como segundo) na garantia: warranty", fuseX2.code === "warranty");
    const mk = await Market.list(B, { key: key(), character: X.id, price: 500 });
    check("anunciar em Marcos na garantia: warranty", mk.code === "warranty", JSON.stringify(mk).slice(0, 160));
    const rs = await list(B, X, 2000);
    check("revender em R$ na garantia: warranty", rs.code === "warranty", JSON.stringify(rs).slice(0, 160));
    const mineB = await Sale.mine(B);
    check("aba de venda do comprador mostra a trava", mineB.characters.find((x) => x.id === X.id)?.block === "warranty");
    check("a vendedora não tem trava em nada dela", (await Checkout.lockOf(pool, Y.id)) === null);

    await pool.query(`UPDATE tb_escrow_hold SET status = 'DISPUTED', dispute_opened_at = now(), dispute_reason = 'teste' WHERE source_id = $1`, [String(oX.id_order)]);
    check("garantia contestada: continua warranty", (await Checkout.lockOf(pool, X.id)) === "warranty");

    // ── estorno DENTRO da garantia: volta ao vendedor ──
    check("estorno parcial: ignorado", (await svc.handleChargeRefunded(charge(oX.asaas_payment_id, 1500, 500))).partial === true && (await owner(X.id)).id_user === B);
    check("pagamento de outro fluxo: ignored", (await svc.handleChargeRefunded(charge("pay_zzz", 1000, 1000))).ignored === true);
    const ref = await svc.handleChargeRefunded(charge(oX.asaas_payment_id, 1500, 1500));
    check("estorno total na garantia: tratado", ref.handled && !ref.chargeback);
    const xo = await owner(X.id);
    check("personagem volta à vendedora, congelado", xo.id_user === S && xo.status === "capsule");
    check("pedido refunded", (await order(oX.id_order)).status === "refunded");
    check("garantia REFUNDED", (await hold(oX.id_order)).status === "REFUNDED");
    const trX = (await pool.query(`SELECT kind, id_from, id_to, price FROM tb_mm_character_trade WHERE id_character = $1 ORDER BY created_at, kind`, [X.id])).rows;
    check("registro: venda + venda desfeita, nada apagado", trX.length === 2 && trX.some((t) => t.kind === "sale") && trX.some((t) => t.kind === "refund" && t.id_from === B && t.id_to === S && t.price === 1500));
    const own = (await pool.query(`SELECT reason FROM tb_mm_character_owner WHERE id_character = $1 AND until IS NULL`, [X.id])).rows[0];
    check("dono com motivo refund", own && own.reason === "refund");
    check("livro: REFUND do pedido", ledger.some((e) => e.entryKind === "REFUND" && e.reverse.sourceId === String(oX.id_order) && e.reverse.refundCents === 1500));
    check("trava saiu", (await Checkout.lockOf(pool, X.id)) === null);
    const n = ledger.length;
    const again = await svc.handleChargeRefunded(charge(oX.asaas_payment_id, 1500, 1500));
    check("estorno repetido: nada novo", again.handled && again.duplicate && ledger.length === n && (await owner(X.id)).id_user === S);

    // ── garantia liberada: livre; estorno depois = chargeback travado ──
    const LY = (await list(S, Y, 1200)).listing;
    const oY = await buyPay(C, LY);
    await pool.query(`UPDATE tb_escrow_hold SET status = 'RELEASED', resolved_at = now() WHERE source_id = $1`, [String(oY.id_order)]);
    check("garantia liberada: sem trava", (await Checkout.lockOf(pool, Y.id)) === null);
    const cb = await svc.handleChargeRefunded(charge(oY.asaas_payment_id, 1200, 1200));
    check("estorno depois de liberado: chargeback", cb.handled && cb.chargeback);
    check("personagem fica com o comprador", (await owner(Y.id)).id_user === C);
    check("pedido chargeback", (await order(oY.id_order)).status === "chargeback");
    check("trava: lockedDispute", (await Checkout.lockOf(pool, Y.id)) === "lockedDispute");
    check("descongelar travado: lockedDispute", (await Chars.use(C, Y.id)).code === "lockedDispute");
    check("equipe avisada uma vez", alerts.length === 1 && /garantia/.test(alerts[0].subject));
    check("chargeback repetido: nada novo", (await svc.handleChargeRefunded(charge(oY.asaas_payment_id, 1200, 1200))).duplicate && alerts.length === 1);

    // ── antifraude: mesmo documento ──
    const LZ = (await list(S, Z, 1300)).listing;
    docs[B] = "123.456.789-01"; // = CPF da vendedora, com pontuação
    check("mesmo documento: sameOwner", (await svc.buy(B, LZ)).code === "sameOwner");
    docs[B] = cpf[B];

    // ── antifraude: 5 por dia ──
    const fake = async (seller, buyer, paidAt) => pool.query(
      `INSERT INTO tb_mm_char_order (id_listing, id_character, id_seller, id_buyer, price_cents, platform_fee_cents, status, expires_at, paid_at)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, 1000, 0, 'paid', $3, $3)`, [seller, buyer, paidAt]);
    // vendedora já vendeu 2 pagos (X, Y) nas 24 h; +3 = 5
    for (let i = 0; i < 3; i++) await fake(S, key(), now);
    check("vendedora com 5 vendas pagas em 24 h: sellerDaily", (await svc.buy(B, LZ)).code === "sellerDaily");
    now = new Date(now.getTime() + 25 * 3600 * 1000);
    for (let i = 0; i < 5; i++) await fake(key(), B, now);
    check("comprador com 5 compras pagas em 24 h: buyerDaily", (await svc.buy(B, LZ)).code === "buyerDaily");
    now = new Date(now.getTime() + 25 * 3600 * 1000);
    const okBuy = await svc.buy(B, LZ);
    check("passado o dia: compra de novo", !!okBuy.order);
    await svc.expireSession(session(okBuy.order));
    await Sale.cancel(S, LZ, { key: key() });

    // ── antifraude: preço fora da curva → revisão ──
    for (const p of [1000, 1000, 1000]) {
      await pool.query(
        `INSERT INTO tb_mm_market_listing (id_character, id_seller, price, price_cents, fee, currency, species, sex, status, closed_at)
         VALUES ($1, $2, $3, $3, 0, 'brl', 'garras', 'f', 'sold', NOW())`, [X.id, S, p]);
    }
    const hi = await list(S, W, 3500);
    check("acima de 3× a mediana: nasce em revisão", hi.review === true);
    check("em revisão: não pode ser comprado", (await svc.buy(B, hi.listing)).code === "review");
    const q = await Sale.reviewQueue();
    check("fila do admin mostra com a mediana", q.listings.some((x) => x.id === hi.listing && x.medianCents === 1000 && x.priceCents === 3500));
    check("decisão sem approve booleano: recusa", (await Sale.reviewDecide(S, hi.listing, {})).code === "listing");
    check("admin aprova", (await Sale.reviewDecide(S, hi.listing, { approve: true })).approved === true);
    check("aprovado: sai da fila", !(await Sale.reviewQueue()).listings.some((x) => x.id === hi.listing));
    const down = await Sale.price(S, hi.listing, { key: key(), priceCents: 3200 });
    check("aprovado, preço baixou: não volta à revisão", down.receipt && down.receipt.result.review === false);
    const up = await Sale.price(S, hi.listing, { key: key(), priceCents: 4000 });
    check("aprovado, preço subiu: volta à revisão", up.receipt && up.receipt.result.review === true);
    check("admin recusa: anúncio cancelado", (await Sale.reviewDecide(S, hi.listing, { approve: false })).approved === false
      && (await pool.query(`SELECT status FROM tb_mm_market_listing WHERE id_listing = $1`, [hi.listing])).rows[0].status === "canceled");
    const fine = await list(S, W, 2900);
    check("dentro da curva: sem revisão", fine.review === false);

    console.log(`${checks} verificações de integração passaram.`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
