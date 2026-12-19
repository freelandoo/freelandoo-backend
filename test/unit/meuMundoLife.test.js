// Vida do hóspede do Meu Mundo (mm3d-13). Os casos são o comportamento que o
// jogador sente: estudar cansa e ensina, dormir recupera, refeição perdida
// pesa, porcaria engorda e adoece, abuso leva ao hospital e pode matar — e a
// simulação preguiçosa dá o mesmo resultado lida aos pedaços ou de uma vez.
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../../src/utils/meuMundoLife");

const H = L.HOUR;
// 2026-10-20 07:00 em Brasília (10:00 UTC) — antes da primeira refeição.
const T0 = Date.UTC(2026, 9, 20, 10, 0, 0);
const BED = { houseId: "h", bedId: "b01" };

function fresh(seed = 7, t = T0) {
  return L.birth(seed, t);
}

function inRange(s) {
  for (const k of ["energy", "satiety", "mood", "stress", "health", "vitality"]) {
    assert.ok(s[k] >= 0 && s[k] <= 100, `${k} fora de 0–100: ${s[k]}`);
  }
  for (const k of ["intelligence", "strength", "speed"]) {
    assert.ok(s[k] >= 0, `${k} negativo: ${s[k]}`);
    assert.ok(s[k] >= L.ATTR.FLOOR[k] * s.peaks[k] - 1e-9, `${k} abaixo do piso`);
  }
}

/** Rotina saudável: as 4 refeições nas janelas e 8 h de sono a partir das 23 h. */
function feedHealthy(s, from, to) {
  const events = [];
  for (let t = from; t < to; t += H) {
    events.push(...L.simulate(s, t).events);
    if (L.mealWindowAt(t) >= 0 && s.satiety <= 92) L.consume(s, "prato_integral", t);
    if (Math.round(L.localParts(t).hour) === 23 && s.activity.kind === "idle") L.startActivity(s, "sleeping", 8, t, BED);
  }
  events.push(...L.simulate(s, to).events);
  return events;
}

test("nascimento é determinístico pela semente e começa saudável", () => {
  const a = fresh(42);
  const b = fresh(42);
  const c = fresh(43);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.personality, c.personality);
  assert.equal(a.status, "alive");
  assert.equal(a.activity.kind, "idle");
  inRange(a);
  const snap = L.snapshot(a, T0);
  assert.ok(snap.body.weightKg > 50 && snap.body.weightKg < 90, `peso ${snap.body.weightKg}`);
  assert.equal(snap.pace, 1);
});

test("5 h estudando: inteligência sobe, energia cai, a atividade termina sozinha", () => {
  const s = fresh();
  s.energy = 100;
  const int0 = s.intelligence;
  assert.ok(L.startActivity(s, "studying", 5, T0, null, "biblioteca").ok);
  const { events } = L.simulate(s, T0 + 5 * H);
  assert.ok(s.intelligence > int0 + 2, `inteligência ${int0} → ${s.intelligence}`);
  assert.ok(s.energy < 70, `energia ${s.energy}`);
  assert.equal(s.activity.kind, "idle");
  assert.ok(events.some((e) => e.kind === "activity_end"));
  inRange(s);
});

test("dormir 8 h na cama recupera a energia e zera as horas acordado", () => {
  const s = fresh();
  s.energy = 10;
  s.awakeH = 18;
  assert.equal(L.startActivity(s, "sleeping", 8, T0).code, "bed", "dormir pede cama");
  assert.ok(L.startActivity(s, "sleeping", 8, T0, BED).ok);
  L.simulate(s, T0 + 8 * H);
  assert.ok(s.energy > 90, `energia ${s.energy}`);
  assert.equal(s.awakeH, 0);
  assert.equal(s.activity.kind, "idle");
});

test("janela das 10 h: comer dentro conta; passar das 12 h sem comer é refeição perdida", () => {
  const s = fresh();
  L.simulate(s, T0 + 3.5 * H); // 10:30
  const r = L.consume(s, "frango_salada", s.simAt);
  assert.ok(r.ok);
  assert.ok(r.events.some((e) => e.kind === "meal"));
  const { events } = L.simulate(s, T0 + 9.5 * H); // 16:30 — a das 14 h fechou sem comida
  const missed = events.filter((e) => e.kind === "meal_missed").map((e) => e.data.meal);
  assert.deepEqual(missed, [14]);
  assert.equal(s.dayAcc.mealsEaten, 1);
  assert.equal(s.dayAcc.mealsMissed, 1);
});

test("cheio recusa comida, mas aceita remédio", () => {
  const s = fresh();
  s.satiety = 95;
  assert.equal(L.consume(s, "pizza", T0).code, "full");
  assert.ok(L.consume(s, "calmante", T0).ok);
  assert.equal(L.consume(s, "nao_existe", T0).code, "item");
});

