// Longevidade (10/12/2026, STATUS PREMIUM) — meuMundoLife.js LONGEVITY: expectativa pela espécie × vigor
// de nascença, perda de potencial permanente (wearDays − growth.lon.live), frutos ancestrais, velho em E − 1/DEATH_P.
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../../src/utils/meuMundoLife");

const H = L.HOUR;
const D = 24 * H;
const T0 = Date.UTC(2026, 11, 10, 10, 0, 0);

test("vigor de nascença (CLASSE, 10/12/2026): determinístico, na faixa da classe; classe do serviço > gravada > semente", () => {
  const C = require("../../src/utils/meuMundoCharacters");
  for (let seed = 1; seed <= 2000; seed++) {
    const a = L.birthVigor(seed);
    assert.deepEqual(a, L.birthVigor(seed));
    assert.equal(a.rank, C.rollCharRank(seed), "sem classe: a própria semente");
    const [lo, hi] = C.CHAR_RANK_VIGOR[a.rank];
    assert.ok(a.vigor >= lo - 1e-9 && a.vigor <= hi + 1e-9, `${seed}: ${a.rank} ${a.vigor}`);
    assert.equal(L.birthVigor(seed, "divine").rank, "divine");
    assert.ok(L.birthVigor(seed, "divine").vigor >= 0.14 - 1e-9);
  }
  const s = L.birth(9, T0);
  s._rank = "SSR";
  L.simulate(s, T0 + H);
  assert.equal(L.snapshot(s, T0 + H).longevity.rank, "SSR");
  delete s._rank;
  assert.equal(L.snapshot(s, T0 + H).longevity.rank, "SSR", "gravada em growth.lon.rank");
  assert.ok(L.snapshot(s, T0 + H).longevity.vigor >= 0.11 - 1e-9);
});

test("base pela espécie (55/65/70/80) e gravada para quando o serviço não disser", () => {
  for (const [kind, base] of Object.entries({ clan: 55, monster: 65, special: 70, god: 80 })) {
    const s = L.birth(9, T0);
    s._kind = kind;
    L.simulate(s, T0 + H);
    assert.equal(L.snapshot(s, T0 + H).longevity.base, base);
    delete s._kind;
    assert.equal(L.snapshot(s, T0 + H).longevity.base, base, "gravada em growth.lon.base");
    const { e0 } = L.expectancy(s);
    assert.ok(Math.abs(e0 - base * (1 + L.birthVigor(9).vigor)) < 1e-9);
  }
  // faixa total do pedido: 47 a 92 dias
  assert.ok(55 * 0.85 >= 46.7 && 80 * 1.15 <= 92);
});

test("quem é de antes começa sem perda (live = wearDays), guardado no growth (sem migration)", () => {
  const s = L.birth(5, T0);
  s.wearDays = 40;
  delete s.growth.lon;
  L.normalize(s);
  assert.equal(s.growth.lon.live, 40);
  assert.equal(L.lossDays(s), 0);
  assert.equal(L.snapshot(s, T0).longevity.lossDays, 0);
});

test("perda de potencial: maltratado perde, cada dia inteiro vira evento, e cuidar depois não devolve", () => {
  const s = L.birth(11, T0);
  // sem moedas nem comida: passa fome
  const r = L.simulate(s, T0 + 3 * D);
  const loss = L.lossDays(s);
  assert.ok(loss > 2, `perda ${loss}`);
  const ev = r.events.filter((e) => e.kind === "longevity_loss");
  assert.equal(ev.reduce((a, e) => a + e.data.days, 0), Math.floor(loss));
  const lon = L.snapshot(s, T0 + 3 * D).longevity;
  assert.ok(Math.abs(lon.expected - (lon.original - loss)) < 0.02);
  assert.ok(lon.modifier < 0);
  // agora bem cuidado: a perda não diminui
  s.satiety = 100;
  s.health = 100;
  s.energy = 100;
  s.stress = 0;
  const before = L.lossDays(s);
  L.simulate(s, T0 + 3 * D + 6 * H, { coins: 5000 });
  assert.ok(L.lossDays(s) >= before - 1e-9);
});

