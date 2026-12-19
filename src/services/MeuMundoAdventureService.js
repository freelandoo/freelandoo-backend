// src/services/MeuMundoAdventureService.js — MEU MUNDO 3D mm3d-59: lutas
// conferidas pelo servidor, RECIBOS e XP de aventura.
//
// Toda concessão (XP, atributo, moedas, itens) passa por um recibo único por
// (personagem, origem, ação). Tudo roda dentro de `MeuMundoLifeService.withLife`
// — a mesma transação e o mesmo advisory lock que a vida, a carteira e a
// geladeira — então duas abas, reconexão ou reenvio nunca concedem duas vezes:
// o segundo pedido recebe o MESMO recibo (mesmo eventId) com `replay: true`.
//
// Luta: o servidor sorteia a semente e guarda o ticket; o fim re-simula a
// entrada gravada pela cópia gerada da regra (src/utils/meuMundoFight.js). O
// "venci" do aparelho não vale nada.

const crypto = require("crypto");
const MeuMundoLifeService = require("./MeuMundoLifeService");
const Store = require("../storages/MeuMundoAdventureStorage");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const Life = require("../utils/meuMundoLife");
const Soul = require("../utils/meuMundoSoul");
const Adv = require("../utils/meuMundoAdventure");
const Chars = require("../utils/meuMundoCharacters");
const FightSim = require("../utils/meuMundoFight");
const TrainerService = require("./MeuMundoTrainerService");
const Trainer = require("../utils/meuMundoTrainer");
const Scores = require("../utils/meuMundoScores");
const ScoreStore = require("../storages/MeuMundoScoreStorage");
const Nectar = require("../utils/meuMundoNectar");
const NectarStore = require("../storages/MeuMundoNectarStorage");
const { clanOfBody, usesHammer, usesBow, usesGun } = require("../utils/meuMundoClans");
/** Require tardio: o serviço de equipamento também usa o withLife. */
const GearService = () => require("./MeuMundoGearService");
const RewardService = () => require("./MeuMundoRewardService");

/** Derrota só dá o drop garantido com esta participação (tempo ativo conferido); vitória sempre dá. */
const LOOT_MIN_ACTIVE_MS = 15000;

// B8: "hall" = desafio pela cadeira do Hall; só abre por dentro (MeuMundoHallService).
// lore v2 D1: "domain" = a luta de um setor dos Domínios (o servidor escolhe monstro e nível).
// lore v2 N4: "god" = o deus solto que alcançou a pessoa (rua ou Domínio); ficha = 2× a dela.
const ORIGINS = Object.freeze(["laminas", "boxe", "mob", "tutorial", "hall", "domain", "god"]);
const TICKET_TTL_MS = 8 * 60 * 1000;
/** Folga entre o tempo da luta gravada e o relógio do servidor (rede, carregamento). */
const CLOCK_SLACK_MS = 3000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ERRORS = {
  kind: ["Inimigo desconhecido", 400],
  origin: ["Origem da luta inválida", 400],
  mob: ["Esse monstro não está lutando com você", 409],
  ticket: ["Luta não encontrada", 404],
  expired: ["A luta expirou", 410],
  closed: ["Essa luta já terminou", 409],
  replay: ["Não foi possível conferir a luta", 422],
  clock: ["A gravação da luta não bate com o tempo", 422],
  dead: ["Hóspede sem vida", 409],
  // SPENT (03/12/2026): zerou a energia — só dormindo (o café dá mais 3 lutas, uma vez)
  spent: ["Sem energia: ele precisa dormir para lutar de novo", 409],
  tutorial: ["A luta de treino é só no prólogo", 403],
  // trilha E16: preparo
  prepitem: ["Isso não é um consumível de preparo", 400],
  prepfight: ["Essa luta não aceita preparo", 409],
  prepdone: ["Esta luta já tem um preparo", 409],
  prepowned: ["Você não tem esse consumível", 409],
};
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};

/** O ticket como o aparelho recebe (abrir a luta e escolher o preparo devolvem o mesmo formato). */
function publicTicket(t, setup) {
  return {
    ticket: t.id_fight,
    origin: t.origin,
    setup: { kind: setup.kind, level: setup.level, hero: setup.hero, domain: setup.domain ?? null, sector: setup.sector ?? null, boss: setup.boss ?? null, god: setup.god ?? null, peer: setup.peer ?? null, tier: setup.tier ?? null, body: setup.body, seed: setup.seed, stats: setup.stats, style: setup.style ?? null, kit: setup.kit ?? null, gear: setup.gear ?? null, appearance: setup.appearance ?? null, temper: setup.temper ?? null, affection: setup.affection ?? null, prep: setup.prep ?? null, classGear: setup.classGear ?? null },
    expiresAt: new Date(t.expires_at).toISOString(),
  };
}

const r2 = (v) => Math.round(v * 100) / 100;