test("saudável é bem mais caro que porcaria", () => {
  const avg = (ids) => ids.reduce((n, id) => n + L.ITEM_BY_ID.get(id).price, 0) / ids.length;
  const healthy = L.ITEMS.filter((i) => i.kind === "food" && i.nutri >= 5).map((i) => i.id);
  const junk = L.ITEMS.filter((i) => i.kind === "food" && i.nutri <= -5).map((i) => i.id);
  assert.ok(avg(healthy) > 3 * avg(junk), `${avg(healthy)} × ${avg(junk)}`);
});

test("duas semanas de porcaria engordam; comida saudável não (D9: sem diabetes nem pressão alta)", () => {
  const junk = fresh(11);
  const good = fresh(11);
  const end = T0 + 14 * 24 * H;
  const evJunk = [];
  for (let t = T0; t < end; t += H) {
    evJunk.push(...L.simulate(junk, t).events);
    if (L.mealWindowAt(t) >= 0) {
      L.consume(junk, "hamburguer", t);
      L.consume(junk, "refrigerante", t);
      L.consume(junk, "chocolate", t);
    }
  }
  feedHealthy(good, T0, end);
  const fj = L.snapshot(junk, end).body.fatPct;
  const fg = L.snapshot(good, end).body.fatPct;
  assert.ok(fj > fg + 3, `gordura porcaria ${fj} × saudável ${fg}`);
  assert.ok(!junk.hasDiabetes && !junk.hasHypertension, "D9: porcaria não abre diabetes nem pressão alta");
  assert.ok(!evJunk.some((e) => e.kind === "diabetes" || e.kind === "hypertension"), "nenhum evento de doença");
  assert.ok(good.health > 70, `saúde ${good.health}`);
  inRange(junk);
});

test("D9: quem tinha diabetes e pressão alta fica curado; os remédios saíram do catálogo", () => {
  const s = fresh();
  s.hasDiabetes = true;
  s.hasHypertension = true;
  s.diabetesRisk = 90;
  s.bpRisk = 90;
  L.simulate(s, T0 + H);
  assert.equal(s.hasDiabetes, false);
  assert.equal(s.hasHypertension, false);
  assert.equal(s.diabetesRisk, 0);
  assert.equal(s.bpRisk, 0);
  // VS1: o snapshot nem tem mais os campos de diabetes/pressão (nem glicemia e pressão lidas).
  const h = L.snapshot(s, T0 + H).health;
  for (const k of ["diabetes", "hypertension", "diabetesRisk", "bpRisk", "glucose", "systolic", "diastolic"]) assert.equal(k in h, false, k);
  assert.equal(L.ITEM_BY_ID.get("metformina"), undefined);
  assert.equal(L.ITEM_BY_ID.get("losartana"), undefined);
  assert.equal(L.consume(s, "losartana", T0 + H).code, "item");
});

test("rotina sem moedas: dorme e descansa sozinho (sem desmaio), mas sem comer passa fome", () => {
  const s = fresh(5);
  assert.ok(L.startActivity(s, "studying", 72, T0, null, "biblioteca").ok);
  const { events } = L.simulate(s, T0 + 72 * H, { coins: 0 });
  const kinds = events.map((e) => e.kind);
  assert.ok(!kinds.includes("collapse"), "não desmaia na rotina");
  assert.ok(kinds.includes("routine_pause"), "pausou");
  assert.ok(!kinds.includes("routine_meal"), "sem moedas não compra");
  assert.ok(kinds.includes("meal_missed"), "perdeu refeições");
  inRange(s);
});

test("rotina: sem energia ele dorme e volta à mesma tarefa", () => {
  const s = fresh(5);
  s.energy = 5;
  s.satiety = 90;
  assert.ok(L.startActivity(s, "studying", 40, T0, null, "biblioteca").ok);
  const { events } = L.simulate(s, T0 + 9 * H, { coins: 500 });
  const p = events.find((e) => e.kind === "routine_pause");
  assert.ok(p && p.data.pause === "sleeping" && p.data.reason === "energy", JSON.stringify(p));
  assert.equal(s.activity.kind, "studying", `atividade ${s.activity.kind}`);
});

test("à toa e sem energia ainda desmaia", () => {
  const s = fresh(5);
  s.energy = 0;
  s.satiety = 90;
  const { events } = L.simulate(s, T0 + 8 * H);
  assert.ok(events.some((e) => e.kind === "collapse"), "desmaiou");
});

