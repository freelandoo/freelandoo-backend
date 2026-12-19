// src/services/MeuMundoLifeService.js — MEU MUNDO 3D: vida do hóspede (mig 295, mm3d-13).
//
// Quem chama já passou por auth + papel Administrator (rotas) ou é a sala
// Colyseus, que reconferiu o usuário no join.
//
// ═══ UMA TRANSAÇÃO POR LEITURA OU AÇÃO ═══
// trava a carteira e o hóspede mais recente → (nasce o primeiro, se não
// houver) → simula até AGORA → aplica a ação → grava o hóspede, o diário
// (dias fechados + o dia de hoje), os eventos e a carteira. A simulação é
// preguiçosa (src/utils/meuMundoLife.js): ler também grava, porque o tempo
// passou. O advisory lock por usuário serializa leituras simultâneas (duas
// abas não simulam o mesmo intervalo duas vezes nem fazem nascer dois).
//
// Deitar e dormir NÃO entram pela rota: precisam de cama, e quem sabe onde a
// pessoa está é a sala da casa (src/realtime/meuMundo.js, mensagem `bed`).

const crypto = require("crypto");
const pool = require("../databases");
const MeuMundoLifeStorage = require("../storages/MeuMundoLifeStorage");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const AuthStorage = require("../storages/AuthStorage");
const MeuMundoVehicleStorage = require("../storages/MeuMundoVehicleStorage");
const Inbox = require("../storages/MeuMundoInboxStorage");
const PolenStorage = require("../storages/PolenStorage");
const EmeraldStorage = require("../storages/EmeraldStorage");
const { rowToState } = require("../storages/MeuMundoLifeStorage");
const Cars = require("../utils/meuMundoCars");
const Life = require("../utils/meuMundoLife");
const Adv = require("../utils/meuMundoAdventure");
const Soul = require("../utils/meuMundoSoul");
const { characterHeight, speciesOf } = require("../utils/meuMundoSpecies");
const Chars = require("../utils/meuMundoCharacters");
const { createLogger } = require("../utils/logger");
const presence = require("../realtime/meuMundoPresence");
const gameBridge = require("../realtime/gameBridge");
/** LONGEVITY (10/12/2026): o tipo da espécie para a base da expectativa — linhas (Brasa, Bruxa…) contam como a classe. */
const longevityKind = (sp) => (Chars.lineClan(sp) ? "clan" : Chars.speciesById(sp)?.kind || "clan");

const log = createLogger("meuMundo.life");
/** Require tardio: o serviço do poder lê o equipamento, que usa o withLife. */
const MeuMundoPowerService = () => require("./MeuMundoPowerService");
/** B3: personagens (cápsula, grants, genética) — require tardio, ele usa o withLife. */
const CharacterService = () => require("./MeuMundoCharacterService");

const REST_ROUTE_KINDS = ["idle", "studying", "training", "working", "praying"];

const ERRORS = {
  item: ["Item não encontrado", 404],
  dead: ["Seu hóspede morreu", 409],
  hospital: ["Ele está internado no hospital", 409],
  jail: ["Ele está preso na delegacia", 409],
  sleeping: ["Ele está dormindo", 409],
  full: ["Ele está cheio", 409],
  activity: ["Atividade inválida", 400],
  hours: ["Quantidade de horas inválida", 400],
  bed: ["Para deitar ou dormir, vá até uma cama", 409],
  stimulated: ["Com estimulante no corpo ele não consegue dormir", 409],
  coins: ["Moedas insuficientes", 402],
  alive: ["Seu hóspede está vivo", 409],
  empty: ["Acabou na geladeira", 409],
  stack: ["A geladeira não cabe mais desse item", 409],
  qty: ["Quantidade inválida", 400],
  key: ["Pedido inválido", 400],
  polens: ["Poléns insuficientes", 402],
  currency: ["Este produto é exclusivo de Poléns", 409],
  mail: ["Presente não encontrado", 404],
  place: ["Treino é na academia; estudo, na universidade, biblioteca ou escola; reza, na igreja — dentro do prédio", 409],
  // B10: aparelho/curso por nível
  station: ["Esse aparelho ou curso não existe aqui", 400],
  tier: ["Ainda não dá para esse nível: falta atributo", 409],
  menu: ["Isso não tem no cardápio", 404],
  // VS5: cada classe come o seu (Raposa: carne; Vampiro: sangue)
  diet: ["Isso não alimenta a sua classe", 409],
  away: ["Você precisa estar lá dentro", 409],
  market: ["Compras para a geladeira são no supermercado do centro", 409],
  nick: ["O apelido precisa ter de 2 a 20 letras", 400],
};

/** Apelido (mm3d-72): sem quebra de linha nem caractere de controle, espaços juntos, 2–20 letras. */
function cleanNick(raw) {
  const v = String(raw == null ? "" : raw).replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  return v.length >= 2 && v.length <= 20 ? v : null;
}
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};

// ═══ HISTÓRICO DO SINO (mm3d-30) ═══
// Necessidade entra no histórico quando aparece, e a mesma só volta depois de
// NEED_QUIET_H horas (o card temporário segue a regra do cliente,
// needs-logic.ts; o histórico não vira uma fila de "fome" a cada minuto).
const NEED_QUIET_H = 3;
// Eventos da vida que viram notificação (prioridade 1 = mais urgente).
const LIFE_NOTICES = {
  death: 1,
  // 03/12/2026: ficou velho (pede a criogenia), zerou a energia e a Nívea levou o corpo
  old: 1,
  spent: 1,
  nivea: 1,
  heart_attack: 1,
  hospital_in: 1,
  hospital_out: 2,
  diabetes: 2,
  hypertension: 2,
  born: 3,
  funeral: 2,
  // mm3d-37f: multa e prisão.
  fined: 2,
  jailed: 1,
  // mm3d-58: virou adulto (+20% e saúde 100).
  adult: 2,
  // mm3d-72: o que ele quer (pela personalidade), e se o dono atendeu
  wish: 3,
  wish_ok: 3,
  wish_fail: 2,
};

