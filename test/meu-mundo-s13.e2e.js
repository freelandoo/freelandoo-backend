// test/meu-mundo-s13.e2e.js — S13 (servidores do jogo): trava da casa por pessoa/casa/grupo no lugar
// da trava única de alocação, e a vida da sala em lote (MeuMundoLifeService.refreshMany).
//
// Roda: TEST_DATABASE_URL=postgres://...127.0.0.1:55432/<banco> npm run test:meu-mundo-s13
// O banco precisa das migrations aplicadas (schema inteiro do Meu Mundo). LOCAL e descartável:
// o teste cria pessoas com id aleatório e apaga, no fim, o que criou (casas, bairros, vida).
"use strict";
const url = process.env.TEST_DATABASE_URL;
if (!url || !/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error(
    "TEST_DATABASE_URL precisa apontar para um Postgres LOCAL e descartável.",
  );
  process.exit(2);
}
process.env.DATABASE_URL = url;
process.env.DATABASE_SSL = "false";

const crypto = require("crypto");

let PASS = 0;
let FAIL = 0;
function check(name, ok, info = "") {
  if (ok) PASS++;
  else FAIL++;
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || !info ? "" : " — " + info}`);
}

async function main() {
  const pool = require("../src/databases");
  const S = require("../src/storages/MeuMundoStorage");
  const Life = require("../src/services/MeuMundoLifeService");
  const users = [];
  const user = async () => {
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO tb_user (id_user, nome, email, username) VALUES ($1, 's13', $2, $3)`,
      [id, `${id}@s13.test`, "s13" + id.slice(0, 8)],
    );
    users.push(id);
    return id;
  };
  // conta quantas conexões do pool ficam presas ao mesmo tempo
  let cur = 0;
  let peak = 0;
  const connect0 = pool.connect.bind(pool);
  pool.connect = (...a) => {
    if (typeof a[0] === "function") return connect0(...a); // pool.query usa o callback
    return connect0().then((cl) => {
      cur++;
      peak = Math.max(peak, cur);
      const rel = cl.release.bind(cl);
      cl.release = (...r) => {
        cur--;
        return rel(...r);
      };
      return cl;
    });
  };
  const resetPeak = () => {
    peak = cur;
  };
  const nbsBefore = (
    await pool.query(
      `SELECT COALESCE(MAX(seq), 0) AS m FROM tb_mm_neighborhood`,
    )
  ).rows[0].m;

  try {
    // ── 1. rajada de contas novas da mesma classe, todas ao mesmo tempo ──────────────────────
    const N = 70;
    const crowd = [];
    for (let i = 0; i < N; i++) crowd.push(await user());
    const t0 = Date.now();
    const res = await Promise.all(
      crowd.map((id) => S.ensureResidence(pool, id, "vampiro")),
    );
    const burstMs = Date.now() - t0;
    console.log(`  rajada de ${N} contas novas: ${burstMs} ms`);
    check(
      "todo recém-chegado ganhou casa",
      res.every((r) => r.residence && r.created === true),
      JSON.stringify(res.filter((r) => !r.residence).length),
    );
    const houses = new Set(res.map((r) => r.residence && r.residence.id_house));
    check("nenhuma casa repetida", houses.size === N, `${houses.size}`);
    const per = await pool.query(
      `SELECT n.id_neighborhood, COUNT(r.id_residence)::int AS taken, COUNT(h.id_house)::int AS total
         FROM tb_mm_neighborhood n JOIN tb_mm_lot l ON l.id_neighborhood = n.id_neighborhood
         JOIN tb_mm_house h ON h.id_lot = l.id_lot
         LEFT JOIN tb_mm_residence r ON r.id_house = h.id_house AND r.status = 'active'
        WHERE n.clan = 'vampiro' GROUP BY n.id_neighborhood`,
    );
    const withRoom = per.rows.filter((r) => r.taken < r.total).length;
    check(
      "disputa da última vaga não abre bairro à toa (no máximo 1 bairro da classe com vaga)",
      withRoom <= 1,
      `${withRoom} bairros com vaga`,
    );

    // ── 2. a mesma pessoa pedindo várias vezes ao mesmo tempo ─────────────────────────────────
    const same = await user();
    const many = await Promise.all(
      [1, 2, 3, 4, 5].map(() => S.ensureResidence(pool, same, "raposa")),
    );
    const active = (
      await pool.query(
        `SELECT COUNT(*)::int n FROM tb_mm_residence WHERE id_user = $1 AND status = 'active'`,
        [same],
      )
    ).rows[0].n;
    check(
      "mesma pessoa 5× ao mesmo tempo = 1 residência",
      active === 1 && many.filter((r) => r.created).length === 1,
      `${active} ativas, ${many.filter((r) => r.created).length} created`,
    );
    check(
      "todas as respostas devolvem a mesma casa",
      new Set(many.map((r) => r.residence.id_house)).size === 1,
    );

    // ── 3. uma alocação parada no meio não prende as outras (era a fila única) ────────────────
    const slow = await user();
    const other = await user();
    const held = await connect0();
    try {
      await held.query("BEGIN");
      await S.lockUser(held, slow);
      const hHouse = await S.freeHouseIn(held, "vampiro", null); // casa travada, sem gravar
      const t1 = Date.now();
      const r = await Promise.race([
        S.ensureResidence(pool, other, "vampiro"),
        new Promise((ok) => setTimeout(() => ok("timeout"), 3000)),
      ]);
      const waited = Date.now() - t1;
      check(
        "outra pessoa aloca sem esperar a primeira",
        r !== "timeout" && waited < 1000,
        `${r === "timeout" ? "esperou 3 s" : waited + " ms"}`,
      );
      check(
        "e pega outra casa (a travada é pulada)",
        r !== "timeout" && r.residence.id_house !== hHouse,
      );
      // a mesma pessoa continua serializada
      const t2 = Date.now();
      const p = S.ensureResidence(pool, slow, "vampiro");
      await new Promise((ok) => setTimeout(ok, 300));
      await held.query("ROLLBACK");
      await p;
      check("a mesma pessoa espera a própria trava", Date.now() - t2 >= 300);
    } finally {
      held.release();
    }

    // ── 4. vida da sala em lote ───────────────────────────────────────────────────────────────
    const room = [];
    for (let i = 0; i < 24; i++) room.push(await user());
    // 1ª passagem: nasce o personagem de cada um (o caminho mais caro)
    resetPeak();
    let t = Date.now();
    const born = await Life.refreshMany(room);
    console.log(
      `  lote, 1ª vida de 24: ${Date.now() - t} ms, pico de ${peak} conexão(ões)`,
    );
    check(
      "lote traz a vida de todos",
      born.done === 24 && born.failed === 0 && born.skipped === 0,
      JSON.stringify(born),
    );
    const chars = (
      await pool.query(
        `SELECT COUNT(DISTINCT id_user)::int n FROM tb_mm_character WHERE id_user = ANY($1::uuid[])`,
        [room],
      )
    ).rows[0].n;
    check("cada um ficou com personagem gravado", chars === 24, `${chars}`);
    check("o lote usa UMA conexão do pool", peak <= 1, `pico ${peak}`);

    // tick de antes (1 transação e 1 conexão por pessoa, todas de uma vez) × lote
    resetPeak();
    t = Date.now();
    await Promise.all(room.map((id) => Life.peek(id)));
    const oldMs = Date.now() - t;
    const oldPeak = peak;
    resetPeak();
    t = Date.now();
    const again = await Life.refreshMany(room);
    const newMs = Date.now() - t;
    console.log(
      `  tick de 24: antes ${oldMs} ms com pico de ${oldPeak} conexões; lote ${newMs} ms com pico de ${peak}`,
    );
    check(
      "tick em lote: todos de novo, 1 conexão",
      again.done === 24 && peak <= 1,
      JSON.stringify(again),
    );

    // quem está com a vida aberta agora (uma compra) fica de fora deste minuto, sem esperar
    const busy = await connect0();
    try {
      await busy.query("BEGIN");
      await busy.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `meu_mundo:vida:${room[0]}`,
      ]);
      t = Date.now();
      const r = await Life.refreshMany(room.slice(0, 5));
      check(
        "pessoa ocupada é pulada sem travar o lote",
        r.skipped === 1 && r.done === 4 && Date.now() - t < 2000,
        JSON.stringify(r),
      );
    } finally {
      await busy.query("ROLLBACK");
      busy.release();
    }

    // o erro de uma pessoa não desfaz as outras
    const r = await Life.refreshMany([room[1], "nao-e-uuid", room[2]]);
    check(
      "erro de uma não derruba o lote",
      r.done === 2 && r.failed === 1,
      JSON.stringify(r),
    );
  } finally {
    pool.connect = connect0;
    // limpeza: o que este teste criou
    const del = async (sql) =>
      pool
        .query(sql, [users])
        .catch((e) => console.log("  (limpeza)", e.message.slice(0, 80)));
    const charTables = (
      await pool.query(
        `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
            ON t.table_name = c.table_name AND t.table_schema = c.table_schema
          WHERE c.table_schema = 'public' AND c.column_name = 'id_character' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'tb_mm_character'`,
      )
    ).rows.map((x) => x.table_name);
    for (const tb of charTables)
      await del(
        `DELETE FROM ${tb} WHERE id_character IN (SELECT id_character FROM tb_mm_character WHERE id_user = ANY($1::uuid[]))`,
      );
    const userTables = (
      await pool.query(
        `SELECT DISTINCT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
            ON t.table_name = c.table_name AND t.table_schema = c.table_schema
          WHERE c.table_schema = 'public' AND c.column_name = 'id_user' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'tb_user'`,
      )
    ).rows.map((x) => x.table_name);
    for (let pass = 0; pass < 3; pass++)
      for (const tb of userTables)
        await pool
          .query(`DELETE FROM ${tb} WHERE id_user = ANY($1::uuid[])`, [users])
          .catch(() => {});
    await pool.query(
      `DELETE FROM tb_mm_house WHERE id_lot IN (SELECT l.id_lot FROM tb_mm_lot l JOIN tb_mm_neighborhood n ON n.id_neighborhood = l.id_neighborhood WHERE n.seq > $1)`,
      [nbsBefore],
    );
    await pool.query(
      `DELETE FROM tb_mm_lot WHERE id_neighborhood IN (SELECT id_neighborhood FROM tb_mm_neighborhood WHERE seq > $1)`,
      [nbsBefore],
    );
    await pool.query(`DELETE FROM tb_mm_neighborhood WHERE seq > $1`, [
      nbsBefore,
    ]);
    await del(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`);
  }

  console.log(`\n${PASS} ok, ${FAIL} falhas`);
  await pool.end();
  process.exit(FAIL ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
