// test/unit/politicsSimRpgClose.test.js — RPG A10: fechamento da trilha A (puro).
// Invariantes de desenvolvimento, atributos, XP e guarda-roupa; anti-farming
// do XP de subida de setor (oscilar não paga de novo; teto por temporada).
const test = require("node:test");
const assert = require("node:assert/strict");
const Development = require("../../src/politics/simulator/development");
const Career = require("../../src/politics/simulator/career");
const Attributes = require("../../src/politics/simulator/attributes");
const Inv = require("../../src/politics/simulator/invariants");
const W = require("../../src/politics/simulator/wardrobe");
const M2 = require("../../src/politics/simulator/model-2027-2");

const D = M2.DEVELOPMENT;
const SNAP = { indicators: {}, pop: 50000 };
const C = M2.CAREER;

/** Qualidades mês a mês num prédio, como o commitMonth faz; devolve as entradas. */
function run(qs, qLevel = 3) {
  let e;
  const trail = [];
  const out = [];
  qs.forEach((q, month) => {
    trail.push(q);
    e = Development.stepBuilding(e, { q, trail: trail.slice(-4), qLevel, month }, D);
    out.push(e && { ...e });
  });
  return out;
}

/** XP que o serviço gravaria: candidatos do passo → teto → chave única (ON CONFLICT DO NOTHING). */
function payXp(steps, season = "2053-02") {
  const rows = [];
  const keys = new Set();
  steps.forEach(([before, after], i) => {
    const cand = Career.stepMilestones({ season, from: i + 1, to: i + 2, months: 48, devUps: Development.ups(before, after) }, C)
      .filter((m) => m.code === "setor_subiu");
    const counts = { setor_subiu: rows.filter((r) => r.season_id === season).length };
    for (const m of Career.capMilestones(cand, counts, C)) {
      if (keys.has(m.dedup_key)) continue;
      keys.add(m.dedup_key);
      rows.push({ ...m, season_id: season });
    }
  });
  return rows;
}

test("anti-farming: subir, cair por meses e subir de novo ao mesmo nível paga uma vez só", () => {
  const qs = [0.5, 0.56, 0.62, 0.55, 0.48, 0.41, 0.5, 0.6, 0.7];
  const es = run(qs);
  const levels = es.map((e) => e.level);
  // algum nível é alcançado, perdido por queda persistente e alcançado de novo
  const reached = (L) => { const a = levels.indexOf(L); const b = levels.findIndex((l, i) => i > a && l < L); return a >= 0 && b > a && levels.findIndex((l, i) => i > b && l >= L) > b; };
  assert.ok([2, 3, 4, 5].some(reached), `precisa subir, cair e voltar: ${levels}`);
  const steps = es.slice(1).map((e, i) => [{ hospital: es[i].level }, { hospital: e.level }]);
  const rows = payXp(steps);
  const lv = rows.map((r) => r.meta.level);
  assert.equal(new Set(lv).size, lv.length, "cada nível pago uma vez");
  assert.deepEqual(Inv.xp(rows.map((r) => ({ ...r, kind: "marco" })), C), []);
});

test("anti-farming: teto por temporada (cap) segura subidas de muitos prédios", () => {
  const blds = Array.from({ length: 12 }, (_, i) => `p${i}`);
  const before = Object.fromEntries(blds.map((b) => [b, 1]));
  const after = Object.fromEntries(blds.map((b) => [b, 3]));
  const rows = payXp([[before, after]]);
  assert.equal(rows.length, C.milestones.setor_subiu.cap);
  // nova temporada paga de novo (o reset do dia 1 reabre o teto), com o mesmo teto
  const next = payXp([[before, after]], "2053-03");
  assert.equal(next.length, C.milestones.setor_subiu.cap);
});

test("anti-farming: primeira semente do mês não conta como subida", () => {
  assert.deepEqual(Development.ups({}, { hospital: 4 }), []);
});

test("invariante de desenvolvimento: estado do motor passa; ponto/nível adulterado acusa", () => {
  const es = run([0.5, 0.56, 0.62, 0.7, 0.8, 0.95]);
  const state = { dev: { hospital: es.at(-1) } };
  assert.deepEqual(Inv.development(state, M2), []);
  assert.ok(es.at(-1).points <= D.maxPoints);
  const bad = { dev: { hospital: { ...es.at(-1), level: 1 }, escola: { points: 1.5, ref: 0.5, level: 1 }, posto: { points: D.maxPoints + 1, level: 5 } } };
  const codes = Inv.development(bad, M2).map((v) => v.code).sort();
  assert.deepEqual(codes, ["dev_nivel_diferente_dos_pontos", "dev_pontos_invalidos", "dev_pontos_invalidos"]);
  assert.deepEqual(Inv.development({ dev: { x: { points: 1 } } }, { }), [], "modelo sem desenvolvimento = nada a checar");
});

