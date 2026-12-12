// test/unit/politicsSimDevelopment.test.js — RPG A4: desenvolvimento do setor (puro).
const test = require("node:test");
const assert = require("node:assert/strict");
const Development = require("../../src/politics/simulator/development");
const Career = require("../../src/politics/simulator/career");
const WorldEvents = require("../../src/politics/simulator/worldEvents");
const M2 = require("../../src/politics/simulator/model-2027-2");
const M1 = require("../../src/politics/simulator/model");

const D = M2.DEVELOPMENT;

/** Roda uma sequência de qualidades num prédio, como o commitMonth faz. */
function run(qs, qLevel = 3) {
  let e;
  const trail = [];
  const log = [];
  qs.forEach((q, month) => {
    trail.push(q);
    e = Development.stepBuilding(e, { q, trail: trail.slice(-4), qLevel, month }, D);
    log.push(e && { ...e });
  });
  return { e, log };
}

test("semente: meio do nível de qualidade, sem mudança registrada", () => {
  const { e } = run([0.5], 3);
  assert.equal(e.points, 2500);
  assert.equal(e.level, 3);
  assert.equal(e.last, null);
});

test("sem dado nenhum = nada (cinza)", () => {
  const { e } = run([null, null]);
  assert.equal(e, undefined);
  const { e: e2 } = run([0.5, null, null], 3);
  assert.equal(e2.points, 2500);
});

test("ganho só por resultado: qualidade acima da marca paga", () => {
  const { e } = run([0.5, 0.53, 0.56], 3);
  assert.equal(e.points, 2500 + 600);
  assert.equal(e.level, 4);
  assert.equal(e.last.dir, "sobe");
  assert.equal(e.last.from, 3);
  assert.equal(e.last.to, 4);
  assert.equal(e.last.cause_key, "sim3dDev_resultado_melhorou");
  assert.equal(e.last.month, 2);
});

test("oscilação curta não paga duas vezes e não tira pontos", () => {
  const { e } = run([0.5, 0.55, 0.52, 0.55, 0.53, 0.55], 3);
  assert.equal(e.points, 2500 + 500);
});

test("queda persistente (2 meses seguidos) tira pontos e pode regredir; recuperação volta a pagar", () => {
  const { e, log } = run([0.5, 0.48, 0.45, 0.42, 0.42, 0.47], 3);
  // mês 1: só 1 queda → nada; mês 2: 2 quedas → perde (0.5−0.45)×10000 = 500; mês 3: perde mais 300.
  assert.equal(log[1].points, 2500);
  assert.equal(log[2].points, 2000);
  assert.equal(log[3].points, 1700);
  assert.equal(log[3].level, 2);
  assert.equal(log[3].last.dir, "cai");
  assert.equal(log[3].last.cause_key, "sim3dDev_queda_persistente");
  assert.equal(log[4].points, 1700); // estável: nada
  assert.equal(e.points, 2200); // recuperou 0.05 acima da marca baixa
  assert.equal(e.level, 3);
});

test("teto e piso de pontos; nível 5 sem próximo", () => {
  const { e } = run([0.0, 1.0], 1);
  assert.equal(e.points, D.maxPoints);
  assert.equal(e.level, 5);
  const v = Development.view({ dev: { hospital: e } }, "hospital", M2);
  assert.equal(v.next_level, null);
  assert.equal(v.label, "Excelência");
  assert.equal(v.level_start, 4000);
});

test("view: forma do contrato; semente quando o estado ainda não tem dev; 2027.1 = null", () => {
  const v = Development.view({}, "hospital", M2, { quality: 0.5, qualityLevel: 3 });
  assert.deepEqual(v, { points: 2500, level_start: 2000, next_level: 3000, level: 3, label: "Desenvolvido", last_change: null });
  assert.equal(Development.view({}, "hospital", M2, { quality: null, qualityLevel: null }), null);
  assert.equal(Development.view({ dev: { hospital: { points: 1, level: 1 } } }, "hospital", M1), null);
});

test("XP: uma vez por temporada × prédio × nível; teto da temporada", () => {
  const C = M2.CAREER;
  const ups = Development.ups({ hospital: 2, escola: 3 }, { hospital: 4, escola: 2, saude_nova: 1 });
  assert.deepEqual(ups, [{ building: "hospital", level: 3 }, { building: "hospital", level: 4 }]);
  const cand = Career.stepMilestones({ season: "2052-12", from: 5, to: 6, months: 48, devUps: ups }, C).filter((m) => m.code === "setor_subiu");
  assert.deepEqual(cand.map((m) => m.dedup_key), ["marco:setor:2052-12:hospital:3", "marco:setor:2052-12:hospital:4"]);
  assert.ok(cand.every((m) => m.xp === C.milestones.setor_subiu.xp));
  const capped = Career.capMilestones(cand, { setor_subiu: C.milestones.setor_subiu.cap - 1 }, C);
  assert.equal(capped.length, 1);
  // Regressão não gera candidato.
  assert.deepEqual(Development.ups({ hospital: 4 }, { hospital: 3 }), []);
});

test("balões: subida = melhora, queda = atenção, no mês e no seguinte", () => {
  const state = { dev: {
    hospital: { points: 3100, level: 4, last: { dir: "sobe", from: 3, to: 4, cause_key: "sim3dDev_resultado_melhorou", cause: "resultado_melhorou", month: 9 } },
    escola: { points: 1700, level: 2, last: { dir: "cai", from: 3, to: 2, cause_key: "sim3dDev_queda_persistente", cause: "queda_persistente", month: 10 } },
    bairros: { points: 2500, level: 3, last: { dir: "sobe", from: 2, to: 3, month: 4 } },
  } };
  const ch = Development.recentChanges(state, 10, WorldEvents.EVENT_WINDOW);
  assert.deepEqual(ch.map((c) => c.building).sort(), ["escola", "hospital"]);
  const ev = WorldEvents.worldEvents({ month: 10, development: ch });
  const h = ev.find((e) => e.building === "hospital");
  const s = ev.find((e) => e.building === "escola");
  assert.equal(h.severity, "melhora");
  assert.equal(h.text_key, "sim3dEvt_setor_subiu");
  assert.equal(h.params.to, 4);
  assert.equal(s.severity, "atencao");
  assert.equal(s.text_key, "sim3dEvt_setor_caiu");
  assert.equal(s.valid_until_month, 11);
});

test("determinístico: mesma trilha = mesmos pontos", () => {
  const qs = [0.31, 0.33, 0.35, 0.34, 0.32, 0.3, 0.36, 0.4];
  assert.deepEqual(run(qs, 2).log, run(qs, 2).log);
});
