// test/politics-sim-security.e2e.js — Simulador 3D, fatia A12: segurança e concorrência.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-security.e2e.js
//
// Autorização horizontal (B nunca lê nem mexe no que é de A), entrada hostil
// (injeção de SQL, XSS, protótipo, texto gigante) em TODAS as entradas do
// simulador = 4xx ou resposta normal, nunca 5xx nem efeito; link de avatar
// só http(s); duplo tique concorrente (uma instância só processa); falha no
// fecho do lote (não publica, a próxima passada recupera); replay; corrida
// de idempotência (mesma client_key 5× ao mesmo tempo = 1 proposta; compras
// paralelas não estouram o patrimônio); invariantes de ledger e carteira em
// todas as sessões no fim. Temporadas 2051-03/04 (não cruzam com as outras e2e).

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
process.env.LOG_LEVEL = process.env.LOG_LEVEL || "error";

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`); }
}

(async () => {
  const E = require("../src/politics/simulator/engine");
  const Rules = require("../src/politics/simulator/rules");
  const Ethics = require("../src/politics/simulator/ethics");
  const Inv = require("../src/politics/simulator/invariants");
  const Svc = require("../src/services/PoliticsSimulatorService");
  const { fakeStatus } = require("./helpers/simFixture");
  const pool = require("../src/databases");
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  const mig = path.join(__dirname, "../src/databases/migrations");
  for (const f of fs.readdirSync(mig).filter((x) => /^7(5[2-9]|6\d)_politica_sim/.test(x)).sort()) await db.query(fs.readFileSync(path.join(mig, f), "utf8"));

  const stamp = Date.now();
  const users = [];
  const S1 = "2051-03";
  const S2 = "2051-04";
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  for (const id of [S1, S2]) {
    await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [id, startOf(id), endOf(id)]);
  }
  const model = Rules.modelFor("2027.2");
  const cod = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio WHERE uf = 'BA' ORDER BY cod_municipio LIMIT 1`)).rows[0].cod_municipio;
  const day = (d, h = 15, min = 0, mon = 2) => new Date(Date.UTC(2051, mon, d, h, min)); // março/2051 (mon=2)
  const U = (id) => ({ id_user: id });

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Sim ${tag}`, `simsec_${tag}_${stamp}@e2e.test`, `simsec_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  async function mkSession(idUser, seasonId = S1) {
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true }), model);
    const seed = E.seedFor(seasonId, cod);
    const state = E.initState(snapshot, seed, model);
    const decisions = E.validateDecisions({}, snapshot, state, model).decisions;
    const r = await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1,$2,$3,$4,'2027.2',$5,$6,$7,0) RETURNING id`,
      [seasonId, idUser, cod, seed, snapshot, state, decisions]
    );
    return r.rows[0].id;
  }
  const count = async (sql, p = []) => (await db.query(sql, p)).rows[0].n;

  try {
    const A = await mkUser("a");
    const B = await mkUser("b");
    const idA = await mkSession(A);
    await mkSession(B);
    const extra = [];
    for (let i = 0; i < 30; i++) { const u = await mkUser(`x${i}`); extra.push(u); await mkSession(u); }

    console.log("━━━ autorização horizontal ━━━");
    const plA = (await Svc.propose(U(A), { kind: "pl", sector: "saude", changes: { actions: ["contratar_medicos"] } }, { now: day(2) })).proposal;
    assert.ok(plA && plA.id, "A gera a proposta");
    await check("B não protocola, retira nem aceita emenda da proposta de A (404) e ela fica intacta", async () => {
      for (const act of ["submit", "withdraw", "accept-amendment"]) {
        const r = await Svc.proposalAction(U(B), plA.id, act, { now: day(2, 16) });
        assert.strictEqual(r.statusCode, 404, `${act}: ${JSON.stringify(r)}`);
      }
      const p = (await db.query(`SELECT status FROM tb_pol_sim_proposal WHERE id = $1`, [plA.id])).rows[0];
      assert.strictEqual(p.status, "generated");
      const list = await Svc.proposals(U(B), {}, { now: day(2, 16) });
      assert.ok(!(list.proposals || []).some((p2) => String(p2.id) === String(plA.id)), "a lista de B não mostra a de A");
    });
    await check("B não lê nem responde o dilema de A, nem retira candidatura alheia (404)", async () => {
      const t = Ethics.TEMPLATES[0];
      const d = (await db.query(
        `INSERT INTO tb_pol_sim_dilemma (session_id, id_user, dkey, template, sector, building, month, deadline_month, offer)
         VALUES ($1,$2,$3,$4,'saude','hospital',1,6,'{}'::jsonb) RETURNING id`,
        [idA, A, `sec-${stamp}`, t.key]
      )).rows[0].id;
      assert.strictEqual((await Svc.dilemma(U(B), String(d), { now: day(2, 16) })).statusCode, 404);
      assert.strictEqual((await Svc.answerDilemma(U(B), String(d), { choice: "recusar" }, { now: day(2, 16) })).statusCode, 404);
      assert.strictEqual((await db.query(`SELECT status FROM tb_pol_sim_dilemma WHERE id = $1`, [d])).rows[0].status, "aberto");
      await db.query(`DELETE FROM tb_pol_sim_dilemma WHERE id = $1`, [d]);
      const w = await Svc.withdrawBid(U(B), "1", { now: day(2, 16) });
      assert.ok([404, 409].includes(w.statusCode), JSON.stringify(w));
    });

    console.log("━━━ entrada hostil ━━━");
    const HOSTILE = [
      "1 OR 1=1", "1; DROP TABLE tb_pol_sim_session; --", "' OR ''='", "<script>alert(1)</script>",
      "\"><img src=x onerror=alert(1)>", "../../etc/passwd", "__proto__", "constructor", "\u0000", "%00", "${7*7}",
      "x".repeat(100_000), "-1", "99999999999999999999999", "NaN", "{}", "[]",
    ];
    const sessionsBefore = await count(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_session WHERE season_id = $1`, [S1]);
    const proposalsBefore = await count(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_proposal WHERE session_id = $1`, [idA]);
    await check("toda entrada do simulador com texto hostil = 4xx ou resposta normal, nunca 5xx nem exceção", async () => {
      const now = { now: day(2, 17) };
      const calls = (h) => [
        ["proposalAction id", () => Svc.proposalAction(U(A), h, "submit", now)],
        ["proposalAction action", () => Svc.proposalAction(U(A), plA.id, h, now)],
        ["sector", () => Svc.sector(U(A), h, now)],
        ["propose kind", () => Svc.propose(U(A), { kind: h, sector: "saude", changes: { actions: ["contratar_medicos"] } }, now)],
        ["propose sector", () => Svc.propose(U(A), { kind: "pl", sector: h, changes: { actions: ["contratar_medicos"] } }, now)],
        ["propose client_key", () => Svc.propose(U(A), { kind: "pl", sector: "saude", client_key: h, changes: { actions: ["contratar_medicos"] } }, now)],
        ["propose ação", () => Svc.propose(U(A), { kind: "pl", sector: "saude", changes: { actions: [h] } }, now)],
        ["propose chave", () => Svc.propose(U(A), { kind: "pl", sector: "saude", changes: JSON.parse(`{"${h.length > 200 ? "a" : h.replace(/["\\\u0000]/g, "")}": 1}`) }, now)],
        ["preview", () => Svc.preview(U(A), { changes: { actions: [h], [h.slice(0, 50)]: h }, months: h }, now)],
        ["proposals status", () => Svc.proposals(U(A), { status: h }, now)],
        ["news", () => Svc.news(U(A), { date: h, limit: h }, now)],
        ["ranking", () => Svc.ranking({ scope: h, season: h, uf: h, role: h, page: h }, now)],
        ["ranking uf", () => Svc.ranking({ scope: "uf", uf: h, season: S1 }, now)],
        ["result", () => Svc.result(U(A), { season: h }, now)],
        ["region", () => Svc.region(U(A), { uf: h }, now)],
        ["dilemma", () => Svc.dilemma(U(A), h, now)],
        ["answerDilemma", () => Svc.answerDilemma(U(A), "1", { choice: h, client_key: h }, now)],
        ["dilemmas", () => Svc.dilemmas(U(A), { status: h }, now)],
        ["purchase", () => Svc.purchase(U(A), { item: h }, now)],
        ["setCareer", () => Svc.setCareer(U(A), { visibility: h })],
        ["share", () => Svc.share(U(A), { kind: h, season: h, code: h }, now)],
        ["share conquista", () => Svc.share(U(A), { kind: "conquista", code: h }, now)],
        ["publicCareer", () => Svc.publicCareer(h, null, now)],
        ["card", () => Svc.card(h)],
        ["offices", () => Svc.offices({ season: h }, now)],
        ["bid", () => Svc.bid(U(A), { project_id: h, offer: { infra_cents: h, iss_pct: h }, client_key: h }, now)],
        ["withdrawBid", () => Svc.withdrawBid(U(A), h, now)],
        ["decide", () => Svc.decide(U(A), { eventChoice: h, shares: { [h.slice(0, 20)]: h } }, now)],
        ["enroll role", () => Svc.enroll(U(B), { role: h }, now)],
      ];
      const bad = [];
      for (const h of HOSTILE) {
        for (const [name, fn] of calls(h)) {
          let r;
          try { r = await fn(); } catch (e) { bad.push(`${name} [${h.slice(0, 20)}] lançou ${e.message}`); continue; }
          if (r && r.statusCode >= 500) bad.push(`${name} [${h.slice(0, 20)}] ${r.statusCode} ${r.error}`);
          if (r && r.error && r.statusCode == null) bad.push(`${name} [${h.slice(0, 20)}] erro sem status`);
        }
      }
      assert.deepStrictEqual(bad, []);
    });
    await check("depois da rajada: nada vazou nem mudou (tabelas, protótipo, propostas)", async () => {
      assert.strictEqual(await count(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_session WHERE season_id = $1`, [S1]), sessionsBefore);
      // Só nasceram propostas legítimas: as de client_key que É válida pela regra ([\w-]{1,64}: "-1", "NaN", "__proto__"…),
      // e o documento delas é o do template (ação real do catálogo).
      const fresh = (await db.query(`SELECT client_key, changes FROM tb_pol_sim_proposal WHERE session_id = $1 ORDER BY id OFFSET $2`, [idA, proposalsBefore])).rows;
      for (const p of fresh) {
        assert.ok(p.client_key && /^[\w-]{1,64}$/.test(p.client_key), `proposta sem client_key válida: ${JSON.stringify(p)}`);
        assert.deepStrictEqual(p.changes.actions, ["contratar_medicos"]);
      }
      assert.strictEqual({}.polluted, undefined);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(Object.prototype, "1"), false);
      const p = (await db.query(`SELECT revisions FROM tb_pol_sim_proposal WHERE session_id = $1`, [idA])).rows;
      for (const r of p) assert.ok(!/<script|onerror|DROP TABLE/i.test(JSON.stringify(r.revisions)), "documento só com texto do template");
    });
    await check("XSS no perfil público: nome vai como dado; avatar javascript:/data: não sai (só http(s) ou caminho do site)", async () => {
      const uname = `simsec_a_${stamp}`;
      // Dublê só da leitura do perfil (a tabela de perfis tem regras próprias fora do simulador).
      const SimStorage = require("../src/storages/PoliticsSimStorage");
      const orig = SimStorage.userByUsername;
      let avatar = "javascript:alert(1)";
      SimStorage.userByUsername = async () => ({ id_user: A, username: uname, display_name: "<script>alert(1)</script>", avatar_url: avatar });
      try {
        let r = await Svc.publicCareer(uname, null, { now: day(2, 17) });
        assert.strictEqual(r.player.display_name, "<script>alert(1)</script>"); // dado em JSON (o front escapa)
        assert.strictEqual(r.player.avatar_url, null);
        for (const bad of ["data:text/html,<b>", "//evil.test/a.png", "https://x/\"><script>", " javascript:x"]) {
          avatar = bad;
          assert.strictEqual((await Svc.publicCareer(uname, null, { now: day(2, 17) })).player.avatar_url, null, bad);
        }
        avatar = "https://cdn.freelandoo.test/a.png";
        r = await Svc.publicCareer(uname, null, { now: day(2, 17) });
        assert.strictEqual(r.player.avatar_url, "https://cdn.freelandoo.test/a.png");
      } finally {
        SimStorage.userByUsername = orig;
      }
    });

    console.log("━━━ corridas de idempotência ━━━");
    await check("mesma client_key 5× ao mesmo tempo = 1 proposta só", async () => {
      const body = { kind: "pl", sector: "saude", client_key: `race-${stamp}`, changes: { actions: ["ampliar_leitos"] } };
      const rs = await Promise.all(Array.from({ length: 5 }, () => Svc.propose(U(B), body, { now: day(2, 18) })));
      assert.ok(rs.every((r) => r.proposal), JSON.stringify(rs.find((r) => !r.proposal)));
      assert.strictEqual(new Set(rs.map((r) => String(r.proposal.id))).size, 1);
      assert.strictEqual(rs.filter((r) => !r.idempotent).length, 1);
    });
    await check("compras paralelas não estouram o patrimônio legítimo nem duplicam item", async () => {
      // 1 salário = o bastante para só UMA das compras abaixo (cada uma custa mais da metade dele).
      const items = Ethics.COSMETICS.filter((c) => c.price_cents >= 10_000_000).slice(0, 3);
      const cents = items[0].price_cents + 1;
      await db.query(`INSERT INTO tb_pol_sim_wallet_entry (id_user, kind, class, cents, dedup_key) VALUES ($1,'salario','legitimo',$2,$3)`, [B, cents, `sec-sal-${stamp}`]);
      const rs = await Promise.all([...items, items[0], items[0]].map((c) => Svc.purchase(U(B), { item: c.key }, { now: day(2, 18) })));
      const rows = (await db.query(`SELECT id, kind, class, cents::text AS cents FROM tb_pol_sim_wallet_entry WHERE id_user = $1`, [B])).rows;
      assert.deepStrictEqual(Inv.wallet(rows), []);
      const compras = rows.filter((r) => r.kind === "compra");
      assert.ok(compras.length <= 1 + 0, `compras: ${compras.length} ${JSON.stringify(rs.map((r) => r.code || "ok"))}`);
    });

    console.log("━━━ duplo tique, falha no fecho e replay ━━━");
    await db.query(`UPDATE tb_pol_sim_proposal SET status = 'cancelled' WHERE session_id IN (SELECT id FROM tb_pol_sim_session WHERE season_id = $1) AND status = 'generated'`, [S1]);
    await check("duas instâncias ao mesmo tempo: uma processa, a outra sai (busy); nenhuma sessão anda duas vezes", async () => {
      const at = day(5, 3, 5);
      const [r1, r2] = await Promise.all([Svc.tick({ now: at, owner: "sec-1" }), Svc.tick({ now: at, owner: "sec-2" })]);
      assert.ok(r1.busy !== r2.busy || (r1.advanced + r2.advanced === 32), JSON.stringify({ r1, r2 }));
      const total = r1.advanced + r2.advanced;
      assert.strictEqual(total, 32, JSON.stringify({ r1, r2 }));
      const months = (await db.query(`SELECT DISTINCT month FROM tb_pol_sim_session WHERE season_id = $1`, [S1])).rows.map((r) => r.month);
      assert.strictEqual(months.length, 1, `todas no mesmo mês: ${months}`);
      const runs = await count(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_tick_run WHERE season_id = $1 AND tick_date = '2051-03-05'`, [S1]);
      assert.strictEqual(runs, 1);
    });
    await check("replay do mesmo dia não refaz nada (mês e selo iguais)", async () => {
      const before = (await db.query(`SELECT id, month, audit_hash FROM tb_pol_sim_session WHERE season_id = $1 ORDER BY id`, [S1])).rows;
      const r = await Svc.tick({ now: day(5, 3, 25) });
      assert.strictEqual(r.advanced + r.closed + r.voted, 0, JSON.stringify(r));
      const after = (await db.query(`SELECT id, month, audit_hash FROM tb_pol_sim_session WHERE season_id = $1 ORDER BY id`, [S1])).rows;
      assert.deepStrictEqual(after, before);
    });
    await check("fecho de temporada falha no meio: o lote não publica, registra o erro e a passada seguinte fecha e publica", async () => {
      // Vira para S2: as sessões de S1 fecham (vão ao mês 48) e o ranking de S1 congela.
      const at = new Date(Date.UTC(2051, 3, 1, 3, 5));
      const orig = Svc._closeSeasons;
      let boom = true;
      Svc._closeSeasons = async function (now) { if (boom) { boom = false; throw new Error("falha simulada no fecho"); } return orig.call(this, now); };
      try {
        const r1 = await Svc.tick({ now: at });
        assert.strictEqual(r1.published, false, JSON.stringify(r1));
        const run = (await db.query(`SELECT status, last_error FROM tb_pol_sim_tick_run WHERE season_id = $1 AND tick_date = '2051-04-01'`, [S2])).rows[0];
        assert.ok(run && run.status !== "done" && /falha simulada/.test(run.last_error || ""), JSON.stringify(run));
        const r2 = await Svc.tick({ now: new Date(at.getTime() + 600_000) });
        assert.strictEqual(r2.published, true, JSON.stringify(r2));
      } finally {
        Svc._closeSeasons = orig;
      }
      const closed = (await db.query(`SELECT closed_at FROM tb_pol_sim_season WHERE id = $1`, [S1])).rows[0].closed_at;
      assert.ok(closed, "S1 fechada");
      assert.strictEqual(await count(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_ranking_snapshot WHERE season_id = $1`, [S1]), 32);
      assert.strictEqual(await count(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_session WHERE season_id = $1 AND month < 48`, [S1]), 0);
    });
    await check("ranking congelado em lote = posições do ranking vivo (mesma ordem e desempate)", async () => {
      const snap = (await db.query(`SELECT session_id, position FROM tb_pol_sim_ranking_snapshot WHERE season_id = $1 ORDER BY position`, [S1])).rows;
      const SimStorage = require("../src/storages/PoliticsSimStorage");
      for (const r of snap.slice(0, 8)) {
        const p = await SimStorage.positions(pool, { seasonId: S1, sessionId: r.session_id });
        const w = await SimStorage.positionsByWindow(pool, { seasonId: S1, sessionId: r.session_id });
        assert.deepStrictEqual(p, w);
        assert.strictEqual(p.nacional, r.position);
      }
    });

    console.log("━━━ invariantes no fim ━━━");
    await check("ledger público e nota limpos em todas as sessões; carteiras limpas", async () => {
      const rows = (await db.query(`SELECT id, snapshot, state FROM tb_pol_sim_session WHERE season_id = $1`, [S1])).rows;
      assert.strictEqual(rows.length, 32);
      for (const s of rows) {
        assert.deepStrictEqual(Inv.ledger(s.state), [], `sessão ${s.id}`);
        assert.deepStrictEqual(Inv.score(E.scoreState(s.snapshot, s.state, model), model), [], `sessão ${s.id}`);
      }
      const w = (await db.query(`SELECT id, id_user, kind, class, cents::text AS cents FROM tb_pol_sim_wallet_entry WHERE id_user = ANY($1::uuid[])`, [users])).rows;
      const by = {};
      for (const r of w) (by[r.id_user] = by[r.id_user] || []).push(r);
      for (const [u, list] of Object.entries(by)) assert.deepStrictEqual(Inv.wallet(list), [], `carteira ${u}`);
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_tick_run WHERE season_id IN ($1, $2)`, [S1, S2]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id IN ($1, $2)`, [S1, S2]).catch(() => {});
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\ntudo verde");
  process.exit(failed ? 1 : 0);
})();
