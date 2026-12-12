// test/politics-sim-hospital.e2e.js — Simulador 3D, fatia A3: hospital piloto.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-hospital.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752/753 aqui, idempotentes).
// O que importa: /me/city (HUD + 15 prédios), /me/sector/saude (capacidade,
// demanda, ações em centavos), /me/preview sem gravar nada, sessão do 2027.1
// sem caixa (nulo, não zero) e isolamento entre jogadores.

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
  const now = new Date("2032-05-10T15:00:00Z"); // temporada isolada 2032-05 (dia 10 de 31 → mês 13)
  const cur = "2032-05";
  await db.query(
    `INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`,
    [cur, "2032-05-01T03:00:00Z", "2032-06-01T03:00:00Z"]
  );
  const cod = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio WHERE uf = 'MG' ORDER BY cod_municipio LIMIT 1`)).rows[0].cod_municipio;

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento)
       VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Sim ${tag}`, `simh_${tag}_${stamp}@e2e.test`, `simh_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  async function mkSession(idUser, version, over) {
    const model = Rules.modelFor(version);
    const snapshot = E.snapshotFromStatus(fakeStatus(over), model);
    const seed = E.seedFor(cur, cod);
    const state = E.initState(snapshot, seed, model);
    const decisions = E.validateDecisions({}, snapshot, state, model).decisions;
    await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0)`,
      [cur, idUser, cod, seed, version, snapshot, state, decisions]
    );
  }
  const stateOf = async (idUser) =>
    (await db.query(`SELECT state::text AS s, month FROM tb_pol_sim_session WHERE id_user = $1 AND season_id = $2`, [idUser, cur])).rows[0];

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const old = await mkUser("old");
    const none = await mkUser("none");
    await mkSession(a, "2027.2", { hospital: { internacoes: 20000 } });
    await mkSession(b, "2027.2", { hospital: true });
    await mkSession(old, "2027.1", undefined);

    console.log("━━━ cidade ━━━");
    await check("me/city: HUD no mês-alvo, caixa em centavos e os 15 prédios", async () => {
      const pre = await Svc.city({ id_user: a }, { now });
      assert.strictEqual(pre.hud.month, 0, "ler não anda o relógio (A5)");
      assert.strictEqual(pre.hud.pending_results, true);
      await Svc.tick({ now });
      const r = await Svc.city({ id_user: a }, { now });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.hud.pending_results, false);
      assert.strictEqual(r.hud.month, 13); // 9 dias × 48 ÷ 31
      assert.strictEqual(r.hud.monthsTotal, 48);
      assert.ok(Number.isSafeInteger(r.hud.treasury_cents));
      assert.strictEqual(r.hud.popularity, null);
      assert.strictEqual(r.buildings.length, 15);
      const h = r.buildings.find((x) => x.id === "hospital");
      assert.strictEqual(h.status, "saturado");
      assert.strictEqual(h.alerts[0].id, "saude.leitos_lotados");
      assert.strictEqual(r.session.model_version, "2027.2");
    });
    await check("2027.1: caixa nulo (sem ledger), nunca zero", async () => {
      const r = await Svc.city({ id_user: old }, { now });
      assert.strictEqual(r.hud.treasury_cents, null);
      assert.strictEqual(r.buildings.find((x) => x.id === "hospital").status, "sem_dados");
    });

    console.log("━━━ setor ━━━");
    await check("me/sector/saude: capacidade, demanda e ações em centavos", async () => {
      const r = await Svc.sector({ id_user: b }, "saude", { now });
      assert.ok(!r.error, r.error);
      assert.strictEqual(r.sector, "saude");
      assert.ok(r.capacity.beds > 0 && r.demand.occupancy > 0);
      assert.strictEqual(r.demand.admissions_origin, "oficial");
      assert.ok(r.actions.length >= 4 && r.actions.every((x) => Number.isSafeInteger(x.cost_recurring_cents)));
      assert.strictEqual(r.actions_available, true);
    });
    await check("setor desconhecido = 400; ainda fechado = 404", async () => {
      assert.strictEqual((await Svc.sector({ id_user: b }, "marte", { now })).statusCode, 400);
      const e = await Svc.sector({ id_user: b }, "imprensa", { now });
      assert.strictEqual(e.statusCode, 404);
      assert.strictEqual(e.code, "setor_em_breve");
      assert.strictEqual(e.opens_in, "A8");
    });
    await check("A6: os 10 setores de gestão e o Legislativo abrem; bairros reconciliam", async () => {
      for (const sec of ["educacao", "habitacao", "industria", "comercio", "administracao", "transporte", "seguranca", "saneamento", "rural"]) {
        const r = await Svc.sector({ id_user: b }, sec, { now });
        assert.ok(!r.error, `${sec}: ${r.error}`);
        assert.ok(r.actions.length >= 3, sec);
        assert.ok(r.budget && r.budget.envelope, sec);
        assert.ok(r.conservation && r.conservation.origin === "estimado", sec);
      }
      const h = await Svc.sector({ id_user: b }, "habitacao", { now });
      assert.strictEqual(h.neighborhoods.items.reduce((a, x) => a + x.pop, 0), h.neighborhoods.reconciliation.pop_total);
      const l = await Svc.sector({ id_user: b }, "legislativo", { now });
      assert.strictEqual(l.status, "funcional");
      const c = await Svc.city({ id_user: b }, { now });
      assert.deepStrictEqual(c.buildings.filter((x) => x.status === "em_breve").map((x) => x.id).sort(), ["fiscalizacao", "imprensa", "praca", "residencia"]);
    });

    console.log("━━━ prévia ━━━");
    await check("me/preview: projeta sem gravar (estado igual antes e depois)", async () => {
      await Svc.city({ id_user: b }, { now }); // relógio no mês-alvo
      const before = await stateOf(b);
      const p = await Svc.preview({ id_user: b }, { changes: { actions: ["ampliar_leitos", "abastecimento"] }, months: 24 }, { now });
      assert.ok(!p.error, p.error);
      assert.strictEqual(p.months, 24);
      assert.ok(p.treasury_after_cents < p.treasury_baseline_cents);
      assert.ok(p.deltas.find((d) => d.key === "sau.disponibilidade").delta > 0);
      const after = await stateOf(b);
      assert.strictEqual(after.s, before.s, "prévia não grava estado");
      const again = await Svc.preview({ id_user: b }, { changes: { actions: ["ampliar_leitos", "abastecimento"] }, months: 24 }, { now });
      assert.deepStrictEqual(again, p, "determinística");
    });
    await check("me/preview: entrada inválida = 400; horizonte limitado ao fim da temporada", async () => {
      assert.strictEqual((await Svc.preview({ id_user: b }, {}, { now })).statusCode, 400);
      assert.strictEqual((await Svc.preview({ id_user: b }, { changes: { shares: { lua: 1 } } }, { now })).statusCode, 400);
      assert.strictEqual((await Svc.preview({ id_user: b }, { changes: {}, months: 0 }, { now })).statusCode, 400);
      const p = await Svc.preview({ id_user: b }, { changes: {}, months: 48 }, { now });
      assert.strictEqual(p.month_to, 48);
    });
    await check("2027.1: ação aparece como violação, envelope projeta", async () => {
      const p = await Svc.preview({ id_user: old }, { changes: { actions: ["abastecimento"], shares: { saude: 26 } } }, { now });
      assert.ok(!p.error, p.error);
      assert.ok(p.violations.some((v) => v.code === "acao_indisponivel_no_modelo"));
      assert.strictEqual(p.treasury_after_cents, null);
    });

    console.log("━━━ isolamento ━━━");
    await check("quem não jogou: cidade vazia, setor e prévia 404", async () => {
      const c = await Svc.city({ id_user: none }, { now });
      assert.deepStrictEqual(c, { session: null, hud: null, buildings: [] });
      assert.strictEqual((await Svc.sector({ id_user: none }, "saude", { now })).statusCode, 404);
      assert.strictEqual((await Svc.preview({ id_user: none }, { changes: {} }, { now })).statusCode, 404);
    });
    await check("cada um lê só a própria cidade", async () => {
      const ra = await Svc.sector({ id_user: a }, "saude", { now });
      const rb = await Svc.sector({ id_user: b }, "saude", { now });
      assert.notStrictEqual(ra.demand.admissions_year, rb.demand.admissions_year);
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = $1`, [cur]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n✗ ${failed} falha(s)` : "\n✓ tudo certo");
  process.exit(failed ? 1 : 0);
})();