test("invariante de atributos: ledger válido passa; atributo, motivo, variação e mês ruins acusam", () => {
  const ok = { month: 3, attrLog: [
    { key: "popularidade", delta: 1.2, reason_key: "sim3dAttr_servicos_melhoraram", month: 2 },
    { key: "confianca", delta: -0.4, reason_key: "sim3dAttr_evento", month: 3, event_id: "9" },
  ] };
  assert.deepEqual(Inv.attributes(SNAP, ok, M2), []);
  const bad = { month: 3, attrLog: [
    { key: "carisma", delta: 1, reason_key: "sim3dAttr_evento", month: 1 },
    { key: "popularidade", delta: 0.01, reason_key: "sim3dAttr_evento", month: 1 },
    { key: "popularidade", delta: 2, reason_key: "sim3dAttr_porque_sim", month: 1 },
    { key: "popularidade", delta: 2, reason_key: "sim3dAttr_evento", month: 9 },
    { key: "popularidade", delta: Number.NaN, reason_key: "sim3dAttr_evento", month: 1 },
  ] };
  const codes = Inv.attributes(SNAP, bad, M2).map((v) => v.code).sort();
  assert.deepEqual(codes, ["atributo_desconhecido", "mes_do_motivo_invalido", "motivo_desconhecido", "variacao_invalida", "variacao_invalida"]);
  const big = { month: 99, attrLog: Array.from({ length: Attributes.LOG_MAX + 1 }, () => ok.attrLog[0]) };
  assert.ok(Inv.attributes(SNAP, big, M2).some((v) => v.code === "ledger_atributo_grande"));
});

test("invariante de XP: chave repetida, XP fora da tabela, acima do teto e subida duas vezes acusam", () => {
  const row = (code, n, extra = {}) => ({ kind: "marco", code, xp: C.milestones[code].xp, dedup_key: `${code}:${n}`, season_id: "2053-02", ...extra });
  const rows = [
    row("posse", 1), row("posse", 2),
    row("lei_aprovada", 1, { xp: 999 }),
    row("setor_subiu", 1, { meta: { building: "hospital", level: 3 } }),
    row("setor_subiu", 2, { meta: { building: "hospital", level: 3 } }),
    row("setor_subiu", 3, { meta: { building: "hospital", level: 1 } }),
    { ...row("posse", 1), season_id: "2053-03" },
  ];
  const codes = Inv.xp(rows, C).map((v) => v.code).sort();
  assert.deepEqual(codes, ["subida_invalida", "subida_paga_duas_vezes", "xp_acima_do_teto", "xp_chave_repetida", "xp_fora_da_tabela"]);
});

test("invariante do guarda-roupa: compra certa passa; preço, duplicata, classe e vestir sem possuir acusam", () => {
  const paid = W.CATALOG.find((i) => i.for_sale && i.price_cents > 0);
  const other = W.CATALOG.find((i) => i.for_sale && i.price_cents > 0 && i.slot !== paid.slot && i.slot !== "acessorio") || paid;
  const buy = (id, it, extra = {}) => ({ id, kind: "compra", class: "legitimo", cents: -it.price_cents, dedup_key: `roupa:${it.key}`, ...extra });
  const owned = W.ownedSet([paid.key]);
  const equipped = W.sanitizeEquipped({ [paid.slot]: paid.key }, owned);
  assert.deepEqual(Inv.wardrobe([buy(1, paid)], { equipped, owned }, W), []);
  const rows = [buy(1, paid), buy(2, paid), buy(3, other, { cents: -1 }), buy(4, other, { class: "irregular", dedup_key: "roupa:x_fantasma" })];
  const forged = { ...equipped, [other.slot]: other.key };
  const codes = Inv.wardrobe(rows, { equipped: forged, owned }, W).map((v) => v.code).sort();
  assert.ok(codes.includes("roupa_comprada_duas_vezes"));
  assert.ok(codes.includes("roupa_preco_errado"));
  assert.ok(codes.includes("roupa_fora_da_compra_legitima"));
  assert.ok(codes.includes("roupa_desconhecida"));
  if (other !== paid) assert.ok(codes.includes("veste_sem_possuir"));
  const empty = Object.fromEntries(W.SLOTS.map((s) => [s, null]));
  const req = W.REQUIRED_SLOTS.filter((s) => W.DEFAULT_EQUIPPED[s] && W.itemOf(W.DEFAULT_EQUIPPED[s]));
  assert.equal(Inv.wardrobe([], { equipped: empty, owned }, W).filter((v) => v.code === "slot_obrigatorio_vazio").length, req.length);
  // o saneador do serviço nunca produz violação, nem com lixo guardado
  const junk = W.sanitizeEquipped({ __proto__: { tronco: "x" }, tronco: "tronco_fantasma", calca: other.key }, W.ownedSet([]));
  assert.deepEqual(Inv.wardrobe([], { equipped: junk, owned: W.ownedSet([]) }, W), []);
});
