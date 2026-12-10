// Runas v2 (mig 484): runas-entidade — engaste com afinidade, nível, refino, despertar, dissolver, fundir,
// recibo idempotente, dono no WHERE, corrida de dois pedidos e bônus na luta.
// EXCLUSIVAMENTE banco local descartável:
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/mm_dur_test node test/meu-mundo-runas.e2e.js
const target = process.env.TEST_DATABASE_URL;
let parsed;
try { parsed = new URL(target); } catch { /* guard below */ }
if (!parsed || !["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/mm_dur_test") {
  console.error("Use somente TEST_DATABASE_URL local com banco descartável mm_dur_test.");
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
  await pool.query(`DROP TABLE IF EXISTS tb_mm_rune_event, tb_mm_rune, tb_mm_loadout, tb_mm_item_ledger, tb_mm_gear_instance, tb_mm_refine_proposal, tb_mm_gear_unlock, tb_mm_quest, tb_mm_equip, tb_mm_gear,
    tb_mm_fight, tb_mm_receipt, tb_mm_char_adventure, tb_mm_adventure, tb_mm_artifact, tb_mm_clan, tb_mm_car_paint_owned,
    tb_mm_consume_key, tb_mm_pantry, tb_mm_skin_owned, tb_mm_character_event, tb_mm_character_day,
    tb_mm_character, tb_mm_wallet, tb_mm_notice, tb_mm_mail, tb_mm_visit, tb_mm_avatar_pref,
    tb_mm_residence, tb_mm_house, tb_mm_lot, tb_mm_neighborhood, tb_user_role, tb_role, tb_user CASCADE`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  const dir = path.join(__dirname, "../src/databases/migrations");
  for (const file of fs.readdirSync(dir).filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f)).sort()) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    await pool.query(sql);
    if (file.startsWith("486_")) await pool.query(sql); // idempotente
  }
}

