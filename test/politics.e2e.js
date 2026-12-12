// test/politics.e2e.js — Plataforma Política (migs 474/475) ponta a ponta.
//
//   npm run test:politics
//
// O que importa:
//   1. migrations idempotentes; a plataforma é UMA (singleton) e aceita a
//      vitrine nativa (Serviços/Produtos) sem membresia;
//   2. "minha cidade" = Estado + Município do perfil, casados com o IBGE;
//   3. o post/recado leva o tema e a cidade do autor; os recortes funcionam;
//   4. importar o mesmo ano duas vezes NÃO duplica observação;
//   5. o status sai dos dados (cinza sem dado) e o ranking lê o retrato;
//   6. regra versionada: v2 desativa a v1 e muda a cor sem apagar a história.
// Rede: SIDRA/SICONFI são dublês — nada sai para a internet.

require("dotenv").config();

const assert = require("node:assert");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Client } = require("pg");

const DB_URL = process.env.TEST_DATABASE_URL || "postgres://postgres:test@127.0.0.1:55432/freelandoo_test";
if (/railway|rlwy\.net|proxy\.rlwy/i.test(DB_URL)) {
  console.error("[guard] TEST_DATABASE_URL parece produção (railway). Abortando.");
  process.exit(1);
}
process.env.DATABASE_URL = DB_URL;
process.env.POLITICS_SWEEPER = "off";
delete process.env.PORTAL_TRANSPARENCIA_API_KEY;

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err: err.message });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

const SP = 3550308;
const RIO = 3304557;
const SMALL = 1100015; // Alta Floresta D'Oeste (RO): sem nada no dublê