test("rotina come na janela com as moedas da carteira (a pedaços dá o mesmo)", () => {
  const a = fresh(8);
  const b = fresh(8);
  const wa = { coins: 300 };
  const wb = { coins: 300 };
  L.startActivity(a, "training", 72, T0, null, "academia");
  L.startActivity(b, "training", 72, T0, null, "academia");
  const ra = L.simulate(a, T0 + 72 * H, wa);
  let net = 0;
  for (let h = 1; h <= 72; h++) net += L.simulate(b, T0 + h * H, wb).coins;
  assert.deepEqual(a, b);
  assert.equal(wa.coins, wb.coins);
  assert.ok(Math.abs(ra.coins - net) < 1e-6);
  const meals = ra.events.filter((e) => e.kind === "routine_meal");
  assert.ok(meals.length >= 8, `refeições da rotina: ${meals.length}`);
  assert.ok(Math.abs(300 + ra.coins - wa.coins) < 1e-6 && wa.coins >= 0, `carteira ${wa.coins}`);
  assert.ok(!ra.events.some((e) => e.kind === "hospital_in" || e.kind === "collapse"));
});

test("só as primeiras horas do dia rendem: 10 h de treino ≈ 4 h", () => {
  const four = fresh(31);
  const ten = fresh(31);
  for (const s of [four, ten]) {
    s.energy = 100;
    s.satiety = 90;
    s.stress = 10;
  }
  const s0 = four.strength;
  L.startActivity(four, "training", 4, T0, null, "academia");
  L.startActivity(ten, "training", 10, T0, null, "academia");
  L.simulate(four, T0 + 4 * H);
  L.simulate(ten, T0 + 4 * H);
  const g4 = four.strength - s0;
  L.simulate(ten, T0 + 10 * H);
  const g10 = ten.strength - s0;
  assert.ok(g4 > 3, `4 h rende ${g4}`);
  assert.ok(g10 < g4 * 1.1, `10 h ${g10} × 4 h ${g4}`);
  assert.ok(L.snapshot(ten, T0 + 10 * H).attributes.usefulToday.training.done === 4);
});

test("nasce fraco (dezenas) e a escala é longa: 72 h de treino dão ~+20; um ano de rotina passa de 600 sem chegar a 1000", () => {
  const s = fresh(42);
  for (const k of ["intelligence", "strength"]) assert.ok(s[k] >= 15 && s[k] <= 30, `${k} inicial ${s[k]}`);
  assert.ok(s.speed >= 20 && s.speed <= 35, `velocidade inicial ${s.speed}`);
  const w = { coins: 1e6 };
  const s0 = s.strength;
  L.startActivity(s, "training", 72, T0, null, "academia");
  L.simulate(s, T0 + 72 * H, w);
  assert.ok(s.strength - s0 > 8 && s.strength - s0 < 35, `72 h: ${s0} → ${s.strength}`);
  for (let t = T0 + 72 * H; t < T0 + 365 * 24 * H; t += 72 * H) {
    s.wearDays = 0; // AGE (03/12/2026): aqui só a escala do atributo — a velhice fica de fora
    L.startActivity(s, "training", 72, t, null, "academia");
    L.simulate(s, t + 72 * H, w);
  }
  assert.equal(s.status, "alive");
  assert.ok(s.strength > 600 && s.strength < 900, `1 ano: ${s.strength}`);
  inRange(s);
});

test("permanência: força e velocidade param em 60% do pico; inteligência em 90%; voltar é mais rápido", () => {
  const s = fresh(4);
  s.strength = 800;
  s.speed = 500;
  s.intelligence = 700;
  s.peaks = { intelligence: 700, strength: 800, speed: 500 };
  s.satiety = 90;
  s.growth = { stage: "adult", days: 0 }; // mm3d-58: a virada (+20%) fica de fora
  const end = T0 + 2 * 365 * 24 * H;
  for (let t = T0; t < end; t += 24 * H) {
    L.simulate(s, t, { coins: 1e6 });
    s.satiety = 90; // o teste alimenta: aqui só importa o tempo sem treinar
    s.health = 100;
    // aqui só os atributos: o resto da vida é reposto (e a velhice fica de fora)
    Object.assign(s, { wearDays: 0, energy: 100, awakeH: 0, stress: 20, vitality: 100, zeroEnergyH: 0 });
    s.exposure = { hunger: 0, sleep: 0, stress: 0, health: 0 };
    s.meals.log = {};
    s.activity = { kind: "idle", startedAt: t, until: null, bed: null, resume: null };
  }
  assert.ok(Math.abs(s.strength - 480) < 1, `força ${s.strength}`);
  assert.ok(Math.abs(s.speed - 300) < 1, `velocidade ${s.speed}`);
  assert.ok(Math.abs(s.intelligence - 630) < 1, `inteligência ${s.intelligence}`);
  const back = fresh(4);
  Object.assign(back, { strength: 480, peaks: { ...s.peaks }, energy: 100, satiety: 90, stress: 10, simAt: T0 });
  const novice = fresh(4);
  Object.assign(novice, { strength: 480, peaks: { intelligence: novice.intelligence, strength: 480, speed: novice.speed }, energy: 100, satiety: 90, stress: 10 });
  L.startActivity(back, "training", 4, T0, null, "academia");
  L.startActivity(novice, "training", 4, T0, null, "academia");
  L.simulate(back, T0 + 4 * H);
  L.simulate(novice, T0 + 4 * H);
  assert.ok(back.strength - 480 > 1.8 * (novice.strength - 480), `memória ${back.strength} × ${novice.strength}`);
});

