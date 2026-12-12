// test/politics-sim-wardrobe.e2e.js — Simulador RPG, fatia A8: guarda-roupa do personagem.
//
//   TEST_DATABASE_URL=postgres://…/freelandoo_pol_e2e node test/politics-sim-wardrobe.e2e.js
//
// Aplica 758 e 762 (idempotentes). Sem sessão o guarda-roupa funciona (é do usuário, vale
// em todas as temporadas); compra só com patrimônio legítimo, idempotente e sem corrida;
// roupa não vira bem da residência; vestir só o que possui; aparência persiste.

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
  const Svc = require("../src/services/PoliticsSimulatorService");
  const W = require("../src/politics/simulator/wardrobe");
  const pool = require("../src/databases");
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  for (const f of ["758_politica_sim_ethics.sql", "762_politica_sim_wardrobe.sql"]) {
    await db.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
  }
  const stamp = Date.now();
  const users = [];
  async function mkUser(tag) {
    const u = await db.query(
      `INSERT INTO tb_user (nome, email, senha, username, ativo, data_nascimento) VALUES ($1,$2,'x',$3,TRUE,'1990-01-01') RETURNING id_user`,
      [`Roupa ${tag}`, `simw_${tag}_${stamp}@e2e.test`, `simw_${tag}_${stamp}`]
    );
    users.push(u.rows[0].id_user);
    return u.rows[0].id_user;
  }
  const salary = (id, cents, key) => db.query(
    `INSERT INTO tb_pol_sim_wallet_entry (id_user, season_id, kind, class, cents, dedup_key) VALUES ($1,'2047-09','salario','legitimo',$2,$3)`,
    [id, String(cents), key]);
  const U = (id) => ({ id_user: id });
  const now = new Date(Date.UTC(2047, 8, 10, 15));

  try {
    const a = await mkUser("a");
    const b = await mkUser("b");
    await salary(a, 3_000_000, "salario:t1");

    console.log("━━━ catálogo e padrão ━━━");
    await check("sem sessão: sementes de graça já são suas, veste o padrão, aparência padrão", async () => {
      const v = await Svc.wardrobe(U(a));
      assert.strictEqual(v.balance_cents, 3_000_000);
      assert.deepStrictEqual(v.equipped, { ...W.DEFAULT_EQUIPPED });
      assert.deepStrictEqual(v.appearance, { ...W.DEFAULT_APPEARANCE });
      for (const k of ["cabeca_curto", "tronco_social", "calca_jeans", "tenis_casual"]) assert.ok(v.items.find((i) => i.key === k).owned, k);
      assert.ok(v.items.filter((i) => i.slot === "acessorio").every((i) => !i.owned));
      assert.ok(v.skeleton.glb_url.endsWith(".glb") && v.rig.skin_material_prefix === "sim3d_pele");
    });

    console.log("━━━ compra ━━━");
    await check("recusa peça desconhecida, campo a mais, cabeça (aparência) e saldo insuficiente", async () => {
      assert.strictEqual((await Svc.wardrobePurchase(U(a), { item: "coroa" }, { now })).code, "item_desconhecido");
      assert.strictEqual((await Svc.wardrobePurchase(U(a), { item: "acessorio_oculos", preco: 1 }, { now })).code, "campo_desconhecido");
      assert.strictEqual((await Svc.wardrobePurchase(U(a), { item: "cabeca_curto" }, { now })).code, "nao_vende");
      const r = await Svc.wardrobePurchase(U(b), { item: "acessorio_oculos" }, { now });
      assert.strictEqual(r.statusCode, 409); assert.strictEqual(r.code, "saldo_insuficiente");
    });
    await check("compra debita o patrimônio legítimo uma vez; repetir é idempotente; 5 ao mesmo tempo = 1 débito", async () => {
      const r = await Svc.wardrobePurchase(U(a), { item: "acessorio_relogio_prata", client_key: "x" }, { now });
      assert.strictEqual(r.balance_cents, 3_000_000 - 280_000);
      assert.strictEqual((await Svc.wardrobePurchase(U(a), { item: "acessorio_relogio_prata" }, { now })).idempotent, true);
      const rs = await Promise.all(Array.from({ length: 5 }, () => Svc.wardrobePurchase(U(a), { item: "acessorio_oculos" }, { now })));
      assert.strictEqual(rs.filter((x) => !x.idempotent && !x.error).length, 1);
      const v = await Svc.wardrobe(U(a));
      assert.strictEqual(v.balance_cents, 3_000_000 - 280_000 - 80_000);
      assert.ok(v.items.find((i) => i.key === "acessorio_oculos").owned);
    });
    await check("roupa aparece no extrato como compra e não vira bem da residência", async () => {
      const w = await Svc.wallet(U(a), { now });
      const roupas = w.entries.filter((e) => e.kind === "compra" && e.meta?.wardrobe);
      assert.strictEqual(roupas.length, 2);
      assert.strictEqual(w.residence.owned, 0);
      assert.ok(w.cosmetics.every((c) => !c.owned));
      assert.strictEqual(w.balances.legitimo_cents, 3_000_000 - 360_000);
    });

    console.log("━━━ vestir e aparência ━━━");
    await check("veste só o que possui; acessório pode sair; slot obrigatório não esvazia; persiste", async () => {
      assert.strictEqual((await Svc.wardrobeEquip(U(b), { slot: "acessorio", item: "acessorio_oculos" })).statusCode, 409);
      assert.strictEqual((await Svc.wardrobeEquip(U(a), { slot: "tronco", item: null })).code, "slot_obrigatorio");
      assert.strictEqual((await Svc.wardrobeEquip(U(a), { slot: "calca", item: "tronco_social" })).code, "slot_invalido");
      const r = await Svc.wardrobeEquip(U(a), { slot: "acessorio", item: "acessorio_oculos" });
      assert.strictEqual(r.equipped.acessorio, "acessorio_oculos");
      assert.strictEqual((await Svc.wardrobe(U(a))).equipped.acessorio, "acessorio_oculos");
      assert.strictEqual((await Svc.wardrobeEquip(U(a), { slot: "acessorio", item: null })).equipped.acessorio, null);
      assert.strictEqual((await Svc.wardrobe(U(a))).equipped.acessorio, null);
    });
    await check("aparência: pele e cor do cabelo persistem; opção fora da lista e barba (vem da cabeça) recusam", async () => {
      assert.deepStrictEqual((await Svc.setAppearance(U(a), { skin: "pele_6" })).appearance, { skin: "pele_6", hair_color: "castanho" });
      assert.deepStrictEqual((await Svc.setAppearance(U(a), { hair_color: "grisalho" })).appearance, { skin: "pele_6", hair_color: "grisalho" });
      assert.strictEqual((await Svc.setAppearance(U(a), { skin: "roxa" })).code, "aparencia_invalida");
      assert.strictEqual((await Svc.setAppearance(U(a), { beard: "cheia" })).code, "campo_desconhecido");
      const v = await Svc.wardrobe(U(a));
      assert.deepStrictEqual(v.appearance, { skin: "pele_6", hair_color: "grisalho" });
      assert.strictEqual(v.equipped.acessorio, null, "aparência não mexe no que veste");
      // linha guardada com peça que saiu do catálogo volta ao padrão do slot
      await db.query(`UPDATE tb_pol_sim_wardrobe SET equipped = equipped || '{"tronco":"tronco_fantasma"}'::jsonb WHERE id_user = $1`, [a]);
      assert.strictEqual((await Svc.wardrobe(U(a))).equipped.tronco, "tronco_social");
    });
  } finally {
    await db.query(`DELETE FROM tb_user WHERE id_user = ANY($1::uuid[])`, [users]);
    await db.end();
    await pool.end().catch(() => {});
  }
  console.log(failed ? `\n${failed} falha(s)` : "\nTudo verde.");
  process.exit(failed ? 1 : 0);
})();
