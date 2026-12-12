// Simulador 3D, fatia A12 — invariantes de ledger, carteira e nota sob
// estratégias geradas (aleatórias, extremas e as 3 de referência).
const test = require("node:test");
const assert = require("node:assert/strict");

const E = require("../../src/politics/simulator/engine");
const Rules = require("../../src/politics/simulator/rules");
const Inv = require("../../src/politics/simulator/invariants");
const { fakeStatus } = require("../helpers/simFixture");

const M2 = Rules.modelFor("2027.2");
const ACTIONS = Object.keys(M2.ACTIONS);
const PROGRAMS = (Array.isArray(M2.PROGRAMS) ? M2.PROGRAMS.map((p) => p.key) : Object.keys(M2.PROGRAMS));

function rng(seed) { // mulberry32: estratégia reproduzível por semente
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Joga a temporada inteira; a decisão inválida que o gerador propuser cai na padrão (como a API faria: 400). */
function play(snapshot, gen, seed) {
  let st = E.initState(snapshot, seed, M2);
  let rejected = 0;
  while (st.month < M2.months) {
    let v = E.validateDecisions(gen(st), snapshot, st, M2);
    if (v.error) { rejected++; v = E.validateDecisions({}, snapshot, st, M2); }
    st = E.stepMonth(snapshot, st, v.decisions, M2);
  }
  return { st, rejected };
}

const snap = (over = {}) => { const s = E.snapshotFromStatus(fakeStatus({ hospital: true, ...over }), M2); assert.ok(!s.error, s.error); return s; };

function assertClean(snapshot, st, label) {
  const l = Inv.ledger(st);
  assert.deepEqual(l, [], `${label}: ledger ${JSON.stringify(l.slice(0, 3))}`);
  const r = E.scoreState(snapshot, st, M2);
  const sc = Inv.score(r, M2);
  assert.deepEqual(sc, [], `${label}: nota ${JSON.stringify(sc)}`);
  return r;
}

test("A12: 200 estratégias aleatórias × 48 meses — ledger fecha ao centavo e nota finita", () => {
  const s = snap();
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const gen = (st) => {
      const d = E.defaultDecisions(s);
      const shares = { ...d.shares };
      for (const k of Object.keys(shares)) if (k !== "maquina") shares[k] = Math.round(Math.max(0, shares[k] + (r() - 0.5) * 6) * 10) / 10;
      shares.maquina = Math.round((100 - Object.entries(shares).filter(([k]) => k !== "maquina").reduce((t, [, v]) => t + v, 0)) * 10) / 10;
      return {
        shares, taxDelta: Math.round((r() - 0.5) * 2 * M2.ECONOMY.maxTaxDelta),
        programs: PROGRAMS.filter(() => r() < 0.3), actions: ACTIONS.filter(() => r() < 0.2),
        eventChoice: st.pending ? (M2.EVENTS.find((e) => e.key === st.pending.key)?.options[0]?.key ?? null) : null,
      };
    };
    const { st } = play(s, gen, seed);
    assert.equal(st.month, M2.months);
    assertClean(s, st, `semente ${seed}`);
  }
});

test("A12: extremos (imposto no teto/piso, tudo ligado, nada ligado) e cidade sem dado não quebram as invariantes", () => {
  const cases = {
    teto: (s) => () => ({ ...E.defaultDecisions(s), taxDelta: M2.ECONOMY.maxTaxDelta, programs: PROGRAMS, actions: ACTIONS }),
    piso: (s) => () => ({ ...E.defaultDecisions(s), taxDelta: -M2.ECONOMY.maxTaxDelta }),
    nada: (s) => () => ({ ...E.defaultDecisions(s), programs: [], actions: [] }),
  };
  for (const [over, tag] of [[{}, "padrão"], [{ hospital: { dispo: 0.2, icsap: 60, leitos: 5 } }, "hospital ruim"]]) {
    const s = snap(over);
    for (const [k, mk] of Object.entries(cases)) {
      const { st } = play(s, mk(s), 42);
      assertClean(s, st, `${tag}/${k}`);
    }
  }
});

