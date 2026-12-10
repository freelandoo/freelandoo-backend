// src/services/MeuMundoGachaService.js — CONVOCAÇÕES (gachas de fragmentos, gacha-v1, 24/11/2026).
//
// O servidor decide tudo: o cliente escolhe só o banner, 1 ou 10 giros e o alvo (quando o banner tem). O sorteio
// é `crypto.randomInt` sobre pesos inteiros (rules/gacha.js, sem viés). Débito da Faísca, fragmentos, contador de
// garantia e recibo acontecem na MESMA transação da vida (withLife → withReceipt da Forja): faltou Faísca, nada muda.
// A chave do pedido é o recibo: repetir devolve o resultado original para sempre (mesmo depois de gastar os
// fragmentos); a mesma chave com outro banner/quantidade/alvo = `key_conflict`.
// Lote de 10 = tudo ou nada (uma transação), giro a giro na ordem para a garantia.
"use strict";

const crypto = require("crypto");
const pool = require("../databases");
const Rules = require("../utils/mmItems/rules/gacha");
const Collection = require("../utils/mmItems/rules/collection");
const Gear = require("../utils/meuMundoGear");
const GearStore = require("../storages/MeuMundoGearStorage");
const GachaStore = require("../storages/MeuMundoGachaStorage");
const MeuMundoLifeService = require("./MeuMundoLifeService");
const { createLogger } = require("../utils/logger");

const log = createLogger("meuMundo.gacha");
const GearService = () => require("./MeuMundoGearService");

const ERRORS = {
  key: ["Pedido sem chave", 400],
  key_conflict: ["Essa chave já foi usada para outra ação", 409],
  banner: ["Convocação desconhecida", 400],
  times: ["Escolha 1 ou 10 giros", 400],
  target: ["Escolha um alvo válido para essa Convocação", 400],
  spark: ["Faíscas de Éter insuficientes", 402],
  // D0 (10/12/2026): o Ticket de Faísca saiu (sem sorteio pago); a rota velha responde 410
  tickets_gone: ["O Ticket de Faísca saiu do jogo: a Faísca de Éter vem só jogando", 410],
  rules: ["As Convocações mudaram: atualize a página", 410],
  dead: ["Hóspede sem vida", 409],
  notFound: ["Convocação não encontrada", 404],
  cursor: ["Página inválida", 400],
};
const fail = (code) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code };
};
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** RNG do sorteio: inteiro sem viés em [0, n). Trocável nos testes e2e. */
const ri = (n) => MeuMundoGachaService.randomInt(n);

const stateView = (banner, st) => ({
  banner,
  sinceRare: st?.sinceRare || 0,
  sinceTop: st?.sinceTop || 0,
  guaranteed: !!st?.guaranteed,
  target: st?.target ?? null,
  pulls: st?.pulls || 0,
  // quantos giros faltam para cada garantia (o próximo que força conta como 1)
  toRare: Rules.PITY.rare - (st?.sinceRare || 0),
  toTop: Rules.PITY.top - (st?.sinceTop || 0),
});

async function sparkOf(c, idUser) {
  const r = await c.query(`SELECT qty FROM tb_mm_gear WHERE id_user = $1 AND item_id = $2`, [idUser, Rules.CURRENCY]);
  return r.rows[0] ? r.rows[0].qty : 0;
}
/**
 * D0 (10/12/2026): os Tickets de Faísca guardados (o giro que se comprava com Gold) voltam a ser Gold pelo preço
 * pago — a média do que a pessoa pagou por ticket no livro do Gold (`gacha_ticket:<chave>`), até a quantidade que
 * ela comprou. Ticket sem compra registrada (janela de testes do admin, que não debita) só sai da mochila.
 * Idempotente: a pilha zera na mesma transação (linha no livro de itens) e o crédito tem ref única por conta.
 * Chamado no `prepare` da mochila (como as pilhas aposentadas do retired.js) e ao abrir as Convocações.
 */
