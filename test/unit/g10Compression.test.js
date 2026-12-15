const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const zlib = require("node:zlib");
const express = require("express");
const { compressResponses } = require("../../src/middlewares/compressResponses");

function makeApp() {
  const app = express();
  app.use(compressResponses());
  const big = { items: Array.from({ length: 300 }, (_, i) => ({ id: i, name: `categoria ${i}` })) };
  app.get("/big", (req, res) => res.json(big));
  app.get("/small", (req, res) => res.json({ ok: true }));
  app.get("/sse", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.end("data: " + "x".repeat(4000) + "\n\n");
  });
  app.get("/notransform", (req, res) => {
    res.setHeader("Cache-Control", "no-transform");
    res.json(big);
  });
  return app;
}

function get(server, path, enc) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    http
      .get({ port, path, headers: enc ? { "Accept-Encoding": enc } : {} }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on("error", reject);
  });
}

test("G-10: JSON grande sai comprimido e decodifica igual", async (t) => {
  const server = makeApp().listen(0);
  t.after(() => server.close());
  const plain = await get(server, "/big");
  const gz = await get(server, "/big", "gzip");
  assert.strictEqual(plain.headers["content-encoding"], undefined);
  assert.strictEqual(gz.headers["content-encoding"], "gzip");
  assert.ok(gz.body.length < plain.body.length / 3);
  assert.deepStrictEqual(JSON.parse(zlib.gunzipSync(gz.body)), JSON.parse(plain.body));
  assert.match(String(gz.headers.vary), /accept-encoding/i);
});

test("G-10: resposta pequena, SSE e no-transform não comprimem", async (t) => {
  const server = makeApp().listen(0);
  t.after(() => server.close());
  for (const p of ["/small", "/sse", "/notransform"]) {
    const r = await get(server, p, "gzip");
    assert.strictEqual(r.headers["content-encoding"], undefined, p);
  }
});
