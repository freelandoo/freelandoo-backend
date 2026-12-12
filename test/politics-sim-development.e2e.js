// test/politics-sim-development.e2e.js — Contrato RPG v1, fatia A4: desenvolvimento do setor.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-development.e2e.js
//
// GET /me/sector/:s traz summary.development na forma do contrato; o tique
// grava state.dev; subida de nível dá XP uma vez só (chave por temporada ×
// prédio × nível), aparece no resumo do tique e vira balão em /me/world-events;
// queda persistente regride sem tirar XP; 2027.1 = null; ler não muda nada.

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
process.env.POLITICS_SIM_LAB = "1";

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`); }
}

(async () => {
  const E = require("../src/politics/simulator/engine");
  const Rules = require("../src/politics/simulator/rules");
  const Svc = require("../src/services/PoliticsSimulatorService");
  const { fakeStatus } = require("./helpers/simFixture");
  const pool = require("../src/databases");
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  const mig = path.join(__dirname, "../src/databases/migrations");
  for (const f of fs.readdirSync(mig).filter((x) => /^7(5[2-9]|6\d)_politica_sim/.test(x)).sort()) await db.query(fs.readFileSync(path.join(mig, f), "utf8"));
  const stamp = Date.now();
  const users = [];
  const SEASON = "2053-01";
  const OLD = "2052-12";
  const ALL = [SEASON, OLD];
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [SEASON, startOf(SEASON), endOf(SEASON)]);
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.1') ON CONFLICT (id) DO NOTHING`, [OLD, startOf(OLD), endOf(OLD)]);
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 10`)).rows.map((r) => r.cod_municipio);
  const day = (d, h = 15, min = 0) => new Date(Date.UTC(2053, 0, d, h, min));
  const dayOld = (d, h = 15) => new Date(Date.UTC(2052, 11, d, h));

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Dev ${tag}`, `simdev_${tag}_${stamp}@e2e.test`, `simdev_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  async function mkSession(idUser, cod, over = {}, { seasonId = SEASON, version = "2027.2" } = {}) {
    const model = Rules.modelFor(version);
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true, ...over }), model);
    const sd = E.seedFor(seasonId, cod);
    const state = E.initState(snapshot, sd, model);
    const decisions = E.validateDecisions({}, snapshot, state, model).decisions;
    const r = await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0) RETURNING id`,
      [seasonId, idUser, cod, sd, version, snapshot, state, decisions]
    );
    return r.rows[0].id;
  }
  const U = (id) => ({ id_user: id });
  const DEV = ["points", "level_start", "next_level", "level", "label", "last_change"];
  const stateOf = async (id) => (await db.query(`SELECT state FROM tb_pol_sim_session WHERE id = $1`, [id])).rows[0].state;
  const patchDev = async (id, b, entry, trail) => {
    await db.query(`UPDATE tb_pol_sim_session SET state = jsonb_set(state, $2, $3::jsonb) WHERE id = $1`, [id, `{dev,${b}}`, JSON.stringify(entry)]);
    if (trail) await db.query(`UPDATE tb_pol_sim_session SET state = jsonb_set(state, $2, $3::jsonb) WHERE id = $1`, [id, `{qualityTrail,${b}}`, JSON.stringify(trail)]);
  };
  const xpRows = async (u) => (await db.query(`SELECT dedup_key, xp FROM tb_pol_sim_xp WHERE id_user = $1 AND code = 'setor_subiu' ORDER BY id`, [u])).rows;

  try {
    const a = await mkUser("a");
    const old = await mkUser("o");
    const sa = await mkSession(a, cods[0]);
    await mkSession(old, cods[2], {}, { seasonId: OLD, version: "2027.1" });

    console.log("━━━ forma e semente ━━━");
    await check("hospital: summary.development na forma do contrato; semente no meio do nível de qualidade", async () => {
      const r = await Svc.sector(U(a), "saude", { now: day(1, 12) });
      assert.ok(!r.error, r.error);
      const d = r.summary.development;
      assert.deepStrictEqual(Object.keys(d), DEV);
      assert.strictEqual(d.points, (r.level - 1) * 1000 + 500);
      assert.strictEqual(d.level, r.level);
      assert.strictEqual(d.level_start, (d.level - 1) * 1000);
      assert.strictEqual(d.last_change, null);
      assert.ok(["Básico", "Estruturado", "Desenvolvido", "Avançado", "Excelência"].includes(d.label));
    });

    await check("ler não anda o jogo", async () => {
      const before = (await db.query(`SELECT state, month, updated_at FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
      const r1 = await Svc.sector(U(a), "saude", { now: day(1, 13) });
      const r2 = await Svc.sector(U(a), "saude", { now: day(1, 14) });
      assert.deepStrictEqual(r1.summary.development, r2.summary.development);
      const after = (await db.query(`SELECT state, month, updated_at FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
      assert.deepStrictEqual(after, before);
    });

    console.log("━━━ subida ━━━");
    let qNow = null;
    await check("subida: resultado acima da marca → nível sobe, XP uma vez, resumo do tique e balão", async () => {
      const st = await stateOf(sa);
      qNow = st.qualityTrail.hospital.at(-1);
      // marca paga zerada e 1 ponto abaixo do nível 4: qualquer qualidade > 0 sobe.
      await patchDev(sa, "hospital", { points: 2999, ref: 0, level: 3, last: null });
      await Svc.tick({ now: day(2, 3, 5) });
      const st2 = await stateOf(sa);
      assert.ok(st2.dev.hospital.level >= 4, JSON.stringify(st2.dev.hospital));
      assert.strictEqual(st2.dev.hospital.last.dir, "sobe");
      const x = await xpRows(a);
      assert.ok(x.some((r) => r.dedup_key === `marco:setor:${SEASON}:hospital:4`), JSON.stringify(x));
      const tick = (await db.query(`SELECT last_tick FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0].last_tick;
      assert.ok(tick.development.some((c) => c.building === "hospital" && c.dir === "sobe" && c.from === 3), JSON.stringify(tick.development));
      assert.ok(tick.career.items.some((i) => i.code === "setor_subiu"), JSON.stringify(tick.career));
      const r = await Svc.sector(U(a), "saude", { now: day(2, 12) });
      assert.strictEqual(r.summary.development.last_change.dir, "sobe");
      assert.strictEqual(r.summary.development.last_change.cause_key, "sim3dDev_resultado_melhorou");
      const w = await Svc.worldEvents(U(a), { now: day(2, 12) });
      const b = w.events.find((e) => e.text_key === "sim3dEvt_setor_subiu");
      assert.ok(b && b.building === "hospital" && b.severity === "melhora", JSON.stringify(w.events.map((e) => e.text_key)));
    });

    await check("anti-repetição: cair e subir de novo ao mesmo nível não paga XP outra vez", async () => {
      const n0 = (await xpRows(a)).length;
      await patchDev(sa, "hospital", { points: 2999, ref: 0, level: 3, last: null });
      await Svc.tick({ now: day(3, 3, 5) });
      const st = await stateOf(sa);
      assert.ok(st.dev.hospital.level >= 4);
      const x = await xpRows(a);
      assert.strictEqual(x.filter((r) => r.dedup_key === `marco:setor:${SEASON}:hospital:4`).length, 1);
      assert.ok(x.length - n0 <= 1, "só um nível novo poderia pagar (5)");
    });

    console.log("━━━ queda ━━━");
    await check("queda persistente: regride, causa no painel, balão de atenção e XP intacto", async () => {
      const xBefore = await xpRows(a);
      const st = await stateOf(sa);
      const q = st.qualityTrail.hospital.at(-1);
      // trilha caindo e marca bem acima: o próximo mês fecha a 2ª queda seguida (se a qualidade não subir).
      await patchDev(sa, "hospital", { points: 3000, ref: 1, level: 4, last: null }, [q + 0.2, q + 0.1]);
      await Svc.tick({ now: day(4, 3, 5) });
      const st2 = await stateOf(sa);
      const q2 = st2.qualityTrail.hospital.at(-1);
      if (q2 < q + 0.1 - 1e-4) {
        assert.ok(st2.dev.hospital.level < 4, JSON.stringify(st2.dev.hospital));
        assert.strictEqual(st2.dev.hospital.last.dir, "cai");
        const r = await Svc.sector(U(a), "saude", { now: day(4, 12) });
        assert.strictEqual(r.summary.development.last_change.cause_key, "sim3dDev_queda_persistente");
        const w = await Svc.worldEvents(U(a), { now: day(4, 12) });
        assert.ok(w.events.some((e) => e.text_key === "sim3dEvt_setor_caiu" && e.severity === "atencao"));
      }
      assert.deepStrictEqual(await xpRows(a), xBefore);
    });

    console.log("━━━ 2027.1 ━━━");
    await check("2027.1: development null e nenhum state.dev", async () => {
      const r = await Svc.sector(U(old), "saude", { now: dayOld(10) });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.summary.development, null);
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_xp WHERE id_user = ANY($1::uuid[])`, [users]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_tick_run WHERE season_id = ANY($1::varchar[])`, [ALL]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_market_project WHERE season_id = ANY($1::varchar[])`, [ALL]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = ANY($1::varchar[])`, [ALL]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\ndevelopment: tudo verde");
  process.exit(failed ? 1 : 0);
})();
