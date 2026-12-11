// test/meu-mundo-personagens.e2e.js — MEU MUNDO 3D B3 (mig 340): personagens no lugar das
// skins. Conversão das skins em personagens (idempotente), cápsula (trocar congela e
// descongela), vagas, fusão de dois adultos e o certificado público.
//
// Roda: TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/b3 npm run test:meu-mundo-personagens
// Só Postgres LOCAL e descartável (derruba e recria as tabelas do Meu Mundo).

const url = process.env.TEST_DATABASE_URL;
if (!url || !/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error("TEST_DATABASE_URL precisa apontar para um Postgres LOCAL e descartável.");
  process.exit(2);
}
process.env.DATABASE_URL = url;
process.env.DATABASE_SSL = "false";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

let PASS = 0;
let FAIL = 0;
function check(label, cond, extra = "") {
  if (cond) {
    PASS++;
    console.log(`✓ ${label}`);
  } else {
    FAIL++;
    console.log(`✗ ${label}${extra ? " — " + extra : ""}`);
  }
}

const MIG = path.join(__dirname, "../src/databases/migrations");

async function bootstrap(pool) {
  await pool.query(`DROP TABLE IF EXISTS tb_mm_genetics, tb_mm_character_grant, tb_mm_character_owner, tb_mm_player, tb_mm_refine_proposal, tb_mm_gear_unlock, tb_mm_quest, tb_mm_equip, tb_mm_gear, tb_mm_fight,
                    tb_mm_receipt, tb_mm_adventure, tb_mm_artifact, tb_mm_clan, tb_mm_car_paint_owned, tb_mm_consume_key, tb_mm_pantry, tb_mm_skin_owned,
                    tb_mm_character_event, tb_mm_character_day, tb_mm_character, tb_mm_wallet, tb_mm_notice, tb_mm_mail, tb_mm_visit, tb_mm_avatar_pref,
                    tb_mm_residence, tb_mm_house, tb_mm_lot, tb_mm_neighborhood, tb_profile, tb_user_role, tb_role, tb_user CASCADE`);
  await pool.query(`CREATE TABLE tb_user (id_user UUID PRIMARY KEY, username TEXT, email TEXT, is_minor BOOLEAN NOT NULL DEFAULT FALSE)`);
  await pool.query(`CREATE TABLE tb_profile (id_profile UUID PRIMARY KEY DEFAULT gen_random_uuid(), id_user UUID, display_name TEXT,
                    avatar_url TEXT, is_user_account BOOLEAN DEFAULT FALSE, deleted_at TIMESTAMPTZ NULL)`);
  await pool.query(`CREATE TABLE tb_role (id_role SERIAL PRIMARY KEY, desc_role TEXT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`CREATE TABLE tb_user_role (id_user UUID, id_role INT, is_active BOOLEAN DEFAULT TRUE)`);
  await pool.query(`INSERT INTO tb_role (desc_role) VALUES ('Administrator')`);
  await require("./helpers/mmPolens").polenTables(pool);
  const all = fs
    .readdirSync(MIG)
    .filter((f) => /^\d{3}_meu_mundo/.test(f) && Number(f.slice(0, 3)) >= 291 && !/^(303|312)_/.test(f))
    .sort();
  for (const f of all) await pool.query(fs.readFileSync(path.join(MIG, f), "utf8"));
  await require("./helpers/mmCharSale").charSaleTables(pool); // A7: trava de garantia lê o pedido e a garantia
}

async function main() {
  const pool = require("../src/databases");
  await bootstrap(pool);
  const Life = require("../src/services/MeuMundoLifeService");
  Life.adminPerks = false;
  const Chars = require("../src/services/MeuMundoCharacterService");

  const A = crypto.randomUUID();
  await pool.query(`INSERT INTO tb_user VALUES ($1, 'ana', 'ana@mm.test', FALSE)`, [A]);
  await pool.query(`INSERT INTO tb_user_role (id_user, id_role) VALUES ($1, 1)`, [A]);
  await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'raposa', 'f') ON CONFLICT DO NOTHING`, [A]);

  // ── conversão das skins: quem tinha skin ganha o personagem (idempotente)
  await Life.peek(A);
  await pool.query(`INSERT INTO tb_mm_skin_owned (id_user, skin) VALUES ($1, 'aurion'), ($1, 'vampira-adulta'), ($1, 'feminina') ON CONFLICT DO NOTHING`, [A]);
  const m340 = fs.readFileSync(path.join(MIG, "340_meu_mundo_personagens.sql"), "utf8");
  await pool.query(m340);
  await pool.query(m340); // de novo: não duplica
  const l0 = await Chars.list(A);
  const caps = l0.characters.list.filter((c) => c.status === "capsule");
  check("skins viram personagens na cápsula (feminina fica de fora)", caps.length === 2 && caps.some((c) => c.species === "aurion") && caps.some((c) => c.species === "vampiro" && c.sex === "f"), JSON.stringify(caps.map((c) => [c.species, c.sex])));
  check("o hóspede de antes é o ativo", l0.characters.list[0].status === "alive" && l0.characters.list[0].species === "raposa");
  check("vagas: 2 de 5", l0.characters.capsule.used === 2 && l0.characters.capsule.slots === 5);
  // 02/12/2026 (Alex): todo personagem chega na cápsula com 15 anos (jovem completo)
  check("chega na cápsula com 15 anos (30 dias de vida)", caps.every((c) => c.activeDays === 30 && !("canAccel" in c) && c.height > 1.4), JSON.stringify(caps.map((c) => [c.activeDays, c.height])));
  check("número de série e código do certificado", caps.every((c) => /^MM-\d{6}$/.test(c.serialText) && /^[0-9a-f]{12}$/.test(c.certCode)));

  // ── trocar: o ativo congela, o outro descongela
  const active0 = l0.characters.list[0];
  const aur = caps.find((c) => c.species === "aurion");
  await pool.query(`UPDATE tb_mm_character SET strength = 400 WHERE id_character = $1`, [active0.id]);
  // nível POR PERSONAGEM (mig 435): o ativo sobe, o outro começa do 1
  const AdvStore = require("../src/storages/MeuMundoAdventureStorage");
  const AdvRule = require("../src/utils/meuMundoAdventure");
  {
    const c0 = await pool.connect();
    try {
      await AdvStore.lockAdventure(c0, A);
      await AdvStore.saveAdventure(c0, A, { xp: 50000, level: AdvRule.levelOf(50000).level, losses: 0, lossesDay: null });
    } finally {
      c0.release();
    }
  }
  const lvHigh = AdvRule.levelOf(Number((await AdvStore.getAdventure(pool, A)).xp)).level;
  const sw = await Chars.use(A, aur.id);
  const lvNew = AdvRule.levelOf(Number((await AdvStore.getAdventure(pool, A)).xp)).level;
  check("nível: o personagem trocado começa do nível 1", lvHigh > 1 && lvNew === 1, `${lvHigh} → ${lvNew}`);
  check("troca: Aurion vira o ativo", !sw.error && sw.characters.list[0].id === aur.id && sw.characters.list[0].status === "alive", JSON.stringify(sw.error || sw.swapped));
  check("troca: o antigo vai para a cápsula", sw.characters.list.some((c) => c.id === active0.id && c.status === "capsule"));
  const alive = Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [A])).rows[0].count);
  check("um vivo por pessoa", alive === 1);
  // 30 dias guardado não muda nada
  await pool.query(`UPDATE tb_mm_character SET sim_at = sim_at - INTERVAL '30 days', frozen_at = frozen_at - INTERVAL '30 days' WHERE id_character = $1`, [active0.id]);
  const back = await Chars.use(A, active0.id);
  const r0 = back.characters.list.find((c) => c.id === active0.id);
  check("volta da cápsula com o mesmo atributo (congelado não perde)", r0 && r0.status === "alive" && r0.attrs.strength === 400, JSON.stringify(r0 && r0.attrs));
  check("volta da cápsula com a mesma idade ativa", r0 && r0.activeDays === active0.activeDays, `${r0 && r0.activeDays} vs ${active0.activeDays}`);
  check("nível: quem volta da cápsula volta com o nível dele", AdvRule.levelOf(Number((await AdvStore.getAdventure(pool, A)).xp)).level === lvHigh);
  check("trocar com quem não está na cápsula é recusado", (await Chars.use(A, active0.id)).code === "notCapsule");

  // ── vagas: até 5 na cápsula pelo grant de teste
  check("sem versão jovem não vira personagem (02/12/2026)", (await Chars.testGrant(A, { species: "golem" })).code === "notPlayable");
  // 04/12: os monstros v3 viram personagem de teste do admin, do tamanho final e com o corpo deles
  const mon = await Chars.testGrant(A, { species: "mon_elefante" });
  const monC = mon.characters && mon.characters.list.find((c) => c.species === "mon_elefante");
  check("teste do admin: monstro v3 entra na cápsula", !mon.error && !!monC && monC.status === "capsule", JSON.stringify(mon.error || mon.code));
  check("monstro v3 nasce do tamanho final (4 m) e o corpo é ele", require("../src/utils/meuMundoSpecies").characterHeight({ species: "mon_elefante", growth: { stage: "young", from: Date.now() } }) === 4
    && require("../src/utils/meuMundoSpecies").characterBody({ species: "mon_elefante", stage: "young" }) === "mon_elefante");
  check("monstro v3 de cajado luta de maga, de pesada com martelo", require("../src/utils/meuMundoClans").clanOfBody("mon_pinguim") === "raposa" && require("../src/utils/meuMundoClans").usesHammer("mon_condor"));
  for (let i = 0; i < 3; i++) await Chars.testGrant(A, { species: "garras" });
  const full = await Chars.testGrant(A, { species: "garras" });
  check("cápsula cheia recusa (5 vagas)", full.code === "full", JSON.stringify(full));
  // 04/12: com a cápsula cheia o admin ainda joga um monstro v3 (não ocupa vaga) e ele vira o ativo
  const play = await Chars.testGrant(A, { species: "mon_pinguim", play: true });
  const now = play.characters && play.characters.list.find((c) => c.status === "alive");
  check("teste do admin: monstro v3 com a cápsula cheia vira o ativo", !play.error && !!now && now.species === "mon_pinguim" && play.avatar === "mon_pinguim", JSON.stringify(play.error || play.code || (now && now.species)));
  const back2 = await Chars.use(A, play.characters.list.find((c) => c.status === "capsule" && c.species !== "garras" && c.species !== "mon_elefante").id);
  check("e volta para o de antes", !back2.error, JSON.stringify(back2.error || back2.code));
  // 07/12: o Golem de Pedra (sem jovem) só entra pelo "Jogar" do admin, já como ativo
  const prevId = back2.characters.list.find((c) => c.status === "alive").id;
  const gp = await Chars.testGrant(A, { species: "golem", play: true });
  const gNow = gp.characters && gp.characters.list.find((c) => c.status === "alive");
  check("teste do admin: Golem com play vira o ativo (corpo golem)", !gp.error && !!gNow && gNow.species === "golem" && gp.avatar === "golem", JSON.stringify(gp.error || gp.code || (gNow && gNow.species)));
  check("e volta para o de antes depois do Golem", !(await Chars.use(A, prevId)).error);
  // 07/12: o "Jogar" do admin vale para qualquer jogável (deus, linha de vampiro/raposa), mesmo com a cápsula cheia
  for (const sp of ["noctis", "raposa_bruxa_f", "vampiro"]) {
    const pj = await Chars.testGrant(A, { species: sp, play: true });
    const pNow = pj.characters && pj.characters.list.find((c) => c.status === "alive");
    check(`teste do admin: ${sp} com play e cápsula cheia vira o ativo`, !pj.error && !!pNow && pNow.species === sp, JSON.stringify(pj.error || pj.code || (pNow && pNow.species)));
  }
  check("e volta para o de antes depois dos jogáveis", !(await Chars.use(A, prevId)).error);

  // ── mistura: só adultos; resultado fixo — o primeiro passa personalidade e 20% dos atributos, a espécie é escolhida
  const notAdult = await Chars.fuse(A, { a: active0.id, b: aur.id, species: "aurion" });
  check("mistura de quem não treinou nenhum dia é recusada", notAdult.code === "untrained", JSON.stringify(notAdult));
  const adult = JSON.stringify({ stage: "adult", from: Date.now() - 100 * 86400000, at: Date.now() - 50 * 86400000 });
  await pool.query(`UPDATE tb_mm_character SET growth = $2::jsonb WHERE id_character = ANY($1::uuid[])`, [[active0.id, aur.id], adult]);
  await pool.query(`UPDATE tb_mm_character SET intelligence = 900, attr_peaks = attr_peaks || '{"intelligence": 900}'::jsonb WHERE id_character = $1`, [aur.id]);
  check("mistura sem o segundo é recusada", (await Chars.fuse(A, { a: active0.id, species: "aurion" })).code === "pair");
  check("mistura consigo mesmo é recusada", (await Chars.fuse(A, { a: aur.id, b: aur.id, species: "aurion" })).code === "pair");
  check("espécie fora das dos dois é recusada", (await Chars.fuse(A, { a: aur.id, b: active0.id, species: "golem" })).code === "species");
  const temperAur = (await pool.query(`SELECT soul->>'temper' AS t FROM tb_mm_character WHERE id_character = $1`, [aur.id])).rows[0].t;
  // o PRIMEIRO é o Aurion (inteligência 900, força do pico): a espécie escolhida é a raposa
  const fz = await Chars.fuse(A, { a: aur.id, b: active0.id, species: "raposa" });
  check("mistura gera o filho da espécie escolhida", !fz.error && fz.fused && fz.fused.species === "raposa", JSON.stringify(fz.error || fz.fused));
  check("personalidade do primeiro", fz.fused && (!temperAur || fz.fused.temper === temperAur), JSON.stringify([temperAur, fz.fused && fz.fused.temper]));
  // 03/12/2026: dois adultos longe da morte = 2,5% + 2,5% = 5% do maior de cada atributo
  check("filho herda 5% do maior atributo dos dois (nenhum perto da morte)", fz.fused && fz.fused.inherited.intelligence === 45 && fz.fused.inherited.strength === 20, JSON.stringify(fz.fused && fz.fused.inherited));
  const kids = fz.characters ? fz.characters.list : [];
  const kid = kids.find((c) => c.id === fz.fused.child);
  // 02/12/2026: o filho chega com 15 anos (o acelerador saiu do jogo)
  check("o ativo era pai: o filho vira o ativo, com 15 anos", kid && kid.status === "alive" && kid.activeDays === 30 && kid.height > 1.4 && kid.lineage === 2, JSON.stringify(kid && [kid.status, kid.activeDays, kid.height, kid.lineage]));
  const fused = (await pool.query(`SELECT status FROM tb_mm_character WHERE id_character = ANY($1::uuid[])`, [[active0.id, aur.id]])).rows;
  check("os pais ficam como histórico (fused)", fused.length === 2 && fused.every((r) => r.status === "fused"));

  // ── certificado público
  const cert = await Chars.certificate(kid.certCode);
  const c = cert.certificate;
  check("certificado: série, espécie, genética e pais", c && c.serialText === kid.serialText && c.species === "raposa" && c.genetics && c.genetics.seed > 0 && c.parents.length === 2, JSON.stringify(c && { s: c.serialText, p: c.parents.length }));
  const mx = c && c.genetics && c.genetics.mix;
  check("certidão da mistura: contagem, primeiro, espécie escolhida", mx && mx.count === 1 && mx.first === "a" && mx.species === "b" && mx.a.serialText === aur.serialText && mx.a.kind === "character" && !("odds" in mx), JSON.stringify(mx));
  check("certificado sem dados do dono além do apelido", c && !("id_user" in c) && !("email" in c) && !JSON.stringify(cert).includes(A));
  check("código inválido = não encontrado", (await Chars.certificate("zzz")).code === "notFound");
  // ── 02/12/2026 (Alex): o laboratório refeito — embrião, genética, acelerador e Cápsula saíram
  for (const m of ["buyEmbryo", "buyGenetics", "accelerate", "useCapsule"]) check(`sem ${m}`, typeof Chars[m] !== "function");
  const B = crypto.randomUUID();
  await pool.query(`INSERT INTO tb_user VALUES ($1, 'bia', 'bia@mm.test', FALSE)`, [B]);
  await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'vampiro', 'm') ON CONFLICT DO NOTHING`, [B]);
  await Life.peek(B);
  const bal = async () => Number((await pool.query(`SELECT balance FROM emerald_wallets WHERE user_id = $1`, [B])).rows[0]?.balance ?? 0);
  const lab = (await Chars.list(B)).characters.lab;
  check("laboratório: sem embrião, genética nem acelerador na lista", lab && !lab.free && !("embryos" in lab) && !("genes" in lab) && !("accelPrice" in lab), JSON.stringify(Object.keys(lab || {})));
  const gq = async (u, item) => Number((await pool.query(`SELECT qty FROM tb_mm_gear WHERE id_user = $1 AND item_id = $2`, [u, item])).rows[0]?.qty ?? 0);
  const setFrag = (u, item, qty) => pool.query(`INSERT INTO tb_mm_gear (id_user, item_id, qty) VALUES ($1, $2, $3) ON CONFLICT (id_user, item_id) DO UPDATE SET qty = EXCLUDED.qty`, [u, item, qty]);
  const vamp = (await Chars.list(B)).characters.list[0];

  // ── USAR FRAGMENTOS: especial 200, deus 250; o personagem desperta e sai andando
  check("usar fragmentos: raposa não desperta", (await Chars.summon(B, { species: "raposa", key: "summon-0000" })).code === "notPlayable");
  check("usar fragmentos: guardião ainda não desperta", (await Chars.summon(B, { species: "selene", key: "summon-0001" })).code === "notPlayable");
  check("usar fragmentos: pedido sem chave é recusado", (await Chars.summon(B, { species: "ciborgue" })).code === "key");
  await setFrag(B, "frag_personagem_ciborgue", 199);
  check("usar fragmentos: 199 de 200 é recusado", (await Chars.summon(B, { species: "ciborgue", key: "summon-0002" })).code === "fragments");
  const g0 = Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_character_grant WHERE id_user = $1`, [B])).rows[0].count);
  check("recusa não gasta nem deixa grant", g0 === 0 && (await gq(B, "frag_personagem_ciborgue")) === 199, String(g0));
  await setFrag(B, "frag_personagem_ciborgue", 205);
  const sm = await Chars.summon(B, { species: "ciborgue", key: "summon-0003" });
  const cib0 = sm.characters && sm.characters.list.find((c) => c.id === (sm.summoned || {}).id);
  check("usar fragmentos: Ciborgue desperta e sai andando, com 15 anos", !sm.error && cib0 && cib0.status === "alive" && cib0.species === "ciborgue" && cib0.activeDays === 30 && sm.characters.list[0].id === cib0.id, JSON.stringify(sm.error || cib0));
  check("usar fragmentos: gastou 200", (await gq(B, "frag_personagem_ciborgue")) === 5 && sm.summoned.used === 200);
  check("usar fragmentos: o de antes foi para o freezer", sm.characters.list.some((c) => c.id === vamp.id && c.status === "capsule") && sm.characters.capsule.used === 1);
  check("usar fragmentos: um vivo por pessoa", Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [B])).rows[0].count) === 1);
  const sm2 = await Chars.summon(B, { species: "ciborgue", key: "summon-0003" });
  check("usar fragmentos: mesmo pedido não gasta duas vezes", !sm2.error && sm2.repeat === true && (await gq(B, "frag_personagem_ciborgue")) === 5, JSON.stringify(sm2.error || sm2.repeat));
  // freezer cheio: o ativo não tem vaga para congelar
  for (let i = 0; i < 4; i++) await pool.query(`INSERT INTO tb_mm_character_grant (id_user, species, sex, source, ref) VALUES ($1, 'garras', 'f', 'gift', $2)`, [B, `teste-${i}`]);
  const lf = await Chars.list(B);
  check("freezer com 5", lf.characters.capsule.used === 5, String(lf.characters.capsule.used));
  await setFrag(B, "frag_deus_noctis", 250);
  check("usar fragmentos com o freezer cheio é recusado e não gasta", (await Chars.summon(B, { species: "noctis", key: "summon-0004" })).code === "full" && (await gq(B, "frag_deus_noctis")) === 250);

  // ── MISTURA com o ativo fora dos pais: o ativo vai para o freezer e o filho sai andando, com 15 anos
  const golems = lf.characters.list.filter((c) => c.species === "garras").slice(0, 2);
  await pool.query(`UPDATE tb_mm_character SET growth = $2::jsonb WHERE id_character = ANY($1::uuid[])`, [golems.map((g) => g.id), adult]);
  const fm = await Chars.fuse(B, { a: golems[0].id, b: golems[1].id, species: "garras" });
  check("usar fragmentos: Golem (sem jovem) não desperta", (await Chars.summon(B, { species: "golem", key: "summon-0009" })).code === "notPlayable");
  const kidB = fm.characters && fm.characters.list.find((c) => c.id === (fm.fused || {}).child);
  check("mistura de dois congelados: o filho sai andando, com 15 anos", !fm.error && kidB && kidB.status === "alive" && kidB.activeDays === 30 && kidB.trainedDays === 0 && fm.fused.active === true && fm.characters.list[0].id === kidB.id, JSON.stringify(fm.error || kidB));
  check("mistura: o Ciborgue (ativo) foi para o freezer", fm.characters.list.some((c) => c.id === cib0.id && c.status === "capsule") && fm.characters.capsule.used === 4, String(fm.characters && fm.characters.capsule.used));
  check("mistura: um vivo por pessoa", Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [B])).rows[0].count) === 1);
  const sm3 = await Chars.summon(B, { species: "noctis", key: "summon-0005" });
  check("agora tem vaga: Noctis desperta com 250", !sm3.error && sm3.summoned && sm3.summoned.used === 250 && (await gq(B, "frag_deus_noctis")) === 0 && sm3.characters.list[0].species === "noctis", JSON.stringify(sm3.error || sm3.summoned));
  check("admin compra de graça", (await Chars.list(A)).characters.lab.free === true);

  // ── 02/12/2026: loja de fragmentos (deus 250 × 3.600; especial 200 × 1.500; teto 10/dia por personagem)
  const fq = async (u, item) => Number((await pool.query(`SELECT qty FROM tb_mm_gear WHERE id_user = $1 AND item_id = $2`, [u, item])).rows[0]?.qty ?? 0);
  const shop = (await Chars.list(B)).characters.lab.fragments;
  const noc = shop.find((o) => o.species === "noctis");
  const cib = shop.find((o) => o.species === "ciborgue");
  check("loja: deus pede 250 a 3.600; especial 200 a 1.500; 10 por dia", noc && noc.need === 250 && noc.price === 3600 && noc.left === 10 && noc.item === "frag_deus_noctis" && cib && cib.need === 200 && cib.price === 1500 && cib.item === "frag_personagem_ciborgue", JSON.stringify([noc, cib]));
  // 05/12: + as 8 linhas de corpo das classes (Brasa, Rochedo, Manopla, Bruxa — menino e menina)
  check("loja: só os 9 jogáveis com jovem + as 8 linhas (sem raposa, Aurion, Golem, Cavaleiro, Brutamontes)", !shop.some((o) => ["raposa", "aurion", "golem", "cavaleiro", "brutamontes"].includes(o.species)) && shop.length === 17 && shop.filter((o) => /_(brasa|rochedo|manopla|bruxa)/.test(o.species)).length === 8, JSON.stringify(shop.map((o) => o.species)));
  check("loja: raposa não se vende", (await Chars.buyFragments(B, { species: "raposa", qty: 1, key: "frag-0000" })).code === "fragShop");
  check("loja: quantidade fora do lote é recusada", (await Chars.buyFragments(B, { species: "noctis", qty: 5, key: "frag-0001" })).code === "fragQty");
  await pool.query(`UPDATE emerald_wallets SET balance = 0 WHERE user_id = $1`, [B]);
  check("loja: sem Esmeralda é recusado", (await Chars.buyFragments(B, { species: "noctis", qty: 10, key: "frag-0002" })).code === "coins");
  check("loja: recusa não gasta o teto do dia", (await Chars.list(B)).characters.lab.fragments.find((o) => o.species === "noctis").left === 10);
  await pool.query(`UPDATE emerald_wallets SET balance = 50000 WHERE user_id = $1`, [B]);
  const fb = await Chars.buyFragments(B, { species: "noctis", qty: 10, key: "frag-0003" });
  check("loja: 10 fragmentos de Noctis por 36.000", !fb.error && fb.bought && fb.bought.qty === 10 && fb.bought.paid === 36000 && (await fq(B, "frag_deus_noctis")) === 10 && (await bal()) === 14000, JSON.stringify(fb.error || fb.bought) + " " + (await bal()));
  const fb2 = await Chars.buyFragments(B, { species: "noctis", qty: 10, key: "frag-0003" });
  check("loja: mesmo pedido não compra duas vezes", !fb2.error && fb2.repeat === true && (await fq(B, "frag_deus_noctis")) === 10 && (await bal()) === 14000);
  check("loja: passou do teto do dia é recusado", (await Chars.buyFragments(B, { species: "noctis", qty: 1, key: "frag-0004" })).code === "fragDaily" && (await bal()) === 14000);
  const fb3 = await Chars.buyFragments(B, { species: "ciborgue", qty: 1, key: "frag-0005" });
  check("loja: o teto é por personagem (Ciborgue ainda compra; tinha 5 de sobra)", !fb3.error && (await fq(B, "frag_personagem_ciborgue")) === 6 && (await bal()) === 12500, JSON.stringify(fb3.error) + " " + (await bal()));
  const left = (await Chars.list(B)).characters.lab.fragments;
  check("loja: a lista mostra o que tem e o que sobra hoje", left.find((o) => o.species === "noctis").have === 10 && left.find((o) => o.species === "noctis").left === 0 && left.find((o) => o.species === "ciborgue").left === 9);
  const fa = await Chars.buyFragments(A, { species: "kragor", qty: 10, key: "frag-0006" });
  check("loja: admin não paga", !fa.error && fa.bought.paid === 0 && (await fq(A, "frag_deus_kragor")) === 10, JSON.stringify(fa.error || fa.bought));

  // ── 03/12/2026 (Alex): mistura pela qualidade, a Nívea leva o morto e sem energia não luta
  const Cc = crypto.randomUUID();
  await pool.query(`INSERT INTO tb_user VALUES ($1, 'caio', 'caio@mm.test', FALSE)`, [Cc]);
  await pool.query(`INSERT INTO tb_mm_clan (id_user, clan, sex) VALUES ($1, 'vampiro', 'm') ON CONFLICT DO NOTHING`, [Cc]);
  await Life.peek(Cc);
  for (let i = 0; i < 2; i++) await pool.query(`INSERT INTO tb_mm_character_grant (id_user, species, sex, source, ref) VALUES ($1, 'garras', 'f', 'gift', $2)`, [Cc, `q-${i}`]);
  const lq = (await Chars.list(Cc)).characters.list.filter((c) => c.status === "capsule");
  const oldQ = JSON.stringify({ stage: "adult", from: Date.now() - 40 * 86400000, at: Date.now() - 20 * 86400000, ageV: 1, ageOff: 0, wins: 700, old: { at: Date.now() - 3600000, deathAt: Date.now() + 100 * 86400000, quality: true } });
  await pool.query(`UPDATE tb_mm_character SET growth = $2::jsonb WHERE id_character = ANY($1::uuid[])`, [lq.map((c) => c.id), oldQ]);
  await pool.query(`UPDATE tb_mm_character SET strength = 1000, attr_peaks = attr_peaks || '{"strength": 1000}'::jsonb WHERE id_character = $1`, [lq[0].id]);
  const lq2 = (await Chars.list(Cc)).characters.list.find((c) => c.id === lq[0].id);
  check("lista mostra velho com selo e a nota na mistura", lq2 && lq2.age && lq2.age.stage === "old" && lq2.age.quality === true && lq2.mixGrade === "quality", JSON.stringify(lq2 && [lq2.age, lq2.mixGrade]));
  const fq2 = await Chars.fuse(Cc, { a: lq[0].id, b: lq[1].id, species: "garras" });
  check("dois velhos com selo: o filho leva 30% do maior atributo", !fq2.error && fq2.fused && fq2.fused.inherited.strength === 300, JSON.stringify(fq2.error || (fq2.fused && fq2.fused.inherited)));
  const kq = fq2.fused ? (await pool.query(`SELECT genetics->'mix' AS m FROM tb_mm_character WHERE id_character = $1`, [fq2.fused.child])).rows[0].m : null;
  check("certidão guarda a % e a nota dos dois", kq && kq.pct === 0.3 && kq.grades && kq.grades.a === "quality" && kq.grades.b === "quality", JSON.stringify(kq));

  // sem energia: não abre luta; o café dá as lutas
  const Adv = require("../src/services/MeuMundoAdventureService");
  const act = (await pool.query(`SELECT id_character FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [Cc])).rows[0].id_character;
  await pool.query(`UPDATE tb_mm_character SET energy = 0, spent = $2::jsonb WHERE id_character = $1`, [act, JSON.stringify({ at: Date.now(), grace: 0, coffee: false })]);
  const fs0 = await Adv.fightStart(Cc, { origin: "laminas", kind: "cavaleiro" });
  check("sem energia: a luta é recusada", fs0.code === "spent", JSON.stringify(fs0.code || Object.keys(fs0)));
  check("sem energia: minijogo recusado", (await Life.playBlock(Cc)) === "spent");
  await pool.query(`UPDATE tb_mm_character SET spent = $2::jsonb WHERE id_character = $1`, [act, JSON.stringify({ at: Date.now(), grace: 1, coffee: true })]);
  const fs1 = await Adv.fightStart(Cc, { origin: "laminas", kind: "cavaleiro" });
  const sp1 = (await pool.query(`SELECT spent FROM tb_mm_character WHERE id_character = $1`, [act])).rows[0].spent;
  check("com o café: abre a luta e gasta uma", !fs1.code && sp1 && sp1.grace === 0, JSON.stringify([fs1.code, sp1]));

  // morreu: a Nívea leva o corpo (metade) para o freezer, só para a mistura; nasce outro
  await pool.query(`UPDATE tb_mm_character SET status = 'dead', died_at = NOW(), death_cause = 'velhice', strength = 400, attr_peaks = attr_peaks || '{"strength": 500}'::jsonb, spent = NULL WHERE id_character = $1`, [act]);
  const nv = await Life.newcomer(Cc);
  check("a Nívea leva: guarda metade", !nv.error && nv.nivea && nv.nivea.keep === 0.5 && nv.inherited === null, JSON.stringify(nv.error || nv.nivea));
  const body = (await pool.query(`SELECT status, strength, attr_peaks->>'strength' AS pk, growth FROM tb_mm_character WHERE id_character = $1`, [act])).rows[0];
  check("o corpo vai para o freezer com metade e marcado como final", body.status === "capsule" && Number(body.strength) === 200 && Number(body.pk) === 250 && body.growth && body.growth.final, JSON.stringify(body));
  check("um vivo por pessoa depois da Nívea", Number((await pool.query(`SELECT COUNT(*) FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [Cc])).rows[0].count) === 1);
  check("o morto não descongela", (await Chars.use(Cc, act)).code === "final");

  // 07/12 (mig 483): conta ZERADA (sem personagem) escolhe uma LINHA → entra com ela, não com o clássico.
  // A escolha (POST /clan) vem antes do personagem nascer: ele nasce no withLife (nome do personagem).
  const Mm = require("../src/services/MeuMundoService");
  const cases = [
    ["vampiro", "f", "vampiro_brasa", "vampiro_brasa", "m"], // a linha manda no sexo
    ["raposa", "m", "raposa_bruxa_f", "raposa_bruxa_f", "f"],
    ["vampiro", "f", null, "vampiro", "f"], // o clássico segue igual
  ];
  for (const [clan, sex, line, species, sx] of cases) {
    const U = crypto.randomUUID();
    await pool.query(`INSERT INTO tb_user VALUES ($1, $2, $3, FALSE)`, [U, `l${U.slice(0, 6)}`, `${U.slice(0, 6)}@mm.test`]);
    const ch = await Mm.chooseClan(U, line ? { clan, sex, line } : { clan, sex });
    const k = (await pool.query(`SELECT clan, sex, line FROM tb_mm_clan WHERE id_user = $1`, [U])).rows[0];
    check(`escolha ${line || clan}: a linha fica na classe`, !ch.error && k && k.line === line && k.sex === sx, JSON.stringify([ch.error, k]));
    await Life.setPetName(U, "Teste");
    const born = (await pool.query(`SELECT species, sex FROM tb_mm_character WHERE id_user = $1 AND status = 'alive'`, [U])).rows[0];
    check(`escolha ${line || clan}: o personagem nasce com ela`, born && born.species === species && born.sex === sx, JSON.stringify(born));
    const MmS = require("../src/storages/MeuMundoStorage");
    const bodyNow = await MmS.getBody(pool, U);
    check(`escolha ${line || clan}: o corpo do jogo é o dela`, line ? String(bodyNow).startsWith(line) : !/_(brasa|rochedo|manopla|bruxa)/.test(String(bodyNow)), String(bodyNow));
  }
  const bad = await Mm.chooseClan(crypto.randomUUID(), { clan: "raposa", sex: "m", line: "vampiro_brasa" });
  check("linha de outra classe é recusada", bad.code === "bad_clan");


  console.log(`\n${PASS} ok, ${FAIL} falha(s)`);
  await pool.end();
  process.exit(FAIL ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