/** AGE: o XP de aventura do personagem (mig 435; sem linha = 0). */
async function charXp(c, idCharacter) {
  const r = await c.query(`SELECT xp FROM tb_mm_char_adventure WHERE id_character = $1`, [idCharacter]);
  return r.rows[0] ? Number(r.rows[0].xp) || 0 : 0;
}

async function recordNotices(c, idUser, idCharacter, needs, events) {
  const out = [];
  for (const n of needs) {
    // 2026-12-09 (Alex): necessidade leve (nível 4–5) não fica guardada; o card dela é do cliente.
    if (n.level > 3) continue;
    const row = await Inbox.insertNeed(c, idUser, {
      code: n.id,
      priority: Math.min(5, Math.max(1, n.level)),
      data: n.hours != null ? { hours: n.hours } : {},
      quietH: NEED_QUIET_H,
    });
    if (row) out.push(row);
  }
  for (const e of events) {
    const pr = LIFE_NOTICES[e.kind];
    if (!pr || (e.kind === "born" && !(e.data && e.data.generation > 1))) continue;
    const row = await Inbox.insertNotice(c, idUser, {
      kind: "life",
      code: e.kind,
      priority: pr,
      data: e.data || {},
      dedupeKey: `life:${idCharacter}:${e.kind}:${e.at}`,
    });
    if (row) out.push(row);
  }
  return out;
}

/**
 * Cobra um produto na moeda DELE. Moedas do jogo saem de `ctx.coins` (gravadas
 * no fim da transação da vida); Poléns saem da carteira oficial da Freelandoo
 * (polen_wallets) na MESMA transação — se a entrega falhar, o débito volta
 * junto. `ref` é a origem única do débito: a mesma ref de novo (clique duplo,
 * retry, outra aba) bate no índice único de polen_transactions e não cobra.
 */
async function charge(ctx, idUser, { currency, amount, ref, what }) {
  if (amount <= 0) return null;
  if (currency !== "polens") {
    if (ctx.coins < amount) return fail("coins");
    ctx.coins -= amount;
    return null;
  }
  // janela de testes do admin: Gold infinito (não debita)
  if (ctx.rich) return null;
  const c = ctx.client;
  const wallet = await PolenStorage.getOrCreateWallet(c, idUser);
  await c.query(`SAVEPOINT mm_polens`);
  try {
    const r = await PolenStorage.debit(c, {
      user_id: idUser,
      wallet_id: wallet.id,
      amount,
      type: "spend_meu_mundo",
      source: "meu_mundo_shop",
      source_id: ref,
      metadata: what,
    });
    await c.query(`RELEASE SAVEPOINT mm_polens`);
    if (!r) return fail("polens");
    ctx.polens = Number(r.wallet.balance);
    return null;
  } catch (err) {
    await c.query(`ROLLBACK TO SAVEPOINT mm_polens`);
    if (err.code === "23505") return fail("key"); // a mesma ref já foi cobrada
    throw err;
  }
}

/**
 * A7: abre a carteira de Esmeralda da pessoa (travada) junto da linha do jogo.
 * Jogador novo ganha as moedas de início; linha antiga ainda não migrada passa
 * o inteiro (o mesmo que a mig 332 faz). Devolve o saldo inicial, a fração e
 * o teto do trabalho.
 */
async function openEmerald(c, idUser) {
  const mm = await MeuMundoLifeStorage.lockWallet(c, idUser);
  let wallet = await EmeraldStorage.lockWallet(c, idUser);
  let frac = mm.coins;
  if (mm.fresh) {
    const g = await EmeraldStorage.credit(c, {
      user_id: idUser, wallet_id: wallet.id, amount: Life.RULES.START_COINS,
      type: "earn_meu_mundo", source: "mm_start", source_id: String(idUser), metadata: { reason: "start" },
    });
    if (g) wallet = g.wallet;
  } else if (!mm.migrated && Math.floor(mm.coins) > 0) {
    const g = await EmeraldStorage.credit(c, {
      user_id: idUser, wallet_id: wallet.id, amount: Math.floor(mm.coins),
      type: "earn_coin_migration", source: "mm_coins", source_id: String(idUser), metadata: { rule: "mm_coins_1_1", old_coins: mm.coins },
    });
    if (g) wallet = g.wallet;
    frac = mm.coins - Math.floor(mm.coins);
  }
  const settings = await EmeraldStorage.getSettings(c);
  const cap = Number(settings?.work_daily_cap);
  return {
    wallet,
    start: Number(wallet.balance) || 0,
    frac: Math.max(0, Math.min(0.999999, frac)),
    workCap: Number.isFinite(cap) && cap >= 0 ? cap : Life.RULES.WORK_COINS_DAY,
  };
}

/**
 * Fecha a carteira: o inteiro de `coins` é o saldo novo de Esmeralda. O que o
 * trabalho rendeu entra como `earn_meu_mundo_work`; o resto do movimento
 * (luta, minijogo, presente, compra, multa, funeral) é uma linha líquida
 * `earn_meu_mundo` / `spend_meu_mundo`. Saldo nunca negativo.
 */
async function settleEmerald(c, idUser, purse, coins, earned, what) {
  const balance = Math.max(0, Math.floor(coins + 1e-9));
  const frac = Math.max(0, coins - balance);
  const delta = balance - purse.start;
  if (delta === 0) return { balance, frac };
  const ref = `${idUser}:${Date.now()}:${crypto.randomUUID()}`;
  const meta = what ? { what } : {};
  const work = Math.max(0, Math.min(Math.floor(earned || 0), delta > 0 ? delta : Math.floor(earned || 0)));
  if (work > 0) {
    await EmeraldStorage.credit(c, {
      user_id: idUser, wallet_id: purse.wallet.id, amount: work,
      type: "earn_meu_mundo_work", source: "meu_mundo_work", source_id: ref, metadata: meta,
    });
  }
  const rest = delta - work;
  if (rest > 0) {
    await EmeraldStorage.credit(c, {
      user_id: idUser, wallet_id: purse.wallet.id, amount: rest,
      type: "earn_meu_mundo", source: "meu_mundo", source_id: ref, metadata: meta,
    });
  } else if (rest < 0) {
    const d = await EmeraldStorage.debit(c, {
      user_id: idUser, wallet_id: purse.wallet.id, amount: -rest,
      type: "spend_meu_mundo", source: "meu_mundo", source_id: ref, metadata: meta,
    });
    if (!d) throw new Error("Esmeralda do jogo ficaria negativa");
  }
  return { balance, frac };
}

