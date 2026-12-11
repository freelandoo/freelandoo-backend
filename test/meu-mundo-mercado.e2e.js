// Runas v2 F7 (mig 488): MERCADO DE PERSONAGENS CONGELADOS — anunciar trava, cancelar devolve, comprar numa
// transação (dono, livro de Marcos, taxa, certidão igual + evento), recibo idempotente, dono no WHERE e a CORRIDA
// de dois compradores ao mesmo tempo (só um leva). Marcos só por vitória, com teto por dia.
// EXCLUSIVAMENTE banco local descartável (o schema public é recriado):
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/mm_mkt_test node test/meu-mundo-mercado.e2e.js
const target = process.env.TEST_DATABASE_URL;
let parsed;
try { parsed = new URL(target); } catch { /* guard below */ }
if (!parsed || !["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/mm_mkt_test") {
  console.error("Use somente TEST_DATABASE_URL local com banco descartável mm_mkt_test.");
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
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT, is_minor BOOLEAN NOT NULL DEFAULT FALSE)`);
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
    if (file.startsWith("488_")) await pool.query(sql); // idempotente
  }
  await require("./helpers/mmCharSale").charSaleTables(pool); // A7: trava de garantia lê o pedido e a garantia
}

async function main() {
  const pool = require("../src/databases");
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Chars = require("../src/services/MeuMundoCharacterService");
  const Market = require("../src/services/MeuMundoMarketService");
  const M = require("../src/utils/mmItems/rules/market");
  const marks = async (u) => Number((await pool.query(`SELECT qty FROM tb_mm_gear WHERE id_user = $1 AND item_id = $2`, [u, M.MARK])).rows[0]?.qty || 0);
  const setMarks = (u, n) => pool.query(`INSERT INTO tb_mm_gear (id_user, item_id, qty, level) VALUES ($1, $2, $3, 0) ON CONFLICT (id_user, item_id) DO UPDATE SET qty = $3`, [u, M.MARK, n]);
  try {
    await bootstrap(pool);
    const S = key(), B = key(), C = key(), T = key();
    const nick = { [S]: "vendedora", [B]: "comprador", [C]: "outro", [T]: "terceiro" };
    for (const u of [S, B, C, T]) {
      await pool.query(`INSERT INTO tb_user VALUES ($1, $2, $3, FALSE)`, [u, nick[u], `${nick[u]}@mm.test`]);
      await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [u]); // testGrant é ferramenta de admin
      await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'raposa', 'f') ON CONFLICT DO NOTHING`, [u]);
      await Life.peek(u);
      await pool.query(`INSERT INTO tb_mm_player (id_user, nickname) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [u, nick[u]]);
    }
    for (let i = 0; i < 3; i++) await Chars.testGrant(S, { species: "garras" });
    const caps = (await Chars.list(S)).characters.list.filter((x) => x.status === "capsule");
    check("vendedora com 3 na cápsula", caps.length === 3);
    const [X, Y, Z] = caps;
    const active = (await Chars.list(S)).characters.list.find((x) => x.status === "alive");
    // equipamento do vendedor vestido no congelado (a venda desfaz o loadout: a peça é da conta)
    const inst = (await pool.query(`INSERT INTO tb_mm_gear_instance (id_user, item_id) VALUES ($1, 'espada_aprendiz') RETURNING id_instance`, [S])).rows[0].id_instance;
    await pool.query(`INSERT INTO tb_mm_loadout (id_character, slot, id_instance) VALUES ($1, 'weapon', $2)`, [X.id, inst]);
    await pool.query(`INSERT INTO tb_mm_char_adventure (id_character, id_user, xp) VALUES ($1, $2, 1234) ON CONFLICT DO NOTHING`, [X.id, S]);

    // ── anunciar
    const minP = M.minPrice(X.species);
    check("preço abaixo do mínimo: recusado", (await Market.list(S, { key: key(), character: X.id, price: minP - 1 })).code === "price");
    check("o ativo não se anuncia (só congelado)", (await Market.list(S, { key: key(), character: active.id, price: minP })).code === "notCapsule");
    check("personagem de outra conta: 404", (await Market.list(B, { key: key(), character: X.id, price: minP })).code === "notFound");
    const k1 = key();
    const l1 = await Market.list(S, { key: k1, character: X.id, price: minP });
    check("anunciar: ok", !l1.error && l1.receipt.result.listing, JSON.stringify(l1.error || l1.code));
    const listingX = l1.receipt.result.listing;
    const again = await Market.list(S, { key: k1, character: X.id, price: minP });
    check("mesma chave: o mesmo recibo", again.replay === true && again.receipt.result.listing === listingX);
    check("segundo anúncio do mesmo personagem: recusado", (await Market.list(S, { key: key(), character: X.id, price: minP + 20 })).code === "listed");
    check("chave igual para outro personagem: conflito", (await Market.list(S, { key: k1, character: Y.id, price: minP })).code === "key_conflict");

    // ── anunciado = travado
    check("descongelar o anunciado: recusado", (await Chars.use(S, X.id)).code === "listed");
    check("misturar o anunciado: recusado", (await Chars.fuse(S, { a: active.id, b: X.id, species: X.species })).code === "listed");

    // ── cancelar e anunciar de novo
    const can = await Market.cancel(S, listingX, { key: key() });
    check("cancelar: ok", !can.error && can.receipt.result.op === "cancel");
    check("cancelar de novo (outra chave): fechado", (await Market.cancel(S, listingX, { key: key() })).code === "closed");
    check("cancelar anúncio alheio: 404", (await Market.cancel(B, listingX, { key: key() })).code === "listing");
    const l2 = await Market.list(S, { key: key(), character: X.id, price: minP });
    check("anunciar de novo depois de cancelar", !l2.error);
    const idX = l2.receipt.result.listing;

    // ── vitrine e ficha
    const br = await Market.browse(B, {});
    check("vitrine mostra o anúncio aberto, com o apelido de quem vende", br.listings.length === 1 && br.listings[0].id === idX && br.listings[0].seller === "vendedora" && br.listings[0].mine === false);
    const det = await Market.detail(B, idX);
    check("ficha: certidão pública e histórico de donos", det.certificate && det.certificate.serialText === X.serialText && det.owners.length === 1 && det.owners[0].nickname === "vendedora");

    // ── comprar
    await setMarks(B, 500);
    await setMarks(C, 10);
    check("sem Marcos: 402", (await Market.buy(C, idX, { key: key() })).statusCode === 402);
    check("versão velha: recusado", (await Market.buy(B, idX, { key: key(), version: 99 })).code === "version");
    check("comprar o próprio anúncio: recusado", (await Market.buy(S, idX, { key: key() })).code === "own");
    const kb = key();
    const certBefore = (await pool.query(`SELECT cert_code, serial FROM tb_mm_character WHERE id_character = $1`, [X.id])).rows[0];
    const buy = await Market.buy(B, idX, { key: kb, version: det.listing.version });
    check("comprar: ok", !buy.error && buy.receipt.result.op === "buy", JSON.stringify(buy.error || buy.code));
    const row = (await pool.query(`SELECT id_user, status, cert_code, serial FROM tb_mm_character WHERE id_character = $1`, [X.id])).rows[0];
    check("o personagem é do comprador, ainda congelado", row.id_user === B && row.status === "capsule");
    check("a certidão NÃO muda (código e número de série)", row.cert_code === certBefore.cert_code && String(row.serial) === String(certBefore.serial));
    const owners = (await pool.query(`SELECT id_user, until, reason FROM tb_mm_character_owner WHERE id_character = $1 ORDER BY id_owner`, [X.id])).rows;
    check("dono antigo fechado (until) e novo aberto com 'market'", owners.length === 2 && owners[0].id_user === S && owners[0].until && owners[1].id_user === B && !owners[1].until && owners[1].reason === "market");
    const { seller: got } = M.split(minP);
    check("livro: comprador paga o preço", (await marks(B)) === 500 - minP);
    check("livro: vendedor recebe o preço menos a taxa", (await marks(S)) === got && got < minP);
    const saleLedger = (await pool.query(
      `SELECT l.delta, r.source FROM tb_mm_item_ledger l JOIN tb_mm_receipt r ON r.id_receipt = l.id_receipt WHERE l.id_user = $1 AND l.item_id = $2`, [S, M.MARK])).rows;
    check("crédito do vendedor no livro com recibo market_sale", saleLedger.length === 1 && saleLedger[0].delta === got && saleLedger[0].source === "market_sale");
    const buyLedger = (await pool.query(
      `SELECT l.delta, r.source FROM tb_mm_item_ledger l JOIN tb_mm_receipt r ON r.id_receipt = l.id_receipt WHERE l.id_user = $1 AND l.item_id = $2 AND l.delta < 0`, [B, M.MARK])).rows;
    check("débito do comprador no livro com recibo market_buy", buyLedger.length === 1 && buyLedger[0].delta === -minP && buyLedger[0].source === "market_buy");
    check("equipamento fica com o vendedor (loadout desfeito)", Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_loadout WHERE id_character = $1`, [X.id])).rows[0].count) === 0
      && (await pool.query(`SELECT id_user FROM tb_mm_gear_instance WHERE id_instance = $1`, [inst])).rows[0].id_user === S);
    check("nível do personagem vai junto", (await pool.query(`SELECT id_user, xp FROM tb_mm_char_adventure WHERE id_character = $1`, [X.id])).rows[0].id_user === B);
    check("evento market_sold na história do personagem", Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_character_event WHERE id_character = $1 AND kind = 'market_sold'`, [X.id])).rows[0].count) === 1);
    const replay = await Market.buy(B, idX, { key: kb });
    check("mesma chave: o mesmo recibo, sem cobrar de novo", replay.replay === true && (await marks(B)) === 500 - minP);
    check("outro comprador depois: fechado", (await Market.buy(C, idX, { key: key() })).code === "closed");
    const lb = (await Chars.list(B)).characters.list;
    check("aparece na cápsula do comprador", lb.some((x) => x.id === X.id && x.status === "capsule"));
    const la = (await Chars.list(S)).characters.list;
    check("some da lista da vendedora", !la.some((x) => x.id === X.id));
    const cert = await Chars.certificate(row.cert_code);
    check("certidão pública mostra o dono novo", cert.certificate.owner === "comprador");
    const det2 = await Market.detail(B, idX);
    check("ficha do vendido: dois donos e a venda", det2.owners.length === 2 && det2.sales.length === 1 && det2.sales[0].price === minP);
    check("anúncio fechado é invisível para estranho", (await Market.detail(T, idX)).code === "listing");
    check("o comprador pode descongelar o que comprou", !(await Chars.use(B, X.id)).error);

    // ── CORRIDA: dois compradores ao mesmo tempo → um só
    await setMarks(C, 500);
    const lY = await Market.list(S, { key: key(), character: Y.id, price: minP });
    const idY = lY.receipt.result.listing;
    const [r1, r2] = await Promise.all([Market.buy(B, idY, { key: key() }), Market.buy(C, idY, { key: key() })]);
    const wins = [r1, r2].filter((r) => !r.error);
    const lost = [r1, r2].find((r) => r.error);
    check("corrida: exatamente um compra", wins.length === 1, JSON.stringify([r1.code, r2.code]));
    check("corrida: o outro recebe 'fechado'", lost && lost.code === "closed", lost && lost.code);
    const winner = r1.error ? C : B;
    const loser = winner === B ? C : B;
    check("corrida: só o vencedor pagou", (await marks(loser)) === (loser === B ? 500 - minP : 500));
    check("corrida: um dono aberto só", Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_character_owner WHERE id_character = $1 AND until IS NULL`, [Y.id])).rows[0].count) === 1);
    check("corrida: vendedora recebeu uma vez", (await marks(S)) === got * 2);

    // ── cápsula cheia do comprador
    for (let i = 0; i < 5; i++) await Chars.testGrant(T, { species: "garras" }).catch(() => null);
    await setMarks(T, 500);
    const lZ = await Market.list(S, { key: key(), character: Z.id, price: minP });
    const tCaps = (await Chars.list(T)).characters.capsule.used;
    if (tCaps >= 5) check("cápsula cheia: recusado", (await Market.buy(T, lZ.receipt.result.listing, { key: key() })).code === "full");

    // ── minhas coisas
    const mine = await Market.mine(S);
    check("minhas: o anúncio aberto e os vendidos", mine.listings.some((x) => x.status === "open") && mine.listings.filter((x) => x.status === "sold").length === 2);
    check("minhas: o ativo vem com o motivo (não está na cápsula)", mine.characters.find((x) => x.status === "alive").block === "notCapsule");

    // ── Marcos só jogando: teto por dia
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const n1 = await Market.earnFromFight(c, T, { origin: "mob" }, null);
      const ch = (await c.query(`SELECT id_character FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [T])).rows[0].id_character;
      await c.query(`INSERT INTO tb_mm_receipt (id_user, id_character, source, action_key, rules_version, result) VALUES ($1, $2, 'fight', $3, 'x', $4)`, [T, ch, key(), JSON.stringify({ marks: M.DESIGN.EARN.DAILY_CAP - 2 })]);
      const n2 = await Market.earnFromFight(c, T, { origin: "domain", sector: 9, boss: true }, null);
      await c.query("COMMIT");
      check("vitória paga Marcos", n1 === M.DESIGN.EARN.WIN);
      check("teto do dia corta o chefe", n2 === 2, String(n2));
    } finally { c.release(); }

    console.log(`${checks} verificações de integração passaram.`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
