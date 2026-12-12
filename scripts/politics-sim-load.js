// scripts/politics-sim-load.js — Simulador 3D, fatia A12: CARGA.
//
//   POLITICS_SIM_LAB=1 DATABASE_URL=postgres://…@127.0.0.1:55432/freelandoo_pol_e2e \
//     node scripts/politics-sim-load.js [N=10000] [temporada=2055-01] [noites=3]
//
// Num banco LOCAL e descartável (recusa Railway/produção): cria N usuários e N
// mandatos sintéticos (2027.2, municípios reais do cadastro IBGE, semente de
// cada um), 10% protocolam um PL, e mede:
//   • o lote da meia-noite por noite (duração, sessões/s, passadas de 60 s
//     que caberiam até o prazo das 02:00);
//   • p50/p95/p99 das rotas de leitura e escrita chamadas no serviço (sem a
//     rede/Express: é o custo de banco + regra), com concorrência;
//   • as invariantes do ledger público e da carteira em TODAS as sessões;
//   • o fecho da temporada (ranking congelado + promoção) com N linhas.
// Resultado em JSON no stdout (última linha) e um resumo legível antes.
require("dotenv").config();

const url = process.env.DATABASE_URL || "";
if (process.env.POLITICS_SIM_LAB !== "1" || process.env.NODE_ENV === "production" || /railway|rlwy\.net/i.test(url)
  || !/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error("[carga] só com POLITICS_SIM_LAB=1 e um Postgres LOCAL (127.0.0.1/localhost).");
  process.exit(1);
}
process.env.POLITICS_SWEEPER = "off";
process.env.LOG_LEVEL = process.env.LOG_LEVEL || "error";

const N = Number(process.argv[2] || 10000);
const SEASON = process.argv[3] || "2055-01";
const NIGHTS = Number(process.argv[4] || 3);
const CONC = Number(process.env.LOAD_CONCURRENCY || 10);
const SAMPLE = Number(process.env.LOAD_SAMPLE || 300);

const pct = (arr, p) => { if (!arr.length) return null; const a = [...arr].sort((x, y) => x - y); return Math.round(a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)] * 10) / 10; };
const stats = (arr) => ({ n: arr.length, p50: pct(arr, 50), p95: pct(arr, 95), p99: pct(arr, 99), max: pct(arr, 100) });

