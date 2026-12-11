// Runas v2 F8 (mig 489): CONFIG CENTRAL DE DESIGN e PAINEL DE ECONOMIA.
// Config: versão por versão com antes/depois e quem mudou, conflito de versão (dois admins → um entra), faixa,
// "só sobe"/"só amplia", confirmação para o que muda a leitura do que já existe, a regra passa a usar o número
// novo (mercado recusa abaixo do mínimo novo; casas abertas sobem) e nenhuma linha de jogador é reescrita.
// Economia: os números batem com o banco (personagens por estado/origem, anunciados, donos, mercado, moedas).
// EXCLUSIVAMENTE banco local descartável (o schema public é recriado):
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:55432/mm_eco_test node test/meu-mundo-economia.e2e.js
const target = process.env.TEST_DATABASE_URL;
let parsed;
try { parsed = new URL(target); } catch { /* guard below */ }
if (!parsed || !["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/mm_eco_test") {
  console.error("Use somente TEST_DATABASE_URL local com banco descartável mm_eco_test.");
  process.exit(2);
}
process.env.DATABASE_URL = target;
process.env.DATABASE_SSL = "false";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const key = () => crypto.randomUUID();
let checks = 0;
function check(name, condition, info = "") { assert.ok(condition, name + (info ? " — " + info : "")); checks++; console.log(`✓ ${name}`); }

async function bootstrap(pool) {
  await pool.query(`DROP SCHEMA public CASCADE`);
  await pool.query(`CREATE SCHEMA public`);
  await pool.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT, is_minor BOOLEAN NOT NULL DEFAULT FALSE)`);
  await pool.query(`CREATE TABLE tb_profile (id_profile UUID PRIMARY KEY DEFAULT gen_random_uuid(), id_user UUID, display_name TEXT,
                    avatar_url TEXT, is_user_account BOOLEAN DEFAULT FALSE, deleted_at TIMESTAMPTZ NULL)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  const dir = path.join(__dirname, "../src/databases/migrations");
  for (const file of fs.readdirSync(dir).filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f)).sort()) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    await pool.query(sql);
    if (file.startsWith("489_")) await pool.query(sql); // idempotente
  }
  await require("./helpers/mmCharSale").charSaleTables(pool); // A7: trava de garantia lê o pedido e a garantia
}

