// test/unit/meuMundoDominioSaque.test.js — trilha E, fatia E12: o Domínio como masmorra.
// As 60 tabelas `domain:<id>:<setor>` seguem as contas do GDD (tabela L) e o "onde conseguir"
// dos itens que passaram a cair sai das tabelas, sem origem declarada.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Items = require("../../src/utils/mmItems");
const Loot = require("../../src/utils/mmItems/catalog/loot");
const D = require("../../src/utils/meuMundoDomains");
const Gear = require("../../src/utils/meuMundoGear");

const DOMAINS = ["floresta", "canion", "gelo", "fabrica", "vulcao", "orbital"];
const seeded = (seed) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

test("E12: 10 setores por Domínio, todos com itens que existem", () => {
  for (const d of DOMAINS) {
    for (let s = 1; s <= 10; s++) {
      const id = `domain:${d}:${s}`;
      const t = Items.LOOT_TABLES[id];
      assert.ok(t, id);
      assert.equal(Items.domainTableId(d, s), id);
      for (const e of [...t.sure, ...t.chance, ...(t.first || [])]) assert.ok(Items.GEAR_BY_ID.has(e.id), `${id}: ${e.id}`);
    }
    assert.equal(Items.domainTableId(d, 11), null);
  }
  assert.equal(Items.domainTableId("nada", 1), null);
});

