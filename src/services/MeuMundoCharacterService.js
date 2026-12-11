// src/services/MeuMundoCharacterService.js — MEU MUNDO 3D B3 (2026-11-08): PERSONAGENS.
//
// Decisões do Alex (docs/CRONOGRAMA_2026-11.md, "B3 — decisões"): vários personagens por
// jogador e UM ativo; os outros ficam na CÁPSULA congelados (Life.freeze/thaw); FUSÃO de
// dois adultos vivos consome os pais e o filho nasce com 20% do maior pico de cada
// atributo; a espécie do filho é escolhida entre as dos pais (sem sorteio); certificado
// público por link. A regra das espécies, da altura e da fusão é a GERADA do front
// (utils/meuMundoCharacters.js). Sem cápsula sorteada paga (loot box é proibida para
// menores — ECA Digital, Lei 15.211/2025): personagem novo vem de fusão, prêmio (B9),
// mercado (B4), FRAGMENTOS (02/12/2026: "Usar fragmentos" no Laboratório) ou da conversão da
// mig 340, sempre por tb_mm_character_grant. Embrião, genética, acelerador e o item Cápsula
// saíram do jogo em 02/12/2026 (pedido do Alex).
//
// Tudo que mexe na vida passa pelo núcleo MeuMundoLifeService.withLife (mesma transação,
// mesmo lock da pessoa): trocar = congelar o ativo e descongelar outro.

const crypto = require("crypto");
const pool = require("../databases");
const LS = require("../storages/MeuMundoLifeStorage");
const { rowToState } = require("../storages/MeuMundoLifeStorage");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const Life = require("../utils/meuMundoLife");
const Soul = require("../utils/meuMundoSoul");
const Chars = require("../utils/meuMundoCharacters");
const { characterBody, characterHeight, speciesOf } = require("../utils/meuMundoSpecies");

/** Require tardio (o serviço da vida usa este para entregar os grants). */
const LifeService = () => require("./MeuMundoLifeService");
const PowerService = () => require("./MeuMundoPowerService");
const MarketService = () => require("./MeuMundoMarketService");

const ERRORS = {
  notFound: ["Personagem não encontrado", 404],
  notCapsule: ["Esse personagem não está na cápsula", 409],
  busy: ["Ele está internado ou preso: espere sair para trocar", 409],
  pair: ["Escolha dois personagens diferentes", 400],
  alive: ["Só personagens vivos podem fundir", 409],
  adult: ["Só dois adultos podem fundir", 409],
  untrained: ["Só entra na mistura quem você já treinou pelo menos 1 dia", 409],
  species: ["A espécie do filho tem que ser a de um dos pais", 400],
  sex: ["Sexo inválido", 400],
  full: ["A cápsula está cheia", 409],
  badSpecies: ["Espécie inválida", 400],
  admin: ["Só para administrador", 403],
  stage: ["Idade inválida", 400],
  coins: ["Moedas insuficientes", 402],
  key: ["Pedido inválido", 400],
  gone: ["Esse personagem não está vivo nem na cápsula", 409],
  fragShop: ["Esse personagem não tem fragmento à venda", 400],
  fragQty: ["Quantidade inválida", 400],
  fragDaily: ["Você já comprou o máximo de fragmentos dele hoje", 409],
  notPlayable: ["Esse personagem ainda não pode ser despertado", 409],
  fragments: ["Fragmentos insuficientes", 409],
  // 03/12/2026: quem a Nívea levou fica no freezer só para a mistura
  final: ["Ele já morreu: a Nívea o guardou só para a mistura", 409],
  // F7 (09/12/2026): anunciado no Mercado = travado (cancele o anúncio antes)
  listed: ["Esse personagem está anunciado no Mercado: cancele o anúncio antes", 409],
  // A7 (11/12/2026): personagem comprado em R$ durante a garantia / estornado depois dela
  warranty: ["Personagem comprado em garantia: ele não pode ser descongelado, misturado nem vendido até a garantia acabar", 409],
  lockedDispute: ["Esse personagem está travado por uma contestação de pagamento; a equipe vai decidir", 409],
};
const charLock = (db, id) => require("./MeuMundoCharSaleCheckoutService").lockOf(db, id);


/** AGE (03/12/2026): etapa, selo e se já morreu — o que a mistura e a tela leem. */
function ageOfState(s) {
  const g = (s && s.growth) || {};
  return { stage: Life.ageStage(s), quality: !!(g.old && g.old.quality), final: Life.isFinal(s) };
}
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};

// "skin" = valor gravado na mig 340 (os primeiros personagens, "fundadores"); não existe skin no jogo.
/** Espécies fora do jogo que só o teste do admin joga (sem vaga, já como ativo). */
const ADMIN_PLAY_ONLY = new Set(["golem"]);
const ORIGIN_OF_SOURCE = { skin: "skin", prize: "prize", gift: "gift", admin_test: "admin_test", lab: "lab", summon: "summon" };
const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const newSeed = () => crypto.randomInt(1, 2 ** 31 - 1);
const ms = (v) => (v == null ? null : new Date(v).getTime());
const iso = (v) => (v == null ? null : new Date(v).toISOString());
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/** A alma com o temperamento trocado e os gostos que vêm com ele (o psicopata gosta de lutar…). */
function withTemper(soul, temper) {
  if (!temper || temper === soul.temper) return soul;
  const out = { ...soul, temper, likes: { ...soul.likes }, hates: { ...soul.hates } };
  if (temper === "psicopata") out.likes.act = "fight";
  else if (temper === "competitivo") out.likes.act = "minigame";
  else if (temper === "bondoso") out.likes.act = "praying";
  if (temper === "covarde") out.hates.act = "fight";
  if (out.likes.act === out.hates.act) out.hates.act = out.likes.act === "studying" ? "working" : "studying";
  return out;
}

