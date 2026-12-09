// src/services/MeuMundoRuneService.js — RUNAS v2 (09/12/2026, mig 484).
//
// Cada runa é uma entidade (tb_mm_rune). Engastar, tirar, subir de nível, refinar, despertar, dissolver,
// fundir e travar passam pelo MESMO recibo idempotente da Forja (MeuMundoGearService.withReceipt: chave do
// pedido, withLife = transação + lock da pessoa, dono no WHERE). A runa trava com FOR UPDATE e o pedido pode
// mandar `version` (a runa mudou noutra aba = recusa). Toda mudança grava evento em tb_mm_rune_event.
// Regra pura: src/utils/mmItems/rules/runesV2.js. O bônus entra na luta por MeuMundoGearService.equippedFull.
// As rotas antigas das runas v1 (/gear/socket, /unsocket, /rune/fuse) seguem 410.

const crypto = require("crypto");
const RV = require("../utils/mmItems/rules/runesV2");
const Items = require("../utils/mmItems");
const Gear = require("../utils/meuMundoGear");
const MeuMundoLifeService = require("./MeuMundoLifeService");
const GearService = require("./MeuMundoGearService");
const GearStore = require("../storages/MeuMundoGearStorage");
const RuneStore = require("../storages/MeuMundoRuneStorage");

const POWDER = "po_runico";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ERRORS = {
  rune: ["Runa não encontrada", 404],
  instance: ["Equipamento não encontrado", 404],
  socketindex: ["Esse engaste não existe", 400],
  socketclosed: ["Esse engaste ainda está fechado nesta peça", 409],
  affinity: ["Essa runa não combina com esse engaste", 409],
  nosocket: ["Essa runa não está engastada", 409],
  socketed: ["Tire a runa do equipamento antes", 409],
  pinned: ["Runa travada: destrave antes", 409],
  max: ["Já está no máximo", 409],
  powder: ["Falta Pó Rúnico", 409],
  donor: ["Escolha outra runa da mesma chave, de grau igual ou maior, solta e destravada", 409],
  awakengrade: ["O despertar pede runa de grau III ou maior", 409],
  awakenlevel: ["A runa ainda não tem o nível para despertar", 409],
  fusecount: ["A fusão pede exatamente 3 runas", 400],
  fusesame: ["A fusão pede 3 runas da mesma chave e do mesmo grau", 409],
  version: ["A runa mudou; confira e tente de novo", 409],
  level: ["Nível de destino inválido", 400],
  rules: ["As regras das runas mudaram: atualize a página", 410],
  op: ["Operação desconhecida", 400],
  empty: ["Nenhuma runa cabe nos engastes livres", 409],
  grant: ["Runa inválida", 400],
};
const fail = (code, extra = {}) => {
  const [error, statusCode] = ERRORS[code] || ["Não foi possível", 400];
  return { error, statusCode, code, ...extra };
};
const uuid = (v) => UUID.test(String(v || ""));
const stale = (body, r) => body.version != null && body.version !== "" && Number(body.version) !== Number(r.version);
const powderLine = (n) => ({ id: POWDER, qty: n, rarity: "rare", rank: "B" });

/** Peça + estrelas de uma cópia (estrelas = grade da arma). */
const pieceOf = (inst) => {
  const item = inst && Gear.GEAR_BY_ID.get(inst.item);
  return item ? { item, stars: Number(inst.grade) || 1 } : null;
};

/** Bônus da cópia com uma lista de runas v2 (o mesmo cálculo do cartão do equipamento). */
function bonusWith(inst, runes) {
  const p = pieceOf(inst);
  if (!p) return {};
  const WP = require("../utils/mmItems/rules/weaponProgress");
  const plus = WP.isWeapon(p.item) ? WP.plusEquiv(inst.weaponLevel) : inst.plus || 0;
  return Items.pieceBonus(p.item, plus, inst.grade || 1, { sockets: inst.sockets, awakened: inst.awakened, enchant: (inst.affixes && inst.affixes.enchant) || null, runesV2: runes });
}

