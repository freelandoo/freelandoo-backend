// Idade pela experiência e sem energia (03/12/2026, regra do Alex) — meuMundoLife.js AGE/SPENT,
// meuMundoAdventure.js expWins e a mistura pela qualidade (meuMundoCharacters.js mixGrade/mixPercent).
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../../src/utils/meuMundoLife");
const A = require("../../src/utils/meuMundoAdventure");
const C = require("../../src/utils/meuMundoCharacters");

const H = L.HOUR;
const D = 24 * H;
const T0 = Date.UTC(2026, 11, 3, 13, 0, 0);

/** Hóspede adulto, com as vitórias dadas, a `wear` dias de vida. */
function adultAt(wear, wins, seed = 7) {
  const s = L.birth(seed, T0);
  s._expWins = wins;
  s.growth = { stage: "adult", from: T0 - wear * D, at: T0 - D };
  L.simulate(s, T0 + 60 * 1000);
  s.wearDays = wear;
  return s;
}

test("vitórias de referência: uma vitória média na rua vale ~1 em qualquer nível", () => {
  assert.equal(A.expWins(0), 0);
  for (const L0 of [1, 5, 10, 30]) {
    // o XP de um nível inteiro ÷ o XP médio de uma vitória daquele nível
    const per = A.xpToNext(L0) / A.refWinXp(L0);
    let before = 0;
    for (let l = 1; l < L0; l++) before += A.xpToNext(l);
    const got = A.expWins(before + A.xpToNext(L0)) - A.expWins(before);
    assert.ok(Math.abs(got - per) < 0.02, `nível ${L0}: ${got} × ${per}`);
  }
  assert.ok(A.expWins(1e6) > A.expWins(9e5), "sobe sempre");
});

test("os números do Alex: 20/dia = adulto aos 15 e velho aos 30; 10/dia = 20 e 40; parado = 30 e 60", () => {
  const age = (days, perDay) => days + (days * perDay) / L.AGE.DAY_WINS;
  assert.equal(age(15, 20), L.AGE.ADULT);
  assert.equal(age(30, 20), L.AGE.OLD);
  assert.equal(age(20, 10), L.AGE.ADULT);
  assert.equal(age(40, 10), L.AGE.OLD);
  assert.equal(age(30, 0), L.AGE.ADULT);
  assert.equal(age(60, 0), L.AGE.OLD);
});

test("vira velho com selo (≥ 20/dia) e morre no instante sorteado; o freezer adia o prazo", () => {
  const s = adultAt(29.999, 600);
  const ev = L.simulate(s, T0 + H).events;
  const old = ev.find((e) => e.kind === "old");
  assert.ok(old, ev.map((e) => e.kind).join(","));
  assert.equal(old.data.quality, true);
  assert.equal(L.ageStage(s), "old");
  const snap = L.snapshot(s, T0 + H);
  assert.equal(snap.age.stage, "old");
  assert.equal(snap.age.quality, true);
  assert.ok(snap.needs.some((n) => n.id === "old"), "o aviso de velhice pede a criogenia");
  const deathAt = s.growth.old.deathAt;
  assert.ok(deathAt > s.growth.old.at, "nunca antes de ficar velho");
  // o mesmo personagem sorteia o mesmo instante (determinístico)
  const twin = adultAt(29.999, 600);
  L.simulate(twin, T0 + H);
  assert.equal(twin.growth.old.deathAt, deathAt);
  // congelado 10 dias: o prazo anda junto
  L.freeze(s, T0 + H);
  L.thaw(s, T0 + H + 10 * D);
  assert.equal(s.growth.old.deathAt, deathAt + 10 * D);
  // sem comer por dias ele morreria de outra coisa: aqui só o prazo
  s._admin = true;
  const end = s.growth.old.deathAt + H;
  for (let t = s.simAt; t < end && s.status === "alive"; t += 6 * H) {
    L.simulate(s, Math.min(end, t + 6 * H));
    Object.assign(s, { satiety: 80, energy: 90, awakeH: 2 });
    s.exposure = { hunger: 0, sleep: 0, stress: 0, health: 0 };
    s.meals.log = {};
  }
  assert.equal(s.status, "dead");
  assert.equal(s.deathCause, "velhice");
  assert.ok(Math.abs(s.diedAt - s.growth.old.deathAt) <= 15 * 60 * 1000);
});

test("10 vitórias/dia: velho aos 40 dias, sem selo", () => {
  const s = adultAt(39.999, 400);
  const old = L.simulate(s, T0 + H).events.find((e) => e.kind === "old");
  assert.ok(old);
  assert.equal(old.data.quality, false);
});

