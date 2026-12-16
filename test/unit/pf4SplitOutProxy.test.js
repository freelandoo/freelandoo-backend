// Separação de Política e Fitness — PF4: o site encaminha o módulo que saiu.
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const express = require("express");

const { splitOutProxy, getSplitProxyTargets, findTarget } = require("../../src/middlewares/splitOutProxy");
const { POLITICS_PATHS, FITNESS_PATHS } = require("../../src/routes");

const PATHS = { politica: POLITICS_PATHS, fitness: FITNESS_PATHS };

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}
const urlOf = (srv) => `http://127.0.0.1:${srv.address().port}`;

// Serviço de mentira: devolve o que recebeu (método, url, cabeçalhos, corpo).
function echoUpstream() {
  return listen((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      res.setHeader("content-type", "application/json");
      res.setHeader("x-upstream", "sim");
      res.statusCode = req.url.includes("status=201") ? 201 : 200;
      res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body: body.toString("base64") }));
    });
  });
}

function siteApp(env) {
  const app = express();
  app.set("trust proxy", 1);
  app.use((req, res, next) => {
    req.requestId = "rid-teste";
    next();
  });
  const proxy = splitOutProxy({ role: "site", env, pathsByModule: PATHS });
  if (proxy) app.use(proxy);
  app.use(express.json());
  app.use((req, res) => res.status(299).json({ local: true, path: req.path }));
  return app;
}

