// test/meu-mundo-licoes.e2e.js — G2 (18/12/2026): drops por nível do treinador, comida fraca,
// "primeira vez desta família" no recibo e o progresso das lições no servidor (mig 785).
//
// Roda: TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/freelandoo_test npm run test:meu-mundo-licoes
// Só Postgres LOCAL e descartável (derruba e recria as tabelas do Meu Mundo).

const url = process.env.TEST_DATABASE_URL;
if (!url || !/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error("TEST_DATABASE_URL precisa apontar para um Postgres LOCAL e descartável.");
  process.exit(2);
}
process.env.DATABASE_URL = url;
process.env.DATABASE_SSL = "false";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

let PASS = 0;
let FAIL = 0;
function check(label, cond, extra = "") {
  if (cond) {
    PASS++;
    console.log(`✓ ${label}`);
  } else {
    FAIL++;
    console.log(`✗ ${label}${extra ? " — " + extra : ""}`);
  }
}

async function bootstrap(pool) {
  await pool.query(`DROP TABLE IF EXISTS tb_mm_lesson, tb_mm_loot_family, tb_mm_loot_first, tb_mm_video, tb_mm_archive, tb_mm_trainer, tb_mm_refine_proposal, tb_mm_gear_unlock, tb_mm_quest, tb_mm_equip, tb_mm_gear, tb_mm_fight, tb_mm_receipt, tb_mm_char_adventure, tb_mm_adventure, tb_mm_artifact, tb_mm_clan,
                    tb_mm_car_paint_owned, tb_mm_consume_key, tb_mm_pantry, tb_mm_skin_owned, tb_mm_character_event,
                    tb_mm_character_day, tb_mm_character, tb_mm_wallet, tb_mm_notice, tb_mm_mail,
                    tb_mm_visit, tb_mm_avatar_pref, tb_mm_residence, tb_mm_house, tb_mm_lot,
                    tb_mm_neighborhood, tb_user_role, tb_role, tb_user CASCADE`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  const all = fs
    .readdirSync(path.join(__dirname, "../src/databases/migrations"))
    .filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f))
    .sort();
  for (const f of all) await pool.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
}

/** Resposta falsa do Express: guarda status e corpo. */
function fakeRes() {
  const out = { status: 200, body: null };
  const res = {
    set() {
      return res;
    },
    status(n) {
      out.status = n;
      return res;
    },
    json(b) {
      out.body = b;
      return res;
    },
  };
  return { res, out };
}

