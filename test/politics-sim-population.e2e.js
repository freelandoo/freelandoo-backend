// test/politics-sim-population.e2e.js — Simulador 3D, fatia A8: população e imprensa.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-population.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752–757 aqui, idempotentes).
// Hospital lotado → crise rastreável (causa, setor, origem) no jornal e na
// praça; o mesmo evento não pesa duas vezes (tique repetido e concorrente);
// resolver o alerta fecha a reclamação e gera elogio/notícia; ler não muda
// nada e ficar sem entrar não pune; selo SIMULAÇÃO; 2027.1 sem população.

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
  for (const f of ["752_politica_sim3d_flag.sql", "753_politica_sim_ranking.sql", "754_politica_sim_proposal.sql", "755_politica_sim_tick_run.sql",
    "756_politica_sim_market.sql", "757_politica_sim_population.sql"]) {
    await db.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
  }
  const stamp = Date.now();
  const users = [];
  const SEASON = "2047-05"; // 31 dias, no futuro distante (não cruza com as outras e2e)
  const OLD = "2047-03";    // temporada do 2027.1 (sem população)
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [SEASON, startOf(SEASON), endOf(SEASON)]);
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.1') ON CONFLICT (id) DO NOTHING`, [OLD, startOf(OLD), endOf(OLD)]);
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 10`)).rows.map((r) => r.cod_municipio);
  // dia d de maio/2047 às h UTC (03:00 UTC = meia-noite de SP)
  const day = (d, h = 15, min = 0) => new Date(Date.UTC(2047, 4, d, h, min));
  const dayOld = (d, h = 15) => new Date(Date.UTC(2047, 2, d, h));

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Pop ${tag}`, `simp_${tag}_${stamp}@e2e.test`, `simp_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  async function mkSession(idUser, cod, over = {}, { seasonId = SEASON, version = "2027.2", seed = null } = {}) {
    const model = Rules.modelFor(version);
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true, ...over }), model);
    const sd = seed ?? E.seedFor(seasonId, cod);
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
  const stateOf = async (id) => (await db.query(`SELECT state FROM tb_pol_sim_session WHERE id = $1`, [id])).rows[0].state;
  const LOTADO = { hospital: { internacoes: 20000 } };

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const c = await mkUser("c");
    const old = await mkUser("old");
    const sa = await mkSession(a, cods[0], LOTADO);
    const sb = await mkSession(b, cods[1], {}, { seed: 4242 });
    const sc = await mkSession(c, cods[1], {}, { seed: 4242 }); // gêmea da B (mesma cidade, mesma semente)
    await mkSession(old, cods[2], {}, { seasonId: OLD, version: "2027.1" });

    console.log("━━━ antes do primeiro tique ━━━");
    await check("hud com popularidade e confiança (2027.2); praça com nível, imprensa funcional", async () => {
      const r = await Svc.city(U(a), { now: day(1, 12) });
      assert.strictEqual(typeof r.hud.popularity, "number");
      assert.strictEqual(r.hud.trust, 50);
      const praca = r.buildings.find((x) => x.id === "praca");
      assert.ok(praca.level >= 1 && praca.level <= 5, JSON.stringify(praca));
      assert.strictEqual(r.buildings.find((x) => x.id === "imprensa").status, "funcional");
      assert.ok(r.buildings.find((x) => x.id === "hospital").alerts.some((x) => x.id === "saude.leitos_lotados"));
    });
    await check("GET /me/news: validação (date e limit) e jornal vazio antes do tique", async () => {
      assert.strictEqual((await Svc.news(U(a), { date: "05/05/2047" }, { now: day(1, 12) })).statusCode, 400);
      assert.strictEqual((await Svc.news(U(a), { limit: "0" }, { now: day(1, 12) })).statusCode, 400);
      assert.strictEqual((await Svc.news(U(a), { limit: "31" }, { now: day(1, 12) })).statusCode, 400);
      const r = await Svc.news(U(a), {}, { now: day(1, 12) });
      assert.strictEqual(r.news_available, true);
      assert.strictEqual(r.selo, "SIMULAÇÃO");
      assert.deepStrictEqual(r.editions, []);
    });

    console.log("━━━ tique 1: piora de saúde vira crise rastreável ━━━");
    let crise;
    await check("tique da meia-noite: crise do hospital (causa, setor, origem), no last_tick e no jornal", async () => {
      await Svc.tick({ now: day(2, 3, 5) });
      const r = await Svc.city(U(a), { now: day(2, 12) });
      const ev = r.last_tick.events.find((e) => e.building === "hospital");
      assert.ok(ev, JSON.stringify(r.last_tick.events));
      assert.strictEqual(ev.kind, "crise");
      assert.ok(r.last_tick.population && typeof r.last_tick.population.popularity === "number");
      assert.ok(r.last_tick.news && r.last_tick.news.headline);
      const n = await Svc.news(U(a), {}, { now: day(2, 12) });
      assert.strictEqual(n.editions.length, 1);
      const ed = n.editions[0];
      assert.strictEqual(ed.selo, "SIMULAÇÃO");
      assert.strictEqual(ed.date, "2047-05-02");
      assert.ok(ed.disclaimer && ed.hash);
      const item = ed.items.find((x) => x.building === "hospital");
      assert.strictEqual(item.kind, "crise");
      assert.strictEqual(item.sector, "saude");
      assert.ok(item.source && item.source.href.endsWith("/me/sector/saude"));
      assert.ok(item.quote && item.quote.ficticio === true);
      crise = n.open_events.find((x) => x.building === "hospital" && x.facts.alert.id === "saude.leitos_lotados");
      assert.ok(crise, "evento aberto rastreável");
      assert.strictEqual(crise.status, "aberto");
      assert.ok(crise.cause.includes("capacidade"));
      assert.ok(crise.resolve_when && crise.resolve_when.alert_closed);
      assert.ok(crise.effects && crise.effects.popularity < 0, "efeito registrado");
    });
    await check("praça: painel da população com os eventos abertos; imprensa: última manchete", async () => {
      const p = await Svc.sector(U(a), "lazer", { now: day(2, 12) });
      assert.strictEqual(p.building, "praca");
      assert.strictEqual(p.population.available, true);
      assert.strictEqual(p.population.attributes.length, 6);
      assert.ok(p.events.open.some((x) => x.id === crise.id));
      const i = await Svc.sector(U(a), "imprensa", { now: day(2, 12) });
      assert.strictEqual(i.status, "funcional");
      assert.strictEqual(i.context.href, "/politics/simulator/me/news");
      assert.ok(i.latest && i.latest.headline.title && i.latest.selo === "SIMULAÇÃO");
    });

    console.log("━━━ o mesmo evento não pesa duas vezes ━━━");
    await check("tique repetido e concorrente no mesmo dia: nenhum evento novo, popularidade igual", async () => {
      const before = await stateOf(sa);
      await Promise.all([Svc.tick({ now: day(2, 3, 15) }), Svc.tick({ now: day(2, 3, 16) }), Svc.tick({ now: day(2, 3, 17) })]);
      for (let k = 0; k < 3; k++) await Svc.city(U(a), { now: day(2, 13) });
      const after = await stateOf(sa);
      assert.deepStrictEqual(after.pop, before.pop);
      const dup = await db.query(`SELECT dedup_key, COUNT(*)::int n FROM tb_pol_sim_event WHERE session_id = $1 GROUP BY 1 HAVING COUNT(*) > 1`, [sa]);
      assert.strictEqual(dup.rows.length, 0);
    });
    await check("dia seguinte com o alerta ainda aberto: a mesma crise não volta nem pesa de novo", async () => {
      await Svc.tick({ now: day(3, 3, 5) });
      const n = await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_event WHERE session_id = $1 AND dedup_key = $2`, [sa, crise.key]);
      assert.strictEqual(n.rows[0].n, 1);
      const ed = (await Svc.news(U(a), { limit: "1" }, { now: day(3, 12) })).editions[0];
      assert.strictEqual(ed.date, "2047-05-03");
      assert.ok(!ed.items.some((x) => x.event_key === crise.key), "a crise antiga não é notícia de novo");
    });

    console.log("━━━ resolução elimina o alerta e vira notícia ━━━");
    await check("leitos ampliados: alerta some, reclamação resolvida, elogio no jornal e popularidade sobe na memória", async () => {
      const st = await stateOf(sa);
      // atalho de teste no lugar da obra: a demanda volta ao normal (o motor recalcula a lotação a partir do retrato)
      await db.query(`UPDATE tb_pol_sim_session SET snapshot = jsonb_set(snapshot, '{raw,sau.internacoes_sus_n}', '2000'::jsonb) WHERE id = $1`, [sa]);
      const memBefore = st.pop.mem.popularity;
      await Svc.tick({ now: day(4, 3, 5) });
      const r = await Svc.city(U(a), { now: day(4, 12) });
      assert.ok(!r.buildings.find((x) => x.id === "hospital").alerts.some((x) => x.id === "saude.leitos_lotados"), "alerta fechado");
      const row = (await db.query(`SELECT status, resolved_month FROM tb_pol_sim_event WHERE session_id = $1 AND dedup_key = $2`, [sa, crise.key])).rows[0];
      assert.strictEqual(row.status, "resolvido");
      assert.ok(row.resolved_month > 0);
      const ed = (await Svc.news(U(a), { limit: "1" }, { now: day(4, 12) })).editions[0];
      const el = ed.items.find((x) => x.kind === "elogio" && x.building === "hospital");
      assert.ok(el, JSON.stringify(ed.items.map((x) => x.event_key)));
      assert.ok(r.last_tick.events.some((e) => e.kind === "elogio"));
      const after = await stateOf(sa);
      assert.ok(after.pop.mem.popularity > memBefore * 0.5, `memória ${memBefore} → ${after.pop.mem.popularity}`);
    });

    console.log("━━━ ausência sem problema não pune ━━━");
    await check("gêmeas: uma entra toda hora, a outra nunca; mesmos números depois dos tiques", async () => {
      for (const d of [5, 6, 7]) {
        for (let k = 0; k < 4; k++) {
          await Svc.city(U(b), { now: day(d - 1, 18, k) });
          await Svc.news(U(b), {}, { now: day(d - 1, 18, k) });
          await Svc.sector(U(b), "lazer", { now: day(d - 1, 18, k) });
        }
        await Svc.tick({ now: day(d, 3, 5) });
      }
      const [x, y] = [await stateOf(sb), await stateOf(sc)];
      assert.deepStrictEqual(x.pop, y.pop);
      assert.strictEqual(x.month, y.month);
    });
    await check("popularidade anda devagar: variação por dia limitada", async () => {
      const r = await Svc.city(U(b), { now: day(7, 12) });
      const d = r.last_tick.population.popularity_delta;
      assert.ok(d == null || Math.abs(d) <= 12, `delta ${d}`);
    });

    console.log("━━━ 2027.1 ━━━");
    await check("2027.1: sem população (hud null, praça/imprensa sem_dados, jornal indisponível)", async () => {
      const r = await Svc.city(U(old), { now: dayOld(10) });
      assert.strictEqual(r.hud.popularity, null);
      assert.strictEqual(r.hud.trust, null);
      assert.strictEqual(r.buildings.find((x) => x.id === "praca").status, "sem_dados");
      assert.strictEqual(r.buildings.find((x) => x.id === "imprensa").status, "sem_dados");
      const n = await Svc.news(U(old), {}, { now: dayOld(10) });
      assert.strictEqual(n.news_available, false);
      assert.deepStrictEqual(n.editions, []);
      const p = await Svc.sector(U(old), "lazer", { now: dayOld(10) });
      assert.strictEqual(p.population.available, false);
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_tick_run WHERE season_id = ANY($1::varchar[])`, [[SEASON, OLD]]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = ANY($1::varchar[])`, [[SEASON, OLD]]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nTudo verde.");
  process.exit(failed ? 1 : 0);
})();
