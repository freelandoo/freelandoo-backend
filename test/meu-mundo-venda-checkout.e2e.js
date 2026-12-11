// Venda de personagens por R$ — checkout no trilho de custódia (Projeto A, fatia A6, mig 703).
// Reserva de 30 min, 2 compradores → 1, mesmo comprador 2 cliques = 1 Pix, vendedor não mexe no anúncio reservado,
// entrega idempotente (transferOwnership + registro + garantia + livro), pagamento duplicado / atrasado / de anúncio
// que já saiu = estorno na hora, cobrança que falha solta a reserva, expirar solta a reserva.
// Gateway, rota, contas de recebimento, intenção e livro são FALSOS (injetados); o banco é real.
// EXCLUSIVAMENTE banco local descartável (o schema public é recriado):
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/mm_venda_test node test/meu-mundo-venda-checkout.e2e.js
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
  await pool.query(fs.readFileSync(path.join(dir, "703_mm_char_sale_checkout.sql"), "utf8")); // idempotente
}

async function main() {
  const pool = require("../src/databases");
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Chars = require("../src/services/MeuMundoCharacterService");
  const Sale = require("../src/services/MeuMundoCharSaleService");
  const { createCharSaleCheckout } = require("../src/services/MeuMundoCharSaleCheckoutService");

  // ── falsos ──
  const charges = [];
  const refunds = [];
  const ledger = [];
  let chargeFails = false;
  let seq = 0;
  const rail = {
    async createCharge(req) {
      if (chargeFails) { const e = new Error("gateway fora"); e.code = "charge_failed"; throw e; }
      seq += 1;
      charges.push(req);
      return { id: `pay_${seq}`, status: "PENDING", amountCents: req.amountCents, pix: { payload: `PIX-${seq}`, encodedImage: "img" } };
    },
    async refund(paymentId, opt) { refunds.push({ paymentId, opt }); return { ok: true }; },
  };
  const intents = new Map();
  const fakeIntents = {
    async create(c, i) { const id = key(); intents.set(id, { id_payment_intent: id, status: "created", ...i }); return { id_payment_intent: id }; },
    async setProviderRef(c, id, ref) { intents.get(id).provider_ref = ref; },
  };
  const approved = new Set();
  let now = new Date("2026-12-11T15:00:00Z");
  const svc = createCharSaleCheckout({
    pool,
    now: () => now,
    enabled: () => true,
    rail: () => rail,
    routeFor: async () => ({ rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", feePercent: 0, feeFixedCents: 0, minCents: 1000, maxCents: 200000, releaseDays: 8 }),
    receivingAccount: async (db, u) => (approved.has(u) ? { userId: u, apiKeyEnc: `enc:${u}`, docNumber: `doc-${u}`, walletId: `w_${u}` } : null),
    intents: fakeIntents,
    ledger: () => ({ async record(c, e) { ledger.push(e); } }),
  });
  const session = (o, paymentId) => ({ id: o.id_payment_intent || "s", metadata: { type: "mm_char_sale", id_order: o.id }, payment_intent: paymentId });
  const owner = async (id) => (await pool.query(`SELECT id_user FROM tb_mm_character WHERE id_character = $1`, [id])).rows[0].id_user;
  const listing = async (id) => (await pool.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1`, [id])).rows[0];
  const order = async (id) => (await pool.query(`SELECT * FROM tb_mm_char_order WHERE id_order = $1`, [id])).rows[0];

  try {
    await bootstrap(pool);
    process.env.MM_CHAR_SALE_ENABLED = "1";
    const S = key(), B = key(), C = key();
    const nick = { [S]: "vendedora", [B]: "comprador", [C]: "outra" };
    const cpf = { [S]: "12345678901", [B]: "10987654321", [C]: "11122233344" };
    for (const u of [S, B, C]) {
      await pool.query(`INSERT INTO tb_user (id_user, username, nome, email, cpf, data_nascimento) VALUES ($1, $2, $2, $3, $4, '1990-05-05')`,
        [u, nick[u], `${nick[u]}@mm.test`, cpf[u]]);
      await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [u]);
      await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'raposa', 'f') ON CONFLICT DO NOTHING`, [u]);
      await Life.peek(u);
      await pool.query(`INSERT INTO tb_mm_player (id_user, nickname) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [u, nick[u]]);
    }
    for (let i = 0; i < 5; i++) await Chars.testGrant(S, { species: "garras" });
    for (const u of [B, C]) await Chars.testGrant(u, { species: "garras" });
    const caps = (await Chars.list(S)).characters.list.filter((x) => x.status === "capsule");
    await pool.query(`UPDATE tb_mm_character SET origin = 'summon' WHERE id_character = ANY($1::uuid[])`, [caps.map((x) => x.id)]);
    const [X, Y, Z, V] = caps;
    const list = async (ch, cents) => { const r = await Sale.list(S, { key: key(), character: ch.id, priceCents: cents }); return r.receipt ? r.receipt.result.listing : null; };
    const LX = await list(X, 1500);
    check("anúncio em R$ criado", !!LX);

    // ── portões ──
    check("vendedor sem conta de recebimento: sellerAccount", (await svc.buy(B, LX)).code === "sellerAccount");
    approved.add(S);
    check("comprador sem conta de recebimento: buyerAccount", (await svc.buy(B, LX)).code === "buyerAccount");
    approved.add(B); approved.add(C);
    check("comprar o próprio: own", (await svc.buy(S, LX)).code === "own");
    check("id torto: listing", (await svc.buy(B, "x")).code === "listing");
    const LV = await list(V, 600);
    check("abaixo do mínimo da rota (R$ 10): price", (await svc.buy(B, LV)).code === "price");
    check("nenhuma cobrança criada nas recusas", charges.length === 0);

    // ── corrida: 2 compradores → 1 ──
    const [r1, r2] = await Promise.all([svc.buy(B, LX), svc.buy(C, LX)]);
    const win = r1.order ? r1 : r2;
    const lose = r1.order ? r2 : r1;
    const winner = r1.order ? B : C;
    const loser = winner === B ? C : B;
    check("corrida: um reserva", !!win.order && win.order.status === "pending" && !!win.pix);
    check("corrida: o outro recebe reserved", lose.code === "reserved", JSON.stringify(lose));
    check("uma cobrança só", charges.length === 1);
    const ch1 = charges[0];
    check("Pix na subconta do vendedor", ch1.sellerApiKeyEnc === `enc:${S}` && ch1.amountCents === 1500 && ch1.platformFeeCents === 0);
    check("cobrança aponta a intenção", intents.has(ch1.externalReference) && intents.get(ch1.externalReference).payload.type === "mm_char_sale");
    check("vencimento = hoje em Brasília", ch1.dueDate === "2026-12-11");
    let l = await listing(LX);
    check("anúncio segue aberto e reservado", l.status === "open" && l.reserved_by === winner && l.reserved_order === win.order.id);

    const again = await svc.buy(winner, LX);
    check("mesmo comprador, 2º clique: mesmo pedido, sem Pix novo", again.order && again.order.id === win.order.id && charges.length === 1);
    check("vendedor não cancela reservado", (await Sale.cancel(S, LX, { key: key() })).code === "reserved");
    check("vendedor não muda preço reservado", (await Sale.price(S, LX, { key: key(), priceCents: 3000 })).code === "reserved");
    check("comprador vê o pedido", (await svc.getOrder(winner, win.order.id)).order.status === "pending");
    check("outro não vê o pedido", (await svc.getOrder(loser, win.order.id)).code === "order");

    // ── pagou: entrega ──
    const o1 = await order(win.order.id);
    const paid = await svc.confirmPaidSession(session(win.order, o1.asaas_payment_id));
    check("pago: entregue", paid.ok && paid.delivered);
    check("personagem é do comprador", (await owner(X.id)) === winner);
    l = await listing(LX);
    check("anúncio vendido, sem reserva", l.status === "sold" && l.id_buyer === winner && !l.reserved_order);
    check("pedido pago", (await order(win.order.id)).status === "paid");
    const tr = (await pool.query(`SELECT * FROM tb_mm_character_trade WHERE id_character = $1`, [X.id])).rows;
    check("registro de troca em R$", tr.length === 1 && tr[0].kind === "sale" && tr[0].currency === "brl" && tr[0].price === 1500 && tr[0].id_order === win.order.id);
    const own = (await pool.query(`SELECT reason FROM tb_mm_character_owner WHERE id_character = $1 AND until IS NULL`, [X.id])).rows[0];
    check("dono novo com motivo sale", own && own.reason === "sale");
    const holds = (await pool.query(`SELECT * FROM tb_escrow_hold WHERE flow_type = 'mm_char_sale'`)).rows;
    check("garantia criada", holds.length === 1 && holds[0].status === "HELD" && holds[0].seller_user_id === S && holds[0].buyer_user_id === winner && Number(holds[0].amount_cents) === 1500);
    check("libera em 8 dias", new Date(holds[0].release_at).getTime() === now.getTime() + 8 * 86400000);
    check("livro: SALE com o terceiro inteiro", ledger.length === 1 && ledger[0].entryKind === "SALE" && ledger[0].thirdPartyCents === 1500 && ledger[0].rail === "asaas_escrow");

    const dup = await svc.confirmPaidSession(session(win.order, o1.asaas_payment_id));
    check("webhook repetido: nada novo", dup.already && Number((await pool.query(`SELECT COUNT(*)::int n FROM tb_escrow_hold`)).rows[0].n) === 1 && ledger.length === 1);
    const dup2 = await svc.confirmPaidSession(session(win.order, "pay_outro"));
    check("outro pagamento do mesmo pedido: estornado", dup2.error === "refunded_late" && refunds.some((r) => r.paymentId === "pay_outro" && r.opt.sellerApiKeyEnc === `enc:${S}`));
    check("pedido segue pago", (await order(win.order.id)).status === "paid" && (await owner(X.id)) === winner);

    // ── atrasado: a reserva venceu e outro levou ──
    const LY = await list(Y, 2000);
    const b1 = await svc.buy(B, LY);
    now = new Date(now.getTime() + 31 * 60000);
    const c1 = await svc.buy(C, LY);
    check("reserva vencida: outro reserva", !!c1.order && c1.order.id !== b1.order.id);
    check("pedido antigo expirou", (await order(b1.order.id)).status === "expired");
    const before = refunds.length;
    const late = await svc.confirmPaidSession(session(b1.order, (await order(b1.order.id)).asaas_payment_id));
    check("pagamento atrasado: estornado", late.error === "refunded_late" && refunds.length === before + 1);
    check("pedido atrasado = refunded_late", (await order(b1.order.id)).status === "refunded_late");
    check("personagem não saiu da vendedora", (await owner(Y.id)) === S);
    const cPaid = await svc.confirmPaidSession(session(c1.order, (await order(c1.order.id)).asaas_payment_id));
    check("quem tem a reserva leva", cPaid.delivered && (await owner(Y.id)) === C);

    // ── atrasado, mas ninguém tomou o lugar: entrega ──
    const LZ = await list(Z, 1200);
    const z1 = await svc.buy(B, LZ);
    now = new Date(now.getTime() + 45 * 60000);
    const zPaid = await svc.confirmPaidSession(session(z1.order, (await order(z1.order.id)).asaas_payment_id));
    check("venceu a reserva sem ninguém no lugar: entrega", zPaid.delivered && (await owner(Z.id)) === B);

    // ── cobrança falha: solta a reserva ──
    const more = (await Chars.list(S)).characters.list.filter((x) => x.status === "capsule" && ![X.id, Y.id, Z.id, V.id].includes(x.id));
    const Q = more[0];
    await pool.query(`UPDATE tb_mm_character SET origin = 'summon' WHERE id_character = $1`, [Q.id]);
    await Sale.cancel(S, LV, { key: key() });
    const LQ = await list(Q, 1100);
    chargeFails = true;
    const bad = await svc.buy(B, LQ);
    chargeFails = false;
    check("gateway fora: charge", bad.code === "charge");
    l = await listing(LQ);
    check("reserva solta", l.status === "open" && !l.reserved_order);
    check("pedido cancelado", (await pool.query(`SELECT status FROM tb_mm_char_order WHERE id_listing = $1`, [LQ])).rows[0].status === "canceled");

    // ── expirar: solta a reserva; pagar depois = estorno ──
    const q1 = await svc.buy(C, LQ);
    check("reserva de novo depois da falha", !!q1.order);
    const ex = await svc.expireSession(session(q1.order));
    check("expirou", ex.ok && (await order(q1.order.id)).status === "expired" && !(await listing(LQ)).reserved_order);
    check("expirar de novo: nada", (await svc.expireSession(session(q1.order))).ignored);
    const lateQ = await svc.confirmPaidSession(session(q1.order, (await order(q1.order.id)).asaas_payment_id));
    check("pago depois de expirar: estornado", lateQ.error === "refunded_late" && (await owner(Q.id)) === S);
    check("vendedor pode cancelar de novo (sem reserva)", !(await Sale.cancel(S, LQ, { key: key() })).error);

    console.log(`${checks} verificações de integração passaram.`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