test("estimulantes em série: overdose mata", () => {
  const s = fresh();
  for (let i = 0; i < 8; i++) L.consume(s, "estimulante", T0 + i * 0.1 * H);
  const { events } = L.simulate(s, T0 + 48 * H);
  assert.equal(s.status, "dead");
  assert.ok(events.some((e) => e.kind === "death"));
});

test("dias sem dormir à base de estimulante e estresse: infarto", () => {
  const s = fresh(9);
  s.stress = 90;
  s.hasHypertension = true;
  const events = [];
  L.startActivity(s, "working", 72, T0);
  for (let t = T0; t < T0 + 72 * H && s.status === "alive"; t += 4 * H) {
    events.push(...L.simulate(s, t).events);
    L.consume(s, "estimulante", t);
    L.consume(s, "prato_feito", t);
  }
  assert.ok(events.some((e) => e.kind === "heart_attack" || e.kind === "death"), events.map((e) => e.kind).join(","));
});

test("hospital trata e dá alta com saúde ≥ 60, e cada internação deixa sequela", () => {
  const s = fresh();
  s.health = 16;
  s.satiety = 0;
  s.exposure.hunger = 40; // fome PROLONGADA (a inanição só vem depois de horas críticas)
  const { events } = L.simulate(s, T0 + 2 * H);
  assert.ok(events.some((e) => e.kind === "hospital_in"));
  assert.equal(s.activity.kind, "hospital");
  assert.equal(s.vitality, 100 - L.RULES.ADMIT_SEQUEL);
  assert.equal(L.consume(s, "pizza", s.simAt).code, "hospital");
  assert.equal(L.startActivity(s, "studying", 2, s.simAt, null, "biblioteca").code, "hospital");
  // (sem ninguém alimentar depois da alta ele voltaria a piorar: confere no dia da alta)
  const r = L.simulate(s, T0 + 30 * H);
  const out = r.events.find((e) => e.kind === "hospital_out");
  assert.ok(out, "teve alta");
  assert.ok(out.data.health >= 60, `saúde na alta ${out.data.health}`);
  assert.equal(s.activity.kind, "idle");
});

test("internado com a vitalidade no fim não resiste", () => {
  const s = fresh();
  s.vitality = 25;
  s.health = 16;
  s.satiety = 0;
  s.exposure.hunger = 40; // fome PROLONGADA (a inanição só vem depois de horas críticas)
  L.simulate(s, T0 + 2 * H);
  assert.equal(s.status, "dead");
  assert.equal(s.deathCause, "complicacoes");
});

test("simular aos pedaços dá o mesmo que de uma vez", () => {
  const a = fresh(3);
  const b = fresh(3);
  L.startActivity(a, "training", 10, T0, null, "academia");
  L.startActivity(b, "training", 10, T0, null, "academia");
  L.simulate(a, T0 + 30 * H);
  for (let h = 1; h <= 30; h++) L.simulate(b, T0 + h * H);
  assert.deepEqual(a, b);
});

test("ritmo: normal, cansado e exausto", () => {
  const s = fresh();
  assert.equal(L.pace(s), L.PACE.NORMAL);
  s.energy = 20;
  assert.equal(L.pace(s), L.PACE.TIRED);
  s.energy = 5;
  assert.equal(L.pace(s), L.PACE.EXHAUSTED);
});

test("treino com whey e anabolizante ganha mais força", () => {
  const plain = fresh(21);
  const juiced = fresh(21);
  for (const s of [plain, juiced]) {
    s.energy = 100;
    s.satiety = 90;
  }
  L.consume(juiced, "whey", T0);
  L.consume(juiced, "anabolizante", T0);
  L.startActivity(plain, "training", 4, T0, null, "academia");
  L.startActivity(juiced, "training", 4, T0, null, "academia");
  L.simulate(plain, T0 + 4 * H);
  L.simulate(juiced, T0 + 4 * H);
  assert.ok(juiced.strength - plain.strength > 1, `${plain.strength} × ${juiced.strength}`);
  // fertilidade saiu do jogo (10/12/2026): o estado não tem mais o campo.
  assert.equal(juiced.fertility, undefined);
  assert.equal("fertility" in L.snapshot(juiced, T0 + 4 * H).attributes, false);
});