/** Maior valor já alcançado em cada atributo (o que a fusão e a herança olham). */
const peaksOf = (s) => Object.fromEntries(Life.ATTRS.map((k) => [k, Math.max(Number(s[k]) || 0, Number(s.peaks && s.peaks[k]) || 0)]));

/**
 * Genética de nascença (certificado): semente, personalidade, temperamento, atributos, altura (pela espécie: deus 1,40)
 * e a CLASSE (10/12/2026): sorteada pela semente acima do piso da espécie (deus ≥ S), `origin` "grant" (quem
 * chega de presente, prêmio, herdeiro, o primeiro) salvo quando `extra.rank` diz outra (convocação, mistura).
 */
function geneticsOf(s, extra = {}, species = null) {
  const so = Soul.soulOf(s);
  return {
    seed: s.seed,
    personality: s.personality,
    temper: so.temper,
    attrs: Object.fromEntries(Life.ATTRS.map((k) => [k, r2(s[k])])),
    birthHeight: Chars.birthHeight(species),
    rank: { id: Chars.birthRank(s.seed, species), origin: "grant" },
    ...extra,
  };
}

/**
 * CLASSE do indivíduo (10/12/2026): `genetics.rank.id` gravado; quem é de antes da regra sai da própria semente
 * (legacyRank: sem piso, deus abaixo de S sobe para S) até ser gravado por ensureRank.
 */
function rankOf(row, species) {
  const g = row && row.genetics;
  if (g && g.rank && Chars.isCharRank(g.rank.id)) return g.rank.id;
  return Chars.legacyRank(Number(row && row.seed) || Number(g && g.seed) || 1, species);
}

/** Grava a classe de quem é de antes (uma vez; `origin: "legacy"`). Linha sem genética (antes do B3) fica pela semente. */
async function ensureRank(c, row, species, now) {
  const g = row && row.genetics;
  if (!g || (g.rank && Chars.isCharRank(g.rank.id))) return;
  const rank = { id: rankOf(row, species), origin: "legacy", at: iso(now) };
  await LS.setRank(c, row.id_character, rank);
  g.rank = rank;
}

/** Genética de quem nasceu antes do B3 (NULL na coluna): sai da semente, que é determinística. */
function legacyGenetics(row) {
  const b = Life.birth(row.seed, 0);
  Soul.soulOf(b);
  return { ...geneticsOf(b), birthHeight: 1.4, legacy: true };
}

/**
 * Quem chegou com 15 anos (arrivalGrowth) entre a entrega de 02/12/2026 e a marca `head`: os 30 dias
 * que ele trouxe não são treino. Depois disso o próprio crescimento traz `head`.
 */
const ARRIVAL_SINCE = Date.parse("2026-12-02T22:00:00Z");
const NOT_ARRIVAL = new Set(["hospede", "heir"]);
function growthOf(row, s) {
  const g = s && s.growth;
  if (!g || g.head != null) return g;
  if (!NOT_ARRIVAL.has(row.origin) && ms(row.born_at) >= ARRIVAL_SINCE) return { ...g, head: Chars.GROW.YOUNG_DAYS };
  return g;
}

/** Clã e sexo do jogador (a espécie de quem não tem segue a classe). */
async function clanOf(db, idUser) {
  const r = await db.query(`SELECT clan, sex FROM tb_mm_clan WHERE id_user = $1`, [idUser]);
  return r.rows[0] || { clan: null, sex: null };
}