/** Atributos que a luta usa (sem o benefício de admin: a vida já é a mesma). */
// 2026-12-03: + vigor (HP dos minijogos) — entra no ticket e o replay confere com ele
// CLASSE (10/12/2026): a classe do indivíduo multiplica os atributos que lutam (rankedStats; o withLife põe `s._rank`)
const fightStats = (s) => Chars.rankedStats({ strength: s.strength, speed: s.speed, intelligence: s.intelligence, dexterity: s.dexterity, vigor: s.vigor || 0 }, s._rank);

/**
 * N1: grava a partida no placar da semana (mig 440), na MESMA transação do
 * recibo — só com recibo novo (o repetido volta null), então nunca conta duas
 * vezes. Marca inválida (quem não chegou, valor fora) não grava.
 */
async function recordScore(c, idUser, game, value, now) {
  const mark = Scores.markOf(game, value);
  if (mark == null) return null;
  return ScoreStore.record(c, { idUser, game, week: Scores.weekOf(now), value: mark, at: now });
}

/** Soma XP na linha da aventura (já travada) e devolve o antes/depois. */
function addXp(adv, xp) {
  const before = Adv.levelOf(Number(adv.xp));
  const total = Number(adv.xp) + Math.max(0, Math.round(xp));
  const after = Adv.levelOf(total);
  adv.xp = total;
  adv.level = after.level;
  return {
    xp: Math.max(0, Math.round(xp)),
    total,
    from: before.level,
    to: after.level,
    into: after.into,
    need: after.need,
    unlocks: Object.entries(Adv.UNLOCKS)
      .filter(([lv]) => Number(lv) > before.level && Number(lv) <= after.level)
      .flatMap(([, u]) => u),
  };
}

/** Derrotas seguidas no dia de Brasília de `now`. */
function lossesToday(adv, now) {
  const day = Life.localParts(now).day;
  const d = adv.losses_day ? new Date(adv.losses_day).toISOString().slice(0, 10) : null;
  return d === day ? adv.losses : 0;
}

/**
 * Fecha uma luta conferida (ou abandonada) dentro do withLife: custo, prática,
 * XP e recibo. Devolve o recibo público.
 */
