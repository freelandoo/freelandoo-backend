// test/meu-mundo-jetpack.e2e.js — MEU MUNDO 3D: ARCADE (18/12): sala de minijogo por código, fora do RPG
//
// Roda: TEST_DATABASE_URL=postgres://...localhost.../mm npm run test:meu-mundo-arcade
//
// ⚠️ NÃO APONTA PARA PRODUÇÃO (recusa host que não seja local): cria num banco
//
// Prova: quem NÃO está no mundo entra pela sala do código; o mesmo código cai na
// mesma sala, outro código em outra; a sala de Arcade espera o amigo e larga logo
// que o 2º chega; não cria medidor de prática (nada de prêmio); quem não é admin
// não entra; o jetpack do RPG continua pedindo centro e porta.
// distância; 6 largam na hora; voltar para casa tira do jetpack.

const url = process.env.TEST_DATABASE_URL;
if (!url || !/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error("TEST_DATABASE_URL precisa apontar para um Postgres LOCAL e descartável.");
  process.exit(2);
}
process.env.DATABASE_URL = url;
process.env.DATABASE_SSL = "false";

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");

let PASS = 0;
let FAIL = 0;
function check(label, cond, extra = "") {
  if (cond && typeof cond.then === "function") throw new Error(`await antes: ${label}`);
  if (cond) {
    PASS++;
    console.log(`✓ ${label}`);
  } else {
    FAIL++;
    console.log(`✗ ${label}${extra ? " — " + extra : ""}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bye = (room, consented = true) => Promise.race([room.leave(consented).catch(() => {}), sleep(400)]);
async function until(fn, ms = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(15);
  }
  return false;
}

async function bootstrap(pool) {
  await pool.query(`DROP TABLE IF EXISTS tb_mm_refine_proposal, tb_mm_gear_unlock, tb_mm_quest, tb_mm_equip, tb_mm_gear, tb_mm_fight, tb_mm_receipt, tb_mm_adventure, tb_mm_artifact, tb_mm_clan,
                    tb_mm_car_paint_owned, tb_mm_consume_key, tb_mm_pantry, tb_mm_skin_owned, tb_mm_character_event,
                    tb_mm_character_day, tb_mm_character, tb_mm_wallet, tb_mm_notice, tb_mm_mail,
                    tb_mm_visit, tb_mm_avatar_pref, tb_mm_residence, tb_mm_house, tb_mm_lot,
                    tb_mm_neighborhood, tb_user_role, tb_role, tb_user CASCADE`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  // todas as do Meu Mundo (como a suíte da aventura); chat (303) e salão (312) dependem de tabelas de fora
  const all = fs
    .readdirSync(path.join(__dirname, "../src/databases/migrations"))
    .filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f))
    .sort();
  for (const f of all) await pool.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
}

async function mkUser(pool, tag, admin = true) {
  const id = crypto.randomUUID();
  await pool.query(`INSERT INTO tb_user VALUES ($1, $2, $3)`, [id, `mmtest_${tag}`, `${id}@mm.test`]);
  if (admin) await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [id]);
  return id;
}

(async () => {
  const pool = require("../src/databases");
  await bootstrap(pool);
  const express = require("express");
  const realtime = require("../src/realtime/meuMundo");
  const jet = require("../src/realtime/meuMundoJetpack");
  const gin = require("../src/realtime/meuMundoGincana");
  const Arcade = require("../src/services/MeuMundoArcadeService");
  const Service = require("../src/services/MeuMundoService");
  jet._jetpackTiming.closeMs = 500;

  const [a, b, c, d, e, f, x] = [await mkUser(pool, "a"), await mkUser(pool, "b"), await mkUser(pool, "c"), await mkUser(pool, "d"), await mkUser(pool, "e"), await mkUser(pool, "f"), await mkUser(pool, "x", false)];
  const server = http.createServer(express());
  await new Promise((r) => server.listen(0, r));
  realtime.init(server);
  const port = server.address().port;
  const { Client } = await import("@colyseus/sdk");
  const client = new Client(`ws://127.0.0.1:${port}/mm-ws`);
  const consume = (out) => client.consumeSeatReservation(out.multiplayer.reservation);
  async function go(u, game, code, extra = {}) {
    const out = await Arcade.join(u, { game, code, body: "vampiro", ...extra });
    if (out.error) return { out };
    const box = { out, room: null, welcome: null, start: false, err: null };
    try {
      box.room = await consume(out);
      box.room.onMessage("welcome", (m) => (box.welcome = m));
      box.room.onMessage("start", () => (box.start = true));
      box.room.onMessage("*", () => {});
    } catch (err) {
      box.err = err;
    }
    return box;
  }

  // 1) jetpack: A e B com o mesmo código, sem estar no mundo
  const A = await go(a, "jetpack", "ab12cd", { phase: "industrial" });
  check("A entra sem estar no centro", A.room && !A.err, A.err && A.err.message);
  await until(() => A.welcome);
  check("sozinho espera o amigo (~2 min)", A.welcome && A.welcome.left > 60000, JSON.stringify(A.welcome));
  const roomA = jet._jetpackRooms().find((r) => r.roomId === A.room.roomId);
  check("sala marcada como Arcade", roomA && roomA.arcade === true);
  const C = await go(c, "jetpack", "ZZ99ZZ", { phase: "industrial" });
  check("outro código = outra sala", C.room && C.room.roomId !== A.room.roomId);
  const B = await go(b, "jetpack", "AB-12CD", { phase: "industrial" });
  check("mesmo código = mesma sala", B.room && B.room.roomId === A.room.roomId);
  await until(() => B.welcome);
  check("com o 2º a largada chega em ~6 s", B.welcome && B.welcome.left <= 6500, JSON.stringify(B.welcome));
  check("larga sozinha (sem esperar 2 min)", await until(() => A.start && B.start, 12000));
  check("sem medidor de prática (sem prêmio)", roomA.meter === null);

  // 2) quem não é admin não entra (jogo fechado)
  const X = await go(x, "jetpack", "QQ11QQ");
  check("não admin é recusado na sala", !!X.err || !X.room);

  // 3) gincana: mesmo código, mesma sala, sem medidor
  const D = await go(d, "gincana", "GG22GG");
  const E = await go(e, "gincana", "gg22gg");
  check("gincana: mesmo código = mesma sala", D.room && E.room && D.room.roomId === E.room.roomId, (D.err || E.err || {}).message);
  const gRoom = gin._gincanaRooms ? gin._gincanaRooms().find((r) => r.roomId === D.room.roomId) : null;
  if (gRoom) check("gincana marcada como Arcade", gRoom.arcade === true);

  // 4) o RPG continua igual: fora do centro, o jetpack normal recusa
  const rpg = await Service.joinJetpack(f, { phase: "industrial" });
  check("jetpack do RPG ainda pede o centro", rpg.statusCode === 409);

  for (const bx of [A, B, C, D, E]) if (bx.room) await bye(bx.room);
  console.log(`\n${PASS} ok, ${FAIL} falha(s)`);
  server.close();
  await pool.end().catch(() => {});
  process.exit(FAIL ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
