const crypto = require("crypto");
const AsaasWebhookService = require("../services/payments/AsaasWebhookService");
const { createLogger } = require("../utils/logger");

const log = createLogger("AsaasWebhookController");

/**
 * Comparação em tempo constante. O tamanho diferente já é "não", mas sem
 * curto-circuito por caractere (quem testa token por tempo de resposta não
 * aprende nada).
 */
function sameToken(given, expected) {
  const a = Buffer.from(String(given || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  if (a.length !== b.length || a.length === 0) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

class AsaasWebhookController {
  /**
   * POST /webhooks/asaas — trilho de custódia (subconta do vendedor).
   *
   * ⚠️ A AUTENTICAÇÃO É UM TOKEN NO HEADER (`asaas-access-token`), definido por
   * NÓS ao cadastrar o webhook. Não há HMAC: o token é a única porta.
   *
   * ⚠️ SEM `ASAAS_WEBHOOK_TOKEN`, 503 — nunca "aceita tudo". Uma rota que
   * entrega produto e aceita qualquer corpo da internet é um caixa aberto.
   */
  static async handleWebhook(req, res) {
    const expected = String(process.env.ASAAS_WEBHOOK_TOKEN || "").trim();
    if (!expected) {
      log.error("webhook.token_not_configured");
      return res.status(503).json({ error: "Webhook de recebimentos não configurado" });
    }
    if (!sameToken(req.headers["asaas-access-token"], expected)) {
      log.warn("webhook.token_invalid");
      return res.status(401).json({ error: "Token inválido" });
    }

    const body = req.body || {};
    try {
      const result = await AsaasWebhookService.processEvent(body);
      // 2xx sempre que tratado, inclusive ignorado: o Asaas PAUSA a fila de
      // webhooks depois de falhas seguidas, e um evento que não é nosso
      // re-entregue para sempre travaria os que são.
      return res.json({ received: true, ...result });
    } catch (err) {
      log.error("webhook.process_fail", {
        event: body.event || null,
        error: (err && (err.name || err.constructor?.name)) || null,
        code: (err && (err.code || err.statusCode)) || null,
        message: (err && err.message) || String(err),
      });
      // 500 de propósito: falha real precisa de re-entrega (pago e sem entrega).
      return res.status(500).json({ error: "Falha ao processar evento" });
    }
  }
}

AsaasWebhookController._sameToken = sameToken;
module.exports = AsaasWebhookController;