test("A12: as 3 estratégias de referência (austeridade, investimento, equilibrada) fecham e ficam distintas", () => {
  const s = snap();
  const base = E.defaultDecisions(s);
  const move = (from, to, pts) => { const sh = { ...base.shares }; sh[from] = Math.round((sh[from] - pts) * 10) / 10; sh[to] = Math.round((sh[to] + pts) * 10) / 10; return sh; };
  const strategies = {
    austeridade: () => ({ ...base, shares: move("obras", "maquina", 3), taxDelta: 0, programs: [] }),
    investimento: () => ({ ...base, shares: move("maquina", "obras", 3), taxDelta: 5, programs: PROGRAMS.slice(0, 3) }),
    equilibrada: () => ({ ...base, programs: PROGRAMS.slice(0, 1) }),
  };
  const res = {};
  for (const [k, gen] of Object.entries(strategies)) {
    const { st } = play(s, gen, 7);
    res[k] = { score: assertClean(s, st, k).score, cash: st.cashCents };
  }
  assert.equal(new Set(Object.values(res).map((r) => r.cash)).size, 3, JSON.stringify(res));
});

test("A12: adulterar o estado é detectado (caixa, corrente, conta nos dois sentidos, totais)", () => {
  const s = snap();
  const { st } = play(s, () => E.defaultDecisions(s), 3);
  const clone = () => JSON.parse(JSON.stringify(st));
  let x = clone(); x.cashCents += 1;
  assert.ok(Inv.ledger(x).some((v) => v.code === "caixa_diferente_do_ledger"));
  x = clone(); x.ledger[x.ledger.length - 2].entries[0].cents += 100;
  assert.ok(Inv.ledger(x).some((v) => v.code === "corrente_quebrada" || v.code === "saldo_inicial"));
  x = clone(); const e = x.ledger.at(-1).entries.find((y) => y.to === "caixa"); x.ledger.at(-1).entries.push({ from: "caixa", to: e.from, cents: 1 });
  assert.ok(Inv.ledger(x).some((v) => v.code === "conta_nos_dois_sentidos"));
  x = clone(); x.ledgerTotals[Object.keys(x.ledgerTotals)[0]] += 5;
  assert.ok(Inv.ledger(x).some((v) => v.code === "totais_nao_reconciliam"));
  x = clone(); x.cashCents = 0.5;
  assert.ok(Inv.ledger(x).some((v) => v.code === "caixa_nao_inteiro"));
  assert.deepEqual(Inv.ledger({ cashCents: null }), []); // 2027.1 não tem ledger
});

test("A12: carteira — legítimo nunca negativo, irregular só de dilema e nunca gasto, sinais certos", () => {
  const ok = [
    { id: 1, kind: "salario", class: "legitimo", cents: "5000000" },
    { id: 2, kind: "compra", class: "legitimo", cents: "-4000000" },
    { id: 3, kind: "dilema", class: "irregular", cents: "900000" },
  ];
  assert.deepEqual(Inv.wallet(ok), []);
  assert.ok(Inv.wallet([...ok, { id: 4, kind: "compra", class: "legitimo", cents: "-2000000" }]).some((v) => v.code === "legitimo_negativo"));
  assert.ok(Inv.wallet([...ok, { id: 4, kind: "compra", class: "irregular", cents: "-1" }]).some((v) => v.code === "irregular_fora_de_dilema"));
  assert.ok(Inv.wallet([...ok, { id: 4, kind: "salario", class: "legitimo", cents: "-1" }]).some((v) => v.code === "sinal_errado"));
  assert.ok(Inv.wallet([{ id: 1, kind: "dilema", class: "legitimo", cents: "1" }]).some((v) => v.code === "dilema_como_legitimo"));
  assert.ok(Inv.wallet([{ id: 1, kind: "salario", class: "legitimo", cents: "1.5" }]).some((v) => v.code === "centavos_nao_inteiros"));
});

test("A12: nota — NaN, infinito e bruto fora da faixa são pegos", () => {
  assert.deepEqual(Inv.score({ score: 10, gross: 12 }, M2), []);
  assert.ok(Inv.score({ score: NaN, gross: 1 }, M2).length);
  assert.ok(Inv.score({ score: 1, gross: Infinity }, M2).length);
  assert.ok(Inv.score({ score: 1, gross: 1e6 }, M2).some((v) => v.code === "bruto_fora_da_faixa"));
  assert.ok(Inv.score({ score: 5, gross: 1 }, M2).some((v) => v.code === "nota_acima_do_bruto"));
});
