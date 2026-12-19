// test/unit/meuMundoDomains.test.js — lore v2 D1: a regra dos Domínios (travessia,
// travas por nível do treinador, setores em ordem, monstro e nível pelo setor) e o
// portal na praça.
const test = require("node:test");
const assert = require("node:assert/strict");
const D = require("../../src/utils/meuMundoDomains");
const C = require("../../src/utils/meuMundoCenter");
const F = require("../../src/utils/meuMundoFight");
const { resolveCircle } = require("../../src/utils/meuMundoMotion");

test("os sete Domínios na ordem da travessia, com o nível do treinador da tabela", () => {
  assert.deepEqual(D.DOMAIN_IDS, ["floresta", "canion", "gelo", "fabrica", "vulcao", "orbital", "vermelha"]);
  assert.deepEqual(D.DOMAINS.map((d) => d.need), [7, 11, 13, 17, 21, 25, 29]);
  assert.deepEqual(D.DOMAINS.map((d) => d.god), ["noctis", "zephyra", "maru", "aeryn", "kragor", "iris", "varkos"]);
  assert.equal(D.SECTORS, 10);
});

test("trava: nível do treinador no primeiro Domínio", () => {
  assert.deepEqual(D.lockOf("floresta", 6, {}), { code: "trainer", level: 7 });
  assert.equal(D.lockOf("floresta", 7, {}), null);
  assert.equal(D.lockOf("floresta", 1, {}, true), null, "admin passa direto");
});

test("trava: travessia — o próximo só abre com o setor 10 do anterior vencido", () => {
  assert.deepEqual(D.lockOf("canion", 30, { floresta: 9 }), { code: "crossing", from: "floresta" });
  assert.equal(D.lockOf("canion", 30, { floresta: 10 }), null);
  // atravessou mas não tem o nível: a travessia não basta
  assert.deepEqual(D.lockOf("canion", 10, { floresta: 10 }), { code: "trainer", level: 11 });
  // pular um Domínio não vale, mesmo com nível
  assert.deepEqual(D.lockOf("gelo", 30, { floresta: 10 }), { code: "crossing", from: "canion" });
  assert.equal(D.lockOf("gelo", 30, { floresta: 10, canion: 10 }), null);
  assert.deepEqual(D.lockOf("orbital", 30, { floresta: 10, canion: 10, gelo: 10, fabrica: 10, vulcao: 3 }), { code: "crossing", from: "vulcao" });
  assert.equal(D.lockOf("orbital", 1, {}, true), null, "admin passa direto");
  assert.deepEqual(D.lockOf("nada", 30, {}), { code: "domain" });
});

test("setores em ordem: o 1 abre com o Domínio, o N depois do N−1; vencidos ficam livres", () => {
  assert.equal(D.sectorOpen("floresta", 1, 7, {}), true);
  assert.equal(D.sectorOpen("floresta", 2, 7, {}), false);
  assert.equal(D.sectorOpen("floresta", 4, 7, { floresta: 3 }), true);
  assert.equal(D.sectorOpen("floresta", 5, 7, { floresta: 3 }), false);
  assert.equal(D.sectorOpen("floresta", 2, 7, { floresta: 3 }), true, "setor vencido segue aberto para farmar");
  assert.equal(D.sectorOpen("floresta", 1, 4, {}), false, "Domínio fechado fecha os setores");
  assert.equal(D.sectorOpen("floresta", 11, 7, { floresta: 10 }), false);
  assert.equal(D.sectorOpen("floresta", 0, 7, {}), false);
  assert.equal(D.sectorOpen("floresta", 7, 1, {}, true), true, "admin passa direto");
});

test("monstro e nível pelo setor: comuns, fortes, elite (Lobos na Floresta), guardião e o deus; nível nunca desce", () => {
  // D5: o elite do Cânion são as Harpias (a Dama das Garras); DV6–DV9: Ciborgue, Dama, Golem e Cavaleiro Dourado
  assert.deepEqual(D.DOMAIN_IDS.map((id) => D.kindOf(id, 7)), ["wolf", "garras", "ciborgue", "garras", "stone", "cavaleiro", "brute"]);
  assert.equal(D.kindOf("floresta", 1), "cavaleiro");
  assert.equal(D.kindOf("gelo", 10), "cavaleiro", "DV6: Marú luta de espada (regra do Cavaleiro + fases)");
  for (const id of D.DOMAIN_IDS) for (let s = 1; s <= 10; s++) assert.ok(F.MOB_KINDS.includes(D.kindOf(id, s)), `${id} ${s}`);
  let prev = 0;
  for (const id of D.DOMAIN_IDS) {
    for (let s = 1; s <= 10; s++) {
      const L = D.sectorLevel(id, s);
      assert.ok(Number.isInteger(L) && L >= 1, `${id} ${s}`);
      assert.ok(L >= prev || s === 1, `${id} ${s}: o nível não desce dentro do Domínio`);
      prev = L;
    }
  }
  // a travessia sobe a dificuldade: o deus do último é mais forte que o do primeiro
  assert.ok(D.sectorLevel("orbital", 10) > D.sectorLevel("floresta", 10));
  // régua do B7 (Domínios ainda sem calibração por robô): a soma dos status alcança o Poder recomendado
  for (const id of D.DOMAIN_IDS.filter((x) => !D.LEVELS_BY_DOMAIN[x])) for (let s = 1; s <= 10; s++) assert.ok(D.mobPower(D.kindOf(id, s), D.sectorLevel(id, s)) >= D.recommendedPower(id, s) - 1);
});