test("a idade natural não conta a perda duas vezes (a perda já baixou a expectativa)", () => {
  const s = L.birth(11, T0);
  L.simulate(s, T0 + 2 * D);
  assert.ok(Math.abs(L.naturalAge(s) - (L.ageOf(s) - L.lossDays(s))) < 1e-9);
  assert.ok(Math.abs(s.growth.lon.live - 2) < 1e-6, `live ${s.growth.lon.live}`);
});

test("frutos: +pct sobre a original, uma vez cada, e os 7 somam 80%", () => {
  const total = Object.values(L.LONGEVITY.FRUITS).reduce((a, b) => a + b, 0);
  assert.equal(total, 80);
  assert.deepEqual(L.FRUIT_IDS, ["floresta", "canion", "gelo", "fabrica", "vulcao", "orbital", "vermelha"]);
  const s = L.birth(21, T0);
  s._kind = "clan";
  L.simulate(s, T0 + H);
  const { e0 } = L.expectancy(s);
  const r = L.eatFruit(s, "vermelha", T0 + H);
  assert.equal(r.ok, true);
  assert.equal(r.event.kind, "fruit_eaten");
  assert.ok(Math.abs(L.expectancy(s).e - (e0 * 1.195 - L.lossDays(s))) < 1e-9);
  assert.deepEqual(L.eatFruit(s, "vermelha", T0 + 2 * H), { ok: false, code: "fruit_eaten" });
  assert.deepEqual(L.eatFruit(s, "pera", T0 + 2 * H), { ok: false, code: "fruit" });
  for (const id of L.FRUIT_IDS) if (id !== "vermelha") assert.equal(L.eatFruit(s, id, T0 + 2 * H).ok, true);
  const lon = L.snapshot(s, T0 + 2 * H).longevity;
  assert.equal(lon.fruitsPct, 80);
  assert.ok(Object.values(lon.fruits).every((v) => v > 0));
  // ex. do pedido: modificador = E/E0 − 1 (sem perda = +80%)
  assert.ok(Math.abs(lon.modifier - (0.8 - L.lossDays(s) / e0)) < 1e-3);
  // morto não come
  s.status = "dead";
  s.growth.lon.fruits = {};
  assert.equal(L.eatFruit(s, "gelo", T0).code, "dead");
});

test("velho em E − 1/DEATH_P (não mais no 60 fixo) e quem já é velho continua velho", () => {
  const s = L.birth(7, T0);
  s._kind = "clan";
  s._expWins = 0;
  s.growth = { stage: "adult", from: T0 - 40 * D, at: T0 - 10 * D, ageV: 1, ageOff: 0 };
  L.simulate(s, T0 + 60 * 1000);
  const at = L.oldAt(s);
  assert.ok(at < L.AGE.OLD, `velho aos ${at}`);
  s.wearDays = at - 0.05;
  s.growth.lon.live = s.wearDays;
  L.simulate(s, T0 + 30 * 60 * 1000);
  assert.ok(!s.growth.old, "ainda não");
  L.simulate(s, T0 + 3 * H);
  assert.ok(s.growth.old, "ficou velho");
  // um velho de antes (pela regra do 60) com expectativa maior continua velho
  const g = L.birth(7, T0);
  g._kind = "god";
  g.growth = { stage: "adult", from: T0 - 70 * D, at: T0 - 40 * D, old: { at: T0, deathAt: T0 + 400 * D, quality: false }, ageV: 1, ageOff: 0 };
  g.wearDays = 61;
  L.simulate(g, T0 + H);
  assert.equal(L.ageStage(g), "old");
});

test("snapshot: faixa de vida restante (nunca o dia), desenvolvimento e histórico do gráfico", () => {
  const s = L.birth(31, T0);
  s._kind = "monster";
  const r = L.simulate(s, T0 + 2 * D + 2 * H, { coins: 3000 });
  const lon = L.snapshot(s, T0 + 2 * D + 2 * H).longevity;
  assert.ok(lon.remaining[0] < lon.remaining[1]);
  const left = lon.expected - lon.age;
  assert.ok(lon.remaining[0] <= left && lon.remaining[1] >= left);
  assert.ok(lon.dev >= L.LONGEVITY.DEV_MIN && lon.dev <= 1);
  assert.equal(lon.history.length, r.days.length);
  for (const d of r.days) assert.equal(typeof d.exp, "number");
  assert.deepEqual(lon.history.map((h) => h[0]), r.days.map((d) => d.day));
  // desenvolvimento: doente e com fome rende menos que saudável e cheio
  assert.ok(L.devOf({ health: 30, satiety: 5 }) < L.devOf({ health: 100, satiety: 80 }));
  assert.equal(L.devOf({ health: 100, satiety: 80 }), 1);
  assert.equal(L.devOf({ health: 0, satiety: 0 }), L.LONGEVITY.DEV_MIN);
});

