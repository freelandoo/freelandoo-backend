// Venda de personagens por R$ (V0–V3, mig 490): flag 503, elegibilidade (admin_test, 18+, CPF, selo), anunciar /
// mudar preço / cancelar em R$ com recibo idempotente, a trava `listed` vale nos dois mercados (descongelar,
// misturar, anunciar em Marcos), o mercado em Marcos não vê nem compra anúncio em R$, a compra em Marcos grava
// o registro de trocas (transferOwnership), a certidão pública mostra só apelido/data/tipo/valor e o registro é
// APPEND-ONLY (trigger recusa UPDATE, DELETE e TRUNCATE). Sem pagamento (V4+).
// EXCLUSIVAMENTE banco local descartável (o schema public é recriado):
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/mm_venda_test node test/meu-mundo-venda.e2e.js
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
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT, is_minor BOOLEAN NOT NULL DEFAULT FALSE,
                    cpf CHAR(11) NULL, data_nascimento DATE NULL)`);
  await pool.query(`CREATE TABLE tb_user_verification (id_user UUID PRIMARY KEY, paid_until TIMESTAMPTZ)`);
  await pool.query(`CREATE TABLE tb_profile (id_profile UUID PRIMARY KEY DEFAULT gen_random_uuid(), id_user UUID, display_name TEXT,
                    avatar_url TEXT, is_user_account BOOLEAN DEFAULT FALSE, deleted_at TIMESTAMPTZ NULL)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  const dir = path.join(__dirname, "../src/databases/migrations");
  for (const file of fs.readdirSync(dir).filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f)).sort()) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    await pool.query(sql);
    if (file.startsWith("490_")) await pool.query(sql); // idempotente
  }
  await require("./helpers/mmCharSale").charSaleTables(pool); // A7: trava de garantia lê o pedido e a garantia
}