test("S14: Poder recomendado = o Poder do herói do dia-alvo (Floresta 870 → 8.820; Orbital até 21.690), sobe sempre", () => {
  assert.equal(D.recommendedPower("floresta", 1), 870);
  assert.equal(D.recommendedPower("floresta", 10), 8820);
  assert.equal(D.recommendedPower("orbital", 10), 21690);
  assert.equal(D.recommendedPower("floresta", 11), null);
  let prev = 0;
  for (const id of D.DOMAIN_IDS)
    for (let s = 1; s <= 10; s++) {
      const p = D.recommendedPower(id, s);
      assert.ok(p > prev, `${id} setor ${s}: ${p}`);
      prev = p;
    }
  for (const d of D.DOMAINS) assert.deepEqual([...d.power], [D.recommendedPower(d.id, 1), D.recommendedPower(d.id, 10)], d.id);
});

test("S14: os deuses são o muro de meses (Noctis 97, Zéphyra 135, Marú 192, Aeryn 221, Kragor 242, Íris 289, Varkos 366); Floresta pela tabela medida", () => {
  assert.deepEqual(D.DOMAIN_IDS.map((id) => D.sectorLevel(id, 10)), [97, 135, 192, 221, 242, 289, 366]);
  assert.deepEqual([...D.LEVELS_BY_DOMAIN.floresta], [6, 9, 15, 20, 23, 30, 44, 60, 66, 97]);
  assert.deepEqual(D.DOMAINS.map((d) => d.need), [7, 11, 13, 17, 21, 25, 29], "a trava de treinador fica");
});

test("três palcos de luta por Domínio: entrada, setores fundos, palácio", () => {
  assert.deepEqual([1, 4, 5, 8, 9, 10].map(D.stageOf), ["entrada", "entrada", "fundo", "fundo", "palacio", "palacio"]);
});

test("a tela: aberto/fechado, setores vencidos e a passagem depois do setor 10", () => {
  const v = D.view(11, { floresta: 10, canion: 2 });
  const fl = v.find((d) => d.id === "floresta");
  const ca = v.find((d) => d.id === "canion");
  const ge = v.find((d) => d.id === "gelo");
  assert.equal(fl.open, true);
  assert.equal(fl.crossed, true);
  assert.deepEqual(fl.passage, { to: "canion", open: true });
  assert.equal(ca.open, true);
  assert.equal(ca.passage, null);
  assert.deepEqual(ca.sectors.map((s) => s.open), [true, true, true, false, false, false, false, false, false, false]);
  assert.deepEqual(ca.sectors.map((s) => s.cleared).filter(Boolean).length, 2);
  assert.equal(ge.open, false);
  assert.deepEqual(ge.lock, { code: "crossing", from: "canion" });
  // a passagem existe mas o próximo pede nível
  assert.deepEqual(D.view(8, { floresta: 10 })[0].passage, { to: "canion", open: false });
  assert.equal(D.view(30, {}).at(-1).passage, null, "o último não tem passagem");
});

test("portões dos Domínios no muro: um por Domínio, na ordem da travessia, pilares com colisão e vão livre", () => {
  const G = C.DOMAIN_GATES;
  assert.deepEqual(G.map((g) => g.domain), D.DOMAIN_IDS, "um portão por Domínio, na ordem da travessia");
  assert.deepEqual(G.map((g) => g.order), D.DOMAIN_IDS.map((_, i) => i + 1));
  assert.equal(new Set(G.map((g) => g.id)).size, G.length);
  for (const g of G) {
    // encostado no muro (a menos de 2 m da linha da cerca), longe da praça
    assert.ok(Math.max(Math.abs(g.x), Math.abs(g.z)) > C.DIMS.bound - 2, `${g.id} no muro`);
    const pillars = C.OBSTACLES.filter((b) => Math.abs(Math.hypot(b.x - g.x, b.z - g.z) - g.span) < 1e-6 && b.h === g.h);
    assert.equal(pillars.length, 2, `${g.id}: dois pilares`);
    assert.ok(C.isSafeSpot(g.x, g.z, resolveCircle, 0.35), `${g.id}: o vão é andável`);
    assert.ok(C.VISIT_POINTS.some((v) => v.id === "portal_dominios" && v.x === g.x && v.z === g.z), `${g.id}: conta como visita ao portal`);
  }
  const pay = C.buildCenterPayload();
  assert.deepEqual(pay.domainGates, G);
  assert.equal(pay.domainPortal, undefined, "o portal único da praça saiu");
  assert.ok(C.CENTER_VERSION >= 25);
});

