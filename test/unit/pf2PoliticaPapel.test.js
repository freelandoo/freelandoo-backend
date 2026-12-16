// Separação de Política e Fitness — PF2: a Política atrás do papel do processo.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

// App de mentira: anota caminho e o handler montado (para saber se é o 503).
function mounted(role, env = {}) {
  const calls = [];
  const app = {
    use: (p, h) => calls.push({ p: typeof p === "string" ? p : "(mw)", h }),
    get: (p) => calls.push({ p: `GET ${p}` }),
  };
  require("../../src/routes")(app, { role, env });
  return calls;
}
const paths = (calls) => calls.map((c) => c.p);
const politicsHandler = (calls) => calls.find((c) => c.p === "/politics").h;

test("papel politica: só /health, /ready e /politics (rotas de verdade)", () => {
  const calls = mounted("politica");
  assert.deepStrictEqual(paths(calls), ["GET /health", "GET /ready", "/politics"]);
  assert.strictEqual(politicsHandler(calls), require("../../src/routes/politics.routes"));
});

test("papel fitness (até a PF3): só /health e /ready", () => {
  assert.deepStrictEqual(paths(mounted("fitness")), ["GET /health", "GET /ready"]);
});

test("all/site sem SPLIT_OUT: /politics de verdade, na mesma posição de antes", () => {
  for (const role of ["all", "site"]) {
    const calls = mounted(role);
    const p = paths(calls);
    assert.strictEqual(politicsHandler(calls), require("../../src/routes/politics.routes"), role);
    const i = p.indexOf("/politics");
    assert.deepStrictEqual(p.slice(i - 1, i + 2), ["/me/blocks", "/politics", "/events"], role);
  }
});

test("site com SPLIT_OUT=politica: /politics vira 503 explicado, resto igual", () => {
  const normal = mounted("site");
  const split = mounted("site", { SPLIT_OUT: "politica" });
  assert.deepStrictEqual(paths(split), paths(normal), "mesmos caminhos, mesma ordem");
  const h = politicsHandler(split);
  assert.notStrictEqual(h, require("../../src/routes/politics.routes"));
  const res = {
    headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  };
  h({}, res);
  assert.strictEqual(res.code, 503);
  assert.strictEqual(res.body.error, "module_split_out");
  assert.strictEqual(res.body.module, "politica");
  assert.ok(res.headers["Retry-After"]);
});

test("SPLIT_OUT=fitness não tira a Política; valor desconhecido é ignorado", () => {
  const politics = require("../../src/routes/politics.routes");
  assert.strictEqual(politicsHandler(mounted("site", { SPLIT_OUT: "fitness" })), politics);
  assert.strictEqual(politicsHandler(mounted("all", { SPLIT_OUT: "politca" })), politics);
});

test("index.js: sweeper e relógio da Política atrás de runsModule; aviso de SPLIT_OUT", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../index.js"), "utf8");
  const gate = src.indexOf('runsModule(processRole, "politica")');
  const siteOnly = src.indexOf("if (!processRoleUtil.runsSite(processRole)) return;");
  assert.ok(gate > 0 && siteOnly > gate, "bloco da Política antes do corte do site");
  const sweeper = src.indexOf('require("./src/services/PoliticsService").startSweeper()');
  const clock = src.indexOf('require("./src/services/PoliticsSimulatorService").startClock()');
  assert.ok(sweeper > gate && sweeper < siteOnly, "sweeper dentro do bloco");
  assert.ok(clock > gate && clock < siteOnly, "relógio dentro do bloco");
  assert.strictEqual(src.split("PoliticsService\").startSweeper()").length, 2, "uma chamada só");
  assert.strictEqual(src.split("startClock()").length, 2, "uma chamada só");
  assert.ok(src.includes('"split_out.unknown"'));
});