async function main() {
  const pool = require("../src/databases");
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Chars = require("../src/services/MeuMundoCharacterService");
  const Market = require("../src/services/MeuMundoMarketService");
  const Sale = require("../src/services/MeuMundoCharSaleService");
  const M = require("../src/utils/mmItems/rules/market");
  const setMarks = (u, n) => pool.query(`INSERT INTO tb_mm_gear (id_user, item_id, qty, level) VALUES ($1, $2, $3, 0) ON CONFLICT (id_user, item_id) DO UPDATE SET qty = $3`, [u, M.MARK, n]);
  try {
    await bootstrap(pool);
    const S = key(), B = key();
    const nick = { [S]: "vendedora", [B]: "comprador" };
    for (const u of [S, B]) {
      await pool.query(`INSERT INTO tb_user (id_user, username, email, cpf, data_nascimento) VALUES ($1, $2, $3, $4, '1990-05-05')`,
        [u, nick[u], `${nick[u]}@mm.test`, u === S ? "12345678901" : "10987654321"]);
      await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [u]); // testGrant é ferramenta de admin; admin = selo
      await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'raposa', 'f') ON CONFLICT DO NOTHING`, [u]);
      await Life.peek(u);
      await pool.query(`INSERT INTO tb_mm_player (id_user, nickname) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [u, nick[u]]);
    }
    for (let i = 0; i < 4; i++) await Chars.testGrant(S, { species: "garras" });
    for (let i = 0; i < 2; i++) await Chars.testGrant(B, { species: "garras" });
    const caps = (await Chars.list(S)).characters.list.filter((x) => x.status === "capsule");
    check("vendedora com 4 na cápsula", caps.length === 4);
    const [X, Y, Z, W] = caps;
    // testGrant nasce admin_test (nunca vende); os três primeiros viram convocados
    await pool.query(`UPDATE tb_mm_character SET origin = 'summon' WHERE id_character = ANY($1::uuid[])`, [[X.id, Y.id, Z.id]]);
    const active = (await Chars.list(S)).characters.list.find((x) => x.status === "alive");

    // ── V0: flag ──
    delete process.env.MM_CHAR_SALE_ENABLED;
    const off = await Sale.mine(S);
    check("sem a flag: 503", off.statusCode === 503 && off.code === "disabled");
    check("sem a flag: anunciar 503", (await Sale.list(S, { key: key(), character: X.id, priceCents: 1000 })).statusCode === 503);
    process.env.MM_CHAR_SALE_ENABLED = "1";

    let mine = await Sale.mine(S);
    check("mine: só os do freezer", !mine.error && mine.characters.length === 4 && mine.characters.every((c) => c.id !== active.id));
    const blockOf = (m, id) => m.characters.find((c) => c.id === id).block;
    check("mine: convocado pode vender", blockOf(mine, X.id) === null);
    check("mine: admin_test não vende", blockOf(mine, W.id) === "adminTest");
    check("mine: vendedor sem pendência", mine.seller.block === null && mine.seller.cpf && mine.seller.verified && mine.seller.age18);
    check("mine: regras em centavos", mine.rules.priceMinCents === 500 && mine.rules.priceMaxCents === 200000);
    check("mine: nada de CPF na resposta", !JSON.stringify(mine).includes("12345678901"));

    // ── vendedor: 18+, CPF, selo ──
    await pool.query(`UPDATE tb_user SET data_nascimento = NULL WHERE id_user = $1`, [S]);
    check("sem nascimento: birth", (await Sale.mine(S)).seller.block === "birth");
    await pool.query(`UPDATE tb_user SET data_nascimento = (NOW() - INTERVAL '17 years')::date WHERE id_user = $1`, [S]);
    check("17 anos: minor", (await Sale.list(S, { key: key(), character: X.id, priceCents: 1000 })).code === "minor");
    await pool.query(`UPDATE tb_user SET data_nascimento = '1990-05-05', cpf = NULL WHERE id_user = $1`, [S]);
    check("sem CPF: cpf", (await Sale.list(S, { key: key(), character: X.id, priceCents: 1000 })).code === "cpf");
    await pool.query(`UPDATE tb_user SET cpf = '12345678901' WHERE id_user = $1`, [S]);
    await pool.query(`UPDATE tb_user_role SET is_active = FALSE WHERE id_user = $1`, [S]);
    check("sem selo: verified", (await Sale.list(S, { key: key(), character: X.id, priceCents: 1000 })).code === "verified");
    await pool.query(`INSERT INTO tb_user_verification (id_user, paid_until) VALUES ($1, NOW() + INTERVAL '30 days')`, [S]);
    check("selo pago vale", (await Sale.mine(S)).seller.block === null);
    await pool.query(`UPDATE tb_user_role SET is_active = TRUE WHERE id_user = $1`, [S]);

    // ── V2: anunciar em R$ ──
    check("preço abaixo de R$ 5: price", (await Sale.list(S, { key: key(), character: X.id, priceCents: 499 })).code === "price");
    check("preço quebrado: price", (await Sale.list(S, { key: key(), character: X.id, priceCents: 1000.5 })).code === "price");
    check("admin_test: recusado", (await Sale.list(S, { key: key(), character: W.id, priceCents: 1000 })).code === "adminTest");
    check("o ativo: notCapsule", (await Sale.list(S, { key: key(), character: active.id, priceCents: 1000 })).code === "notCapsule");
    check("de outro dono: notFound", (await Sale.list(B, { key: key(), character: X.id, priceCents: 1000 })).code === "notFound");
    const k1 = key();
    const ls = await Sale.list(S, { key: k1, character: X.id, priceCents: 1000 });
    check("anunciou em R$", !ls.error && ls.receipt && ls.receipt.result.priceCents === 1000, JSON.stringify(ls.error || ""));
    const idL = ls.receipt.result.listing;
    const row = (await pool.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1`, [idL])).rows[0];
    check("anúncio brl: centavos, taxa 10%", row.currency === "brl" && row.price_cents === 1000 && row.price === 1000 && row.fee === 100 && row.status === "open");
    const again = await Sale.list(S, { key: k1, character: X.id, priceCents: 1000 });
    check("mesma chave: o mesmo recibo", again.replay === true && again.receipt.result.listing === idL);
    check("mesma chave, outro personagem: key_conflict", (await Sale.list(S, { key: k1, character: Y.id, priceCents: 1000 })).code === "key_conflict");

    // ── trava `listed` nos dois mercados ──
    check("anunciar de novo em R$: listed", (await Sale.list(S, { key: key(), character: X.id, priceCents: 2000 })).code === "listed");
    check("anunciar em Marcos o que está em R$: listed", (await Market.list(S, { key: key(), character: X.id, price: 500 })).code === "listed");
    check("descongelar o anunciado em R$: listed", (await Chars.use(S, X.id)).code === "listed");
    check("misturar o anunciado em R$: listed", (await Chars.fuse(S, { a: active.id, b: X.id, species: X.species })).code === "listed");
    let dup = null;
    try { await pool.query(`INSERT INTO tb_mm_market_listing (id_character, id_seller, price, species) VALUES ($1, $2, 300, 'garras')`, [X.id, S]); } catch (e) { dup = e; }
    check("banco: um anúncio aberto por personagem (nos dois mercados)", dup && dup.code === "23505");
    mine = await Sale.mine(S);
    check("mine: anunciado com o preço", mine.characters.find((c) => c.id === X.id).listing?.priceCents === 1000);

    // ── o mercado em Marcos não vê nem mexe no anúncio em R$ ──
    const br = await Market.browse(B, {});
    check("vitrine de Marcos sem o anúncio em R$", !br.listings.some((l) => l.id === idL));
    check("detalhe em Marcos do anúncio em R$: 404", (await Market.detail(B, idL)).code === "listing");
    await setMarks(B, 5000);
    check("comprar com Marcos o anúncio em R$: recusado", (await Market.buy(B, idL, { key: key() })).code === "listing");
    check("cancelar pelo mercado de Marcos: recusado", (await Market.cancel(S, idL, { key: key() })).code === "listing");

    // ── mudar preço e cancelar ──
    check("preço novo fora da faixa: price", (await Sale.price(S, idL, { key: key(), priceCents: 200001 })).code === "price");
    check("preço de anúncio alheio: listing", (await Sale.price(B, idL, { key: key(), priceCents: 2500 })).code === "listing");
    const pr = await Sale.price(S, idL, { key: key(), priceCents: 2500 });
    const row2 = (await pool.query(`SELECT * FROM tb_mm_market_listing WHERE id_listing = $1`, [idL])).rows[0];
    check("preço mudou", !pr.error && row2.price_cents === 2500 && row2.fee === 250 && row2.version === 2);
    const cc = await Sale.cancel(S, idL, { key: key() });
    check("cancelou", !cc.error && (await pool.query(`SELECT status FROM tb_mm_market_listing WHERE id_listing = $1`, [idL])).rows[0].status === "canceled");
    check("cancelar de novo: closed", (await Sale.cancel(S, idL, { key: key() })).code === "closed");
    check("mudar preço do cancelado: closed", (await Sale.price(S, idL, { key: key(), priceCents: 900 })).code === "closed");
    check("cancelado: volta a poder vender", blockOf(await Sale.mine(S), X.id) === null);

    // ── a compra em Marcos grava o registro (transferOwnership, V3) ──
    const ml = await Market.list(S, { key: key(), character: Y.id, price: 500 });
    check("anunciou em Marcos", !ml.error);
    const idM = ml.receipt.result.listing;
    const buy = await Market.buy(B, idM, { key: key() });
    check("comprou com Marcos", !buy.error, JSON.stringify(buy.error || ""));
    const tr = (await pool.query(`SELECT * FROM tb_mm_character_trade WHERE id_character = $1`, [Y.id])).rows;
    check("registro: uma venda em Marcos", tr.length === 1 && tr[0].kind === "sale" && tr[0].currency === "marks" && tr[0].price === 500 && tr[0].id_from === S && tr[0].id_to === B && tr[0].id_listing === idM);
    const yRow = (await pool.query(`SELECT id_user, cert_code FROM tb_mm_character WHERE id_character = $1`, [Y.id])).rows[0];
    const own = (await pool.query(`SELECT id_user, reason, until FROM tb_mm_character_owner WHERE id_character = $1 ORDER BY since, id_owner`, [Y.id])).rows;
    check("dono trocado (transferOwnership)", yRow.id_user === B && own.length === 2 && own[0].until && !own[1].until && own[1].reason === "market" && own[1].id_user === B);

    // ── certidão pública ──
    const cert = await Chars.certificate(yRow.cert_code);
    const trades = cert.certificate.trades;
    check("certidão: registro de compra e venda", Array.isArray(trades) && trades.length === 1 && trades[0].kind === "sale" && trades[0].from === "vendedora" && trades[0].to === "comprador" && trades[0].price === 500 && trades[0].currency === "marks" && !!trades[0].at);
    check("certidão: só apelido, data, tipo e valor", Object.keys(trades[0]).sort().join(",") === "at,currency,from,kind,price,to");
    const txt = JSON.stringify(cert);
    check("certidão: nada de id, e-mail, CPF ou pedido", ![S, B, idM, "@mm.test", "12345678901", "10987654321"].some((x) => txt.includes(x)));
    // linha em R$ (como o V4 vai gravar) também aparece só com o valor
    await pool.query(`INSERT INTO tb_mm_character_trade (id_character, kind, id_from, id_to, currency, price, id_order) VALUES ($1, 'refund', $2, $3, 'brl', 2500, gen_random_uuid())`, [Y.id, B, S]);
    const cert2 = await Chars.certificate(yRow.cert_code);
    check("certidão: venda desfeita em R$ com o valor em centavos", cert2.certificate.trades.length === 2 && cert2.certificate.trades[1].kind === "refund" && cert2.certificate.trades[1].price === 2500 && cert2.certificate.trades[1].currency === "brl");

    // ── append-only ──
    const refused = async (sql) => { try { await pool.query(sql); return false; } catch (e) { return /append-only/.test(e.message); } };
    check("trigger: UPDATE recusado", await refused(`UPDATE tb_mm_character_trade SET price = 1`));
    check("trigger: DELETE recusado", await refused(`DELETE FROM tb_mm_character_trade`));
    check("trigger: TRUNCATE recusado", await refused(`TRUNCATE tb_mm_character_trade`));
    check("registro intacto", Number((await pool.query(`SELECT COUNT(*)::int AS n FROM tb_mm_character_trade`)).rows[0].n) === 2);

    console.log(`${checks} verificações de integração passaram.`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