// ── D2: a Floresta da Lua pela lore ─────────────────────────────────────────
test("D2: a Floresta pela lore — Mariposas, Cervo, Coruja, Sonâmbulos, Lobos (elite), Selene (guardiã), Noctis (deus)", () => {
  assert.deepEqual(
    Array.from({ length: 10 }, (_, k) => D.foeOf("floresta", k + 1).id),
    ["mariposa", "mariposa", "cervo", "coruja", "sonambulo", "sonambulo", "lobo", "lobo", "selene", "noctis"]
  );
  // a regra é de um tipo que já existe (sem tipo novo, sem RULES_VERSION)
  for (let s = 1; s <= 10; s++) assert.ok(F.MOB_KINDS.includes(D.kindOf("floresta", s)), `setor ${s}`);
  assert.deepEqual([7, 8].map((s) => D.kindOf("floresta", s)), ["wolf", "wolf"], "Lobos de Ferrugem = o elite que já existe");
  // os corpos que desenham são skins do jogo, com ficha na luta
  for (let s = 1; s <= 10; s++) {
    const f = D.foeOf("floresta", s);
    if (f.body) assert.ok(F.BODY_SHEETS[f.body], `setor ${s}: corpo ${f.body}`);
  }
  assert.deepEqual(D.foeOf("floresta", 10), { id: "noctis", body: "noctis", rig: true, art: true });
  assert.equal(D.kindOf("floresta", 10), "ciborgue", "Noctis atira (regra do Alex): arma de fogo do Ciborgue até a D4");
  assert.equal(D.foeOf("floresta", 9).body, "vampira_adulta");
  assert.equal(D.foeOf("floresta", 9).art, false, "Selene de Sombra: arte do Alex pendente");
  assert.equal(D.foeOf("gelo", 1).id, "peixe", "DV6: o Mar de Gelo pela lore");
});

test("D2: níveis da Floresta calibrados com robô (sobem, nunca descem; o deus no topo)", () => {
  const L = Array.from({ length: 10 }, (_, k) => D.sectorLevel("floresta", k + 1));
  assert.deepEqual(L, [...D.LEVELS_BY_DOMAIN.floresta]);
  for (let s = 1; s < 10; s++) assert.ok(L[s] >= L[s - 1], `setor ${s + 1}`);
  assert.ok(L[0] >= 2, "a régua do B7 deixava tudo no nv. 1 (o robô vencia 100%)");
  assert.equal(Math.max(...L), L[9], "o deus é o mais forte");
  assert.equal(D.view(7, {})[0].sectors[9].level, L[9], "a tela mostra o nível calibrado");
});

test("S14: robô com o herói do dia-alvo vence quase sempre o setor 1 e cerca de metade contra Noctis", () => {
  const W = require("../../scripts/mm-boss-wall");
  const at = (s) => W.sectorWinRate("floresta", s, 48); // 25/11: 24 lutas oscilavam ±4 pontos
  const first = at(1);
  const last = at(10);
  assert.ok(first >= 0.8, `setor 1: ${first}`);
  assert.ok(last <= 0.6, `setor 10: ${last}`);
  assert.ok(first > last);
});

test("D2: Pedraverde é um lugar da cena da Floresta (ao lado do setor 6), mandado pela tela", () => {
  const fl = D.view(7, {})[0];
  assert.deepEqual(fl.places, [{ id: "pedraverde", sector: 6, spots: ["golem"] }]);
  assert.deepEqual(D.view(30, {}, true)[1].places, [], "o Cânion não tem lugar ao lado do caminho");
  assert.equal(fl.sectors[5].foe.id, "sonambulo");
});

test("administrador vê a passagem para o próximo Domínio sem ter atravessado (para conferir as cenas)", () => {
  const D = require("../../src/utils/meuMundoDomains");
  const comum = D.view(1, {}, false);
  assert.equal(comum[0].passage, null, "jogador comum: só depois do setor 10");
  const adm = D.view(1, {}, true);
  for (let i = 0; i < adm.length - 1; i++) {
    assert.deepEqual(adm[i].passage, { to: adm[i + 1].id, open: true }, adm[i].id);
    assert.ok(adm[i].open && adm[i].sectors.every((s) => s.open) && adm[i].scenes.every((c) => c.open && (!c.passage || c.passage.open)), adm[i].id);
  }
});