test("trabalhar rende moedas", () => {
  const s = fresh();
  L.startActivity(s, "working", 8, T0);
  const r = L.simulate(s, T0 + 8 * H);
  assert.ok(r.coins > 60 && r.coins < 160, `moedas ${r.coins}`);
});

test("virada do dia fecha o diário com a condição", () => {
  const s = fresh();
  const r = L.simulate(s, T0 + 24 * H);
  assert.equal(r.days.length, 1);
  assert.equal(r.days[0].day, "2026-10-20");
  assert.ok(["otima", "boa", "regular", "ruim", "critica"].includes(r.days[0].condition.label));
  assert.equal(r.days[0].mealsMissed, 4);
});

test("snapshot não vaza a semente nem campos internos", () => {
  const snap = L.snapshot(fresh(), T0);
  assert.equal(snap.seed, undefined);
  assert.equal(snap.simAt, undefined);
  assert.equal(snap.meals.length, 4);
  assert.equal(snap.meals[0].state, "upcoming");
});

// ═══ Corpo pela alimentação (2026-10-21): o tipo físico não se escolhe ═══
test("todo hóspede nasce muito magro", () => {
  for (let seed = 1; seed <= 40; seed++) {
    const snap = L.snapshot(fresh(seed), T0);
    assert.equal(snap.body.bodyHint, "slim", `semente ${seed}: ${snap.body.fatPct}%`);
    assert.ok(snap.body.fatPct < 11, `semente ${seed}: ${snap.body.fatPct}%`);
  }
});

test("comer sem atividade física só engorda: magro → normal → gordo, sem ganhar músculo", () => {
  const s = fresh(5);
  const lean0 = s.leanKg;
  const seen = [];
  for (let t = T0; t < T0 + 45 * 24 * H; t += H) {
    L.simulate(s, t);
    if (L.mealWindowAt(t) >= 0 && s.satiety <= 92) L.consume(s, "prato_feito", t);
    if (Math.round(L.localParts(t).hour) === 23 && s.activity.kind === "idle") L.startActivity(s, "sleeping", 8, t, BED);
    const hint = L.bodyHint(s);
    if (seen[seen.length - 1] !== hint) seen.push(hint);
  }
  assert.deepEqual(seen, ["slim", "normal", "fat"]);
  assert.ok(s.leanKg <= lean0 + 1e-9, `massa magra ${lean0} → ${s.leanKg}`);
});

test("gordo: os danos à saúde pesam 1,2×", () => {
  const thin = fresh(9);
  const fat = fresh(9);
  fat.fatKg = fat.leanKg; // 50% de gordura
  assert.equal(L.bodyHint(fat), "fat");
  for (const s of [thin, fat]) {
    s.satiety = 0; // fome prolongada: dano contínuo
    s.exposure.hunger = 40;
    s.health = 80;
    s.diabetesRisk = 0;
    s.bpRisk = 0;
  }
  L.simulate(thin, T0 + H);
  L.simulate(fat, T0 + H);
  const lostThin = 80 - thin.health;
  const lostFat = 80 - fat.health;
  assert.ok(lostThin > 0, "fome machuca");
  assert.ok(Math.abs(lostFat / lostThin - L.RULES.FAT_HEALTH_MUL) < 0.02, `perda ${lostThin} × ${lostFat}`);
});

// mm3d-34: velhice deixa 20% de herança e funeral pago pela Freelandoo;
// qualquer outra causa não deixa herança e o jogador paga.
test("afterlife: velhice herda 20% do pico e a Freelandoo paga; doença não herda e o jogador paga", () => {
  const s = fresh(11);
  assert.equal(L.afterlife(s), null, "vivo não tem funeral");
  s.status = "dead";
  s.deathCause = "velhice";
  s.intelligence = 400;
  s.peaks = { intelligence: 600, strength: 300, speed: 90, dexterity: 200 };
  s.strength = 250;
  s.speed = 90;
  s.dexterity = 150;
  const old = L.afterlife(s);
  assert.equal(old.natural, true);
  assert.deepEqual(old.funeral, { coins: L.AFTERLIFE.FUNERAL_COINS, paidBy: "freelandoo" });
  assert.deepEqual(old.inherit, { strength: 60, intelligence: 120, dexterity: 40, speed: 18, accuracy: 0, vigor: 0 });
  const n = L.applyInheritance(fresh(12), old.inherit);
  assert.equal(n.intelligence, 120);
  assert.equal(n.strength, 60);
  assert.ok(n.speed >= 20, "nunca abaixo do que já nasceria");
  assert.equal(n.peaks.intelligence, 120, "a herança vira o piso");
  inRange(n);

  for (const cause of ["infarto", "diabetes", "complicacoes", "fome"]) {
    s.deathCause = cause;
    const a = L.afterlife(s);
    assert.equal(a.natural, false);
    assert.equal(a.funeral.paidBy, "player");
    assert.equal(a.inherit, null);
  }
  assert.equal(L.snapshot(s, T0).afterlife.funeral.paidBy, "player");
});

