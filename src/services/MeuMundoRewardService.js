// src/services/MeuMundoRewardService.js — trilha E, fatia E3: PORTA ÚNICA do saque.
//
// Todo item que cai de uma atividade (luta, minijogo; depois monstro, Domínio, missão, baú) sai
// daqui: sorteia a TABELA nomeada (`Items.rollTable`, regra pura em mmItems/rules/loot.js) e
// entrega pela mochila (`MeuMundoGearService.deliver`: pilha com livro, equipamento como
// instância, excedente da pilha vira moedas). Quem chama já está dentro do `withLife` e grava o
// recibo com as linhas devolvidas — sem recibo, não entrega (regra do jogo).
"use strict";

const Items = require("../utils/mmItems");

const GearService = () => require("./MeuMundoGearService");
const EventService = () => require("./MeuMundoEventService");
const Events = require("../utils/mmItems/catalog/events");
const LootRule = require("../utils/mmItems/rules/loot");
const LootCatalog = require("../utils/mmItems/catalog/loot");

class MeuMundoRewardService {
  /**
   * Sorteia e entrega. `ctx` é o contexto do withLife (moedas do excedente); `roll` =
   * { win, activeMs, level, first }; `R` = sorteio do servidor (o teste injeta).
   * Devolve as linhas do recibo: [{ id, qty, rarity, overflowCoins }].
   */
  static async grant(c, idUser, { table, ctx, R, roll = {} }) {
    if (!Items.LOOT_TABLES[table]) throw new Error(`Tabela de saque desconhecida: ${table}`);
    const drops = Items.rollTable(table, roll, R || GearService().R);
    // E19: com um evento ligado, a atividade também paga a ficha de evento (mesma conta das fichas)
    if (Events.PAYS_EVENT(table) && (await EventService().openIds(c, ctx && ctx.now)).length) {
      const n = LootRule.qtyOf({ tokens: true }, roll, () => 0);
      if (n > 0) drops.push({ id: Events.EVENT_TOKEN, qty: n, rarity: "common" });
    }
    return drops.length ? GearService().deliver(c, idUser, drops, ctx) : [];
  }

  /**
   * E12: a PRIMEIRA vitória de uma tabela que tem `first` (mig 449). Marca e devolve true uma vez
   * por conta × tabela, dentro da transação do recibo (desfeita junto se o recibo não sair).
   */
  static async claimFirst(c, idUser, table, idFight = null) {
    const t = Items.LOOT_TABLES[table];
    if (!t || !(t.first || []).length) return false;
    const r = await c.query(
      `INSERT INTO tb_mm_loot_first (id_user, loot_table, id_fight) VALUES ($1, $2, $3) ON CONFLICT (id_user, loot_table) DO NOTHING RETURNING loot_table`,
      [idUser, table, idFight],
    );
    return r.rowCount > 0;
  }

  /**
   * G2: nível do treinador que decide o que já cai (catalog/loot.js FAMILY_START). Administrador vê tudo
   * aberto (Infinity) salvo MM_ADMIN_LOCKS=1 — a mesma passagem das travas de prédio.
   */
  static async trainerLevelFor(c, idUser) {
    return require("./MeuMundoBuildingService").trainerLevelFor(idUser, c);
  }

  /**
   * G2: a COMIDA FRACA (Carne seca / Sangue velho, na dieta de quem joga) com 50% de chance, direto na
   * geladeira (`ctx.pantry`, gravada pelo withLife). Sorteia DEPOIS do saque (os sorteios de antes não mudam).
   * Devolve a linha do recibo ({ id, qty, rarity, where: "fridge" }) ou null.
   */
  static weakFood(ctx, R) {
    if (!ctx || !ctx.pantry) return null;
    if (!(R() < LootCatalog.WEAK_FOOD_CHANCE)) return null;
    return MeuMundoRewardService.giveWeakFood(ctx, 1);
  }

  /** Põe `qty` de comida fraca na geladeira (respeita o teto da pilha). Linha do recibo ou null. */
  static giveWeakFood(ctx, qty = 1) {
    const Life = require("../utils/meuMundoLife");
    const id = Life.forDiet(LootCatalog.WEAK_FOOD_IDS[0], ctx.diet);
    const have = Number(ctx.pantry[id]) || 0;
    const n = Math.min(qty, Life.FRIDGE.MAX_STACK - have);
    if (n <= 0) return null;
    ctx.pantry[id] = have + n;
    return { id, qty: n, rarity: "common", where: "fridge" };
  }

  /**
   * G2: marca a PRIMEIRA VEZ de cada família (comida fraca, fichas, fragmentos, pós…) que a conta recebeu
   * (tb_mm_loot_family, mig 785), na transação do recibo. Devolve as famílias novas, na ordem dos itens —
   * vão no recibo (`result.firstFamilies`) e o front começa a lição de cada uma.
   */
  static async markFamilies(c, idUser, items, source = null) {
    const fams = [...new Set((items || []).map((d) => LootCatalog.familyOf(d && d.id)).filter(Boolean))];
    if (!fams.length) return [];
    const r = await c.query(
      `INSERT INTO tb_mm_loot_family (id_user, family, source) SELECT $1, unnest($2::text[]), $3
       ON CONFLICT (id_user, family) DO NOTHING RETURNING family`,
      [idUser, fams, source],
    );
    const got = new Set(r.rows.map((x) => x.family));
    return fams.filter((f) => got.has(f));
  }

  /** E12: tabela do setor do Domínio (`domain:<id>:<setor>`) ou null. */
  static domainTableOf(domain, sector) {
    return Items.domainTableId(domain, Number(sector));
  }

  /**
   * E17: tabela própria da origem da luta (ou null = a da atividade): Hall = `fight:hall` (PvP, só
   * ficha); rua = `mob:elite` quando a régua do monstro passa de 1,40 × a de quem joga, senão `mob:common`.
   */
  static fightTableOf(origin, setup = {}) {
    if (origin === "hall") return "fight:hall";
    if (origin === "mob") return MeuMundoRewardService.isElite(setup.level, setup.hero) ? "mob:elite" : "mob:common";
    return null;
  }

  /** E17: monstro de elite da rua (A15: fator ×1,40 ou ×1,60 sobre a régua de quem joga). */
  static isElite(mobLevel, heroLevel) {
    const { mobBase } = require("../utils/meuMundoFight");
    const { ELITE_FACTOR } = require("../utils/mmItems/catalog/loot");
    const ruler = (L) => mobBase(Math.max(1, Math.round(Number(L) || 1))).rate;
    return ruler(mobLevel) >= ELITE_FACTOR * ruler(heroLevel) - 1e-9;
  }

  /** Tabela da atividade (Adv.ACTIVITIES): luta = `fight:<atividade>`, minijogo = `minigame:<jogo>`. */
  static tableOf(activity) {
    return Items.ACTIVITY_TABLE[activity] || null;
  }
}

module.exports = MeuMundoRewardService;
