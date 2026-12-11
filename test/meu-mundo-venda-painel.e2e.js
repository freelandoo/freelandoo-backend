// Venda de personagens por R$ — vitrine do comprador, minhas compras e vendas e painel do admin (Projeto A, fatia A8,
// mig 705). Vitrine: só anúncios de outras pessoas, fora os em revisão, com "dá para pagar" pela faixa da rota, reserva
// de outra pessoa × a minha (retoma o pedido). Compras e vendas: comissão e líquido só para quem vende, garantia e
// "contestar". Admin: faixa vigente, fila de revisão, estornos tardios; decidir 'keep' destrava com o comprador,
// 'return' devolve ao vendedor (troca 'admin'), uma vez só; personagem que saiu do comprador não volta.
// Gateway, rota, contas, intenção, livro e alerta são FALSOS (injetados); o banco é real.
// EXCLUSIVAMENTE banco local descartável (o schema public é recriado):
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/mm_venda_test node test/meu-mundo-venda-painel.e2e.js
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
  for (const f of ["700_pagamentos_seller_account_escrow.sql", "703_mm_char_sale_checkout.sql", "704_mm_char_sale_warranty.sql", "705_mm_char_sale_chargeback_decision.sql"]) {
    await pool.query(fs.readFileSync(path.join(dir, f), "utf8"));
  }
  await pool.query(fs.readFileSync(path.join(dir, "705_mm_char_sale_chargeback_decision.sql"), "utf8")); // idempotente
}