test("E12 + weapon-v1: comum 1 + ⌊s/3⌋, raro 5% + 3%·s, pó da faixa do Domínio, fragmento de classe do 7 ao 10", () => {
  const WP = require("../../src/utils/mmItems/rules/weaponProgress");
  for (const d of DOMAINS) {
    const { common, rare } = Loot.DOMAIN_MATS[d];
    // 24/11/2026 (tudo por fragmento): no lugar do material, o fragmento do preparo (comum) e o do amuleto (raro)
    assert.equal(Items.GEAR_BY_ID.get(common).category, "fragment", common);
    assert.equal(rare, `frag_amuleto_${d}`, rare);
    for (let s = 1; s <= 10; s++) {
      const e = Items.lootExpectation(`domain:${d}:${s}`, { win: true });
      assert.deepEqual(e[common], { expected: 1 + Math.floor(s / 3), min: 1 + Math.floor(s / 3), max: 1 + Math.floor(s / 3) }, `${d} ${s}`);
      // o fragmento do amuleto já era garantido nos setores 3 (1) e 7 (1 a 2): soma ao sorteio do raro
      const sure = s === 3 ? 1 : s === 7 ? 1.5 : 0;
      if (s < 10) assert.equal(Math.round(e[rare].expected * 1000) / 1000, Math.round((0.05 + 0.03 * s + sure) * 1000) / 1000, `${d} ${s} raro`);
      else assert.equal(e[rare].min, 1, `${d} chefão: raro garantido`);
      // weapon-v2: o pó do Domínio é garantido (Floresta D … Vermelha SSR); nada da forja antiga cai mais
      const i = Loot.DOMAIN_ORDER.indexOf(d);
      assert.ok(e[WP.POWDER_IDS[1 + i]].min >= 1, `${d} ${s} pó`);
      for (const old of ["pedra_aprimoramento", "lingote_refinado", "catalisador_refino", "selo_dominio", "essencia_primordial"]) assert.equal(e[old], undefined, `${d} ${s} ${old}`);
      const fragLow = WP.fragmentOf(Loot.DOMAIN_FRAG[d][0]);
      assert.equal(!!e[fragLow], s >= 7 && s < 10, `${d} ${s} fragmento de classe`);
    }
    // chefão: 3 a 5 fragmentos da classe de cima do Domínio; na primeira, +10
    const fragHigh = WP.fragmentOf(Loot.DOMAIN_FRAG[d][1]);
    const boss = Items.lootExpectation(`domain:${d}:10`, { win: true });
    assert.deepEqual([boss[fragHigh].min, boss[fragHigh].max], [3, 5]);
    const first = Items.lootExpectation(`domain:${d}:10`, { win: true, first: true });
    assert.deepEqual([first[fragHigh].min, first[fragHigh].max], [13, 15]);
    // S14 (A1 respondida pelo Alex em 2026-11-12): fragmento do deus só no setor 10 — 1 por vitória, +5 na primeira; 250 completam (02/12/2026)
    const god = Items.GEAR_BY_ID.get(`frag_deus_${D.BOSS_BY_DOMAIN[d]}`);
    assert.ok(god && god.fragment.need === 250 && god.fragment.character === D.BOSS_BY_DOMAIN[d], d);
    for (let s = 1; s <= 10; s++) {
      const t = Items.LOOT_TABLES[`domain:${d}:${s}`];
      for (const x of [...t.sure, ...t.chance, ...(t.first || [])]) if (x.id.startsWith("frag_deus")) assert.equal(s, 10, x.id);
    }
    assert.deepEqual(boss[god.id], { expected: 1, min: 1, max: 1 });
    assert.equal(first[god.id].min, 6);
    // S14: fragmento de acessório no setor 3 (×1) e no 7 (×1–2), garantido na vitória; 40 fazem o amuleto épico
    const acc = `frag_amuleto_${d}`;
    // 24/11/2026: + 1 com a chance do raro (o lugar do material raro do Domínio)
    assert.deepEqual(Items.lootExpectation(`domain:${d}:3`, { win: true })[acc], { expected: 1.14, min: 1, max: 2 });
    assert.deepEqual([Items.lootExpectation(`domain:${d}:7`, { win: true })[acc].min, Items.lootExpectation(`domain:${d}:7`, { win: true })[acc].max], [1, 3]);
    assert.equal(Items.lootExpectation(`domain:${d}:3`, { win: false })[acc], undefined, "derrota não paga");
    const amu = Items.GEAR_BY_ID.get(`amuleto_${d}`);
    assert.ok(amu && amu.slot === "amulet" && amu.rarity === "epic" && amu.keys.length === 2, d);
    assert.equal(Items.GEAR_BY_ID.get(acc).fragment.need, 40);
    // S14: guardião do setor 9 dá 1 fragmento de personagem por vitória (200 despertam o personagem no Laboratório, 02/12/2026)
    const g9 = Object.keys(Items.lootExpectation(`domain:${d}:9`, { win: true })).filter((k) => k.startsWith("frag_personagem_"));
    assert.equal(g9.length, 1, d);
    assert.equal(Items.lootExpectation(`domain:${d}:9`, { win: true })[g9[0]].min, 1);
  }
  // S14: elite que é personagem jogável — 25% por vitória nos setores 7 e 8
  for (const [d, id] of [["gelo", "ciborgue"], ["fabrica", "garras"], ["vulcao", "golem"], ["orbital", "cavaleiro"]])
    for (const s of [7, 8]) {
      const e = Items.lootExpectation(`domain:${d}:${s}`, { win: true })[`frag_personagem_${id}`];
      assert.ok(e && e.expected === 0.25 && e.min === 0 && e.max === 1, `${d} ${s}`);
    }
  assert.ok(Items.lootExpectation("domain:vulcao:9", { win: true }).frag_personagem_brutamontes.min === 1, "Brutamontes é o guardião do Vulcão");
  // 02/12/2026: a Cápsula saiu do jogo — sem receita; o fragmento aponta a espécie e pede 200 (personagem)
  for (const id of ["embriao_selene", "embriao_noctis"]) {
    assert.ok(Items.GEAR_BY_ID.get(id).retired, id);
    assert.ok(!Gear.RECIPES.some((r) => r.out === id), id);
  }
  assert.equal(Items.GEAR_BY_ID.get("frag_personagem_selene").fragment.need, 200);
  assert.equal(Items.GEAR_BY_ID.get("frag_personagem_selene").fragment.character, "selene");
  // weapon-v1: projeto de conjunto saiu (a primeira vitória do 7 dá 10 fragmentos de classe)
  for (const set of Items.LINES.FRAGMENT_SETS) assert.equal(Items.lootExpectation(`domain:${set.domain}:7`, { win: true, first: true })[`projeto_${set.id}`], undefined);
});

