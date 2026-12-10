// test/unit/meuMundoCharacters.test.js — MEU MUNDO 3D B3 (2026-11-08): personagens no
// lugar das skins. A regra mora no front (features/meu-mundo/characters/rules.ts) e o back
// roda a cópia GERADA (src/utils/meuMundoCharacters.js, scripts/build-characters-sim.js).
//
// Aqui: a cópia em dia e o ESPELHO front × back; o crescimento (1,00 m → jovem em 30 dias
// de vida ativa → altura final da espécie em mais 30); a cápsula (congelar/descongelar não
// envelhece nem perde atributo, e a morte por velhice conta só a vida ativa); a fusão (20%
// do maior pico, espécie entre as dos pais, semente sem ordem); e a conversão das skins.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const C = require("../../src/utils/meuMundoCharacters");
const L = require("../../src/utils/meuMundoLife");
const { characterBody } = require("../../src/utils/meuMundoSpecies");

process.removeAllListeners("warning");
const gen = require("../../scripts/build-characters-sim");
const FRONT_RULES = path.join(path.dirname(gen.OUT), "..", "..", "..", "freelandoo frontend", "freelandoo-website-main", "features", "meu-mundo", "characters", "rules.ts");
const FRONT = process.env.MM_FRONT ? path.join(process.env.MM_FRONT, "features/meu-mundo/characters/rules.ts") : FRONT_RULES;
const DAY = 86400000;

test("personagens — a cópia do back está em dia com o front", (t) => {
  if (!fs.existsSync(FRONT)) return t.skip("front fora do lugar");
  const cur = fs.readFileSync(gen.OUT, "utf8").replace(/\r\n/g, "\n");
  assert.equal(cur, gen.build().replace(/\r\n/g, "\n"), "rode node scripts/build-characters-sim.js");
});

test("personagens — ESPELHO: o TS do front e o back dão o mesmo resultado", async (t) => {
  if (!fs.existsSync(FRONT)) return t.skip("front fora do lugar");
  const F = await import(pathToFileURL(FRONT).href);
  const t0 = Date.UTC(2026, 10, 8);
  for (const sp of C.SPECIES_IDS) {
    for (const sex of ["m", "f", null]) {
      for (const stage of ["young", "adult", null]) assert.equal(C.speciesBody(sp, sex, stage), F.speciesBody(sp, sex, stage));
      for (const days of [0, 7, 15, 30, 45]) {
        const g = { stage: "young", from: t0 }
        assert.equal(C.speciesHeight(sp, sex, g, t0 + days * DAY), F.speciesHeight(sp, sex, g, t0 + days * DAY));
        const a = { stage: "adult", from: t0, at: t0 + 40 * DAY }
        assert.equal(C.speciesHeight(sp, sex, a, t0 + (40 + days) * DAY), F.speciesHeight(sp, sex, a, t0 + (40 + days) * DAY));
      }
    }
  }
  for (const [a, b] of [[1, 2], [99, 7], [2147483646, 123456]]) {
    assert.equal(C.fusionSeed(a, b), F.fusionSeed(a, b));
    const p = { discipline: 0.2, anxiety: 0.9 };
    assert.deepEqual(C.fusionPersonality(p, null, C.fusionSeed(a, b)), F.fusionPersonality(p, null, F.fusionSeed(a, b)));
    assert.equal(C.fusionTemper("psicopata", "covarde", a), F.fusionTemper("psicopata", "covarde", a));
  }
  assert.deepEqual(C.LEGACY_SPECIES, F.LEGACY_SPECIES);
  // classe do personagem (10/12/2026)
  for (const seed of [1, 7, 99, 123456, 2147483646]) {
    for (const sp of ["raposa", "aurion", "ciborgue"]) {
      assert.equal(C.birthRank(seed, sp), F.birthRank(seed, sp));
      assert.equal(C.legacyRank(seed, sp), F.legacyRank(seed, sp));
    }
    for (const r of C.CHAR_RANKS) {
      assert.equal(C.rankVigor(seed, r), F.rankVigor(seed, r));
      assert.deepEqual(C.mixRank(r, "C", seed % 2 === 0, seed), F.mixRank(r, "C", seed % 2 === 0, seed));
      const st = { strength: 33.33, intelligence: 12, dexterity: 7.5, speed: 20, accuracy: 9, hp: 100 };
      assert.deepEqual(C.rankedStats(st, r), F.rankedStats(st, r));
    }
  }
});