/** Estado das runas da pessoa: runas, casas de cada cópia, pó e regras. */
async function runeState(c, idUser) {
  const runes = await RuneStore.list(c, idUser);
  const insts = await GearStore.instances(c, idUser);
  const by = {};
  for (const r of runes) if (r.instance) (by[r.instance] = by[r.instance] || []).push(r);
  const pieces = {};
  for (const x of insts) {
    const p = pieceOf(x);
    if (!p || !RV.layoutKind(p.item)) continue;
    const mine = by[x.id] || [];
    pieces[x.id] = { item: x.item, layout: RV.socketLayout(p.item, p.stars), runes: mine.map((r) => r.id), bonus: bonusWith(x, mine), version: x.version };
  }
  const powder = (await GearStore.lockItem(c, idUser, POWDER))?.qty || 0;
  return { rules: RV.publicRules(), runes: runes.map((r) => ({ ...r, stats: RV.runeStats(r), dissolve: RV.dissolveValue(r) })), pieces, powder };
}

/** Gasta pó (confere antes: addStack num item nunca visto criaria a linha). */
async function spend(c, idUser, n) {
  if (n <= 0) return true;
  const have = (await GearStore.lockItem(c, idUser, POWDER))?.qty || 0;
  if (have < n) return false;
  return (await GearStore.addStack(c, idUser, POWDER, -n)) != null;
}

/** Recibo + estado das runas na resposta. */
async function run(idUser, op, body, fn, match) {
  if (body.rulesVersion != null && body.rulesVersion !== RV.RULES_VERSION) return fail("rules");
  const out = await GearService.withReceipt(idUser, `rune_${op}`, body.key, async (s, ctx) => fn(ctx.client, ctx), match);
  if (out.error) return out;
  const runes = await MeuMundoLifeService.withLife(idUser, async (s, ctx) => runeState(ctx.client, idUser));
  return { ...out, runes };
}

/** Engasta `rune` na casa (`inst`, `index`); quem estava lá volta solto. Devolve null ou o erro. */
async function placeRune(c, idUser, rune, inst, index, key) {
  const p = pieceOf(inst);
  const why = RV.fits(p.item, p.stars, index, rune);
  if (why) return fail(why);
  if (rune.instance === inst.id && rune.socket === index) return null;
  const occupant = await RuneStore.lockSocket(c, idUser, inst.id, index);
  if (occupant) {
    await RuneStore.update(c, idUser, occupant.id, { instance: null });
    await RuneStore.event(c, idUser, occupant.id, "unsocket", { key, instance: inst.id, socket: index, replacedBy: rune.id });
  }
  if (rune.instance) await RuneStore.update(c, idUser, rune.id, { instance: null }); // sai da casa antiga antes (índice único)
  await RuneStore.update(c, idUser, rune.id, { instance: inst.id, socket: index });
  await RuneStore.event(c, idUser, rune.id, "socket", { key, instance: inst.id, socket: index, from: rune.instance ? { instance: rune.instance, socket: rune.socket } : null });
  return null;
}