// mm3d-37f: praça = multa na 1ª vez do dia e prisão na reincidência;
// atropelamento = prisão. Preso não faz nada até a pena acabar.
test("crime: praça multa e depois prende; preso não age; a pena acaba sozinha", () => {
  const s = fresh(13);
  const fine = L.crime(s, "praca", T0);
  assert.equal(fine.ok, true);
  assert.equal(fine.fine, L.CRIME.PLAZA_FINE);
  assert.equal(fine.jailed, undefined);
  assert.equal(fine.events[0].kind, "fined");
  assert.equal(s.activity.kind, "idle", "multa não prende");

  const jail = L.crime(s, "praca", T0 + 60000);
  assert.equal(jail.jailed, true);
  assert.equal(jail.minutes, L.CRIME.PLAZA_JAIL_MIN);
  assert.equal(s.activity.kind, "jail");
  assert.equal(s.activity.place, "delegacia");
  assert.equal(L.crime(s, "atropelamento", T0 + 120000).ok, false, "já preso: sem pena nova");
  assert.equal(L.startActivity(s, "working", 2, T0 + 120000).code, "jail");
  assert.equal(L.consume(s, L.ITEMS[0].id, T0 + 120000).code, "jail");
  assert.equal(L.snapshot(s, T0 + 120000).activity.place, "delegacia");

  L.simulate(s, T0 + 60000 + (L.CRIME.PLAZA_JAIL_MIN + 1) * 60000);
  assert.equal(s.activity.kind, "idle", "a pena acabou");

  const hit = L.crime(fresh(14), "atropelamento", T0);
  assert.equal(hit.jailed, true);
  assert.equal(hit.minutes, L.CRIME.HIT_JAIL_MIN);
});

// ═══ VS1 (2026-11-14): vida em steampunk fantasia ═══
test("VS1: catálogo sem farmácia nem seringa — ids iguais, nomes do mundo (os da tela)", () => {
  const real = /anaboliz|injet|remédio|calmante|whey|pré-treino|creatina|albumina|multivit|energético|estimulante|cápsula|metformina|losartana|miojo|hambúrguer|refrigerante/i;
  for (const it of L.ITEMS) assert.equal(real.test(it.name), false, `${it.id}: ${it.name}`);
  for (const id of ["albumina", "whey", "pre_treino", "creatina", "multivitaminico", "calmante", "energetico", "estimulante", "anabolizante", "cafe"]) {
    assert.ok(L.ITEM_BY_ID.get(id), `id ${id} continua (geladeira e recibos)`);
  }
  assert.equal(L.ITEM_BY_ID.get("anabolizante").name, "Elixir de Ferro");
  assert.equal(L.ITEM_BY_ID.get("calmante").name, "Chá de Brasa Mansa");
});

test("VS1: a Cinza no sangue é a exposição acumulada, com teto 100", () => {
  const s = fresh();
  assert.equal(L.cinzaOf(s), 0);
  s.exposure = { hunger: 4, sleep: 4, stress: 2, health: 0 };
  assert.equal(L.cinzaOf(s), 25);
  s.exposure = { hunger: 400, sleep: 0, stress: 0, health: 0 };
  assert.equal(L.cinzaOf(s), 100);
  assert.equal(L.snapshot(s, T0).health.cinza, 100);
});

test("VS1: males saem do estado que a regra já tem (o servidor decide)", () => {
  const ids = (s) => L.ailments(s, T0).map((a) => a.id);
  const s = fresh();
  assert.deepEqual(ids(s), [], "recém-nascido não tem mal");
  s.toxicity = 35;
  s.cardiac = 70;
  s.health = 30;
  s.energy = 5;
  s.exposure = { hunger: 10, sleep: 0, stress: 0, health: 0 };
  s.effects.push({ id: "injury", until: T0 + H });
  assert.deepEqual(new Set(ids(s)), new Set(["cinza", "corrosao", "desgaste", "exausto", "doente", "lesao"]));
  assert.ok(L.ailments(s, T0).every((a) => a.level === 1), "tudo leve");
  s.toxicity = 50;
  s.cardiac = 90;
  s.health = 20;
  s.energy = 0;
  s.exposure.hunger = 30;
  const grave = L.ailments(s, T0);
  assert.deepEqual(grave.filter((a) => a.level === 2).map((a) => a.id).sort(), ["cinza", "corrosao", "desgaste", "doente", "exausto"]);
  assert.equal(grave[grave.length - 1].id, "lesao", "graves primeiro");
  // dormindo não conta como exausto; morto não tem mal
  s.activity = { kind: "sleeping", startedAt: T0, until: T0 + 8 * H, bed: BED, resume: null };
  assert.equal(ids(s).includes("exausto"), false, "dormindo não está exausto");
  s.status = "dead";
  assert.deepEqual(L.ailments(s, T0), []);
  assert.deepEqual(L.snapshot(s, T0).ailments, []);
});