async function main() {
  const pool = require("../src/databases");
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Chars = require("../src/services/MeuMundoCharacterService");
  const Market = require("../src/services/MeuMundoMarketService");
  const Cfg = require("../src/services/MeuMundoDesignConfigService");
  const Eco = require("../src/services/MeuMundoEconomyService");
  const M = require("../src/utils/mmItems/rules/market");
  const RV = require("../src/utils/mmItems/rules/runesV2");
  const D = require("../src/utils/mmItems/rules/durability");
  try {
    await bootstrap(pool);
    const A = key(), S = key(), B = key();
    const nick = { [A]: "admin1", [S]: "vendedora", [B]: "comprador" };
    for (const u of [A, S, B]) {
      await pool.query(`INSERT INTO tb_user VALUES ($1, $2, $3, FALSE)`, [u, nick[u], `${nick[u]}@mm.test`]);
      await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [u]);
      await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'raposa', 'f') ON CONFLICT DO NOTHING`, [u]);
      await Life.peek(u);
      await pool.query(`INSERT INTO tb_mm_player (id_user, nickname) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [u, nick[u]]);
    }

    // ── config: começa no padrão do código
    let g = await Cfg.get();
    check("sem versão gravada: versão 0 e tudo no padrão", g.version === 0 && g.entries.every((e) => !e.changed));
    check("registro cobre engastes, afinidades, custos, desgaste, saque e mercado",
      ["sockets", "affinity", "costs", "wear", "care", "drop", "market"].every((grp) => g.entries.some((e) => e.group === grp)));

    // ── faixa e número desconhecido
    let r = await Cfg.save(A, { baseVersion: 0, changes: { "market.FEE_PCT": 80 } });
    check("taxa acima de 50%: recusada", r.code === "invalid" && r.errors[0].code === "range");
    r = await Cfg.save(A, { baseVersion: 0, changes: { "market.nada": 1 } });
    check("número fora do registro: recusado", r.code === "invalid" && r.errors[0].code === "unknown");
    r = await Cfg.save(A, { baseVersion: 0, changes: { "market.FEE_PCT": M.DESIGN.FEE_PCT } });
    check("valor igual ao de hoje: nada mudou", r.code === "nothing");

    // ── versão 1: mercado (só futuro)
    const tier = M.priceTier("garras");
    const oldMin = M.DESIGN.PRICE_MIN[tier];
    r = await Cfg.save(A, { baseVersion: 0, changes: { [`market.PRICE_MIN.${tier}`]: oldMin + 20, "market.FEE_PCT": 15 }, note: "teste de preço" });
    check("versão 1 gravada", !r.error && r.version === 1, JSON.stringify(r.error || r.code));
    check("a regra já usa o número novo", M.DESIGN.PRICE_MIN[tier] === oldMin + 20 && M.DESIGN.FEE_PCT === 15);
    const h1 = r.history[0];
    check("histórico: antes/depois, quem e a nota", h1.version === 1 && h1.by === "admin1" && h1.note === "teste de preço"
      && h1.changes.some((c) => c.key === "market.FEE_PCT" && c.before === 10 && c.after === 15));
    const row1 = (await pool.query(`SELECT overrides, id_user, acked FROM tb_mm_design_config WHERE version = 1`)).rows[0];
    check("banco guarda o conjunto inteiro trocado e o autor", row1.overrides["market.FEE_PCT"] === 15 && row1.id_user === A && row1.acked === false);

    // ── concorrência: dois admins em cima da versão 1 → só um entra
    const [c1, c2] = await Promise.all([
      Cfg.save(A, { baseVersion: 1, changes: { "market.EARN.WIN": 2 } }),
      Cfg.save(S, { baseVersion: 1, changes: { "market.EARN.WIN": 3 } }),
    ]);
    const okCount = [c1, c2].filter((x) => !x.error).length;
    check("dois saves na mesma versão: só um entra", okCount === 1 && [c1, c2].some((x) => x.code === "conflict"), JSON.stringify([c1.code, c2.code]));
    r = await Cfg.save(A, { baseVersion: 1, changes: { "market.EARN.WIN": 4 } });
    check("versão velha: conflito com a versão atual", r.code === "conflict" && r.version === 2);

    // ── o mercado recusa abaixo do mínimo novo
    for (let i = 0; i < 2; i++) await Chars.testGrant(S, { species: "garras" });
    const cap = (await Chars.list(S)).characters.list.find((x) => x.status === "capsule");
    check("vendedora tem um congelado", !!cap);
    check("anúncio no mínimo ANTIGO: recusado pelo mínimo novo", (await Market.list(S, { key: key(), character: cap.id, price: oldMin })).code === "price");
    const ok = await Market.list(S, { key: key(), character: cap.id, price: oldMin + 20 });
    check("anúncio no mínimo novo: ok", !ok.error, JSON.stringify(ok.code));

    // ── "current": casas por classe e afinidade pedem confirmação, só sobem/ampliam
    const before = RV.DESIGN.socketsByRank.E;
    r = await Cfg.save(A, { baseVersion: 2, changes: { "runes.socketsByRank.E": before + 1 } });
    check("abrir casa da classe E sem confirmar: pede confirmação", r.code === "ack" && r.keys.includes("runes.socketsByRank.E"));
    check("e nada foi aplicado", RV.DESIGN.socketsByRank.E === before);
    r = await Cfg.save(A, { baseVersion: 2, changes: { "runes.socketsByRank.E": before + 1, "affinity.def": ["def", "util"] }, ack: true });
    check("com confirmação: versão 3", !r.error && r.version === 3, JSON.stringify(r.code));
    check("casas e afinidade novas valem", RV.DESIGN.socketsByRank.E === before + 1 && RV.fits && RV.AFFINITY.def.includes("util"));
    check("histórico marca a versão confirmada", r.history[0].acked === true && r.history[0].changes.every((c) => c.effect === "current"));
    r = await Cfg.save(A, { baseVersion: 3, changes: { "runes.socketsByRank.E": before }, ack: true });
    check("fechar casa (voltar ao padrão): recusado", r.code === "invalid" && r.errors.some((e) => e.code === "onlyUp"));
    r = await Cfg.save(A, { baseVersion: 3, changes: { "affinity.def": ["def"] }, ack: true });
    check("estreitar afinidade: recusado", r.code === "invalid" && r.errors.some((e) => e.code === "onlyWiden"));

    // ── nenhuma linha de jogador foi reescrita pela config
    const charsBefore = (await pool.query(`SELECT md5(string_agg(id_character::text || status || origin, ',' ORDER BY id_character)) AS h FROM tb_mm_character`)).rows[0].h;
    r = await Cfg.save(A, { baseVersion: 3, changes: { "wear.coinsPerPoint": 0.5, "drop.eliteChance": 0.05 } });
    check("versão 4 (desgaste/saque, só futuro): sem confirmação", !r.error && r.version === 4);
    const charsAfter = (await pool.query(`SELECT md5(string_agg(id_character::text || status || origin, ',' ORDER BY id_character)) AS h FROM tb_mm_character`)).rows[0].h;
    check("personagens iguais depois da troca", charsBefore === charsAfter);
    check("desgaste e saque usam o número novo", D.DESIGN.coinsPerPoint === 0.5 && RV.DROP.eliteChance === 0.05);

    // ── outra instância do servidor: aplica a versão do banco no refresh
    const C = require("../src/utils/mmItems/rules/designConfig");
    C.apply({});
    check("(simulação de instância nova: padrão do código)", M.DESIGN.FEE_PCT === 10);
    const vBefore = Cfg.appliedVersion();
    // outra instância gravou a versão 5: este processo pega no refresh
    await pool.query(`INSERT INTO tb_mm_design_config (version, overrides, changes) SELECT 5, overrides, '[]'::jsonb FROM tb_mm_design_config WHERE version = 4`);
    await Cfg.refresh();
    check("refresh aplica a última versão do banco", Cfg.appliedVersion() === 5 && vBefore === 4 && M.DESIGN.FEE_PCT === 15 && D.DESIGN.coinsPerPoint === 0.5);

    // ── nota longa
    r = await Cfg.save(A, { baseVersion: 5, changes: { "market.OPEN_MAX": 6 }, note: "x".repeat(501) });
    check("nota acima de 500: recusada", r.code === "note");

    // ── economia: números do banco
    const e = await Eco.overview();
    const dbCount = async (sql, p = []) => Number((await pool.query(sql, p)).rows[0].n);
    const realTotal = await dbCount(`SELECT COUNT(*)::int AS n FROM tb_mm_character WHERE origin <> 'admin_test'`);
    const testTotal = await dbCount(`SELECT COUNT(*)::int AS n FROM tb_mm_character WHERE origin = 'admin_test'`);
    check("população real = banco (sem os de teste)", e.population.totals.total === realTotal, `${e.population.totals.total} × ${realTotal}`);
    check("de teste à parte", e.population.test.total === testTotal);
    const open = await dbCount(`SELECT COUNT(*)::int AS n FROM tb_mm_market_listing WHERE status = 'open'`);
    check("anunciados = anúncios abertos", e.market.open === open && e.population.totals.listed + e.population.test.listed === open);
    const alive = await dbCount(`SELECT COUNT(*)::int AS n FROM tb_mm_character WHERE status = 'alive' AND origin <> 'admin_test'`);
    check("ativos batem", e.population.totals.alive === alive);
    const spSum = Object.values(e.population.bySpecies).reduce((a, x) => a + x.total, 0);
    const rarSum = Object.values(e.population.byRarity).reduce((a, x) => a + x.total, 0);
    check("espécie e raridade somam o total", spSum === realTotal && rarSum === realTotal);
    check("moedas listadas (Faísca, Ticket, Pó, Marcos)", ["faisca_eter", "ticket_faisca", "po_runico", "marco_mercado"].every((k) => k in e.currencies));
    check("desgaste traz o piso que vale hoje", e.wear.floor === D.DESIGN.floor);
    check("eventos recentes do mercado aparecem", e.recentEvents.some((x) => x.kind === "market_listed"));

    console.log(`\n${checks} checagens ok`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
