// test/politics-sim-proposal-ui.e2e.js — Contrato RPG v1, fatia A6: proposta de lei para a interface.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-proposal-ui.e2e.js
//
// effects (projeção) + approval_chance + implementation_months + result.reason nas
// rotas de proposta; a chance confere com a votação da meia-noite; o evento do
// Legislativo em /me/world-events leva proposal_id e reason.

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
  const mig = path.join(__dirname, "../src/databases/migrations");
  for (const f of fs.readdirSync(mig).filter((x) => /^7(5[2-9]|6\d)_politica_sim/.test(x)).sort()) await db.query(fs.readFileSync(path.join(mig, f), "utf8"));
  const stamp = Date.now();
  const users = [];
  const cur = "2052-11";
  const day = (d, h = 15) => new Date(`2052-11-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00Z`);
  await db.query(
    `INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`,
    [cur, "2052-11-01T03:00:00Z", "2052-12-01T03:00:00Z"]
  );
  const cod = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio WHERE uf = 'MG' ORDER BY cod_municipio LIMIT 1`)).rows[0].cod_municipio;

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento)
       VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Sim ${tag}`, `simpu_${tag}_${stamp}@e2e.test`, `simpu_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  async function mkSession(idUser, version, cashCents) {
    const model = Rules.modelFor(version);
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true }), model);
    const seed = E.seedFor(cur, cod);
    const state = E.initState(snapshot, seed, model);
    if (cashCents != null) state.cashCents = cashCents;
    const decisions = E.validateDecisions({}, snapshot, state, model).decisions;
    await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0)`,
      [cur, idUser, cod, seed, version, snapshot, state, decisions]
    );
    return snapshot;
  }
  const U = (id) => ({ id_user: id });
  // A5: quem vota é o tique da meia-noite (01:00 de SP do dia d); ler não vota.
  const midnight = (d) => Svc.tick({ now: day(d, 4) });

  try {
    const a = await mkUser("a");
    const none = await mkUser("none");
    const snapA = await mkSession(a, "2027.2");
    const ProposalUi = require("../src/politics/simulator/proposalUi");

    console.log("━━━ A6: proposta para a interface ━━━");
    let pl; let piso; let ato;
    await check("PL gerado já vem com effects (projeção, tom), chance 0–1, prazo e result null", async () => {
      const r = await Svc.propose(U(a), { kind: "pl", sector: "saude", changes: { actions: ["contratar_medicos"] } }, { now: day(10) });
      assert.ok(!r.error, r.error);
      pl = r.proposal;
      assert.ok(Array.isArray(pl.effects) && pl.effects.length >= 2, JSON.stringify(pl.effects));
      assert.ok(pl.effects.every((x) => x.projecao === true && ["bom", "ruim"].includes(x.tone) && Number.isFinite(x.delta)));
      const nota = pl.effects.find((x) => x.metric === "nota");
      assert.ok(nota && nota.sector === "saude" && nota.delta > 0);
      assert.ok(pl.effects.some((x) => x.metric === "tesouro" && x.unit === "cents" && x.delta < 0));
      assert.ok(pl.effects_months >= 1 && pl.effects_months <= 12);
      assert.ok(pl.approval_chance >= 0.5 && pl.approval_chance <= 1, String(pl.approval_chance));
      assert.ok(Number.isInteger(pl.implementation_months) && pl.implementation_months >= 1);
      assert.strictEqual(pl.result, null);
      assert.strictEqual(pl.status, "generated"); // campos antigos intactos
      assert.match(pl.document.selo, /SIMULAÇÃO/);
    });
    await check("orçamento abaixo do piso: chance mínima antes de votar", async () => {
      const r = await Svc.propose(U(a), { kind: "orcamento", sector: "saude", changes: { shares: { saude: 5, obras: snapA.base.obras.share + snapA.base.saude.share - 5 } } }, { now: day(10) });
      assert.ok(!r.error, r.error);
      piso = r.proposal;
      assert.strictEqual(piso.approval_chance, ProposalUi.CHANCE_MIN);
    });
    await check("ato de rotina: autorizado na hora, chance null, result aprovada pela rota ato_rotina", async () => {
      const r = await Svc.propose(U(a), { kind: "ato", sector: "saude", changes: { actions: ["abastecimento"] } }, { now: day(10) });
      assert.ok(!r.error, r.error);
      ato = r.proposal;
      assert.strictEqual(ato.approval_chance, null);
      assert.strictEqual(ato.effects, null);
      assert.deepStrictEqual([ato.result.outcome, ato.result.route, ato.result.reason], ["aprovada", "ato_rotina", null]);
    });
    await check("protocolo das duas + lista: campos em todos os itens", async () => {
      assert.strictEqual((await Svc.proposalAction(U(a), pl.id, "submit", { now: day(10, 16) })).proposal.status, "submitted");
      const s2 = await Svc.proposalAction(U(a), piso.id, "submit", { now: day(10, 17) });
      assert.strictEqual(s2.proposal.approval_chance, ProposalUi.CHANCE_MIN);
      const l = await Svc.proposals(U(a), {}, { now: day(10, 23) });
      for (const x of l.items) for (const k of ["effects", "effects_months", "approval_chance", "implementation_months", "result"]) assert.ok(k in x, `${x.code} sem ${k}`);
      const p1 = l.items.find((x) => x.id === pl.id);
      assert.ok(p1.approval_chance >= 0.5, String(p1.approval_chance));
    });
    await check("meia-noite: a chance acertou; resultado com motivo resumido; votada não projeta", async () => {
      await midnight(11);
      const l = await Svc.proposals(U(a), {}, { now: day(11, 12) });
      const p1 = l.items.find((x) => x.id === pl.id);
      const p2 = l.items.find((x) => x.id === piso.id);
      assert.ok(["executing", "completed"].includes(p1.status), p1.status);
      assert.deepStrictEqual([p1.result.outcome, p1.result.reason, p1.result.route], ["aprovada", null, "camara"]);
      assert.ok(p1.result.voted_at);
      assert.strictEqual(p1.effects, null);
      assert.strictEqual(p1.approval_chance, null);
      assert.strictEqual(p2.status, "rejected");
      assert.deepStrictEqual([p2.result.outcome, p2.result.reason, p2.result.reason_key], ["rejeitada", "obrigatorias_comprometidas", "sim3dLeg_motivo_obrigatorias_comprometidas"]);
      assert.ok(p2.result.text_fallback && p2.result.detail);
    });
    await check("evento do modal: world-events traz proposal_id e reason da votação", async () => {
      const w = await Svc.worldEvents(U(a), { now: day(11, 12) });
      assert.ok(!w.error, w.error);
      const ok = w.events.find((e) => e.text_key === "sim3dEvt_proposta_aprovada");
      const no = w.events.find((e) => e.text_key === "sim3dEvt_proposta_rejeitada");
      assert.ok(ok && no, JSON.stringify(w.events.map((e) => e.text_key)));
      assert.deepStrictEqual([ok.params.proposal_id, ok.params.reason], [pl.id, null]);
      assert.deepStrictEqual([no.params.proposal_id, no.params.reason], [piso.id, "obrigatorias_comprometidas"]);
    });
    await check("sem inscrição: 404 na lista", async () => {
      assert.strictEqual((await Svc.proposals(U(none), {}, { now: day(11, 12) })).statusCode, 404);
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = $1`, [cur]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nTudo certo.");
  process.exit(failed ? 1 : 0);
})();
