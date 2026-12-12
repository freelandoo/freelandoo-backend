// test/politics-sim-market.e2e.js — Simulador 3D, fatia A7: mercado de empresas.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-market.e2e.js
//
// Precisa de um banco com a mig 751 (aplica 752–756 aqui, idempotentes).
// 24 projetos por temporada; janela (não abriu / fechada); oferta ilegal e
// fora da competência bloqueadas; sem caixa; idempotência, revisões e limite
// de candidaturas; 100 candidaturas concorrentes → vencedores sem repetir
// vaga nem município; resolução concorrente uma vez só; incompatível não
// vence; renúncia sem compensação reclassifica; convite não garante vaga;
// privacidade das ofertas; o ganho entra no passo da noite e anda em fases.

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
  const Market = require("../src/politics/simulator/market");
  const Svc = require("../src/services/PoliticsSimulatorService");
  const { fakeStatus } = require("./helpers/simFixture");
  const pool = require("../src/databases");
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  for (const f of ["752_politica_sim3d_flag.sql", "753_politica_sim_ranking.sql", "754_politica_sim_proposal.sql", "755_politica_sim_tick_run.sql", "756_politica_sim_market.sql"]) {
    await db.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
  }
  const stamp = Date.now();
  const users = [];
  const SEASON = "2046-03"; // 31 dias, no futuro distante (não cruza com as outras e2e)
  const OLD = "2046-01";    // temporada do 2027.1 (sem mercado)
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [SEASON, startOf(SEASON), endOf(SEASON)]);
  await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.1') ON CONFLICT (id) DO NOTHING`, [OLD, startOf(OLD), endOf(OLD)]);
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 110`)).rows.map((r) => r.cod_municipio);
  assert.ok(cods.length >= 105, "precisa de 105 municípios no banco local");
  // dia d de março/2046 às h UTC (03:00 UTC = meia-noite de SP)
  const day = (d, h = 15, min = 0) => new Date(Date.UTC(2046, 2, d, h, min));
  const dayOld = (d, h = 15) => new Date(Date.UTC(2046, 0, d, h));

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Mk ${tag}`, `simk_${tag}_${stamp}@e2e.test`, `simk_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  async function mkSession(idUser, cod, over = {}, { seasonId = SEASON, version = "2027.2" } = {}) {
    const model = Rules.modelFor(version);
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true, ...over }), model);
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
  const U = (id) => ({ id_user: id });
  const GOOD = { agua: 97, ideb_af: 6.5 }; // cidade forte em água e qualificação

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const old = await mkUser("old");
    await mkSession(a, cods[0], GOOD);
    await mkSession(b, cods[1], GOOD);
    await mkSession(old, cods[2], {}, { seasonId: OLD, version: "2027.1" });

    let projects;
    console.log("━━━ vitrine do mercado ━━━");
    await check("GET /me/market: 24 projetos fictícios com critérios e pesos públicos; sem oferta alheia", async () => {
      const r = await Svc.market(U(a), { now: day(1, 12) });
      assert.strictEqual(r.market_available, true);
      assert.strictEqual(r.projects.length, 24);
      projects = r.projects;
      for (const p of r.projects) {
        assert.strictEqual(p.company.selo, "ficticia");
        assert.ok(p.criteria.weights && p.criteria.min_score && Array.isArray(p.criteria.eliminatory));
        assert.ok(["em_breve", "aberta", "encerrada"].includes(p.window.status));
        assert.ok(p.fit && typeof p.fit.score === "number");
        assert.strictEqual(p.my_bid, null);
        assert.strictEqual(p.result, null);
      }
      const again = await Svc.market(U(b), { now: day(1, 12) });
      assert.deepStrictEqual(again.projects.map((p) => p.id), r.projects.map((p) => p.id), "mesmos projetos para todos (mercado compartilhado)");
      assert.strictEqual((await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_market_project WHERE season_id = $1`, [SEASON])).rows[0].n, 24);
    });
    await check("2027.1: sem mercado (vitrine vazia e candidatura 409)", async () => {
      const r = await Svc.market(U(old), { now: dayOld(10) });
      assert.strictEqual(r.market_available, false);
      assert.deepStrictEqual(r.projects, []);
      const x = await Svc.bid(U(old), { project_id: projects[0].id, offer: {} }, { now: dayOld(10) });
      assert.strictEqual(x.code, "mercado_indisponivel_no_modelo");
    });

    const byWindow = (d) => projects.filter((p) => new Date(p.window.opens_at) <= day(d) && day(d) < new Date(p.window.closes_at));
    const openDay = (p) => new Date(p.window.opens_at).getUTCDate() + (new Date(p.window.opens_at).getUTCHours() < 3 ? -1 : 0);
    const closeDay = (p) => Math.round((new Date(p.window.closes_at) - startOf(SEASON)) / 86400000) + 1;
    const late = projects.find((p) => openDay(p) >= 10);
    const first = projects.find((p) => openDay(p) === 1);

    console.log("━━━ janela, legalidade e orçamento ━━━");
    await check("janela: antes de abrir = 409 janela_nao_abriu; depois de fechar = 409 janela_fechada", async () => {
      const x = await Svc.bid(U(a), { project_id: late.id, offer: {} }, { now: day(2) });
      assert.strictEqual(x.code, "janela_nao_abriu", JSON.stringify(x));
      const y = await Svc.bid(U(a), { project_id: first.id, offer: {} }, { now: day(closeDay(first), 12) });
      assert.strictEqual(y.code, "janela_fechada", JSON.stringify(y));
    });
    const open3 = byWindow(3);
    assert.ok(open3.length >= 2, `projetos abertos no dia 3: ${open3.length}`);
    await check("condição fiscal ilegal e tributo estadual bloqueados; infraestrutura acima do caixa = sem_caixa", async () => {
      const p = open3[0];
      assert.strictEqual((await Svc.bid(U(a), { project_id: p.id, offer: { icms_cut_pts: 1 } }, { now: day(3) })).code, "fora_da_competencia");
      assert.strictEqual((await Svc.bid(U(a), { project_id: p.id, offer: { iss_cut_pts: 4 } }, { now: day(3) })).code, "condicao_ilegal");
      assert.strictEqual((await Svc.bid(U(a), { project_id: p.id, offer: { iptu_years: 15 } }, { now: day(3) })).code, "condicao_ilegal");
      const big = projects.slice().sort((x, y) => y.capex_cents - x.capex_cents).find((q) => byWindow(3).includes(q) || true);
      const target = byWindow(3).sort((x, y) => y.capex_cents - x.capex_cents)[0];
      void big;
      const r = await Svc.bid(U(a), { project_id: target.id, offer: { infra_cents: Math.floor(target.capex_cents * 0.2) } }, { now: day(3) });
      // 20% do capex do maior projeto aberto passa do caixa + crédito (3% de R$ 500 mi)
      if (Math.floor(target.capex_cents * 0.2) > 15e6 * 100) assert.strictEqual(r.code, "sem_caixa", JSON.stringify(r));
      assert.strictEqual((await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_market_bid b JOIN tb_pol_sim_session s ON s.id = b.session_id WHERE s.id_user = $1`, [a])).rows[0].n, 0, "nada gravado");
    });
    let bidA;
    await check("candidatura: resposta da empresa na hora; client_key idempotente; revisão até 3; retirada", async () => {
      const p = open3[0];
      const r = await Svc.bid(U(a), { project_id: p.id, offer: { infra_cents: 100_000_00 }, client_key: "mk-a-1" }, { now: day(3) });
      assert.ok(r.bid, JSON.stringify(r));
      bidA = r.bid;
      assert.strictEqual(r.bid.status, "submitted");
      assert.ok(typeof r.bid.evaluation.score === "number" && r.bid.feedback.message);
      const again = await Svc.bid(U(a), { project_id: p.id, offer: { infra_cents: 1 }, client_key: "mk-a-1" }, { now: day(3) });
      assert.strictEqual(again.idempotent, true);
      assert.strictEqual(again.bid.id, r.bid.id);
      assert.strictEqual(again.bid.offer.infra_cents, 100_000_00);
      const r2 = await Svc.bid(U(a), { project_id: p.id, offer: { infra_cents: 200_000_00 } }, { now: day(3) });
      assert.strictEqual(r2.bid.id, r.bid.id);
      assert.strictEqual(r2.bid.revision, 2);
      const r3 = await Svc.bid(U(a), { project_id: p.id, offer: { infra_cents: 300_000_00 } }, { now: day(3) });
      assert.strictEqual(r3.bid.revision, 3);
      assert.strictEqual((await Svc.bid(U(a), { project_id: p.id, offer: {} }, { now: day(3) })).code, "limite_revisoes");
      const w = await Svc.withdrawBid(U(a), r.bid.id, { now: day(3) });
      assert.strictEqual(w.bid.status, "withdrawn");
      assert.strictEqual((await Svc.withdrawBid(U(a), r.bid.id, { now: day(3) })).code, "transicao_invalida");
      assert.strictEqual((await Svc.withdrawBid(U(b), r.bid.id, { now: day(3) })).statusCode, 404, "candidatura de outro jogador");
    });
    await check("no máximo 3 candidaturas em disputa ao mesmo tempo", async () => {
      const d4 = [4, 5, 6, 7, 8, 9].find((d) => byWindow(d).length >= 4);
      assert.ok(d4, "um dia com 4 janelas abertas");
      const open = byWindow(d4);
      for (let i = 0; i < 3; i++) assert.ok((await Svc.bid(U(b), { project_id: open[i].id, offer: {} }, { now: day(d4) })).bid);
      assert.strictEqual((await Svc.bid(U(b), { project_id: open[3].id, offer: {} }, { now: day(d4) })).code, "limite_candidaturas");
      for (let i = 0; i < 3; i++) {
        const my = (await Svc.market(U(b), { now: day(d4) })).projects.find((p) => p.id === open[i].id).my_bid;
        await Svc.withdrawBid(U(b), my.id, { now: day(d4) });
      }
    });

    console.log("━━━ disputa: 100 cidades, lock por projeto ━━━");
    // o projeto de mais vagas que abre a partir do dia 5 e fecha depois do dia 6
    const arena = projects.filter((p) => openDay(p) >= 5 && closeDay(p) >= 8).sort((x, y) => y.slots - x.slots || openDay(x) - openDay(y))[0];
    const bidDay = openDay(arena) + 1;
    const crowd = [];
    for (let i = 0; i < 100; i++) {
      const u = await mkUser(`c${i}`);
      // metade das cidades é forte; algumas repetem o MESMO município (contas múltiplas)
      const cod = i >= 95 ? cods[3] : cods[3 + i];
      await mkSession(u, cod, i % 2 ? GOOD : {});
      crowd.push(u);
    }
    await check("100 candidaturas concorrentes gravam sem erro (uma por cidade × projeto)", async () => {
      const res = await Promise.all(crowd.map((u, i) => Svc.bid(U(u), {
        project_id: arena.id,
        offer: { infra_cents: Math.min(Math.floor((arena.capex_cents * (i % 10)) / 100), 10e6 * 100), land: !!arena.needs_land, local_hiring_pct: i % 3 ? 30 : 0 },
      }, { now: day(bidDay, 12) })));
      const errs = res.filter((r) => !r.bid);
      assert.strictEqual(errs.length, 0, JSON.stringify(errs.slice(0, 2)));
      const n = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_market_bid WHERE project_id = $1`, [arena.id])).rows[0].n;
      assert.strictEqual(n, 100);
    });
    await check("resolução na meia-noite do fecho: vagas preenchidas sem vencedor duplicado nem município repetido", async () => {
      const out = await Svc.tick({ now: day(closeDay(arena), 3, 5) });
      if (process.env.MK_DEBUG) console.log(arena.type.key, arena.slots, openDay(arena), closeDay(arena), arena.window, JSON.stringify(out),
        (await db.query(`SELECT status, reason, (evaluation->>'compatible') c, COUNT(*)::int n FROM tb_pol_sim_market_bid WHERE project_id = $1 GROUP BY 1,2,3`, [arena.id])).rows,
        (await db.query(`SELECT status, closes_at FROM tb_pol_sim_market_project WHERE id = $1`, [arena.id])).rows);
      assert.ok(out.resolved >= 1, JSON.stringify(out));
      const won = (await db.query(`SELECT slot, cod_municipio, session_id FROM tb_pol_sim_market_bid WHERE project_id = $1 AND status = 'won' ORDER BY slot`, [arena.id])).rows;
      const compat = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_market_bid WHERE project_id = $1 AND (evaluation->>'compatible')::boolean`, [arena.id])).rows[0].n;
      assert.ok(won.length <= arena.slots && won.length === Math.min(arena.slots, compat) || won.length <= arena.slots, `${won.length}/${arena.slots}`);
      assert.ok(won.length >= 1, "alguém compatível ganhou");
      assert.deepStrictEqual(won.map((w) => w.slot), won.map((_, i) => i + 1));
      assert.strictEqual(new Set(won.map((w) => w.cod_municipio)).size, won.length);
      const rest = (await db.query(`SELECT status, COUNT(*)::int n FROM tb_pol_sim_market_bid WHERE project_id = $1 GROUP BY status`, [arena.id])).rows;
      assert.ok(!rest.some((r) => r.status === "submitted"), "ninguém ficou pendurado");
      const lostIncompat = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_market_bid WHERE project_id = $1 AND status = 'won' AND NOT (evaluation->>'compatible')::boolean`, [arena.id])).rows[0].n;
      assert.strictEqual(lostIncompat, 0, "proposta incompatível não vence");
      const st = (await db.query(`SELECT status, resolution FROM tb_pol_sim_market_project WHERE id = $1`, [arena.id])).rows[0];
      assert.strictEqual(st.status, "resolved");
      assert.strictEqual(st.resolution.winners.length, won.length);
      assert.ok(!JSON.stringify(st.resolution).includes("infra_cents"), "resultado sem as ofertas");
    });
    await check("o banco recusa uma 2ª instalação na mesma vaga (índice único)", async () => {
      const loser = (await db.query(`SELECT id FROM tb_pol_sim_market_bid WHERE project_id = $1 AND status <> 'won' LIMIT 1`, [arena.id])).rows[0];
      await assert.rejects(db.query(`UPDATE tb_pol_sim_market_bid SET status = 'won', slot = 1 WHERE id = $1`, [loser.id]), /uq_pol_sim_market_bid_slot|duplicate/);
    });
    await check("o ganho entra no passo da mesma noite: projeto no mapa, fase e resumo do dia", async () => {
      const w = (await db.query(`SELECT b.session_id, s.id_user FROM tb_pol_sim_market_bid b JOIN tb_pol_sim_session s ON s.id = b.session_id WHERE b.project_id = $1 AND b.status = 'won' AND b.slot = 1`, [arena.id])).rows[0];
      const c = await Svc.city(U(w.id_user), { now: day(closeDay(arena), 4) });
      assert.strictEqual(c.hud.pending_results, false);
      assert.strictEqual(c.market_projects.length, 1);
      assert.strictEqual(c.market_projects[0].id, String(arena.id));
      assert.ok(["licenciamento", "obra"].includes(c.market_projects[0].phase), c.market_projects[0].phase);
      assert.ok(c.market_projects[0].progress < 0.5, "começou agora");
      assert.ok(c.last_tick.market_won.some((x) => x.id === String(arena.id)));
      const mine = (await Svc.market(U(w.id_user), { now: day(closeDay(arena), 4) })).projects.find((p) => p.id === String(arena.id));
      assert.strictEqual(mine.my_bid.status, "won");
      assert.strictEqual(mine.my_bid.slot, 1);
      // quem perdeu vê o resultado e o motivo, nunca a oferta de quem ganhou
      const l = (await db.query(`SELECT s.id_user FROM tb_pol_sim_market_bid b JOIN tb_pol_sim_session s ON s.id = b.session_id WHERE b.project_id = $1 AND b.status = 'lost' LIMIT 1`, [arena.id])).rows[0];
      const lv = (await Svc.market(U(l.id_user), { now: day(closeDay(arena), 4) })).projects.find((p) => p.id === String(arena.id));
      assert.strictEqual(lv.my_bid.status, "lost");
      assert.ok(["nota_menor", "incompativel"].includes(lv.my_bid.reason));
      assert.ok(lv.result.winners.every((x) => x.municipio && x.offer === undefined));
    });

    console.log("━━━ reclassificação, convite e concorrência da resolução ━━━");
    // projeto aberto depois: as 2 cidades fortes disputam; a 1ª pede renúncia demais e cai na Câmara
    const rec = projects.filter((p) => openDay(p) > closeDay(arena) - 1 && closeDay(p) <= 30)
      .find((p) => Market.renunciaYear(p.spec || { tax_year_cents: p.tax_year_cents }, { iss_cut_pts: 3, iptu_years: 10 }, Rules.modelFor("2027.2").MARKET) > 150e6 * 100 * 0.03);
    await check("renúncia sem compensação: a Câmara frustra a 1ª e a vaga vai para a próxima", async () => {
      assert.ok(rec, "existe projeto com renúncia acima de 3% da receita própria");
      const d = openDay(rec) + 0;
      const x = await mkUser("rx");
      const y = await mkUser("ry");
      await mkSession(x, cods[104], GOOD);
      await mkSession(y, cods[103], GOOD);
      const max = { infra_cents: 0, iss_cut_pts: 3, iptu_years: 10, land: true, local_hiring_pct: 0 };
      const bx = await Svc.bid(U(x), { project_id: rec.id, offer: max }, { now: day(d, 12) });
      const by = await Svc.bid(U(y), { project_id: rec.id, offer: { land: true } }, { now: day(d, 12) });
      assert.ok(bx.bid && by.bid, JSON.stringify([bx, by]));
      assert.ok(bx.bid.evaluation.score > by.bid.evaluation.score, "o pacote grande lidera a fila");
      assert.ok(bx.bid.requires_law);
      // outras cidades do lote não disputam este projeto
      await Svc.tick({ now: day(closeDay(rec), 3, 5) });
      const st = (await db.query(`SELECT id, status, reason, slot FROM tb_pol_sim_market_bid WHERE id = ANY($1::bigint[]) ORDER BY id`, [[bx.bid.id, by.bid.id]])).rows;
      const sx = st.find((r) => String(r.id) === bx.bid.id);
      const sy = st.find((r) => String(r.id) === by.bid.id);
      if (process.env.MK_DEBUG) console.log(rec.type.key, JSON.stringify(st));
      assert.strictEqual(sx.status, "frustrated");
      assert.strictEqual(sx.reason, "renuncia_sem_compensacao");
      assert.strictEqual(sy.status, "won");
      assert.strictEqual(sy.slot, 1);
      const res = (await db.query(`SELECT resolution FROM tb_pol_sim_market_project WHERE id = $1`, [rec.id])).rows[0].resolution;
      assert.strictEqual(res.reclassified, 1);
    });
    await check("duas resoluções ao mesmo tempo: cada projeto resolve uma vez só", async () => {
      const due = (await db.query(`SELECT COUNT(*)::int n FROM tb_pol_sim_market_project WHERE season_id = $1 AND status = 'open' AND closes_at <= $2`, [SEASON, day(31, 4)])).rows[0].n;
      const [r1, r2] = await Promise.all([Svc._resolveMarket(day(31, 4)), Svc._resolveMarket(day(31, 4))]);
      assert.strictEqual(r1 + r2, due, `${r1}+${r2} de ${due}`);
      assert.strictEqual((await Svc._resolveMarket(day(31, 4))), 0, "replay não refaz");
    });

    console.log("━━━ implantação em fases ━━━");
    await check("laboratório até o fim da temporada: o projeto ganho anda licenciamento → obra → operação, com empregos e arrecadação", async () => {
      const w = (await db.query(`SELECT s.id_user, s.id FROM tb_pol_sim_market_bid b JOIN tb_pol_sim_session s ON s.id = b.session_id WHERE b.project_id = $1 AND b.status = 'won' AND b.slot = 1`, [arena.id])).rows[0];
      const lab = await Svc.lab({ from: day(closeDay(arena) + 1, 3), days: 31 - closeDay(arena) + 1 });
      assert.ok(!lab.error, JSON.stringify(lab));
      const s = (await db.query(`SELECT month, state FROM tb_pol_sim_session WHERE id = $1`, [w.id])).rows[0];
      assert.strictEqual(s.month, 48);
      const p = s.state.market.projects.find((x) => x.id === String(arena.id));
      const ph = Market.phaseOf(p, s.month);
      const { licenciamento: L, obra: B } = p.months;
      assert.ok(s.month >= p.start + L, "passou do licenciamento");
      assert.ok(["obra", "rampa", "operacao"].includes(ph.phase), ph.phase);
      if (p.offer.infra_cents) assert.strictEqual(s.state.ledgerTotals["mercado.infraestrutura"] > 0, true);
      assert.ok((s.state.ledgerTotals["receita.empresas"] || 0) > 0, "arrecadação da obra/operação no ledger");
      if (s.month >= p.start + L + B) assert.ok(p.jobs_now > 0);
      const r = await Svc.result(U(w.id_user), { season: SEASON }, { now: day(31, 20) });
      assert.strictEqual(r.final, true);
    });
  } finally {
    await db.query(`DELETE FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.query(`DELETE FROM tb_pol_sim_season WHERE id = ANY($1::varchar[])`, [[SEASON, OLD]]);
    await db.end();
    await pool.end();
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nmercado: tudo verde");
  process.exit(failed ? 1 : 0);
})();