test("crescer: 1,00 m ao nascer → jovem em 30 dias ativos → altura final em mais 30", () => {
  const t0 = Date.UTC(2026, 10, 8);
  const young = { stage: "young", from: t0 };
  assert.equal(C.speciesHeight("raposa", "m", young, t0), 1.0);
  assert.equal(C.speciesHeight("raposa", "m", young, t0 + 15 * DAY), 1.35);
  assert.equal(C.speciesHeight("raposa", "m", young, t0 + 30 * DAY), 1.7);
  assert.equal(C.speciesHeight("raposa", "f", young, t0 + 90 * DAY), 1.65, "jovem fica na altura de jovem até virar adulto");
  const adult = { stage: "adult", from: t0, at: t0 + 40 * DAY };
  assert.equal(C.speciesHeight("vampiro", "m", adult, t0 + 40 * DAY), 1.7);
  assert.equal(C.speciesHeight("vampiro", "m", adult, t0 + 70 * DAY), 2.4);
  assert.equal(C.speciesHeight("aurion", null, adult, t0 + 200 * DAY), 3.2);
  assert.equal(C.speciesHeight("golem", null, adult, t0 + 200 * DAY), 4.0);
  assert.equal(C.speciesHeight("brutamontes", null, adult, t0 + 200 * DAY), 4.0);
  assert.equal(C.speciesHeight(null, null, adult, t0), 1.8, "sem espécie: a altura dos avatares do bairro");
});

test("deuses nascem com 1,40 m (25/11) e nunca ficam abaixo da conta antiga", () => {
  const t0 = Date.UTC(2026, 10, 8);
  const young = { stage: "young", from: t0 };
  assert.equal(C.birthHeight("varkos"), 1.4);
  assert.equal(C.birthHeight("aurion"), 1.4);
  assert.equal(C.birthHeight("raposa"), 1.0);
  assert.equal(C.birthHeight("golem"), 1.0, "especial segue com 1,00 m");
  assert.equal(C.birthHeight(null), 1.0);
  assert.equal(C.speciesHeight("varkos", "m", young, t0), 1.4);
  assert.equal(C.speciesHeight("varkos", "m", young, t0 + 30 * DAY), 2.27);
  for (const d of [0, 1, 5, 15, 29]) {
    const old = Math.round((1 + (2.27 - 1) * (d / 30)) * 100) / 100;
    assert.ok(C.speciesHeight("varkos", "m", young, t0 + d * DAY) >= old);
  }
});

test("corpo: espécie do personagem > classe do jogador > condição física", () => {
  // 25/11: todos ficam adultos — o deus jovem tem corpo próprio até a virada
  assert.equal(characterBody({ species: "aurion", clan: "raposa" }), "aurion_jovem");
  assert.equal(characterBody({ species: "aurion", stage: "adult", clan: "raposa" }), "aurion");
  assert.equal(characterBody({ species: "garras", stage: "young" }), "garras_jovem");
  assert.equal(characterBody({ species: "cavaleiro", stage: "young" }), "cavaleiro");
  assert.equal(C.adultBody("varkos_jovem"), "varkos");
  for (const s of C.YOUNG_SPECIES) assert.ok(require("../../src/storages/MeuMundoStorage").BODIES.includes(s + C.YOUNG_SUFFIX), s);
  assert.equal(characterBody({ species: "vampiro", sex: "f", stage: "adult", clan: "raposa" }), "vampira_adulta");
  assert.equal(characterBody({ species: null, clan: "raposa", clanSex: "f", stage: "young" }), "raposa_f");
  // sem espécie nem classe (ninguém entra assim): Sergio — o personagem padrão saiu (2026-11-14)
  assert.equal(characterBody({}), "sergio");
  // espécie de sexo fixo manda no sexo
  assert.equal(C.speciesSex("zephyra", "m"), "f");
});

