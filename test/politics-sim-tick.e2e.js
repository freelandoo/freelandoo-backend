// test/politics-sim-tick.e2e.js — Simulador 3D, fatia A5: tique da meia-noite.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-tick.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752–755 aqui, idempotentes).
// Ler não anda o jogo (pending_results); o tique publica; replay não refaz;
// duas instâncias não duplicam; lease vencido é retomado; falha no meio do
// lote não publica e a próxima passada recupera; protocolo depois do corte
// vota no dia seguinte; modo laboratório fecha a temporada em exatamente 48
// meses com fevereiro normal, bissexto e mês de 31 dias; prazo de 02:00.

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
  const Rules = require("../src/politics/simulator/rules");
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
  // Temporadas de teste no futuro distante (não cruzam com as reais nem com as das outras e2e).
  const seasons = { cur: "2041-07", feb: "2042-02", leap: "2044-02", jul: "2045-07" };
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  for (const id of Object.values(seasons)) {
    await db.query(
      `INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`,
      [id, startOf(id), endOf(id)]
    );
  }
  const cod = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio WHERE uf = 'MG' ORDER BY cod_municipio LIMIT 1`)).rows[0].cod_municipio;
  // dia d de julho/2041 às h UTC (03:00 UTC = meia-noite de SP)
  const day = (d, h = 15, min = 0) => new Date(Date.UTC(2041, 6, d, h, min));

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento)
       VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Sim ${tag}`, `simt_${tag}_${stamp}@e2e.test`, `simt_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  async function mkSession(idUser, seasonId, version = "2027.2") {
    const model = Rules.modelFor(version);
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true }), model);
    const seed = E.seedFor(seasonId, cod);
    const state = E.initState(snapshot, seed, model);
    const decisions = E.validateDecisions({}, snapshot, state, model).decisions;
    const r = await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0) RETURNING id`,
      [seasonId, idUser, cod, seed, version, snapshot, state, decisions]
    );
    return r.rows[0].id;
  }
  const row = async (idUser, seasonId = seasons.cur) =>
    (await db.query(`SELECT id, month, audit_hash, last_tick_date::text AS last_tick_date, last_tick FROM tb_pol_sim_session WHERE id_user = $1 AND season_id = $2`, [idUser, seasonId])).rows[0];
  const run = async (seasonId, date) =>
    (await db.query(`SELECT * FROM tb_pol_sim_tick_run WHERE season_id = $1 AND tick_date = $2`, [seasonId, date])).rows[0];
  const proposal = async (id) => (await db.query(`SELECT status, trail FROM tb_pol_sim_proposal WHERE id = $1`, [id])).rows[0];
  const U = (id) => ({ id_user: id });

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const c = await mkUser("c");
    await mkSession(a, seasons.cur);
    await mkSession(b, seasons.cur);
    const idC = await mkSession(c, seasons.cur);

    console.log("━━━ resultados pendentes e publicação ━━━");
    await check("antes do tique: ler não anda nada, pending_results=true e lote 'aguardando'", async () => {
      const r = await Svc.city(U(a), { now: day(10, 3, 30) });
      assert.strictEqual(r.hud.month, 0);
      assert.strictEqual(r.hud.pending_results, true);
      assert.strictEqual(r.last_tick, null);
      assert.strictEqual((await row(a)).month, 0, "leitura não grava");
      const st = await Svc.tickStatus({ now: day(10, 3, 30) });
      assert.strictEqual(st.status, "aguardando");
      assert.strictEqual(st.date, "2041-07-10");
      assert.strictEqual(st.deadline_at, "2041-07-10T05:00:00.000Z"); // 02:00 de SP
      assert.strictEqual(st.late, false);
    });
    let pl;
    await check("tique da meia-noite: avança, publica o lote e grava o resumo do dia", async () => {
      const out = await Svc.tick({ now: day(10, 3, 5) });
      assert.ok(out.published, JSON.stringify(out));
      const st = await Svc.tickStatus({ now: day(10, 4) });
      assert.strictEqual(st.status, "publicado");
      assert.strictEqual(st.phase, "publicado");
      const r = await Svc.city(U(a), { now: day(10, 4) });
      assert.strictEqual(r.hud.pending_results, false);
      assert.strictEqual(r.hud.month, 13); // floor(9 × 48 / 31)
      assert.strictEqual(r.last_tick.date, "2041-07-10");
      assert.strictEqual(r.last_tick.from_month, 0);
      assert.strictEqual(r.last_tick.to_month, 13);
      assert.ok(Array.isArray(r.last_tick.alerts));
      assert.ok(Array.isArray(r.last_tick.resolved)); // A6
      const m = await Svc.me(U(a), { now: day(10, 4) });
      assert.strictEqual(m.session.pending_results, false);
      assert.strictEqual(m.session.last_tick.to_month, 13);
    });
    await check("replay: o mesmo tique de novo não refaz nada (mês, selo e resumo iguais)", async () => {
      const before = await row(a);
      const out = await Svc.tick({ now: day(10, 3, 15) });
      assert.strictEqual(out.advanced + out.closed + out.voted, 0, JSON.stringify(out));
      const after = await row(a);
      assert.deepStrictEqual([after.month, after.audit_hash, after.last_tick.at], [before.month, before.audit_hash, before.last_tick.at]);
    });

    console.log("━━━ protocolo × corte ━━━");
    await check("protocolado antes da meia-noite vota no tique; depois do corte, só no dia seguinte", async () => {
      pl = (await Svc.propose(U(a), { kind: "pl", sector: "saude", changes: { actions: ["contratar_medicos"] } }, { now: day(10, 20) })).proposal;
      await Svc.proposalAction(U(a), pl.id, "submit", { now: day(10, 20) });
      const late = (await Svc.propose(U(b), { kind: "pl", sector: "saude", changes: { actions: ["ampliar_leitos"] } }, { now: day(11, 3, 30) })).proposal;
      await Svc.proposalAction(U(b), late.id, "submit", { now: day(11, 3, 30) }); // 00:30 do dia 11 em SP
      assert.strictEqual((await Svc.city(U(a), { now: day(11, 3, 1) })).hud.pending_results, true);
      await Svc.tick({ now: day(11, 3, 40) });
      assert.ok(["executing", "completed"].includes((await proposal(pl.id)).status));
      assert.strictEqual((await proposal(late.id)).status, "submitted", "protocolo do dia 11 espera o dia 12");
      const t = (await row(a)).last_tick;
      assert.deepStrictEqual(t.voted.map((v) => [v.id, v.result]), [[pl.id, "approved"]]);
      await Svc.tick({ now: day(12, 3, 5) });
      assert.ok(["executing", "completed", "rejected", "amended"].includes((await proposal(late.id)).status));
      assert.strictEqual((await proposal(pl.id)).trail.filter((x) => x.to === "approved").length, 1);
    });

    console.log("━━━ concorrência, lease e falha ━━━");
    await check("duas instâncias no mesmo instante: uma processa, nada duplica", async () => {
      const p = (await Svc.propose(U(a), { kind: "pl", sector: "saude", changes: { actions: ["ampliar_leitos"] } }, { now: day(12, 20) })).proposal;
      await Svc.proposalAction(U(a), p.id, "submit", { now: day(12, 20) });
      const [x, y] = await Promise.all([
        Svc.tick({ now: day(13, 3, 5), owner: "i1" }),
        Svc.tick({ now: day(13, 3, 5), owner: "i2" }),
      ]);
      // ou uma encontra o lease ocupado, ou chega depois e não acha nada devido
      assert.strictEqual(x.voted + y.voted, 1, JSON.stringify([x, y]));
      assert.strictEqual(x.advanced + y.advanced, 3, JSON.stringify([x, y]));
      const r = await proposal(p.id);
      assert.strictEqual(r.trail.filter((t) => t.to === "frozen").length, 1);
      assert.strictEqual((await row(a)).month, Math.floor(12 * 48 / 31));
      assert.strictEqual((await run(seasons.cur, "2041-07-13")).status, "done");
    });
    await check("lease de outra instância: espera; vencido, retoma e publica", async () => {
      await db.query(`INSERT INTO tb_pol_sim_tick_run (season_id, tick_date, lease_owner, lease_until) VALUES ($1,'2041-07-14','morta', NOW() + interval '1 hour')`, [seasons.cur]);
      const busy = await Svc.tick({ now: day(14, 3, 5), owner: "viva" });
      assert.strictEqual(busy.busy, true);
      assert.strictEqual((await row(a)).month, Math.floor(12 * 48 / 31), "ninguém andou");
      await db.query(`UPDATE tb_pol_sim_tick_run SET lease_until = NOW() - interval '1 second' WHERE season_id = $1 AND tick_date = '2041-07-14'`, [seasons.cur]);
      const ok = await Svc.tick({ now: day(14, 3, 6), owner: "viva" });
      assert.ok(ok.published, JSON.stringify(ok));
      assert.strictEqual((await row(a)).month, Math.floor(13 * 48 / 31));
      assert.strictEqual((await run(seasons.cur, "2041-07-14")).attempts, 1);
    });
    await check("falha no meio do lote: os outros andam, o lote NÃO publica; a próxima passada recupera sem duplicar", async () => {
      const saved = (await db.query(`SELECT state FROM tb_pol_sim_session WHERE id = $1`, [idC])).rows[0].state;
      await db.query(`UPDATE tb_pol_sim_session SET state = jsonb_set(state, '{values}', 'null'::jsonb) WHERE id = $1`, [idC]);
      const out = await Svc.tick({ now: day(15, 3, 5) });
      assert.strictEqual(out.failed, 1, JSON.stringify(out));
      assert.strictEqual(out.published, false);
      const target = Math.floor(14 * 48 / 31);
      assert.strictEqual((await row(a)).month, target);
      assert.strictEqual((await run(seasons.cur, "2041-07-15")).status, "running");
      assert.strictEqual((await Svc.tickStatus({ now: day(15, 6) })).late, true, "passou das 02:00 sem publicar");
      assert.strictEqual((await Svc.city(U(c), { now: day(15, 6) })).hud.pending_results, true, "não inventa resultado");
      await db.query(`UPDATE tb_pol_sim_session SET state = $2 WHERE id = $1`, [idC, saved]);
      const hashA = (await row(a)).audit_hash;
      const again = await Svc.tick({ now: day(15, 3, 15) });
      assert.ok(again.published, JSON.stringify(again));
      assert.strictEqual(again.advanced, 1, "só a sessão que falhou anda");
      assert.strictEqual((await row(a)).audit_hash, hashA);
      assert.strictEqual((await row(c)).month, target);
    });
    await check("escrever alcança o dia antes (sem esperar o tique) e não duplica depois", async () => {
      const before = (await row(b)).month;
      const r = await Svc.decide(U(b), {}, { now: day(16, 12) });
      assert.ok(!r.error, r.error);
      const m = (await row(b)).month;
      assert.ok(m > before);
      await Svc.tick({ now: day(16, 12, 5) });
      assert.strictEqual((await row(b)).month, m);
    });

    console.log("━━━ laboratório: temporada inteira ━━━");
    await check("laboratório desligado sem POLITICS_SIM_LAB=1", async () => {
      delete process.env.POLITICS_SIM_LAB;
      assert.strictEqual((await Svc.lab({ from: startOf(seasons.feb), days: 1 })).statusCode, 403);
    });
    process.env.POLITICS_SIM_LAB = "1";
    for (const [label, id, D] of [["fevereiro normal (28)", seasons.feb, 28], ["fevereiro bissexto (29)", seasons.leap, 29], ["mês de 31", seasons.jul, 31]]) {
      await check(`${label}: 1 ou 2 meses por dia e fecha em exatamente 48, com o último dia`, async () => {
        const u = await mkUser(`lab${D}`);
        await mkSession(u, id);
        const months = [];
        for (let k = 0; k < D; k++) {
          await Svc.lab({ from: new Date(startOf(id).getTime() + k * 86400_000), days: 1 });
          months.push((await row(u, id)).month);
        }
        assert.strictEqual(months[0], 0, "dia 1: nada jogado ainda");
        for (let k = 1; k < D; k++) assert.ok([1, 2].includes(months[k] - months[k - 1]), `dia ${k + 1}: ${months[k - 1]} → ${months[k]}`);
        assert.ok(months[D - 1] < 48, "o fechamento é da virada");
        await Svc.lab({ from: endOf(id), days: 1 }); // virada: fecha a encerrada antes da nova
        const fin = await row(u, id);
        assert.strictEqual(fin.month, 48);
        assert.strictEqual(fin.last_tick.closed, true);
        await Svc.lab({ from: endOf(id), days: 1 });
        assert.strictEqual((await row(u, id)).audit_hash, fin.audit_hash, "fechar duas vezes não muda nada");
      });
    }
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = ANY($1::varchar[]) OR id >= '2041-01'`, [Object.values(seasons)]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nTudo certo.");
  process.exit(failed ? 1 : 0);
})();