test("VS1: admin não vê males do corpo (vive cheio)", () => {
  const s = L.adminTopUp(fresh());
  s.toxicity = 50;
  s.effects.push({ id: "injury", until: T0 + H });
  const v = L.adminView(L.snapshot(s, T0));
  assert.deepEqual(v.ailments.map((a) => a.id), ["lesao"]);
});

// ═══ VS5 (2026-11-15): cada classe come o seu (Raposa: carne; Vampiro: sangue) ═══
test("VS5: todo prato da Raposa tem um par de sangue com os MESMOS números", () => {
  const skip = new Set(["id", "name", "diet"]);
  for (const [carne, [sangue]] of Object.entries(L.VAMPIRE_PAIRS)) {
    const a = L.ITEM_BY_ID.get(carne);
    const b = L.ITEM_BY_ID.get(sangue);
    assert.ok(a && b, carne);
    assert.equal(a.diet, "carne");
    assert.equal(b.diet, "sangue");
    for (const k of Object.keys(a)) if (!skip.has(k)) assert.deepEqual(b[k], a[k], `${sangue}.${k}`);
    assert.equal(L.slotOf(sangue), carne);
    assert.equal(L.slotOf(carne), carne);
  }
  // G2 (18/12/2026): + a comida fraca (Carne seca, Sangue velho, Migalhas do banquete)
  assert.equal(L.ITEMS.length, 65);
  for (const id of ["agua_coco", "cafe", "albumina", "calmante", "anabolizante"]) assert.equal(L.ITEM_BY_ID.get(id).diet, null, id);
  assert.equal(L.ITEM_BY_ID.get("bolsa_sangue").name, "Bolsa de sangue fresco");
});

test("VS5: Vampiro não come carne e Raposa não bebe sangue; deus e água servem a todos", () => {
  assert.equal(L.dietOf("vampiro"), "sangue");
  assert.equal(L.dietOf("raposa"), "carne");
  assert.equal(L.dietOf("aurion"), "deus");
  assert.equal(L.consume(fresh(), "salmao_legumes", T0 + 3 * H, "sangue").code, "diet");
  assert.equal(L.consume(fresh(), "bolsa_sangue", T0 + 3 * H, "carne").code, "diet");
  assert.ok(L.consume(fresh(), "bolsa_sangue", T0 + 3 * H, "sangue").ok);
  assert.ok(L.consume(fresh(), "salmao_legumes", T0 + 3 * H, "carne").ok);
  assert.ok(L.consume(fresh(), "agua_coco", T0 + 3 * H, "sangue").ok);
  assert.ok(L.consume(fresh(), "bolsa_sangue", T0 + 3 * H, null).ok, "sem dieta (espécie desconhecida) come tudo");
  // o par rende igual
  const a = fresh();
  const b = fresh();
  L.consume(a, "prato_feito", T0 + 3 * H, "carne");
  L.consume(b, "prato_madrugada", T0 + 3 * H, "sangue");
  assert.deepEqual(L.snapshot(a, T0 + 3 * H).vitals, L.snapshot(b, T0 + 3 * H).vitals);
});

test("VS5: Banco de Sangue serve sangue, Açougue serve carne; kit de chegada pela classe", () => {
  for (const id of L.MENUS.pizzaria) assert.ok(L.canEat(L.ITEM_BY_ID.get(id), "sangue"), id);
  for (const id of L.MENUS.hamburgueria) assert.ok(L.canEat(L.ITEM_BY_ID.get(id), "carne"), id);
  assert.ok(L.MENUS.pizzaria.includes("bolinho_sangue") && L.MENUS.hamburgueria.includes("coxinha"));
  const kit = L.starterFor("sangue");
  for (const id of Object.keys(kit)) assert.ok(L.canEat(L.ITEM_BY_ID.get(id), "sangue"), id);
  assert.deepEqual(L.starterFor(null), { ...L.FRIDGE.STARTER });
  assert.equal(Object.values(kit).reduce((a, b) => a + b, 0), Object.values(L.FRIDGE.STARTER).reduce((a, b) => a + b, 0));
});