async function settleFight(s, ctx, idUser, fight, verdict) {
  const c = ctx.client;
  const setup = fight.setup;
  const origin = fight.origin;
  const tutorial = origin === "tutorial";
  // N4: perder para o deus solto só tira energia — sem estresse, sem XP, sem drop, sem moedas
  const godLoss = origin === "god" && !verdict.win;
  const adv = await Store.lockAdventure(c, idUser);
  const before = { energy: s.energy, stress: s.stress, health: s.health, vitality: s.vitality };
  const streak = lossesToday(adv, ctx.now);
  // resultado × disposição (energia/estresse de ANTES da luta) — mm3d-60b
  const mult = Adv.fightGainMult(verdict.win, before.energy, before.stress);
  const cost = Adv.applyFightCost(s, verdict.win, streak, tutorial, { noStress: godLoss });
  // SPENT: a luta levou a energia a zero
  Life.markSpent(s, ctx.now, ctx.events);
  // Prática: tempo ATIVO conferido, terminando agora (a luta acabou agora).
  const activeMs = Math.round(verdict.activeSteps * FightSim.DT * 1000);
  const activity = origin === "boxe" ? "boxe" : "laminas";
  // mm3d-60k: o atributo da luta é um DROP (média pelo estágio da vida ×
  // saúde × estresse de ANTES da luta), fora do orçamento do dia.
  const R = GearService().R;
  const stage = Life.lifeStage(s, ctx.now);
  const drop = verdict.abandoned || godLoss
    ? {}
    : Adv.rollFightDrop({ ageDays: stage.ageDays, adult: stage.adult, win: verdict.win, health: before.health, vitality: before.vitality, stress: before.stress }, R);
  // E5 (A14): freio pela régua do nível do personagem (o recibo mostra o drop já freado)
  const paced = Adv.pacedDrop(drop, s, Math.max(1, Number(setup.hero) || Adv.levelOf(Number(adv.xp)).level));
  const gained = {};
  for (const [k, n] of Object.entries(paced)) {
    const got = Life.dropAttr(s, k, n);
    if (got > 0) gained[k] = r2(got);
  }
  const practice = { attrs: gained, activeMs: verdict.abandoned ? 0 : activeMs };
  const coins = verdict.abandoned || godLoss ? 0 : Adv.fightCoins(setup.kind, setup.level, verdict.win, R, !!setup.boss);
  ctx.coins += coins;
  const xpGain = verdict.abandoned || godLoss ? 0 : Adv.fightXp(setup.kind, setup.level, verdict.win);
  // Drop: recompensa básica GARANTIDA com participação válida; vitória aumenta.
  // E3: porta única do saque, pela tabela nomeada da atividade (fight:laminas / fight:boxe).
  // E12: vitória num setor do Domínio usa a tabela do setor (`domain:<id>:<setor>`, paga por
  // vitória) com o bônus da primeira vitória (mig 449); a derrota segue com a das Lâminas.
  const domainWin = origin === "domain" && verdict.win && !verdict.abandoned && setup.domain && setup.sector;
  // E17: Hall (PvP) paga só ficha; a rua tem tabela própria (elite = fator ≥ 1,40 da régua)
  const lootTable = (domainWin && RewardService().domainTableOf(setup.domain, setup.sector)) || RewardService().fightTableOf(origin, setup) || RewardService().tableOf(activity);
  const lootGiven = !(verdict.abandoned || godLoss || (!verdict.win && practice.activeMs < LOOT_MIN_ACTIVE_MS));
  const lootFirst = lootGiven && verdict.win ? await RewardService().claimFirst(c, idUser, lootTable, fight.id_fight) : false;
  // G2: fora do Domínio, a família que ainda não abriu pelo nível do treinador não cai (catalog/loot.js FAMILY_START)
  const trainerLevel = lootGiven && !domainWin ? await RewardService().trainerLevelFor(c, idUser) : undefined;
  const drops = lootGiven
    ? await RewardService().grant(c, idUser, { table: lootTable, ctx, R: GearService().R, roll: { win: verdict.win, activeMs: practice.activeMs, level: setup.level, first: lootFirst, trainerLevel } })
    : [];
  // G2: comida fraca (50%) em toda vitória na rua, na geladeira — sorteada depois do saque
  if (lootGiven && origin === "mob" && verdict.win && !verdict.abandoned) {
    const food = RewardService().weakFood(ctx, GearService().R);
    if (food) drops.push(food);
  }
  // STATUS PREMIUM S4: fruto ancestral no setor 10 (garantido na 1ª vitória do personagem, 2% depois), no fim do saque
  if (domainWin && lootGiven && Number(setup.sector) === require("../utils/meuMundoDomains").SECTORS) {
    const fruit = Life.fruitDrop(s, setup.domain, GearService().R);
    if (fruit) drops.push(...(await GearService().deliver(c, idUser, [{ id: require("../utils/mmItems").FRUITS.fruitItemId(fruit), qty: 1, rarity: "legendary" }], ctx)));
  }
  const level = addXp(adv, xpGain);
  // G1 (18/12): o treinador (a conta) leva um valor FIXO pela vitória conferida (elite/chefe/deus
  // vale o dobro), com teto do dia — não cresce com o nível do monstro
  const won = verdict.win && !verdict.abandoned && !godLoss;
  const elite = !!setup.boss || origin === "god" || (origin === "mob" && RewardService().isElite(setup.level, setup.hero));
  const trainer = await TrainerService.grant(c, idUser, "fight", Trainer.fightGain(won, elite), ctx.now);
  const day = Life.localParts(ctx.now).day;
  adv.losses = verdict.win ? 0 : streak + 1;
  adv.losses_day = day;
  await Store.saveAdventure(c, idUser, { xp: adv.xp, level: adv.level, losses: adv.losses, lossesDay: adv.losses_day });
  await Store.closeFight(c, fight.id_fight);
  // O roubo da Nívea (mig 462): perder ou fugir de um monstro da rua/Domínio tira néctar da carteira
  const stolen = Nectar.theftApplies(origin, verdict.win && !verdict.abandoned)
    ? await NectarStore.steal(c, { idUser, idFight: fight.id_fight, origin, kind: setup.kind }, Nectar.theftMl)
    : null;
  // G2: primeira vez de cada família de drop (o front começa a lição dela)
  const firstFamilies = await RewardService().markFamilies(c, idUser, drops, "fight");
  const rec = await Store.insertReceipt(c, {
    idUser,
    idCharacter: ctx.row.id_character,
    source: "fight",
    actionKey: fight.id_fight,
    rules: Adv.RULES_VERSION,
    activeMs: practice.activeMs,
    result: {
      origin,
      kind: setup.kind,
      level: setup.level,
      win: verdict.win,
      abandoned: !!verdict.abandoned,
      steps: verdict.steps || 0,
      hits: verdict.hits || 0,
      hitsTaken: verdict.hitsTaken || 0,
      mobId: setup.mobId ?? null,
      domain: setup.domain ?? undefined,
      sector: setup.sector ?? undefined,
      boss: setup.boss ?? undefined,
      god: setup.god ?? undefined,
      loot: lootGiven ? lootTable : undefined,
      lootFirst: lootFirst || undefined,
      firstFamilies: firstFamilies.length ? firstFamilies : undefined,
      gainMult: mult,
      condition: Adv.conditionFactor(before.energy, before.stress),
      dropCondition: Adv.dropCondition(before.health, before.vitality, before.stress),
      dropAvg: Adv.fightDropAvg(stage.ageDays, stage.adult),
    },
    deltas: {
      xp: level,
      trainer,
      attrs: practice.attrs,
      // delta EFETIVO (depois dos limites 0–100)
      vitals: { energy: r2(s.energy - before.energy), stress: r2(s.stress - before.stress) },
      cost,
      coins: coins + drops.reduce((a, d) => a + (d.overflowCoins || 0), 0) || undefined,
      nectar: stolen ? { stolenMl: stolen.ml, pendingMl: stolen.pendingMl } : undefined,
    },
    items: drops,
  });
  ctx.events.push({ at: ctx.now, kind: "fight", data: { origin, kind: setup.kind, win: verdict.win, abandoned: !!verdict.abandoned, xp: level.xp } });
  // N1: vitória conferida nas Lâminas, no Boxe e no Hall soma 1 no placar da semana
  if (rec && verdict.win && !verdict.abandoned && Scores.FIGHT_GAMES.includes(origin)) await recordScore(c, idUser, origin, 1, ctx.now);
  // D1: vitória conferida no setor do Domínio sobe o progresso na MESMA transação do recibo
  if (origin === "domain" && rec && verdict.win && !verdict.abandoned && setup.domain && setup.sector) {
    const Dom = require("./MeuMundoDomainService");
    rec.domain = await Dom.advance(c, idUser, setup.domain, setup.sector, ctx.now);
    // D4: o chefão vencido abre o pacto de 7 dias do povo (na mesma transação do recibo)
    if (setup.boss) {
      const pact = await Dom.openPact(c, idUser, setup.domain, setup.sector, fight.id_fight, ctx.now);
      if (pact) rec.pact = pact;
    }
  }
  // Runas v2 (F3b): Domínio 7–9 / chefe / elite da rua podem entregar uma runa (mesma transação do recibo)
  if (rec && verdict.win && !verdict.abandoned && lootGiven) {
    const RV = require("../utils/mmItems/rules/runesV2");
    const spec = RV.fightRuneDrop({
      origin,
      domain: setup.domain,
      sector: setup.sector,
      boss: !!setup.boss,
      first: !!lootFirst,
      elite: origin === "mob" && RewardService().isElite(setup.level, setup.hero),
    }, GearService().R);
    if (spec) {
      const born = await require("./MeuMundoRuneService").grant(c, idUser, spec, { fight: fight.id_fight, receipt: rec.eventId });
      if (born && !born.error) {
        const line = { id: born.id, key: born.key, grade: born.grade, set: born.set ?? null, origin: born.origin };
        await c.query(`UPDATE tb_mm_receipt SET result = result || jsonb_build_object('rune', $2::jsonb) WHERE id_receipt = $1`, [rec.eventId, JSON.stringify(line)]);
        rec.result = { ...(rec.result || {}), rune: line };
        rec.rune = born;
      }
    }
  }
  // F7 (runas v2): Marcos do Mercado só jogando — vitória conferida com saque, teto por dia (mesma transação do recibo)
  if (rec && verdict.win && !verdict.abandoned && lootGiven) {
    const marks = await require("./MeuMundoMarketService").earnFromFight(c, idUser, { origin, sector: setup.sector, boss: !!setup.boss }, rec.eventId);
    if (marks > 0) {
      await c.query(`UPDATE tb_mm_receipt SET result = result || jsonb_build_object('marks', $2::int) WHERE id_receipt = $1`, [rec.eventId, marks]);
      rec.result = { ...(rec.result || {}), marks };
    }
  }
  // F5 (runas v2): afiação/estrutura das peças vestidas gastam pelo USO conferido (nunca por tempo)
  if (rec && !tutorial && !godLoss && !(verdict.abandoned && practice.activeMs <= 0)) {
    const wear = await GearService().wearAfterFight(c, idUser, { win: verdict.win, abandoned: !!verdict.abandoned, hits: verdict.hits || 0, hitsTaken: verdict.hitsTaken || 0, steps: verdict.steps || 0, dt: FightSim.DT });
    if (wear.length) {
      await c.query(`UPDATE tb_mm_receipt SET result = result || jsonb_build_object('wear', $2::jsonb) WHERE id_receipt = $1`, [rec.eventId, JSON.stringify(wear)]);
      rec.result = { ...(rec.result || {}), wear };
    }
  }
  // N4: a vitória conferida derruba o deus solto para TODOS (na mesma transação do recibo)
  if (origin === "god" && rec && verdict.win && !verdict.abandoned && setup.god) {
    rec.god = await require("./MeuMundoGodService").settle(c, idUser, setup.god, fight.id_fight, ctx.now);
  }
  // B5: inventário de monstros (só luta de verdade; recibo repetido = já contou).
  const trophy = Adv.trophyKind(origin, setup.kind);
  if (rec && trophy && !verdict.abandoned) await Store.addTrophy(c, { idUser, kind: trophy, win: verdict.win, level: setup.level });
  // B8: o desafio do Hall fecha na mesma transação (abandono = derrota)
  if (origin === "hall" && rec) {
    const hall = await require("./MeuMundoHallService").settle(c, fight.id_fight, !!verdict.win && !verdict.abandoned);
    if (hall) rec.hall = hall;
  }
  return rec;
}

