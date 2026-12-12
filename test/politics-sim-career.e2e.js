// test/politics-sim-career.e2e.js — Simulador 3D, fatia A10: carreira.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-career.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752–759 aqui, idempotentes).
// XP por marco do tique (sem duplicar no reprocessamento, com teto), conquistas
// por chave, ranking congelado no fecho, promoção do top 1 ELEGÍVEL (o
// responsabilizado não sobe; empate por id), um promovido por categoria, NPC
// na 1ª temporada, 2 temporadas seguidas (fevereiro bissexto), perfil privado,
// card de compartilhar e 2027.1 sem carreira.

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
    "756_politica_sim_market.sql", "757_politica_sim_population.sql", "758_politica_sim_ethics.sql", "759_politica_sim_career.sql"]) {
    await db.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
  }
  const stamp = Date.now();
  const users = [];
  const OLD = "2047-12";    // 2027.1 (sem carreira)
  const SEASON = "2048-01"; // 31 dias; a "1ª temporada" deste teste
  const NEXT = "2048-02";   // 29 dias (bissexto)
  const THIRD = "2048-03";
  const ALL = [OLD, SEASON, NEXT, THIRD];
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  for (const [id, v] of [[OLD, "2027.1"], [SEASON, "2027.2"], [NEXT, "2027.2"], [THIRD, "2027.2"]]) {
    await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [id, startOf(id), endOf(id), v]);
  }
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 10`)).rows.map((r) => r.cod_municipio);
  const at = (y, mo, d, h = 3, min = 5) => new Date(Date.UTC(y, mo - 1, d, h, min)); // 03:00 UTC = meia-noite de SP

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user, username`,
      [`Car ${tag}`, `simc_${tag}_${stamp}@e2e.test`, `simc_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0];
  }
  async function mkSession(idUser, cod, { seasonId = SEASON, version = "2027.2", seed = 4242 } = {}) {
    const model = Rules.modelFor(version);
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true }), model);
    const state = E.initState(snapshot, seed, model);
    const decisions = E.validateDecisions({}, snapshot, state, model).decisions;
    const r = await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0) RETURNING id`,
      [seasonId, idUser, cod, seed, version, snapshot, state, decisions]
    );
    return r.rows[0].id;
  }
  const U = (u) => ({ id_user: u.id_user });
  const xpRows = async (u) => (await db.query(`SELECT code, kind, season_id, xp, dedup_key FROM tb_pol_sim_xp WHERE id_user = $1 ORDER BY id`, [u.id_user])).rows;
  const runMonth = async (y, mo, days) => { for (let d = 1; d <= days; d++) { await Svc.tick({ now: at(y, mo, d) }); } };

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const c = await mkUser("c");
    const old = await mkUser("old");
    await mkSession(old.id_user, cods[3], { seasonId: OLD, version: "2027.1" });
    await runMonth(2047, 12, 31);
    const sa = await mkSession(a.id_user, cods[0]);           // a e b: mesma semente e mesmo retrato = empate exato
    const sb = await mkSession(b.id_user, cods[1]);
    const sc = await mkSession(c.id_user, cods[2], { seed: 777 });

    console.log("━━━ XP por marco ━━━");
    await check("posse e ano de mandato viram XP no tique; repetir o tique não duplica", async () => {
      await runMonth(2048, 1, 10);
      const before = await xpRows(a);
      await Svc.tick({ now: at(2048, 1, 10, 3, 6) });
      await Svc.tick({ now: at(2048, 1, 10, 3, 7) });
      const after = await xpRows(a);
      assert.deepStrictEqual(after, before);
      const codes = after.map((r) => r.code);
      assert.ok(codes.includes("posse"));
      assert.ok(codes.includes("ano_de_mandato"));
      assert.strictEqual(codes.filter((x) => x === "posse").length, 1);
      const city = await Svc.city(U(a), { now: at(2048, 1, 10, 15) });
      const total = after.reduce((t, r) => t + r.xp, 0);
      assert.strictEqual(city.hud.xp, total);
      assert.ok(city.hud.level >= 1);
      // Contrato RPG v1 (A1): acréscimos do HUD.
      assert.ok(city.hud.xp_level_start <= total && (city.hud.xp_next_level == null || city.hud.xp_next_level > total));
      assert.ok(city.hud.xp_progress >= 0 && city.hud.xp_progress <= 1);
      assert.strictEqual(city.hud.role_label, "Prefeito(a)");
      assert.strictEqual(city.hud.place.kind, "municipal");
      assert.strictEqual(city.hud.place.nome, city.session.municipio.nome);
      assert.ok(city.hud.player && city.hud.player.username);
      assert.ok(city.hud.ranking && city.hud.ranking.position === city.hud.rank && city.hud.ranking.total >= city.hud.ranking.position);
      assert.ok(city.hud.popularity_bar == null || (city.hud.popularity_bar >= 0 && city.hud.popularity_bar <= 1));
      const lt = (await db.query(`SELECT last_tick FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0].last_tick;
      assert.ok(lt.career && typeof lt.career.xp === "number");
    });

    await check("marco reprocessado pelo serviço (chave única) e teto por temporada", async () => {
      const C = Rules.modelFor("2027.2").CAREER;
      const client = await pool.connect();
      try {
        const s = (await db.query(`SELECT * FROM tb_pol_sim_session WHERE id = $1`, [sa])).rows[0];
        s.state = typeof s.state === "string" ? JSON.parse(s.state) : s.state;
        const resolved = Array.from({ length: 20 }, (_, i) => ({ building: "hospital", id: `x${i}` }));
        const r1 = await Svc._career(client, s, { from: s.state.month, resolved });
        const r2 = await Svc._career(client, s, { from: s.state.month, resolved });
        assert.strictEqual(r1.items.filter((i) => i.code === "alerta_resolvido").length, C.milestones.alerta_resolvido.cap);
        assert.strictEqual(r2.xp_gained, 0);
      } finally { client.release(); }
      const n = (await xpRows(a)).filter((r) => r.code === "alerta_resolvido").length;
      assert.strictEqual(n, C.milestones.alerta_resolvido.cap);
    });

    console.log("━━━ fecho da 1ª temporada ━━━");
    // a foi responsabilizado nesta temporada (registro direto, como sai da auditoria da A9)
    const dil = await db.query(
      `INSERT INTO tb_pol_sim_dilemma (session_id, id_user, dkey, template, sector, building, month, deadline_month, offer, status)
       VALUES ($1,$2,'teste:a10','merenda','educacao','escola',5,10,'{}'::jsonb,'aceito') RETURNING id`, [sa, a.id_user]);
    await db.query(
      `INSERT INTO tb_pol_sim_accountability (id_user, session_id, season_id, dilemma_id, status, benefit_cents, public_cost_cents, probability, detected, accepted_month, audit_month, sanctions)
       VALUES ($1,$2,$3,$4,'responsabilizado',1000,3000,0.5,TRUE,5,9,'{"ineligible_seasons":1}'::jsonb)`, [a.id_user, sa, SEASON, dil.rows[0].id]);

    let snap;
    await check("ranking congelado no fecho = ordem do ranking (empate por id)", async () => {
      for (let d = 11; d <= 31; d++) await Svc.tick({ now: at(2048, 1, d) });
      const out = await Svc.tick({ now: at(2048, 2, 1) });
      assert.ok(out.seasons_closed >= 1);
      snap = (await db.query(`SELECT session_id::text AS sid, position, score::float8 AS score, eligible, final FROM tb_pol_sim_ranking_snapshot WHERE season_id = $1 ORDER BY position`, [SEASON])).rows;
      assert.strictEqual(snap.length, 3);
      assert.ok(snap.every((r) => r.final));
      const live = await Svc.ranking({ season: SEASON, limit: 10 }, { now: at(2048, 2, 1, 15) });
      assert.deepStrictEqual(live.items.map((i) => i.score), snap.map((r) => r.score));
      const pa = snap.find((r) => r.sid === String(sa));
      const pb = snap.find((r) => r.sid === String(sb));
      assert.strictEqual(pa.score, pb.score); // mesma semente e mesmo retrato
      assert.strictEqual(pa.position + 1, pb.position); // desempate: id menor primeiro
      assert.strictEqual(pa.eligible, false);
      const closed = (await db.query(`SELECT closed_at FROM tb_pol_sim_season WHERE id = $1`, [SEASON])).rows[0].closed_at;
      assert.ok(closed);
    });

    await check("promoção: top 1 ELEGÍVEL vira governador; responsabilizado não sobe; presidente segue NPC", async () => {
      const p = (await db.query(`SELECT category, status, id_user, session_id::text AS sid, skipped_ineligible, for_season FROM tb_pol_sim_promotion WHERE season_id = $1 ORDER BY category`, [SEASON])).rows;
      assert.strictEqual(p.length, 2);
      const gov = p.find((x) => x.category === "governador");
      const firstEligible = snap.find((r) => r.eligible);
      assert.strictEqual(gov.status, "promovido");
      assert.strictEqual(gov.sid, firstEligible.sid);
      assert.notStrictEqual(gov.id_user, a.id_user);
      assert.strictEqual(gov.for_season, NEXT);
      assert.strictEqual(gov.skipped_ineligible, snap.findIndex((r) => r.eligible) > snap.findIndex((r) => r.sid === String(sa)) ? 1 : 0);
      assert.strictEqual(p.find((x) => x.category === "presidente").status, "sem_elegiveis");
    });

    await check("reprocessar o fecho não duplica XP, troféu nem promoção (um por categoria)", async () => {
      const xpBefore = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_xp WHERE id_user = ANY($1::uuid[])`, [[a.id_user, b.id_user, c.id_user]])).rows[0].n;
      await db.query(`UPDATE tb_pol_sim_season SET closed_at = NULL WHERE id = $1`, [SEASON]);
      await Svc._closeSeasons(at(2048, 2, 1, 4));
      await Svc.tick({ now: at(2048, 2, 1, 4) });
      await Svc.result(U(b), { season: SEASON }, { now: at(2048, 2, 1, 15) });
      const xpAfter = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_xp WHERE id_user = ANY($1::uuid[])`, [[a.id_user, b.id_user, c.id_user]])).rows[0].n;
      assert.strictEqual(xpAfter, xpBefore);
      const n = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_promotion WHERE season_id = $1 AND category = 'governador'`, [SEASON])).rows[0].n;
      assert.strictEqual(n, 1);
      await assert.rejects(db.query(`INSERT INTO tb_pol_sim_promotion (season_id, for_season, category, status) VALUES ($1,$2,'governador','sem_elegiveis')`, [SEASON, NEXT]));
      const top = snap[0];
      const owner = (await db.query(`SELECT id_user FROM tb_pol_sim_session WHERE id = $1`, [top.sid])).rows[0].id_user;
      const tro = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_xp WHERE id_user = $1 AND code = 'campeao_nacional'`, [owner])).rows[0].n;
      assert.strictEqual(tro, 1);
    });

    await check("conquistas de conta e de mandato; teto respeitado", async () => {
      const C = Rules.modelFor("2027.2").CAREER;
      for (const u of [a, b, c]) {
        const rows = await xpRows(u);
        const codes = rows.map((r) => r.code);
        assert.strictEqual(codes.filter((x) => x === "ano_de_mandato").length, 4);
        assert.strictEqual(codes.filter((x) => x === "mandato_concluido").length, 1);
        assert.strictEqual(codes.filter((x) => x === "primeiro_mandato").length, 1);
        for (const [code, m] of Object.entries(C.milestones)) assert.ok(codes.filter((x) => x === code).length <= m.cap, code);
      }
      assert.ok(!(await xpRows(a)).some((r) => r.code === "mao_limpa")); // aceitou dilema
    });

    console.log("━━━ cargos, perfil e card ━━━");
    const govRow = (await db.query(`SELECT id_user FROM tb_pol_sim_promotion WHERE season_id = $1 AND category = 'governador'`, [SEASON])).rows[0];
    const gov = [b, c].find((u) => u.id_user === govRow.id_user);
    await check("1ª temporada = NPC; a seguinte tem o governador promovido; /me/career mostra o cargo", async () => {
      const o1 = await Svc.offices({ season: SEASON }, { now: at(2048, 2, 2, 15) });
      assert.strictEqual(o1.governador.npc, true);
      assert.strictEqual(o1.presidente.npc, true);
      const o2 = await Svc.offices({ season: NEXT }, { now: at(2048, 2, 2, 15) });
      assert.strictEqual(o2.governador.npc, false);
      assert.strictEqual(o2.governador.player.username, gov.username);
      assert.strictEqual(o2.presidente.npc, true);
      assert.strictEqual(o2.promotions.length, 2);
      const me = await Svc.career(U(gov), { now: at(2048, 2, 2, 15) });
      assert.strictEqual(me.profile.granted_role.role, "governador");
      assert.ok(me.profile.titles.some((t) => t.role === "governador"));
      assert.ok(me.achievements.find((x) => x.code === "primeiro_mandato").earned);
      assert.strictEqual(me.mandates[0].season_id, SEASON);
      assert.ok(me.mandates[0].final);
      assert.ok(me.mandates[0].initial.populacao > 0);
      assert.strictEqual(me.selo, "SIMULAÇÃO");
      const ma = await Svc.career(U(a), { now: at(2048, 1, 20, 15) });
      assert.strictEqual(ma.eligibility.eligible, false);
      assert.strictEqual(ma.eligibility.reason, "responsabilizado");
    });

    await check("perfil privado: some do público, dos cargos e do card; o dono vê", async () => {
      const sh = await Svc.share(U(gov), { kind: "temporada", season: SEASON }, { now: at(2048, 2, 2, 15) });
      assert.strictEqual(sh.card.selo, "SIMULAÇÃO");
      assert.ok(sh.card.title.includes(SEASON));
      const again = await Svc.share(U(gov), { kind: "temporada", season: SEASON }, { now: at(2048, 2, 2, 16) });
      assert.strictEqual(again.idempotent, true);
      assert.strictEqual(again.card.token, sh.card.token);
      assert.strictEqual((await Svc.card(sh.card.token)).card.player.username, gov.username);
      assert.strictEqual((await Svc.setCareer(U(gov), { visibility: "privado" })).visibility, "privado");
      assert.strictEqual((await Svc.publicCareer(gov.username, null)).code, "perfil_privado");
      assert.strictEqual((await Svc.publicCareer(gov.username, U(gov))).level >= 1, true);
      assert.strictEqual((await Svc.card(sh.card.token)).statusCode, 404);
      assert.strictEqual((await Svc.offices({ season: NEXT })).governador.player.private, true);
      await Svc.setCareer(U(gov), { visibility: "publico" });
      const pub = await Svc.publicCareer(gov.username, null);
      assert.ok(pub.mandates.length >= 1);
      assert.strictEqual((await Svc.setCareer(U(gov), { visibility: "x" })).statusCode, 400);
      assert.strictEqual((await Svc.share(U(gov), { kind: "conquista", code: "veterano" })).code, "conquista_nao_obtida");
      assert.strictEqual((await Svc.share(U(gov), { kind: "temporada", season: SEASON, extra: 1 })).code, "campo_desconhecido");
    });

    console.log("━━━ 2ª temporada (fevereiro bissexto) ━━━");
    await check("a 2ª temporada soma XP, não repete conquista de conta e promove de novo (a volta a ser elegível)", async () => {
      const xa = (await xpRows(a)).reduce((t, r) => t + r.xp, 0);
      const na = await mkSession(a.id_user, cods[0], { seasonId: NEXT });
      await mkSession(b.id_user, cods[1], { seasonId: NEXT });
      for (let d = 2; d <= 29; d++) await Svc.tick({ now: at(2048, 2, d) });
      await Svc.tick({ now: at(2048, 3, 1) });
      const ra = await xpRows(a);
      assert.ok(ra.reduce((t, r) => t + r.xp, 0) > xa);
      assert.strictEqual(ra.filter((r) => r.code === "primeiro_mandato").length, 1);
      assert.strictEqual(ra.filter((r) => r.code === "mandato_concluido").length, 2);
      const p = (await db.query(`SELECT status, session_id::text AS sid FROM tb_pol_sim_promotion WHERE season_id = $1 AND category = 'governador'`, [NEXT])).rows[0];
      assert.strictEqual(p.status, "promovido");
      assert.strictEqual(p.sid, String(na)); // empate com b, id menor; a inelegibilidade era de 1 temporada
      const o = await Svc.offices({ season: THIRD });
      assert.strictEqual(o.governador.player.username, a.username);
    });

    console.log("━━━ 2027.1 ━━━");
    await check("2027.1: sem XP e sem promoção (ranking congelado mesmo assim)", async () => {
      assert.strictEqual((await xpRows(old)).length, 0);
      const pr = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_promotion WHERE season_id = $1`, [OLD])).rows[0].n;
      assert.strictEqual(pr, 0);
      const sn = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_ranking_snapshot WHERE season_id = $1`, [OLD])).rows[0].n;
      assert.strictEqual(sn, 1);
      const m = Svc.model();
      assert.ok(m.career && m.career.rules.not_counted.includes("login"));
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
  console.log(failed ? `\n${failed} falha(s)` : "\nTudo verde.");
  process.exit(failed ? 1 : 0);
})();
