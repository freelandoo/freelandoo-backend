const { Router } = require("express");
const express = require("express");
const asyncHandler = require("../utils/asyncHandler");
const WhatsappCloudWebhookController = require("../controllers/WhatsappCloudWebhookController");
const MercadoPagoController = require("../controllers/MercadoPagoController");
const MalvoWebhookController = require("../controllers/MalvoWebhookController");
const AsaasWebhookController = require("../controllers/AsaasWebhookController");

const router = Router();

// ⚠️ A PORTA DO STRIPE FOI REMOVIDA (2026-09-17), e a ausência é deliberada:
// uma rota de webhook que responde sem ter quem a assine é convite para alguém
// religar um provedor que não existe mais no registry. O caminho responde 404.
// Quem entrega produto agora é `/mercadopago`, logo abaixo.


/**
 * Meta WhatsApp Cloud API → o caminho OFICIAL (mig 240, W2).
 *
 * ⚠️ CAMINHO PRÓPRIO (`/whatsapp-cloud`), e ele FICA assim mesmo agora que a
 * Cloud é o único provedor: este endereço já está inscrito no app da Meta, e
 * trocá-lo exigiria reconfigurar a inscrição — que, errada, falha em silêncio
 * (conecta, parece certo, e a caixa fica vazia para sempre).
 *
 * ⚠️ `express.raw()`, como o Stripe e ao contrário dos outros três: aqui a
 * autenticação é HMAC-SHA256 sobre os BYTES CRUS do corpo
 * (`X-Hub-Signature-256`). `express.json()` consumiria o stream e a assinatura
 * ficaria inconferível — o sintoma é 401 em tudo, e a "correção" tentadora é
 * desligar a checagem, o que devolve uma rota pública que aceita qualquer
 * corpo da internet.
 *
 * O GET é o handshake da inscrição: a Meta chama com `hub.challenge` e espera
 * ele de volta em texto puro. Sem essa rota a inscrição nem é aceita.
 */
router.get("/whatsapp-cloud", asyncHandler(WhatsappCloudWebhookController.verify));

router.post(
  "/whatsapp-cloud",
  express.raw({ type: "application/json", limit: "2mb" }),
  asyncHandler(WhatsappCloudWebhookController.receive)
);

/**
 * Mercado Pago → cobranças e assinaturas (migs 231/250).
 *
 * ⚠️ `express.json()` explícito, e NÃO `express.raw`: diferente do Stripe e da
 * Meta, o Mercado Pago não assina os BYTES do corpo — ele assina um MANIFESTO
 * montado com `data.id` (da querystring), `x-request-id` e `ts`. O corpo pode
 * ser lido como JSON normal sem invalidar a assinatura.
 *
 * Montado aqui, junto dos outros webhooks, para herdar as duas propriedades
 * que esta posição no app.js garante: ANTES do express.json() global e ANTES
 * do rate limit — senão um retry legítimo do provedor levaria 429 e o
 * pagamento ficaria cobrado e sem entrega. O Mercado Pago re-entrega a cada 15
 * minutos o que não recebe 2xx em 22 segundos.
 */
router.post(
  "/mercadopago",
  express.json({ limit: "1mb" }),
  asyncHandler(MercadoPagoController.handleWebhook)
);

/**
 * Malvo → bancos conectados da Carteira (mig 462).
 *
 * ⚠️ `express.raw()`, como a Meta: o HMAC (`Malvo-Signature`) é sobre os BYTES
 * CRUS de "{t}.{corpo}". Ler como JSON antes torna a assinatura inconferível.
 */
router.post(
  "/malvo",
  express.raw({ type: "*/*", limit: "1mb" }),
  asyncHandler(MalvoWebhookController.receive)
);

/**
 * Trilho de custódia (subconta do vendedor + garantia de 8 dias).
 *
 * ⚠️ Autenticado por TOKEN no header `asaas-access-token` (sem HMAC do corpo),
 * então `express.json()` normal. Aqui, junto dos outros webhooks, para ficar
 * ANTES do json global e do rate limit (retry legítimo não pode levar 429).
 */
router.post(
  "/asaas",
  express.json({ limit: "1mb" }),
  asyncHandler(AsaasWebhookController.handleWebhook)
);

module.exports = router;