async function pmap(items, conc, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(conc, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}

(async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const E = require("../src/politics/simulator/engine");
  const Rules = require("../src/politics/simulator/rules");
  const Inv = require("../src/politics/simulator/invariants");
  const Svc = require("../src/services/PoliticsSimulatorService");
  const { fakeStatus } = require("../test/helpers/simFixture");
  const pool = require("../src/databases");
  const model = Rules.modelFor("2027.2");
  const out = { n: N, season: SEASON, nights: NIGHTS, concurrency: CONC, node: process.version, pool_max: pool.options?.max ?? null, at: new Date().toISOString() };
  const mig = path.join(__dirname, "../src/databases/migrations");
  for (const f of fs.readdirSync(mig).filter((x) => /^7(5[2-9]|6\d)_politica_sim/.test(x)).sort()) await pool.query(fs.readFileSync(path.join(mig, f), "utf8"));

  const [y, m] = SEASON.split("-").map(Number);
  const startOf = new Date(Date.UTC(y, m - 1, 1, 3));
  const endOf = new Date(Date.UTC(y, m, 1, 3));
  await pool.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [SEASON, startOf, endOf]);
  const day = (d, h = 3, min = 5) => new Date(Date.UTC(y, m - 1, d, h, min)); // 03:05 UTC = 00:05 de SP

  // ── semeadura (em lote) ───────────────────────────────────────────────────
  const tag = `load${SEASON.replace("-", "")}`;
  let t0 = Date.now();
  const have = (await pool.query(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_session WHERE season_id = $1`, [SEASON])).rows[0].n;
  if (have < N) {
    await pool.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento)
       SELECT 'Carga ' || g, $1 || '_' || g || '@carga.test', 'x', $1 || '_' || g, TRUE, '1990-01-01'
         FROM generate_series(1, $2::int) g
       ON CONFLICT DO NOTHING`, [tag, N]);
    const users = (await pool.query(`SELECT id_user FROM tb_user WHERE username LIKE $1 || '\\_%' ORDER BY id_user`, [tag])).rows.map((r) => r.id_user);
    const munis = (await pool.query(`SELECT cod_municipio, nome, uf FROM tb_ibge_municipio ORDER BY cod_municipio`)).rows;
    const snaps = new Map();
    const snapOf = (mu) => {
      if (!snaps.has(mu.cod_municipio)) {
        const st = fakeStatus({ hospital: true });
        st.municipio = { cod_municipio: mu.cod_municipio, nome: mu.nome, uf: mu.uf };
        snaps.set(mu.cod_municipio, E.snapshotFromStatus(st, model));
      }
      return snaps.get(mu.cod_municipio);
    };
    const CH = 500;
    for (let i = 0; i < users.length; i += CH) {
      const part = users.slice(i, i + CH);
      const cols = { u: [], c: [], seed: [], snap: [], state: [], dec: [] };
      part.forEach((u, k) => {
        const mu = munis[(i + k) % munis.length];
        const snapshot = snapOf(mu);
        const seed = E.seedFor(SEASON, mu.cod_municipio);
        const state = E.initState(snapshot, seed, model);
        cols.u.push(u); cols.c.push(mu.cod_municipio); cols.seed.push(seed);
        cols.snap.push(JSON.stringify(snapshot)); cols.state.push(JSON.stringify(state));
        cols.dec.push(JSON.stringify(E.validateDecisions({}, snapshot, state, model).decisions));
      });
      await pool.query(
        `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
         SELECT $1, u, c, s, '2027.2', sn::jsonb, st::jsonb, d::jsonb, 0
           FROM unnest($2::uuid[], $3::int[], $4::bigint[], $5::text[], $6::text[], $7::text[]) AS x(u, c, s, sn, st, d)
         ON CONFLICT DO NOTHING`,
        [SEASON, cols.u, cols.c, cols.seed, cols.snap, cols.state, cols.dec]);
    }
  }
  const ids = (await pool.query(`SELECT s.id_user FROM tb_pol_sim_session s WHERE s.season_id = $1 ORDER BY s.id LIMIT $2`, [SEASON, N])).rows.map((r) => r.id_user);
  out.seed_ms = Date.now() - t0;
  out.sessions = ids.length;
  out.state_bytes = (await pool.query(`SELECT AVG(pg_column_size(state))::int AS st, AVG(pg_column_size(snapshot))::int AS sn FROM tb_pol_sim_session WHERE season_id = $1`, [SEASON])).rows[0];
  console.log(`[carga] ${ids.length} mandatos em ${SEASON} (semeadura ${out.seed_ms} ms; estado ~${out.state_bytes.st} B, retrato ~${out.state_bytes.sn} B)`);

  const user = (id) => ({ id_user: id });
  const lat = {};
  const errs = {};
  const errSample = {};
  const time = async (name, fn) => { const a = process.hrtime.bigint(); const r = await fn(); (lat[name] = lat[name] || []).push(Number(process.hrtime.bigint() - a) / 1e6); if (r && r.error) { errs[name] = (errs[name] || 0) + 1; if (!errSample[name]) errSample[name] = `${r.statusCode} ${r.error}`; } if (r && r.statusCode >= 500) throw new Error(`${name}: ${r.error}`); return r; };

  // ── noites: 10% protocolam um PL no dia 1 (vota na 2ª noite) ─────────────
  const proposers = ids.filter((_, i) => i % 10 === 0);
  out.nights_run = [];
  for (let d = 1; d <= NIGHTS; d++) {
    if (d === 1) {
      await pmap(proposers, CONC, async (id) => {
        const r = await time("POST /me/proposals", () => Svc.propose(user(id), { kind: "pl", sector: "saude", changes: { actions: ["contratar_medicos"] } }, { now: day(1, 15) }));
        if (r.proposal) await time("POST /me/proposals/:id/submit", () => Svc.proposalAction(user(id), r.proposal.id, "submit", { now: day(1, 15, 30) }));
      });
    }
    const nightAt = day(d + 1);
    const a = Date.now();
    let passes = 0;
    let agg = { advanced: 0, voted: 0, failed: 0, locked: 0 };
    let published = false;
    while (!published && passes < 50) { // passadas de 60 s, como no relógio (a cada 10 min)
      const r = await Svc.tick({ now: new Date(nightAt.getTime() + passes * 600_000), budgetMs: 60_000 });
      passes++;
      for (const k of Object.keys(agg)) agg[k] += r[k] || 0;
      published = r.published;
      if (r.busy) break;
    }
    const ms = Date.now() - a;
    const night = { night: d, ms, passes, published, ...agg, sessions_per_s: Math.round((agg.advanced / (ms / 1000)) * 10) / 10 };
    out.nights_run.push(night);
    console.log(`[carga] noite ${d}: ${ms} ms, ${passes} passada(s), avançou ${agg.advanced}, votou ${agg.voted}, falhou ${agg.failed}, ${night.sessions_per_s} sessões/s${published ? ", publicado" : ", NÃO publicou"}`);
  }

  // ── p95 das rotas (amostra, com concorrência) ────────────────────────────
  const sample = ids.filter((_, i) => i % Math.max(1, Math.floor(ids.length / SAMPLE)) === 0).slice(0, SAMPLE);
  const readAt = day(NIGHTS + 1, 15);
  await pmap(sample, CONC, async (id) => {
    const u = user(id);
    await time("GET /me/city", () => Svc.city(u, { now: readAt }));
    await time("GET /me/sector/saude", () => Svc.sector(u, "saude", { now: readAt }));
    await time("GET /me/proposals", () => Svc.proposals(u, {}, { now: readAt }));
    await time("GET /me/news", () => Svc.news(u, {}, { now: readAt }));
    await time("GET /me/result", () => Svc.result(u, { season: SEASON }, { now: readAt }));
    await time("GET /me/career", () => Svc.career(u, { now: readAt }));
    await time("GET /me/market", () => Svc.market(u, { now: readAt }));
    await time("POST /me/preview", () => Svc.preview(u, { changes: { actions: ["contratar_medicos"] } }, { now: readAt }));
  });
  await pmap(Array.from({ length: SAMPLE }, (_, i) => i), CONC, async (i) => {
    await time("GET /ranking (nacional)", () => Svc.ranking({ scope: "nacional", season: SEASON, page: String(1 + (i % 20)) }, { now: readAt }));
  });
  out.endpoints_ms = Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, { ...stats(v), errors: errs[k] || 0, ...(errSample[k] ? { error_sample: errSample[k] } : {}) }]));
  console.log("[carga] latência no serviço (ms):");
  for (const [k, v] of Object.entries(out.endpoints_ms)) console.log(`   ${k.padEnd(32)} p50 ${v.p50}  p95 ${v.p95}  p99 ${v.p99}  (n=${v.n}${v.errors ? `, ${v.errors} erro(s): ${v.error_sample}` : ""})`);

  // ── invariantes em todas as sessões e carteiras ──────────────────────────
  t0 = Date.now();
  const bad = { ledger: 0, score: 0, wallet: 0, examples: [] };
  let last = 0;
  for (;;) {
    const r = await pool.query(`SELECT id, snapshot, state FROM tb_pol_sim_session WHERE season_id = $1 AND id > $2 ORDER BY id LIMIT 1000`, [SEASON, last]);
    if (!r.rows.length) break;
    for (const s of r.rows) {
      last = s.id;
      const l = Inv.ledger(s.state);
      const sc = Inv.score(E.scoreState(s.snapshot, s.state, model), model);
      if (l.length) { bad.ledger++; if (bad.examples.length < 5) bad.examples.push({ id: s.id, l: l.slice(0, 2) }); }
      if (sc.length) { bad.score++; if (bad.examples.length < 5) bad.examples.push({ id: s.id, sc }); }
    }
  }
  const w = await pool.query(`SELECT id, id_user, kind, class, cents::text AS cents FROM tb_pol_sim_wallet_entry WHERE id_user = ANY($1::uuid[])`, [ids]);
  const byU = {};
  for (const r of w.rows) (byU[r.id_user] = byU[r.id_user] || []).push(r);
  for (const rows of Object.values(byU)) if (Inv.wallet(rows).length) bad.wallet++;
  out.invariants = { ...bad, wallets: Object.keys(byU).length, ms: Date.now() - t0 };
  console.log(`[carga] invariantes: ledger ${bad.ledger} ruim, nota ${bad.score} ruim, carteira ${bad.wallet} ruim (${out.invariants.wallets} carteiras), ${out.invariants.ms} ms`);

  // ── fecho da temporada com N linhas (o mês é forçado ao fim só nesta temporada de carga) ──
  if (process.env.LOAD_CLOSE !== "0") {
    await pool.query(`UPDATE tb_pol_sim_session SET month = $2 WHERE season_id = $1`, [SEASON, model.months]);
    const a = Date.now();
    const closed = await Svc._closeSeasons(new Date(endOf.getTime() + 3600_000));
    out.close = { ms: Date.now() - a, seasons: closed, snapshot_rows: (await pool.query(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_ranking_snapshot WHERE season_id = $1`, [SEASON])).rows[0].n };
    console.log(`[carga] fecho da temporada: ${out.close.ms} ms, ${out.close.snapshot_rows} linhas no ranking congelado (${closed.join(", ") || "nada fechou"})`);
  }
  // Limpa o que criou (sessões abertas de uma temporada de carga atrasariam o
  // fecho de qualquer temporada posterior no mesmo banco). LOAD_KEEP=1 mantém.
  if (process.env.LOAD_KEEP !== "1") {
    await pool.query(`DELETE FROM tb_pol_sim_tick_run WHERE season_id = $1`, [SEASON]);
    // Em blocos (as cascatas de 10 mil usuários de uma vez passam do tempo de consulta do pool).
    for (;;) {
      const r = await pool.query(
        `DELETE FROM tb_user WHERE id_user IN (SELECT id_user FROM tb_user WHERE username LIKE $1 || '\\_%' LIMIT 500)`, [tag]);
      if (!r.rowCount) break;
    }
    await pool.query(`DELETE FROM tb_pol_sim_season WHERE id = $1`, [SEASON]).catch(() => {});
    console.log(`[carga] limpeza: temporada ${SEASON} e usuários ${tag}_* apagados (LOAD_KEEP=1 para manter)`);
  }
  console.log(JSON.stringify(out));
  await pool.end().catch(() => {});
})().catch((e) => { console.error(e); process.exit(1); });