test("cápsula: congelado não envelhece, não perde atributo nem sente fome", () => {
  const t0 = Date.UTC(2026, 10, 8, 12);
  const s = L.birth(7, t0);
  L.simulate(s, t0 + 3 * DAY, { coins: 0 }, {});
  s.strength = 300;
  s.peaks.strength = 300;
  const before = { strength: s.strength, satiety: s.satiety, wear: s.wearDays, from: s.growth?.from };
  const t1 = s.simAt;
  L.freeze(s, t1);
  // 60 dias guardado
  const t2 = t1 + 60 * DAY;
  const shift = L.thaw(s, t2);
  assert.equal(shift, 60 * DAY);
  assert.equal(s.simAt, t2);
  assert.equal(s.strength, before.strength, "não perde atributo na cápsula");
  assert.equal(s.satiety, before.satiety, "não tem fome na cápsula");
  assert.equal(s.wearDays, before.wear, "a idade (vida ativa) não anda na cápsula");
  if (before.from) assert.equal(s.growth.from, before.from + 60 * DAY, "o nascimento anda junto: a idade ativa fica igual");
  assert.equal(C.activeDays(s.growth, t2), C.activeDays({ ...s.growth, from: before.from }, t1));
});

test("cápsula: a morte por velhice conta só a vida ativa", () => {
  const t0 = Date.UTC(2026, 10, 8, 12);
  const s = L.birth(11, t0);
  L.simulate(s, t0 + 2 * DAY, { coins: 0 }, {});
  const wear = s.wearDays;
  L.freeze(s, s.simAt);
  L.thaw(s, s.simAt + 2000 * DAY); // guardado por mais que uma vida inteira
  assert.equal(s.wearDays, wear);
  assert.equal(s.status, "alive");
});

test("fusão: 20% do MAIOR pico dos pais, por atributo", () => {
  const a = { strength: 800, intelligence: 100, dexterity: 0, speed: 333, accuracy: 50 };
  const b = { strength: 200, intelligence: 900, dexterity: 40, speed: 333, accuracy: 0 };
  assert.deepEqual(C.fusionInherit(a, b), { strength: 160, intelligence: 180, dexterity: 8, speed: 66.6, accuracy: 10 });
  assert.deepEqual(C.fusionInherit(null, null), { strength: 0, intelligence: 0, dexterity: 0, speed: 0, accuracy: 0 });
});

test("fusão: espécie entre as dos pais (sem sorteio), semente sem ordem, temperamento de um dos pais", () => {
  assert.deepEqual(C.fusionSpecies("aurion", "raposa"), ["aurion", "raposa"]);
  assert.deepEqual(C.fusionSpecies("raposa", "raposa"), ["raposa"]);
  assert.deepEqual(C.fusionSpecies("lobo", null), []);
  assert.equal(C.fusionSeed(5, 9), C.fusionSeed(9, 5));
  const sd = C.fusionSeed(5, 9);
  assert.ok(sd >= 1 && sd < 2147483647);
  assert.ok(["psicopata", "covarde"].includes(C.fusionTemper("psicopata", "covarde", sd)));
  assert.equal(C.fusionTemper(null, null, sd), null);
  const p = C.fusionPersonality({ discipline: 0 }, { discipline: 1 }, sd);
  assert.ok(p.discipline >= 0.4 && p.discipline <= 0.6, "média dos pais ± 0,1");
});

test("skins → espécies: toda skin vendida vira uma espécie conhecida; a feminina fica de fora", () => {
  for (const [skin, v] of Object.entries(C.LEGACY_SPECIES)) {
    assert.ok(C.speciesById(v.species), `${skin} → ${v.species}`);
    assert.ok(v.sex === "m" || v.sex === "f");
  }
  assert.equal(C.LEGACY_SPECIES.feminina, undefined);
  assert.equal(C.LEGACY_SPECIES["vampira-adulta"].species, "vampiro");
  assert.equal(C.LEGACY_SPECIES["vampira-adulta"].sex, "f");
  assert.equal(C.CAPSULE.SLOTS, 5);
  assert.equal(C.serialText(123), "MM-000123");
});

test("mig 340: a tabela skin → espécie do SQL é a mesma de LEGACY_SPECIES", () => {
  const sql = fs.readFileSync(path.join(__dirname, "../../src/databases/migrations/340_meu_mundo_personagens.sql"), "utf8");
  const block = sql.slice(sql.indexOf("JOIN (VALUES"), sql.indexOf(") AS m(skin, species, sex)"));
  const rows = [...block.matchAll(/\('([a-z0-9-]+)', '([a-z0-9_]+)', '([mf])'\)/g)].map((m) => [m[1], { species: m[2], sex: m[3] }]);
  assert.deepEqual(Object.fromEntries(rows), { ...C.LEGACY_SPECIES });
});