class MeuMundoRuneService {
  /** GET /gear/runes */
  static async get(idUser) {
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      await GearService.prepare(ctx.client, idUser);
      return runeState(ctx.client, idUser);
    });
  }

  /** GET /gear/runes/:id/history — o histórico de UMA runa da pessoa. */
  static async history(idUser, id) {
    if (!uuid(id)) return fail("rune");
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const own = (await RuneStore.list(ctx.client, idUser)).find((r) => r.id === id);
      if (!own) return fail("rune");
      return { rune: own, events: await RuneStore.history(ctx.client, idUser, id) };
    });
  }

  /**
   * POST /gear/runes/preview — ANTES × DEPOIS sem gravar nada. `op`: socket (rune, instance, socket) · unsocket
   * (rune) · level (rune, to) · refine (rune) · awaken (rune). Devolve custo e o bônus da peça antes e depois.
   */
  static async preview(idUser, body = {}) {
    const op = String(body.op || "");
    if (!uuid(body.rune)) return fail("rune");
    return MeuMundoLifeService.withLife(idUser, async (s, ctx) => {
      const c = ctx.client;
      const all = await RuneStore.list(c, idUser);
      const rune = all.find((r) => r.id === body.rune);
      if (!rune) return fail("rune");
      let after = { ...rune };
      let cost = null;
      let targetId = rune.instance;
      if (op === "socket") {
        if (!uuid(body.instance)) return fail("instance");
        targetId = String(body.instance);
        const inst = (await GearStore.instances(c, idUser)).find((x) => x.id === targetId);
        if (!inst) return fail("instance");
        const p = pieceOf(inst);
        const why = RV.fits(p.item, p.stars, Number(body.socket), rune);
        if (why) return fail(why);
        after = { ...rune, instance: targetId, socket: Number(body.socket) };
      } else if (op === "unsocket") {
        if (!rune.instance) return fail("nosocket");
        after = { ...rune, instance: null, socket: null };
      } else if (op === "level") {
        cost = RV.levelCost(rune.grade, rune.level, body.to == null ? null : body.to);
        if (!cost) return fail(rune.level >= RV.DESIGN.levelMax ? "max" : "level");
        after = { ...rune, level: cost.to };
      } else if (op === "refine") {
        cost = RV.refineCost(rune.grade, rune.refine);
        if (!cost) return fail("max");
        after = { ...rune, refine: cost.to };
      } else if (op === "awaken") {
        cost = RV.awakenCost(rune);
        if (cost.error) return fail(cost.error, cost.need ? { need: cost.need } : {});
        after = { ...rune, awaken: cost.to };
      } else return fail("op");
      const insts = await GearStore.instances(c, idUser);
      const pieceAt = (id, list) => {
        const inst = id && insts.find((x) => x.id === id);
        return inst ? { instance: id, bonus: bonusWith(inst, list.filter((r) => r.instance === id && r.socket != null)) } : null;
      };
      const listAfter = all.map((r) => (r.id === rune.id ? after : (op === "socket" && r.instance === after.instance && r.socket === after.socket ? { ...r, instance: null, socket: null } : r)));
      const ids = [...new Set([rune.instance, targetId].filter(Boolean))];
      return {
        op, cost,
        rune: { before: { ...rune, stats: RV.runeStats(rune) }, after: { ...after, stats: RV.runeStats(after) } },
        pieces: ids.map((id) => ({ instance: id, before: pieceAt(id, all)?.bonus || {}, after: pieceAt(id, listAfter)?.bonus || {} })),
      };
    });
  }

  /** POST /gear/runes/socket { key, rune, instance, socket, version? } — troca: quem estava na casa volta solto. */
  static async socket(idUser, body = {}) {
    if (!uuid(body.rune)) return fail("rune");
    if (!uuid(body.instance)) return fail("instance");
    const index = Number(body.socket);
    if (!Number.isInteger(index)) return fail("socketindex");
    const id = String(body.rune), instance = String(body.instance);
    return run(idUser, "socket", body, async (c) => {
      const inst = await GearStore.lockInstance(c, idUser, instance);
      if (!inst) return fail("instance");
      const rune = await RuneStore.lock(c, idUser, id);
      if (!rune) return fail("rune");
      if (stale(body, rune)) return fail("version");
      const err = await placeRune(c, idUser, rune, inst, index, String(body.key));
      if (err) return err;
      return { result: { op: "socket", rune: id, instance, socket: index, rules: RV.RULES_VERSION } };
    }, (r) => r.rune === id && r.instance === instance && Number(r.socket) === index);
  }

  /** POST /gear/runes/unsocket { key, rune } */
  static async unsocket(idUser, body = {}) {
    if (!uuid(body.rune)) return fail("rune");
    const id = String(body.rune);
    return run(idUser, "unsocket", body, async (c) => {
      const rune = await RuneStore.lock(c, idUser, id);
      if (!rune) return fail("rune");
      if (!rune.instance) return fail("nosocket");
      if (stale(body, rune)) return fail("version");
      await RuneStore.update(c, idUser, id, { instance: null });
      await RuneStore.event(c, idUser, id, "unsocket", { key: String(body.key), instance: rune.instance, socket: rune.socket });
      return { result: { op: "unsocket", rune: id, instance: rune.instance, socket: rune.socket } };
    }, (r) => r.rune === id);
  }

  /** POST /gear/runes/autofill { key, instance } — "Engastar o melhor": enche as casas livres pela afinidade. */
  static async autofill(idUser, body = {}) {
    if (!uuid(body.instance)) return fail("instance");
    const instance = String(body.instance);
    return run(idUser, "autofill", body, async (c) => {
      const inst = await GearStore.lockInstance(c, idUser, instance);
      if (!inst) return fail("instance");
      const p = pieceOf(inst);
      const layout = RV.socketLayout(p.item, p.stars);
      if (!layout.length) return fail("socketclosed");
      const loose = (await RuneStore.list(c, idUser)).filter((r) => !r.instance).sort((a, b) => RV.mainValue(b) - RV.mainValue(a));
      const taken = new Set((await RuneStore.byInstances(c, idUser, [instance]))[instance]?.map((r) => r.socket) || []);
      const placed = [];
      // casas restritas primeiro (a livre fica para o que sobrar)
      const order = layout.filter((s) => s.open && !taken.has(s.index)).sort((a, b) => (a.affinity === "any") - (b.affinity === "any"));
      for (const casa of order) {
        const i = loose.findIndex((r) => !RV.fits(p.item, p.stars, casa.index, r));
        if (i < 0) continue;
        const [rune] = loose.splice(i, 1);
        const locked = await RuneStore.lock(c, idUser, rune.id);
        if (!locked || locked.instance) continue;
        const err = await placeRune(c, idUser, locked, inst, casa.index, String(body.key));
        if (!err) placed.push({ rune: rune.id, socket: casa.index });
      }
      if (!placed.length) return fail("empty");
      return { result: { op: "autofill", instance, placed } };
    }, (r) => r.instance === instance);
  }

  /** POST /gear/runes/level { key, rune, to? } — Pó Rúnico, custo fixo e conhecido antes. */
  static async level(idUser, body = {}) {
    if (!uuid(body.rune)) return fail("rune");
    const id = String(body.rune);
    const to = body.to == null || body.to === "" ? null : Number(body.to);
    return run(idUser, "level", body, async (c) => {
      const rune = await RuneStore.lock(c, idUser, id);
      if (!rune) return fail("rune");
      if (stale(body, rune)) return fail("version");
      const cost = RV.levelCost(rune.grade, rune.level, to);
      if (!cost) return fail(rune.level >= RV.DESIGN.levelMax ? "max" : "level");
      if (!(await spend(c, idUser, cost.powder))) return fail("powder");
      await RuneStore.update(c, idUser, id, { level: cost.to });
      await RuneStore.event(c, idUser, id, "level", { key: String(body.key), from: rune.level, to: cost.to, powder: cost.powder });
      return { result: { op: "level", rune: id, from: rune.level, to: cost.to, powder: cost.powder }, items: [powderLine(-cost.powder)] };
    }, (r) => r.rune === id && (to == null || Number(r.to) === to));
  }

  /** POST /gear/runes/refine { key, rune, donor } — sem sorte: +1 de refino, gasta pó e a runa doadora. */
  static async refine(idUser, body = {}) {
    if (!uuid(body.rune)) return fail("rune");
    if (!uuid(body.donor) || body.donor === body.rune) return fail("donor");
    const id = String(body.rune), donorId = String(body.donor);
    return run(idUser, "refine", body, async (c) => {
      const both = await RuneStore.lockMany(c, idUser, [id, donorId]);
      const rune = both.find((r) => r.id === id), donor = both.find((r) => r.id === donorId);
      if (!rune) return fail("rune");
      if (!donor || donor.key !== rune.key || donor.grade < rune.grade || donor.instance || donor.locked) return fail("donor");
      if (stale(body, rune)) return fail("version");
      const cost = RV.refineCost(rune.grade, rune.refine);
      if (!cost) return fail("max");
      if (!(await spend(c, idUser, cost.powder))) return fail("powder");
      await RuneStore.update(c, idUser, donorId, { status: "donor" });
      await RuneStore.event(c, idUser, donorId, "donor", { key: String(body.key), into: id });
      await RuneStore.update(c, idUser, id, { refine: cost.to });
      await RuneStore.event(c, idUser, id, "refine", { key: String(body.key), from: rune.refine, to: cost.to, powder: cost.powder, donor: donorId });
      return { result: { op: "refine", rune: id, donor: donorId, from: rune.refine, to: cost.to, powder: cost.powder }, items: [powderLine(-cost.powder)] };
    }, (r) => r.rune === id && r.donor === donorId);
  }

  /** POST /gear/runes/awaken { key, rune } */
  static async awaken(idUser, body = {}) {
    if (!uuid(body.rune)) return fail("rune");
    const id = String(body.rune);
    return run(idUser, "awaken", body, async (c) => {
      const rune = await RuneStore.lock(c, idUser, id);
      if (!rune) return fail("rune");
      if (stale(body, rune)) return fail("version");
      const cost = RV.awakenCost(rune);
      if (cost.error) return fail(cost.error, cost.need ? { need: cost.need } : {});
      if (!(await spend(c, idUser, cost.powder))) return fail("powder");
      await RuneStore.update(c, idUser, id, { awaken: cost.to });
      await RuneStore.event(c, idUser, id, "awaken", { key: String(body.key), to: cost.to, powder: cost.powder });
      return { result: { op: "awaken", rune: id, to: cost.to, powder: cost.powder }, items: [powderLine(-cost.powder)] };
    }, (r) => r.rune === id);
  }

  /** POST /gear/runes/dissolve { key, runes: [ids] } — vira Pó Rúnico (80% do investido + o grau; a pilha para em 9999). */
  static async dissolve(idUser, body = {}) {
    const ids = Array.isArray(body.runes) ? [...new Set(body.runes.map(String))] : [];
    if (!ids.length || ids.length > 50 || !ids.every(uuid)) return fail("rune");
    const sig = ids.slice().sort().join(",");
    return run(idUser, "dissolve", body, async (c) => {
      const rs = await RuneStore.lockMany(c, idUser, ids);
      if (rs.length !== ids.length) return fail("rune");
      if (rs.some((r) => r.instance)) return fail("socketed");
      if (rs.some((r) => r.locked)) return fail("pinned");
      let powder = 0;
      for (const r of rs) {
        const v = RV.dissolveValue(r);
        powder += v;
        await RuneStore.update(c, idUser, r.id, { status: "dissolved" });
        await RuneStore.event(c, idUser, r.id, "dissolve", { key: String(body.key), powder: v });
      }
      await GearStore.addStack(c, idUser, POWDER, powder, null, Gear.STACK_MAX);
      return { result: { op: "dissolve", runes: sig, powder }, items: [powderLine(powder)] };
    }, (r) => r.runes === sig);
  }

  /** POST /gear/runes/fuse { key, runes: [3 ids] } — 3 iguais → 1 do grau seguinte (nível 1) + pó do investido. */
  static async fuse(idUser, body = {}) {
    const ids = Array.isArray(body.runes) ? [...new Set(body.runes.map(String))] : [];
    if (ids.length !== RV.DESIGN.fuseIn || !ids.every(uuid)) return fail("fusecount");
    const sig = ids.slice().sort().join(",");
    return run(idUser, "fuse", body, async (c) => {
      const rs = await RuneStore.lockMany(c, idUser, ids);
      if (rs.length !== ids.length) return fail("rune");
      if (rs.some((r) => r.instance)) return fail("socketed");
      if (rs.some((r) => r.locked)) return fail("pinned");
      const pv = RV.fusePreview(rs);
      if (pv.error) return fail(pv.error);
      const sets = [...new Set(rs.map((r) => r.set).filter(Boolean))];
      const seed = crypto.randomInt(0, 2 ** 31 - 1);
      const born = await RuneStore.create(c, idUser, { key: pv.key, grade: pv.grade, set: sets.length === 1 ? sets[0] : rs[0].set, seed, secondary: RV.secondaryOf(pv.key, seed), origin: "fuse" });
      for (const r of rs) {
        await RuneStore.update(c, idUser, r.id, { status: "fused" });
        await RuneStore.event(c, idUser, r.id, "fuse", { key: String(body.key), into: born.id });
      }
      await RuneStore.event(c, idUser, born.id, "born", { key: String(body.key), origin: "fuse", from: ids });
      if (pv.powderBack) await GearStore.addStack(c, idUser, POWDER, pv.powderBack, null, Gear.STACK_MAX);
      return { result: { op: "fuse", runes: sig, born: born.id, grade: pv.grade, powder: pv.powderBack }, items: pv.powderBack ? [powderLine(pv.powderBack)] : [] };
    }, (r) => r.runes === sig);
  }

  /** POST /gear/runes/lock { key, rune, locked } — travada não dissolve, não funde, não vira doadora. */
  static async lock(idUser, body = {}) {
    if (!uuid(body.rune)) return fail("rune");
    const id = String(body.rune), locked = !!body.locked;
    return run(idUser, "lock", body, async (c) => {
      const rune = await RuneStore.lock(c, idUser, id);
      if (!rune) return fail("rune");
      if (rune.locked !== locked) {
        await RuneStore.update(c, idUser, id, { locked });
        await RuneStore.event(c, idUser, id, locked ? "lock" : "unlock", { key: String(body.key) });
      }
      return { result: { op: "lock", rune: id, locked } };
    }, (r) => r.rune === id && r.locked === locked);
  }
}

