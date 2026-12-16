const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const routes = require("./routes");
const webhooksRoutes = require("./routes/webhooks.routes");
const requestId = require("./middlewares/requestId");
const { compressResponses } = require("./middlewares/compressResponses");
const { createLogger } = require("./utils/logger");
const { redactUrl } = require("./utils/redactUrl");
const { errorHandler, notFound } = require("./middlewares/errorHandler");
const { getProcessRole, runsSite } = require("./utils/processRole");

const appLog = createLogger("app");

const app = express();

// Papel do processo (servidores do jogo S1): `all` (padrão) = tudo, como sempre.
const processRole = getProcessRole();

// Confia no X-Forwarded-For (Railway/Vercel terminam TLS upstream).
// Necessário para que `req.ip` seja o IP real do cliente, usado pelo
// rate limiter e pelo audit log.
app.set("trust proxy", 1);

// A6: v0.dev saiu (nenhuma tela roda lá; qualquer projeto do v0 virava origem
// aceita). localhost:3000 fica para o front local de desenvolvimento.
const allowedOrigins = [
  "http://localhost:3000",
  "https://freelandoo.com.br",
  "https://www.freelandoo.com.br",
];

const allowedOriginPatterns = [
  // Vercel: só o alias do projeto e os previews do time freelandoos-projects
  // (ex.: freelandoo-frontend-<hash>-freelandoos-projects.vercel.app).
  // Nunca *.vercel.app inteiro — qualquer conta Vercel poderia chamar a API.
  /^https:\/\/freelandoo-frontend\.vercel\.app$/i,
  /^https:\/\/[a-z0-9-]+-freelandoos-projects\.vercel\.app$/i,
  /^https:\/\/([a-z0-9-]+\.)*freelandoo\.com\.br$/i,
];

/**
 * O CONTADOR DO SITE (mig 235) — a única porta que aceita QUALQUER origem.
 *
 * O site publicado de uma comunidade é servido em TRÊS endereços, e um deles é
 * o domínio do próprio cliente (`padariadoze.com.br`, mig 214). Esse domínio
 * não tem como estar na lista acima: ele é escolhido pelo lojista, muda a cada
 * cadastro novo, e a lista é um conjunto fechado de propósito.
 *
 * Sem esta exceção o contador funcionaria em `freelandoo.com.br/c/<slug>` e no
 * subdomínio, e ficaria MUDO justamente no endereço que o negócio divulga —
 * um painel zerado que pareceria "ninguém visitou".
 *
 * ⚠️ ABRIR AQUI NÃO AFROUXA NADA, e é por isto: a rota não lê a sessão
 * (`credentials: false`), não devolve dado nenhum (204 sem corpo) e não aceita
 * parâmetro que não seja um `kind` de lista fechada. O que ela pode fazer é
 * somar 1 num contador — e CORS nunca foi a defesa contra isso (um `curl`
 * ignora CORS por completo); quem defende é o rate limit e o `EXISTS` de site
 * publicado dentro do próprio INSERT.
 */
const SITE_EVENT_PATH = /^\/communities\/[^/]+\/site-events$/;

const corsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true);

    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    const matchesPattern = allowedOriginPatterns.some((pattern) =>
      pattern.test(origin)
    );
    if (matchesPattern) {
      return callback(null, true);
    }

    const err = new Error("Origin não permitida pelo CORS");
    err.statusCode = 403;
    return callback(err);
  },
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
  exposedHeaders: ["X-Request-Id", "RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"],
  credentials: true,
  optionsSuccessStatus: 200,
  // Browser cacheia o preflight OPTIONS por 24h — o front agora faz chamadas
  // recorrentes direto aqui (heartbeat, chat ao vivo, lives) pra economizar
  // Vercel; sem maxAge cada POST pagaria um OPTIONS extra.
  maxAge: 86400,
};