/** Resumo de um personagem para a tela da cápsula e do ranking. `s` = estado (simulado se for o ativo). */
function summary(row, s, k, now) {
  const active = row.status === "alive";
  // Congelado: tudo parado no instante em que foi guardado.
  const t = active ? now : s.simAt;
  const stage = s.growth && s.growth.stage === "adult" ? "adult" : "young";
  const who = { species: row.species, sex: row.sex, clan: k.clan, clanSex: k.sex };
  const so = Soul.soulOf(s);
  return {
    id: row.id_character,
    serial: Number(row.serial),
    serialText: Chars.serialText(row.serial),
    certCode: row.cert_code,
    status: row.status,
    species: speciesOf(row.species, k.clan),
    sex: Chars.speciesSex(speciesOf(row.species, k.clan), row.sex || k.sex),
    body: characterBody({ ...who, stage }),
    height: characterHeight({ ...who, growth: s.growth }, t),
    stage,
    adult: stage === "adult",
    // AGE (03/12/2026): jovem/adulto/velho, selo de qualidade, morto (Nívea) e a nota na mistura
    age: ageOfState(s),
    mixGrade: Chars.mixGrade(ageOfState(s)),
    activeDays: Chars.activeDays(s.growth, t),
    // 03/12/2026: dias treinados com a pessoa (a mistura pede FUSION.MIN_DAYS)
    trainedDays: Chars.trainedDays(growthOf(row, s), t),
    lifeLeftDays: Math.max(0, Math.round(Life.LIFE.DAYS - (s.wearDays || 0))),
    lineage: row.lineage_gen,
    origin: row.origin,
    // CLASSE (10/12/2026): a classe do indivíduo (E … divine = "Mítica")
    rank: rankOf(row, speciesOf(row.species, k.clan)),
    summonSeries: row.summon_series == null ? null : Number(row.summon_series),
    petName: so.petName || null,
    temper: so.temper,
    attrs: Object.fromEntries(Life.ATTRS.map((x) => [x, Math.round(Number(s[x]) || 0)])),
    peaks: Object.fromEntries(Object.entries(peaksOf(s)).map(([x, v]) => [x, Math.round(v)])),
    power: row.power == null ? null : Number(row.power),
    frozenAt: iso(row.frozen_at),
    bornAt: iso(row.born_at),
  };
}

/**
 * Entrega os personagens pendentes (tb_mm_character_grant) direto na cápsula. Chamado
 * pelo withLife (toda leitura/ação), dentro da transação e do lock da pessoa. Grants da
 * conversão da mig 340 e prêmios entram mesmo com a cápsula cheia (nada se perde).
 * `avoid` = a personalidade de quem a pessoa está jogando agora: o novo nasce com outra
 * (25/11, Alex: "pegou outro personagem, outra personalidade").
 */
async function claimGrants(c, idUser, now, avoid = null) {
  const grants = await LS.openGrants(c, idUser);
  const created = [];
  for (const g of grants) {
    if (!Chars.speciesById(g.species)) {
      await LS.claimGrant(c, g.id_grant, null);
      continue;
    }
    const n = Life.birth(newSeed(), now);
    n.status = "capsule";
    // 02/12/2026 (Alex): todo personagem que chega na cápsula já tem 15 anos (jovem completo)
    n.growth = Chars.arrivalGrowth(n.growth, now);
    n.soul = Soul.bornSoul(n.seed, avoid, now);
    const origin = ORIGIN_OF_SOURCE[g.source] || "gift";
    const row = await LS.insert(c, idUser, await LS.nextGeneration(c, idUser), n, {
      species: g.species,
      sex: Chars.speciesSex(g.species, g.sex),
      origin,
      genetics: geneticsOf(n, g.source === "summon" ? { rank: { id: Chars.birthRank(n.seed, g.species), origin: "summon" } } : {}, g.species),
      ownerReason: origin === "prize" ? "prize" : origin === "gift" ? "gift" : origin === "lab" ? "market" : "origin",
    });
    await LS.claimGrant(c, g.id_grant, row.id_character);
    await LS.insertEvents(c, row.id_character, [{ at: now, kind: "born", data: { origin, species: g.species } }]);
    await PowerService().refresh(c, idUser, row.id_character, n);
    created.push(row.id_character);
  }
  return created;
}

// ── 02/12/2026 (Alex): FRAGMENTOS no Laboratório da Dra. Nívea ──
// "Usar fragmentos" desperta os jogáveis (PLAYABLE do bestiário): especial `frag_personagem_<id>`
// (Chars.FRAGMENT_NEED.special = 200) e deus `frag_deus_<id>` (250). A loja vende esses mesmos
// fragmentos (preço e teto diário em Chars.FRAGMENT_SHOP); o que a pessoa já tem vem da mochila.
const Bestiary = () => require("../utils/mmItems/catalog/bestiary");
function fragmentOffer(species) {
  const d = Chars.speciesById(species);
  const need = Chars.fragmentNeed(species);
  if (!d || need == null || !Bestiary().PLAYABLE.has(species)) return null;
  return { species, kind: d.kind, item: d.kind === "god" ? `frag_deus_${species}` : `frag_personagem_${species}`, need };
}
async function fragmentShop(c, idUser, now, free) {
  const GearStore = require("../storages/MeuMundoGearStorage");
  const offers = [...Bestiary().PLAYABLE].map(fragmentOffer).filter(Boolean);
  const have = await GearStore.qtyMap(c, idUser, offers.map((o) => o.item));
  const today = await GearStore.fragmentBuysToday(c, idUser, now);
  return offers.map((o) => ({
    ...o,
    have: have[o.item] || 0,
    price: free ? 0 : Chars.fragmentPrice(o.species),
    left: Math.max(0, Chars.FRAGMENT_SHOP.DAILY - (today[o.species] || 0)),
  }));
}

/**
 * O FREEZER: o ativo vai para a cápsula, congelado. Grava já — o índice único de "um vivo por
 * pessoa" precisa dele fora antes de outro sair andando. Morto: só marca a morte como vista.
 * Devolve o erro (internado/preso não congela) ou null.
 */
