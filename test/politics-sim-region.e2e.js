// test/politics-sim-region.e2e.js — Simulador 3D, fatia A11: governador e presidente.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-region.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752–760 aqui, idempotentes).
// Mandato completo nos 3 cargos: prefeito → (top 1) governador da UF de origem →
// (top 1 dos governadores) presidente → volta ao pool de governadores. Competência
// por cargo (proposta e prévia), Legislativo e documento certos, mercado só
// municipal, ranking por cargo, retrato do SICONFI do próprio ente (sem rede:
// o SICONFI é trocado por um dublê e o retrato vem pré-gravado), panorama e
// seletor de UF, lacuna = cinza.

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
  const R = require("../src/politics/simulator/regional");
  const sic = require("../src/integrations/politics/siconfi");
  const Svc = require("../src/services/PoliticsSimulatorService");
  const { fakeStatus } = require("./helpers/simFixture");
  const pool = require("../src/databases");
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  for (const f of ["752_politica_sim3d_flag.sql", "753_politica_sim_ranking.sql", "754_politica_sim_proposal.sql", "755_politica_sim_tick_run.sql",
    "756_politica_sim_market.sql", "757_politica_sim_population.sql", "758_politica_sim_ethics.sql", "759_politica_sim_career.sql", "760_politica_sim_region.sql"]) {
    await db.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
  }
  // Sem rede: o SICONFI vira dublê (devolve "nada entregue") e conta as chamadas.
  const calls = [];
  sic.fetchEnte = async (cod) => { calls.push(cod); return null; };
  sic.fetchEntes = async () => [];

  const stamp = Date.now();
  const users = [];
  const S1 = "2049-01"; // 31 dias
  const S2 = "2049-02"; // 28 dias
  const S3 = "2049-03"; // 31 dias
  const S4 = "2049-04";
  const ALL = [S1, S2, S3, S4];
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  await db.query(`DELETE FROM tb_pol_sim_season WHERE id = ANY($1::varchar[])`, [ALL]).catch(() => {});
  for (const id of ALL) {
    await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [id, startOf(id), endOf(id)]);
  }
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 3`)).rows.map((r) => r.cod_municipio);
  const UF0 = R.ufOfMunicipio(cods[0]);
  const at = (y, mo, d, h = 3, min = 5) => new Date(Date.UTC(y, mo - 1, d, h, min)); // 03:00 UTC = meia-noite de SP
  const seeded = [UF0.cod, 1];

  // Retrato oficial pré-gravado (como o SICONFI do próprio ente devolveria).
  async function seedEnte(cod, { receita, pop }) {
    const obs = { "fis.receita_total": receita, "fis.despesa_total": receita * 0.97, "fis.arrecadacao": receita * 0.7, "fis.transf_total": receita * 0.15,
      "fis.resultado": 3, "fis.pessoal_rcl": 44, "fis.dcl_rcl": cod === 1 ? 70 : 90, "fis.investimento_pct": 6, "sau.gasto": receita * 0.12, "edu.gasto": receita * 0.2 };
    for (const [k, v] of Object.entries(obs)) {
      await db.query(`INSERT INTO tb_pol_sim_ente_fiscal (cod_ente, indicator_key, period, value, source_ref) VALUES ($1,$2,2025,$3,'dca-teste')
        ON CONFLICT (cod_ente, indicator_key, period) DO UPDATE SET value = EXCLUDED.value`, [cod, k, v]);
    }
    await db.query(`INSERT INTO tb_pol_sim_ente_fetch (cod_ente, fetched_at, ok, populacao, pop_year, year) VALUES ($1, NOW(), TRUE, $2, 2026, 2025)
      ON CONFLICT (cod_ente) DO UPDATE SET fetched_at = NOW(), ok = TRUE, populacao = EXCLUDED.populacao`, [cod, pop]);
  }
  await db.query(`DELETE FROM tb_pol_sim_ente_fiscal WHERE cod_ente = ANY($1::int[])`, [[...seeded, 35]]);
  await db.query(`DELETE FROM tb_pol_sim_ente_fetch WHERE cod_ente = ANY($1::int[])`, [[...seeded, 35]]);
  await seedEnte(UF0.cod, { receita: 12e9, pop: 1.6e6 });
  await seedEnte(1, { receita: 5.8e12, pop: 207e6 });

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user, username`,
      [`Reg ${tag}`, `simr_${tag}_${stamp}@e2e.test`, `simr_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0];
  }
  async function mkSession(idUser, cod, { seasonId, seed = 4242 } = {}) {
    const model = Rules.modelFor("2027.2");
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true }), model);
    const state = E.initState(snapshot, seed, model);
    const decisions = E.validateDecisions({}, snapshot, state, model).decisions;
    const r = await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1,$2,$3,$4,'2027.2',$5,$6,$7,0) RETURNING id`,
      [seasonId, idUser, cod, seed, snapshot, state, decisions]
    );
    return r.rows[0].id;
  }
  const U = (u) => ({ id_user: u.id_user });
  const runSeason = async (id) => {
    const [y, m] = id.split("-").map(Number);
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    for (let d = 1; d <= days; d++) await Svc.tick({ now: at(y, m, d) });
    const [ny, nm] = m === 12 ? [y + 1, 1] : [y, m + 1];
    await Svc.tick({ now: at(ny, nm, 1) });
    await Svc._closeSeasons(at(ny, nm, 1, 4));
  };
  const sessOf = async (u, season) => (await db.query(`SELECT id, role, cod_ente, cod_municipio, month, snapshot FROM tb_pol_sim_session WHERE id_user = $1 AND season_id = $2`, [u.id_user, season])).rows[0];
  const promo = async (season, cat) => (await db.query(`SELECT * FROM tb_pol_sim_promotion WHERE season_id = $1 AND category = $2`, [season, cat])).rows[0];

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    // S1: dois prefeitos com o mesmo retrato e a mesma semente → empate exato, decide o id (a primeiro).
    await mkSession(a.id_user, cods[0], { seasonId: S1 });
    await mkSession(b.id_user, cods[1], { seasonId: S1 });

    console.log("━━━ temporada 1: prefeitos ━━━");
    await check("fecho: top 1 de prefeitos vira governador; Presidência NPC (nenhum governador jogou)", async () => {
      await runSeason(S1);
      const g = await promo(S1, "governador");
      assert.strictEqual(g.status, "promovido");
      assert.strictEqual(g.id_user, a.id_user);
      const p = await promo(S1, "presidente");
      assert.strictEqual(p.status, "sem_elegiveis");
      assert.match(p.note, /Nenhum governador jogou/);
      const cats = (await db.query(`SELECT DISTINCT category FROM tb_pol_sim_ranking_snapshot WHERE season_id = $1`, [S1])).rows.map((r) => r.category);
      assert.deepStrictEqual(cats, ["prefeito"]);
    });

    console.log("━━━ temporada 2: governador ━━━");
    const nowS2 = at(2049, 2, 1, 15);
    await check("/me sem sessão oferece o cargo ganho; o estado é a UF da cidade de origem", async () => {
      const me = await Svc.me(U(a), { now: nowS2 });
      assert.strictEqual(me.session, null);
      assert.strictEqual(me.role.default, "governador");
      assert.deepStrictEqual(me.role.available, ["governador", "prefeito"]);
      assert.strictEqual(me.role.ente.cod, UF0.cod);
      assert.strictEqual(me.can_enroll, true);
      const mb = await Svc.me(U(b), { now: nowS2 });
      assert.deepStrictEqual(mb.role.available, ["prefeito"]);
    });

    await check("quem não foi promovido não entra como governador (403)", async () => {
      const r = await Svc.enroll(U(b), { role: "governador" }, { now: nowS2 });
      assert.strictEqual(r.statusCode, 403);
      assert.strictEqual(r.code, "cargo_indisponivel");
      assert.strictEqual((await Svc.enroll(U(b), { role: "rei" }, { now: nowS2 })).statusCode, 400);
    });

    await check("inscrição como governador: retrato do SICONFI do ente, hud.role, Assembleia, cobertura cinza", async () => {
      const r = await Svc.enroll(U(a), { role: null }, { now: nowS2 });
      assert.ok(!r.error, r.error);
      const s = await sessOf(a, S2);
      assert.strictEqual(s.role, "governador");
      assert.strictEqual(s.cod_ente, UF0.cod);
      assert.strictEqual(s.cod_municipio, cods[0], "a cidade de origem fica registrada");
      assert.strictEqual(Number(s.snapshot.receita), 12e9);
      assert.strictEqual(Number(s.snapshot.pop), 1.6e6);
      assert.strictEqual(s.snapshot.assignment.by, "promocao");
      assert.deepStrictEqual(calls, [], "retrato fresco no banco: nenhuma ida ao SICONFI");
      const city = await Svc.city(U(a), { now: nowS2 });
      assert.strictEqual(city.hud.role, "governador");
      assert.match(city.session.office.casa, /^Assembleia Legislativa do Estado de /);
      assert.strictEqual(city.session.office.tributo, "ICMS e IPVA");
      assert.strictEqual(city.session.coverage.lab, true);
      assert.ok(city.session.coverage.official.includes("fis.resultado"));
      assert.strictEqual(city.buildings.length, 15);
      await mkSession(b.id_user, cods[1], { seasonId: S2 });
    });

    await check("competência: serviço local bloqueado (proposta e prévia); documento e código do cargo", async () => {
      const bad = await Svc.propose(U(a), { kind: "ato", sector: "seguranca", changes: { actions: ["iluminacao_led"] } }, { now: nowS2 });
      assert.strictEqual(bad.statusCode, 400);
      assert.strictEqual(bad.code, "fora_da_competencia");
      const pv = await Svc.preview(U(a), { changes: { actions: ["iluminacao_led"] } }, { now: nowS2 });
      assert.strictEqual(pv.code, "fora_da_competencia");
      const pl = await Svc.propose(U(a), { kind: "pl", sector: "saude", changes: { actions: ["contratar_medicos"] } }, { now: nowS2 });
      assert.ok(!pl.error, pl.error);
      const doc = pl.proposal.document;
      assert.match(doc.casa, /^Assembleia Legislativa/);
      assert.strictEqual(doc.autor.cargo, "Governador(a) virtual");
      const ato = await Svc.propose(U(a), { kind: "ato", sector: "saude", changes: { actions: ["gestao_leitos"] } }, { now: nowS2 });
      assert.ok(!ato.error, ato.error);
      assert.match(ato.proposal.code, /^DECRETO nº 1\//);
      const sec = await Svc.sector(U(a), "seguranca", { now: nowS2 });
      const led = sec.actions.find((x) => x.key === "iluminacao_led");
      assert.strictEqual(led.competence.allowed, false);
      assert.ok(sec.actions.some((x) => x.competence.allowed));
    });

    await check("mercado de empresas é municipal: governador não disputa vaga", async () => {
      const m = await Svc.market(U(a), { now: nowS2 });
      assert.strictEqual(m.market_available, false);
      assert.strictEqual(m.reason, "mercado_indisponivel_no_cargo");
      const bid = await Svc.bid(U(a), { project_id: "1" }, { now: nowS2 });
      assert.strictEqual(bid.code, "mercado_indisponivel_no_cargo");
    });

    await check("panorama regional: a UF do cargo; outra UF só leitura; sem dado = cinza; uf inválida = 400", async () => {
      const own = await Svc.region(U(a), {}, { now: nowS2 });
      assert.strictEqual(own.role, "governador");
      assert.strictEqual(own.selected.ente.cod, UF0.cod);
      assert.strictEqual(own.selected.governs, true);
      assert.strictEqual(own.selected.status, "ok");
      assert.strictEqual(own.selector.enabled, false);
      assert.strictEqual(own.selector.ufs.length, 27);
      assert.strictEqual(own.selector.ufs.find((u) => u.cod === UF0.cod).status, "ok");
      assert.strictEqual(own.competences.length, 3);
      assert.strictEqual(own.selo, "SIMULAÇÃO");
      const sp = await Svc.region(U(a), { uf: "sp" }, { now: nowS2 });
      assert.strictEqual(sp.selected.ente.uf, "SP");
      assert.strictEqual(sp.selected.governs, false);
      assert.strictEqual(sp.selected.status, "sem_dados", "o dublê não entregou nada");
      assert.ok(sp.selected.metrics.every((m) => m.color === "gray" && m.value === null));
      assert.deepStrictEqual(calls, [35], "busca sob demanda, uma vez");
      await Svc.region(U(a), { uf: "SP" }, { now: nowS2 });
      assert.deepStrictEqual(calls, [35], "falha recente não repete a busca antes de 1 h");
      assert.strictEqual((await Svc.region(U(a), { uf: "ZZ" }, { now: nowS2 })).statusCode, 400);
    });

    await check("ranking por cargo: governadores à parte dos prefeitos", async () => {
      await Svc.tick({ now: at(2049, 2, 2) });
      const gov = await Svc.ranking({ season: S2, role: "governador" }, { now: nowS2 });
      assert.strictEqual(gov.role, "governador");
      assert.deepStrictEqual(gov.items.map((i) => i.player.username), [a.username]);
      assert.strictEqual(gov.items[0].ente.cod, UF0.cod);
      const pre = await Svc.ranking({ season: S2 }, { now: nowS2 });
      assert.deepStrictEqual(pre.items.map((i) => i.player.username), [b.username]);
      assert.strictEqual((await Svc.ranking({ season: S2, role: "rei" }, { now: nowS2 })).statusCode, 400);
    });

    await check("fecho: top 1 de governadores vira presidente (com título); top 1 de prefeitos vira governador", async () => {
      await runSeason(S2);
      const snap = (await db.query(`SELECT category, position, total FROM tb_pol_sim_ranking_snapshot WHERE season_id = $1 ORDER BY category`, [S2])).rows;
      assert.deepStrictEqual(snap.map((r) => [r.category, r.position, r.total]), [["governador", 1, 1], ["prefeito", 1, 1]]);
      const p = await promo(S2, "presidente");
      assert.strictEqual(p.status, "promovido");
      assert.strictEqual(p.id_user, a.id_user);
      assert.strictEqual((await promo(S2, "governador")).id_user, b.id_user);
      const car = (await db.query(`SELECT titles FROM tb_pol_sim_career WHERE id_user = $1`, [a.id_user])).rows[0];
      assert.ok(car.titles.some((t) => t.role === "presidente" && t.season === S3));
    });

    console.log("━━━ temporada 3: presidente ━━━");
    const nowS3 = at(2049, 3, 1, 15);
    await check("presidente: União, Congresso, IR e IPI, seletor de UF ligado", async () => {
      const r = await Svc.enroll(U(a), { now: nowS3 });
      assert.ok(!r.error, r.error);
      const s = await sessOf(a, S3);
      assert.deepStrictEqual([s.role, s.cod_ente], ["presidente", 1]);
      assert.strictEqual(r.session.office.casa, "Congresso Nacional (simulação)");
      assert.strictEqual(r.session.office.tributo, "IR e IPI");
      const reg = await Svc.region(U(a), {}, { now: nowS3 });
      assert.strictEqual(reg.selector.enabled, true);
      assert.strictEqual(reg.selected.ente.cod, 1);
      assert.strictEqual(reg.selected.governs, true);
      const other = await Svc.region(U(a), { uf: UF0.uf }, { now: nowS3 });
      assert.strictEqual(other.selected.ente.cod, UF0.cod);
      assert.strictEqual(other.selected.can_act, false, "trocar a UF muda os dados, não dá poder sobre o estado");
      const rb = await Svc.enroll(U(b), { role: "governador" }, { now: nowS3 });
      assert.ok(!rb.error, rb.error);
      assert.strictEqual((await sessOf(b, S3)).cod_ente, R.ufOfMunicipio(cods[1]).cod);
    });

    await check("a União não executa serviço de escola; age por programa nacional", async () => {
      const bad = await Svc.propose(U(a), { kind: "pl", sector: "educacao", changes: { actions: ["reforma_escolas"] } }, { now: nowS3 });
      assert.strictEqual(bad.code, "fora_da_competencia");
      const ok = await Svc.propose(U(a), { kind: "ato", sector: "educacao", changes: { actions: ["formacao_professores"] } }, { now: nowS3 });
      assert.ok(!ok.error, ok.error);
      assert.match(ok.proposal.code, /^DECRETO/);
    });

    await check("mandato completo nos 3 cargos (48 meses cada) e histórico com o cargo certo", async () => {
      await runSeason(S3);
      for (const season of [S1, S2, S3]) assert.strictEqual((await sessOf(a, season)).month, 48);
      const c = await Svc.career(U(a), { now: at(2049, 4, 1, 15) });
      const roles = c.mandates.filter((m) => [S1, S2, S3].includes(m.season_id)).map((m) => [m.season_id, m.role]);
      assert.deepStrictEqual(roles, [[S3, "presidente"], [S2, "governador"], [S1, "prefeito"]]);
      assert.strictEqual(c.mandates.find((m) => m.season_id === S3).ente.cod, 1);
    });

    console.log("━━━ temporada 4: volta ao pool ━━━");
    await check("ex-presidente volta a governador (com título); pode escolher prefeito; presidente de novo não", async () => {
      const me = await Svc.me(U(a), { now: at(2049, 4, 1, 15) });
      assert.strictEqual(me.role.default, "governador");
      assert.strictEqual(me.role.granted.by, "ex_presidente");
      assert.deepStrictEqual(me.role.available, ["governador", "prefeito"]);
      assert.strictEqual((await Svc.enroll(U(a), { role: "presidente" }, { now: at(2049, 4, 1, 15) })).code, "cargo_indisponivel");
      const c = await Svc.career(U(a), { now: at(2049, 4, 1, 15) });
      assert.strictEqual(c.profile.role, "governador");
      const m = Svc.model();
      assert.ok(m.regional && m.regional.competences.length === 3);
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_tick_run WHERE season_id = ANY($1::varchar[])`, [ALL]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_market_project WHERE season_id = ANY($1::varchar[])`, [ALL]).catch(() => {});
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = ANY($1::varchar[])`, [ALL]);
    await db.query(`DELETE FROM tb_pol_sim_ente_fiscal WHERE cod_ente = ANY($1::int[])`, [[...seeded, 35]]);
    await db.query(`DELETE FROM tb_pol_sim_ente_fetch WHERE cod_ente = ANY($1::int[])`, [[...seeded, 35]]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nTudo verde.");
  process.exit(failed ? 1 : 0);
})();
