// test/politics-sim-sector-summary.e2e.js — Contrato RPG v1, fatia A3: setor resumido + cards de investimento.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-sector-summary.e2e.js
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
  const SEASON = "2052-08";
  const OLD = "2052-07";
  const ALL = [SEASON, OLD];
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [SEASON, startOf(SEASON), endOf(SEASON)]);
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.1') ON CONFLICT (id) DO NOTHING`, [OLD, startOf(OLD), endOf(OLD)]);
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 10`)).rows.map((r) => r.cod_municipio);
  const day = (d, h = 15, min = 0) => new Date(Date.UTC(2052, 7, d, h, min));
  const dayOld = (d, h = 15) => new Date(Date.UTC(2052, 6, d, h));

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Sum ${tag}`, `sims_${tag}_${stamp}@e2e.test`, `sims_${tag}_${stamp}`]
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
  const SUMMARY = ["indicators", "budget_cents_year", "invested_cents", "debt_cents", "free_budget_cents", "trend", "priority", "development"];
  const CARD = ["key", "label", "illustration_key", "cost_initial_cents", "cost_recurring_cents", "cost_first_month_cents", "impact", "months_to_effect", "months_to_full",
    "locked", "locked_reason", "locked_text", "free_budget_cents", "competence", "requires_law", "active"];

  try {
    const a = await mkUser("a");
    const none = await mkUser("n");
    const old = await mkUser("o");
    const sa = await mkSession(a, cods[0], LOTADO);
    await mkSession(old, cods[2], LOTADO, { seasonId: OLD, version: "2027.1" });

    console.log("━━━ forma do contrato ━━━");
    await check("hospital: summary + cards na forma do Contrato RPG v1; o que existia continua", async () => {
      const r = await Svc.sector(U(a), "saude", { now: day(1, 12) });
      assert.ok(!r.error, r.error);
      assert.deepStrictEqual(Object.keys(r.summary), SUMMARY);
      assert.deepStrictEqual(r.summary.indicators.map((i) => i.key), ["nota", "verba", "investido", "tendencia"]);
      assert.ok(r.summary.development == null || Number.isInteger(r.summary.development.level)); // A4: desenvolvimento
      assert.ok(Number.isInteger(r.summary.budget_cents_year));
      assert.strictEqual(r.summary.invested_cents, 0);
      assert.ok(Array.isArray(r.metrics) && Array.isArray(r.actions) && Array.isArray(r.alerts), "campos antigos sumiram");
      assert.strictEqual(r.cards.length, r.actions.length);
      for (const c of r.cards) {
        assert.deepStrictEqual(Object.keys(c), CARD);
        assert.ok(c.impact.every((i) => i.projecao === true));
        assert.strictEqual(c.competence.allowed, true);
      }
    });

    await check("hospital lotado: prioridade = mesmo texto do balão da A2 ('Fila muito grande!')", async () => {
      const r = await Svc.sector(U(a), "saude", { now: day(1, 12) });
      assert.strictEqual(r.summary.priority.kind, "problema");
      assert.strictEqual(r.summary.priority.severity, "grave");
      assert.strictEqual(r.summary.priority.text_key, "sim3dEvt_alerta_leitos_lotados");
      const w = await Svc.worldEvents(U(a), { now: day(1, 12) });
      const balloon = w.events.find((e) => e.building === "hospital" && e.severity === "grave");
      assert.strictEqual(balloon.text_key, r.summary.priority.text_key);
      assert.strictEqual(balloon.text_fallback, r.summary.priority.text_fallback);
    });

    await check("prefeitura: tesouro, receita, despesa, dívida (centavos inteiros ou null)", async () => {
      const r = await Svc.sector(U(a), "administracao", { now: day(1, 12) });
      assert.deepStrictEqual(r.summary.indicators.map((i) => i.key), ["tesouro", "receita", "despesa", "divida"]);
      for (const i of r.summary.indicators) assert.ok(i.value === null || Number.isInteger(i.value), `${i.key}=${i.value}`);
    });

    await check("praça e Câmara: summary null e sem cards", async () => {
      for (const sec of ["lazer", "legislativo"]) {
        const r = await Svc.sector(U(a), sec, { now: day(1, 12) });
        assert.strictEqual(r.summary, null, sec);
        assert.deepStrictEqual(r.cards, [], sec);
      }
    });

    await check("sem inscrição = 404", async () => {
      const r = await Svc.sector(U(none), "saude", { now: day(1, 12) });
      assert.strictEqual(r.statusCode, 404);
    });

    console.log("━━━ leitura e tique ━━━");
    await check("ler não anda o jogo", async () => {
      const before = (await db.query(`SELECT state, month, updated_at FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
      const r1 = await Svc.sector(U(a), "saude", { now: day(1, 13) });
      const r2 = await Svc.sector(U(a), "saude", { now: day(1, 14) });
      assert.deepStrictEqual(r1.summary, r2.summary);
      assert.deepStrictEqual(r1.cards, r2.cards);
      const after = (await db.query(`SELECT state, month, updated_at FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
      assert.deepStrictEqual(after, before);
    });

    await check("tique: a trilha de qualidade cresce e a tendência passa a ter valor", async () => {
      const t0 = (await db.query(`SELECT state->'qualityTrail'->'hospital' AS t FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0].t;
      assert.strictEqual(t0.length, 1);
      await Svc.tick({ now: day(2, 3, 5) });
      const t1 = (await db.query(`SELECT state->'qualityTrail'->'hospital' AS t FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0].t;
      assert.ok(t1.length >= 2, JSON.stringify(t1));
      const r = await Svc.sector(U(a), "saude", { now: day(2, 12) });
      assert.ok(["melhorando", "estavel", "piorando"].includes(r.summary.trend), r.summary.trend);
      assert.strictEqual(r.summary.indicators[3].value, r.summary.trend);
    });

    console.log("━━━ 2027.1 ━━━");
    await check("2027.1: sem ledger nem trilha → investido, verba livre e tendência null; cards sem cadeado de verba", async () => {
      const r = await Svc.sector(U(old), "saude", { now: dayOld(10) });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.model_version, "2027.1");
      assert.strictEqual(r.summary.invested_cents, null);
      assert.strictEqual(r.summary.free_budget_cents, null);
      assert.strictEqual(r.summary.trend, null);
      assert.ok(r.cards.every((c) => c.locked_reason !== "verba_obrigatoria"));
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
  console.log(failed ? `\n${failed} falha(s)` : "\nsector-summary: tudo verde");
  process.exit(failed ? 1 : 0);
})();