async function freezeActive(c, s, ctx, by) {
  if (s.status === "alive") {
    if (s.activity.kind === "hospital" || s.activity.kind === "jail") return fail("busy");
    Life.freeze(s, ctx.now);
    s.status = "capsule";
    await LS.save(c, ctx.row.id_character, s);
    await LS.markFrozen(c, ctx.row.id_character, ctx.now);
    ctx.events.push({ at: ctx.now, kind: "capsule_in", data: { by } });
  } else if (s.status === "dead") {
    await LS.markDeathSeen(c, ctx.row.id_character);
    // 03/12/2026: trocou com o morto na cama = a Nívea leva o corpo para o freezer (metade dos atributos)
    const lost = Life.niveaTakes(s, ctx.now);
    await LS.save(c, ctx.row.id_character, s);
    await LS.markFrozen(c, ctx.row.id_character, ctx.now);
    ctx.events.push({ at: ctx.now, kind: "nivea", data: { lost } });
  }
  return null;
}

/**
 * Descongela `target` (linha da cápsula, travada) e ele vira o ativo. 25/11 (Alex): pegou outro =
 * outra personalidade — quem nunca saiu da cápsula e veio com a MESMA de `before` (quem a pessoa
 * jogava) é sorteado de novo sem ela; a certidão acompanha. Quem já foi jogado é ele mesmo.
 */
async function thawInto(c, ctx, target, before) {
  const ts = rowToState(target);
  const neverPlayed = !!target.frozen_at && !!target.born_at && ms(target.frozen_at) === ms(target.born_at);
  if (neverPlayed && before && Soul.soulOf(ts).temper === before) {
    const petName = ts.soul.petName || null;
    ts.soul = { ...Soul.bornSoul(ts.seed, before, ts.bornAt), petName };
    await LS.setBirthTemper(c, target.id_character, ts.soul.temper);
  }
  Soul.soulOf(ts);
  const shift = Life.thaw(ts, ctx.now);
  ts.status = "alive";
  await LS.save(c, target.id_character, ts);
  await LS.markThawed(c, target.id_character);
  ctx.newRow = target;
  ctx.newState = ts;
  ctx.newEvents = [{ at: ctx.now, kind: "capsule_out", data: { frozenMs: shift } }];
}

class MeuMundoCharacterService {
  /** GET /characters — o ativo (simulado até agora) + a cápsula (congelados). */
  static async list(idUser) {
    return LifeService().withLife(idUser, async (s, ctx) => ({ characters: await MeuMundoCharacterService.mine(ctx.client, idUser, s, ctx) }));
  }

  /** Lista dentro de uma transação já aberta (o ativo usa o estado `s` simulado). */
  static async mine(c, idUser, s, ctx) {
    const k = await clanOf(c, idUser);
    const rows = await LS.listMine(c, idUser);
    const activeId = (ctx.newRow || ctx.row).id_character;
    const list = [];
    for (const row of rows) {
      // morto antigo: só o ativo (tela de morte) aparece
      if (row.status === "dead" && row.id_character !== activeId) continue;
      await ensureRank(c, row, speciesOf(row.species, k.clan), ctx.now);
      const st = row.id_character === activeId ? ctx.newState || s : rowToState(row);
      list.push(summary(row, st, k, ctx.now));
    }
    const used = list.filter((x) => x.status === "capsule").length;
    const free = await MeuMundoStorage.isAdmin(c, idUser);
    const lab = {
      free,
      inherit: Chars.FUSION.INHERIT,
      // 02/12/2026: os fragmentos dos jogáveis (Usar fragmentos + a loja)
      fragments: await fragmentShop(c, idUser, ctx.now, free),
      fragDaily: Chars.FRAGMENT_SHOP.DAILY,
      fragBatch: Chars.FRAGMENT_SHOP.BATCH,
    };
    // quantas misturas tem a linha de cada um (certidão)
    for (const x of list) {
      const row = rows.find((r) => r.id_character === x.id);
      x.mixCount = Number(row && row.genetics && row.genetics.mix && row.genetics.mix.count) || 0;
    }
    return { list, capsule: { used, slots: Chars.CAPSULE.SLOTS }, species: Chars.SPECIES_IDS, lab };
  }

