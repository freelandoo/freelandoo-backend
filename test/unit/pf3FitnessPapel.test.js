// Separação de Política e Fitness — PF3: o Fitness atrás do papel do processo.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const R = (n) => require(`../../src/routes/${n}`);
const REAL = () => ({
  "/partner/v1": R("partner.routes"),
  "/academy-onboarding": R("academyOnboarding.routes"),
  "/admin/academy-payouts": R("academyFeeAdmin.routes"),
  "/": R("academy.routes"),
  "/fitness": R("fitness.routes"),
  "/workouts": R("workout.routes"),
});

// App de mentira: anota caminho (lista vira "a|b") e o handler montado.
function mounted(role, env = {}) {
  const calls = [];
  const app = {
    use: (p, h) => calls.push({ p: Array.isArray(p) ? p.join("|") : typeof p === "string" ? p : "(mw)", h }),
    get: (p) => calls.push({ p: `GET ${p}` }),
  };
  require("../../src/routes")(app, { role, env });
  return calls;
}
const paths = (calls) => calls.map((c) => c.p);
const fitnessCalls = (calls) => {
  const real = new Set(Object.values(REAL()));
  return calls.filter((c) => real.has(c.h));
};

test("papel fitness: só /health, /ready e as rotas do Fitness, na ordem de hoje", () => {
  const calls = mounted("fitness");
  assert.deepStrictEqual(paths(calls), [
    "GET /health", "GET /ready",
    "/partner/v1", "/academy-onboarding", "/admin/academy-payouts", "/", "/fitness", "/workouts",
  ]);
  const real = REAL();
  for (const c of calls.slice(2)) assert.strictEqual(c.h, real[c.p], c.p);
});

test("all/site sem SPLIT_OUT: as rotas do Fitness de verdade, na mesma ordem relativa do papel fitness", () => {
  const fit = paths(mounted("fitness")).slice(2);
  for (const role of ["all", "site"]) {
    const calls = mounted(role);
    assert.deepStrictEqual(paths(fitnessCalls(calls)), fit, role);
    // vizinhos de sempre (a posição não mudou)
    const p = paths(calls);
    const i = p.indexOf("/partner/v1");
    assert.deepStrictEqual(p.slice(i - 1, i + 3), ["/events", "/partner/v1", "/academy-onboarding", "/admin/message-reports"], role);
    const j = p.lastIndexOf("/");
    assert.strictEqual(calls[j].h, R("academy.routes"), role);
    assert.deepStrictEqual(p.slice(j, j + 4), ["/", "/fitness", "/workouts", "/classificacao"], role);
  }
});

test("site com SPLIT_OUT=fitness: 503 explicado só nos caminhos do Fitness, nada em \"/\"", () => {
  const calls = mounted("site", { SPLIT_OUT: "fitness" });
  assert.strictEqual(fitnessCalls(calls).length, 0);
  const academy = R("academy.routes");
  assert.ok(!calls.some((c) => c.h === academy));
  const { FITNESS_PATHS } = require("../../src/routes");
  const blocked = calls.filter((c) => c.h && c.h.name === "splitOutUnavailableHandler");
  const got = blocked.flatMap((c) => c.p.split("|")).sort();
  assert.deepStrictEqual(got, [...FITNESS_PATHS].sort());
  assert.ok(!got.includes("/"), "o 503 nunca é montado em /");
  const res = {
    headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  blocked[0].h({}, res);
  assert.strictEqual(res.code, 503);
  assert.strictEqual(res.body.module, "fitness");
  // A Política continua de verdade no site
  assert.strictEqual(calls.find((c) => c.p === "/politics").h, R("politics.routes"));
});

test("papel politica não monta nada do Fitness", () => {
  const p = paths(mounted("politica"));
  for (const x of ["/partner/v1", "/fitness", "/workouts", "/"]) assert.ok(!p.includes(x), x);
});

test("index.js: jobs do Fitness só no bloco runsModule(fitness), fora do trecho só-do-site", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8");
  const block = src.indexOf('runsModule(processRole, "fitness")');
  const siteOnly = src.indexOf("if (!processRoleUtil.runsSite(processRole)) return;");
  assert.ok(block > 0 && siteOnly > block);
  for (const needle of ["AcademySyncService\").startSweeper()", "seedTacoFoods(", 'jobs.every("academy_fees"']) {
    const i = src.indexOf(needle);
    assert.ok(i > block && i < siteOnly, needle);
    assert.strictEqual(src.indexOf(needle, i + 1), -1, `${needle} só uma vez`);
  }
});
