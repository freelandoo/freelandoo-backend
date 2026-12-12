// test/politics-sim-attributes.e2e.js — Contrato RPG v1, fatia A5: atributos do mandato e ledger de motivo.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-attributes.e2e.js
//
// GET /me/sector/saude traz `summary` e `cards` na forma do contrato, com o
// problema prioritário igual ao balão da A2; tudo o que existia continua
// (metrics, actions, alerts); prefeitura mostra tesouro/receita/despesa/dívida;
// praça e Câmara = summary null; ler não muda nada; depois do tique a trilha de
// qualidade cresce; 2027.1 vem com null onde não há ledger; sem inscrição = 404.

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
  const SEASON = "2052-10";
  const OLD = "2052-09";
  const ALL = [SEASON, OLD];
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [SEASON, startOf(SEASON), endOf(SEASON)]);
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.1') ON CONFLICT (id) DO NOTHING`, [OLD, startOf(OLD), endOf(OLD)]);
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 10`)).rows.map((r) => r.cod_municipio);
  const day = (d, h = 15, min = 0) => new Date(Date.UTC(2052, 9, d, h, min));
  const dayOld = (d, h = 15) => new Date(Date.UTC(2052, 8, d, h));

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Att ${tag}`, `sima_${tag}_${stamp}@e2e.test`, `sima_${tag}_${stamp}`]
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
  const KEYS = ["popularidade", "confianca", "gestao_financeira", "gestao_pessoas", "eficiencia", "negociacao", "governabilidade"];

  try {
    const a = await mkUser("a");
    const none = await mkUser("n");
    const old = await mkUser("o");
    const sa = await mkSession(a, cods[0], LOTADO);
    await mkSession(old, cods[2], LOTADO, { seasonId: OLD, version: "2027.1" });

    console.log("━━━ forma do contrato ━━━");
    await check("GET /me/attributes: 7 atributos na ordem do contrato; ledger vazio no mês 0", async () => {
      const r = await Svc.attributes(U(a), { now: day(1, 12) });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.model_version, "2027.2");
      assert.deepStrictEqual(r.attributes.map((x) => x.key), KEYS);
      for (const x of r.attributes) {
        assert.deepStrictEqual(Object.keys(x), ["key", "label_key", "value", "bar", "delta_recent"]);
        assert.ok(x.value === null || (x.value >= 0 && x.value <= 100), `${x.key}=${x.value}`);
      }
      assert.deepStrictEqual(r.ledger, []);
    });

    await check("sem inscrição = 404", async () => {
      const r = await Svc.attributes(U(none), { now: day(1, 12) });
      assert.strictEqual(r.statusCode, 404);
    });

    console.log("━━━ depois do tique ━━━");
    await check("tique: ledger com motivo; a crise do hospital aparece com o event_id real", async () => {
      await Svc.tick({ now: day(2, 3, 5) });
      const r = await Svc.attributes(U(a), { now: day(2, 12) });
      assert.ok(r.ledger.length > 0, "ledger vazio");
      for (const l of r.ledger) {
        assert.deepStrictEqual(Object.keys(l), ["key", "delta", "reason_key", "text_fallback", "params", "event_id", "month"]);
        assert.ok(KEYS.includes(l.key), l.key);
        assert.ok(/^sim3dAttr_[a-z_]+$/.test(l.reason_key), l.reason_key);
      }
      const ev = r.ledger.filter((l) => l.event_id != null);
      assert.ok(ev.length > 0, JSON.stringify(r.ledger));
      const ids = ev.map((l) => l.event_id);
      const rows = (await db.query(`SELECT id::text AS id, kind FROM tb_pol_sim_event WHERE session_id = $1 AND id::text = ANY($2::text[])`, [sa, ids])).rows;
      assert.strictEqual(new Set(rows.map((x) => x.id)).size, new Set(ids).size, "event_id sem linha no banco");
      assert.ok(ev.some((l) => l.key === "popularidade" && l.delta < 0), "a crise não derrubou a popularidade");
      const pop = r.attributes.find((x) => x.key === "popularidade");
      assert.ok(pop.delta_recent !== null);
    });

    await check("ler não anda o jogo", async () => {
      const before = (await db.query(`SELECT state, month, updated_at FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
      const r1 = await Svc.attributes(U(a), { now: day(2, 13) });
      const r2 = await Svc.attributes(U(a), { now: day(2, 14) });
      assert.deepStrictEqual(r1, r2);
      const after = (await db.query(`SELECT state, month, updated_at FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
      assert.deepStrictEqual(after, before);
    });

    await check("segundo tique não duplica as linhas de evento (cada evento uma vez)", async () => {
      await Svc.tick({ now: day(3, 3, 5) });
      const r = await Svc.attributes(U(a), { now: day(3, 12) });
      const seen = new Set();
      for (const l of r.ledger.filter((x) => x.event_id != null)) {
        const k = `${l.event_id}:${l.key}`;
        assert.ok(!seen.has(k), `repetida ${k}`);
        seen.add(k);
      }
    });

    console.log("━━━ 2027.1 ━━━");
    await check("2027.1: atributos da população e negociação null; ledger vazio", async () => {
      const r = await Svc.attributes(U(old), { now: dayOld(10) });
      assert.ok(!r.error, r.error);
      const by = Object.fromEntries(r.attributes.map((x) => [x.key, x.value]));
      for (const k of ["popularidade", "confianca", "governabilidade", "negociacao"]) assert.strictEqual(by[k], null, k);
      assert.deepStrictEqual(r.ledger, []);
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
  console.log(failed ? `\n${failed} falha(s)` : "\nattributes: tudo verde");
  process.exit(failed ? 1 : 0);
})();
