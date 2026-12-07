// test/meu-mundo-idade-admin.e2e.js — MEU MUNDO 3D, 07/12: o ADMIN escolhe o personagem jovem ou adulto
// (na entrada, POST /clan com `stage`, e depois, POST /characters/admin-stage) para testar todos os corpos.
// Jogador comum recebe 403 nos dois e continua crescendo pela regra de idade.
//
// Roda: TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/idade npm run test:meu-mundo-idade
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

const MIG = path.join(__dirname, "../src/databases/migrations");

async function bootstrap(pool) {
  await pool.query(`DROP TABLE IF EXISTS tb_mm_genetics, tb_mm_character_grant, tb_mm_character_owner, tb_mm_player, tb_mm_refine_proposal, tb_mm_gear_unlock, tb_mm_quest, tb_mm_equip, tb_mm_gear, tb_mm_fight,
                    tb_mm_receipt, tb_mm_adventure, tb_mm_artifact, tb_mm_clan, tb_mm_car_paint_owned, tb_mm_consume_key, tb_mm_pantry, tb_mm_skin_owned,
                    tb_mm_character_event, tb_mm_character_day, tb_mm_character, tb_mm_wallet, tb_mm_notice, tb_mm_mail, tb_mm_visit, tb_mm_avatar_pref,
                    tb_mm_residence, tb_mm_house, tb_mm_lot, tb_mm_neighborhood, tb_profile, tb_user_role, tb_role, tb_user CASCADE`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT, is_minor BOOLEAN NOT NULL DEFAULT FALSE)`);
  await pool.query(`CREATE TABLE tb_profile (id_profile UUID PRIMARY KEY DEFAULT gen_random_uuid(), id_user UUID, display_name TEXT,
                    avatar_url TEXT, is_user_account BOOLEAN DEFAULT FALSE, deleted_at TIMESTAMPTZ NULL)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  const all = fs
    .readdirSync(MIG)
    .filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f))
    .sort();
  for (const f of all) await pool.query(fs.readFileSync(path.join(MIG, f), "utf8"));
}

async function main() {
  const pool = require("../src/databases");
  await bootstrap(pool);
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Chars = require("../src/services/MeuMundoCharacterService");
  const Mm = require("../src/services/MeuMundoService");
  const Heights = require("../src/utils/meuMundoCharacters");

  const user = async (admin) => {
    const U = crypto.randomUUID();
    await pool.query(`INSERT INTO tb_user VALUES ($1, $2, $3, FALSE)`, [U, `u${U.slice(0, 6)}`, `${U.slice(0, 6)}@mm.test`]);
    if (admin) await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [U]);
    return U;
  };
  const active = async (U) => (await Chars.list(U)).characters.list.find((c) => c.status === "alive");
  const attrsOf = async (U) => (await pool.query(`SELECT strength, intelligence FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [U])).rows[0];

  // ── troca depois de entrar: admin vai e volta, o comum é recusado
  const A = await user(true);
  await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'vampiro', 'm')`, [A]);
  await Life.peek(A);
  const a0 = await active(A);
  check("o admin começa jovem", a0 && a0.stage === "young", JSON.stringify(a0 && a0.stage));
  const s0 = await attrsOf(A);
  const up = await Chars.adminStage(A, { stage: "adult" });
  const a1 = await active(A);
  check("admin: vira adulto na hora", !up.error && up.stage === "adult" && a1.stage === "adult" && a1.adult === true, JSON.stringify(up.error || a1.stage));
  check("admin: corpo adulto da classe e altura cheia", a1.body === "vampiro_m" || (a1.body !== a0.body && a1.height >= 2.3), JSON.stringify([a0.body, a1.body, a1.height]));
  check("admin: a resposta traz o avatar novo", up.avatar === a1.body, JSON.stringify([up.avatar, a1.body]));
  const down = await Chars.adminStage(A, { stage: "young" });
  const a2 = await active(A);
  check("admin: volta a jovem", !down.error && a2.stage === "young" && a2.body === a0.body, JSON.stringify(down.error || [a2.stage, a2.body]));
  check("admin: ida e volta não infla atributo (sem o bônus de virar adulto)", JSON.stringify(await attrsOf(A)) === JSON.stringify(s0), JSON.stringify([s0, await attrsOf(A)]));
  await Life.peek(A);
  check("admin: jovem continua jovem (a regra de idade não vira sozinha)", (await active(A)).stage === "young");
  await Chars.adminStage(A, { stage: "adult" });
  await Life.peek(A);
  const a3 = await active(A);
  check("admin: adulto continua adulto e não fica velho", a3.stage === "adult" && a3.age.stage === "adult", JSON.stringify(a3.age));
  check("idade inválida é recusada", (await Chars.adminStage(A, { stage: "old" })).code === "stage");

  const B = await user(false);
  await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'raposa', 'f')`, [B]);
  await Life.peek(B);
  const rb = await Chars.adminStage(B, { stage: "adult" });
  check("comum: trocar a idade é recusado (403)", rb.code === "admin" && rb.statusCode === 403, JSON.stringify(rb));
  check("comum: continua jovem", (await active(B)).stage === "young");

  // ── na entrada: POST /clan com `stage`
  const C = await user(false);
  const rc = await Mm.chooseClan(C, { clan: "vampiro", sex: "m", line: "vampiro_brasa", stage: "adult" });
  check("comum: escolher já adulto é recusado (403)", rc.code === "admin" && rc.statusCode === 403, JSON.stringify(rc));
  check("comum: a recusa não grava a escolha", (await pool.query(`SELECT 1 FROM tb_mm_clan WHERE id_user = $1`, [C])).rowCount === 0);
  const rc2 = await Mm.chooseClan(C, { clan: "vampiro", sex: "m", stage: "young" });
  check("comum: pedir jovem também é só de admin", rc2.code === "admin");
  const rc3 = await Mm.chooseClan(C, { clan: "vampiro", sex: "m" });
  check("comum: sem `stage` escolhe como sempre", !rc3.error, JSON.stringify(rc3.error));
  check("comum: entra jovem", (await active(C)).stage === "young");

  const cases = [
    ["vampiro", "m", "vampiro_rochedo", "adult"],
    ["raposa", "f", "raposa_bruxa_f", "adult"],
    ["raposa", "m", "raposa_manopla", "young"],
    ["vampiro", "f", null, "adult"], // o Clássico
  ];
  for (const [clan, sex, line, stage] of cases) {
    const D = await user(true);
    const r = await Mm.chooseClan(D, line ? { clan, sex, line, stage } : { clan, sex, stage });
    const d = await active(D);
    const want = line ? Heights.speciesBody(line, sex, stage) : require("../src/utils/meuMundoClans").clanBody(clan, sex, stage);
    check(`admin: entra ${line || clan + " clássico"} ${stage === "adult" ? "adulto" : "jovem"}`, !r.error && d && d.stage === stage && d.body === want, JSON.stringify(r.error || [d && d.stage, d && d.body, want]));
    if (stage === "adult") {
      const h = Heights.speciesById(line || clan).adult;
      check(`admin: ${line || clan} adulto com a altura final (${h} m)`, Math.abs(d.height - h) < 0.01, String(d.height));
    }
  }
  const D2 = await user(true);
  check("admin: idade inválida na entrada é recusada", (await Mm.chooseClan(D2, { clan: "vampiro", sex: "m", stage: "velho" })).code === "stage");

  console.log(`\n${PASS} ok, ${FAIL} falha(s)`);
  await pool.end();
  process.exit(FAIL ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
