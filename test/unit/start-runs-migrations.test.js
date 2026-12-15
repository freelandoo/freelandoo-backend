// Guarda (2026-11-11): o boot de produção precisa rodar as migrations.
// Com ignore-scripts=true no .npmrc (segurança 0B) o npm pula `prestart` em silêncio;
// foi assim que as migs 436–444 ficaram sem rodar e o fim de luta quebrou em produção.
const test = require("node:test");
const assert = require("node:assert");
const pkg = require("../../package.json");

const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..", "..");

// Auditoria global F6a: o start virou `node scripts/start.js` (Node recebe o SIGTERM);
// ele roda run-migrations.js, aborta se falhar, e só então carrega index.js.
test("npm start roda as migrations antes do servidor (sem depender de prestart)", () => {
  assert.strictEqual(pkg.scripts.start, "node scripts/start.js");
  assert.strictEqual(pkg.scripts.prestart, undefined);
  const src = fs.readFileSync(path.join(root, "scripts", "start.js"), "utf8");
  const mig = src.indexOf("run-migrations.js");
  const idx = src.indexOf('"index.js"');
  assert.ok(mig > 0 && idx > mig, "migrations antes do index.js");
  assert.match(src, /if \(r\.status !== 0\) process\.exit/);
});

test("contêiner e Railway sobem pelo Node direto (sem npm/sh engolindo o SIGTERM)", () => {
  const railway = JSON.parse(fs.readFileSync(path.join(root, "railway.json"), "utf8"));
  assert.strictEqual(railway.deploy.startCommand, "node scripts/start.js");
  const docker = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
  assert.match(docker, /^CMD \["node", "scripts\/start\.js"\]$/m);
});
