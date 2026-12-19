"use strict";
// PF5b (separação): Política e Fitness quase não acordam sozinhos.
// Academias = sincronização só manual; academy_fees e varredor da Política =
// 1×/semana.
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