async function main() {
  const pool = require("../src/databases");
  const Gear = require("../src/services/MeuMundoGearService");
  const D = require("../src/utils/mmItems/rules/durability");
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const withC = async (fn) => { const c = await pool.connect(); try { return await fn(c); } finally { c.release(); } };
  try {
    await bootstrap(pool);
    const id = key(), stranger = key();
    for (const user of [id, stranger]) {
      await pool.query(`INSERT INTO tb_user VALUES ($1, 'dur', 'dur@mm.test')`, [user]);
      await Life.peek(user);
      await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'vampiro', 'm')`, [user]);
      await pool.query(`INSERT INTO tb_mm_char_adventure (id_character, id_user, xp) SELECT id_character, $1, 500000 FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [user]);
      await pool.query(`INSERT INTO tb_mm_gear (id_user,item_id,qty,level) VALUES ($1,'espada_aprendiz',1,0)`, [user]);
      await pool.query(`INSERT INTO emerald_wallets (user_id, balance) VALUES ($1, 1000) ON CONFLICT (user_id) DO UPDATE SET balance = 1000`, [user]);
    }
    const eq = await Gear.equip(id, { slot: "weapon", item: "espada_aprendiz" });
    check("espada equipada", eq.bag && eq.bag.equipped.weapon === "espada_aprendiz");
    const inst = () => Gear.get(id).then((g) => g.bag.instances.find((x) => x.item === "espada_aprendiz"));
    const first = await inst();
    check("cópia antiga começa em 100/100 (default da migration)", first.durability && first.durability.edge === 100 && first.durability.wear === 100 && first.durability.cost === 0, JSON.stringify(first.durability));
    check("categoria: espada = afiar", first.durability.care === "sharpen");
    const intact = await Gear.maintain(id, { key: key(), instance: first.id });
    check("peça inteira: manutenção recusada (intact)", intact.error && intact.statusCode === 409);

    // +10: com noBase a peça +0 não dá bônus (o "base" é o status da classe), e aí não haveria o que cair
    await pool.query(`UPDATE tb_mm_gear_instance SET weapon_level = 30, grade = 3 WHERE id_instance = $1`, [first.id]);
    const before = await withC((c) => Gear.fightGear(c, id, "vampiro"));
    const lines = await withC((c) => Gear.wearAfterFight(c, id, { win: true, hits: 20, hitsTaken: 5, steps: 900, dt: 1 / 30 }));
    check("luta gasta a arma vestida (afiação e estrutura)", lines.length === 1 && lines[0].edge < 100 && lines[0].wear < 100, JSON.stringify(lines));
    const afterFight = await inst();
    check("gasto gravado no banco", afterFight.durability.edge === lines[0].edge && afterFight.durability.wear === lines[0].wear);
    const loss = await withC((c) => Gear.wearAfterFight(c, id, { win: false, hits: 20, hitsTaken: 5, steps: 900, dt: 1 / 30 }));
    check("derrota gasta mais que vitória normal", loss[0].lost.edge > lines[0].lost.edge);
    const kept = (await inst()).durability;
    for (let i = 0; i < 3; i++) await Life.peek(id);
    await pool.query(`UPDATE tb_mm_character SET created_at = created_at - interval '120 days' WHERE id_user = $1`, [id]).catch(() => {});
    await Life.peek(id);
    const later = (await inst()).durability;
    check("ausente (meses depois, sem luta): tudo igual", later.edge === kept.edge && later.wear === kept.wear, JSON.stringify([kept, later]));

    await pool.query(`UPDATE tb_mm_gear_instance SET edge = 0 WHERE id_instance = $1`, [first.id]);
    const worn = await withC((c) => Gear.fightGear(c, id, "vampiro"));
    const keys = Object.keys(before).filter((k) => before[k] > 0);
    check("afiação 0: bônus cai (até −25%), nunca zera", keys.length > 0 && keys.every((k) => worn[k] > 0 && worn[k] < before[k] && worn[k] >= before[k] * 0.75 - 1e-6), JSON.stringify([before, worn]));
    const cgFull = await withC(async (c) => { await pool.query(`UPDATE tb_mm_gear_instance SET edge = 100 WHERE id_instance = $1`, [first.id]); const a = await Gear.fightClassGear(c, id, "vampiro"); await pool.query(`UPDATE tb_mm_gear_instance SET edge = 0 WHERE id_instance = $1`, [first.id]); return a; });
    const cgWorn = await withC((c) => Gear.fightClassGear(c, id, "vampiro"));
    const ck = Object.keys(cgFull.flat).concat(Object.keys(cgFull.pct));
    check("status da classe também cai com a peça gasta", ck.length === 0 || JSON.stringify(cgFull) !== JSON.stringify(cgWorn), JSON.stringify([cgFull, cgWorn]));
    const g = await inst();
    check("nível/estrelas/runas intactos com afiação 0", g.weaponLevel === 30 && g.grade === 3 && JSON.stringify(g.sockets) === JSON.stringify(first.sockets));

    const cost = g.durability.cost;
    const coins0 = (await pool.query(`SELECT balance::float AS coins FROM emerald_wallets WHERE user_id = $1`, [id])).rows[0].coins;
    const k1 = key();
    const care = await Gear.maintain(id, { key: k1, instance: first.id });
    check("afiar: volta a 100/100", !care.error && care.receipt.result.pieces[0].care === "sharpen" && (await inst()).durability.edge === 100, JSON.stringify(care).slice(0, 300));
    const coins1 = (await pool.query(`SELECT balance::float AS coins FROM emerald_wallets WHERE user_id = $1`, [id])).rows[0].coins;
    check("cobra o preço da regra em moedas do jogo (barato)", cost > 0 && cost < 100 && Math.abs(coins0 - coins1 - cost) < 1e-6, `${coins0} → ${coins1} (${cost})`);
    const again = await Gear.maintain(id, { key: k1, instance: first.id });
    const coins2 = (await pool.query(`SELECT balance::float AS coins FROM emerald_wallets WHERE user_id = $1`, [id])).rows[0].coins;
    check("mesma chave: o mesmo recibo, sem cobrar de novo", again.replay === true && coins2 === coins1);

    await pool.query(`UPDATE tb_mm_gear_instance SET edge = 10, wear = 10 WHERE id_instance = $1`, [first.id]);
    await pool.query(`UPDATE emerald_wallets SET balance = 1 WHERE user_id = $1`, [id]);
    const poor = await Gear.maintain(id, { key: key(), all: true });
    check("sem moedas: recusa (coins) e não mexe na peça", poor.error && poor.statusCode === 402 && (await inst()).durability.edge === 10);
    await pool.query(`UPDATE emerald_wallets SET balance = 1000 WHERE user_id = $1`, [id]);
    const all = await Gear.maintain(id, { key: key(), all: true });
    check("tudo de uma vez (all): peças vestidas voltam a 100", !all.error && all.receipt.result.all === true && (await inst()).durability.wear === 100);
    const other = await Gear.maintain(stranger, { key: key(), instance: first.id });
    check("cópia de outra conta: 404", other.error && other.statusCode === 404);

    console.log(`${checks} verificações de integração passaram.`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