async function refundTickets(c, idUser) {
  const row = await GearStore.lockItem(c, idUser, Rules.TICKET);
  const held = row ? row.qty : 0;
  if (held <= 0) return null;
  const r = await c.query(
    `SELECT COALESCE(SUM(-amount), 0)::bigint AS paid, COALESCE(SUM((metadata->>'qty')::int), 0)::bigint AS bought
       FROM polen_transactions
      WHERE user_id = $1 AND source = 'meu_mundo_shop' AND source_id LIKE 'gacha_ticket:%' AND amount < 0`,
    [idUser]
  );
  const paid = Number(r.rows[0].paid) || 0;
  const bought = Number(r.rows[0].bought) || 0;
  const counted = Math.min(held, bought);
  const gold = bought > 0 ? Math.floor((counted * paid) / bought) : 0;
  if ((await GearStore.addStack(c, idUser, Rules.TICKET, -held)) == null) return null;
  if (gold > 0) {
    const PolenStorage = require("../storages/PolenStorage");
    const wallet = await PolenStorage.getOrCreateWallet(c, idUser);
    await c.query(`SAVEPOINT mm_d0_ticket`);
    try {
      await PolenStorage.credit(c, {
        user_id: idUser, wallet_id: wallet.id, amount: gold, type: "refund",
        source: "meu_mundo_d0", source_id: `ticket_refund:${idUser}`,
        metadata: { item: Rules.TICKET, held, counted, paid, bought, rule: "D0" },
      });
      await c.query(`RELEASE SAVEPOINT mm_d0_ticket`);
    } catch (err) {
      await c.query(`ROLLBACK TO SAVEPOINT mm_d0_ticket`);
      if (err.code !== "23505") throw err; // já devolvido antes: só tira a pilha
      log.warn("d0_ticket_refund_repeat", { idUser });
      return { held, gold: 0 };
    }
  }
  log.info("d0_ticket_refund", { idUser, held, gold });
  return { held, gold };
}
const rarityOf = (id) => Gear.GEAR_BY_ID.get(id)?.rarity || "epic";