test("mistura do laboratório (09/11; % pela qualidade em 03/12/2026): resultado fixo, a espécie é escolhida", () => {
  assert.deepEqual(C.mixInherit({ strength: 500, speed: 50, intelligence: 0 }, { strength: 100, speed: 80 }, 0.2), { strength: 100, intelligence: 0, dexterity: 0, speed: 16, accuracy: 0 });
  assert.deepEqual(C.mixInherit(null, null, 0.3), { strength: 0, intelligence: 0, dexterity: 0, speed: 0, accuracy: 0 });
  assert.deepEqual(C.mixSpecies("aurion", "raposa"), ["aurion", "raposa"]);
  assert.deepEqual(C.mixSpecies("raposa", "raposa"), ["raposa"]);
  assert.equal(C.mixCount(0, 0), 1);
  assert.equal(C.mixCount(2, 1), 3);
  // 02/12/2026: genética, embrião e acelerador saíram do jogo; os fragmentos despertam (especial 200, deus 250)
  for (const k of ["genePrice", "MIX", "LAB", "embryoPrice", "canAccelerate", "accelerated"]) assert.equal(C[k], undefined, k);
  assert.equal(C.fragmentNeed("ciborgue"), 200);
  assert.equal(C.fragmentNeed("noctis"), 250);
  assert.equal(C.fragmentNeed("raposa"), null);
  assert.equal(C.fragmentNeed("lobo"), null);
  const g = C.arrivalGrowth({ stage: "baby", from: 0 }, 10 * 864e5 + C.GROW.YOUNG_DAYS * 864e5);
  assert.equal(g.stage, "young");
  assert.equal(C.activeDays(g, 10 * 864e5 + C.GROW.YOUNG_DAYS * 864e5), C.GROW.YOUNG_DAYS);
  // sem sorteio na regra
  for (const k of ["mixOdds", "mixPick", "mixTemper"]) assert.equal(C[k], undefined);
});

test("mistura (03/12/2026): entra quem treinou 1 dia; a chegada com 15 anos não conta como treino", () => {
  const DAY = 86400000;
  const t0 = Date.UTC(2026, 11, 3);
  const g = C.arrivalGrowth({ stage: "young", from: t0 }, t0);
  assert.equal(C.activeDays(g, t0), 30, "chega com 15 anos");
  assert.equal(C.trainedDays(g, t0), 0, "mas nenhum dia treinado");
  assert.equal(C.canMix(g, t0 + DAY - 1), false);
  assert.equal(C.trainedDays(g, t0 + DAY), 1);
  assert.equal(C.canMix(g, t0 + DAY), true);
  assert.equal(C.canMix({ stage: "young", from: t0 - 3 * DAY }, t0), true, "quem nasceu aqui conta a vida ativa toda");
  assert.equal(C.FUSION.MIN_DAYS, 1);
});

test("mistura (03/12/2026): o padrão é a faixa da vida e o % acima dele é o esperado de max(padrão, herança)", () => {
  const Life = require("../../src/utils/meuMundoLife");
  // a faixa BIRTH_ATTRS é a de meuMundoLife.birth
  const seen = {};
  for (let seed = 1; seed < 4000; seed += 7) {
    const b = Life.birth(seed, 0);
    for (const k of C.FUSION_ATTRS) {
      const [lo, hi] = C.BIRTH_ATTRS[k];
      assert.ok(b[k] >= lo && b[k] <= hi, `${k}=${b[k]} fora de ${lo}–${hi}`);
      seen[k] = seen[k] || [Infinity, -Infinity];
      seen[k] = [Math.min(seen[k][0], b[k]), Math.max(seen[k][1], b[k])];
    }
  }
  for (const k of C.FUSION_ATTRS) {
    const [lo, hi] = C.BIRTH_ATTRS[k];
    assert.ok(seen[k][0] - lo < 1.5 && hi - seen[k][1] < 1.5, `${k}: faixa ${lo}–${hi}, visto ${seen[k]}`);
  }
  const zero = C.mixOutlook(null);
  assert.equal(zero.total.pct, 0, "sem herança = o padrão");
  assert.equal(zero.attrs.strength.chance, 0);
  const o = C.mixOutlook({ strength: 100, intelligence: 22.5, dexterity: 10, speed: 35, accuracy: 4 });
  assert.equal(o.attrs.strength.expected, 100);
  assert.equal(o.attrs.strength.pct, 3.44);
  assert.equal(o.attrs.strength.chance, 1);
  assert.equal(o.attrs.intelligence.chance, 0.5);
  assert.ok(o.attrs.intelligence.expected > 22.5 && o.attrs.intelligence.expected < 30);
  assert.equal(o.attrs.dexterity.pct, 0, "herança abaixo do padrão não soma");
  assert.equal(o.attrs.speed.expected, 35);
  assert.equal(o.attrs.accuracy.pct, null, "padrão 0: sem %");
  assert.equal(o.attrs.accuracy.min, 4);
  assert.ok(o.total.pct > 0);
});