/**
 * Recibo só de tela (2026-11-03): comeu, tomou remédio ou acordou — o aparelho
 * sobe o brilho e os números. Não credita nada: a mudança já está na vida.
 */
function careReceipt(action, at, felt) {
  const vitals = {};
  for (const [k, v] of Object.entries(felt)) if (Math.round(v)) vitals[k] = Math.round(v);
  return { eventId: `care:${action}`, source: "care", actionKey: action, rules: "", activeMs: 0, result: {}, deltas: { vitals }, items: [], at: new Date(at).toISOString() };
}

/** Avisa a sala (ritmo, cama) depois do COMMIT. Require tardio: a sala também usa este serviço. */
function notifyRoom(idUser, snap) {
  try {
    require("../realtime/meuMundo").applyLife(idUser, snap);
  } catch (err) {
    log.warn("notify_fail", { message: err.message });
  }
}

/** S13: a trava da vida de uma pessoa (a mesma no withLife e no lote da sala). */
const lifeLockKey = (idUser) => `meu_mundo:vida:${idUser}`;
/** S13: pessoas por transação no tick da sala — segura as carteiras travadas por pouco tempo. */
const LIFE_BATCH = 10;

class MeuMundoLifeService {
  /**
   * Núcleo: abre a transação, traz o hóspede até agora e roda `act` (que
   * pode mexer no estado e na carteira). `act` devolve { error } para
   * desfazer tudo, ou dados extras para a resposta.
   */
  static async withLife(idUser, act = null, { history = false } = {}) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lifeLockKey(idUser)]);
      const r = await MeuMundoLifeService.lifeTx(c, idUser, act);
      if (r.failed) {
        await c.query("ROLLBACK");
        return r.failed;
      }
      await c.query("COMMIT");
      if (history) {
        r.out.days = await MeuMundoLifeStorage.recentDays(pool, r.idCharacter);
        r.out.events = await MeuMundoLifeStorage.recentEvents(pool, r.idCharacter);
      }
      r.after();
      return r.out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  /**
   * S13 (servidores do jogo): a vida de VÁRIAS pessoas (a sala inteira, no tick de 1 min) numa
   * conexão e numa transação por lote, em vez de uma transação e uma conexão do pool por pessoa ao
   * mesmo tempo (com 40 numa sala, o tick pegava até 40 das 25 conexões de uma vez).
   * Cada pessoa num savepoint: o erro de uma não desfaz as outras. Quem já está com a vida aberta
   * agora (uma compra, a geladeira) fica de fora deste minuto — a ação dela já traz a vida até agora.
   * Os avisos à sala/caixa saem depois do COMMIT, como no withLife. Devolve { done, skipped, failed }.
   */
  static async refreshMany(idUsers) {
    const ids = [...new Set((idUsers || []).filter(Boolean))];
    const tally = { done: 0, skipped: 0, failed: 0 };
    for (let i = 0; i < ids.length; i += LIFE_BATCH) {
      const part = await MeuMundoLifeService.refreshBatch(ids.slice(i, i + LIFE_BATCH));
      tally.done += part.done;
      tally.skipped += part.skipped;
      tally.failed += part.failed;
    }
    return tally;
  }

  static async refreshBatch(ids) {
    const tally = { done: 0, skipped: 0, failed: 0 };
    const afters = [];
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      // a sala nunca espera muito por uma carteira travada: desiste dessa pessoa e segue
      await c.query("SET LOCAL lock_timeout = '2s'");
      for (const idUser of ids) {
        await c.query("SAVEPOINT mm_vida_lote");
        try {
          const got = await c.query(`SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok`, [lifeLockKey(idUser)]);
          if (!got.rows[0].ok) {
            tally.skipped++;
            await c.query("RELEASE SAVEPOINT mm_vida_lote");
            continue;
          }
          const r = await MeuMundoLifeService.lifeTx(c, idUser, null);
          await c.query("RELEASE SAVEPOINT mm_vida_lote");
          afters.push(r.after);
          tally.done++;
        } catch (err) {
          tally.failed++;
          await c.query("ROLLBACK TO SAVEPOINT mm_vida_lote");
          log.warn("life.batch_one_fail", { message: err.message });
        }
      }
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    for (const after of afters) {
      try {
        after();
      } catch (err) {
        log.warn("life.batch_after_fail", { message: err.message });
      }
    }
    return tally;
  }

  /**
   * O corpo do withLife, dentro de uma transação já aberta e com a trava da vida da pessoa.
   * Devolve { failed } (o act recusou: quem chamou desfaz) ou { out, after, idCharacter } —
   * `after` manda os avisos (sala, caixa, recibos) e só roda depois do COMMIT.
   */
  static async lifeTx(c, idUser, act = null) {
    const now = Date.now();
    // A7: as moedas do jogo SÃO a Verde Esmeralda (carteira da Freelandoo).
    // ctx.coins = saldo de Esmeralda + a fração guardada em tb_mm_wallet; no
    // fim, a diferença inteira vira linha no ledger (settleEmerald).
    const purse = await openEmerald(c, idUser);
    let coins = purse.start + purse.frac;
    let row = await MeuMundoLifeStorage.lockLatest(c, idUser);
    // Geladeira (mig 301): travada junto (a carteira já serializa a pessoa).
    const pantry0 = await MeuMundoLifeStorage.pantry(c, idUser);
    const pantry = { ...pantry0 };
    const events = [];
    // B3: a classe do jogador dá a espécie de quem não tem (e do primeiro personagem).
    const clan0 = (await c.query(`SELECT clan, sex, line FROM tb_mm_clan WHERE id_user = $1`, [idUser])).rows[0] || { clan: null, sex: null, line: null };
    if (await MeuMundoLifeStorage.claimPantrySeed(c, idUser)) {
      // VS5: o kit de chegada vem na dieta da classe (Vampiro: sangue)
      for (const [id, n] of Object.entries(Life.starterFor(Life.dietOf(clan0.clan)))) pantry[id] = Math.min(Life.FRIDGE.MAX_STACK, (pantry[id] || 0) + n);
    }
    if (!row) {
      const s0 = Life.birth(crypto.randomInt(1, 2 ** 31 - 1), now);
      row = await MeuMundoLifeStorage.insert(c, idUser, await MeuMundoLifeStorage.nextGeneration(c, idUser), s0, {
        // 07/12 (mig 483): a linha escolhida (Brasa, Bruxa…) vale antes da classe
        species: clan0.line || clan0.clan || null,
        sex: clan0.sex || null,
        genetics: CharacterService().geneticsOf(s0, {}, clan0.line || clan0.clan || null),
      });
      events.push({ at: now, kind: "born", data: { generation: row.generation } });
    }
    // B3: personagens a entregar (conversão da mig 340, prêmios, presentes) vão para a cápsula.
    await CharacterService().claimGrants(c, idUser, now, row ? Soul.soulOf(rowToState(row)).temper : null);
    const s = rowToState(row);
    // AGE (03/12/2026): a idade conta o XP do personagem em vitórias de referência
    s._expWins = Adv.expWins(await charXp(c, row.id_character));
    // mm3d-72: a alma antes da simulação (o comilão tem o apetite do corpo no alto)
    Soul.soulOf(s);
    // Admin (testes): energia infinita, nunca exausto, fôlego sem fim (vale também no tempo fora do jogo).
    const admin = MeuMundoLifeService.adminPerks && (await AuthStorage.isAdmin(c, idUser));
    if (admin) Life.adminTopUp(s);
    // A carteira entra na simulação: o trabalho rende e a rotina compra comida.
    const wallet = { coins, workCap: purse.workCap };
    // VS5: a dieta da espécie do personagem ativo (Raposa: carne; Vampiro: sangue; o resto come tudo)
    const diet = Life.dietOf(speciesOf(row.species, clan0.clan));
    // 03/12: deus gasta 10% menos energia em tudo (vida, luta, minijogo) — Life.energySpend
    s._god = Chars.speciesById(speciesOf(row.species, clan0.clan))?.kind === "god";
    // LONGEVITY (10/12/2026): a base da expectativa pela espécie (linhas contam como a classe)
    s._kind = longevityKind(speciesOf(row.species, clan0.clan));
    // CLASSE (10/12/2026): a classe do indivíduo dá a faixa do vigor (quem é de antes ganha a sua gravada uma vez)
    await CharacterService().ensureRank(c, row, speciesOf(row.species, clan0.clan), now);
    s._rank = CharacterService().rankOf(row, speciesOf(row.species, clan0.clan));
    const sim = Life.simulate(s, now, wallet, pantry, diet);
    events.push(...sim.events);
    if (admin) Life.adminTopUp(s);
    coins = wallet.coins;
    // janela de testes do admin: Esmeralda infinita — o saldo real não desce (ganho entra)
    const rich = admin && isRichWindow(now);
    const base = coins;
    if (rich) coins += RICH;
    const ctx = { now, row, coins, events, client: c, pantry, diet, rich };
    const extra = act ? await act(s, ctx) : {};
    if (extra && extra.error) return { failed: extra };
    // F2 (lore v2): refeições e horas úteis de treino/estudo do diário viram XP do treinador
    const trainerReceipt = await require("./MeuMundoTrainerService").fromLife(c, idUser, row.id_character, [...sim.days, s.dayAcc], now);
    const idCharacter = ctx.newRow ? ctx.newRow.id_character : row.id_character;
    const state = ctx.newState || s;
    if (ctx.newState && ctx.newRow) ctx.newState._rank = CharacterService().rankOf(ctx.newRow, speciesOf(ctx.newRow.species, clan0.clan));
    // mm3d-72: a alma sente o que aconteceu (afeto, desejos) — eventos da simulação + o que a pessoa fez agora
    const soulRes = Soul.applyEvents(s, events, now);
    events.push(...soulRes.events);
    if (ctx.newState) Soul.soulOf(ctx.newState);
    const nickname = await MeuMundoLifeStorage.nickname(c, idUser);
    Life.noteSleep(s, now);
    const care = ctx.felt ? [careReceipt(`${idCharacter}:eat:${now}`, now, ctx.felt)] : [];
    // Acordou: fica guardado até a pessoa estar no jogo para ver.
    if (s.woke && presence.get(idUser)) {
      const { at, ...felt } = s.woke;
      care.push(careReceipt(`${idCharacter}:woke:${at}`, at, felt));
      delete s.woke;
    }
    const needs0 = Life.snapshot(state, now).needs;
    // mm3d-72 ("Putz! A geladeira tá vazia!"): sem comida nenhuma na geladeira — 03/12: conta só o que
    // a dieta do personagem ativo come (o par de sangue ou do Céu vale pelo id da Raposa, slotOf)
    const dietNow = Life.dietOf(speciesOf((ctx.newRow || row).species, clan0.clan));
    const fridgeEmpty =
      state.status === "alive" &&
      !Object.entries(pantry).some(([id, n]) => n > 0 && (Soul.FOODS.includes(Life.slotOf(id)) || (Life.ITEM_BY_ID.get(id) || {}).weak) && Life.canEat(Life.ITEM_BY_ID.get(id), dietNow));
    const needsNow = fridgeEmpty ? [...needs0, { id: "fridge_empty", level: 4 }].sort((x, y) => x.level - y.level) : needs0;
    const notices = await recordNotices(c, idUser, row.id_character, needsNow, [
      ...events,
      ...(ctx.newEvents || []),
    ]);
    // O hóspede da linha travada sempre é gravado (vivo, ou como estava ao
    // morrer); o novo (newcomer) já nasceu gravado pelo insert.
    await MeuMundoLifeStorage.save(c, row.id_character, s);
    for (const d of sim.days) await MeuMundoLifeStorage.upsertDay(c, row.id_character, d, d.condition, true);
    await MeuMundoLifeStorage.upsertDay(c, row.id_character, s.dayAcc, Life.dayCondition(s.dayAcc), false);
    if (ctx.newRow) await MeuMundoLifeStorage.upsertDay(c, idCharacter, state.dayAcc, Life.dayCondition(state.dayAcc), false);
    await MeuMundoLifeStorage.insertEvents(c, row.id_character, events);
    if (ctx.newEvents) await MeuMundoLifeStorage.insertEvents(c, idCharacter, ctx.newEvents);
    const emerald = await settleEmerald(c, idUser, purse, rich ? Math.max(base, ctx.coins - RICH) : Math.max(0, ctx.coins), sim.earned, ctx.what);
    if (rich) emerald.balance += RICH;
    await MeuMundoLifeStorage.setCoins(c, idUser, emerald.frac);
    await MeuMundoLifeStorage.savePantry(c, idUser, pantry0, pantry);
    // O que a sala desenha (B3): o corpo da espécie do personagem ativo (ou a condição).
    const avatar = await MeuMundoStorage.getBody(c, idUser);
    // as cores do personagem padrão saíram (2026-11-14): ninguém é pintado
    const look = "";
    // T3/B7 (migs 334/335): o PODER do hóspede, recalculado a cada mudança da vida
    // (regra gerada do front: src/utils/meuMundoPower.js; soma simples do permanente).
    const { power, surge } = await MeuMundoPowerService().refreshWith(c, idUser, idCharacter, state, now);
    const cur = ctx.newRow || row;
    const snap0 = {
      generation: cur.generation,
      // B3: quem é este personagem (certificado, espécie, linhagem)
      identity: {
        id: cur.id_character,
        serial: Number(cur.serial) || null,
        serialText: Chars.serialText(cur.serial),
        certCode: cur.cert_code || null,
        species: speciesOf(cur.species, clan0.clan),
        sex: Chars.speciesSex(speciesOf(cur.species, clan0.clan), cur.sex || clan0.sex),
        lineage: cur.lineage_gen || 1,
        origin: cur.origin || "hospede",
        // CLASSE (10/12/2026): E … divine ("Mítica"); o cliente só desenha
        rank: CharacterService().rankOf(cur, speciesOf(cur.species, clan0.clan)),
      },
      bornAt: new Date(cur.born_at).toISOString(),
      deathSeen: !!cur.death_seen_at || !!ctx.deathSeen,
      ...Life.snapshot(state, now),
      needs: needsNow,
      // mm3d-72: personalidade, afeto, gosta/odeia, desejo e como ele chama o dono
      soul: { ...Soul.view(state, now), nickname, felt: soulRes.delta },
      power,
    };
    const snap = admin ? Life.adminView(snap0) : snap0;
    // Altura de agora (B3): 1 m ao nascer → jovem em 30 dias de vida ativa → adulto até a
    // altura final da espécie (utils/meuMundoCharacters.js speciesHeight).
    const height = characterHeight({ species: cur.species, sex: cur.sex, clan: clan0.clan, clanSex: clan0.sex, growth: state.growth }, now);
    const out = {
      now: new Date(now).toISOString(),
      character: snap,
      height,
      // `coins` = Esmeralda (nome antigo da chave mantido para o aparelho);
      // `polens` = Gold quando a ação mexeu nele.
      wallet: { coins: emerald.balance, emerald: emerald.balance, ...(ctx.polens != null ? { polens: ctx.polens, gold: ctx.polens } : {}) },
      avatar,
      look,
      // 03/12: o que o personagem ativo come (carne | sangue | deus; null = tudo) — o Empório e o balcão filtram por aqui
      diet: dietNow,
      fridge: Object.fromEntries(Object.entries(pantry).filter(([, n]) => n > 0)),
      ...(extra || {}),
    };
    const after = () => {
      notifyRoom(idUser, {
        pace: snap.pace,
        status: snap.status,
        activity: snap.activity.kind,
        // Fim da atividade (ISO): o cronômetro da cela (mm3d-37f).
        until: snap.activity.until,
        bed: state.activity.bed,
        body: avatar,
        look,
        height,
        // Avisos com retrato e fôlego de corrida (2026-10-24).
        needs: snap.needs,
        // mm3d-72: as falas no jogo usam a personalidade e o apelido
        soul: snap.soul,
        stamina: snap.stamina,
        // HUD do personagem (mm3d-60d): saúde/energia/estresse e o teto da saúde
        vitals: {
          health: snap.vitals.health,
          energy: snap.vitals.energy,
          stress: snap.vitals.stress,
          vitality: snap.vitals.vitality,
        },
        // O PODER (B7) no HUD, no lugar da barra de saúde (pedido do Alex)
        power: power ?? null,
        // Poder transbordando (2026-11-18): forte demais para o nível → faísca pela raça
        surge: surge || null,
      });
      for (const n of notices) require("./MeuMundoInboxService").push(idUser, n);
      // Pela ponte (S3): a vida pode mudar num processo e a pessoa estar jogando noutro.
      for (const r of care) gameBridge.deliver(idUser, "receipt", r);
      if (trainerReceipt) gameBridge.deliver(idUser, "trainer", { trainer: trainerReceipt.deltas.trainer });
    };
    return { out, after, idCharacter };
  }

  /** GET /life — estado de agora + diário e linha do tempo + catálogo. */
  static async get(idUser) {
    const out = await MeuMundoLifeService.withLife(idUser, null, { history: true });
    return { ...out, catalog: Life.publicCatalog() };
  }

  /** Resumo para os payloads de entrada e para a sala. */
  static async peek(idUser) {
    return MeuMundoLifeService.withLife(idUser);
  }

  /** Estudar, treinar, trabalhar (com horas) ou parar (idle). */
  static async setActivity(idUser, rawKind, rawHours, rawPlace = null, rawStation = null) {
    const kind = String(rawKind || "");
    if (!REST_ROUTE_KINDS.includes(kind)) return fail(kind === "lying" || kind === "sleeping" ? "bed" : "activity");
    // Treino e estudo só no prédio (mm3d-37b): o lugar certo E a pessoa lá,
    // segundo a sala do centro (o navegador não escolhe onde está).
    const place = Life.PLACES[kind] ? String(rawPlace || "") : null;
    if (place !== null && (!Life.PLACES[kind].includes(place) || !require("../realtime/meuMundo").atCenterPlace(idUser, place))) return fail("place");
    return MeuMundoLifeService.withLife(idUser, (s, ctx) => {
      // Parar de dormir/deitar pela rota = levantar: a sala solta da cama.
      const r = Life.startActivity(s, kind, rawHours, ctx.now, null, place, place ? rawStation || null : null);
      if (!r.ok) return fail(r.code);
      // Hora de aula da universidade (moedas do jogo, na largada).
      const fee = Life.placeFee(kind, place, r.hours);
      if (fee > 0) {
        if (ctx.coins < fee) return fail("coins");
        ctx.coins -= fee;
        ctx.events.push({ at: ctx.now, kind: "fee", data: { place, kind, hours: r.hours, price: fee } });
      }
      ctx.events.push(...r.events);
      return {};
    });
  }

  /** Deitar / dormir numa cama já conferida pela sala da casa. */
  static async rest(idUser, kind, hours, bed) {
    if (kind !== "lying" && kind !== "sleeping") return fail("activity");
    return MeuMundoLifeService.withLife(idUser, (s, ctx) => {
      const r = Life.startActivity(s, kind, hours, ctx.now, bed);
      if (!r.ok) return fail(r.code);
      ctx.events.push(...r.events);
      return {};
    });
  }

  /** Levantar da cama (a sala chama quando a pessoa levanta). */
  static async getUp(idUser) {
    return MeuMundoLifeService.withLife(idUser, (s, ctx) => {
      if (s.status !== "alive" || (s.activity.kind !== "lying" && s.activity.kind !== "sleeping")) return {};
      const r = Life.startActivity(s, "idle", null, ctx.now);
      if (r.ok) ctx.events.push(...r.events);
      return {};
    });
  }

  /** Comer / tomar um item: cobra o preço da carteira do jogo. */
  static async consume(idUser, rawItem) {
    const itemId = String(rawItem || "");
    const item = Life.ITEM_BY_ID.get(itemId);
    // G2: a comida fraca (`shop: false`) só cai — não se compra nem se pede no balcão
    if (!item || item.shop === false) return fail("item");
    if (item.currency === "polens") return fail("currency");
    return MeuMundoLifeService.withLife(idUser, (s, ctx) => {
      if (ctx.coins < item.price) return fail("coins");
      const r = Life.consume(s, itemId, ctx.now, ctx.diet);
      if (!r.ok) return fail(r.code);
      ctx.coins -= item.price;
      ctx.events.push(...r.events);
      ctx.felt = r.felt;
      return { consumed: { item: item.id, price: item.price } };
    });
  }

  /**
   * Pedido no balcão da pizzaria/hamburgueria (mm3d-37c): item do cardápio
   * do lugar, a pessoa lá dentro (sala do centro); come na hora, pagando.
   */
  static async order(idUser, rawPlace, rawItem) {
    const place = String(rawPlace || "");
    const menu = Life.MENUS[place];
    if (!menu) return fail("away");
    const itemId = String(rawItem || "");
    if (!menu.includes(itemId)) return fail("menu");
    if (!require("../realtime/meuMundo").atCenterPlace(idUser, place)) return fail("away");
    return MeuMundoLifeService.consume(idUser, itemId);
  }

  /**
   * Crime visto pela sala do centro (mm3d-37f): multa (até o que tiver) ou
   * prisão. Devolve { jailed, minutes } para a sala tirar a pessoa do carro.
   */
  static async crime(idUser, kind) {
    if (kind !== "praca" && kind !== "atropelamento") return fail("activity");
    return MeuMundoLifeService.withLife(idUser, (s, ctx) => {
      const r = Life.crime(s, kind, ctx.now);
      if (!r.ok) return { crime: null };
      if (r.fine) {
        const paid = Math.min(Math.max(0, Math.floor(ctx.coins)), r.fine);
        ctx.coins -= paid;
        r.events[0].data.coins = paid;
      }
      ctx.events.push(...r.events);
      return { crime: { kind, fine: r.fine ? r.events[0].data.coins : 0, jailed: !!r.jailed, minutes: r.minutes || 0 } };
    });
  }

  // ═══ GELADEIRA (mm3d-28, mig 301) ═══

  /**
   * Mercado → geladeira: cobra `qty` × preço NA MOEDA DO PRODUTO e guarda
   * (não come). Produto de Poléns exige `key` (8–64, uma por pedido): a
   * mesma chave não cobra duas vezes.
   */
  static async buy(idUser, rawItem, rawQty = 1, rawKey = null) {
    const item = Life.ITEM_BY_ID.get(String(rawItem || ""));
    if (!item || item.shop === false) return fail("item");
    // Só no supermercado do centro (mm3d-37c), segundo a sala do centro.
    if (!require("../realtime/meuMundo").atCenterPlace(idUser, Life.MARKET_PLACE)) return fail("market");
    const qty = Number(rawQty);
    if (!Number.isInteger(qty) || qty < 1 || qty > Life.FRIDGE.MAX_BUY) return fail("qty");
    const key = String(rawKey || "");
    if (item.currency === "polens" && !/^[A-Za-z0-9_-]{8,64}$/.test(key)) return fail("key");
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      // VS5: o Empório não vende para a despensa o que a classe não come
      if (!Life.canEat(item, ctx.diet)) return fail("diet");
      const cost = item.price * qty;
      const have = ctx.pantry[item.id] || 0;
      if (have + qty > Life.FRIDGE.MAX_STACK) return fail("stack");
      const err = await charge(ctx, idUser, {
        currency: item.currency,
        amount: cost,
        ref: `item:${idUser}:${key}`,
        what: { item: item.id, qty },
      });
      if (err) return err;
      ctx.pantry[item.id] = have + qty;
      ctx.events.push({ at: ctx.now, kind: "buy", data: { item: item.id, qty, price: cost, currency: item.currency } });
      return { bought: { item: item.id, qty, price: cost, currency: item.currency } };
    });
  }

  /**
   * Comer UMA unidade da geladeira. `key` (8–64, gerada pelo cliente por
   * pedido) torna o pedido idempotente: a mesma chave de novo (clique duplo,
   * retry, outra aba) devolve o resultado gravado sem comer outra vez. Duas
   * chaves diferentes para a última unidade: o lock por pessoa serializa e a
   * segunda recebe "empty". Quem chama (a sala da casa) já conferiu que a
   * pessoa é a dona e está na geladeira.
   */
  static async eatFromFridge(idUser, rawItem, rawKey) {
    const key = String(rawKey || "");
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) return fail("key");
    const item = Life.ITEM_BY_ID.get(String(rawItem || ""));
    if (!item) return fail("item");
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const done = await MeuMundoLifeStorage.consumeKey(ctx.client, idUser, key);
      if (done) return { ate: done, replay: true };
      if (!((ctx.pantry[item.id] || 0) > 0)) return fail("empty");
      const r = Life.consume(s, item.id, ctx.now, ctx.diet);
      if (!r.ok) return fail(r.code);
      ctx.pantry[item.id] -= 1;
      ctx.events.push(...r.events);
      ctx.felt = r.felt;
      const ate = { item: item.id, meal: r.meal };
      await MeuMundoLifeStorage.saveConsumeKey(ctx.client, idUser, key, ate);
      return { ate, replay: false };
    });
  }

  // ═══ PRESENTES E ITENS (mm3d-30, mig 302) ═══

  /**
   * Resgatar o presente de uma carta. Dentro da transação da vida: a carta é
   * travada, o presente vai para a geladeira / cápsula / carteira do jogo e
   * `claimed_at` é gravado UMA vez. Já resgatado = devolve o resultado gravado
   * (clique duplo, outra aba, reconexão) sem entregar de novo.
   */
  static async claimGift(idUser, rawMail) {
    if (!/^\d{1,18}$/.test(String(rawMail || ""))) return fail("mail");
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const mail = await Inbox.lockMail(ctx.client, idUser, rawMail);
      if (!mail || mail.kind !== "gift" || !mail.gift) return fail("mail");
      if (mail.claimedAt) return { claim: { mailId: mail.id, ...mail.claimResult, replay: true } };
      const g = mail.gift;
      let result;
      if (g.type === "item") {
        if (!Life.ITEM_BY_ID.get(g.id)) return fail("item");
        const have = ctx.pantry[g.id] || 0;
        if (have + g.qty > Life.FRIDGE.MAX_STACK) return fail("stack");
        ctx.pantry[g.id] = have + g.qty;
        result = { type: "item", id: g.id, qty: g.qty, where: "fridge" };
      } else if (g.type === "character" || g.type === "skin") {
        // presente de personagem (carta antiga com o id de antes → a espécie) nasce na cápsula.
        const sp = g.type === "skin" ? Chars.LEGACY_SPECIES[g.id] : { species: g.id, sex: Chars.speciesSex(g.id, g.sex) };
        if (!sp || !Chars.speciesById(sp.species)) return fail("mail");
        await MeuMundoLifeStorage.addGrant(ctx.client, idUser, { species: sp.species, sex: sp.sex, source: "gift", ref: `mail:${mail.id}` });
        const created = await CharacterService().claimGrants(ctx.client, idUser, ctx.now, Soul.soulOf(s).temper);
        result = { type: "character", id: sp.species, qty: 1, where: "capsule", character: created[0] || null };
      } else if (g.type === "coins") {
        ctx.coins += g.qty;
        result = { type: "coins", id: "coins", qty: g.qty, where: "wallet" };
      } else return fail("mail");
      if (!(await Inbox.markClaimed(ctx.client, idUser, mail.id, result))) return fail("mail");
      await Inbox.readMail(ctx.client, idUser, mail.id);
      ctx.events.push({ at: ctx.now, kind: "gift", data: { mail: mail.id, ...result } });
      return { claim: { mailId: mail.id, ...result, replay: false } };
    });
  }

  /**
   * Aba Itens: o inventário REAL, lido das fontes que já existem — geladeira
   * (tb_mm_pantry, depois da simulação até agora: a rotina pode ter comido),
   * veículos e casa da residência (B3: o vestuário saiu; personagens estão na cápsula). Sem estoque
   * paralelo: a geladeira e esta aba leem a mesma linha.
   */
  static async inventory(idUser) {
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const residence = await MeuMundoStorage.getActiveResidence(c, idUser);
      const recentGifts = await Inbox.recentClaims(c, idUser);
      let vehicles = [];
      let house = null;
      if (residence) {
        const lot = Number(residence.lot_number);
        house = { level: Number(residence.level), lot, neighborhood: residence.name };
        const moved = await MeuMundoVehicleStorage.listByNeighborhood(c, residence.id_neighborhood);
        vehicles = Cars.KIND_NAMES.map((kind) => {
          const row = moved.find((v) => v.id === Cars.vehicleId(kind, lot));
          return { kind, where: !row ? "spot" : row.houseId ? "house" : "street" };
        });
      }
      return { items: Life.publicCatalog().items, inventory: { vehicles, house, recentGifts } };
    });
  }

  /** Os dois saldos, cada um da sua fonte. Poléns indisponível = null (nunca um zero inventado). */
  static async wallets(idUser) {
    const out = await MeuMundoLifeService.withLife(idUser);
    let polens = null;
    try {
      const w = await PolenStorage.getWallet(pool, idUser);
      polens = w ? Number(w.balance) : 0; // sem carteira ainda = saldo zero de verdade
      if (await richAdmin(idUser)) polens += RICH;
    } catch (err) {
      log.warn("polens_wallet_fail", { message: err.message });
    }
    return { wallet: { coins: out.wallet.coins, polens } };
  }

  /**
   * Novo hóspede: só depois da morte. O antigo fica no banco (histórico,
   * morte vista); o novo nasce com geração + 1. A casa e a carteira são da
   * pessoa e continuam. Funeral e herança (mm3d-34) saem de Life.afterlife:
   * velhice = Freelandoo paga e o novo herda 20%; outra causa = o jogador paga
   * (até o que tiver) e o novo começa do zero. Tudo na mesma transação.
   */
  /** O apelido que a pessoa escolhe para si (mm3d-72): o hóspede chama o dono assim. */
  static async setNickname(idUser, raw) {
    const nick = cleanNick(raw);
    if (!nick) return fail("nick");
    await MeuMundoLifeStorage.setNickname(pool, idUser, nick);
    return MeuMundoLifeService.withLife(idUser);
  }

  /** O apelido que a pessoa dá ao hóspede (mm3d-72); vale para este hóspede. */
  static async setPetName(idUser, raw) {
    const nick = cleanNick(raw);
    if (!nick) return fail("nick");
    return MeuMundoLifeService.withLife(idUser, (s) => {
      Soul.soulOf(s).petName = nick;
      return { petName: nick };
    });
  }

  /**
   * SPENT (03/12/2026): pode entrar num minijogo agora? Lê sem travar e simula uma CÓPIA até agora
   * (a vida é determinística). Devolve o código do erro ou null.
   */
  static async playBlock(idUser) {
    const r = await pool.query(
      `SELECT * FROM tb_mm_character WHERE id_user = $1 AND status IN ('alive', 'dead')
        ORDER BY (status = 'alive') DESC, generation DESC LIMIT 1`,
      [idUser]
    );
    const row = r.rows[0];
    if (!row) return null;
    const s = rowToState(row);
    if (s.status !== "alive") return "dead";
    if (MeuMundoLifeService.adminPerks && (await AuthStorage.isAdmin(pool, idUser))) return null;
    Life.simulate(s, Date.now());
    return Life.canPlay(s) ? null : "spent";
  }

  /**
   * Morreu (03/12/2026, regra do Alex): no dia seguinte ele está na cama; ao pedir para levantar,
   * a NÍVEA vem buscar o corpo e o leva para o freezer do Laboratório com METADE dos atributos
   * (NIVEA.KEEP). Ele fica lá só para a mistura (growth.final: não descongela) e nasce um hóspede
   * novo — sem herança e sem funeral (a herança agora é a mistura).
   */
  static async newcomer(idUser) {
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      if (s.status !== "dead") return fail("alive");
      await MeuMundoLifeStorage.markDeathSeen(ctx.client, ctx.row.id_character);
      const lost = Life.niveaTakes(s, ctx.now);
      await MeuMundoLifeStorage.markFrozen(ctx.client, ctx.row.id_character, ctx.now);
      const funeral = { paidBy: "nivea", coins: 0 };
      const after = { inherit: null };
      const n = Life.birth(crypto.randomInt(1, 2 ** 31 - 1), ctx.now);
      // 25/11: o herdeiro é outro — nunca com a personalidade de quem se foi
      n.soul = Soul.bornSoul(n.seed, Soul.soulOf(s).temper, ctx.now);
      // B3: o herdeiro é da mesma espécie, filho de quem morreu (linhagem do certificado).
      ctx.newRow = await MeuMundoLifeStorage.insert(ctx.client, idUser, await MeuMundoLifeStorage.nextGeneration(ctx.client, idUser), n, {
        species: ctx.row.species || null,
        sex: ctx.row.sex || null,
        lineageGen: (ctx.row.lineage_gen || 1) + 1,
        parentA: ctx.row.id_character,
        origin: "heir",
        genetics: CharacterService().geneticsOf(n, after.inherit ? { inherited: after.inherit } : {}, ctx.row.species || null),
      });
      ctx.newState = n;
      ctx.newEvents = [
        { at: ctx.now, kind: "born", data: { generation: ctx.newRow.generation, ...(after.inherit ? { inherited: after.inherit } : {}) } },
      ];
      ctx.events.push({ at: ctx.now, kind: "nivea", data: { lost } });
      return { newcomer: true, funeral, inherited: null, nivea: { keep: Life.NIVEA.KEEP, lost } };
    });
  }
}