function call(srv, { method = "GET", path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${urlOf(srv)}${path}`, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("latin1");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("sem SPLIT_OUT ou sem URL: nenhum alvo (all idêntico a hoje; 503 continua nas rotas)", () => {
  assert.deepStrictEqual(getSplitProxyTargets({ role: "all", env: {}, pathsByModule: PATHS }), []);
  assert.deepStrictEqual(
    getSplitProxyTargets({ role: "all", env: { POLITICA_SERVICE_URL: "http://x:1" }, pathsByModule: PATHS }),
    [],
    "URL sem SPLIT_OUT não liga nada"
  );
  assert.deepStrictEqual(getSplitProxyTargets({ role: "site", env: { SPLIT_OUT: "politica" }, pathsByModule: PATHS }), []);
  assert.strictEqual(splitOutProxy({ role: "all", env: {}, pathsByModule: PATHS }), null);
  assert.deepStrictEqual(
    getSplitProxyTargets({ role: "site", env: { SPLIT_OUT: "fitness", FITNESS_SERVICE_URL: "ftp://x" }, pathsByModule: PATHS }),
    [],
    "URL inválida = como sem URL"
  );
});

test("só o site encaminha: jogo e o próprio módulo nunca", () => {
  const env = { SPLIT_OUT: "politica,fitness", POLITICA_SERVICE_URL: "http://p:1", FITNESS_SERVICE_URL: "http://f:1" };
  for (const role of ["jogo", "politica", "fitness"]) {
    assert.deepStrictEqual(getSplitProxyTargets({ role, env, pathsByModule: PATHS }), [], role);
  }
  const t = getSplitProxyTargets({ role: "all", env, pathsByModule: PATHS });
  assert.deepStrictEqual(t.map((x) => x.mod), ["politica", "fitness"]);
});

test("casamento de caminho igual ao app.use (fronteira de segmento, sem caixa)", () => {
  const t = getSplitProxyTargets({
    role: "site",
    env: { SPLIT_OUT: "politica,fitness", POLITICA_SERVICE_URL: "http://p:1", FITNESS_SERVICE_URL: "http://f:1" },
    pathsByModule: PATHS,
  });
  const mod = (p) => findTarget(t, p)?.mod || null;
  assert.strictEqual(mod("/politics"), "politica");
  assert.strictEqual(mod("/Politics/sim/x"), "politica");
  assert.strictEqual(mod("/politicsx"), null);
  for (const p of FITNESS_PATHS) {
    assert.strictEqual(mod(p), "fitness", p);
    assert.strictEqual(mod(`${p}/abc`), "fitness", p);
  }
  assert.strictEqual(mod("/me/training-queue/1"), "fitness");
  assert.strictEqual(mod("/academies/9/media"), "fitness");
  assert.strictEqual(mod("/me/blocks"), null);
  assert.strictEqual(mod("/"), null);
  assert.strictEqual(mod("/classificacao"), null);
  assert.strictEqual(mod("/me/academiesx"), null);
});

test("encaminha método, query, cabeçalhos, corpo JSON e multipart intactos; resposta e status voltam", async (t) => {
  const up = await echoUpstream();
  const site = await listen(siteApp({ SPLIT_OUT: "politica,fitness", POLITICA_SERVICE_URL: urlOf(up), FITNESS_SERVICE_URL: urlOf(up) }));
  t.after(() => {
    up.close();
    site.close();
  });

  const r1 = await call(site, {
    method: "POST",
    path: "/politics/sim?x=1&status=201",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer abc",
      "x-forwarded-for": "6.6.6.6, 1.2.3.4",
      "x-forwarded-host": "falso",
    },
    body: JSON.stringify({ a: 1 }),
  });
  assert.strictEqual(r1.status, 201);
  assert.strictEqual(r1.headers["x-upstream"], "sim");
  assert.strictEqual(r1.json.method, "POST");
  assert.strictEqual(r1.json.url, "/politics/sim?x=1&status=201");
  assert.strictEqual(Buffer.from(r1.json.body, "base64").toString(), '{"a":1}', "corpo JSON não foi consumido pelo site");
  assert.strictEqual(r1.json.headers.authorization, "Bearer abc");
  assert.strictEqual(r1.json.headers["x-forwarded-for"], "1.2.3.4", "só o IP apurado pelo site (trust proxy 1)");
  assert.notStrictEqual(r1.json.headers["x-forwarded-host"], "falso");
  assert.strictEqual(r1.json.headers["x-forwarded-proto"], "http");
  assert.strictEqual(r1.json.headers["x-request-id"], "rid-teste");
  assert.strictEqual(r1.json.headers.host, new URL(urlOf(up)).host);

  // Multipart binário (foto da academia): bytes idênticos.
  const boundary = "----pf4";
  const bin = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x10, 0x80, 0xfe]);
  const mp = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
    bin,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const r2 = await call(site, {
    method: "POST",
    path: "/academies/7/media",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": mp.length },
    body: mp,
  });
  assert.strictEqual(r2.status, 200);
  assert.ok(Buffer.from(r2.json.body, "base64").equals(mp), "multipart byte a byte");

  // Chave de parceiro passa.
  const r3 = await call(site, { path: "/partner/v1/members", headers: { "x-partner-key": "k1" } });
  assert.strictEqual(r3.json.headers["x-partner-key"], "k1");

  // Fora dos caminhos do módulo: segue local.
  const r4 = await call(site, { path: "/me/blocks" });
  assert.strictEqual(r4.status, 299);
});

test("serviço fora do ar = 502; sem resposta no prazo = 504", async (t) => {
  const dead = await listen(() => {});
  const deadUrl = urlOf(dead);
  await new Promise((r) => dead.close(r));
  const slow = await listen(() => {}); // nunca responde
  const site = await listen(
    siteApp({
      SPLIT_OUT: "politica,fitness",
      POLITICA_SERVICE_URL: deadUrl,
      FITNESS_SERVICE_URL: urlOf(slow),
      SPLIT_PROXY_TIMEOUT_MS: "300",
    })
  );
  t.after(() => {
    slow.closeAllConnections?.();
    slow.close();
    site.close();
  });
  const r1 = await call(site, { path: "/politics/x" });
  assert.strictEqual(r1.status, 502);
  assert.strictEqual(r1.json.error, "module_unreachable");
  assert.strictEqual(r1.json.module, "politica");
  const r2 = await call(site, { path: "/fitness/x" });
  assert.strictEqual(r2.status, 504);
  assert.strictEqual(r2.json.error, "module_timeout");
});

test("app.js monta o proxy antes do express.json()", () => {
  const src = require("node:fs").readFileSync(require.resolve("../../src/app.js"), "utf8");
  const iProxy = src.indexOf("splitOutProxy(");
  const iJson = src.indexOf("express.json({");
  const iRate = src.indexOf('rateLimit").global');
  assert.ok(iRate > 0 && iProxy > iRate && iJson > iProxy);
});