/** Minijogo: participação mínima (tempo ativo conferido pela sala) para o drop garantido. */
const MINIGAME_LOOT_MIN_MS = 60000;

class MeuMundoAdventureService {
  /**
   * Crédito de um MINIJOGO medido pela sala (mm3d-59 slice 4). A sala é quem
   * mede o tempo ativo (segmentos em epoch ms) — o aparelho não diz nada.
   * `actionKey` = sala + partida + pessoa: repetir não credita de novo.
   * Status (R9, regra do Alex): só em partida multiplayer — vitória sorteia +3…+6 nos dois status
   * do jogo, derrota tira 1 ou 2 (Adv.rollMinigameStats), sem cota do dia. `decided` = false
   * quando a partida não teve resultado (empate): status não muda. XP, moedas e o material da
   * família pelo tempo ativo. Custo: energia e saciedade por hora ativa (Adv.applyMinigameCost).
   */
  static async creditMinigame(idUser, { activity, actionKey, segments, win = false, decided = true, score = null, players = 1 }) {
    const def = Adv.ACTIVITIES[activity];
    if (!def || !actionKey) return fail("origin");
    const source = `minigame:${activity}`;
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const same = await Store.findReceipt(c, ctx.row.id_character, source, String(actionKey));
      if (same) return { receipt: same, replay: true };
      if (s.status !== "alive") return fail("dead");
      // segmentos só do passado e de no máximo 1 dia atrás (relógio do servidor)
      const segs = (segments || [])
        .map((g) => ({ from: Math.max(Number(g.from), ctx.now - 24 * 3600 * 1000), to: Math.min(Number(g.to), ctx.now) }))
        .filter((g) => g.to > g.from);
      // disposição: só informação no recibo (R9: o status do minijogo não depende do tempo nem da disposição)
      const condition = Adv.conditionFactor(s.energy, s.stress);
      const activeMs = Adv.clipSegments(segs, def.maxMin * 60000).reduce((a, g) => a + (g.to - g.from), 0);
      if (activeMs <= 0) return { receipt: null, replay: false };
      // R9: status só no multiplayer, pelo resultado (sorteio do servidor)
      const multi = Scores.isMulti(players);
      const roll = Adv.rollMinigameStats(activity, { win: !!win, decided: !!decided && multi }, GearService().R);
      const attrs = {};
      for (const [k, n] of Object.entries(roll)) {
        const got = n > 0 ? Life.dropAttr(s, k, n) : Life.loseAttr(s, k, -n);
        if (Math.abs(got) >= 0.005) attrs[k] = r2(got);
      }
      const practice = { attrs, activeMs };
      // 02/12: jogar cansa mais que ficar parado (depois da disposição, que é a de antes)
      const cost = Adv.applyMinigameCost(s, practice.activeMs);
      // SPENT: o minijogo levou a energia a zero
      Life.markSpent(s, ctx.now, ctx.events);
      const adv = await Store.lockAdventure(c, idUser);
      const level = addXp(adv, Adv.minigameXp(practice.activeMs) + (win ? 5 : 0));
      await Store.saveAdventure(c, idUser, { xp: adv.xp, level: adv.level, losses: adv.losses, lossesDay: adv.losses_day });
      // F2: o treinador (a conta) leva uma fração do XP do minijogo, com teto do dia
      const trainer = await TrainerService.grant(c, idUser, "minigame", level.xp, ctx.now);
      // G2: a família que ainda não abriu pelo nível do treinador não cai; vitória = 50% de comida fraca
      const lootOk = practice.activeMs >= MINIGAME_LOOT_MIN_MS;
      const trainerLevel = lootOk ? await RewardService().trainerLevelFor(c, idUser) : undefined;
      const drops = lootOk
        ? await RewardService().grant(c, idUser, { table: RewardService().tableOf(activity), ctx, R: GearService().R, roll: { win, activeMs: practice.activeMs, trainerLevel } })
        : [];
      if (lootOk && win) {
        const food = RewardService().weakFood(ctx, GearService().R);
        if (food) drops.push(food);
      }
      const firstFamilies = await RewardService().markFamilies(c, idUser, drops, "minigame");
      // mm3d-60k: o minijogo também DROPA moedas (pelo tempo ativo conferido)
      const coins = Adv.minigameCoins(practice.activeMs, win, GearService().R);
      ctx.coins += coins;
      const receipt = await Store.insertReceipt(c, {
        idUser,
        idCharacter: ctx.row.id_character,
        source,
        actionKey: String(actionKey),
        rules: Adv.RULES_VERSION,
        activeMs: practice.activeMs,
        result: { activity, win: !!win, decided: !!decided && multi, condition, players: Math.max(1, Number(players) || 1), ...(firstFamilies.length ? { firstFamilies } : {}), ...(score != null && Number.isFinite(Number(score)) ? { score: Number(score) } : {}) },
        deltas: { xp: level, trainer, attrs: practice.attrs, cost, coins: coins + drops.reduce((a, d) => a + (d.overflowCoins || 0), 0) || undefined },
        items: drops,
      });
      ctx.events.push({ at: ctx.now, kind: "minigame", data: { activity, activeMs: practice.activeMs } });
      // N1: a marca da partida (medida pela sala) no placar da semana
      // legend-v1 (Alex: "só em disputa multiplayer"): só partida com 2 ou mais pessoas jogando conta
      if (receipt && score != null && Scores.isMulti(players)) await recordScore(c, idUser, activity, score, ctx.now);
      return { receipt, replay: false };
    });
  }

  /** GET /adventure — nível, XP e os últimos recibos. */
  static async get(idUser) {
    const pool = require("../databases");
    const adv = await Store.getAdventure(pool, idUser);
    const lv = Adv.levelOf(Number(adv.xp));
    return {
      adventure: { ...lv, unlocks: Adv.UNLOCKS, rules: Adv.RULES_VERSION },
      // F2: o nível do TREINADOR (a conta; não zera ao trocar de personagem)
      trainer: await TrainerService.view(pool, idUser),
      receipts: await Store.recentReceipts(pool, idUser, 20),
    };
  }

  /** B5: o inventário de monstros (todas as espécies, com zero no que nunca enfrentou). */
  static async monsters(idUser) {
    const pool = require("../databases");
    const rows = new Map((await Store.trophies(pool, idUser)).map((r) => [r.kind, r]));
    return {
      monsters: Adv.TROPHY_KINDS.map((kind) => {
        const r = rows.get(kind);
        return {
          kind,
          wins: r ? Number(r.wins) : 0,
          losses: r ? Number(r.losses) : 0,
          bestLevel: r ? Number(r.best_level) : 0,
          firstWinAt: r && r.first_win_at ? new Date(r.first_win_at).toISOString() : null,
          lastAt: r ? new Date(r.last_at).toISOString() : null,
        };
      }),
    };
  }

  /**
   * Abre uma luta: o servidor sorteia a semente, lê os atributos e a classe e
   * guarda o ticket. Monstro da rua só se a sala viu esse monstro pegar a pessoa.
   * Uma luta aberta antes e nunca fechada conta como abandono (derrota, uma vez).
   */
  static async fightStart(idUser, body = {}, internal = {}) {
    const origin = String(body.origin || "");
    if (!ORIGINS.includes(origin)) return fail("origin");
    // B8: o desafio do Hall só abre pelo serviço do Hall (a ficha congelada vem de lá)
    if (origin === "hall" && !(internal && internal.hall)) return fail("origin");
    let kind = String(body.kind || "");
    let level = Math.max(1, Math.min(3, Math.round(Number(body.level) || 1)));
    let mobId = null;
    let domain = null;
    let god = null;
    if (origin === "god") {
      // N4: o deus está solto, caça o povo da conta e alcançou a pessoa (sala) ou ela está num Domínio aberto
      god = await require("./MeuMundoGodService").gate(idUser, body);
      if (god.error) return god;
      kind = god.kind;
      level = 1;
    }
    if (origin === "domain") {
      // D1: travas (nível do treinador, travessia, setor) e o monstro do setor
      const gate = await require("./MeuMundoDomainService").fightGate(idUser, body);
      if (gate.error) return gate;
      domain = gate;
      kind = gate.kind;
    }
    if (origin === "mob") {
      mobId = Number(body.mobId);
      const m = require("../realtime/meuMundo").mobEngaged(idUser, mobId);
      if (!m) return fail("mob");
      kind = m.kind;
      // nível sorteado a partir do meu nível de aventura (uma vez por monstro)
      let lv = m.level;
      if (!lv) {
        const adv = await Store.getAdventure(require("../databases"), idUser);
        lv = Adv.rollMobLevel(Adv.levelOf(Number(adv.xp)).level, GearService().R);
        m.setLevel(lv);
      }
      level = lv;
    }
    if (origin === "tutorial") {
      kind = "cavaleiro";
      level = 1;
    }
    // B8: o defensor entra como o Campeão (humano), com a ficha congelada pelo `peer`
    if (origin === "hall") {
      kind = "brute";
      level = 1;
    }
    // aparelho com a página de antes da F1 ainda manda o id antigo; o "soldier" do menu da Arena era o Golem
    kind = kind === "soldier" && origin === "laminas" ? "stone" : FightSim.mobKindOf(kind) || kind;
    if (!FightSim.MOB_KINDS.includes(kind)) return fail("kind");
    // no menu todos entram com os status de quem joga: o nível só pesa no prêmio, e fica no 1
    if (origin === "boxe" || origin === "laminas") level = 1;
    if (domain) level = domain.level;
    // Kit da luta (2026-11-03, Alex: "a raposa está com espada e golpes de vampira"):
    // vestindo o personagem de uma classe (personagem de classe, hoje só de admin), a
    // luta é a DELE — arma, golpes e equipamento; senão, a classe da conta.
    const db = require("../databases");
    const worn = await MeuMundoStorage.getBody(db, idUser);
    const clan = clanOfBody(worn) ?? (await MeuMundoStorage.getClan(db, idUser)).clan;
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      if (s.status !== "alive") return fail("dead");
      // SPENT: sem energia não abre luta (só as do café); a de treino do prólogo fica de fora
      if (origin !== "tutorial") {
        if (!Life.canFight(s)) return fail("spent");
        Life.useGrace(s);
      }
      const c = ctx.client;
      // a luta de treino não cobra nada: só abre nos passos de luta do prólogo
      if (origin === "tutorial" && !(await require("./MeuMundoQuestService").tutorialOpen(c, idUser))) return fail("tutorial");
      const abandoned = [];
      for (const old of await Store.openFights(c, idUser)) {
        abandoned.push(await settleFight(s, ctx, idUser, old, { win: false, abandoned: true, activeSteps: 0 }));
      }
      // nível de AVENTURA de quem joga: vida, defesa, ataque e atributos crescem com ele
      const hero = Adv.levelOf(Number((await Store.getAdventure(c, idUser)).xp)).level;
      const hammer = usesHammer(worn);
      const bow = usesBow(worn);
      const gun = usesGun(worn);
      const setup = {
        kind,
        level,
        hero,
        // ringue: o adversário copia quem joga; Arena e rua: ficha do monstro; o prólogo fica de fora
        peer: origin === "boxe" ? FightSim.peerOf(kind) : origin === "hall" ? internal.hall.peer : undefined,
        tier: origin === "mob" ? "street" : origin === "laminas" ? "arena" : origin === "domain" ? "domain" : undefined,
        // o corpo vestido multiplica os status (pesos em BODY_SHEETS)
        body: worn,
        seed: crypto.randomInt(1, 2 ** 31 - 1),
        stats: fightStats(s),
        // Kit pela CLASSE (mm3d-59): raposa = maga; o ringue do Boxe é sempre de luvas.
        // arqueira e atirador atiram como a maga: a regra é a mesma, muda o desenho
        style: origin !== "boxe" && !hammer && (bow || gun || clan === "raposa") ? "mage" : undefined,
        // desenho da luta: golpes do Brutamontes (a regra é a do corpo a corpo)
        kit: origin === "boxe" ? undefined : hammer ? "hammer" : bow ? "bow" : gun ? "gun" : undefined,
        // equipamento (com teto somado); o ringue do Boxe é de luvas: sem arma
        gear: origin === "boxe" ? undefined : await GearService().fightGear(c, idUser, clan),
        // R2: status da classe (número + %) das peças vestidas; ticket com isto = dano pela diferença.
        // O ringue do Boxe é de luvas: vai vazio (a regra nova vale, sem peça).
        classGear: origin === "boxe" ? { flat: {}, pct: {} } : await GearService().fightClassGear(c, idUser, clan),
        appearance: origin === "boxe" ? undefined : await GearService().fightAppearance(c, idUser, clan),
        mobId,
        // D1: o setor fica no ticket (o fim sobe o progresso por ele, nunca pelo aparelho)
        domain: domain ? domain.domain : undefined,
        sector: domain ? domain.sector : undefined,
        // D4: o deus chefão do setor 10 luta em fases (a regra lê do ticket; luta antiga não tem)
        boss: domain && domain.boss ? domain.boss : undefined,
        // N4: o deus solto (a regra dá a ele 2× a ficha de quem enfrenta: GOD_PEER)
        god: god ? god.god : undefined,
        // mm3d-72: personalidade e afeto mexem na luta por probabilidade (psicopata, covarde)
        temper: origin === "tutorial" ? undefined : Soul.temperOf(s),
        affection: origin === "tutorial" ? undefined : Math.floor(Soul.soulOf(s).affection),
      };
      // tutorial: o inimigo entra enfraquecido (pedido do prólogo)
      if (origin === "tutorial") setup.stats = { ...setup.stats, strength: Math.max(setup.stats.strength, 400) };
      const t = await Store.insertFight(c, { idUser, idCharacter: ctx.row.id_character, origin, setup, ttlMs: TICKET_TTL_MS });
      // B8: o desafio é gravado junto do ticket (limites conferidos com a pessoa travada)
      if (origin === "hall") {
        const err = await internal.hall.onOpen(c, t.id_fight);
        if (err && err.error) return err;
      }
      return { fight: publicTicket({ id_fight: t.id_fight, origin, expires_at: t.expires_at }, setup), abandoned };
    });
  }

  /**
   * Trilha E16: PREPARO escolhido na tela de versus, com o ticket já aberto. Gasta 1 consumível (livro
   * de itens), grava `setup.prep` no ticket e devolve o ticket como o `fightStart`. Um por luta;
   * só Arena, rua e Domínio. O aparelho remonta a luta com o ticket novo (a re-simulação usa o mesmo).
   */
  static async fightPrep(idUser, body = {}) {
    const ticket = String(body.ticket || "");
    if (!UUID.test(ticket)) return fail("ticket");
    const Items = require("../utils/mmItems");
    const it = Items.GEAR_BY_ID.get(String(body.item || ""));
    if (!it || it.category !== "consumable" || !it.prep) return fail("prepitem");
    const { PREP_ORIGINS } = require("../utils/mmItems/catalog/consumables");
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const fight = await Store.lockFight(c, idUser, ticket);
      if (!fight || fight.closed_at || fight.id_character !== ctx.row.id_character) return fail("ticket");
      if (ctx.now > new Date(fight.expires_at).getTime()) return fail("expired");
      if (!PREP_ORIGINS.includes(fight.origin) || fight.setup.god) return fail("prepfight");
      if (fight.setup.prep) return fail("prepdone");
      const GearStore = require("../storages/MeuMundoGearStorage");
      if ((await GearStore.addStack(c, idUser, it.id, -1)) == null) return fail("prepowned");
      const setup = { ...fight.setup, prep: { key: it.prep.key, v: it.prep.v, item: it.id } };
      await Store.setFightSetup(c, fight.id_fight, setup);
      return { fight: publicTicket(fight, setup) };
    });
  }

  /**
   * Fecha a luta: re-simula a gravação e concede pelo resultado do SERVIDOR.
   * Reenvio do mesmo ticket = o mesmo recibo (`replay: true`), sem conceder de novo.
   */
  static async fightFinish(idUser, body = {}) {
    const ticket = String(body.ticket || "");
    if (!UUID.test(ticket)) return fail("ticket");
    let mobVerdict = null;
    let godVerdict = null;
    const out = await MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const fight = await Store.lockFight(c, idUser, ticket);
      if (!fight) return fail("ticket");
      const same = await Store.findReceipt(c, fight.id_character, "fight", fight.id_fight);
      if (same) return { receipt: same, replay: true };
      if (fight.closed_at) return fail("closed");
      if (fight.id_character !== ctx.row.id_character) return fail("closed");
      const setup = fight.setup;
      const verdict = FightSim.replayFight(
        { kind: setup.kind, level: setup.level, hero: setup.hero || undefined, peer: setup.peer || undefined, tier: setup.tier || undefined, body: setup.body || undefined, seed: setup.seed, stats: setup.stats, style: setup.style || undefined, gear: setup.gear || undefined, temper: setup.temper || undefined, affection: setup.affection || undefined, boss: setup.boss || undefined, god: setup.god || undefined, prep: setup.prep || undefined, classGear: setup.classGear || undefined },
        body.frames
      );
      if (!verdict.ok) return fail("replay");
      const elapsed = ctx.now - new Date(fight.started_at).getTime();
      if (verdict.steps * FightSim.DT * 1000 > elapsed + CLOCK_SLACK_MS) return fail("clock");
      if (ctx.now > new Date(fight.expires_at).getTime() + CLOCK_SLACK_MS) return fail("expired");
      const receipt = await settleFight(s, ctx, idUser, fight, verdict);
      if (fight.origin === "mob") mobVerdict = { mobId: setup.mobId, win: verdict.win };
      if (fight.origin === "god" && setup.god) godVerdict = { god: setup.god, win: verdict.win, fresh: !!(receipt && receipt.god && receipt.god.fresh) };
      return { receipt, replay: false };
    });
    // Depois do COMMIT: a sala tira o monstro (vitória) ou o solta (derrota).
    if (mobVerdict && !out.error) {
      try {
        require("../realtime/meuMundo").mobVerdict(idUser, mobVerdict.mobId, mobVerdict.win);
      } catch {
        /* sala fora do ar: o monstro some sozinho pelo tempo */
      }
    }
    // N4: depois do COMMIT — a queda avisa todos e tira o deus das salas; a derrota deixa a pessoa em paz um tempo
    if (godVerdict && !out.error) {
      try {
        require("../realtime/meuMundo").godVerdict(idUser, godVerdict.god, godVerdict.win);
      } catch {
        /* sala fora do ar */
      }
      if (godVerdict.fresh) {
        const who = await require("../databases").query(`SELECT username FROM tb_user WHERE id_user = $1`, [idUser]).catch(() => null);
        await require("./MeuMundoGodService").fell(godVerdict.god, who && who.rows[0] ? who.rows[0].username : "");
      }
    }
    return out;
  }
}

module.exports = MeuMundoAdventureService;
module.exports.addXp = addXp;