  /**
   * POST /characters/:id/use — DESCONGELAR (o freezer do Laboratório e a cápsula do Status): o ativo
   * vai para a cápsula (congelado) e este sai dela (descongela de onde parou). Com o ativo morto, só
   * tira o outro da cápsula.
   */
  static async use(idUser, rawId) {
    if (!UUID.test(String(rawId || ""))) return fail("notFound");
    return LifeService().withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const target = await LS.lockCharacter(c, idUser, rawId);
      if (!target) return fail("notFound");
      if (target.status !== "capsule") return fail("notCapsule");
      if (Life.isFinal(rowToState(target))) return fail("final");
      if (await MarketService().openListing(c, target.id_character)) return fail("listed");
      const held = await charLock(c, target.id_character);
      if (held) return fail(held);
      const before = Soul.soulOf(s).temper;
      const frozen = await freezeActive(c, s, ctx, "swap");
      if (frozen) return frozen;
      await thawInto(c, ctx, target, before);
      return { swapped: { from: ctx.row.id_character, to: target.id_character } };
    }).then((out) => (out && !out.error ? MeuMundoCharacterService.withList(idUser, out) : out));
  }

  /**
   * POST /characters/fuse { a, b, species } — a MISTURA do Laboratório de Criogenia (pedido do
   * Alex, 09/11; refeita em 02/12/2026; regra em characters/rules.ts). `a` é o PRIMEIRO e `b` o
   * segundo, dois personagens da pessoa com 1 dia treinado ou mais (o ativo ou do freezer). RESULTADO FIXO, sem
   * sorteio: o filho tem a personalidade do primeiro e 20% de cada atributo dele; a espécie é a
   * que a pessoa escolheu entre as dos dois. Os dois somem (histórico 'fused'). O filho SEMPRE
   * sai andando, com 15 anos (arrivalGrowth): o ativo que não for um dos pais vai para o freezer
   * (02/12/2026: "não pode sair sem personagem"). Tudo vai para a certidão (genetics.mix).
   */
  static async fuse(idUser, body = {}) {
    const a = String(body.a || "");
    const b = String(body.b || "");
    if (!UUID.test(a)) return fail("notFound");
    if (!b || a === b) return fail("pair");
    if (!UUID.test(b)) return fail("notFound");
    return LifeService().withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const k = await clanOf(c, idUser);
      const activeId = ctx.row.id_character;
      // F7: anunciado no Mercado não entra na mistura (antes de qualquer outra conferência)
      for (const id of [a, b]) if (await MarketService().openListing(c, id)) return fail("listed");
      // A7: comprado em R$ ainda na garantia (ou travado por estorno tardio) não entra na mistura
      for (const id of [a, b]) {
        const held = await charLock(c, id);
        if (held) return fail(held);
      }
      const parents = [];
      for (const id of [a, b]) {
        const row = id === activeId ? ctx.row : await LS.lockCharacter(c, idUser, id);
        if (!row) return fail("notFound");
        const st = id === activeId ? s : rowToState(row);
        if (!(row.status === "alive" || row.status === "capsule") || st.status === "dead") return fail("alive");
        // 03/12/2026 (Alex): entra quem já treinou pelo menos 1 dia (jovem também); congelado conta até onde parou
        if (!Chars.canMix(growthOf(row, st), id === activeId ? ctx.now : st.simAt)) return fail("untrained");
        if (id === activeId && (st.activity.kind === "hospital" || st.activity.kind === "jail")) return fail("busy");
        Soul.soulOf(st);
        const species = speciesOf(row.species, k.clan);
        parents.push({
          kind: "character",
          row,
          st,
          species,
          sex: Chars.speciesSex(species, row.sex || k.sex),
          power: Number(row.power) || 0,
          peaks: peaksOf(st),
          temper: st.soul.temper,
          personality: st.personality,
          seed: st.seed,
          lineage: row.lineage_gen || 1,
          count: Number(row.genetics && row.genetics.mix && row.genetics.mix.count) || 0,
          active: id === activeId,
          // 03/12/2026: a nota na mistura (selo / velho / longe da morte)
          grade: Chars.mixGrade(ageOfState(st)),
          // CLASSE (10/12/2026)
          rank: rankOf(row, species),
        });
      }
      const [A, B] = parents;

      // a espécie: a que a pessoa escolheu entre as dos dois (sem sorteio)
      const species = String(body.species || "");
      if (!Chars.mixSpecies(A.species, B.species).includes(species)) return fail("species");
      const def = Chars.speciesById(species);
      const W = A.species === species ? A : B;
      const sex = def.sex || W.sex;

      // O filho: personalidade do primeiro (igual); atributos pela qualidade dos dois (mixPercent)
      const seed = Chars.fusionSeed(A.seed, B.seed);
      const child = Life.birth(seed, ctx.now);
      child.personality = { ...A.personality };
      const pct = Chars.mixPercent(A.grade, B.grade);
      const inherit = Chars.mixInherit(A.peaks, B.peaks, pct);
      Life.applyInheritance(child, inherit);
      child.soul = withTemper(Soul.bornSoul(seed), A.temper);
      Soul.soulOf(child);
      // 02/12/2026: chega com 15 anos (o acelerador saiu do jogo) e sai andando
      child.growth = Chars.arrivalGrowth(child.growth, ctx.now);
      const activeParent = parents.some((p) => p.active);
      child.status = "alive";
      if (!activeParent) {
        const frozen = await freezeActive(c, s, ctx, "fusion");
        if (frozen) return frozen;
      }

      // Os pais saem (antes do filho entrar: um vivo por pessoa)
      for (const p of parents) {
        if (p.kind !== "character") continue;
        p.st.status = "fused";
        if (p.active) Life.freeze(p.st, ctx.now);
        await LS.save(c, p.row.id_character, p.st);
      }
      const brief = (p) => ({
        kind: "character",
        serial: Number(p.row.serial),
        serialText: Chars.serialText(p.row.serial),
        certCode: p.row.cert_code,
        species: p.species,
        sex: p.sex,
        power: p.power,
        temper: p.temper,
        rank: p.rank,
        name: (p.st.soul && p.st.soul.petName) || null,
      });
      // CLASSE (10/12/2026): a maior dos pais, com chance de subir um degrau (selo de qualidade soma); nunca desce
      const mr = Chars.mixRank(A.rank, B.rank, A.grade === "quality" || B.grade === "quality", seed);
      const childRank = { id: mr.rank, origin: "mix", base: mr.base, up: mr.up, chance: mr.chance, at: iso(ctx.now) };
      const mix = {
        count: Chars.mixCount(A.count, B.count),
        a: brief(A),
        b: brief(B),
        // resultado fixo: o primeiro ("a") passa personalidade e atributos; a espécie veio de `species`
        first: "a",
        species: W === A ? "a" : "b",
        // 03/12/2026: a porcentagem e a nota de cada pai
        pct,
        grades: { a: A.grade, b: B.grade },
        temper: A.temper || null,
      };
      const row = await LS.insert(c, idUser, await LS.nextGeneration(c, idUser), child, {
        species,
        sex,
        lineageGen: Math.max(A.lineage, B.lineage) + 1,
        parentA: A.row.id_character,
        parentB: B.row.id_character,
        origin: "fusion",
        genetics: geneticsOf(child, { inherited: inherit, mix, rank: childRank }, species),
      });
      for (const p of parents) {
        await LS.markFused(c, p.row.id_character, row.id_character, ctx.now);
        if (!p.active) await LS.insertEvents(c, p.row.id_character, [{ at: ctx.now, kind: "fused", data: { into: row.id_character } }]);
      }
      const bornEv = { at: ctx.now, kind: "born", data: { origin: "fusion", species, inherited: inherit } };
      if (activeParent) ctx.events.push({ at: ctx.now, kind: "fused", data: { into: row.id_character } });
      ctx.newRow = row;
      ctx.newState = child;
      ctx.newEvents = [bornEv];
      return {
        fused: {
          child: row.id_character,
          certCode: row.cert_code,
          species,
          sex,
          inherited: inherit,
          temper: A.temper || null,
          // CLASSE (10/12/2026): a revelação no Laboratório (a maior dos pais e se subiu)
          rank: childRank,
          active: true,
        },
      };
    }).then((out) => (out && !out.error ? MeuMundoCharacterService.withList(idUser, out) : out));
  }

  /**
   * POST /characters/test-grant { species, sex } — TESTE (hoje só admin joga): ganha um
   * personagem da espécie na cápsula, respeitando as vagas. Sai quando o jogo abrir.
   * 04/12 (Alex: "liberar todos esses personagens para o admin usar, pra eu testar"): monstro v3
   * (kind monster) não olha a vaga, e com `play` já vira o ativo (o de agora vai para a cápsula).
   * 07/12 (Alex: "para os admin, todos os personagens ficam à disposição para escolher assim como esses
   * monstros"): `play` vale para QUALQUER espécie jogável (deuses, vampiros, raposas, especiais), sem olhar a vaga.
   */
  static async testGrant(idUser, body = {}) {
    const species = String(body.species || "");
    if (!Chars.speciesById(species)) return fail("badSpecies");
    // 07/12 (Alex: "libera o golem pro admin, pra eu testar o motor de luta dele"): o Golem de Pedra não tem
    // jovem, mas o admin pode JOGAR com ele (só com `play`, sem ocupar vaga). Fora disso segue não jogável.
    const adminOnly = ADMIN_PLAY_ONLY.has(species) && body.play === true;
    if (!adminOnly && !Chars.playableSpecies(species)) return fail("notPlayable"); // 02/12/2026: sem versão jovem não vira personagem
    if (body.sex != null && body.sex !== "m" && body.sex !== "f") return fail("sex");
    return LifeService().withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      if (!(await MeuMundoStorage.isAdmin(c, idUser))) return fail("admin");
      const monster = Chars.speciesById(species).kind === "monster" || adminOnly;
      const play = body.play === true;
      if (!monster && !play && (await LS.capsuleCount(c, idUser)) >= Chars.CAPSULE.SLOTS) return fail("full");
      const grant = await LS.addGrant(c, idUser, { species, sex: Chars.speciesSex(species, body.sex), source: "admin_test", ref: crypto.randomUUID() });
      const before = Soul.soulOf(s).temper;
      const created = await claimGrants(c, idUser, ctx.now, before);
      if (!play) return { granted: created };
      const idCharacter = grant && (await LS.grantCharacter(c, grant));
      const target = idCharacter && (await LS.lockCharacter(c, idUser, idCharacter));
      if (!target) return fail("notFound");
      ctx.what = `test-play:${species}`;
      const frozen = await freezeActive(c, s, ctx, "admin_test");
      if (frozen) return frozen;
      await thawInto(c, ctx, target, before);
      return { granted: created, playing: target.id_character };
    }).then((out) => (out && !out.error ? MeuMundoCharacterService.withList(idUser, out) : out));
  }

  /**
   * POST /characters/admin-stage { stage: "young" | "adult" } — 07/12 (Alex: testar todos os corpos — distorção,
   * peso, animação): o ADMIN põe o personagem ativo jovem ou adulto na hora e troca quando quiser (Life.setStageForTest).
   * Jogador comum recebe 403: ele cresce pela regra de idade. A trava é o papel no banco, nunca o que o aparelho diz.
   */
  static async adminStage(idUser, body = {}) {
    const stage = body && body.stage;
    if (stage !== "young" && stage !== "adult") return fail("stage");
    return LifeService().withLife(idUser, async (s, ctx) => {
      if (!(await MeuMundoStorage.isAdmin(ctx.client, idUser))) return fail("admin");
      if (s.status !== "alive" || Life.isFinal(s)) return fail("gone");
      ctx.what = `admin-stage:${stage}`;
      return { stage: Life.setStageForTest(s, stage, ctx.now) };
    }).then((out) => (out && !out.error ? MeuMundoCharacterService.withList(idUser, out) : out));
  }

  /**
   * POST /characters/fragments { species, qty, key } — 02/12/2026: compra FRAGMENTOS de personagem na loja
   * da Dra. Nívea. `qty` ∈ FRAGMENT_SHOP.BATCH; teto FRAGMENT_SHOP.DAILY por espécie por dia (Brasília),
   * igual para admin (que não paga). A compra grava tb_mm_fragment_buy (chave única: reenvio não compra
   * duas vezes) e o fragmento entra na mochila pelo livro de itens, tudo na transação do withLife.
   */
  static async buyFragments(idUser, body = {}) {
    const o = fragmentOffer(String(body.species || ""));
    if (!o || Chars.fragmentPrice(o.species) == null) return fail("fragShop");
    const qty = Number(body.qty);
    if (!Chars.FRAGMENT_SHOP.BATCH.includes(qty)) return fail("fragQty");
    const key = String(body.key || "");
    if (!KEY_RE.test(key)) return fail("key");
    return LifeService().withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const GearStore = require("../storages/MeuMundoGearStorage");
      const before = (await GearStore.fragmentBuysToday(c, idUser, ctx.now))[o.species] || 0;
      const price = (await MeuMundoStorage.isAdmin(c, idUser)) ? 0 : Chars.fragmentPrice(o.species) * qty;
      const id = await GearStore.insertFragmentBuy(c, idUser, { species: o.species, item: o.item, qty, price, key, now: ctx.now });
      if (!id) return { bought: null, repeat: true };
      if (before + qty > Chars.FRAGMENT_SHOP.DAILY) return fail("fragDaily");
      if (ctx.coins < price) return fail("coins");
      ctx.coins -= price;
      ctx.what = `fragments:${o.species}`;
      const have = await GearStore.addStack(c, idUser, o.item, qty);
      if (have == null) return fail("fragQty");
      return { bought: { species: o.species, item: o.item, qty, paid: price, have } };
    }).then((out) => (out && !out.error ? MeuMundoCharacterService.withList(idUser, out) : out));
  }

  /**
   * POST /characters/summon { species, sex?, key } — 02/12/2026 (Alex): USAR FRAGMENTOS no Laboratório.
   * Gasta Chars.fragmentNeed(species) fragmentos do jogável (especial 200, deus 250) e o personagem
   * desperta com 15 anos e SAI ANDANDO: o ativo vai para o freezer (precisa de vaga; internado/preso
   * não troca). Repetido pode (outro indivíduo da mesma espécie). `key` = reenvio não gasta duas vezes
   * (o grant tem chave única). Tudo na transação do withLife: qualquer recusa desfaz tudo.
   */
  static async summon(idUser, body = {}) {
    const o = fragmentOffer(String(body.species || ""));
    if (!o) return fail("notPlayable");
    if (body.sex != null && body.sex !== "m" && body.sex !== "f") return fail("sex");
    const key = String(body.key || "");
    if (!KEY_RE.test(key)) return fail("key");
    return LifeService().withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      // F6 (09/12/2026): fonte própria 'summon' (antes 'prize'); a chave antiga ainda conta como repetição
      if (await LS.grantByRef(c, idUser, "prize", `summon:${key}`)) return { summoned: null, repeat: true };
      const grant = await LS.addGrant(c, idUser, { species: o.species, sex: Chars.speciesSex(o.species, body.sex), source: "summon", ref: `summon:${key}` });
      if (!grant) return { summoned: null, repeat: true };
      if (s.status === "alive" && (await LS.capsuleCount(c, idUser)) >= Chars.CAPSULE.SLOTS) return fail("full");
      const GearStore = require("../storages/MeuMundoGearStorage");
      const have = (await GearStore.lockItem(c, idUser, o.item))?.qty || 0;
      if (have < o.need) return fail("fragments");
      if ((await GearStore.addStack(c, idUser, o.item, -o.need)) == null) return fail("fragments");
      ctx.what = `summon:${o.species}`;
      const before = Soul.soulOf(s).temper;
      await claimGrants(c, idUser, ctx.now, before);
      const idCharacter = await LS.grantCharacter(c, grant);
      const target = idCharacter && (await LS.lockCharacter(c, idUser, idCharacter));
      if (!target) return fail("notFound");
      const frozen = await freezeActive(c, s, ctx, "summon");
      if (frozen) return frozen;
      // F6: número de série da espécie entre os convocados (lock por espécie; dado uma vez, nunca reescrito)
      const series = await LS.assignSummonSeries(c, target.id_character, o.species);
      await LS.insertEvents(c, target.id_character, [{ at: ctx.now, kind: "summoned", data: { series, used: o.need, item: o.item } }]);
      await thawInto(c, ctx, target, before);
      // CLASSE (10/12/2026): a revelação no Laboratório
      return { summoned: { id: target.id_character, species: o.species, used: o.need, series, rank: rankOf(target, o.species) } };
    }).then((out) => (out && !out.error ? MeuMundoCharacterService.withList(idUser, out) : out));
  }

  /** Depois de uma ação, a lista nova (outra leitura: o ativo pode ter mudado). */
  static async withList(idUser, out) {
    const l = await MeuMundoCharacterService.list(idUser);
    return { ...out, characters: l.characters, character: l.character, wallet: l.wallet, avatar: l.avatar, height: l.height };
  }

  /**
   * GET /meu-mundo/public/certificado/:code — certificado público. Sem dados do dono além
   * do apelido do jogo; pais e avós com número de série e o código da página deles.
   */
  static async certificate(rawCode) {
    const code = String(rawCode || "");
    if (!/^[0-9a-f]{12}$/.test(code)) return fail("notFound");
    const row = await LS.certificate(pool, code);
    if (!row) return fail("notFound");
    const k = await clanOf(pool, row.id_user);
    const s = rowToState(row);
    const now = Date.now();
    const t = row.status === "alive" ? Math.min(now, ms(row.sim_at) || now) : s.simAt;
    const parents = await LS.byIds(pool, [row.parent_a, row.parent_b]);
    const grand = await LS.byIds(pool, parents.flatMap((p) => [p.parent_a, p.parent_b]));
    const brief = (p) => {
      if (!p) return null;
      return {
        serialText: Chars.serialText(p.serial),
        certCode: p.cert_code,
        species: speciesOf(p.species, null),
        sex: p.sex,
        lineage: p.lineage_gen,
        status: p.status,
        parents: [p.parent_a, p.parent_b],
      };
    };
    const byId = new Map([...parents, ...grand].map((p) => [p.id_character, p]));
    const parentList = [row.parent_a, row.parent_b].filter(Boolean).map((id) => {
      const p = byId.get(id);
      const out = brief(p);
      if (out) out.parents = (out.parents || []).filter(Boolean).map((g) => brief(byId.get(g))).filter(Boolean);
      return out;
    }).filter(Boolean);
    const so = Soul.soulOf(s);
    const species = speciesOf(row.species, k.clan);
    // REGISTRO DE COMPRA E VENDA (mig 490, append-only): só o apelido do jogo de quem vendeu e de quem comprou,
    // a data, o tipo e o valor. Nunca id, perfil, e-mail, CPF, tarifa nem líquido (D6 do plano da venda).
    const trades = (await pool.query(
      `SELECT t.kind, t.currency, t.price, t.created_at, pf.nickname AS from_nick, pt.nickname AS to_nick
         FROM tb_mm_character_trade t
         LEFT JOIN tb_mm_player pf ON pf.id_user = t.id_from
         LEFT JOIN tb_mm_player pt ON pt.id_user = t.id_to
        WHERE t.id_character = $1
        ORDER BY t.created_at ASC, t.id_trade ASC
        LIMIT 200`,
      [row.id_character]
    )).rows.map((t) => ({
      kind: t.kind,
      at: iso(t.created_at),
      currency: t.currency,
      // Marcos inteiros ou centavos (currency 'brl')
      price: Number(t.price),
      from: t.from_nick || null,
      to: t.to_nick || null,
    }));
    return {
      certificate: {
        serial: Number(row.serial),
        serialText: Chars.serialText(row.serial),
        species,
        sex: Chars.speciesSex(species, row.sex || k.sex),
        name: so.petName || null,
        owner: row.nickname || null,
        bornAt: iso(row.born_at),
        status: row.status,
        diedAt: iso(row.died_at),
        deathCause: row.death_cause || null,
        origin: row.origin,
        // F6: convocado no Laboratório — "Íris nº 3" (os de antes da mig 487 não têm série)
        summonSeries: row.summon_series == null ? null : Number(row.summon_series),
        lineage: row.lineage_gen,
        stage: s.growth && s.growth.stage === "adult" ? "adult" : "young",
        activeDays: Chars.activeDays(s.growth, t),
        height: characterHeight({ species: row.species, sex: row.sex, clan: k.clan, clanSex: k.sex, growth: s.growth }, t),
        genetics: { ...(row.genetics || legacyGenetics(row)), rank: (row.genetics && row.genetics.rank && Chars.isCharRank(row.genetics.rank.id) && row.genetics.rank) || { id: rankOf(row, species), origin: "legacy" } },
        rank: rankOf(row, species),
        peaks: Object.fromEntries(Object.entries(peaksOf(s)).map(([x, v]) => [x, Math.round(v)])),
        parents: parentList,
        trades,
      },
    };
  }
}

MeuMundoCharacterService.claimGrants = claimGrants;
MeuMundoCharacterService.summary = summary;
MeuMundoCharacterService.geneticsOf = geneticsOf;
MeuMundoCharacterService.rankOf = rankOf;
MeuMundoCharacterService.ensureRank = ensureRank;

module.exports = MeuMundoCharacterService;