async function main() {
  const pool = require("../src/databases");
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Chars = require("../src/services/MeuMundoCharacterService");
  const Sale = require("../src/services/MeuMundoCharSaleService");
  const Checkout = require("../src/services/MeuMundoCharSaleCheckoutService");
  const SaleMarket = require("../src/services/MeuMundoCharSaleMarketService");

  const rail = {
    seq: 0,
    async createCharge() { this.seq += 1; return { id: `pay_${this.seq}`, status: "PENDING", pix: { payload: `PIX-${this.seq}` } }; },
    async refund() { return { ok: true }; },
  };
  const approved = new Set();
  const docs = {};
  let now = new Date("2026-12-11T15:00:00Z");
  const route = async () => ({ rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", feePercent: 10, feeFixedCents: 0, minCents: 1000, maxCents: 200000, releaseDays: 8 });
  const receivingAccount = async (db, u) => (approved.has(u) ? { userId: u, apiKeyEnc: `enc:${u}`, docNumber: docs[u], walletId: `w_${u}` } : null);
  const svc = Checkout.createCharSaleCheckout({
    pool, now: () => now, enabled: () => true, rail: () => rail, routeFor: route, receivingAccount,
    intents: { async create() { return { id_payment_intent: key() }; }, async setProviderRef() {} },
    ledger: () => ({ async record() {}, async reverse() {} }),
    alert: async () => {},
  });
  const sm = SaleMarket.createCharSaleMarket({ pool, now: () => now, enabled: () => true, routeFor: route, receivingAccount });
  const owner = async (id) => (await pool.query(`SELECT id_user FROM tb_mm_character WHERE id_character = $1`, [id])).rows[0].id_user;
  const order = async (id) => (await pool.query(`SELECT * FROM tb_mm_char_order WHERE id_order = $1`, [id])).rows[0];
  const charge = (pid, amount) => ({ id: pid, object: "charge", payment_intent: pid, amount, amount_refunded: amount });

  try {
    await bootstrap(pool);
    process.env.MM_CHAR_SALE_ENABLED = "1";
    const S = key(), B = key(), C = key();
    const nick = { [S]: "vendedora", [B]: "comprador", [C]: "outra" };
    const cpf = { [S]: "12345678901", [B]: "10987654321", [C]: "11122233344" };
    for (const u of [S, B, C]) {
      docs[u] = cpf[u];
      await pool.query(`INSERT INTO tb_user (id_user, username, nome, email, cpf, data_nascimento) VALUES ($1, $2, $2, $3, $4, '1990-05-05')`,
        [u, nick[u], `${nick[u]}@mm.test`, cpf[u]]);
      await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [u]);
      await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'raposa', 'f') ON CONFLICT DO NOTHING`, [u]);
      await Life.peek(u);
      await pool.query(`INSERT INTO tb_mm_player (id_user, nickname) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [u, nick[u]]);
    }
    approved.add(S); approved.add(B); // C sem conta de recebimentos
    for (let i = 0; i < 5; i++) await Chars.testGrant(S, { species: "garras" });
    for (const u of [B, C]) { await Chars.testGrant(u, { species: "garras" }); await Chars.testGrant(u, { species: "garras" }); }
    await pool.query(`UPDATE tb_mm_character SET origin = 'summon' WHERE origin = 'admin_test'`);
    const [X, Y, Z, W] = (await Chars.list(S)).characters.list.filter((x) => x.status === "capsule");
    const list = async (u, ch, cents) => { const r = await Sale.list(u, { key: key(), character: ch.id, priceCents: cents }); assert.ok(r.receipt, "list: " + JSON.stringify(r)); return r.receipt.result.listing; };

    const mineS = await Sale.mine(S);
    check("aba de venda traz a faixa do Pix (sem rota no banco = a do jogo)", mineS.rules.payMinCents === 500 && mineS.rules.payMaxCents === 200000);

    const LX = await list(S, X, 1500);
    const LY = await list(S, Y, 800);
    const LZ = await list(S, Z, 5000);
    const LW = await list(S, W, 1200);
    await pool.query(`UPDATE tb_mm_market_listing SET review_status = 'pending', review_median_cents = 1000 WHERE id_listing = $1`, [LZ]);

    // ── vitrine ──
    const oB = await sm.open(B);
    const ids = oB.listings.map((l) => l.id);
    check("vitrine: anúncios abertos de outra pessoa, fora os em revisão", ids.includes(LX) && ids.includes(LY) && ids.includes(LW) && !ids.includes(LZ));
    check("vitrine: faixa do Pix pela rota", oB.rules.payMinCents === 1000 && oB.rules.feePct === 10);
    check("vitrine: abaixo do mínimo da rota = não dá para pagar", oB.listings.find((l) => l.id === LY).payable === false && oB.listings.find((l) => l.id === LX).payable === true);
    const cardX = oB.listings.find((l) => l.id === LX);
    check("vitrine: só o apelido de quem vende e o público do personagem", cardX.seller === "vendedora" && cardX.character.serialText && cardX.character.certCode && !("id_seller" in cardX) && !JSON.stringify(cardX).includes(S));
    check("vitrine: comprador com conta = pronto; sem conta = não", oB.buyer.ready === true && (await sm.open(C)).buyer.ready === false);
    check("vitrine: quem vende não vê os próprios anúncios", (await sm.open(S)).listings.length === 0);

    // ── reserva: a minha × a de outra pessoa ──
    const bX = await svc.buy(B, LX);
    assert.ok(bX.order, JSON.stringify(bX));
    const resB = (await sm.open(B)).listings.find((l) => l.id === LX);
    check("reserva minha: volta o pedido, não aparece como reservada", resB.myOrder === bX.order.id && resB.reserved === false);
    const resC = (await sm.open(C)).listings.find((l) => l.id === LX);
    check("reserva de outra pessoa: reservada, sem pedido", resC.reserved === true && resC.myOrder === null);
    const pend = (await sm.orders(B)).orders.find((o) => o.id === bX.order.id);
    check("compras: pendente com o Pix", pend.role === "buyer" && pend.status === "pending" && pend.pix && pend.pix.payload && pend.expiresAt);

    // ── pago: compras e vendas ──
    const oX = await order(bX.order.id);
    const p = await svc.confirmPaidSession({ id: "s", metadata: { type: "mm_char_sale", id_order: oX.id_order }, payment_intent: oX.asaas_payment_id });
    assert.ok(p.delivered, JSON.stringify(p));
    const buyX = (await sm.orders(B)).orders.find((o) => o.id === oX.id_order);
    check("compra paga: garantia e contestar, sem comissão nem líquido", buyX.status === "paid" && buyX.hold && buyX.hold.canDispute === true && buyX.feeCents === null && buyX.netCents === null && buyX.pix === null);
    check("compra paga: contraparte pelo apelido", buyX.counterpart === "vendedora");
    const sellX = (await sm.orders(S)).orders.find((o) => o.id === oX.id_order);
    check("venda: comissão e líquido fecham o preço", sellX.role === "seller" && sellX.feeCents + sellX.netCents === 1500 && sellX.hold.canDispute === false);
    check("vitrine: vendido sai", !(await sm.open(C)).listings.some((l) => l.id === LX));

    // ── estorno tardio: chargeback → admin ──
    await pool.query(`UPDATE tb_escrow_hold SET status = 'RELEASED', resolved_at = now() WHERE source_id = $1`, [String(oX.id_order)]);
    check("compra liberada: não contesta mais", (await sm.orders(B)).orders.find((o) => o.id === oX.id_order).hold.canDispute === false);
    const cb = await svc.handleChargeRefunded(charge(oX.asaas_payment_id, 1500));
    check("estorno depois de liberado: chargeback travado", cb.chargeback && (await Checkout.lockOf(pool, X.id)) === "lockedDispute");
    const adm = await sm.adminOverview();
    check("admin: faixa e rota", adm.rules.payMinCents === 1000 && adm.rules.route.feePercent === 10 && adm.rules.game.priceMinCents === 500);
    check("admin: fila de revisão com o anúncio em revisão", adm.review.length === 1 && adm.review[0].id === LZ && adm.review[0].medianCents === 1000 && adm.review[0].seller.nick === "vendedora");
    check("admin: estorno tardio na fila, personagem com o comprador", adm.chargebacks.length === 1 && adm.chargebacks[0].id === oX.id_order && adm.chargebacks[0].withBuyer === true);
    check("decidir: decisão inválida", (await sm.chargebackDecide(S, oX.id_order, { decision: "x" })).code === "decision");
    check("decidir: pedido que não existe", (await sm.chargebackDecide(S, key(), { decision: "keep" })).code === "order");
    const keep = await sm.chargebackDecide(S, oX.id_order, { decision: "keep" });
    check("deixar com o comprador: destrava", keep.ok && keep.status === "chargeback_kept" && (await Checkout.lockOf(pool, X.id)) === null && (await owner(X.id)) === B);
    const o2 = await order(oX.id_order);
    check("quem decidiu e quando ficam no pedido", o2.decided_by === S && o2.decided_at);
    check("decidir de novo: já decidido", (await sm.chargebackDecide(S, oX.id_order, { decision: "return" })).code === "decided");
    check("admin: fila de estornos vazia", (await sm.adminOverview()).chargebacks.length === 0);

    // ── devolver ao vendedor ──
    const bW = await svc.buy(B, LW);
    const oW = await order(bW.order.id);
    await svc.confirmPaidSession({ id: "s", metadata: { type: "mm_char_sale", id_order: oW.id_order }, payment_intent: oW.asaas_payment_id });
    await pool.query(`UPDATE tb_escrow_hold SET status = 'RELEASED', resolved_at = now() WHERE source_id = $1`, [String(oW.id_order)]);
    await svc.handleChargeRefunded(charge(oW.asaas_payment_id, 1200));
    await pool.query(`UPDATE tb_mm_character SET id_user = $2 WHERE id_character = $1`, [W.id, C]);
    check("devolver personagem que saiu do comprador: recusa", (await sm.chargebackDecide(S, oW.id_order, { decision: "return" })).code === "gone" && (await order(oW.id_order)).status === "chargeback");
    await pool.query(`UPDATE tb_mm_character SET id_user = $2 WHERE id_character = $1`, [W.id, B]);
    const ret = await sm.chargebackDecide(S, oW.id_order, { decision: "return" });
    check("devolver: volta à vendedora", ret.ok && ret.status === "chargeback_returned" && (await owner(W.id)) === S);
    const trW = (await pool.query(`SELECT kind, id_from, id_to FROM tb_mm_character_trade WHERE id_character = $1 ORDER BY created_at, kind`, [W.id])).rows;
    check("registro: venda + troca do admin", trW.length === 2 && trW.some((t) => t.kind === "admin" && t.id_from === B && t.id_to === S));
    check("devolvido: sem trava", (await Checkout.lockOf(pool, W.id)) === null);
    const sellW = (await sm.orders(S)).orders.find((o) => o.id === oW.id_order);
    check("vendas: o pedido aparece com o estado da decisão", sellW.status === "chargeback_returned");

    console.log(`\nOK — ${checks} verificações`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