test("longevidade aos pedaços dá o mesmo que de uma vez", () => {
  const a = L.birth(41, T0);
  const b = L.birth(41, T0);
  L.simulate(a, T0 + 50 * H);
  for (let h = 5; h <= 50; h += 5) L.simulate(b, T0 + h * H);
  assert.deepEqual(a, b);
});

test("quem é de antes não vira velho de uma vez: carência = idade ao chegar a regra + 1/DEATH_P", () => {
  const a = L.birth(4, T0);
  a.growth = { stage: "adult", from: T0 - 300 * D, at: T0 - 200 * D };
  a.wearDays = 300;
  a._expWins = 9000;
  L.simulate(a, T0 + 60 * 1000);
  assert.ok(!a.growth.old);
  assert.ok(Math.abs(a.growth.lon.grace - (45 + 5)) < 0.01, `carência ${a.growth.lon.grace}`);
  assert.ok(L.oldAt(a) >= 50 - 1e-9);
  // recém-nascido não tem carência
  const n = L.birth(4, T0);
  L.simulate(n, T0 + H);
  assert.equal(n.growth.lon.grace, 0);
});

test("S4 saque do fruto: garantido na 1ª vitória do setor 10 por personagem, 2% depois", () => {
  const s = L.birth(51, T0);
  L.simulate(s, T0 + H);
  const never = () => 0.5;
  const always = () => 0.001;
  assert.equal(L.fruitDrop(s, "gelo", never), "gelo", "a primeira é garantida");
  assert.equal(L.fruitDrop(s, "gelo", never), null, "depois só com sorte");
  assert.equal(L.fruitDrop(s, "gelo", always), "gelo", "2%");
  assert.equal(L.fruitDrop(s, "gelo", () => L.LONGEVITY.FRUIT_DROP), null, "na beirada não cai");
  assert.equal(L.fruitDrop(s, "canion", never), "canion", "cada Domínio tem a sua primeira");
  assert.equal(L.fruitDrop(s, "pantano", always), null);
  // outro personagem (outra vida) tem a sua primeira de novo
  const o = L.birth(52, T0);
  L.simulate(o, T0 + H);
  assert.equal(L.fruitDrop(o, "gelo", never), "gelo");
});

test("S4 catálogo: 7 frutos fruto_<domínio>, material, não vende no NPC, bônus igual ao da regra", () => {
  const Items = require("../../src/utils/mmItems");
  const D = require("../../src/utils/meuMundoDomains");
  assert.deepEqual(L.FRUIT_IDS, D.DOMAINS.map((d) => d.id));
  for (const [d, , , , pct] of Items.FRUITS.FRUITS) {
    const it = Items.GEAR_BY_ID.get(`fruto_${d}`);
    assert.ok(it, d);
    assert.equal(it.category, "material");
    assert.equal(it.sell, 0);
    assert.equal(it.fruit, d);
    assert.ok(!it.retired, `${d} não é aposentado`);
    assert.equal(pct, L.LONGEVITY.FRUITS[d]);
    assert.equal(Items.FRUITS.FRUIT_OF_ITEM[`fruto_${d}`], d);
    // bônus = 80 × need ÷ 119, arredondado a 0,5 — need da tabela de quando o bônus nasceu (G1, 18/12/2026,
    // mudou a trava da Floresta 5 → 7 e do Cânion 9 → 11 sem mexer no bônus do fruto)
    const need = { floresta: 5, canion: 9 }[d] || D.DOMAINS.find((x) => x.id === d).need;
    assert.equal(pct, Math.round(((80 * need) / 119) * 2) / 2);
  }
});