async function main() {
  console.log("━━━ migrations (2×: idempotente) ━━━");
  for (let i = 0; i < 2; i++) {
    execFileSync(process.execPath, ["run-migrations.js"], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, DATABASE_URL: DB_URL },
      stdio: i === 0 ? "inherit" : "ignore",
    });
  }

  // Dublês de rede ANTES do service ler as funções (ele lê na hora da chamada).
  const siconfi = require("../src/integrations/politics/siconfi");
  const sidra = require("../src/integrations/politics/sidra");
  let siconfiCalls = 0;
  siconfi.fetchCity = async (cod) => {
    siconfiCalls += 1;
    if (cod !== SP) return null;
    return {
      year: 2025,
      observations: [
        { key: "fis.receita_total", value: 1000, year: 2025, source_ref: "dublê" },
        { key: "fis.transf_total", value: 600, year: 2025 },
        { key: "fis.transf_uniao", value: 160, year: 2025 },
        { key: "fis.emendas_especiais", value: 20, year: 2025 },
        { key: "dep.total", value: 60, year: 2025 },
        { key: "fis.resultado", value: 5, year: 2025 },
        { key: "fis.investimento_pct", value: 12, year: 2025 },
        { key: "spend.shows", value: 50, year: 2025 },
      ],
    };
  };
  sidra.fetchAll = async ({ scope }) => {
    const rows = [
      { cod: SP, key: "pop", year: 2025, value: 1000, source_ref: "dublê" },
      { cod: SP, key: "pop", year: 2023, value: 1000 },
      { cod: SP, key: "eco.pib", year: 2023, value: 5_000_000 },
      { cod: SP, key: "edu.alfabetizacao", year: 2022, value: 97.4 },
      { cod: SP, key: "san.agua", year: 2022, value: 99.2 },
      { cod: SP, key: "san.esgoto", year: 2022, value: 95.2 },
      { cod: SP, key: "san.lixo", year: 2022, value: 99.7 },
      { cod: RIO, key: "edu.alfabetizacao", year: 2022, value: 80 },
      { cod: RIO, key: "san.agua", year: 2022, value: 70 },
      { cod: RIO, key: "san.esgoto", year: 2022, value: 40 },
      { cod: RIO, key: "san.lixo", year: 2022, value: 80 },
    ];
    return { observations: scope === "all" ? rows : rows.filter((r) => r.cod === Number(scope)), errors: [] };
  };

  const PoliticsService = require("../src/services/PoliticsService");
  const CommunityService = require("../src/services/CommunityService");
  const { getVitrineCommunity } = require("../src/utils/vitrineCommunity");
  const pool = require("../src/databases");

  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  const stamp = Date.now();
  const users = [];
  async function mkUser(tag) {
    const r = await db.query(
      `INSERT INTO public.tb_user (nome, email, senha, username, ativo, data_nascimento)
            VALUES ($1, $2, 'x', $3, TRUE, '1990-01-01') RETURNING id_user`,
      [`Pol ${tag}`, `pol_${tag}_${stamp}@e2e.test`, `pol_${tag}_${stamp}`]
    );
    users.push(r.rows[0].id_user);
    return { id_user: r.rows[0].id_user };
  }

  let platform;
  try {
    const ana = await mkUser("ana");
    const bia = await mkUser("bia");

    console.log("━━━ plataforma ━━━");
    await check("singleton + vitrine nativa aceita a plataforma", async () => {
      const a = await PoliticsService.getPlatform();
      const b = await PoliticsService.getPlatform();
      assert.ok(a.community?.id_profile);
      assert.strictEqual(a.community.id_profile, b.community.id_profile);
      platform = a.community;
      const n = await db.query(`SELECT COUNT(*)::int AS n FROM tb_profile WHERE community_kind='politics' AND deleted_at IS NULL`);
      assert.strictEqual(n.rows[0].n, 1);
      const v = await getVitrineCommunity(pool, platform.id_profile);
      assert.strictEqual(v?.kind, "politics");
      const flag = await db.query(`SELECT is_enabled FROM tb_feature_flag WHERE flag_key='politica'`);
      assert.strictEqual(flag.rows[0]?.is_enabled, true);
    });

    console.log("━━━ minha cidade = a do perfil ━━━");
    const setProfileCity = (u, estado, municipio) =>
      db.query(`UPDATE tb_user SET estado=$2, municipio=$3 WHERE id_user=$1`, [u.id_user, estado, municipio]);
    await check("sem cidade no perfil = null; com cidade casa o IBGE (acento/caixa)", async () => {
      await setProfileCity(ana, null, null);
      const none = await PoliticsService.getResidence(ana);
      assert.strictEqual(none.residence, null);
      await setProfileCity(ana, "sp", "sao paulo");
      const ok = await PoliticsService.getResidence(ana);
      assert.strictEqual(ok.residence.cod_municipio, SP);
      assert.strictEqual(ok.profile.municipio, "sao paulo");
      await setProfileCity(ana, "SP", "São Paulo");
      assert.strictEqual((await PoliticsService.getResidence(ana)).residence.cod_municipio, SP);
    });
    await check("cidade que não existe na UF = null (sem chute)", async () => {
      await setProfileCity(bia, "SP", "Rio de Janeiro");
      assert.strictEqual((await PoliticsService.getResidence(bia)).residence, null);
      const sim = await PoliticsService.simulator(bia);
      assert.strictEqual(sim.starting_municipio, null);
    });

    console.log("━━━ feed: tema e cidade ━━━");
    await check("recado leva tema + cidade; recortes filtram", async () => {
      await setProfileCity(bia, "RJ", "Rio de Janeiro");
      const r1 = await CommunityService.createRecado(ana, { id_profile: platform.id_profile }, { body: `saúde SP ${stamp}`, topic: "saude" });
      assert.ok(r1.ok, JSON.stringify(r1));
      const r2 = await CommunityService.createRecado(bia, { id_profile: platform.id_profile }, { body: `eco RIO ${stamp}`, topic: "economia" });
      assert.ok(r2.ok, JSON.stringify(r2));
      const row = await db.query(`SELECT topic, cod_municipio FROM tb_community_feed_item WHERE id=$1`, [r1.id]);
      assert.deepStrictEqual(row.rows[0], { topic: "saude", cod_municipio: SP });

      const list = (viewer, query) => CommunityService.getFeedPosts({ id_profile: platform.id_profile }, query, viewer);
      const saude = await list(ana, { topic: "saude" });
      assert.ok(saude.items.every((i) => i.caption !== `eco RIO ${stamp}`));
      assert.ok(saude.items.some((i) => i.caption === `saúde SP ${stamp}`));
      const mine = await list(bia, { scope: "my_city" });
      assert.ok(mine.items.some((i) => i.caption === `eco RIO ${stamp}`));
      assert.ok(mine.items.every((i) => i.caption !== `saúde SP ${stamp}`));
    });

    console.log("━━━ observatório ━━━");
    await check("importar o mesmo lote 2× não duplica", async () => {
      await PoliticsService.importSidra("all");
      await PoliticsService.importSidra("all");
      const n = await db.query(`SELECT COUNT(*)::int AS n FROM tb_pol_observation WHERE cod_municipio=$1 AND indicator_key='pop' AND period=2025`, [SP]);
      assert.strictEqual(n.rows[0].n, 1);
    });
    await check("página universal: SP com dado, cidade sem dado = cinza", async () => {
      const sp = await PoliticsService.getMunicipio(String(SP));
      assert.strictEqual(sp.municipio.uf, "SP");
      assert.strictEqual(sp.header.receita_total.value, 1000);
      assert.strictEqual(sp.header.pib_pc.value, 5000);
      const dep = sp.areas.find((a) => a.key === "dependencia");
      assert.strictEqual(dep.color, "red"); // 60% > 50%
      assert.strictEqual(sp.amendments.pct_das_transferencias_uniao, 12.5);
      const shows = sp.spending.items.find((i) => i.key === "spend.shows");
      assert.strictEqual(shows.pct_receita, 5);
      const callsBefore = siconfiCalls;
      await PoliticsService.getMunicipio(String(SP)); // em cache: não busca de novo
      assert.strictEqual(siconfiCalls, callsBefore);

      const small = await PoliticsService.getMunicipio(String(SMALL));
      assert.strictEqual(small.overall.color, "gray");
      assert.ok(small.areas.every((a) => a.color === "gray"));
      const bad = await PoliticsService.getMunicipio("abc");
      assert.strictEqual(bad.statusCode, 400);
    });
    await check("ranking lê o retrato e deixa cinza de fora", async () => {
      await PoliticsService.getMunicipio(String(RIO));
      const r = await PoliticsService.ranking({ limit: 100 });
      const cods = r.items.map((i) => i.cod_municipio);
      assert.ok(cods.includes(SP));
      assert.ok(!cods.includes(SMALL));
      assert.ok(cods.indexOf(SP) < cods.indexOf(RIO) || !cods.includes(RIO));
      const rj = await PoliticsService.ranking({ uf: "RJ" });
      assert.ok(rj.items.every((i) => i.uf === "RJ"));
    });
    await check("regra versionada: v2 muda a cor, v1 fica na história", async () => {
      const before = await PoliticsService.getMunicipio(String(SP));
      assert.strictEqual(before.areas.find((a) => a.key === "dependencia").color, "red");
      const admin = { id_user: ana.id_user };
      const r = await PoliticsService.setRule(admin, "dep.total", { green: 70, yellow: 80, note: "e2e" });
      assert.ok(r.version >= 2, JSON.stringify(r));
      assert.ok(r.history.some((h) => h.version === 1 && !h.is_active));
      const after = await PoliticsService.getMunicipio(String(SP));
      assert.strictEqual(after.areas.find((a) => a.key === "dependencia").color, "green");
      const bad = await PoliticsService.setRule(admin, "dep.total", { green: 90, yellow: 10 });
      assert.ok(bad.error);
      // devolve o padrão para a próxima rodada da suíte
      await PoliticsService.setRule(admin, "dep.total", { green: 25, yellow: 50, note: "e2e volta" });
    });
    await check("busca por nome sem acento e por UF", async () => {
      const r = await PoliticsService.searchMunicipios({ q: "sao paulo" });
      assert.strictEqual(r.items[0].cod_municipio, SP);
      const uf = await PoliticsService.searchMunicipios({ uf: "AC", limit: 50 });
      assert.ok(uf.items.length > 10 && uf.items.every((i) => i.uf === "AC"));
    });
    await check("simulador: cidade inicial = residência; fontes listadas", async () => {
      const s = await PoliticsService.simulator(ana);
      assert.strictEqual(s.starting_municipio.cod_municipio, SP);
      assert.strictEqual(s.levels.length, 5);
      const src = await PoliticsService.sources();
      assert.strictEqual(src.sources.find((x) => x.key === "portal_transparencia").status, "needs_key");
    });
    await check("simulador: inscrição na residência, relógio preguiçoso e decisões (mig 751)", async () => {
      const Sim = require("../src/services/PoliticsSimulatorService");
      const { seasonOf } = require("../src/politics/simulator/season");
      const day1 = seasonOf(new Date()).startsAt;
      const at = (days) => new Date(day1.getTime() + days * 86400000);
      // cidade sem receita no dublê = não monta orçamento; sem cidade = não inscreve
      const noMoney = await Sim.enroll(bia, { now: at(1) });
      assert.strictEqual(noMoney.code, "sem_dados_fiscais");
      await setProfileCity(bia, "SP", "Rio de Janeiro");
      const noCity = await Sim.enroll(bia, { now: at(1) });
      assert.strictEqual(noCity.code, "sem_cidade");
      // inscrição no dia 1 (≈ mês 1) e 2ª chamada devolve a mesma sessão
      const a = await Sim.enroll(ana, { now: at(1) });
      assert.ok(!a.error, a.error);
      assert.strictEqual(a.session.cod_municipio, SP);
      const b = await Sim.enroll(ana, { now: at(1) });
      assert.strictEqual(b.session.id, a.session.id);
      const n = await db.query(`SELECT COUNT(*)::int AS n FROM tb_pol_sim_session WHERE id_user=$1`, [ana.id_user]);
      assert.strictEqual(n.rows[0].n, 1);
      // nunca escreve no observatório
      const obsBefore = await db.query(`SELECT COUNT(*)::int AS n FROM tb_pol_observation`);
      // decisão inválida recusa; válida grava e vale dali para a frente
      const bad = await Sim.decide(ana, { shares: { educacao: 99 } }, { now: at(1) });
      assert.ok(bad.error);
      const edu = a.session.budget.educacao.share + 2;
      const ok = await Sim.decide(ana, { shares: { educacao: edu }, programs: ["saude_familia"] }, { now: at(1) });
      assert.ok(!ok.error, ok.error);
      assert.strictEqual(ok.session.decisions.shares.educacao, edu);
      // 10 dias depois o relógio alcança o mês-alvo ao ler; ler de novo não anda
      const m1 = await Sim.me(ana, { now: at(10) });
      assert.strictEqual(m1.session.month, m1.session.target_month);
      assert.ok(m1.session.month >= 14 && m1.session.month <= 16, `mês ${m1.session.month}`);
      assert.ok(m1.session.programs.saude_familia, "programa ligado");
      const m2 = await Sim.me(ana, { now: at(10) });
      assert.deepStrictEqual(m2.session.result, m1.session.result);
      const row = await db.query(`SELECT month, score, audit_hash FROM tb_pol_sim_session WHERE id=$1`, [a.session.id]);
      assert.strictEqual(row.rows[0].month, m1.session.month);
      assert.strictEqual(row.rows[0].audit_hash, m1.session.result.auditHash);
      const obsAfter = await db.query(`SELECT COUNT(*)::int AS n FROM tb_pol_observation`);
      assert.strictEqual(obsAfter.rows[0].n, obsBefore.rows[0].n);
      // último minuto da temporada: 47 de 48 meses (o 48º fecha na virada)
      const lastMinute = new Date(seasonOf(new Date()).endsAt.getTime() - 60000);
      const end = await Sim.me(ana, { now: lastMinute });
      assert.strictEqual(end.session.month, 47);
      assert.strictEqual(Sim.model().programs.length, 8);
    });
    await check("simulador: o relógio empurra quem não abre e fecha a temporada encerrada", async () => {
      const Sim = require("../src/services/PoliticsSimulatorService");
      const { seasonOf } = require("../src/politics/simulator/season");
      const day1 = seasonOf(new Date()).startsAt;
      const at = (days) => new Date(day1.getTime() + days * 86400000);
      const caio = await mkUser("caio");
      await setProfileCity(caio, "SP", "São Paulo");
      const e = await Sim.enroll(caio, { now: at(1) });
      assert.ok(!e.error, e.error);
      const m0 = e.session.month;
      // a sessão da Ana vira de uma temporada passada, parada no mês 47
      await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version)
                      VALUES ('2000-01', '2000-01-01T03:00Z', '2000-02-01T03:00Z', '2027.1') ON CONFLICT DO NOTHING`);
      await db.query(`UPDATE tb_pol_sim_session SET season_id='2000-01' WHERE id_user=$1`, [ana.id_user]);
      const t = await Sim.tick({ now: at(10) });
      assert.ok(t.advanced >= 1 && t.closed >= 1, JSON.stringify(t));
      const rows = await db.query(
        `SELECT id_user, season_id, month, score, audit_hash, (state->>'month')::int AS sm FROM tb_pol_sim_session WHERE id_user = ANY($1::uuid[])`,
        [[ana.id_user, caio.id_user]]
      );
      const byUser = Object.fromEntries(rows.rows.map((r) => [r.id_user, r]));
      assert.strictEqual(byUser[ana.id_user].month, 48, "temporada encerrada fecha nos 48 meses");
      assert.strictEqual(byUser[ana.id_user].sm, 48);
      assert.ok(byUser[ana.id_user].audit_hash);
      assert.ok(byUser[caio.id_user].month > m0 && byUser[caio.id_user].month >= 14, `caio no mês ${byUser[caio.id_user].month}`);
      // o mesmo tique de novo não anda nada
      const again = await Sim.tick({ now: at(10) });
      assert.strictEqual(again.advanced + again.closed, 0, JSON.stringify(again));
      await db.query(`DELETE FROM tb_pol_sim_session WHERE season_id='2000-01'`);
      await db.query(`DELETE FROM tb_pol_sim_season WHERE id='2000-01'`);
    });
  } finally {
    if (users.length) {
      await db.query(`DELETE FROM tb_community_feed_item WHERE id_author_user = ANY($1::uuid[])`, [users]);
      await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    }
    await db.end();
    await pool.end().catch(() => {});
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} ok`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
