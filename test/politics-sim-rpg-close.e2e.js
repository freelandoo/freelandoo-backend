// test/politics-sim-rpg-close.e2e.js — Simulador RPG, fatia A10 (fechamento da trilha A).
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-rpg-close.e2e.js
//
// Reset do dia 1 (temporada nova = estado novo; carreira, XP, guarda-roupa,
// aparência e patrimônio ficam), equipar alheio, entrada hostil nas rotas
// novas (setor, world-events, atributos, guarda-roupa, aparência), carga do
// world-events (consultas contadas; convites iguais aos da conta antiga) e
// invariantes RPG (desenvolvimento, atributos, XP, guarda-roupa) em todos
// os usuários no fim. Temporadas 2053-02/03 (não cruzam com as outras e2e).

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
  const W = require("../src/politics/simulator/wardrobe");
  const Market = require("../src/politics/simulator/market");
  const Svc = require("../src/services/PoliticsSimulatorService");
  const { fakeStatus } = require("./helpers/simFixture");
  const pool = require("../src/databases");
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  const mig = path.join(__dirname, "../src/databases/migrations");
  for (const f of fs.readdirSync(mig).filter((x) => /^7(5[2-9]|6\d)_politica_sim/.test(x)).sort()) await db.query(fs.readFileSync(path.join(mig, f), "utf8"));

  const stamp = Date.now();
  const users = [];
  const S1 = "2053-02";
  const S2 = "2053-03";
  const startOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1, 3)); };
  const endOf = (id) => { const [y, m] = id.split("-").map(Number); return new Date(Date.UTC(y, m, 1, 3)); };
  for (const id of [S1, S2]) {
    await db.query(`INSERT INTO tb_pol_sim_season (id, starts_at, ends_at, model_version) VALUES ($1,$2,$3,'2027.2') ON CONFLICT (id) DO NOTHING`, [id, startOf(id), endOf(id)]);
  }
  const model = Rules.modelFor("2027.2");
  const cods = (await db.query(`SELECT cod_municipio FROM tb_ibge_municipio ORDER BY cod_municipio LIMIT 10`)).rows.map((r) => r.cod_municipio);
  const feb = (d, h = 15, min = 0) => new Date(Date.UTC(2053, 1, d, h, min));
  const mar = (d, h = 15, min = 0) => new Date(Date.UTC(2053, 2, d, h, min));
  const U = (id) => ({ id_user: id });

  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Fecho ${tag}`, `simfc_${tag}_${stamp}@e2e.test`, `simfc_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  async function mkSession(idUser, cod, seasonId) {
    const snapshot = E.snapshotFromStatus(fakeStatus({ hospital: true }), model);
    const sd = E.seedFor(seasonId, cod);
    const state = E.initState(snapshot, sd, model);
    const decisions = E.validateDecisions({}, snapshot, state, model).decisions;
    const r = await db.query(
      `INSERT INTO tb_pol_sim_session (season_id, id_user, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1,$2,$3,$4,'2027.2',$5,$6,$7,0) RETURNING id`,
      [seasonId, idUser, cod, sd, snapshot, state, decisions]
    );
    return r.rows[0].id;
  }
  const salary = (id, cents, key) => db.query(
    `INSERT INTO tb_pol_sim_wallet_entry (id_user, season_id, kind, class, cents, dedup_key) VALUES ($1,$2,'salario','legitimo',$3,$4)`,
    [id, S1, String(cents), key]);
  const stateOf = async (id) => (await db.query(`SELECT state, month FROM tb_pol_sim_session WHERE id = $1`, [id])).rows[0];
  const xpOf = async (u) => (await db.query(`SELECT id, kind, code, xp, dedup_key, season_id, meta FROM tb_pol_sim_xp WHERE id_user = $1 ORDER BY id`, [u])).rows;

  // Conta as consultas dos clientes do pool (não as do `db` do teste).
  let queries = 0;
  const origQuery = Client.prototype.query;
  Client.prototype.query = function (...args) { if (this !== db) queries++; return origQuery.apply(this, args); };
  const counted = async (fn) => { queries = 0; const r = await fn(); return { r, n: queries }; };

  const ITEM = "acessorio_oculos";

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    const sa = await mkSession(a, cods[0], S1);
    await mkSession(b, cods[1], S1);
    await salary(a, 3_000_000, "salario:fc1");

    console.log("━━━ temporada 1: carreira, XP e guarda-roupa ━━━");
    let before = null;
    await check("compra, veste, aparência e XP de subida de setor na temporada 1", async () => {
      await Svc.me(U(a), { now: feb(1, 12) });
      assert.ok(!(await Svc.wardrobePurchase(U(a), { item: ITEM }, { now: feb(1, 12) })).error);
      assert.strictEqual((await Svc.wardrobeEquip(U(a), { slot: "acessorio", item: ITEM })).equipped.acessorio, ITEM);
      assert.strictEqual((await Svc.setAppearance(U(a), { skin: "pele_6" })).appearance.skin, "pele_6");
      await db.query(`UPDATE tb_pol_sim_session SET state = jsonb_set(state, '{dev,hospital}', $2::jsonb) WHERE id = $1`,
        [sa, JSON.stringify({ points: 2999, ref: 0, level: 3, last: null })]);
      await Svc.tick({ now: feb(2, 3, 5) });
      const xp = await xpOf(a);
      assert.ok(xp.some((r) => r.code === "setor_subiu" && r.season_id === S1), JSON.stringify(xp.map((r) => r.dedup_key)));
      const st = await stateOf(sa);
      assert.ok(st.state.dev.hospital.level >= 4);
      assert.ok((st.state.attrLog || []).length > 0, "a temporada 1 tem ledger de atributos");
      before = { xp, career: await Svc.career(U(a), { now: feb(2, 12) }), wardrobe: await Svc.wardrobe(U(a)), state: st.state };
    });

    console.log("━━━ carga do world-events ━━━");
    await check("world-events: ≤ 9 consultas (antes 12) e convites iguais aos da conta antiga (listProjects + listBids + _baseFit)", async () => {
      await Svc.market(U(a), { now: feb(2, 12) }); // cria os projetos da temporada (a leitura não cria)
      const { r, n } = await counted(() => Svc.worldEvents(U(a), { now: feb(2, 13) }));
      assert.ok(!r.error, r.error);
      assert.ok(n <= 9, `consultas: ${n}`);
      const season = { id: S1 };
      const s = await Svc._withSession((await db.query(`SELECT id, starts_at, ends_at, model_version FROM tb_pol_sim_season WHERE id = $1`, [S1])).rows[0], a, feb(2, 13), (x) => x);
      const now = feb(2, 13);
      const SimStorage = require("../src/storages/PoliticsSimStorage");
      const [projects, bids] = await Promise.all([SimStorage.listProjects(pool, season.id), SimStorage.listBids(pool, { sessionId: s.id })]);
      const bidOn = new Set(bids.map((x) => String(x.project_id)));
      const legacy = projects.filter((p) => !bidOn.has(String(p.id)) && now >= new Date(p.opens_at) && now < new Date(p.closes_at) && p.status === "open"
        && Svc._baseFit(s, p.spec, model).invited).map((p) => String(p.id));
      const fresh = (await Svc._openInvites(season, s, model, now)).map((i) => i.project_id);
      assert.deepStrictEqual(fresh, legacy);
      assert.ok(projects.length > 0, "a temporada tem projetos para comparar");
      // a resposta não muda entre duas leituras e ler não anda o jogo
      const again = await Svc.worldEvents(U(a), { now: feb(2, 13) });
      assert.deepStrictEqual(again, r);
    });
    await check("leitura de temporada já existente não escreve na tb_pol_sim_season (1 consulta)", async () => {
      const SimStorage = require("../src/storages/PoliticsSimStorage");
      const { r, n } = await counted(() => SimStorage.ensureSeason(pool, { id: S1, startsAt: startOf(S1), endsAt: endOf(S1) }, "2027.2"));
      assert.strictEqual(r.id, S1);
      assert.strictEqual(n, 1);
    });

    console.log("━━━ reset do dia 1 ━━━");
    let s2 = null;
    await check("temporada 2: estado novo (sem desenvolvimento, ledger nem caixa da 1); a 1 fica guardada", async () => {
      s2 = await mkSession(a, cods[0], S2);
      await Svc.tick({ now: mar(1, 3, 5) }); // fecha a sessão da temporada 1 e anda a 2
      await Svc.me(U(a), { now: mar(1, 15) });
      const st2 = await stateOf(s2);
      const fresh = E.initState(E.snapshotFromStatus(fakeStatus({ hospital: true }), model), E.seedFor(S2, cods[0]), model);
      assert.ok(st2.state.month <= 2, `mês da temporada 2: ${st2.state.month}`);
      for (const l of st2.state.attrLog || []) assert.ok(l.month <= st2.state.month, "ledger só da temporada 2");
      const h = st2.state.dev?.hospital;
      if (h) assert.notDeepStrictEqual(h, before.state.dev.hospital, "desenvolvimento não vem da temporada 1");
      assert.strictEqual(fresh.month, 0);
      const x2 = (await xpOf(a)).filter((r) => r.season_id === S2 && r.code === "setor_subiu");
      assert.strictEqual(x2.length, 0, "subida da temporada 1 não se repete na 2");
      const st1 = await stateOf(sa);
      assert.strictEqual(st1.state.dev.hospital.level, before.state.dev.hospital.level, "a sessão da 1 fica como estava");
    });
    await check("temporada 2: XP e conquistas, guarda-roupa, aparência e patrimônio da temporada 1 continuam", async () => {
      const xp = await xpOf(a);
      for (const r of before.xp) assert.ok(xp.some((x) => x.dedup_key === r.dedup_key), `XP perdido: ${r.dedup_key}`);
      const car = await Svc.career(U(a), { now: mar(1, 16) });
      assert.ok(Number.isFinite(car.profile.xp) && car.profile.xp >= before.career.profile.xp && car.profile.level >= before.career.profile.level, JSON.stringify({ antes: before.career.profile.xp, depois: car.profile.xp }));
      const w = await Svc.wardrobe(U(a));
      assert.ok(w.items.find((i) => i.key === ITEM).owned);
      assert.strictEqual(w.equipped.acessorio, ITEM);
      assert.deepStrictEqual(w.appearance, before.wardrobe.appearance);
      assert.ok(w.balance_cents >= before.wardrobe.balance_cents, "patrimônio não zera no dia 1");
      const r = await Svc.wardrobePurchase(U(a), { item: ITEM }, { now: mar(1, 16) });
      assert.strictEqual(r.idempotent, true, "comprada na temporada 1 = não cobra de novo na 2");
    });

    console.log("━━━ equipar alheio e entrada hostil ━━━");
    await check("B não veste a peça de A (409) nem por linha forjada no banco (volta ao padrão)", async () => {
      const r = await Svc.wardrobeEquip(U(b), { slot: "acessorio", item: ITEM });
      assert.strictEqual(r.statusCode, 409); assert.strictEqual(r.code, "nao_possui");
      await db.query(`INSERT INTO tb_pol_sim_wardrobe (id_user, equipped, appearance) VALUES ($1, $2, '{}'::jsonb)
                      ON CONFLICT (id_user) DO UPDATE SET equipped = EXCLUDED.equipped`, [b, JSON.stringify({ acessorio: ITEM, tronco: "tronco_fantasma" })]);
      const v = await Svc.wardrobe(U(b));
      assert.strictEqual(v.equipped.acessorio, null);
      assert.strictEqual(v.equipped.tronco, W.DEFAULT_EQUIPPED.tronco);
      assert.ok(!v.items.find((i) => i.key === ITEM).owned);
      // vestir outra coisa grava só o saneado (a peça alheia some da linha)
      await Svc.setAppearance(U(b), { skin: "pele_2" });
      const row = (await db.query(`SELECT equipped FROM tb_pol_sim_wardrobe WHERE id_user = $1`, [b])).rows[0].equipped;
      assert.notStrictEqual(row.acessorio, ITEM);
    });
    await check("rotas novas com entrada hostil = 4xx ou resposta normal, nunca exceção nem efeito", async () => {
      const bal0 = Ethics.balances((await db.query(`SELECT class, SUM(cents)::text AS cents FROM tb_pol_sim_wallet_entry WHERE id_user = $1 GROUP BY class`, [b])).rows);
      const hostile = ["__proto__", "constructor", "../../etc/passwd", "'; DROP TABLE tb_pol_sim_session; --", "<script>x</script>", "x".repeat(20000), "saude\u0000", "toString"];
      const calls = [];
      for (const h of hostile) {
        calls.push(() => Svc.sector(U(b), h, { now: mar(1, 16) }));
        calls.push(() => Svc.wardrobePurchase(U(b), { item: h }, { now: mar(1, 16) }));
        calls.push(() => Svc.wardrobeEquip(U(b), { slot: h, item: h }));
        calls.push(() => Svc.wardrobeEquip(U(b), { slot: "acessorio", item: h }));
        calls.push(() => Svc.setAppearance(U(b), { skin: h }));
        calls.push(() => Svc.setAppearance(U(b), { [h]: "pele_1" }));
      }
      for (const body of [null, [], 7, "x", { item: ["acessorio_oculos"] }, { item: { $gt: "" } }, JSON.parse('{"__proto__":{"item":"acessorio_oculos"}}'), { item: ITEM, client_key: { x: 1 }, price_cents: 0 }]) {
        calls.push(() => Svc.wardrobePurchase(U(b), body || undefined, { now: mar(1, 16) }));
        calls.push(() => Svc.wardrobeEquip(U(b), body || undefined));
        calls.push(() => Svc.setAppearance(U(b), body || undefined));
      }
      const nobody = await mkUser("n");
      calls.push(() => Svc.worldEvents(U(nobody), { now: mar(1, 16) }));
      calls.push(() => Svc.attributes(U(nobody), { now: mar(1, 16) }));
      calls.push(() => Svc.sector(U(nobody), "saude", { now: mar(1, 16) }));
      for (const c of calls) {
        let r;
        try { r = await c(); } catch (e) { assert.fail(`exceção: ${e.message}`); }
        if (r && r.statusCode) assert.ok(r.statusCode >= 400 && r.statusCode < 500, `status ${r.statusCode}: ${r.error}`);
      }
      assert.strictEqual(({}).item, undefined, "protótipo intacto");
      const bal1 = Ethics.balances((await db.query(`SELECT class, SUM(cents)::text AS cents FROM tb_pol_sim_wallet_entry WHERE id_user = $1 GROUP BY class`, [b])).rows);
      assert.deepStrictEqual(bal1, bal0, "nenhuma compra passou");
      assert.strictEqual((await Svc.worldEvents(U(nobody), { now: mar(1, 16) })).statusCode, 404);
    });
    await check("rotas /simulator/me/* exigem login; as que escrevem do RPG têm limite de taxa", async () => {
      const src = fs.readFileSync(path.join(__dirname, "../src/routes/politics.routes.js"), "utf8");
      const lines = src.split("\n").filter((l) => /router\.(get|post|put|delete)\("\/simulator\/me/.test(l));
      assert.ok(lines.length >= 20);
      for (const l of lines) assert.ok(/\bauthMiddleware\b/.test(l) && !/optionalAuthMiddleware/.test(l), l);
      for (const p of ["/simulator/me/wardrobe/purchases", "/simulator/me/wardrobe/equipped", "/simulator/me/appearance"]) {
        assert.ok(lines.some((l) => l.includes(`"${p}"`) && l.includes("rateLimit.politics")), p);
      }
    });

    console.log("━━━ invariantes RPG em todos ━━━");
    await check("desenvolvimento, atributos, XP, guarda-roupa e carteira limpos em todos os usuários", async () => {
      const sessions = (await db.query(`SELECT id, id_user, snapshot, state, model_version FROM tb_pol_sim_session WHERE season_id = ANY($1)`, [[S1, S2]])).rows;
      assert.ok(sessions.length >= 3);
      for (const s of sessions) {
        const m = Rules.modelFor(s.model_version);
        assert.deepStrictEqual(Inv.development(s.state, m), [], `dev ${s.id}`);
        assert.deepStrictEqual(Inv.attributes(s.snapshot, s.state, m), [], `atributos ${s.id}`);
        assert.deepStrictEqual(Inv.ledger(s.state), [], `ledger ${s.id}`);
      }
      for (const u of users) {
        const rows = (await db.query(`SELECT id, kind, class, cents::text AS cents, dedup_key FROM tb_pol_sim_wallet_entry WHERE id_user = $1`, [u])).rows;
        assert.deepStrictEqual(Inv.wallet(rows), [], `carteira ${u}`);
        assert.deepStrictEqual(Inv.xp(await xpOf(u), model.CAREER), [], `xp ${u}`);
        const v = await Svc.wardrobe(U(u));
        const owned = new Set(v.items.filter((i) => i.owned).map((i) => i.key));
        assert.deepStrictEqual(Inv.wardrobe(rows, { equipped: v.equipped, owned }, W), [], `guarda-roupa ${u}`);
      }
    });
  } finally {
    Client.prototype.query = origQuery;
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nTudo verde.");
  process.exit(failed ? 1 : 0);
})();
