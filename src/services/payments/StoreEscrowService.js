// src/services/payments/StoreEscrowService.js — a Loja (pedido avulso e carrinho) no trilho de custódia
// (Projeto A, fatia A9).
//
// Quem decide o trilho é a rota do fluxo em tb_payment_route (`profile_product_order`, `store_cart`). No trilho
// `asaas_escrow`:
//   • o PREÇO não muda para quem compra: continua o `display_price_cents` da régua da Loja
//     (StoreGovernanceService). A comissão da plataforma = taxa de serviço + parte de afiliado (D5: "os fluxos que
//     já cobram taxa mantêm a taxa de hoje"); ela vai por split. O resto (valor do vendedor + a parte que cobria a
//     maquininha) fica na subconta do vendedor, que paga a tarifa do Pix (D4).
//   • o Pix é emitido pela SUBCONTA do vendedor; o pedido nasce ANTES da rede (intenção + pedido), a cobrança vai
//     depois, e falhou = pedido cancelado.
//   • pago = garantia (tb_escrow_hold, liberada pelo EscrowGuard no dia `releaseDays`) + livro SALE. NUNCA saldo
//     com holdback (tb_seller_balance): o dinheiro não passa pela conta da empresa.
//   • fora do checkout (o anúncio continua de pé, só sem "Comprar"): vendedor sem conta de recebimento aprovada,
//     total abaixo do mínimo ou acima do máximo da rota.
//
// Os serviços do fluxo (ProfileProductOrderService, StoreCartService) chamam este módulo; a regra de estoque,
// retirada e conversa continua neles.

const { createLogger } = require("../../utils/logger");

const log = createLogger("StoreEscrow");

const RAIL = "asaas_escrow";
/** Mínimo absoluto de uma cobrança Pix no gateway (R$ 5), abaixo do mínimo da rota se ela for menor. */
const GATEWAY_FLOOR_CENTS = 500;

function defaultDeps() {
  return {
    pool: require("../../databases"),
    now: () => new Date(),
    rail: () => require("../../integrations/payments/index").escrowRail(),
    routeFor: (flow, opts) => require("./PaymentRouter").routeFor(flow, opts),
    receivingAccount: (db, userId) => require("./SellerOnboardingService").receivingAccount(db, userId),
    intents: require("../../storages/PaymentIntentStorage"),
    ledger: () => require("../finance/LedgerService"),
  };
}

let deps = defaultDeps();

/** Só os testes: troca dependências (gateway falso, rota fixa…). Sem argumento = volta ao normal. */
function _setDeps(overrides) {
  deps = overrides ? { ...defaultDeps(), ...overrides } : defaultDeps();
}

const onlyDigits = (v) => String(v == null ? "" : v).replace(/\D/g, "");

/** CPF (11) ou CNPJ (14) só com dígitos, ou null. */
function cleanDocument(raw) {
  const d = onlyDigits(raw);
  return d.length === 11 || d.length === 14 ? d : null;
}

/** 'AAAA-MM-DD' no horário de Brasília (vencimento do Pix = hoje). */
function brDate(d) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** O cliente do trilho de custódia (o mesmo que `charge`/`refundPayment` usam; nos testes, o dublê). */
function rail() {
  return deps.rail();
}

/** Agora (relógio trocável nos testes). */
function now() {
  return deps.now();
}

/** A rota do fluxo; rota ausente/ilegível = trilho antigo (nunca quebra a Loja de hoje). */
async function routeOf(flow, client) {
  try {
    return await deps.routeFor(flow, client ? { client } : {});
  } catch (err) {
    log.warn("route.unreadable", { flow, code: (err && err.code) || null });
    return null;
  }
}

/** Faixa aceita no trilho novo: { minCents, maxCents|null }. */
function rangeOf(route) {
  const minCents = Math.max(GATEWAY_FLOOR_CENTS, Number(route && route.minCents) || 0);
  const maxCents = route && route.maxCents != null ? Number(route.maxCents) : null;
  return { minCents, maxCents };
}

/**
 * Este vendedor pode receber este valor pela plataforma?
 *   → { rail: 'legacy' }                                       trilho antigo, segue como sempre
 *   → { rail: 'asaas_escrow', available: true, route, seller } pode cobrar
 *   → { rail: 'asaas_escrow', available: false, reason, minCents?, maxCents? }
 *       reason: 'seller_receiving' (vendedor sem conta aprovada) | 'min' | 'max'
 */
