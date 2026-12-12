// Simulador 3D, fatia A1: relógio 48/D com corte à meia-noite de São Paulo
// e rulesVersion congelada por temporada.
const test = require("node:test");
const assert = require("node:assert/strict");

const { seasonOf, targetMonth, daysElapsed, monthAtDay, dayDelta } = require("../../src/politics/simulator/season");
const Rules = require("../../src/politics/simulator/rules");

/** Instante UTC de dia/hora civis em SP (UTC−3 desde 2019). */
const sp = (y, m, d, h = 0, min = 0) => new Date(Date.UTC(y, m - 1, d, h + 3, min));

/** Joga a temporada inteira tique a tique (uma meia-noite por vez) e devolve os meses de cada dia. */
function playSeason(y, m) {
  const s = seasonOf(sp(y, m, 1, 12));
  const marks = [];
  for (let d = 1; d <= s.days; d++) marks.push(targetMonth(s, sp(y, m, d, 0, 0)));
  marks.push(targetMonth(s, s.endsAt));
  return { s, marks };
}

for (const [y, m, D, label] of [
  [2027, 2, 28, "fevereiro normal"],
  [2028, 2, 29, "fevereiro bissexto"],
  [2027, 4, 30, "mês de 30 dias"],
  [2027, 1, 31, "mês de 31 dias"],
  [2026, 12, 31, "dezembro (virada de ano)"],
]) {
  test(`relógio: ${label} fecha em exatamente 48 meses, sem perder o último dia`, () => {
    const { s, marks } = playSeason(y, m);
    assert.equal(s.days, D);
    assert.equal(marks[0], 0, "começa no mês 0");
    assert.equal(marks.at(-1), 48, "a virada do mês fecha nos 48");
    for (let i = 1; i < marks.length; i++) {
      assert.ok(marks[i] >= marks[i - 1], "nunca volta");
      assert.ok(marks[i] - marks[i - 1] <= Math.ceil(48 / D), "passo de no máximo ⌈48/D⌉");
      assert.ok(marks[i] - marks[i - 1] >= Math.floor(48 / D), "passo de no mínimo ⌊48/D⌋");
    }
    // acumulador: a soma dos passos diários é 48, sem resto perdido
    let sum = 0;
    for (let k = 1; k <= D; k++) sum += dayDelta(k, D);
    assert.equal(sum, 48);
    assert.equal(daysElapsed(s, s.endsAt), D);
  });
}

test("relógio: o mês só anda na meia-noite local (23:59 ainda é o dia anterior)", () => {
  const s = seasonOf(sp(2027, 1, 10));
  assert.equal(s.id, "2027-01");
  assert.equal(s.startsAt.toISOString(), "2027-01-01T03:00:00.000Z");
  assert.equal(targetMonth(s, sp(2027, 1, 1, 23, 59)), 0);
  assert.equal(targetMonth(s, sp(2027, 1, 2, 0, 0)), monthAtDay(1, 31));
  assert.equal(targetMonth(s, sp(2027, 1, 31, 23, 59)), monthAtDay(30, 31));
  assert.ok(monthAtDay(30, 31) < 48, "o último dia ainda vale meses");
  assert.equal(targetMonth(s, sp(2027, 2, 1, 0, 0)), 48);
  // 31/12 22:00 em SP = 01/01 01:00 UTC → ainda dezembro
  assert.equal(seasonOf(new Date("2027-01-01T01:00:00Z")).id, "2026-12");
});

test("relógio: antes do início = 0; depois do fim = 48", () => {
  const s = seasonOf(sp(2027, 3, 15));
  assert.equal(targetMonth(s, sp(2027, 2, 27)), 0);
  assert.equal(targetMonth(s, sp(2027, 6, 1)), 48);
});

test("rulesVersion: versão congelada é resolvida; desconhecida é erro, nunca a atual em silêncio", () => {
  assert.equal(Rules.CURRENT, "2027.2");
  assert.equal(Rules.modelFor("2027.2").VERSION, "2027.2");
  assert.equal(Rules.modelFor("2027.1").VERSION, "2027.1");
  assert.throws(() => Rules.modelFor("2099.9"), /modelo desconhecido/);
  assert.ok(Rules.versions().includes(Rules.CURRENT));
});