test("VS5: a rotina do Vampiro come o sangue da despensa e compra o par de sangue", () => {
  // na janela das 10 h, estudando: com carne e sangue na despensa, o Vampiro pega o sangue
  const s = fresh();
  L.startActivity(s, "studying", 6, T0, null, "biblioteca");
  const pantry = { prato_feito: 3, prato_madrugada: 1 };
  L.simulate(s, T0 + 4 * H, { coins: 0 }, pantry, "sangue");
  assert.equal(pantry.prato_feito, 3, "carne intocada");
  assert.equal(pantry.prato_madrugada, 0, "comeu o sangue");
  // sem despensa: compra o par de sangue
  const v = fresh();
  L.startActivity(v, "studying", 6, T0, null, "biblioteca");
  const r = L.simulate(v, T0 + 4 * H, { coins: 500 }, {}, "sangue");
  const meal = r.events.find((e) => e.kind === "routine_meal");
  assert.ok(meal && L.ITEM_BY_ID.get(meal.data.item).diet === "sangue", JSON.stringify(meal));
});

// ═══ 03/12/2026: a comida dos DEUSES (o banquete do Céu) e a dieta de cada espécie ═══
test("deuses: todo prato da Raposa tem um par do Céu com os MESMOS números", () => {
  const skip = new Set(["id", "name", "diet"]);
  assert.equal(Object.keys(L.GOD_PAIRS).length, Object.keys(L.VAMPIRE_PAIRS).length);
  for (const [carne, [ceu]] of Object.entries(L.GOD_PAIRS)) {
    const a = L.ITEM_BY_ID.get(carne);
    const b = L.ITEM_BY_ID.get(ceu);
    assert.ok(a && b, carne);
    assert.equal(b.diet, "deus");
    for (const k of Object.keys(a)) if (!skip.has(k)) assert.deepEqual(b[k], a[k], `${ceu}.${k}`);
    assert.equal(L.slotOf(ceu), carne);
    assert.equal(L.forDiet(carne, "deus"), ceu);
    assert.equal(L.forDiet(ceu, "carne"), carne);
    assert.equal(L.forDiet(ceu, "sangue"), L.VAMPIRE_PAIRS[carne][0]);
    assert.equal(L.forDiet(L.VAMPIRE_PAIRS[carne][0], "deus"), ceu);
  }
  assert.ok(!Object.values(L.GOD_PAIRS).some(([, n]) => /néctar/i.test(n)), "néctar é o recurso dos minijogos, não comida do Empório");
});

test("deuses comem o banquete do Céu; monstros bebem sangue; humanos comem carne", () => {
  for (const sp of ["aurion", "morkhan", "kragor", "zephyra", "maru", "iris", "noctis", "aeryn", "varkos"]) assert.equal(L.dietOf(sp), "deus", sp);
  for (const sp of ["ciborgue", "cavaleiro", "golem", "garras", "brutamontes"]) assert.equal(L.dietOf(sp), "sangue", sp);
  for (const sp of ["sergio", "ekaterina"]) assert.equal(L.dietOf(sp), "carne", sp);
  const C = require("../../src/utils/meuMundoCharacters");
  for (const sp of C.SPECIES_IDS) assert.ok(L.dietOf(sp), `toda espécie tem dieta: ${sp}`);
  assert.equal(L.consume(fresh(), "salmao_legumes", T0 + 3 * H, "deus").code, "diet");
  assert.equal(L.consume(fresh(), "bolsa_sangue", T0 + 3 * H, "deus").code, "diet");
  assert.equal(L.consume(fresh(), "ambrosia_dourada", T0 + 3 * H, "carne").code, "diet");
  assert.ok(L.consume(fresh(), "ambrosia_dourada", T0 + 3 * H, "deus").ok);
  assert.ok(L.consume(fresh(), "agua_coco", T0 + 3 * H, "deus").ok, "água é de todos");
  const kit = L.starterFor("deus");
  for (const id of Object.keys(kit)) assert.ok(L.canEat(L.ITEM_BY_ID.get(id), "deus"), id);
  // a rotina do deus compra o par do Céu
  const v = fresh();
  L.startActivity(v, "studying", 6, T0, null, "biblioteca");
  const r = L.simulate(v, T0 + 4 * H, { coins: 500 }, {}, "deus");
  const meal = r.events.find((e) => e.kind === "routine_meal");
  assert.ok(meal && L.ITEM_BY_ID.get(meal.data.item).diet === "deus", JSON.stringify(meal));
});

test("VS7: a cozinha da Raposa é de Lúmen e os tônicos são do mundo (ids iguais)", () => {
  assert.equal(L.ITEM_BY_ID.get("salmao_legumes").name, "Truta dourada assada na Chama do Sol");
  assert.equal(L.ITEM_BY_ID.get("albumina").name, "Leite de Mamute");
  assert.equal(L.ITEM_BY_ID.get("whey").name, "Hidromel da Forja");
  assert.equal(L.ITEM_BY_ID.get("creatina").name, "Sal da Pedraverde");
  assert.equal(L.ITEM_BY_ID.get("bolsa_sangue").price, L.ITEM_BY_ID.get("salmao_legumes").price, "o par segue igual");
});