test("classe (10/12/2026): sorteio pela semente nas proporções do plano; deuses nascem no mínimo S", () => {
  const sum = C.CHAR_RANKS.reduce((a, k) => a + C.CHAR_RANK_WEIGHT[k], 0);
  assert.equal(Math.round(sum * 100) / 100, 100, "as chances somam 100%");
  const n = {};
  const N = 100000;
  for (let i = 1; i <= N; i++) {
    const r = C.rollCharRank((i * 2654435761) >>> 0);
    n[r] = (n[r] || 0) + 1;
  }
  for (const k of C.CHAR_RANKS) assert.ok(Math.abs((n[k] || 0) / N * 100 - C.CHAR_RANK_WEIGHT[k]) < 0.6, `${k}: ${(n[k] || 0) / N * 100}%`);
  assert.equal(C.rollCharRank(4242), C.rollCharRank(4242), "determinístico");
  for (let s = 1; s < 3000; s++) {
    assert.ok(C.charRankIndex(C.birthRank(s, "aurion")) >= C.charRankIndex("S"), "deus ≥ S");
    assert.ok(C.charRankIndex(C.legacyRank(s, "zephyra")) >= C.charRankIndex("S"), "deus antigo sobe para S");
    assert.equal(C.legacyRank(s, "raposa"), C.rollCharRank(s), "quem existe: a própria semente, sem piso");
  }
  assert.equal(C.rankFloor("raposa"), "E");
  assert.equal(C.rankFloor("aurion"), "S");
});

test("classe: bônus nos 5 atributos (na ficha, nunca no estado), vigor na faixa da classe", () => {
  const st = { strength: 100, intelligence: 50, dexterity: 10, speed: 20, accuracy: 0, hp: 77 };
  assert.equal(C.rankedStats(st, "E"), st, "E = sem bônus");
  assert.equal(C.rankedStats(st, null), st, "sem classe = sem bônus");
  const m = C.rankedStats(st, "divine");
  assert.equal(m.strength, 130);
  assert.equal(m.intelligence, 65);
  assert.equal(m.hp, 77, "só os 5 atributos");
  assert.equal(st.strength, 100, "não mexe no original");
  assert.equal(C.rankedStats(st, "S").speed, 22.4);
  for (const r of C.CHAR_RANKS) {
    const [lo, hi] = C.CHAR_RANK_VIGOR[r];
    for (let s = 1; s < 200; s++) {
      const v = C.rankVigor(s, r);
      assert.ok(v >= lo - 1e-9 && v <= hi + 1e-9, `${r} ${v}`);
    }
  }
  for (let i = 1; i < C.CHAR_RANKS.length; i++) assert.ok(C.CHAR_RANK_PCT[C.CHAR_RANKS[i]] > C.CHAR_RANK_PCT[C.CHAR_RANKS[i - 1]], "bônus cresce com a classe");
});

test("classe na mistura: a maior dos pais, sobe um degrau às vezes (25/10% + 10 do selo), nunca desce", () => {
  let upSame = 0, upDiff = 0, upQ = 0;
  const N = 20000;
  for (let s = 1; s <= N; s++) {
    const a = C.mixRank("B", "B", false, s);
    assert.ok(a.rank === "B" || a.rank === "A");
    if (a.up) upSame++;
    const b = C.mixRank("E", "A", false, s);
    assert.ok(b.rank === "A" || b.rank === "S", "a maior dos dois");
    if (b.up) upDiff++;
    if (C.mixRank("E", "A", true, s).up) upQ++;
    assert.equal(C.mixRank("divine", "C", true, s).rank, "divine", "topo não passa de Mítica");
  }
  assert.ok(Math.abs(upSame / N - 0.25) < 0.015, `mesma ${upSame / N}`);
  assert.ok(Math.abs(upDiff / N - 0.1) < 0.012, `diferente ${upDiff / N}`);
  assert.ok(Math.abs(upQ / N - 0.2) < 0.015, `com selo ${upQ / N}`);
  assert.equal(C.mixRank("divine", "divine", false, 1).chance, 0);
});