test("E12: o Domínio paga por vitória — a derrota não sorteia nada da tabela do setor", () => {
  for (const d of DOMAINS) for (let s = 1; s <= 10; s++) {
    const R = seeded(s * 31 + d.length);
    for (let i = 0; i < 50; i++) assert.deepEqual(Items.rollTable(`domain:${d}:${s}`, { win: false, activeMs: 600000 }, R), [], `${d} ${s}`);
  }
});

test("E12: a primeira vitória só paga com `first`; sem ela nunca sai receita nem projeto", () => {
  const R = seeded(7);
  for (let i = 0; i < 300; i++) {
    const ids = Items.rollTable("domain:floresta:10", { win: true }, R).map((x) => x.id);
    assert.ok(!ids.some((id) => id.startsWith("receita_") || id.startsWith("projeto_")));
    assert.ok(ids.includes("po_ref_b") && ids.includes("frag_classe_b") && ids.includes("frag_amuleto_floresta"));
    assert.ok(R && Items.rollTable("domain:floresta:10", { win: true }, R).find((x) => x.id === "frag_classe_b").qty <= 5);
  }
  const firstIds = Items.rollTable("domain:floresta:10", { win: true, first: true }, R);
  assert.ok(firstIds.find((x) => x.id === "frag_classe_b").qty >= 13);
});

test("tudo por fragmento (24/11): a Vigília sai dos fragmentos das peças nos setores 7 a 9 da Floresta", () => {
  // 50 fragmentos por peça (classe B); com 30% de 1 a 2 por vitória, cada peça sai em ~111 vitórias no pior caso médio
  for (let s = 7; s <= 9; s++) {
    const e = Items.lootExpectation(`domain:floresta:${s}`, { win: true });
    for (const p of ["elmo", "peitoral", "luvas", "botas"]) assert.ok(e[`frag_vigilia_${p}`].expected > 0, `setor ${s} ${p}`);
  }
  assert.equal(Items.lootExpectation("domain:floresta:10", { win: true }).frag_vigilia_elmo, undefined);
});

test("E12: itens que passaram a cair perderam a origem declarada e mostram a tabela", () => {
  const caem = new Set();
  for (const [id, t] of Object.entries(Items.LOOT_TABLES)) if (t.domain) for (const e of [...t.sure, ...t.chance, ...(t.first || [])]) caem.add(e.id);
  for (const id of caem) {
    const g = Items.GEAR_BY_ID.get(id);
    assert.ok(!Array.isArray(g.source), `${id} ainda declara source`);
    const src = Items.sourcesOf(g);
    assert.ok(src.some((x) => /Domínio/.test(x)), `${id}: ${JSON.stringify(src)}`);
  }
  // weapon-v1: o que era da forja antiga ficou sem origem (aposentado; vira pó/fragmento na mochila)
  for (const id of ["minerio_ferro", "brasa_solar", "frag_primeira_chama", "receita_lamina_correntes", "pedra_aprimoramento"]) {
    assert.ok(Items.GEAR_BY_ID.get(id).retired, id);
    assert.deepEqual(Items.sourcesOf(Items.GEAR_BY_ID.get(id)), [], id);
  }
  // agrupado: o Pó D não vira 70 linhas
  assert.ok(Items.sourcesOf(Items.GEAR_BY_ID.get("po_ref_d")).filter((x) => /Domínio/.test(x)).length <= 4);
  assert.deepEqual(Items.sourcesOf(Items.GEAR_BY_ID.get("frag_colirio_mira")), ["Domínio Floresta da Lua: garantido em todo setor (1 a 4 por vitória)."]);
  assert.deepEqual(Items.sourcesOf(Items.GEAR_BY_ID.get("po_de_lua")), []); // 24/11: saiu (tudo por fragmento)
});