async function checkoutState({ flow, sellerUserId, amountCents, client = null, route = null }) {
  const r = route || (await routeOf(flow, client));
  if (!r || r.rail !== RAIL) return { rail: "legacy" };
  const { minCents, maxCents } = rangeOf(r);
  const amount = Math.round(Number(amountCents) || 0);
  if (amount < minCents) return { rail: RAIL, available: false, reason: "min", minCents };
  if (maxCents != null && amount > maxCents) return { rail: RAIL, available: false, reason: "max", maxCents };
  const seller = await deps.receivingAccount(client || deps.pool, sellerUserId);
  if (!seller) return { rail: RAIL, available: false, reason: "seller_receiving" };
  return { rail: RAIL, available: true, route: r, seller };
}

/** Quem vende tem conta de recebimento aprovada? (sem valor: para ligar/desligar um botão "Pagar"). */
async function sellerReady(sellerUserId, client = null) {
  return !!(await deps.receivingAccount(client || deps.pool, sellerUserId));
}

/** O que a página pública do produto mostra (sem nada do vendedor além do sim/não). */
async function publicCheckout({ flow, sellerUserId, amountCents }) {
  const st = await checkoutState({ flow, sellerUserId, amountCents });
  if (st.rail !== RAIL) return { available: true, rail: "legacy" };
  if (st.available) return { available: true, rail: RAIL };
  return {
    available: false,
    rail: RAIL,
    reason: st.reason,
    ...(st.minCents != null ? { min_cents: st.minCents } : {}),
    ...(st.maxCents != null ? { max_cents: st.maxCents } : {}),
  };
}

/** Mensagem + código para quem tentou comprar fora do checkout. */
function unavailableError(st) {
  if (st.reason === "seller_receiving") {
    return {
      error: "Este vendedor ainda não configurou os recebimentos pela plataforma. Fale com ele para combinar.",
      statusCode: 409,
      code: "seller_receiving",
    };
  }
  if (st.reason === "min") {
    return {
      error: `O pagamento pela plataforma começa em R$ ${(st.minCents / 100).toFixed(2).replace(".", ",")}. Combine este com o vendedor.`,
      statusCode: 409,
      code: "below_min",
    };
  }
  return { error: "Valor acima do aceito para pagamento pela plataforma.", statusCode: 409, code: "above_max" };
}

/** Comprador sem CPF/CNPJ válido (o Pix do vendedor exige o documento de quem paga). */
function buyerDocumentError() {
  return { error: "Informe o CPF de quem vai pagar o Pix.", statusCode: 400, code: "buyer_document" };
}

/**
 * Intenção de pagamento ANTES da rede (o webhook acha o pedido por ela). `payload` vira o metadata da "sessão"
 * que o confirmador recebe — o `id` da sessão é o da intenção.
 */
async function createIntent(client, { flow, idUser, amountCents, payload }) {
  return deps.intents.create(client, {
    provider: "asaas",
    flow,
    id_user: idUser || null,
    amount_cents: amountCents,
    payload: { ...payload, type: flow },
  });
}

/**
 * A cobrança Pix na subconta do vendedor (fora de transação). Devolve { id, payUrl, pix } ou lança.
 * Grava o id do pagamento na intenção.
 */
async function charge({ intentId, seller, amountCents, platformFeeCents, customer, description }) {
  const created = await deps.rail().createCharge({
    sellerApiKeyEnc: seller.apiKeyEnc,
    amountCents,
    platformFeeCents,
    customer,
    externalReference: intentId,
    dueDate: brDate(deps.now()),
    description,
  });
  await deps.intents.setProviderRef(deps.pool, intentId, created.id).catch((err) =>
    log.warn("intent.provider_ref_fail", { intent_id: intentId, message: err && err.message })
  );
  return {
    id: created.id,
    payUrl: created.invoiceUrl || null,
    pix: created.pix ? { payload: created.pix.payload || null, encodedImage: created.pix.encodedImage || null } : null,
  };
}

