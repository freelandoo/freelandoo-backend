// test/politics-sim-legislative.e2e.js — Simulador 3D, fatia A4: Legislativo.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-legislative.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752–754 aqui, idempotentes).
// Ciclo: saúde → PL com documento → protocolo → voto na meia-noite → execução;
// piso rejeitado; duas propostas na mesma verba; emenda só com aceite; ato na
// hora; PUT /me/decisions fechado no 2027.2; idempotência por client_key;
// replay (o 2º tique não vota de novo) e isolamento entre jogadores.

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
  const cur = "2032-07";
  const day = (d, h = 15) => new Date(`2032-07-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00Z`);
  await db.query(
    `INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`,
    [cur, "2032-07-01T03:00:00Z", "2032-08-01T03:00:00Z"]
  );
  const cod = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio WHERE uf = 'MG' ORDER BY cod_municipio LIMIT 1`)).rows[0].cod_municipio;

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento)
       VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Sim ${tag}`, `siml_${tag}_${stamp}@e2e.test`, `siml_${tag}_${stamp}`]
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
  const decisionsOf = async (idUser) =>
    (await db.query(`SELECT decisions FROM tb_pol_sim_session WHERE id_user = $1 AND season_id = $2`, [idUser, cur])).rows[0].decisions;
  const U = (id) => ({ id_user: id });
  // A5: quem vota é o tique da meia-noite (01:00 de SP do dia d); ler não vota.
  const midnight = (d) => Svc.tick({ now: day(d, 4) });

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const c = await mkUser("c");
    const old = await mkUser("old");
    const snapA = await mkSession(a, "2027.2");
    await mkSession(b, "2027.2");
    await mkSession(c, "2027.2");
    await mkSession(old, "2027.1");

    console.log("━━━ ciclo completo ━━━");
    let pl;
    await check("saúde → PL gerado com documento numerado (SIMULAÇÃO, hash) e sem efeito antes do voto", async () => {
      const r = await Svc.propose(U(a), { kind: "pl", sector: "saude", changes: { actions: ["contratar_medicos"] }, client_key: "k1" }, { now: day(10) });
      assert.ok(!r.error, r.error);
      pl = r.proposal;
      assert.strictEqual(pl.status, "generated");
      assert.strictEqual(pl.code, `PL nº 1/${cur}`);
      assert.match(pl.document.selo, /SIMULAÇÃO/);
      assert.match(pl.document_hash, /^[0-9a-f]{64}$/);
      assert.strictEqual(pl.cost_initial_cents, 1 * snapA.pop * 100);
      assert.deepStrictEqual((await decisionsOf(a)).actions || [], []);
    });
    await check("client_key repetida devolve a mesma proposta (idempotência)", async () => {
      const r = await Svc.propose(U(a), { kind: "pl", sector: "saude", changes: { actions: ["ampliar_leitos"] }, client_key: "k1" }, { now: day(10) });
      assert.strictEqual(r.idempotent, true);
      assert.strictEqual(r.proposal.id, pl.id);
    });
    await check("protocolo: submitted; não vota no mesmo dia", async () => {
      const r = await Svc.proposalAction(U(a), pl.id, "submit", { now: day(10) });
      assert.strictEqual(r.proposal.status, "submitted");
      const l = await Svc.proposals(U(a), {}, { now: day(10, 23) });
      assert.strictEqual(l.items.find((x) => x.id === pl.id).status, "submitted");
      assert.strictEqual(l.reserve.provisional_cents, pl.cost_initial_cents);
      assert.strictEqual((await Svc.proposalAction(U(a), pl.id, "submit", { now: day(10) })).statusCode, 409);
    });
    await check("meia-noite: frozen → validating → approved → executing, decisão aplicada, parecer estruturado", async () => {
      const before = (await Svc.proposals(U(a), {}, { now: day(11, 3) })).items.find((x) => x.id === pl.id);
      assert.strictEqual(before.status, "submitted", "ler antes do tique não vota");
      await midnight(11);
      const l = await Svc.proposals(U(a), {}, { now: day(11) });
      const p = l.items.find((x) => x.id === pl.id);
      assert.ok(["executing", "completed"].includes(p.status), JSON.stringify(p.opinion && p.opinion.reasons));
      // contratar médicos implanta em 1 mês: no mesmo dia já conclui
      assert.deepStrictEqual(p.trail.map((t) => t.to).slice(0, 6), ["generated", "submitted", "frozen", "validating", "approved", "executing"]);
      assert.ok(p.opinion.gates.every((g) => g.ok) && p.opinion.score.components.length === 4);
      assert.ok(p.executed_month > 0);
      assert.deepStrictEqual((await decisionsOf(a)).actions, ["contratar_medicos"]);
    });
    await check("replay: novo tique não vota de novo (trilha e parecer iguais)", async () => {
      await midnight(11);
      const x = (await Svc.proposals(U(a), {}, { now: day(11, 20) })).items.find((i) => i.id === pl.id);
      await midnight(12);
      const y = (await Svc.proposals(U(a), {}, { now: day(12) })).items.find((i) => i.id === pl.id);
      assert.strictEqual(x.opinion.hash, y.opinion.hash);
      assert.ok(["executing", "completed"].includes(y.status));
      assert.strictEqual(y.trail.filter((t) => t.to === "approved").length, 1);
    });
    await check("depois do congelamento não retira", async () => {
      const r = await Svc.proposalAction(U(a), pl.id, "withdraw", { now: day(12) });
      assert.strictEqual(r.statusCode, 409);
    });

    console.log("━━━ portões e verba ━━━");
    await check("orçamento abaixo do piso de saúde: rejeitado com parecer", async () => {
      const r = await Svc.propose(U(c), { kind: "orcamento", sector: "saude", changes: { shares: { saude: 5 } } }, { now: day(10) });
      assert.ok(!r.error, r.error);
      await Svc.proposalAction(U(c), r.proposal.id, "submit", { now: day(10) });
      await midnight(11);
      const p = (await Svc.proposals(U(c), { status: "rejected" }, { now: day(11) })).items.find((x) => x.id === r.proposal.id);
      assert.ok(p, "rejeitada");
      assert.ok(p.opinion.gates.some((g) => g.code === "piso_saude" && !g.ok));
      assert.ok(p.opinion.reasons.length > 0);
    });
    await check("duas propostas na mesma verba: só a primeira passa (sem dupla contagem)", async () => {
      await midnight(10); // tique leva b ao mês-alvo; o caixa é fixado depois
      await db.query(`UPDATE tb_pol_sim_session SET state = jsonb_set(state, '{cashCents}', '-600000000'::jsonb) WHERE id_user = $1 AND season_id = $2`, [b, cur]);
      assert.strictEqual((await Svc.proposals(U(b), {}, { now: day(10) })).reserve.available_cents, 900_000_000);
      const p1 = (await Svc.propose(U(b), { kind: "pl", sector: "saude", changes: { actions: ["ampliar_leitos"] } }, { now: day(10) })).proposal;
      const p2 = (await Svc.propose(U(b), { kind: "pl", sector: "educacao", changes: { programs: ["creche_mutirao"] } }, { now: day(10) })).proposal;
      await Svc.proposalAction(U(b), p1.id, "submit", { now: day(10, 16) });
      await Svc.proposalAction(U(b), p2.id, "submit", { now: day(10, 17) });
      await midnight(11);
      const items = (await Svc.proposals(U(b), {}, { now: day(11) })).items;
      assert.strictEqual(items.find((x) => x.id === p1.id).status, "executing", JSON.stringify(items.find((x) => x.id === p1.id).opinion.reasons));
      const r2 = items.find((x) => x.id === p2.id);
      assert.strictEqual(r2.status, "rejected");
      assert.ok(r2.opinion.gates.some((g) => g.code === "caixa" && !g.ok));
    });
    await check("rascunho repetido do mesmo tipo/setor substitui o anterior", async () => {
      const r1 = (await Svc.propose(U(c), { kind: "pl", sector: "saude", changes: { actions: ["contratar_medicos"] } }, { now: day(12) })).proposal;
      const r2 = (await Svc.propose(U(c), { kind: "pl", sector: "saude", changes: { actions: ["ampliar_leitos"] } }, { now: day(12) })).proposal;
      const items = (await Svc.proposals(U(c), {}, { now: day(12) })).items;
      assert.strictEqual(items.find((x) => x.id === r1.id).status, "cancelled");
      assert.strictEqual(items.find((x) => x.id === r2.id).status, "generated");
      assert.strictEqual(r2.number, r1.number + 1);
    });

    console.log("━━━ emenda ━━━");
    await check("imposto alto: emenda pela metade; não entra sem aceite; aceite = nova revisão e novo voto", async () => {
      const r = (await Svc.propose(U(c), { kind: "pl", sector: "administracao", changes: { taxDelta: 20 } }, { now: day(13) })).proposal;
      await Svc.proposalAction(U(c), r.id, "submit", { now: day(13) });
      await midnight(14);
      let p = (await Svc.proposals(U(c), {}, { now: day(14) })).items.find((x) => x.id === r.id);
      assert.strictEqual(p.status, "amended", JSON.stringify(p.opinion.score));
      assert.strictEqual(p.amendment.changes.taxDelta, 10);
      assert.strictEqual((await decisionsOf(c)).taxDelta, 0);
      p = (await Svc.proposalAction(U(c), r.id, "accept-amendment", { now: day(14) })).proposal;
      assert.strictEqual(p.status, "accepted");
      assert.strictEqual(p.revision, 2);
      assert.notStrictEqual(p.document_hash, r.document_hash);
      assert.strictEqual((await decisionsOf(c)).taxDelta, 0, "aceite ainda não executa");
      await midnight(15);
      p = (await Svc.proposals(U(c), {}, { now: day(15) })).items.find((x) => x.id === r.id);
      assert.ok(["executing", "completed"].includes(p.status));
      assert.strictEqual((await decisionsOf(c)).taxDelta, 10);
    });

    console.log("━━━ ato, PUT e 2027.1 ━━━");
    await check("ato de rotina: autorizado na hora e aplicado", async () => {
      const r = await Svc.propose(U(a), { kind: "ato", sector: "saude", changes: { actions: ["abastecimento"] } }, { now: day(12) });
      assert.strictEqual(r.proposal.status, "executing");
      assert.strictEqual(r.proposal.code, `PORTARIA nº 1/${cur}`);
      assert.strictEqual(r.proposal.opinion.route, "ato_rotina");
      assert.deepStrictEqual((await decisionsOf(a)).actions, ["abastecimento", "contratar_medicos"]);
      assert.strictEqual((await Svc.propose(U(a), { kind: "ato", sector: "saude", changes: { actions: ["ampliar_leitos"] } }, { now: day(12) })).code, "exige_lei");
    });
    await check("2027.2: PUT /me/decisions só aceita a resposta de imprevisto", async () => {
      const r = await Svc.decide(U(a), { taxDelta: 5 }, { now: day(12) });
      assert.strictEqual(r.code, "exige_proposta");
      const ok = await Svc.decide(U(a), {}, { now: day(12) });
      assert.ok(!ok.error, ok.error);
    });
    await check("2027.1: sem Legislativo (409) e o PUT continua como antes", async () => {
      const r = await Svc.propose(U(old), { kind: "pl", sector: "saude", changes: { taxDelta: 1 } }, { now: day(10) });
      assert.strictEqual(r.code, "legislativo_indisponivel_no_modelo");
      assert.ok(!(await Svc.decide(U(old), { taxDelta: 2 }, { now: day(10) })).error);
    });
    await check("isolamento: um jogador não vê nem mexe na proposta do outro; entrada inválida = 400", async () => {
      assert.strictEqual((await Svc.proposalAction(U(b), pl.id, "withdraw", { now: day(12) })).statusCode, 404);
      assert.ok(!(await Svc.proposals(U(b), {}, { now: day(12) })).items.some((x) => x.id === pl.id));
      assert.strictEqual((await Svc.proposalAction(U(a), "abc", "submit", { now: day(12) })).statusCode, 400);
      assert.strictEqual((await Svc.proposalAction(U(a), pl.id, "votar", { now: day(12) })).statusCode, 400);
      assert.strictEqual((await Svc.proposals(U(a), { status: "xpto" }, { now: day(12) })).statusCode, 400);
      assert.strictEqual((await Svc.propose(U(a), { kind: "pl", sector: "saude", changes: { document: { ementa: "x" } } }, { now: day(12) })).statusCode, 400);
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