/**
 * Entrega uma runa nova (saque, chefe, convocação, admin) — quem chama já está no withLife com recibo.
 * `spec` = { key, grade, set?, origin }. A secundária sai de uma semente gravada.
 */
MeuMundoRuneService.grant = async (c, idUser, spec, detail = {}) => {
  const key = RV.COMBAT_KEYS.includes(spec.key) ? spec.key : null;
  const grade = Math.floor(Number(spec.grade));
  if (!key || !(grade >= 1 && grade <= RV.DESIGN.grades)) return fail("grant");
  const seed = spec.seed != null ? Math.abs(Math.floor(spec.seed)) % (2 ** 31 - 1) : crypto.randomInt(0, 2 ** 31 - 1);
  const born = await RuneStore.create(c, idUser, { key, grade, set: RV.SET_BY_ID.has(spec.set) ? spec.set : null, seed, secondary: RV.secondaryOf(key, seed), origin: spec.origin || "loot" });
  await RuneStore.event(c, idUser, born.id, "born", { origin: born.origin, ...detail });
  return born;
};

/** Ferramenta do admin: entrega runas e Pó Rúnico a si mesmo (teste do jogo fechado), com recibo. */
MeuMundoRuneService.adminGrant = async (idUser, body = {}) => {
  const list = Array.isArray(body.runes) ? body.runes.slice(0, 30) : [];
  const powder = Math.max(0, Math.min(Gear.STACK_MAX, Math.floor(Number(body.powder) || 0)));
  const out = await GearService.withReceipt(idUser, "rune_admin", body.key, async (s, ctx) => {
    const c = ctx.client;
    const born = [];
    for (const spec of list) {
      const r = await MeuMundoRuneService.grant(c, idUser, { ...spec, origin: "admin" }, { key: String(body.key) });
      if (r.error) return r;
      born.push(r.id);
    }
    if (powder) await GearStore.addStack(c, idUser, POWDER, powder, null, Gear.STACK_MAX);
    return { result: { op: "admin", born, powder }, items: powder ? [powderLine(powder)] : [] };
  });
  if (out.error) return out;
  return { ...out, runes: await MeuMundoLifeService.withLife(idUser, async (s, ctx) => runeState(ctx.client, idUser)) };
};

MeuMundoRuneService.POWDER = POWDER;
MeuMundoRuneService.ERRORS = ERRORS;
module.exports = MeuMundoRuneService;
