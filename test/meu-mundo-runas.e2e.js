// Runas v2 (mig 484): runas-entidade — engaste com afinidade, nível, refino, despertar, dissolver, fundir,
// recibo idempotente, dono no WHERE, corrida de dois pedidos e bônus na luta.
// EXCLUSIVAMENTE banco local descartável:
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/mm_runas_test node test/meu-mundo-runas.e2e.js
const target = process.env.TEST_DATABASE_URL;
let parsed;
try { parsed = new URL(target); } catch { /* guard below */ }
if (!parsed || !["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/mm_runas_test") {
  console.error("Use somente TEST_DATABASE_URL local com banco descartável mm_runas_test.");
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
    if (file.startsWith("484_")) await pool.query(sql); // idempotente
  }
  await require("./helpers/mmCharSale").charSaleTables(pool); // A7: trava de garantia lê o pedido e a garantia
}

async function main() {
  const pool = require("../src/databases");
  const Gear = require("../src/services/MeuMundoGearService");
  const Rune = require("../src/services/MeuMundoRuneService");
  const RV = require("../src/utils/mmItems/rules/runesV2");
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  try {
    await bootstrap(pool);
    const id = key(), stranger = key();
    for (const user of [id, stranger]) {
      await pool.query(`INSERT INTO tb_user VALUES ($1, 'runas', 'runas@mm.test')`, [user]);
      await Life.peek(user);
      await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'vampiro', 'm')`, [user]);
      await pool.query(`INSERT INTO tb_mm_char_adventure (id_character, id_user, xp) SELECT id_character, $1, 500000 FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [user]);
      await pool.query(`INSERT INTO tb_mm_gear (id_user,item_id,qty,level) VALUES ($1,'espada_aprendiz',1,0), ($1,'pesada_panteao',1,0)`, [user]);
    }
    const eq = await Gear.equip(id, { slot: "weapon", item: "espada_aprendiz" });
    check("espada da classe equipada", eq.bag && eq.bag.equipped.weapon === "espada_aprendiz", JSON.stringify(eq).slice(0, 200));
    const fight = async (user) => { const c = await pool.connect(); try { return await Gear.fightGear(c, user, "vampiro"); } finally { c.release(); } };
    const before = await fight(id);

    // ── ferramenta do admin entrega runas e pó (com recibo) ──
    const gk = key();
    const specs = [
      { key: "dmg", grade: 1, set: "kragor" }, { key: "def", grade: 1 }, { key: "dmg", grade: 1 }, // 0,1,2
      { key: "dmg", grade: 2 }, { key: "dmg", grade: 2 }, { key: "dmg", grade: 2 }, // 3,4,5 (fusão)
      { key: "dmg", grade: 3, set: "kragor" }, { key: "spd", grade: 1 }, // 6,7
    ];
    const g1 = await Rune.adminGrant(id, { key: gk, runes: specs, powder: 9000 });
    check("admin entrega 8 runas e 9000 de Pó Rúnico", g1.runes && g1.runes.runes.length === 8 && g1.runes.powder === 9000, JSON.stringify(g1).slice(0, 300));
    const g1b = await Rune.adminGrant(id, { key: gk, runes: specs, powder: 9000 });
    check("mesma chave = mesmo recibo (não entrega de novo)", g1b.replay === true && g1b.runes.runes.length === 8 && g1b.runes.powder === 9000);
    const born = g1.receipt.result.born;
    const R = (i) => born[i];
    for (const r of g1.runes.runes) check(`runa ${r.key} grau ${r.grade} nasce com secundária ≠ principal`, r.secondary && r.secondary !== r.key);

    const state0 = await Rune.get(id);
    const swordInst = Object.entries(state0.pieces).find(([, p]) => p.item === "espada_aprendiz")[0];
    const bigInst = Object.entries(state0.pieces).find(([, p]) => p.item === "pesada_panteao")[0];
    check("espada classe E: 1 casa aberta de 6", state0.pieces[swordInst].layout.filter((s) => s.open).length === 1 && state0.pieces[swordInst].layout.length === 6);
    check("arma Divina: 6 casas abertas", state0.pieces[bigInst].layout.filter((s) => s.open).length === 6);

    // ── prévia: antes × depois sem gravar ──
    const pv = await Rune.preview(id, { op: "socket", rune: R(0), instance: swordInst, socket: 0 });
    check("prévia do engaste mostra dano maior depois", pv.pieces && pv.pieces[0].after.dmg > (pv.pieces[0].before.dmg || 0), JSON.stringify(pv).slice(0, 300));
    check("prévia não grava", (await Rune.get(id)).runes.find((r) => r.id === R(0)).instance === null);

    // ── engaste ──
    const s1 = await Rune.socket(id, { key: key(), rune: R(0), instance: swordInst, socket: 0 });
    check("engasta runa de dano na casa ofensiva", !s1.error && s1.runes.pieces[swordInst].runes.includes(R(0)), JSON.stringify(s1).slice(0, 200));
    const after = await fight(id);
    check("a luta lê a runa engastada na arma vestida", after.dmg > before.dmg, `${before.dmg} → ${after.dmg}`);
    check("casa ofensiva recusa runa defensiva", (await Rune.socket(id, { key: key(), rune: R(1), instance: swordInst, socket: 0 })).code === "affinity");
    check("casa fechada recusa", (await Rune.socket(id, { key: key(), rune: R(2), instance: swordInst, socket: 1 })).code === "socketclosed");
    const swap = await Rune.socket(id, { key: key(), rune: R(2), instance: swordInst, socket: 0 });
    check("troca: a nova entra e a antiga volta solta", swap.runes.pieces[swordInst].runes.join() === R(2) && swap.runes.runes.find((r) => r.id === R(0)).instance === null);

    // ── dono no WHERE ──
    check("outra conta não engasta a minha runa", (await Rune.socket(stranger, { key: key(), rune: R(0), instance: bigInst, socket: 0 })).code === "instance");
    const sState = await Rune.get(stranger);
    const sBig = Object.entries(sState.pieces).find(([, p]) => p.item === "pesada_panteao")[0];
    check("outra conta não usa a minha runa na peça dela", (await Rune.socket(stranger, { key: key(), rune: R(0), instance: sBig, socket: 0 })).code === "rune");
    check("outra conta não vê o histórico da minha runa", (await Rune.history(stranger, R(0))).code === "rune");

    // ── nível: custo exato, idempotente ──
    const lk = key();
    const cost = RV.levelCost(1, 1, 30).powder;
    const l1 = await Rune.level(id, { key: lk, rune: R(0), to: 30 });
    check("nível 1 → 30 gasta o custo exato de Pó Rúnico", !l1.error && l1.runes.powder === 9000 - cost && l1.runes.runes.find((r) => r.id === R(0)).level === 30, JSON.stringify(l1).slice(0, 200));
    const l1b = await Rune.level(id, { key: lk, rune: R(0), to: 30 });
    check("mesmo pedido de nível não cobra de novo", l1b.replay === true && l1b.runes.powder === 9000 - cost);
    check("mesma chave para outra runa = conflito", (await Rune.level(id, { key: lk, rune: R(2), to: 30 })).code === "key_conflict");
    check("nível 30 é o teto", (await Rune.level(id, { key: key(), rune: R(0) })).code === "max");
    const v = (await Rune.get(id)).runes.find((r) => r.id === R(0)).version;
    check("versão velha recusa", (await Rune.level(id, { key: key(), rune: R(2), version: 999 })).code === "version" && v > 1);

    // ── despertar e refino ──
    check("despertar pede grau III", (await Rune.awaken(id, { key: key(), rune: R(0) })).code === "awakengrade");
    const aw = await Rune.awaken(id, { key: key(), rune: R(6) });
    check("grau III no nível 1 não desperta (pede nível 10)", aw.code === "awakenlevel" && aw.need === 10);
    await Rune.level(id, { key: key(), rune: R(6), to: 10 });
    const aw2 = await Rune.awaken(id, { key: key(), rune: R(6) });
    check("grau III no nível 10 desperta para 1", !aw2.error && aw2.runes.runes.find((r) => r.id === R(6)).awaken === 1);
    check("doadora de outra chave recusada", (await Rune.refine(id, { key: key(), rune: R(0), donor: R(1) })).code === "donor");
    const rf = await Rune.refine(id, { key: key(), rune: R(0), donor: R(0) });
    check("a runa não doa para si mesma", rf.code === "donor");
    // R(2) está engastada: doadora engastada recusa; tira e refina
    check("doadora engastada recusada", (await Rune.refine(id, { key: key(), rune: R(0), donor: R(2) })).code === "donor");
    await Rune.unsocket(id, { key: key(), rune: R(2) });
    const rf2 = await Rune.refine(id, { key: key(), rune: R(0), donor: R(2) });
    check("refino +1 consome a doadora (sai das ativas, fica no histórico)", !rf2.error && rf2.runes.runes.find((r) => r.id === R(0)).refine === 1 && !rf2.runes.runes.find((r) => r.id === R(2)));
    const donorRow = (await pool.query(`SELECT status FROM tb_mm_rune WHERE id_rune = $1`, [R(2)])).rows[0];
    check("doadora fica no banco com status 'donor'", donorRow.status === "donor");

    // ── dissolver e fundir ──
    await Rune.socket(id, { key: key(), rune: R(0), instance: swordInst, socket: 0 });
    check("dissolver runa engastada recusa", (await Rune.dissolve(id, { key: key(), runes: [R(0)] })).code === "socketed");
    await Rune.lock(id, { key: key(), rune: R(7), locked: true });
    check("dissolver runa travada recusa", (await Rune.dissolve(id, { key: key(), runes: [R(7)] })).code === "pinned");
    await Rune.lock(id, { key: key(), rune: R(7), locked: false });
    const p0 = (await Rune.get(id)).powder;
    const ds = await Rune.dissolve(id, { key: key(), runes: [R(7)] });
    check("dissolver devolve o valor do grau I (5)", !ds.error && ds.runes.powder === p0 + 5);
    check("fusão de chaves diferentes recusa", (await Rune.fuse(id, { key: key(), runes: [R(3), R(4), R(1)] })).code === "fusesame");
    const fu = await Rune.fuse(id, { key: key(), runes: [R(3), R(4), R(5)] });
    const child = fu.runes && fu.runes.runes.find((r) => r.id === fu.receipt.result.born);
    check("3 de grau II viram 1 de grau III", child && child.grade === 3 && child.key === "dmg" && child.origin === "fuse");

    // ── corrida: dois pedidos da MESMA runa em casas diferentes ao mesmo tempo → uma casa só ──
    const [a, b] = await Promise.all([
      Rune.socket(id, { key: key(), rune: R(6), instance: bigInst, socket: 0 }),
      Rune.socket(id, { key: key(), rune: R(6), instance: bigInst, socket: 1 }),
    ]);
    const rows = (await pool.query(`SELECT id_instance, socket FROM tb_mm_rune WHERE id_rune = $1`, [R(6)])).rows;
    check("corrida: os dois terminam sem erro de banco e a runa fica numa casa só", !a.error && !b.error && rows.length === 1 && rows[0].id_instance === bigInst && [0, 1].includes(rows[0].socket));
    const dup = Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_rune WHERE id_instance = $1 AND status = 'active' GROUP BY socket HAVING COUNT(*) > 1`, [bigInst])).rowCount);
    check("nenhuma casa com duas runas", dup === 0);

    // ── a cópia que some devolve as runas soltas ──
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await require("../src/storages/MeuMundoGearStorage").removeInstance(c, id, bigInst);
      await c.query("COMMIT");
    } finally { c.release(); }
    check("cópia removida: a runa volta solta, ativa", (await Rune.get(id)).runes.find((r) => r.id === R(6)).instance === null);

    // ── histórico ──
    const h = await Rune.history(id, R(0));
    const kinds = h.events.map((e) => e.kind);
    check("histórico: nasceu, engastou, tirou, subiu, refinou", ["born", "socket", "unsocket", "level", "refine"].every((k) => kinds.includes(k)), kinds.join(","));

    console.log(`${checks} verificações de integração passaram.`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