/**
 * Admin com energia infinita, nunca exausto e fôlego sem fim (2026-10-28,
 * pedido do Alex para os testes). A suíte da vida desliga para testar a regra.
 */
MeuMundoLifeService.adminPerks = true;

/**
 * 03/12/2026 (pedido do Alex): por 3 horas os admins têm Gold e Esmeralda infinitos para testar o jogo.
 * Gasto não debita; o saldo mostrado ganha RICH. Acaba sozinho em richUntil (depois disso, nada muda).
 */
const RICH = 999999;
MeuMundoLifeService.richUntil = Date.parse("2026-12-03T07:15:00Z");
function isRichWindow(now) {
  return MeuMundoLifeService.adminPerks && now < MeuMundoLifeService.richUntil;
}
async function richAdmin(idUser) {
  if (!isRichWindow(Date.now())) return false;
  try {
    return await AuthStorage.isAdmin(pool, idUser);
  } catch {
    return false;
  }
}

/**
 * 03/12/2026: cobrar Gold (Poléns) dentro da transação da vida, de outro serviço (o Doutor vende Tickets de
 * Faísca: MeuMundoGachaService.buyTickets). Mesma `charge` do mercado: `ref` única = nunca cobra duas vezes.
 */
MeuMundoLifeService.chargeGold = (ctx, idUser, { amount, ref, what }) => charge(ctx, idUser, { currency: "polens", amount, ref, what });
/** Saldo de Gold agora (sem carteira = 0; erro = null, nunca um zero inventado). */
MeuMundoLifeService.goldNow = async (idUser) => {
  try {
    const w = await PolenStorage.getWallet(pool, idUser);
    return (w ? Number(w.balance) : 0) + ((await richAdmin(idUser)) ? RICH : 0);
  } catch (err) {
    log.warn("polens_wallet_fail", { message: err.message });
    return null;
  }
};

module.exports = MeuMundoLifeService;
