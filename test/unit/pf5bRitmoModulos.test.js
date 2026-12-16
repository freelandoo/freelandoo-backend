"use strict";
// PF5b (separação): Política e Fitness quase não acordam sozinhos.
// Academias = sincronização só manual; academy_fees e varredor da Política =
// 1×/semana; relógio do Simulador = 1×/dia (00:05 SP), nova tentativa só se o
// lote do dia não fechou.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const ms = require("../../src/utils/moduleSchedule");

const ROOT = path.join(__dirname, "..", "..");

test("envMs: padrão, inteiro válido, lixo e limites", () => {
  assert.strictEqual(ms.envMs("X", ms.WEEK_MS, {}), ms.WEEK_MS);
  assert.strictEqual(ms.envMs("X", 5, { X: "600000" }), 600000);
  assert.strictEqual(ms.envMs("X", 5, { X: "10 min" }), 5);
  assert.strictEqual(ms.envMs("X", 5, { X: "1000" }), 5); // < 1 min
  assert.strictEqual(ms.envMs("X", 5, { X: String(2 ** 31) }), 5); // > teto do timer
  assert.strictEqual(ms.WEEK_MS, 604800000);
  assert.ok(ms.WEEK_MS < 2 ** 31 - 1);
});

test("academias: sincronização automática só com ACADEMY_SYNC_AUTO=on", () => {
  assert.strictEqual(ms.academySyncAuto({}), false);
  assert.strictEqual(ms.academySyncAuto({ ACADEMY_SYNC_AUTO: "off" }), false);
  assert.strictEqual(ms.academySyncAuto({ ACADEMY_SYNC_AUTO: " ON " }), true);
  assert.strictEqual(ms.academyFeesEnabled({}), true);
  assert.strictEqual(ms.academyFeesEnabled({ ACADEMY_FEES_SWEEP: "off" }), false);
});

test("relógio do simulador: diário por padrão; interval volta aos 10 min", () => {
  assert.strictEqual(ms.simClockMode({}), "daily");
  assert.strictEqual(ms.simClockMode({ POLITICS_SIM_CLOCK: "interval" }), "interval");
  assert.strictEqual(ms.simClockMode({ POLITICS_SIM_CLOCK: "on" }), "daily");
});

test("index.js: varredor das academias atrás de ACADEMY_SYNC_AUTO; academy_fees semanal", () => {
  const src = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.match(src, /if \(moduleSchedule\.academySyncAuto\(\)\) require\("\.\/src\/services\/AcademySyncService"\)\.startSweeper\(\);/);
  assert.match(src, /envMs\("ACADEMY_FEES_EVERY_MS", moduleSchedule\.WEEK_MS\)/);
  assert.doesNotMatch(src, /everyMs: 10 \* 60 \* 1000 \}\);\s*\n\s*\}\s*\n\s*\/\/ Daqui para baixo/);
});

test("Política: varredor semanal por padrão", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "services", "PoliticsService.js"), "utf8");
  assert.match(src, /envMs\("POLITICS_SWEEPER_EVERY_MS", WEEK_MS\)/);
});

test("ADM: rotas de sincronização antes de /:id_payout", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "routes", "academyFeeAdmin.routes.js"), "utf8");
  const a = src.indexOf('router.get("/sync"');
  const b = src.indexOf('router.post("/sync/:id_academy"');
  const c = src.indexOf('router.post("/:id_payout/paid"');
  assert.ok(a > 0 && b > 0 && c > b && c > a);
  assert.match(src.slice(b, src.indexOf("\n", b)), /\.\.\.admin/);
});

test("ADM: id inválido = 404 sem tocar no banco", async () => {
  const Sync = require("../../src/services/AcademySyncService");
  const r = await Sync.adminSyncNow("nao-e-uuid");
  assert.strictEqual(r.statusCode, 404);
});

test("simulador: próxima 00:05 de São Paulo", () => {
  const Svc = require("../../src/services/PoliticsSimulatorService");
  // 16/12 23:00 em SP (UTC-3) = 17/12 02:00 UTC → faltam 1 h 05 min
  assert.strictEqual(Svc.msUntilNextLocalTick(new Date("2026-12-17T02:00:00Z")), 65 * 60_000);
  // 00:04 SP → falta 1 min; 00:05 em ponto → amanhã
  assert.strictEqual(Svc.msUntilNextLocalTick(new Date("2026-12-17T03:04:00Z")), 60_000);
  assert.strictEqual(Svc.msUntilNextLocalTick(new Date("2026-12-17T03:05:00Z")), 24 * 3600_000);
});

test("simulador: reagenda para a meia-noite se fechou; 10 min se sobrou sessão ou falhou", async (t) => {
  const Svc = require("../../src/services/PoliticsSimulatorService");
  const orig = { tick: Svc.tick, sched: Svc._scheduleDaily, timer: Svc._timer };
  const seen = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const outs = [{ busy: false, pending: false }, { busy: false, pending: true }, { busy: true, pending: true }, null];
    Svc.tick = async () => {
      const o = outs.shift();
      if (o === null) throw new Error("banco fora");
      return o;
    };
    const real = orig.sched.bind(Svc);
    Svc._scheduleDaily = (delay) => {
      seen.push(delay);
      if (seen.length <= 4) real(delay);
    };
    Svc._scheduleDaily(90_000);
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(seen[seen.length - 1]);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    }
    assert.strictEqual(seen[0], 90_000);
    assert.ok(seen[1] > 10 * 60_000 || seen[1] === Svc.msUntilNextLocalTick(), "fechou → próxima 00:05");
    assert.deepStrictEqual(seen.slice(2), [10 * 60_000, 10 * 60_000, 10 * 60_000]);
  } finally {
    t.mock.timers.reset();
    Svc.tick = orig.tick;
    Svc._scheduleDaily = orig.sched;
    Svc._timer = orig.timer;
  }
});
