// gacha-v1 (mig 469): Convocações — débito, entrega, garantia, recibo, replay, conflito, lote, concorrência,
// falha no meio e histórico só da própria pessoa. EXCLUSIVAMENTE banco local descartável:
// TEST_DATABASE_URL=postgres://postgres:<senha>@127.0.0.1:<porta>/mm_gacha_test node test/meu-mundo-convocacoes.e2e.js
const target = process.env.TEST_DATABASE_URL;
let parsed;
try { parsed = new URL(target); } catch { /* guard below */ }
if (!parsed || !["127.0.0.1", "localhost"].includes(parsed.hostname) || parsed.pathname !== "/mm_gacha_test") {
  console.error("Use somente TEST_DATABASE_URL local com banco descartável mm_gacha_test.");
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
  await pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
  await pool.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  await pool.query(`CREATE TABLE tb_coupon (id_coupon SERIAL PRIMARY KEY, code TEXT UNIQUE, owner_user_id UUID, expires_at TIMESTAMPTZ, is_active BOOLEAN NOT NULL DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_affiliate (id_user UUID PRIMARY KEY, status TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  const dir = path.join(__dirname, "../src/databases/migrations");
  for (const file of fs.readdirSync(dir).filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f)).sort()) {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    await pool.query(sql);
    if (file.startsWith("469_") || file.startsWith("485_") || file.startsWith("487_")) await pool.query(sql); // idempotente
  }
}

async function main() {
  const pool = require("../src/databases");
  const Gacha = require("../src/services/MeuMundoGachaService");
  const GearService = require("../src/services/MeuMundoGearService");
  const Life = require("../src/services/MeuMundoLifeService");
  const Rules = require("../src/utils/mmItems/rules/gacha");
  Life.adminPerks = false;
  const realRandom = Gacha.randomInt;
  try {
    await bootstrap(pool);
    const me = key(), other = key();
    for (const user of [me, other]) {
      await pool.query(`INSERT INTO tb_user VALUES ($1, 'gacha', 'gacha@mm.test')`, [user]);
      await Life.peek(user);
    }
    const qty = async (u, id) => Number((await pool.query(`SELECT qty FROM tb_mm_gear WHERE id_user=$1 AND item_id=$2`, [u, id])).rows[0]?.qty || 0);
    const setSpark = (u, n) => pool.query(`INSERT INTO tb_mm_gear (id_user,item_id,qty) VALUES ($1,'faisca_eter',$2) ON CONFLICT (id_user,item_id) DO UPDATE SET qty=$2`, [u, n]);
    const state = async (u, b) => (await pool.query(`SELECT * FROM tb_mm_gacha_state WHERE id_user=$1 AND banner=$2`, [u, b])).rows[0] || null;
    const receipts = async (u) => Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_receipt WHERE id_user=$1 AND source='gacha_pull'`, [u])).rows[0].count);

    // ── sem Faísca: 402 e nada muda ──
    const k0 = key();
    const none = await Gacha.pull(me, { banner: "weapons", times: 1, key: k0 });
    check("sem Faísca: recusa (402)", none.statusCode === 402 && none.code === "spark", JSON.stringify(none));
    check("sem Faísca: nenhum recibo e nenhum contador", (await receipts(me)) === 0 && !(await state(me, "weapons")));

    // ── validação: banner, times, alvo, chave ──
    await setSpark(me, 100);
    check("banner desconhecido", (await Gacha.pull(me, { banner: "ouro", key: key() })).code === "banner");
    check("quantidade arbitrária recusada", (await Gacha.pull(me, { banner: "weapons", times: 5, key: key() })).code === "times");
    check("quantidade negativa recusada", (await Gacha.pull(me, { banner: "weapons", times: -10, key: key() })).code === "times");
    check("Personagens sem alvo recusa", (await Gacha.pull(me, { banner: "characters", key: key() })).code === "target");
    check("Personagens com guardião não jogável recusa", (await Gacha.pull(me, { banner: "characters", target: "selene", key: key() })).code === "target");
    check("Armas com alvo recusa", (await Gacha.pull(me, { banner: "weapons", target: "golem", key: key() })).code === "target");
    check("sem chave recusa", (await Gacha.pull(me, { banner: "weapons" })).code === "key");
    check("versão antiga do aparelho = 410", (await Gacha.pull(me, { banner: "weapons", key: key(), version: "gacha-v0" })).statusCode === 410);
    check("nenhuma validação gastou Faísca", (await qty(me, "faisca_eter")) === 100);

    // ── 1 giro com RNG fixo: E (2 fragmentos de classe E) ──
    Gacha.randomInt = () => 0;
    const k1 = key();
    const one = await Gacha.pull(me, { banner: "weapons", times: 1, key: k1 });
    check("1 giro: ok", !one.error && !one.replay, JSON.stringify(one).slice(0, 300));
    const r1 = one.receipt.result.results;
    check("1 giro: fragmento de classe E ×2", r1.length === 1 && r1[0].item === "frag_classe_e" && r1[0].qty === 2);
    check("1 giro: gastou 1 Faísca e entregou os fragmentos", (await qty(me, "faisca_eter")) === 99 && (await qty(me, "frag_classe_e")) === 2);
    check("1 giro: contador gravado", (await state(me, "weapons")).since_rare === 1 && (await state(me, "weapons")).pulls === 1);
    check("1 giro: o livro de itens liga ao recibo", Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_item_ledger WHERE id_user=$1 AND id_receipt=$2`, [me, one.receipt.eventId])).rows[0].count) === 2);

    // ── replay: mesma chave = mesmo resultado, sem gastar; mesmo depois de gastar os fragmentos ──
    Gacha.randomInt = () => 999; // se sorteasse de novo, daria Divina
    await pool.query(`UPDATE tb_mm_gear SET qty = 0 WHERE id_user=$1 AND item_id='frag_classe_e'`, [me]);
    const again = await Gacha.pull(me, { banner: "weapons", times: 1, key: k1 });
    check("replay: devolve o recibo original", again.replay === true && again.receipt.eventId === one.receipt.eventId && again.receipt.result.results[0].item === "frag_classe_e");
    check("replay: não gasta nem entrega de novo", (await qty(me, "faisca_eter")) === 99 && (await qty(me, "frag_classe_e")) === 0);
    const rec = await Gacha.recover(me, k1);
    check("recuperar pela chave (recarregou a página): mesmo resultado, nunca sorteia", rec.receipt.eventId === one.receipt.eventId);
    check("mesma chave com outro banner = key_conflict", (await Gacha.pull(me, { banner: "protections", times: 1, key: k1 })).code === "key_conflict");
    check("mesma chave com outra quantidade = key_conflict", (await Gacha.pull(me, { banner: "weapons", times: 10, key: k1 })).code === "key_conflict");
    check("o conflito não gastou nada", (await qty(me, "faisca_eter")) === 99);

    // ── lote de 10 com tudo E: o 10º sem Raro vira Raro (A) — garantia giro a giro ──
    Gacha.randomInt = () => 0;
    const ten = await Gacha.pull(me, { banner: "weapons", times: 10, key: key() });
    const rs = ten.receipt.result.results;
    // 1 giro antes (since_rare=1) → o 9º do lote é o 10º sem Raro
    check("lote: 10 resultados em ordem", rs.length === 10);
    check("lote: o 9º do lote é o Raro garantido (A)", rs[8].pity === "rare" && rs[8].rank === "A", JSON.stringify(rs.map((r) => r.rank)));
    check("lote: gastou 10 de uma vez", (await qty(me, "faisca_eter")) === 89);
    const stw = await state(me, "weapons");
    check("lote: contador depois do lote", stw.since_rare === 1 && stw.since_top === 11 && stw.pulls === 11, JSON.stringify(stw));
    check("lote: soma de fragmentos na mochila", (await qty(me, "frag_classe_e")) === 9 * 2 && (await qty(me, "frag_classe_a")) === 10);

    // ── Topo garantido no 40º, banners separados ──
    await pool.query(`UPDATE tb_mm_gacha_state SET since_top = 39 WHERE id_user=$1 AND banner='weapons'`, [me]);
    const top = await Gacha.pull(me, { banner: "weapons", times: 1, key: key() });
    check("Topo garantido no 40º", top.receipt.result.results[0].pity === "top" && top.receipt.result.results[0].tier === "top");
    check("Topo zera os dois contadores", (await state(me, "weapons")).since_top === 0 && (await state(me, "weapons")).since_rare === 0);
    await Gacha.pull(me, { banner: "protections", times: 1, key: key() });
    check("Proteções tem contador próprio", (await state(me, "protections")).since_top === 1 && (await state(me, "weapons")).since_top === 0);

    // ── Proteções com alvo: a classe do alvo cai no alvo ──
    const legendaryPiece = Rules.PROTECTION_POOL.legendary[5].replace(/^frag_/, "");
    Gacha.randomInt = (n) => (n === 1000 ? 990 : 0);
    const prot = await Gacha.pull(me, { banner: "protections", times: 1, target: legendaryPiece, key: key() });
    check("Proteções: Lendária com alvo cai na peça-alvo", prot.receipt.result.results[0].item === `frag_${legendaryPiece}` && prot.receipt.result.results[0].qty === 18);
    check("Proteções: alvo fica gravado", (await state(me, "protections")).target === legendaryPiece);

    // ── Personagens: 50/50 perdido e garantido no próximo ──
    await pool.query(`INSERT INTO tb_mm_gacha_state (id_user, banner, since_top) VALUES ($1,'characters',39)`, [me]);
    Gacha.randomInt = (n) => (n === 2 ? 1 : 0); // perde o 50/50; o outro = primeiro da lista sem o alvo
    const lose = await Gacha.pull(me, { banner: "characters", times: 1, target: "noctis", key: key() });
    const lr = lose.receipt.result.results[0];
    check("Personagens: perdeu o 50/50 → 20 de outro jogável", lr.tier === "top" && lr.character !== "noctis" && lr.qty === 20 && lr.featured === false);
    check("Personagens: a marca de garantido fica no banco", (await state(me, "characters")).guaranteed === true);
    await pool.query(`UPDATE tb_mm_gacha_state SET since_top = 39 WHERE id_user=$1 AND banner='characters'`, [me]);
    const win = await Gacha.pull(me, { banner: "characters", times: 1, target: "noctis", key: key() });
    check("Personagens: o próximo Topo é do alvo", win.receipt.result.results[0].character === "noctis" && (await qty(me, "frag_deus_noctis")) === 20);
    check("Personagens: a marca saiu", (await state(me, "characters")).guaranteed === false);

    // ── saldo insuficiente para 10 ──
    await setSpark(me, 3);
    const poor = await Gacha.pull(me, { banner: "weapons", times: 10, key: key() });
    check("3 Faíscas não pagam 10 giros (402) e nada muda", poor.code === "spark" && (await qty(me, "faisca_eter")) === 3);

    // ── falha no meio da entrega: nada fica (débito, contador, recibo) ──
    await setSpark(me, 10);
    const before = { st: await state(me, "weapons"), n: await receipts(me), e: await qty(me, "frag_classe_e") };
    const realDeliver = GearService.deliver;
    GearService.deliver = async () => { throw new Error("falha simulada na entrega"); };
    let threw = false;
    try { await Gacha.pull(me, { banner: "weapons", times: 10, key: key() }); } catch { threw = true; }
    GearService.deliver = realDeliver;
    const afterFail = await state(me, "weapons");
    check("falha simulada: a transação volta inteira", threw && (await qty(me, "faisca_eter")) === 10 && (await receipts(me)) === before.n && afterFail.pulls === before.st.pulls && (await qty(me, "frag_classe_e")) === before.e);

    // ── concorrência: 2 lotes de 10 com 15 Faíscas → um passa, outro 402 ──
    await setSpark(me, 15);
    Gacha.randomInt = realRandom;
    const [a, b] = await Promise.all([
      Gacha.pull(me, { banner: "weapons", times: 10, key: key() }),
      Gacha.pull(me, { banner: "weapons", times: 10, key: key() }),
    ]);
    check("concorrência: só um lote é pago", [a, b].filter((x) => !x.error).length === 1 && [a, b].some((x) => x.code === "spark"));
    check("concorrência: sobram 5", (await qty(me, "faisca_eter")) === 5);
    // mesma chave em duas abas ao mesmo tempo → um recibo, mesmo resultado
    const same = key();
    const [c1, c2] = await Promise.all([1, 2].map(() => Gacha.pull(me, { banner: "weapons", times: 1, key: same })));
    check("duas abas, mesma chave: o mesmo recibo", c1.receipt.eventId === c2.receipt.eventId && (await qty(me, "faisca_eter")) === 4);

    // ── jornada: fragmentos do giro → Forja → Cápsula → personagem no Laboratório ──
    const Chars = require("../src/services/MeuMundoCharacterService");
    const WP = require("../src/utils/mmItems/rules/weaponProgress");
    const GearCat = require("../src/utils/meuMundoGear");
    await pool.query(`INSERT INTO tb_mm_char_adventure (id_character, id_user, xp) SELECT id_character, $1, 900000 FROM tb_mm_character WHERE id_user = $1 AND status = 'alive' ON CONFLICT DO NOTHING`, [me]);
    await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'vampiro', 'm') ON CONFLICT DO NOTHING`, [me]);
    // Armas: completa 100 fragmentos A e monta uma arma A na Forja
    await pool.query(`UPDATE tb_mm_gear SET qty = 100 WHERE id_user=$1 AND item_id='frag_classe_a'`, [me]);
    const weaponA = GearCat.GEAR.find((g) => WP.isWeapon(g) && !g.retired && WP.assemblyCost(g)?.rank === "A");
    const built = await GearService.assembleWeapon(me, { item: weaponA.id, key: key() });
    check("Forja: os fragmentos de classe do giro montam uma arma A", !built.error && (await qty(me, "frag_classe_a")) === 0, JSON.stringify(built).slice(0, 200));
    // Personagens: 13 Topos de Noctis (20 cada) = 260 → "Usar fragmentos" no Laboratório (deus 250; sobram 10).
    // 02/12/2026: a Cápsula e a receita da Forja saíram do jogo — o personagem desperta direto e sai andando.
    Gacha.randomInt = () => 0;
    for (let i = 0; i < 12; i++) {
      await pool.query(`UPDATE tb_mm_gacha_state SET since_top = 39, guaranteed = TRUE WHERE id_user=$1 AND banner='characters'`, [me]);
      await setSpark(me, 1);
      await Gacha.pull(me, { banner: "characters", times: 1, target: "noctis", key: key() });
    }
    check("260 fragmentos de Noctis pelo banner", (await qty(me, "frag_deus_noctis")) === 260);
    check("Forja: não existe mais receita de Cápsula", (await GearService.forge(me, { recipe: "fabricar_embriao_noctis", key: key() })).error !== undefined);
    const ck = crypto.randomBytes(8).toString("hex");
    const used = await Chars.summon(me, { species: "noctis", key: ck });
    check("Usar fragmentos: Noctis desperta e sai andando (sobram 10)", !used.error && used.characters.list[0].species === "noctis" && used.characters.list[0].status === "alive" && (await qty(me, "frag_deus_noctis")) === 10, JSON.stringify(used).slice(0, 200));
    const rep = await Chars.summon(me, { species: "noctis", key: ck });
    check("Usar fragmentos: reenvio da mesma chave não gasta de novo", !rep.error && rep.repeat === true && (await qty(me, "frag_deus_noctis")) === 10);
    // ── F6: origem 'summon', série da espécie, certidão e coleção ──
    const nRow = (await pool.query(`SELECT * FROM tb_mm_character WHERE id_character=$1`, [used.summoned.id])).rows[0];
    check("F6: convocado nasce com origem summon e série 1 da espécie", nRow.origin === "summon" && Number(nRow.summon_series) === 1 && used.summoned.series === 1, `${nRow.origin}/${nRow.summon_series}`);
    const ev = (await pool.query(`SELECT data FROM tb_mm_character_event WHERE id_character=$1 AND kind='summoned'`, [used.summoned.id])).rows;
    check("F6: evento 'summoned' com série e fragmentos gastos", ev.length === 1 && ev[0].data.series === 1 && ev[0].data.used === 250);
    const cert = await Chars.certificate(nRow.cert_code);
    check("F6: certidão mostra origem summon + série", cert.certificate.origin === "summon" && cert.certificate.summonSeries === 1);
    check("F6: a lista do jogador traz a série", used.characters.list.find((x) => x.id === used.summoned.id)?.summonSeries === 1);
    // reenvio de chave antiga (fonte 'prize', antes da mig 487) conta como repetição
    const oldKey = crypto.randomBytes(8).toString("hex");
    await pool.query(`INSERT INTO tb_mm_character_grant (id_user, species, sex, source, ref, claimed_at) VALUES ($1,'noctis','m','prize',$2,NOW())`, [me, `summon:${oldKey}`]);
    await pool.query(`UPDATE tb_mm_gear SET qty = 300 WHERE id_user=$1 AND item_id='frag_deus_noctis'`, [me]);
    const oldRep = await Chars.summon(me, { species: "noctis", key: oldKey });
    check("F6: chave de despertar antiga (prize) não gasta de novo", oldRep.repeat === true && (await qty(me, "frag_deus_noctis")) === 300);
    // o outro jogador desperta Noctis também → série 2 (a série é da espécie, não da pessoa)
    await pool.query(`INSERT INTO tb_mm_gear (id_user,item_id,qty) VALUES ($1,'frag_deus_noctis',250) ON CONFLICT (id_user,item_id) DO UPDATE SET qty=250`, [other]);
    const o2 = await Chars.summon(other, { species: "noctis", key: crypto.randomBytes(8).toString("hex") });
    check("F6: série é por espécie entre todos (outro jogador = nº 2)", !o2.error && o2.summoned.series === 2, JSON.stringify(o2).slice(0, 160));
    await pool.query(`UPDATE tb_mm_gear SET qty = 10 WHERE id_user=$1 AND item_id='frag_deus_noctis'`, [me]);
    await pool.query(`INSERT INTO tb_mm_gear (id_user,item_id,qty) VALUES ($1,'frag_deus_iris',143) ON CONFLICT (id_user,item_id) DO UPDATE SET qty=143`, [me]);
    const col = await Gacha.collection(me);
    const iris = col.items.find((x) => x.species === "iris");
    const noc = col.items.find((x) => x.species === "noctis");
    check("F6: coleção — Íris 143/250, faltam 107", iris.have === 143 && iris.need === 250 && iris.left === 107 && !iris.ready);
    check("F6: coleção conta o Noctis que a pessoa tem", noc.owned === 1 && noc.have === 10);
    check("F6: rota da Íris = setor 10 da Orbital + banner + loja", iris.routes.some((r) => r.kind === "loot" && r.table === "domain:orbital:10") && iris.routes.some((r) => r.kind === "gacha") && iris.routes.some((r) => r.kind === "shop"));
    const colOther = await Gacha.collection(other);
    check("F6: coleção é só da própria pessoa", colOther.items.find((x) => x.species === "iris").have === 0);
    check("Usar fragmentos sem ter os 250 recusa", (await Chars.summon(me, { species: "noctis", key: crypto.randomBytes(8).toString("hex") })).code === "fragments");
    // a Cápsula que alguém já tinha volta a ser os 100 fragmentos gastos nela (mochila: prepare)
    await pool.query(`INSERT INTO tb_mm_gear (id_user,item_id,qty) VALUES ($1,'embriao_golem',2) ON CONFLICT (id_user,item_id) DO UPDATE SET qty=2`, [me]);
    const g0 = await qty(me, "frag_personagem_golem");
    await GearService.get(me);
    check("Cápsula antiga vira 100 fragmentos cada", (await qty(me, "embriao_golem")) === 0 && (await qty(me, "frag_personagem_golem")) === g0 + 200, String(await qty(me, "frag_personagem_golem")));

    // ── histórico e recuperação: só da própria pessoa ──
    const hist = await Gacha.history(me, { limit: 5 });
    check("histórico paginado", hist.items.length === 5 && !!hist.next);
    const page2 = await Gacha.history(me, { before: hist.next, limit: 50 });
    check("histórico: a página 2 não repete a 1", page2.items.every((x) => !hist.items.some((y) => y.key === x.key)));
    check("histórico de outra pessoa vem vazio", (await Gacha.history(other, {})).items.length === 0);
    check("outra pessoa não recupera o meu giro", (await Gacha.recover(other, k1)).statusCode === 404);
    check("cursor inválido recusa", (await Gacha.history(me, { before: "ontem" })).code === "cursor");
    const view = await Gacha.get(me);
    check("GET: regras publicadas + saldo + 4 contadores (com Runas)", view.rules.version === Rules.GACHA_VERSION && view.spark === 0 && view.states.length === 4);
    check("GET: faltam N giros para cada garantia", view.states.every((s) => s.toTop >= 1 && s.toTop <= 40 && s.toRare >= 1 && s.toRare <= 10));

    // ══ CONVITES (mig 470) ══
    const Invite = require("../src/services/MeuMundoInviteService");
    const Referral = require("../src/services/ReferralService");
    const realBind = Referral.bind;
    let bound = 0;
    Referral.bind = async () => { bound++; throw new Error("convite do jogo não pode criar vínculo financeiro"); };
    const host = me; // quem convida
    await pool.query(`INSERT INTO tb_coupon (code, owner_user_id) VALUES ('ALEX10', $1), ('VELHO', $2)`, [host, other]);
    await pool.query(`INSERT INTO tb_affiliate (id_user, status) VALUES ($1, 'ACTIVE'), ($2, 'SUSPENDED')`, [host, other]);
    const newUser = async () => {
      const u = key();
      await pool.query(`INSERT INTO tb_user VALUES ($1, 'convidado', 'c@mm.test')`, [u]);
      await Life.peek(u); // a 1ª entrada no jogo cria o personagem
      return u;
    };
    const inv = async (u) => (await pool.query(`SELECT * FROM tb_mm_invite WHERE id_invitee=$1`, [u])).rows[0] || null;
    const play = async (u, ms) => pool.query(
      `INSERT INTO tb_mm_receipt (id_user, id_character, source, action_key, rules_version, active_ms)
       SELECT $1, id_character, 'teste', $2, 'v', $3 FROM tb_mm_character WHERE id_user=$1 AND status='alive' LIMIT 1`,
      [u, key(), ms]);

    check("convite: autoindicação recusa", (await Invite.claim(host, { code: "alex10" })).code === "self");
    const g1 = await newUser();
    check("convite: código inexistente recusa (sem dizer de quem é)", (await Invite.claim(g1, { code: "NAOEXISTE" })).code === "code");
    check("convite: afiliado suspenso não vale", (await Invite.claim(g1, { code: "VELHO" })).code === "code");
    check("convite: código com caractere estranho recusa", (await Invite.claim(g1, { code: "a b;--" })).code === "code");
    check("convite: tentativas inválidas não gravam nada", !(await inv(g1)));
    const okClaim = await Invite.claim(g1, { code: "alex10" });
    check("convite: 1ª entrada com cupom válido vincula", okClaim.linked === true && okClaim.already === false && (await inv(g1)).status === "waiting");
    check("convite: não troca de convidador depois", (await Invite.claim(g1, { code: "VELHO" })).already === true && (await inv(g1)).id_inviter === host);
    const old = await newUser();
    await pool.query(`UPDATE tb_mm_character SET created_at = NOW() - INTERVAL '3 days' WHERE id_user=$1`, [old]);
    check("convite: quem já jogava não conta como novo membro", (await Invite.claim(old, { code: "ALEX10" })).code === "notNew");
    const g2 = await newUser();
    await Promise.all([1, 2, 3].map(() => Invite.claim(g2, { code: "ALEX10" })));
    check("convite: três abas ao mesmo tempo = um vínculo", Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_invite WHERE id_invitee=$1`, [g2])).rows[0].count) === 1);

    // ativação: 14 min não bastam; 15 min ativam (quem convidou estava offline o tempo todo)
    await play(g1, 14 * 60 * 1000);
    let panel = await Invite.get(host);
    check("convite: 14 minutos ainda não ativam", panel.counts.waiting === 2 && panel.counts.pending === 0, JSON.stringify(panel.counts));
    await play(g1, 60 * 1000);
    panel = await Invite.get(host);
    check("convite: 15 minutos ativam e o prêmio espera a volta de quem convidou", panel.counts.pending === 1 && (await inv(g1)).status === "pending");
    check("convite: a rodada começa com os 9 jogáveis (só quem tem jovem, 02/12/2026)", panel.round.available.length === 9 && panel.round.round === 1);
    check("convite: o painel não expõe dados dos convidados", !JSON.stringify(panel).includes(g1) && !JSON.stringify(panel).includes("c@mm.test"));
    check("convite: personagem fora da lista recusa", (await Invite.reward(host, { character: "selene" })).code === "character");
    const fragBefore = await qty(host, "frag_personagem_garras");
    const [w1, w2] = await Promise.all([Invite.reward(host, { character: "garras" }), Invite.reward(host, { character: "garras" })]);
    check("convite: duas abas escolhendo ao mesmo tempo = um crédito", [w1, w2].filter((x) => !x.error).length === 1 && (await qty(host, "frag_personagem_garras")) === fragBefore + 10, JSON.stringify([w1.code, w2.code]));
    check("convite: entregue com recibo e sem prêmio esperando", (await inv(g1)).status === "delivered" && Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_receipt WHERE id_user=$1 AND source='invite_reward'`, [host])).rows[0].count) === 1);
    check("convite: sem prêmio esperando recusa", (await Invite.reward(host, { character: "iris" })).code === "none");
    await play(g2, 20 * 60 * 1000);
    panel = await Invite.get(host);
    check("convite: o escolhido some da lista", panel.counts.pending === 1 && panel.round.available.length === 8 && !panel.round.available.includes("garras"));
    check("convite: não repete na rodada", (await Invite.reward(host, { character: "garras" })).code === "repeated");
    const irisBefore = await qty(host, "frag_deus_iris");
    check("convite: outro personagem vale", !(await Invite.reward(host, { character: "iris" })).error && (await qty(host, "frag_deus_iris")) === irisBefore + 10);
    for (const ch of Rules.CHARACTERS.map((x) => x.id).filter((id) => !["garras", "iris"].includes(id))) {
      const g = await newUser();
      await Invite.claim(g, { code: "ALEX10" });
      await play(g, 16 * 60 * 1000);
      const r = await Invite.reward(host, { character: ch });
      assert.ok(!r.error, JSON.stringify(r));
    }
    panel = await Invite.get(host);
    check("convite: depois dos 9 a lista recomeça", panel.round.round === 2 && panel.round.available.length === 9 && panel.counts.delivered === 9);
    const late = await newUser();
    await Invite.claim(late, { code: "ALEX10" });
    await pool.query(`UPDATE tb_mm_invite SET claimed_at = NOW() - INTERVAL '15 days' WHERE id_invitee=$1`, [late]);
    await play(late, 30 * 60 * 1000); // jogou, mas depois do prazo
    await Invite.get(host);
    check("convite: não ativou em 14 dias → vence sem prêmio", (await inv(late)).status === "expired");
    for (let i = 0; i < 30 - Rules.CHARACTERS.length; i++) { // até o teto de 30 (as entregas da rodada já contam)
      const g = key();
      await pool.query(`INSERT INTO tb_user VALUES ($1, 'x', 'x@mm.test')`, [g]);
      await pool.query(`INSERT INTO tb_mm_invite (id_invitee, id_inviter, code, status, activated_at, delivered_at, reward) VALUES ($1,$2,'ALEX10','delivered',NOW(),NOW(),'{"character":"golem"}')`, [g, host]);
    }
    const capped = await newUser();
    await Invite.claim(capped, { code: "ALEX10" });
    await play(capped, 16 * 60 * 1000);
    await Invite.get(host);
    check("convite: acima do teto (30 em 30 dias) fica registrado sem prêmio", (await inv(capped)).status === "capped");
    Referral.bind = realBind;
    check("convite: nenhum vínculo financeiro de afiliado foi tentado", bound === 0);

    // ── D0 (10/12/2026): sem sorteio pago — o Ticket de Faísca (03/12, comprado com Gold) saiu ──
    const buyer = key();
    await pool.query(`INSERT INTO tb_user VALUES ($1, 'ticket', 'ticket@mm.test')`, [buyer]);
    await Life.peek(buyer);
    const gold = async (u) => Number((await pool.query(`SELECT balance FROM polen_wallets WHERE user_id=$1`, [u])).rows[0]?.balance ?? 0);
    const setGold = (u, n) => pool.query(`INSERT INTO polen_wallets (user_id, balance, lifetime_earned) VALUES ($1,$2,$2) ON CONFLICT (user_id) DO UPDATE SET balance=$2`, [u, n]);
    const setTickets = (u, n) => pool.query(`INSERT INTO tb_mm_gear (id_user,item_id,qty) VALUES ($1,'ticket_faisca',$2) ON CONFLICT (id_user,item_id) DO UPDATE SET qty=$2`, [u, n]);
    const ticketRecs = async (u) => Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_receipt WHERE id_user=$1 AND source='gacha_ticket'`, [u])).rows[0].count);
    // compra antiga como a tickets-v1 gravava no livro do Gold: 10 por 280 + 1 por 30 + 1 por 30 = 12 por 340
    const oldBuy = async (u, qtyT, amount) => {
      const w = (await pool.query(`SELECT id FROM polen_wallets WHERE user_id=$1`, [u])).rows[0].id;
      await pool.query(`INSERT INTO polen_transactions (user_id, wallet_id, type, amount, source, source_id, metadata) VALUES ($1,$2,'spend_meu_mundo',$3,'meu_mundo_shop',$4,$5)`,
        [u, w, -amount, `gacha_ticket:${key()}`, { item: "ticket_faisca", qty: qtyT, pack: qtyT === 10 ? "t10" : "t1" }]);
    };
    await setGold(buyer, 100);
    check("D0: a vitrine do Doutor fechou (nenhum pacote em Gold)", Rules.SHOP.length === 0 && Rules.SHOP_BY_ID.size === 0 && Rules.PAY_ORDER.join() === "faisca_eter");
    const gone = await Gacha.buyTickets(buyer, { pack: "t10", key: key() });
    check("D0: comprar Ticket responde 410 e não cobra nem entrega", gone.statusCode === 410 && gone.code === "tickets_gone" && (await gold(buyer)) === 100 && (await qty(buyer, "ticket_faisca")) === 0 && (await ticketRecs(buyer)) === 0, JSON.stringify(gone));
    await oldBuy(buyer, 10, 280); await oldBuy(buyer, 1, 30); await oldBuy(buyer, 1, 30);
    await setTickets(buyer, 5); // gastou 7 dos 12 antes do D0
    const got = await Gacha.get(buyer);
    check("D0: abrir as Convocações devolve os Tickets guardados em Gold pelo preço pago (5 × 340/12 = 141)", !got.error && (await qty(buyer, "ticket_faisca")) === 0 && (await gold(buyer)) === 241 && got.tickets === undefined, `gold=${await gold(buyer)}`);
    check("D0: o painel não publica Ticket nem vitrine", got.rules.ticket === undefined && got.rules.shop.length === 0 && got.rules.payOrder.join() === "faisca_eter" && got.rules.energy.god.idle > got.rules.energy.special.idle);
    const refundRow = (await pool.query(`SELECT type, amount, metadata FROM polen_transactions WHERE user_id=$1 AND source='meu_mundo_d0'`, [buyer])).rows;
    check("D0: uma linha 'refund' no livro do Gold, com a conta", refundRow.length === 1 && refundRow[0].type === "refund" && refundRow[0].amount === 141 && refundRow[0].metadata.held === 5 && refundRow[0].metadata.bought === 12);
    const ledger = (await pool.query(`SELECT delta, balance FROM tb_mm_item_ledger WHERE id_user=$1 AND item_id='ticket_faisca' ORDER BY id DESC LIMIT 1`, [buyer])).rows[0];
    check("D0: a saída da pilha fica no livro de itens", ledger && ledger.delta === -5 && ledger.balance === 0, JSON.stringify(ledger));
    await Gacha.get(buyer);
    check("D0: abrir de novo não devolve duas vezes", (await gold(buyer)) === 241);
    await setTickets(buyer, 3); // pilha que reapareceu (ex.: ajuste manual): sai sem Gold novo
    await Gacha.get(buyer);
    check("D0: depois da devolução, Ticket que reaparece só sai (sem Gold de novo)", (await qty(buyer, "ticket_faisca")) === 0 && (await gold(buyer)) === 241);
    const free = key();
    await pool.query(`INSERT INTO tb_user VALUES ($1, 'free', 'free@mm.test')`, [free]);
    await Life.peek(free);
    await setGold(free, 50);
    await setTickets(free, 4); // sem compra registrada (janela de testes do admin não debita)
    await setSpark(free, 1);
    const fp = await Gacha.pull(free, { banner: "weapons", times: 1, key: key() });
    check("D0: o prepare da mochila (giro) tira Ticket sem preço registrado e não dá Gold", !fp.error && (await qty(free, "ticket_faisca")) === 0 && (await gold(free)) === 50, JSON.stringify(fp.error ? fp : fp.receipt?.result?.paid));
    check("D0: o giro foi pago só com Faísca", fp.receipt.result.paid.faisca_eter === 1 && Object.keys(fp.receipt.result.paid).join() === "faisca_eter" && fp.tickets === undefined);
    await setTickets(free, 10);
    await setSpark(free, 3);
    const short = await Gacha.pull(free, { banner: "weapons", times: 10, key: key() });
    check("D0: Ticket guardado não paga giro (3 Faíscas não pagam 10)", short.code === "spark" && (await qty(free, "faisca_eter")) === 3);

    // ── Runas v2 (F3b): 4º banner entrega runas-entidade (tb_mm_rune, origem gacha), não fragmento ──
    const rk = key();
    await pool.query(`INSERT INTO tb_user VALUES ($1, 'runas', 'runas@mm.test')`, [rk]);
    await Life.peek(rk);
    await setSpark(rk, 20);
    Gacha.randomInt = (n) => (n === 1000 ? 999 : 0);
    const rkey = key();
    const rp = await Gacha.pull(rk, { banner: "runes", times: 10, target: "kragor", key: rkey });
    const runeRows = (await pool.query(`SELECT * FROM tb_mm_rune WHERE id_user=$1 ORDER BY created_at, id_rune`, [rk])).rows;
    check("runas: 10 giros = 10 runas nascidas (origem gacha) e 10 Faíscas gastas", !rp.error && runeRows.length === 10 && runeRows.every((r) => r.origin === "gacha") && (await qty(rk, "faisca_eter")) === 10, JSON.stringify(rp.error ? rp : rp.receipt?.result?.results?.[0]));
    check("runas: grau V com alvo cai no conjunto do alvo", runeRows.every((r) => Number(r.grade) === 5 && r.set_id === "kragor"));
    const ids = new Set(runeRows.map((r) => r.id_rune));
    check("runas: o recibo aponta o id de cada runa e não há fragmento na mochila", rp.receipt.result.results.every((x) => ids.has(x.rune)) && rp.receipt.items.every((l) => l.id === "faisca_eter"));
    const evs = Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_rune_event WHERE id_user=$1 AND kind='born'`, [rk])).rows[0].count);
    check("runas: cada nascimento no histórico da runa", evs === 10);
    check("runas: estado do banner gravado (CHECK aceita runes)", (await state(rk, "runes"))?.pulls === 10);
    const rAgain = await Gacha.pull(rk, { banner: "runes", times: 10, target: "kragor", key: rkey });
    const after = Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_rune WHERE id_user=$1`, [rk])).rows[0].count);
    check("runas: replay da chave não cria runa nem cobra de novo", !!rAgain.replay && after === 10 && (await qty(rk, "faisca_eter")) === 10);
    Gacha.randomInt = realRandom;

    console.log(`\n${checks} verificações OK`);
  } finally {
    Gacha.randomInt = realRandom;
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