// Helmet com defaults — `contentSecurityPolicy: false` porque a API
// devolve JSON, não HTML, e estamos atrás do CORS já restrito acima.
// `crossOriginResourcePolicy: false` porque os assets do bucket R2 são
// servidos via URL pública direta (não passam por aqui).
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: false,
  })
);

app.use(requestId);

// G-10 (auditoria global): a borda do Railway já comprime para o cliente, mas o
// egress do serviço é medido ANTES dela, com o corpo bruto (medido em 15/12:
// 300 × /categories = 5 MB de NETWORK_TX, 16,8 KB cada; gzip dá 3,4 KB). Comprimir
// aqui corta esse egress. Só tipos compressíveis acima de 1 KB; respeita
// `Cache-Control: no-transform`. O socket.io e o WebSocket do jogo não passam
// pelo Express (upgrade no servidor HTTP), então não são afetados.
app.use(compressResponses());

// A6: o `express.static("/storage")` saiu — nada grava nessa pasta (uploads vão
// para o R2) e servir pasta do disco do servidor sem dono é porta à toa.
// Delegate (e não `cors(corsOptions)` direto) porque a decisão depende do
// CAMINHO: só o contador do site aceita qualquer origem — ver SITE_EVENT_PATH.
app.use(
  cors((req, callback) => {
    if (SITE_EVENT_PATH.test(req.path)) {
      return callback(null, {
        ...corsOptions,
        origin: true,
        credentials: false,
        methods: ["POST", "OPTIONS"],
      });
    }
    return callback(null, corsOptions);
  })
);

// Webhooks precisam do body raw (verificação de assinatura Stripe/Melhor Envio).
// Montado ANTES do express.json() pra não ser consumido, e ANTES do rate limit
// pra não devolver 429 em retry legítimo do provedor.
// O processo só do jogo não recebe webhook de provedor nenhum.
if (runsSite(processRole)) app.use("/webhooks", webhooksRoutes);

// Teto global de requisições por IP (A3) — depois dos webhooks, antes de tudo.
app.use(require("./middlewares/rateLimit").global);

// Separação (PF4): com `SPLIT_OUT` + URL do serviço, os caminhos da Política e do
// Fitness são encaminhados ao serviço próprio. ANTES do express.json() para o
// corpo seguir intacto (multipart da foto inclusive). Sem alvo, nada é montado.
{
  const { splitOutProxy } = require("./middlewares/splitOutProxy");
  const proxy = splitOutProxy({
    role: processRole,
    pathsByModule: { politica: routes.POLITICS_PATHS, fitness: routes.FITNESS_PATHS },
  });
  if (proxy) app.use(proxy);
}

// Limite de 1MB cobre praticamente todo POST/PUT JSON do projeto
// (signin, perfil, comentário, etc). Uploads de arquivo usam multer
// em outras rotas e têm seu próprio limite.
app.use(
  express.json({ limit: "1mb" })
);
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    appLog.info("request.complete", {
      requestId: req.requestId,
      method: req.method,
      url: redactUrl(req.originalUrl || req.url),
      status: res.statusCode,
      ms: Date.now() - start,
      user: req.user?.id_user,
    });
  });
  next();
});

// Audit log estruturado em qualquer rota /admin/*. Não cria tabela —
// vai pro logger central. Migrar pra `audit_log` em mig futura se virar
// necessidade pesquisável.
const auditAdmin = require("./middlewares/auditAdmin");
app.use("/admin", auditAdmin);

// Log de rotas persistido (Painel de Arquitetura → aba Logs). Fire-and-forget,
// foca em erros (>= 400); sucessos só por amostragem. Não derruba request.
const routeLog = require("./middlewares/routeLog");
app.use(routeLog);

// rotas
routes(app, { role: processRole });

// Rota inexistente → JSON; erro → JSON sem detalhe interno (A6-03).
app.use(notFound);
app.use(errorHandler);

module.exports = app;
