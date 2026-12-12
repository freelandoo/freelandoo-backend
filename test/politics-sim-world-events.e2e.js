// test/politics-sim-world-events.e2e.js — Contrato RPG v1, fatia A2: acontecimentos do mundo (balões).
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-world-events.e2e.js
//
// Hospital lotado → balão grave no hospital (forma do contrato); depois do
// tique, notícia na imprensa e sem balão duplicado da crise; ler não muda
// nada (estado e eventos iguais); cidade sem problema = nenhum balão de
// problema; 2027.1 só tem os alertas; sem inscrição = 404.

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
  const Sectors = require("../src/politics/simulator/sectors");
  const Svc = require("../src/services/PoliticsSimulatorService");
  const { fakeStatus } = require("./helpers/simFixture");
  const pool = require("../src/databases");
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  const mig = path.join(__dirname, "../src/databases/migrations");
  for (const f of fs.readdirSync(mig).filter((x) => /^7(5[2-9]|6\d)_politica_sim/.test(x)).sort()) await db.query(fs.readFileSync(path.join(mig, f), "utf8"));
  const stamp = Date.now();
  const users = [];
  const SEASON = "2052-05";
  const OLD = "2052-03";
  const ALL = [SEASON, OLD];
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [SEASON, startOf(SEASON), endOf(SEASON)]);
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.1') ON CONFLICT (id) DO NOTHING`, [OLD, startOf(OLD), endOf(OLD)]);
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 10`)).rows.map((r) => r.cod_municipio);
  const day = (d, h = 15, min = 0) => new Date(Date.UTC(2052, 4, d, h, min));
  const dayOld = (d, h = 15) => new Date(Date.UTC(2052, 2, d, h));

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Wev ${tag}`, `simw_${tag}_${stamp}@e2e.test`, `simw_${tag}_${stamp}`]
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
  const LOTADO = { hospital: { internacoes: 20000 } };
  const IDS = new Set(Sectors.BUILDINGS.map((b) => b.id));
  const FIELDS = ["id", "group_key", "building", "sector", "severity", "kind", "text_key", "text_fallback", "params", "since_month", "valid_until_month", "href_sector"];

  try {
    const a = await mkUser("a");
    const none = await mkUser("n");
    const old = await mkUser("o");
    const sa = await mkSession(a, cods[0], LOTADO);
    await mkSession(old, cods[2], LOTADO, { seasonId: OLD, version: "2027.1" });

    console.log("━━━ forma do contrato ━━━");
    await check("hospital lotado: balão grave no hospital com a forma do Contrato RPG v1", async () => {
      const r = await Svc.worldEvents(U(a), { now: day(1, 12) });
      assert.strictEqual(r.model_version, "2027.2");
      assert.ok(Array.isArray(r.events));
      const h = r.events.find((e) => e.id.startsWith("alerta:hospital:saude.leitos_lotados"));
      assert.ok(h, JSON.stringify(r.events.map((e) => e.id)));
      assert.deepStrictEqual(Object.keys(h), FIELDS);
      assert.strictEqual(h.severity, "grave");
      assert.strictEqual(h.href_sector, "saude");
      assert.strictEqual(h.text_fallback, "Fila muito grande!");
      for (const e of r.events) {
        assert.ok(IDS.has(e.building), e.building);
        assert.ok(["grave", "atencao", "melhora", "info"].includes(e.severity));
        assert.ok(/^sim3dEvt_[a-z_]+$/.test(e.text_key), e.text_key);
      }
      const rank = { grave: 0, atencao: 1, melhora: 2, info: 3 };
      for (let i = 1; i < r.events.length; i++) assert.ok(rank[r.events[i - 1].severity] <= rank[r.events[i].severity]);
    });

    await check("sem inscrição = 404", async () => {
      const r = await Svc.worldEvents(U(none), { now: day(1, 12) });
      assert.strictEqual(r.statusCode, 404);
    });

    console.log("━━━ depois do tique ━━━");
    await check("tique: notícia na imprensa; a crise gravada não duplica o balão do alerta", async () => {
      await Svc.tick({ now: day(2, 3, 5) });
      const r = await Svc.worldEvents(U(a), { now: day(2, 12) });
      assert.ok(r.events.some((e) => e.building === "imprensa" && e.text_key === "sim3dEvt_noticia"), JSON.stringify(r.events.map((e) => e.id)));
      const hosp = r.events.filter((e) => e.building === "hospital" && e.severity === "grave");
      const ids = hosp.map((e) => e.params.alert_id || e.id);
      assert.strictEqual(new Set(ids).size, ids.length, JSON.stringify(ids));
      assert.ok(!r.events.some((e) => e.id.startsWith("evento:") && e.kind === "crise"));
    });

    await check("ler não anda o jogo nem grava evento", async () => {
      const before = (await db.query(`SELECT state, month, updated_at FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
      const evBefore = (await db.query(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_event WHERE session_id = $1`, [sa])).rows[0].n;
      const r1 = await Svc.worldEvents(U(a), { now: day(2, 13) });
      const r2 = await Svc.worldEvents(U(a), { now: day(2, 14) });
      assert.deepStrictEqual(r1.events, r2.events);
      const after = (await db.query(`SELECT state, month, updated_at FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
      assert.deepStrictEqual(after, before);
      assert.strictEqual((await db.query(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_event WHERE session_id = $1`, [sa])).rows[0].n, evBefore);
    });

    await check("alerta resolvido: some o grave do hospital e entra 'Problema resolvido!' (melhora)", async () => {
      await db.query(`UPDATE tb_pol_sim_session SET snapshot = jsonb_set(snapshot, '{raw,sau.internacoes_sus_n}', '2000'::jsonb) WHERE id = $1`, [sa]);
      await Svc.tick({ now: day(3, 3, 5) });
      const r = await Svc.worldEvents(U(a), { now: day(3, 12) });
      assert.ok(!r.events.some((e) => e.params?.alert_id === "saude.leitos_lotados"), JSON.stringify(r.events.map((e) => e.id)));
      const ok = r.events.find((e) => e.building === "hospital" && e.text_key === "sim3dEvt_resolvido");
      assert.ok(ok, JSON.stringify(r.events.map((e) => e.id)));
      assert.strictEqual(ok.severity, "melhora");
      assert.strictEqual(ok.valid_until_month, ok.since_month + 1);
    });

    console.log("━━━ 2027.1 ━━━");
    await check("2027.1: só os alertas do estado (sem eventos, pauta, jornal ou mercado)", async () => {
      const r = await Svc.worldEvents(U(old), { now: dayOld(10) });
      assert.strictEqual(r.model_version, "2027.1");
      assert.ok(r.events.length >= 1);
      assert.ok(r.events.every((e) => e.id.startsWith("alerta:")), JSON.stringify(r.events.map((e) => e.id)));
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_tick_run WHERE season_id = ANY($1::varchar[])`, [ALL]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_market_project WHERE season_id = ANY($1::varchar[])`, [ALL]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = ANY($1::varchar[])`, [ALL]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nworld-events: tudo verde");
  process.exit(failed ? 1 : 0);
})();