test("quem é de antes da regra não pula etapa: jovem fica em 29, adulto em 45", () => {
  const y = L.birth(3, T0);
  y.wearDays = 200;
  y._expWins = 5000;
  L.simulate(y, T0 + 60 * 1000);
  assert.equal(y.growth.stage, "young");
  assert.ok(Math.abs(L.ageOf(y) - 29) < 0.01, `jovem ${L.ageOf(y)}`);
  const a = L.birth(4, T0);
  a.growth = { stage: "adult", from: T0 - 300 * D, at: T0 - 200 * D };
  a.wearDays = 300;
  a._expWins = 9000;
  L.simulate(a, T0 + 60 * 1000);
  assert.ok(!a.growth.old, "não fica velho na hora");
  assert.ok(Math.abs(L.ageOf(a) - 45) < 0.01, `adulto ${L.ageOf(a)}`);
  // daqui para frente conta normal: +300 vitórias = +15 dias
  a._expWins = 9300;
  assert.ok(Math.abs(L.ageOf(a) - 60) < 0.01);
});

test("sem energia: não luta nem joga, anda devagar sem correr, perde saúde acordado; café dá 3 lutas uma vez; dormir tira", () => {
  const s = L.birth(9, T0);
  L.simulate(s, T0 + 60 * 1000);
  s.energy = 0.5;
  s.health = 90;
  const ev = L.simulate(s, T0 + 2 * H).events;
  assert.ok(ev.some((e) => e.kind === "spent"), ev.map((e) => e.kind).join(","));
  assert.ok(s.spent);
  assert.equal(L.canFight(s), false);
  assert.equal(L.canPlay(s), false);
  assert.equal(L.pace(s), L.SPENT.PACE);
  const snap = L.snapshot(s, T0 + 2 * H);
  assert.ok(snap.stamina.maxS < 0.1, "não corre");
  assert.ok(snap.needs[0].id === "spent", JSON.stringify(snap.needs));
  assert.ok(snap.spent && snap.spent.grace === 0);
  const h0 = s.health;
  L.simulate(s, T0 + 4 * H);
  assert.ok(h0 - s.health >= 4, `perdeu saúde acordado: ${h0} → ${s.health}`);
  // café: 3 lutas, uma vez
  L.consume(s, "cafe", T0 + 4 * H);
  assert.equal(s.spent.grace, 3);
  assert.equal(L.canFight(s), true);
  assert.equal(L.canPlay(s), false, "minijogo não");
  for (let i = 0; i < 3; i++) L.useGrace(s);
  assert.equal(L.canFight(s), false);
  L.consume(s, "cafe", T0 + 4 * H + 60 * 1000);
  assert.equal(s.spent.grace, 0, "o segundo café não dá mais lutas");
  // dormir até 60 de energia tira o estado
  L.startActivity(s, "sleeping", 8, T0 + 4 * H + 2 * 60 * 1000, { id: "cama" });
  const ev2 = L.simulate(s, T0 + 12 * H).events;
  assert.ok(ev2.some((e) => e.kind === "rested"), ev2.map((e) => e.kind).join(","));
  assert.equal(s.spent, null);
  assert.equal(L.canFight(s), true);
});

test("a luta que zera marca na hora; admin nunca fica sem energia", () => {
  const s = L.birth(11, T0);
  s.energy = 0;
  assert.equal(L.markSpent(s, T0), true);
  assert.equal(L.markSpent(s, T0), false, "uma vez só");
  const adm = L.birth(12, T0);
  adm.energy = 0;
  adm._admin = true;
  assert.equal(L.markSpent(adm, T0), false);
});

test("a Nívea leva o corpo: metade dos atributos, freezer e só mistura", () => {
  const s = L.birth(13, T0);
  s.strength = 400;
  s.peaks.strength = 500;
  s.status = "dead";
  s.deathCause = "velhice";
  const lost = L.niveaTakes(s, T0 + D);
  assert.equal(s.strength, 200);
  assert.equal(s.peaks.strength, 250);
  assert.equal(lost.strength, 200);
  assert.equal(s.status, "capsule");
  assert.equal(L.isFinal(s), true);
  assert.equal(L.snapshot(s, T0 + D).age.final, true);
});

test("mistura pela qualidade: 30% / 20% / 10% / 5% sobre o maior de cada atributo", () => {
  const Q = C.mixGrade({ stage: "old", quality: true });
  const O = C.mixGrade({ stage: "old", quality: false });
  const Y = C.mixGrade({ stage: "adult", quality: false });
  assert.deepEqual([Q, O, Y], ["quality", "old", "young"]);
  assert.equal(C.mixGrade({ stage: "adult", final: true, quality: true }), "quality", "o morto que a Nívea guardou conta como perto da morte");
  assert.equal(C.mixGrade({ stage: "young", quality: true }), "young", "selo só vale perto da morte");
  assert.equal(C.mixPercent(Q, Q), 0.3);
  assert.equal(C.mixPercent(Q, O), 0.2);
  assert.equal(C.mixPercent(O, O), 0.1);
  assert.equal(C.mixPercent(Y, Y), 0.05);
  assert.deepEqual(C.mixInherit({ strength: 1000, speed: 100 }, { strength: 200, speed: 300 }, C.mixPercent(Q, Q)).strength, 300);
  assert.deepEqual(C.mixInherit({ strength: 1000, speed: 100 }, { strength: 200, speed: 300 }, C.mixPercent(Q, Q)).speed, 90);
});
