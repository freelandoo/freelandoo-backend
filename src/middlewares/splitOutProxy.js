// src/middlewares/splitOutProxy.js
//
// Separação de Política e Fitness (PF4): quando `SPLIT_OUT` tira um módulo do
// processo do site E a URL do serviço dele está configurada
// (`POLITICA_SERVICE_URL` / `FITNESS_SERVICE_URL`), o site encaminha os caminhos
// daquele módulo para o serviço próprio. O front, o app e os parceiros de
// academia continuam chamando o mesmo endereço.
//
// Sem URL configurada este middleware não faz nada e o 503 explicado de
// `splitOutUnavailable` (montado nas rotas) responde como antes. No `all` sem
// `SPLIT_OUT` não há alvo nenhum: o middleware nem é montado.
//
// Montado ANTES do `express.json()`/`urlencoded()`: o corpo segue como veio
// (stream), inclusive o multipart da foto da academia — nada é lido aqui.
// Depois do rate limit global, que continua contando no site.

const http = require("http");
const https = require("https");
const { createLogger } = require("../utils/logger");
const { runsSite, runsModule, SPLIT_MODULES } = require("../utils/processRole");

const log = createLogger("splitOutProxy");

const SERVICE_URL_ENV = Object.freeze({
  politica: "POLITICA_SERVICE_URL",
  fitness: "FITNESS_SERVICE_URL",
});

const DEFAULT_TIMEOUT_MS = 120000;

// Cabeçalhos de um salto só (RFC 9110 §7.6.1) — não passam pelo proxy.
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function parseServiceUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  return u;
}

// Alvos ativos: [{ mod, paths, url }] — só módulos em SPLIT_OUT com URL válida.
function getSplitProxyTargets({ role, env = process.env, pathsByModule }) {
  const targets = [];
  for (const mod of SPLIT_MODULES) {
    if (!runsSite(role)) continue; // só o site encaminha (jogo e módulos, nunca)
    if (runsModule(role, mod, env)) continue; // o módulo roda aqui mesmo
    const varName = SERVICE_URL_ENV[mod];
    const raw = env[varName];
    if (!raw || !String(raw).trim()) continue;
    const url = parseServiceUrl(raw);
    if (!url) {
      log.warn("split_out.bad_url", { module: mod, env: varName });
      continue;
    }
    const paths = (pathsByModule[mod] || []).map((p) => p.toLowerCase());
    if (paths.length) targets.push({ mod, paths, url });
  }
  return targets;
}

// Mesmo casamento do `app.use(path)` do Express: prefixo em fronteira de
// segmento, sem diferenciar maiúsculas.
function matchesPrefix(pathname, prefix) {
  const p = pathname.toLowerCase();
  return p === prefix || p.startsWith(prefix + "/");
}

function findTarget(targets, pathname) {
  for (const t of targets) {
    if (t.paths.some((prefix) => matchesPrefix(pathname, prefix))) return t;
  }
  return null;
}

function buildUpstreamHeaders(req, url) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const k = name.toLowerCase();
    if (HOP_BY_HOP.has(k) || k === "host") continue;
    if (k.startsWith("x-forwarded-") || k === "forwarded") continue;
    headers[k] = value;
  }
  // `trust proxy` 1 no serviço: o último x-forwarded-for vira o `req.ip`.
  // Mandamos só o IP que o site já apurou (cliente real), sem repassar o que
  // o cliente escreveu — ninguém forja IP pelo proxy.
  headers["x-forwarded-for"] = req.ip || req.socket?.remoteAddress || "";
  headers["x-forwarded-proto"] = req.protocol;
  const host = req.get("host");
  if (host) headers["x-forwarded-host"] = host;
  if (req.requestId) headers["x-request-id"] = req.requestId;
  headers["x-freelandoo-proxied-by"] = "site";
  headers.host = url.host;
  return headers;
}

function sendProxyError(res, mod, status, error) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.set("Retry-After", "30");
  res.status(status).json({
    error,
    module: mod,
    message: "O serviço deste módulo não respondeu. Tente de novo em instantes.",
  });
}

function proxyRequest(req, res, target, timeoutMs) {
  const base = target.url;
  const basePath = base.pathname.replace(/\/+$/, "");
  const lib = base.protocol === "https:" ? https : http;
  const started = Date.now();
  let finished = false;

  const upstreamReq = lib.request({
    protocol: base.protocol,
    hostname: base.hostname,
    port: base.port || undefined,
    method: req.method,
    path: basePath + req.originalUrl,
    headers: buildUpstreamHeaders(req, base),
    timeout: timeoutMs,
  });

  upstreamReq.on("response", (upstreamRes) => {
    res.status(upstreamRes.statusCode || 502);
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      if (HOP_BY_HOP.has(name.toLowerCase())) continue;
      if (value !== undefined) res.setHeader(name, value);
    }
    upstreamRes.on("error", () => res.destroy());
    upstreamRes.on("end", () => {
      finished = true;
    });
    upstreamRes.pipe(res);
  });

  upstreamReq.on("timeout", () => {
    upstreamReq.destroy(Object.assign(new Error("upstream timeout"), { code: "PROXY_TIMEOUT" }));
  });

  upstreamReq.on("error", (err) => {
    if (finished) return;
    const timedOut = err && err.code === "PROXY_TIMEOUT";
    log.warn("split_out.proxy_error", {
      requestId: req.requestId,
      module: target.mod,
      code: err && err.code,
      ms: Date.now() - started,
    });
    sendProxyError(res, target.mod, timedOut ? 504 : 502, timedOut ? "module_timeout" : "module_unreachable");
  });

  // Cliente desistiu (aba fechada, upload cancelado): larga o serviço também.
  res.on("close", () => {
    if (!res.writableFinished) upstreamReq.destroy();
  });

  req.pipe(upstreamReq);
}

// Devolve o middleware, ou null quando não há alvo (nada a montar).
function splitOutProxy({ role, env = process.env, pathsByModule }) {
  const targets = getSplitProxyTargets({ role, env, pathsByModule });
  if (!targets.length) return null;
  const n = Number(env.SPLIT_PROXY_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
  for (const t of targets) {
    log.info("split_out.proxy_on", { module: t.mod, host: t.url.host, timeoutMs });
  }
  return function splitOutProxyHandler(req, res, next) {
    const target = findTarget(targets, req.path);
    if (!target) return next();
    return proxyRequest(req, res, target, timeoutMs);
  };
}

module.exports = {
  splitOutProxy,
  getSplitProxyTargets,
  findTarget,
  buildUpstreamHeaders,
  SERVICE_URL_ENV,
};