class MeuMundoGachaService {
  /** GET /meu-mundo/admin/gacha — regras publicadas, saldo de Faísca e os contadores da pessoa. */
  static async get(idUser) {
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      await refundTickets(c, idUser); // D0
      const states = await GachaStore.states(c, idUser);
      return {
        rules: Rules.publicRules(),
        spark: await sparkOf(c, idUser),
        states: Rules.BANNERS.map((b) => stateView(b, states[b])),
      };
    });
  }

  /**
   * POST /meu-mundo/admin/gacha/pull { banner, times: 1|10, target?, key, version? }
   * Resposta: o recibo (`receipt.result.results` = os fragmentos de cada giro, na ordem), a mochila e o contador.
   */
  static async pull(idUser, body = {}) {
    const banner = String(body.banner || "");
    if (!Rules.BANNERS.includes(banner)) return fail("banner");
    if (body.version != null && body.version !== Rules.GACHA_VERSION) return fail("rules");
    const times = body.times == null ? 1 : Number(body.times);
    if (!Rules.TIMES.includes(times)) return fail("times");
    const target = Rules.normalizeTarget(banner, body.target);
    if (target === undefined) return fail("target");
    if (!KEY.test(String(body.key || ""))) return fail("key");
    const cost = times * Rules.COST_PER_PULL;
    const match = (res) => res.banner === banner && res.times === times && (res.target ?? null) === target;

    const out = await GearService().withReceipt(idUser, "gacha_pull", body.key, async (s, ctx) => {
      const c = ctx.client;
      const st = await GachaStore.lockState(c, idUser, banner);
      // D0 (10/12): só a Faísca paga o giro (rules/gacha.js payPlan / PAY_ORDER)
      const have = {};
      for (const id of Rules.PAY_ORDER) have[id] = (await GearStore.lockItem(c, idUser, id))?.qty || 0;
      const plan = Rules.payPlan(have, cost);
      if (!plan) return fail("spark");
      for (const id of Rules.PAY_ORDER) if (plan[id] > 0 && (await GearStore.addStack(c, idUser, id, -plan[id])) == null) return fail("spark");
      const rolled = Rules.rollMany(banner, target, st, times, ri);
      // junta as linhas iguais para a mochila; o recibo guarda giro a giro
      const sum = {};
      let delivered = [];
      if (banner === "runes") {
        // F3b: cada giro nasce como runa-entidade (tb_mm_rune, origem gacha); o id entra no resultado do giro
        const Runes = require("./MeuMundoRuneService");
        for (const r of rolled.results) {
          const born = await Runes.grant(c, idUser, { key: r.key, grade: r.grade, set: r.set, origin: "gacha" }, { key: String(body.key), banner });
          if (!born || born.error) throw new Error("gacha: runa não nasceu");
          r.rune = born.id;
        }
      } else {
        for (const r of rolled.results) sum[r.item] = (sum[r.item] || 0) + r.qty;
        delivered = await GearService().deliver(c, idUser, Object.entries(sum).map(([id, qty]) => ({ id, qty })), ctx);
      }
      const lost = delivered.filter((d) => d.qty < sum[d.id]).map((d) => ({ id: d.id, lost: sum[d.id] - d.qty }));
      await GachaStore.saveState(c, idUser, banner, rolled.state, target, times);
      ctx.what = `gacha:${banner}:${times}`;
      const after = { sinceRare: rolled.state.sinceRare, sinceTop: rolled.state.sinceTop, guaranteed: rolled.state.guaranteed, target, pulls: st.pulls + times };
      return {
        result: {
          banner, times, target, version: Rules.GACHA_VERSION, cost, currency: Rules.CURRENCY, paid: plan,
          results: rolled.results,
          best: rolled.results.reduce((b, r) => (Rules.TIERS.indexOf(r.tier) > Rules.TIERS.indexOf(b.tier) ? r : b), rolled.results[0]).tier,
          before: { sinceRare: st.sinceRare, sinceTop: st.sinceTop, guaranteed: st.guaranteed },
          after,
          ...(lost.length ? { capped: lost } : {}),
        },
        deltas: {},
        items: [
          ...Rules.PAY_ORDER.filter((id) => plan[id] > 0).map((id) => ({ id, qty: -plan[id], rarity: rarityOf(id), rank: "E" })),
          ...delivered,
        ],
      };
    }, match);
    if (out && !out.error) {
      log.info("pull", { banner, times, replay: !!out.replay });
      const st = out.receipt?.result?.after;
      return { ...out, state: stateView(banner, st), spark: await MeuMundoGachaService.sparkNow(idUser) };
    }
    return out;
  }

  /**
   * POST /meu-mundo/admin/gacha/tickets — D0 (10/12/2026): a venda de Tickets de Faísca por Gold (03/12, o Doutor do
   * Laboratório) FECHOU: sem sorteio pago. A rota fica só para responder 410 a aparelho antigo; nunca cobra.
   */
  static async buyTickets() {
    return fail("tickets_gone");
  }

  /** GET /meu-mundo/admin/gacha/pull/:key — recuperar um giro (recarregou/caiu a rede). Nunca sorteia. */
  static async recover(idUser, rawKey) {
    const key = String(rawKey || "");
    if (!KEY.test(key)) return fail("key");
    const rec = await GearStore.accountReceipt(pool, idUser, "gacha_pull", key);
    if (!rec) return fail("notFound");
    return { receipt: rec, replay: true };
  }

  /** GET /meu-mundo/admin/gacha/history?before=ISO&limit=20 — só os giros da própria pessoa. */
  static async history(idUser, query = {}) {
    const limit = Math.max(1, Math.min(50, Number.parseInt(query.limit, 10) || 20));
    let before = null;
    if (query.before != null && query.before !== "") {
      const d = new Date(String(query.before));
      if (Number.isNaN(d.getTime())) return fail("cursor");
      before = d.toISOString();
    }
    const list = await GachaStore.history(pool, idUser, { before, limit });
    const items = list.map((r) => ({ key: r.actionKey, at: r.at, ...r.result }));
    return { items, next: items.length === limit ? items[items.length - 1].at : null };
  }

  /**
   * GET /meu-mundo/admin/gacha/collection — F6 (09/12/2026): a COLEÇÃO. Cada jogável com os fragmentos da
   * mochila × o que pede ("Íris 143/250, faltam 107"), quantos a pessoa já tem (vivo/cápsula) e a rota de
   * obtenção gerada do catálogo (rules/collection.js). Só leitura.
   */
  static async collection(idUser) {
    const items = Collection.catalog().map((c) => c.item);
    const have = await GearStore.qtyMap(pool, idUser, items);
    const owned = await GachaStore.ownedBySpecies(pool, idUser);
    return { version: Collection.COLLECTION_VERSION, items: Collection.collection(have, owned) };
  }

  static async sparkNow(idUser) {
    return sparkOf(pool, idUser);
  }
}

MeuMundoGachaService.randomInt = (n) => crypto.randomInt(0, n);
MeuMundoGachaService.ERRORS = ERRORS;

MeuMundoGachaService.refundTickets = refundTickets;
module.exports = MeuMundoGachaService;