async function main() {
  const pool = require("../src/databases");
  await bootstrap(pool);
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Ctl = require("../src/controllers/MeuMundoController");
  const Adv = require("../src/services/MeuMundoAdventureService");
  const Gear = require("../src/services/MeuMundoGearService");
  const Reward = require("../src/services/MeuMundoRewardService");
  const Quest = require("../src/services/MeuMundoQuestService");
  const Trainer = require("../src/utils/meuMundoTrainer");
  const WEAK = ["carne_seca", "sangue_velho", "migalhas_banquete"];

  const user = async (name) => {
    const id = crypto.randomUUID();
    await pool.query(`INSERT INTO tb_user VALUES ($1, $2, $3)`, [id, name, `${name}@mm.test`]);
    await Life.peek(id);
    return id;
  };
  const setLevel = (id, L) =>
    pool.query(`INSERT INTO tb_mm_trainer (id_user, xp, level) VALUES ($1, $2, $3) ON CONFLICT (id_user) DO UPDATE SET xp = EXCLUDED.xp, level = EXCLUDED.level`, [id, Trainer.xpForLevel(L), L]);
  const call = async (fn, id, { params = {}, body = {} } = {}) => {
    const { res, out } = fakeRes();
    await Ctl[fn]({ user: { id_user: id }, params, body }, res);
    return out;
  };
  const pantry = async (id) => Object.fromEntries((await pool.query(`SELECT item_id, qty FROM tb_mm_pantry WHERE id_user = $1 AND qty > 0`, [id])).rows.map((r) => [r.item_id, r.qty]));
  const weakIn = (p) => WEAK.reduce((a, k) => a + (p[k] || 0), 0);
  let n = 0;
  const play = async (id, win = true) => {
    const now = Date.now();
    n++;
    return (await Adv.creditMinigame(id, { activity: "gincana", actionKey: `gincana:g2:${n}`, segments: [{ from: now - 9 * 60000, to: now - 60000 }], win, players: 1 })).receipt;
  };
  const R0 = Gear.R;

  // ── capítulo 1, passo "fome": dá 1 comida fraca, uma vez ──
  const nu = await user("mmg2_novo");
  await setLevel(nu, 1);
  await pool.query(`INSERT INTO tb_mm_quest (id_user, quest_id, step, tracked) VALUES ($1, 'cap1', 2, TRUE) ON CONFLICT (id_user, quest_id) DO UPDATE SET step = 2`, [nu]);
  const before = weakIn(await pantry(nu));
  const q1 = await Quest.get(nu);
  check("passo fome: a resposta traz o presente (1 comida fraca, geladeira)", q1.gift && WEAK.includes(q1.gift.id) && q1.gift.qty === 1 && q1.gift.where === "fridge", JSON.stringify(q1.gift));
  check("passo fome: a geladeira ganhou 1", weakIn(await pantry(nu)) === before + 1);
  const q2 = await Quest.get(nu);
  check("passo fome: abrir de novo não dá outra", !q2.gift && weakIn(await pantry(nu)) === before + 1);
  check("passo fome marca a família 'food'", (await pool.query(`SELECT 1 FROM tb_mm_loot_family WHERE id_user = $1 AND family = 'food'`, [nu])).rowCount === 1);

  // ── a comida fraca não se compra nem se pede ──
  const weakId = q1.gift.id;
  check("comprar comida fraca é recusado", (await Life.buy(nu, weakId, 1)).code === "item");
  check("consumir sem ter (pagar) comida fraca é recusado", (await Life.consume(nu, weakId)).code === "item");

  // ── minijogo: famílias por nível + comida fraca + primeira vez ──
  Gear.R = () => 0; // toda chance passa (a comida fraca cai)
  let r = await play(nu);
  check("nv 1: minijogo não dá ficha (abre no 3)", !r.items.some((i) => i.id.startsWith("ficha_")), JSON.stringify(r.items));
  check("nv 1: nem pó nem fragmento", !r.items.some((i) => /^(po_ref_|frag_)/.test(i.id)), JSON.stringify(r.items));
  check("vitória: comida fraca (50%) na geladeira", r.items.some((i) => WEAK.includes(i.id) && i.where === "fridge"), JSON.stringify(r.items));
  check("comida já vista (passo fome): sem primeira vez", !r.result.firstFamilies, JSON.stringify(r.result.firstFamilies));
  check("a geladeira ganhou mais 1", weakIn(await pantry(nu)) === before + 2);
  Gear.R = () => 0.99; // nenhuma chance passa
  r = await play(nu);
  check("sem sorte: sem comida fraca", !r.items.some((i) => i.where === "fridge"), JSON.stringify(r.items));
  r = await play(nu, false);
  check("derrota: sem comida fraca", !r.items.some((i) => i.where === "fridge"));
  Gear.R = () => 0;
  await setLevel(nu, 3);
  r = await play(nu);
  check("nv 3: ficha começa a cair", r.items.some((i) => i.id === "ficha_gincana"), JSON.stringify(r.items));
  check("nv 3: recibo marca a primeira vez das fichas", JSON.stringify(r.result.firstFamilies) === JSON.stringify(["tokens"]), JSON.stringify(r.result.firstFamilies));
  r = await play(nu);
  check("nv 3: segunda vez sem marca", !r.result.firstFamilies);
  await setLevel(nu, 9);
  r = await play(nu);
  check("nv 9: fragmento cai, pó ainda não", r.items.some((i) => i.id.startsWith("frag_")) && !r.items.some((i) => i.id.startsWith("po_ref_")), JSON.stringify(r.items));
  check("nv 9: primeira vez dos fragmentos", (r.result.firstFamilies || []).includes("fragments"), JSON.stringify(r.result.firstFamilies));
  await setLevel(nu, 13);
  r = await play(nu);
  check("nv 13: pó de refino cai", r.items.some((i) => i.id.startsWith("po_ref_")), JSON.stringify(r.items));
  check("nv 13: primeira vez dos pós", JSON.stringify(r.result.firstFamilies) === JSON.stringify(["powders"]), JSON.stringify(r.result.firstFamilies));
  Gear.R = R0;

  // ── admin vê tudo aberto (salvo MM_ADMIN_LOCKS=1) ──
  const adm = await user("mmg2_admin");
  await pool.query(`INSERT INTO tb_user_role (id_user, id_role) SELECT $1, id_role FROM tb_role WHERE desc_role = 'Administrator'`, [adm]);
  check("admin: nível do saque = tudo aberto", (await Reward.trainerLevelFor(pool, adm)) === Infinity);
  process.env.MM_ADMIN_LOCKS = "1";
  check("MM_ADMIN_LOCKS=1: admin vê a trava do saque", (await Reward.trainerLevelFor(pool, adm)) === 1);
  delete process.env.MM_ADMIN_LOCKS;

  // ── lições no servidor ──
  let o = await call("lessonsGet", nu);
  check("GET /lessons: sem lições, famílias já recebidas", o.status === 200 && Object.keys(o.body.lessons).length === 0 && ["food", "tokens", "fragments", "powders"].every((f) => o.body.families.includes(f)), JSON.stringify(o.body));
  o = await call("lessonsMark", nu, { body: { lesson: "comida", state: "seen" } });
  check("POST seen", o.status === 200 && o.body.lessons.comida === "seen");
  o = await call("lessonsMark", nu, { body: { lesson: "comida", state: "done" } });
  check("POST done", o.body.lessons.comida === "done");
  o = await call("lessonsMark", nu, { body: { lesson: "comida", state: "seen" } });
  check("done não volta para seen", o.body.lessons.comida === "done");
  o = await call("lessonsMark", nu, { body: { lesson: "Comida Errada!" } });
  check("lição inválida = 400", o.status === 400 && o.body.code === "lesson");
  o = await call("lessonsMark", nu, { body: { lesson: "x", state: "talvez" } });
  check("estado inválido = 400", o.status === 400 && o.body.code === "state");
  o = await call("lessonsGet", adm);
  check("lições são por conta", Object.keys(o.body.lessons).length === 0);

  // ── mig 785: quem já tinha item da família não recebe "primeira vez" de novo ──
  const old = await user("mmg2_veterano");
  await pool.query(`INSERT INTO tb_mm_gear (id_user, item_id, qty) VALUES ($1, 'po_ref_d', 3), ($1, 'frag_personagem_golem', 1), ($1, 'ficha_paint', 2)`, [old]);
  await pool.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/785_meu_mundo_familias_licoes_g2.sql"), "utf8"));
  const fams = (await pool.query(`SELECT family FROM tb_mm_loot_family WHERE id_user = $1 ORDER BY family`, [old])).rows.map((x) => x.family);
  check("mig 785 preenche as famílias de quem já tem itens", JSON.stringify(fams) === JSON.stringify(["character", "powders", "tokens"]), JSON.stringify(fams));
  await pool.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/785_meu_mundo_familias_licoes_g2.sql"), "utf8"));
  check("mig 785 é idempotente", (await pool.query(`SELECT COUNT(*)::int n FROM tb_mm_loot_family WHERE id_user = $1`, [old])).rows[0].n === 3);

  console.log(`\n${PASS} ok, ${FAIL} falhas`);
  await pool.end();
  process.exit(FAIL ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
