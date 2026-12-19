// Rate limiters por categoria.
//
// Webhooks (Stripe/Melhor Envio) NÃO devem passar por aqui — eles são
// montados antes do roteador principal e seu volume é controlado pelo
// próprio Stripe (retries com backoff). Aplicar rate limit poderia
// devolver 429 para um retry legítimo e mascarar perda de evento.
//
// Decisões:
//   - `windowMs`/`max` calibrados para um único usuário ativo numa rede
//     compartilhada (ex.: empresa com NAT). Se aparecer falso positivo
//     real, frouxar AQUI, não no controller.
//   - `standardHeaders: "draft-7"` envia `RateLimit-*` na resposta para
//     o cliente saber quando tentar de novo.
//   - `skip` em desenvolvimento para não atrapalhar o fluxo local.

const rateLimit = require("express-rate-limit");
const { createLogger } = require("../utils/logger");
// G-04: RATE_LIMIT_STORE=memory (padrão) | redis (só com REDIS_URL e cliente instalado).
const { createRateLimitStore } = require("../utils/rateLimitStore");

const log = createLogger("rate-limit");

function buildHandler(name) {
  return (req, res, _next, options) => {
    log.warn("rate_limit.hit", {
      preset: name,
      ip: req.ip,
      path: req.originalUrl || req.url,
      method: req.method,
      requestId: req.requestId,
    });
    res.status(options.statusCode).json({
      error: "Muitas requisições. Tente novamente em instantes.",
      retryAfterSeconds: Math.ceil(options.windowMs / 1000),
    });
  };
}

const isDev = process.env.NODE_ENV !== "production";

function makeLimiter({ name, windowMs, max }) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    handler: buildHandler(name),
    skip: () => isDev,
    store: createRateLimitStore(name),
    // Store externo fora do ar deixa passar (memória nunca falha).
    passOnStoreError: true,
  });
}

// 5 tentativas a cada 60s por IP — bloqueia brute force de senha sem
// atrapalhar o usuário que erra duas vezes seguidas.
const auth = makeLimiter({
  name: "auth",
  windowMs: 60 * 1000,
  max: 5,
});

// 20 consultas/min por IP — portas anônimas de "isto já existe?" (CPF no
// cadastro). Folgado para quem corrige um dígito algumas vezes, apertado o
// bastante para não servir de varredura de documento.
const lookup = makeLimiter({
  name: "lookup",
  windowMs: 60 * 1000,
  max: 20,
});

// 20 uploads por hora por IP — cobre todo o fluxo de portfólio + avatar
// + manifestação + curso. Multer já barra payload acima do limite.
const upload = makeLimiter({
  name: "upload",
  windowMs: 60 * 60 * 1000,
  max: 20,
});

// 30 mensagens/min por IP — protege endpoint de chat sem inviabilizar
// conversa real. O socket.io tem rate próprio (não passa por aqui).
const chat = makeLimiter({
  name: "chat",
  windowMs: 60 * 1000,
  max: 30,
});

// 30 checkout calls/min — Stripe tem rate-limit próprio bem acima disso.
// Trilha E21: 90 ações/min por IP nas rotas de itens do Meu Mundo (runas, Ascensão, encanto,
// troca, baú, preparo, evento). Folgado para quem clica rápido na Forja; corta robô de repetição.
const mmItems = makeLimiter({
  name: "mmItems",
  windowMs: 60 * 1000,
  max: 90,
});

// Política (mig 475): abrir a página de um município pode disparar busca no
// SICONFI/SIDRA. 30 páginas/min por IP cobre quem navega de verdade e corta a
// varredura das 5.571 cidades por uma máquina só.
const politics = makeLimiter({
  name: "politics",
  windowMs: 60 * 1000,
  max: 30,
});

// Eventos (mig 763): só lê o banco (o varredor é que fala com as fontes).
// 90/min por IP cobre filtrar e paginar à vontade.
const events = makeLimiter({
  name: "events",
  windowMs: 60 * 1000,
  max: 90,
});

// Eventos E3: tocar interesse/vou/fui/salvar e mandar nota. 40/min por IP
// cobre ir e voltar nos botões; corta robô marcando milhares de eventos.
const eventsWrite = makeLimiter({
  name: "events-write",
  windowMs: 60 * 1000,
  max: 40,
});

// Ler o link de um produto (mig 479): cada chamada faz o servidor abrir uma
// página de fora. 20 por minuto cobre colar, corrigir e colar de novo.
const productLink = makeLimiter({
  name: "product-link",
  windowMs: 60 * 1000,
  max: 20,
});

const checkout = makeLimiter({
  name: "checkout",
  windowMs: 60 * 1000,
  max: 30,
});

// Arcade em dupla (mig 786), portas SEM LOGIN. Entrar: 20/min por IP (errar o código algumas
// vezes sim, varrer códigos não). Acompanhar: o aparelho pergunta 1x por segundo enquanto
// espera; 400/min cobre várias pessoas na mesma rede.
const arcadeEnter = makeLimiter({
  name: "arcade-enter",
  windowMs: 60 * 1000,
  max: 20,
});
const arcadeGuest = makeLimiter({
  name: "arcade-guest",
  windowMs: 60 * 1000,
  max: 400,
});

// Teto GLOBAL por IP (A3/A4.6), por baixo dos limitadores acima: segura a
// enxurrada de UMA máquina sem tocar no uso normal. Folgado de propósito —
// parte das chamadas chega pelo proxy da Vercel (`app/api/*`), e aí o IP é o
// da Vercel, compartilhado por muita gente. Webhooks ficam de fora (montados
// antes), assim como o socket.io e o Colyseus (não passam pelo Express) e o
// /health. Ajuste fino sem deploy de código: RATE_LIMIT_GLOBAL_MAX.
const GLOBAL_MAX = Number(process.env.RATE_LIMIT_GLOBAL_MAX) > 0
  ? Number(process.env.RATE_LIMIT_GLOBAL_MAX)
  : 1200;
const global = rateLimit({
  windowMs: 60 * 1000,
  limit: GLOBAL_MAX,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  handler: buildHandler("global"),
  store: createRateLimitStore("global"),
  passOnStoreError: true,
  skip: (req) => isDev || req.method === "OPTIONS" || req.path === "/health",
});

module.exports = { auth, lookup, upload, chat, checkout, mmItems, politics, events, eventsWrite, productLink, arcadeEnter, arcadeGuest, global };