/**
 * Pago: garantia + livro, DENTRO da transação do fulfill. O livro vai em savepoint (falhar não desfaz a entrega
 * de quem pagou); a garantia não: sem ela o dinheiro nunca seria liberado.
 */
async function recordSale(client, { flow, sourceId, sellerUserId, buyerUserId, paymentId, grossCents, platformFeeCents, itemRef }) {
  const now = deps.now();
  const route = await routeOf(flow, client);
  const releaseDays = route && Number.isFinite(Number(route.releaseDays)) ? Number(route.releaseDays) : 8;
  const releaseAt = new Date(now.getTime() + releaseDays * 86400 * 1000);
  await client.query(
    `INSERT INTO public.tb_escrow_hold
       (flow_type, source_id, seller_user_id, buyer_user_id, asaas_payment_id, amount_cents, platform_fee_cents, release_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (flow_type, source_id) DO NOTHING`,
    [flow, String(sourceId), sellerUserId, buyerUserId || null, paymentId, grossCents, platformFeeCents, releaseAt]
  );

  const sp = `store_escrow_ledger_${String(sourceId).replace(/[^0-9a-z]/gi, "").slice(0, 20)}`;
  await client.query(`SAVEPOINT ${sp}`);
  try {
    const seller = await deps.receivingAccount(client, sellerUserId);
    await deps.ledger().record(client, {
      entryKind: "SALE",
      flowType: flow,
      sourceId: String(sourceId),
      rail: RAIL,
      providerPaymentId: paymentId,
      revenueStream: (route && route.revenueStream) || "INTERMEDIATION",
      occurredAt: now,
      grossCents,
      thirdPartyCents: grossCents - platformFeeCents,
      gatewayFeeCents: null,
      gatewayFeePayer: "seller",
      sellerDoc: seller ? seller.docNumber : null,
      buyerUserId: buyerUserId || null,
      itemRef,
    });
    await client.query(`RELEASE SAVEPOINT ${sp}`);
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
    log.error("ledger.sale_fail", { flow, source_id: String(sourceId), code: (err && (err.code || err.message)) || null });
  }
  return { releaseAt };
}

/** Estorno total: linha de estorno no livro (savepoint). A garantia o webhook do estorno já fechou. */
async function reverseSale(client, { flow, sourceId, refundCents }) {
  const sp = `store_escrow_refund_${String(sourceId).replace(/[^0-9a-z]/gi, "").slice(0, 20)}`;
  await client.query(`SAVEPOINT ${sp}`);
  try {
    await deps.ledger().reverse(client, { flowType: flow, sourceId: String(sourceId), entryKind: "REFUND", refundCents });
    await client.query(`RELEASE SAVEPOINT ${sp}`);
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
    log.error("ledger.refund_fail", { flow, source_id: String(sourceId), code: (err && (err.code || err.message)) || null });
  }
  await client.query(
    `UPDATE public.tb_escrow_hold
        SET status = 'REFUNDED', resolved_at = COALESCE(resolved_at, now()), updated_at = now()
      WHERE flow_type = $1 AND source_id = $2 AND status IN ('HELD', 'DISPUTED')`,
    [flow, String(sourceId)]
  );
}

/** Devolve o Pix pela subconta do vendedor (esgotou, pagou carrinho cancelado…). true = pedido feito. */
async function refundPayment({ sellerUserId, paymentId, description, why }) {
  if (!paymentId) {
    log.error("refund.no_ref", { why });
    return false;
  }
  try {
    const seller = await deps.receivingAccount(deps.pool, sellerUserId);
    await deps.rail().refund(paymentId, { ...(seller ? { sellerApiKeyEnc: seller.apiKeyEnc } : {}), description });
    log.warn("refund.sent", { why });
    return true;
  } catch (err) {
    log.error("refund.fail", { why, code: (err && (err.code || err.statusCode)) || null });
    return false;
  }
}

module.exports = {
  RAIL,
  GATEWAY_FLOOR_CENTS,
  rail,
  now,
  brDate,
  routeOf,
  cleanDocument,
  rangeOf,
  checkoutState,
  sellerReady,
  publicCheckout,
  unavailableError,
  buyerDocumentError,
  createIntent,
  charge,
  recordSale,
  reverseSale,
  refundPayment,
  _setDeps,
};
