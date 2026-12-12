// test/politics-sim-ranking.e2e.js — Simulador 3D, fatia A2: ranking e resultado.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-ranking.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752/753 aqui, idempotentes).
// O que importa: ordem e desempate fixos (nota → gross → audit_hash), recortes
// nacional/UF/cidade, paginação, posição do jogador nos 3 recortes, resultado
// reproduzível (mesmo auditHash ao reler) e temporada passada fechada nos 48.

require("dotenv").config();

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

const DB_URL = process.env.TEST_DATABASE_URL || "postgres://postgres:test@127.0.0.1:55432/freelandoo_pol_e2e";
if (/railway|rlwy\.net|proxy\.rlwy/i.test(DB_URL)) {
  console.error("[guard] TEST_DATABASE_URL parece produção (railway). Abortando.");
  process.exit(1);
}
process.env.DATABASE_URL = DB_URL;
process.env.POLITICS_SWEEPER = "off";

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`); }
}

(async () => {
  const E = require("../src/politics/simulator/engine");
  const MODEL = require("../src/politics/simulator/model");
  const Svc = require("../src/services/PoliticsSimulatorService");
  const { fakeStatus } = require("./helpers/simFixture");
  const pool = require("../src/databases");
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  for (const f of ["752_politica_sim3d_flag.sql", "753_politica_sim_ranking.sql", "754_politica_sim_proposal.sql", "755_politica_sim_tick_run.sql"]) {
    await db.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
  }
  const stamp = Date.now();
  const users = [];
  const now = new Date("2031-03-10T15:00:00Z"); // temporada isolada 2031-03 (dia 10 → mês 13)
  const past = "2031-02";
  const cur = "2031-03";
  for (const [id, a, b] of [[past, "2031-02-01T03:00:00Z", "2031-03-01T03:00:00Z"], [cur, "2031-03-01T03:00:00Z", "2031-04-01T03:00:00Z"]]) {
    await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [id, a, b, MODEL.VERSION]);
  }
  const cities = (await db.query(`SELECT cod_municipio, uf FROM tb_ibge_municipio WHERE uf IN ('SP','RJ') ORDER BY uf, cod_municipio LIMIT 400`)).rows;
  const sp1 = cities.find((c) => c.uf === "SP").cod_municipio;
  const sp2 = cities.filter((c) => c.uf === "SP")[1].cod_municipio;
  const rj1 = cities.find((c) => c.uf === "RJ").cod_municipio;

  async function mk(tag, cod, seasonId, { score, gross, hash, month = 13 }) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento)
       VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Sim ${tag}`, `sim_${tag}_${stamp}@e2e.test`, `sim_${tag}_${stamp}`]
    );
    const id = u.rows[0].id_user;
    users.push(id);
    const snapshot = E.snapshotFromStatus(fakeStatus());
    const seed = E.seedFor(seasonId, cod);
    let state = E.initState(snapshot, seed, MODEL);
    for (let i = 0; i < month; i++) state = E.stepMonth(snapshot, state, E.defaultDecisions(snapshot), MODEL);
    const r = await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month, score, gross, audit_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [seasonId, id, cod, seed, MODEL.VERSION, snapshot, state, E.defaultDecisions(snapshot), month, score, gross, hash]
    );
    return { id_user: id, session: r.rows[0].id, tag };
  }

  try {
    // nota 10 empatada em 3: desempate por gross e depois pelo hash
    const a = await mk("a", sp1, cur, { score: 10, gross: 12, hash: "b".repeat(64) });
    const b = await mk("b", sp1, cur, { score: 10, gross: 12, hash: "a".repeat(64) });
    const c = await mk("c", sp2, cur, { score: 10, gross: 11, hash: "0".repeat(64) });
    const d = await mk("d", rj1, cur, { score: 25, gross: 25, hash: "f".repeat(64) });
    const e = await mk("e", rj1, cur, { score: -3, gross: 2, hash: "c".repeat(64) });
    const p = await mk("p", sp1, past, { score: null, gross: null, hash: null, month: 30 });

    console.log("━━━ ranking ━━━");
    await check("nacional: nota desc, empate por gross e depois hash menor", async () => {
      const r = await Svc.ranking({ season: cur }, { now });
      assert.deepStrictEqual(r.items.map((i) => i.player.username.split("_")[1]), ["d", "b", "a", "c", "e"]);
      assert.deepStrictEqual(r.items.map((i) => i.position), [1, 2, 3, 4, 5]);
      assert.strictEqual(r.has_more, false);
      assert.ok(!("id_user" in r.items[0].player) && !("email" in r.items[0].player), "sem dado privado");
    });
    await check("UF e cidade recortam", async () => {
      const uf = await Svc.ranking({ season: cur, scope: "uf", uf: "rj" }, { now });
      assert.deepStrictEqual(uf.items.map((i) => i.municipio.uf), ["RJ", "RJ"]);
      const city = await Svc.ranking({ season: cur, scope: "cidade", ibge: String(sp1) }, { now });
      assert.deepStrictEqual(city.items.map((i) => i.player.username.split("_")[1]), ["b", "a"]);
    });
    await check("paginação: limit 2 → 3 páginas, sem repetir", async () => {
      const seen = [];
      for (let page = 1; page <= 3; page++) {
        const r = await Svc.ranking({ season: cur, limit: 2, page }, { now });
        seen.push(...r.items.map((i) => `${i.position}:${i.player.username.split("_")[1]}`));
        assert.strictEqual(r.has_more, page < 3);
      }
      assert.deepStrictEqual(seen, ["1:d", "2:b", "3:a", "4:c", "5:e"]);
    });
    await check("filtros inválidos = 400", async () => {
      assert.strictEqual((await Svc.ranking({ scope: "mundo" }, { now })).statusCode, 400);
      assert.strictEqual((await Svc.ranking({ scope: "uf", uf: "XX" }, { now })).statusCode, 400);
      assert.strictEqual((await Svc.ranking({ scope: "cidade", ibge: "12" }, { now })).statusCode, 400);
      assert.strictEqual((await Svc.ranking({ season: "2031-13" }, { now })).statusCode, 400);
    });

    console.log("━━━ resultado ━━━");
    await check("me/result: posição nos 3 recortes e selo reproduzível", async () => {
      const r1 = await Svc.result({ id_user: a.id_user }, {}, { now });
      assert.ok(!r1.error, r1.error);
      assert.strictEqual(r1.season.id, cur);
      assert.strictEqual(r1.final, false);
      assert.match(r1.auditHash, /^[0-9a-f]{64}$/);
      const r2 = await Svc.result({ id_user: a.id_user }, {}, { now });
      assert.strictEqual(r2.auditHash, r1.auditHash, "reler não muda o selo");
      assert.deepStrictEqual(r2.totals, { nacional: 5, uf: 3, cidade: 2 });
      assert.ok(r2.positions.nacional >= 1 && r2.positions.cidade <= 2);
    });
    await check("temporada passada: fecha nos 48 meses (uma vez só) e dá posição", async () => {
      const r = await Svc.result({ id_user: p.id_user }, { season: past }, { now });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.final, true);
      assert.strictEqual(r.month, 48);
      assert.deepStrictEqual(r.positions, { nacional: 1, uf: 1, cidade: 1 });
      const again = await Svc.result({ id_user: p.id_user }, { season: past }, { now });
      assert.strictEqual(again.auditHash, r.auditHash);
    });
    await check("isolamento: quem não jogou recebe 404, nunca a sessão alheia", async () => {
      const r = await Svc.result({ id_user: e.id_user }, { season: past }, { now });
      assert.strictEqual(r.statusCode, 404);
      assert.strictEqual((await Svc.result({ id_user: b.id_user }, { season: "2031-05" }, { now })).statusCode, 404);
    });
    void c; void d;
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id IN ($1,$2)`, [past, cur]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n✗ ${failed} falha(s)` : "\n✓ tudo certo");
  process.exit(failed ? 1 : 0);
})();
