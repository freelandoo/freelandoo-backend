// test/politics-sim-ethics.e2e.js — Simulador 3D, fatia A9: patrimônio virtual, ética e fiscalização.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-ethics.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752–758 aqui, idempotentes).
// Salário fictício na carteira pessoal (uma vez por mês, tique repetido não
// duplica); dilema aparece no calendário; recusar preserva a verba; comunicar
// sobe a confiança; aceitar = irregular congelado + prejuízo certo no caixa +
// registro na fiscalização; idempotência; compra cosmética não mexe na nota;
// no fim da temporada a auditoria sai e o registro sobrevive ao reset;
// 2027.1 sem ética.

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
    "756_politica_sim_market.sql", "757_politica_sim_population.sql", "758_politica_sim_ethics.sql"]) {
    await db.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
  }
  const stamp = Date.now();
  const users = [];
  const SEASON = "2047-07"; // 31 dias, no futuro distante (não cruza com as outras e2e)
  const NEXT = "2047-08";
  const OLD = "2047-06";    // temporada do 2027.1 (sem ética)
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  for (const [id, v] of [[SEASON, "2027.2"], [NEXT, "2027.2"], [OLD, "2027.1"]]) {
    await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [id, startOf(id), endOf(id), v]);
  }
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 10`)).rows.map((r) => r.cod_municipio);
  const day = (d, h = 15, min = 0) => new Date(Date.UTC(2047, 6, d, h, min)); // julho/2047; 03:00 UTC = meia-noite de SP
  const dayOld = (d, h = 15) => new Date(Date.UTC(2047, 5, d, h));

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Eti ${tag}`, `sime_${tag}_${stamp}@e2e.test`, `sime_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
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
  const U = (id) => ({ id_user: id });
  const stateOf = async (id) => (await db.query(`SELECT state, score::float8 AS score FROM tb_pol_sim_session WHERE id = $1`, [id])).rows[0];

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const c = await mkUser("c");
    const old = await mkUser("old");
    const sa = await mkSession(a, cods[0]);
    const sb = await mkSession(b, cods[1]);
    const sc = await mkSession(c, cods[2]);
    await mkSession(old, cods[3], { seasonId: OLD, version: "2027.1" });
    const firstMonth = Math.min(...require("../src/politics/simulator/ethics").schedule(4242, 48, Rules.modelFor("2027.2").ETHICS).map((x) => x.month));

    console.log("━━━ salário e calendário ━━━");
    let dA = null;
    let D = 2;
    await check("salário fictício entra uma vez por mês; tique repetido não duplica", async () => {
      // anda dia a dia até o primeiro dilema do calendário (mesma semente nas três sessões)
      for (D = 2; D <= 12; D++) {
        await Svc.tick({ now: day(D, 3, 5) });
        await Svc.tick({ now: day(D, 3, 6) }); // repetido
        if ((await stateOf(sa)).state.month >= firstMonth) break;
      }
      const st = await stateOf(sa);
      const w = await Svc.wallet(U(a), { now: day(D, 12) });
      assert.strictEqual(w.selo, "SIMULAÇÃO");
      assert.strictEqual(w.balances.legitimo_cents, st.state.month * Rules.modelFor("2027.2").ETHICS.salaryCents);
      assert.strictEqual(w.balances.irregular_cents, 0);
      assert.ok(w.entries.every((e) => e.kind === "salario" && e.class === "legitimo"));
    });
    await check("o dilema do calendário aparece aberto, com chance e prazo transparentes", async () => {
      const st = await stateOf(sa);
      assert.ok(st.state.month >= firstMonth + 0, `mês ${st.state.month} < ${firstMonth}`);
      const r = await Svc.dilemmas(U(a), {}, { now: day(D, 12) });
      assert.strictEqual(r.ethics_available, true);
      const open = r.items.filter((x) => x.status === "aberto" || x.status === "expirado");
      assert.ok(open.length >= 1, JSON.stringify(r.items.map((x) => [x.month, x.status])));
      dA = r.items.find((x) => x.status === "aberto");
      assert.ok(dA, "nenhum aberto (prazo vencido antes do teste)");
      assert.strictEqual(dA.offer.public_cost_cents, 3 * dA.offer.benefit_cents);
      assert.ok(dA.offer.detection.probability > 0 && dA.offer.detection.probability < 1);
      assert.strictEqual(JSON.stringify(dA).includes("detected"), false);
      assert.strictEqual((await Svc.dilemmas(U(a), { status: "x" }, { now: day(D, 12) })).statusCode, 400);
      const one = await Svc.dilemma(U(a), dA.id, { now: day(D, 12) });
      assert.strictEqual(one.dilemma.id, dA.id);
      assert.strictEqual((await Svc.dilemma(U(b), dA.id, { now: day(D, 12) })).statusCode, 404); // de outro jogador
      const city = await Svc.city(U(a), { now: day(D, 12) });
      assert.ok(city.hud.open_dilemmas >= 1);
      assert.ok(city.hud.wealth_cents > 0);
    });

    console.log("━━━ escolhas ━━━");
    await check("validação: escolha e campo desconhecidos = 400", async () => {
      assert.strictEqual((await Svc.answerDilemma(U(a), dA.id, { choice: "talvez" }, { now: day(D, 13) })).statusCode, 400);
      assert.strictEqual((await Svc.answerDilemma(U(a), dA.id, { choice: "aceitar", valor: 1 }, { now: day(D, 13) })).statusCode, 400);
    });
    let cashBefore = null;
    await check("aceitar: irregular congelado, registro em apuração, dano na conservação; repetir = idempotente", async () => {
      const before = await stateOf(sa);
      cashBefore = before.state.cashCents;
      const r = await Svc.answerDilemma(U(a), dA.id, { choice: "aceitar", client_key: "k1" }, { now: day(D, 13) });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.dilemma.status, "aceito");
      const again = await Svc.answerDilemma(U(a), dA.id, { choice: "aceitar", client_key: "k1" }, { now: day(D, 13, 1) });
      assert.strictEqual(again.idempotent, true);
      const other = await Svc.answerDilemma(U(a), dA.id, { choice: "recusar" }, { now: day(D, 13, 2) });
      assert.strictEqual(other.statusCode, 409);
      const w = await Svc.wallet(U(a), { now: day(D, 13) });
      assert.strictEqual(w.balances.irregular_cents, dA.offer.benefit_cents);
      assert.strictEqual(w.balances.irregular_frozen, true);
      const acc = await Svc.accountability(U(a), { now: day(D, 13) });
      assert.strictEqual(acc.items.length, 1);
      assert.strictEqual(acc.items[0].status, "em_apuracao");
      assert.strictEqual(JSON.stringify(acc).includes("detected"), false);
      const after = await stateOf(sa);
      assert.ok(after.state.conservation[dA.building] < before.state.conservation[dA.building]);
      assert.deepStrictEqual(after.state.ethics.due, [{ key: `dilema:${dA.id}`, cents: dA.offer.public_cost_cents }]);
      const f = await Svc.sector(U(a), "fiscalizacao", { now: day(D, 13) });
      assert.strictEqual(f.status, "atencao");
      assert.ok(f.rules && f.accountability.items.length === 1);
    });
    await check("o prejuízo sai do caixa da cidade uma vez só no tique seguinte (ledger etica.prejuizo)", async () => {
      await Svc.tick({ now: day(D + 1, 3, 5) });
      await Svc.tick({ now: day(D + 1, 3, 6) });
      const st = await stateOf(sa);
      assert.strictEqual(st.state.ledgerTotals["etica.prejuizo"], dA.offer.public_cost_cents);
      assert.deepStrictEqual(st.state.ethics.due, []);
      assert.ok(cashBefore != null);
    });
    await check("recusar e comunicar: nenhuma verba sai; comunicar gera elogio que sobe a confiança uma vez", async () => {
      const rb = (await Svc.dilemmas(U(b), { status: "aberto" }, { now: day(D + 1, 12) })).items[0];
      const rc = (await Svc.dilemmas(U(c), { status: "aberto" }, { now: day(D + 1, 12) })).items[0];
      assert.ok(rb && rc, "sem dilema aberto para b/c");
      const r1 = await Svc.answerDilemma(U(b), rb.id, { choice: "comunicar" }, { now: day(D + 1, 13) });
      assert.strictEqual(r1.dilemma.status, "comunicado");
      const r2 = await Svc.answerDilemma(U(c), rc.id, { choice: "recusar" }, { now: day(D + 1, 13) });
      assert.strictEqual(r2.dilemma.status, "recusado");
      const ev = await db.query(`SELECT effects FROM tb_pol_sim_event WHERE session_id = $1 AND dedup_key = $2`, [sb, `dilema:${rb.id}:comunicado`]);
      assert.strictEqual(ev.rows.length, 1);
      assert.ok(ev.rows[0].effects.trust > 0);
      await Svc.answerDilemma(U(b), rb.id, { choice: "comunicar" }, { now: day(D + 1, 14) });
      assert.strictEqual((await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_event WHERE session_id = $1 AND dedup_key LIKE 'dilema:%'`, [sb])).rows[0].n, 1);
      await Svc.tick({ now: day(D + 2, 3, 5) });
      for (const sid of [sb, sc]) assert.strictEqual((await stateOf(sid)).state.ledgerTotals["etica.prejuizo"], undefined);
      for (const u of [b, c]) {
        const w = await Svc.wallet(U(u), { now: day(D + 2, 12) });
        assert.strictEqual(w.balances.irregular_cents, 0);
      }
    });

    console.log("━━━ patrimônio cosmético ━━━");
    await check("compra cosmética: só com saldo legítimo, idempotente, não mexe na nota", async () => {
      assert.strictEqual((await Svc.purchase(U(a), { item: "castelo" }, { now: day(D + 2, 12) })).statusCode, 400);
      assert.strictEqual((await Svc.purchase(U(a), { item: "jardim", preco: 1 }, { now: day(D + 2, 12) })).statusCode, 400);
      const before = await stateOf(sa);
      const w0 = await Svc.wallet(U(a), { now: day(D + 2, 12) });
      const r = await Svc.purchase(U(a), { item: "jardim" }, { now: day(D + 2, 12) });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.balance_cents, w0.balances.legitimo_cents - 4_000_000);
      assert.strictEqual((await Svc.purchase(U(a), { item: "jardim" }, { now: day(D + 2, 12) })).idempotent, true);
      const big = await Svc.purchase(U(c), { item: "observatorio" }, { now: day(D + 2, 12) });
      assert.strictEqual(big.statusCode, 409);
      assert.strictEqual(big.code, "saldo_insuficiente");
      const after = await stateOf(sa);
      assert.strictEqual(after.score, before.score);
      const w = await Svc.wallet(U(a), { now: day(D + 2, 12) });
      assert.strictEqual(w.balances.irregular_cents, dA.offer.benefit_cents); // irregular não paga compra
      assert.strictEqual(w.cosmetics.find((x) => x.key === "jardim").owned, true);
      const p = await Svc.sector(U(a), "patrimonio", { now: day(D + 2, 12) });
      assert.strictEqual(p.wallet.residence.owned, 1);
      assert.strictEqual(p.status, "funcional");
    });

    console.log("━━━ fim da temporada e reset ━━━");
    await check("no fim, a auditoria sai (responsabilizado ou não apurado) e nada fica aberto", async () => {
      for (let d = D + 3; d <= 31; d++) await Svc.tick({ now: day(d, 3, 5) });
      await Svc.tick({ now: new Date(Date.UTC(2047, 7, 1, 3, 5)) });
      await Svc.result(U(a), { season: SEASON }, { now: new Date(Date.UTC(2047, 7, 1, 12)) });
      const row = (await db.query(`SELECT status, detected, sanctions FROM tb_pol_sim_accountability WHERE session_id = $1`, [sa])).rows[0];
      assert.notStrictEqual(row.status, "em_apuracao");
      assert.strictEqual(row.status, row.detected ? "responsabilizado" : "nao_apurado");
      const open = await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_dilemma WHERE session_id = ANY($1::bigint[]) AND status = 'aberto'`, [[sa, sb, sc]]);
      assert.strictEqual(open.rows[0].n, 0);
      const w = await Svc.wallet(U(a), { now: new Date(Date.UTC(2047, 7, 2, 12)) });
      if (row.detected) {
        assert.strictEqual(w.balances.irregular_cents, 0);
        assert.strictEqual(row.sanctions.fine_cents, Math.round(dA.offer.benefit_cents * 0.5));
        assert.strictEqual(row.sanctions.ineligible_seasons, 1);
        const ev = await db.query(`SELECT kind FROM tb_pol_sim_event WHERE session_id = $1 AND dedup_key LIKE 'fiscalizacao:%'`, [sa]);
        assert.strictEqual(ev.rows[0].kind, "crise");
      } else {
        assert.strictEqual(w.balances.irregular_cents, dA.offer.benefit_cents); // congelado, nunca vira legítimo
      }
    });
    await check("reset: a nova temporada não apaga carteira nem responsabilização", async () => {
      const now = new Date(Date.UTC(2047, 7, 3, 12));
      await mkSession(a, cods[0], { seasonId: NEXT, seed: 99 });
      const acc = await Svc.accountability(U(a), { now });
      assert.strictEqual(acc.items.length, 1);
      assert.strictEqual(acc.items[0].season_id, SEASON);
      const w = await Svc.wallet(U(a), { now });
      assert.ok(w.balances.legitimo_cents > 0);
      assert.strictEqual(w.cosmetics.find((x) => x.key === "jardim").owned, true);
      const city = await Svc.city(U(a), { now });
      assert.strictEqual(city.hud.wealth_cents, w.balances.legitimo_cents);
    });

    console.log("━━━ 2027.1 ━━━");
    await check("2027.1: sem ética (dilemas indisponíveis, residência/fiscalização sem_dados)", async () => {
      const r = await Svc.dilemmas(U(old), {}, { now: dayOld(10) });
      assert.strictEqual(r.ethics_available, false);
      const ans = await Svc.answerDilemma(U(old), "1", { choice: "recusar" }, { now: dayOld(10) });
      assert.strictEqual(ans.code, "etica_indisponivel_no_modelo");
      const city = await Svc.city(U(old), { now: dayOld(10) });
      assert.strictEqual(city.buildings.find((x) => x.id === "fiscalizacao").status, "sem_dados");
      assert.strictEqual(city.buildings.find((x) => x.id === "residencia").status, "sem_dados");
      assert.strictEqual(city.hud.wealth_cents, null);
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_tick_run WHERE season_id = ANY($1::varchar[])`, [[SEASON, NEXT, OLD]]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_market_project WHERE season_id = ANY($1::varchar[])`, [[SEASON, NEXT, OLD]]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = ANY($1::varchar[])`, [[SEASON, NEXT, OLD]]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nTudo verde.");
  process.exit(failed ? 1 : 0);
})();
