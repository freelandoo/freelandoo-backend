#!/usr/bin/env node
// Mock local dos serviços externos para o teste de carga (sem dependência).
// Só escuta em 127.0.0.1. Nunca chama serviço real.
//
//   node loadtest/mocks/externos.js            (porta 4010)
//   MOCK_LATENCIA_MS=150 MOCK_ERRO_PCT=2 node loadtest/mocks/externos.js
//
// Rotas:
//   PUT/GET/HEAD /r2/*            — imita o S3 do R2 (PUT devolve ETag; corpo descartado)
//   POST /mercadopago/*           — pagamento "approved" falso
//   POST /resend/*                — e-mail "enviado"
//   POST /melhorenvio/*           — cotação de frete falsa
//   GET  /__stats                 — contadores
// Para o BACK usar o mock (só no ambiente de teste, nunca em produção):
//   R2_ENDPOINT=http://127.0.0.1:4010/r2  MERCADOPAGO_API_URL=http://127.0.0.1:4010/mercadopago
"use strict";
const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.MOCK_PORT || 4010);
const LAT = Number(process.env.MOCK_LATENCIA_MS || 80);
const ERRO = Number(process.env.MOCK_ERRO_PCT || 0);
const stats = { total: 0, erros: 0, bytes: 0, porRota: {} };

function responder(res, status, corpo, headers = {}) {
  const txt = typeof corpo === "string" ? corpo : JSON.stringify(corpo);
  res.writeHead(status, Object.assign({ "Content-Type": "application/json" }, headers));
  res.end(txt);
}

const server = http.createServer((req, res) => {
  let bytes = 0;
  req.on("data", (c) => { bytes += c.length; });
  req.on("end", () => {
    stats.total++;
    stats.bytes += bytes;
    const raiz = (req.url.split("/")[1] || "").split("?")[0];
    stats.porRota[raiz] = (stats.porRota[raiz] || 0) + 1;
    if (req.url === "/__stats") return responder(res, 200, stats);

    // latência com variação de ±50 % (jitter), e erro injetado opcional
    const espera = LAT * (0.5 + Math.random());
    setTimeout(() => {
      if (ERRO > 0 && Math.random() * 100 < ERRO) {
        stats.erros++;
        return responder(res, 503, { error: "mock_indisponivel" });
      }
      switch (raiz) {
        case "r2":
          if (req.method === "PUT") {
            return responder(res, 200, "", { ETag: `"${crypto.randomBytes(8).toString("hex")}"` });
          }
          return responder(res, req.method === "HEAD" ? 200 : 404, req.method === "HEAD" ? "" : { error: "NoSuchKey" });
        case "mercadopago":
          return responder(res, 201, { id: Date.now(), status: "approved", status_detail: "accredited", loadtest: true });
        case "resend":
          return responder(res, 200, { id: crypto.randomUUID() });
        case "melhorenvio":
          return responder(res, 200, [{ id: 1, name: "PAC (mock)", price: "21.50", delivery_time: 7 }]);
        default:
          return responder(res, 404, { error: "rota_mock_desconhecida" });
      }
    }, espera);
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock de externos em http://127.0.0.1:${PORT} (latência ~${LAT} ms, erro ${ERRO} %)`);
});
