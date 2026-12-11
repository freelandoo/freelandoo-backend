// src/integrations/payments/providers/asaas.js
// O trilho de CUSTÓDIA: dinheiro que é de outra pessoa (o vendedor) cai na
// SUBCONTA dele, travado em garantia, e a plataforma recebe só a comissão por
// split. O dinheiro nunca entra na conta da empresa; "liberar" é mandar ao
// gateway a ordem `finish` e o saldo destrava NA CONTA DO VENDEDOR.
//
// ─── POR QUE NÃO ESTÁ NO REGISTRY DE `index.js` ─────────────────────────────
//
// O registry de `index.js` é de quem cobra RECEITA DA PLATAFORMA (checkout com
// intenção). Este módulo é outro trilho, com outro dono do dinheiro: quem emite a
// cobrança é a subconta do vendedor, com a chave dela. Misturar os dois no mesmo
// `activeProvider()` deixaria um fluxo de receita própria cair aqui (ou o
// contrário) em silêncio. Quem escolhe o trilho é `tb_payment_route`, por fluxo.
//
// ─── ARMADILHAS JÁ PAGAS UMA VEZ (o cliente antigo foi removido do git) ─────
//
//  1. CENTAVOS → REAIS com `toFixed(2)`: 1990/100 = 19.900000000000002.
//  2. `Number(null)` é ZERO e passa no isFinite. Tarifa não apurada é `null`,
//     nunca zero — zero seria "o gateway não cobrou nada", que é outra verdade.
//  3. O estado da garantia vem de `getEscrow`, NUNCA do aviso de split.
//  4. A chave (da conta-mãe ou da subconta) não aparece em log, erro, nem
//     retorno. A da subconta só existe aberta dentro deste módulo, pelo tempo de
//     uma chamada: quem está fora recebe e devolve o valor SELADO.
//
// ─── ⚠️ NÃO EXISTE `disableEscrow` AQUI, DE PROPÓSITO ──────────────────────
//
// Desligar a Conta Escrow de uma subconta com garantia pendente LIBERA TUDO NA
// HORA, sem volta. `configureEscrow` só aceita ligar. Se um dia for preciso
// desligar, a função nasce com a conferência `pending = 0` dentro, e sem rota.

const { createLogger } = require("../../../utils/logger");
const secretBox = require("../../../utils/secretBox");

const log = createLogger("AsaasProvider");

const NAME = "asaas";
const TIMEOUT_MS = 20_000;
const GET_RETRIES = 1;

/**
 * ⚠️ PRODUÇÃO SÓ POR EXTENSO. Qualquer valor diferente de `production` cai no
 * sandbox: um erro de digitação vira "cobrança de teste que não acontece", e
 * não "cobrança de verdade num teste".
 */
const BASE_URLS = Object.freeze({
  production: "https://api.asaas.com/v3",
  sandbox: "https://api-sandbox.asaas.com/v3",
});

class AsaasError extends Error {
  /**
   * @param {string} message  Legível, sem corpo cru (o corpo traz CPF e e-mail).
   * @param {number} statusCode
   * @param {string|null} code  Código do primeiro erro do Asaas (`invalid_value`…).
   */
  constructor(message, statusCode = 502, code = null) {
    super(message);
    this.name = "AsaasError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** `null` = trilho não configurado neste ambiente (a ENV decide, não a flag). */
function config() {
  const apiKey = String(process.env.ASAAS_API_KEY || "").trim();
  if (!apiKey) return null;
  const env = String(process.env.ASAAS_ENV || "").trim().toLowerCase() === "production" ? "production" : "sandbox";
  const url = String(process.env.ASAAS_API_URL || BASE_URLS[env]).replace(/\/+$/, "");
  return {
    apiKey,
    env,
    url,
    platformWalletId: String(process.env.ASAAS_PLATFORM_WALLET_ID || "").trim() || null,
  };
}

function isConfigured() {
  return !!config();
}

function environment() {
  const cfg = config();
  return cfg ? cfg.env : null;
}

// ─────────────────────────────── Dinheiro ───────────────────────────────────

/**
 * Centavos (inteiro, a régua da casa) → reais com duas casas.
 *
 * ⚠️ Recusa em vez de "consertar": `null`, `undefined`, texto, fração de
 * centavo e valor ≤ 0 estouram. `Number(null) || 0` cobraria R$0,00 — e um
 * valor que ninguém quis cobrar é pior que um erro.
 */
function centsToReais(amountCents, { allowZero = false } = {}) {
  if (amountCents === null || amountCents === undefined || amountCents === "" || typeof amountCents === "boolean") {
    throw new AsaasError("Valor ausente.", 400, "invalid_amount");
  }
  const n = Number(amountCents);
  if (!Number.isInteger(n) || n < 0 || (!allowZero && n === 0)) {
    throw new AsaasError("Valor inválido (centavos inteiros e positivos).", 400, "invalid_amount");
  }
  return Number((n / 100).toFixed(2));
}

/**
 * Reais (o que volta do Asaas) → centavos. `null` quando o campo não veio.
 *
 * ⚠️ É aqui que mora a armadilha do `Number(null)`: o Asaas omite `netValue`
 * enquanto não apura, e `Math.round(Number(null) * 100)` daria 0 — "tarifa =
 * venda inteira" no cálculo seguinte.
 */
function reaisToCentsOrNull(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

// ──────────────────────────────── HTTP ──────────────────────────────────────

/** A primeira mensagem do Asaas (`errors[0]`), curta. Nunca o corpo inteiro. */
function errorFrom(data, status) {
  const first = data && Array.isArray(data.errors) ? data.errors[0] : null;
  const desc = first && typeof first.description === "string" ? first.description.trim() : "";
  const code = first && typeof first.code === "string" ? first.code : null;
  const message = desc ? desc.slice(0, 300) : `Falha na comunicação com o gateway de recebimentos (HTTP ${status}).`;
  return new AsaasError(message, status, code);
}

/**
 * Uma chamada HTTP.
 *
 * @param {Object} opts
 * @param {string=} opts.apiKey  Chave ABERTA a usar (a da subconta). Sem ela, a
 *                               da conta-mãe (ENV). Nunca sai daqui.
 *
 * ⚠️ Retry só em GET (leitura é idempotente). Um POST que falhou por tempo pode
 * ter criado a cobrança do outro lado; repetir criaria a segunda.
 */
async function call(method, path, body, { apiKey } = {}) {
  const cfg = config();
  if (!cfg) throw new AsaasError("Recebimentos não configurados neste ambiente.", 503, "not_configured");

  const key = apiKey || cfg.apiKey;
  const attempts = method === "GET" ? 1 + GET_RETRIES : 1;
  let lastErr = null;

  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(`${cfg.url}${path}`, {
        method,
        headers: {
          access_token: key,
          "Content-Type": "application/json",
          accept: "application/json",
          // Exigido pelo Asaas nas contas novas; sem identificar ninguém.
          "User-Agent": "freelandoo-backend",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: "no-store",
      });

      let data = {};
      try {
        data = (await r.json()) || {};
      } catch {
        data = {};
      }

      if (r.status >= 400) {
        // ⚠️ Nem corpo nem cabeçalho entram no log: um traz CPF, o outro a chave.
        log.warn("call.fail", { method, path: redactPath(path), status: r.status });
        const err = errorFrom(data, r.status);
        // 5xx em leitura merece a segunda tentativa; 4xx é resposta, não acidente.
        if (method === "GET" && r.status >= 500 && i + 1 < attempts) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      return data;
    } catch (e) {
      if (e instanceof AsaasError) throw e;
      const why = e && e.name === "AbortError" ? "tempo esgotado" : "sem resposta";
      lastErr = new AsaasError(`Recebimentos indisponíveis (${why}). Tente de novo em instantes.`, 502, "unavailable");
      log.warn("call.network", { method, path: redactPath(path), why });
      if (i + 1 < attempts) continue;
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/** O log guarda a forma da rota, não ids de cobrança/conta de alguém. */
function redactPath(path) {
  // Segmento com dígito = id (pay_…, uuid, número); nome de rota não tem dígito.
  return String(path)
    .split("?")[0]
    .split("/")
    .map((seg) => (/\d/.test(seg) ? ":id" : seg))
    .join("/");
}

/** Abre a chave selada da subconta. Erro de abertura não carrega o valor. */
function openSellerKey(apiKeyEnc) {
  if (!apiKeyEnc) throw new AsaasError("Conta de recebimento sem chave.", 409, "seller_without_key");
  try {
    return secretBox.open(apiKeyEnc);
  } catch {
    throw new AsaasError("Chave da conta de recebimento ilegível.", 500, "seller_key_unreadable");
  }
}

function digits(s) {
  return String(s || "").replace(/\D+/g, "");
}

function requireId(id, what) {
  const s = String(id || "").trim();
  if (!s || !/^[A-Za-z0-9_-]+$/.test(s)) throw new AsaasError(`${what} inválido.`, 400, "invalid_id");
  return encodeURIComponent(s);
}

// ─────────────────────────── Subconta do vendedor ───────────────────────────

/**
 * Cria a subconta (conta de recebimento) do vendedor.
 *
 * @param {Object} user  { name, email, cpfCnpj, birthDate (AAAA-MM-DD, PF), companyType (PJ),
 *                         mobilePhone, address, addressNumber, complement, province, postalCode, incomeValueCents }
 * @returns {{ accountId, walletId, apiKeyEnc, status }}  A chave volta SELADA.
 */
async function createSellerAccount(user) {
  const u = user || {};
  const cpfCnpj = digits(u.cpfCnpj);
  if (cpfCnpj.length !== 11 && cpfCnpj.length !== 14) {
    throw new AsaasError("CPF/CNPJ inválido.", 400, "invalid_document");
  }
  if (cpfCnpj.length === 11 && !u.birthDate) {
    throw new AsaasError("Data de nascimento obrigatória para CPF.", 400, "missing_birth_date");
  }
  const body = {
    name: String(u.name || "").trim(),
    email: String(u.email || "").trim(),
    cpfCnpj,
    mobilePhone: digits(u.mobilePhone) || undefined,
    address: u.address || undefined,
    addressNumber: u.addressNumber || undefined,
    complement: u.complement || undefined,
    province: u.province || undefined,
    postalCode: digits(u.postalCode) || undefined,
    incomeValue: centsToReais(u.incomeValueCents),
  };
  if (cpfCnpj.length === 11) body.birthDate = u.birthDate;
  else body.companyType = u.companyType || undefined;
  if (!body.name || !body.email) throw new AsaasError("Nome e e-mail obrigatórios.", 400, "missing_fields");

  const data = await call("POST", "/accounts", body);
  if (!data.id || !data.walletId || !data.apiKey) {
    // Sem a chave a subconta existe do outro lado e não temos como operá-la:
    // erro alto, para o suporte recuperar, em vez de gravar meia conta.
    throw new AsaasError("Conta de recebimento criada sem dados completos.", 502, "incomplete_account");
  }
  return {
    accountId: String(data.id),
    walletId: String(data.walletId),
    apiKeyEnc: secretBox.seal(String(data.apiKey)),
    status: data.accountStatus || data.status || null,
  };
}

/**
 * Liga (ou ajusta) a Conta Escrow da subconta.
 *
 * ⚠️ Só LIGA. `enabled:false` não existe nesta função (D7). E a mudança de
 * `daysToExpire` só vale para recebimentos novos — as garantias em curso
 * seguem com o prazo de quando nasceram.
 * (Endpoint e campos confirmados na sonda A3.)
 */
async function configureEscrow(accountId, { daysToExpire } = {}) {
  const days = Number(daysToExpire);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new AsaasError("Prazo da garantia inválido.", 400, "invalid_days");
  }
  const data = await call("POST", `/accounts/${requireId(accountId, "Conta")}/escrow`, {
    enabled: true,
    daysToExpire: days,
  });
  return { enabled: data.enabled !== false, daysToExpire: Number.isInteger(data.daysToExpire) ? data.daysToExpire : days };
}

/**
 * Situação do cadastro (KYC) da subconta, pela chave DELA.
 * Cada parte vem como `APPROVED` | `AWAITING_APPROVAL` | `PENDING` | `REJECTED`
 * (documentação também `NOT_SENT`); `general` é a que decide se recebe Pix.
 */
async function getAccountStatus({ sellerApiKeyEnc } = {}) {
  const apiKey = openSellerKey(sellerApiKeyEnc);
  const d = await call("GET", "/myAccount/status", undefined, { apiKey });
  return {
    id: d.id ? String(d.id) : null,
    commercialInfo: d.commercialInfo || null,
    bankAccountInfo: d.bankAccountInfo || null,
    documentation: d.documentation || null,
    general: d.general || null,
  };
}

/**
 * Documentos que o Asaas pede à subconta, com o LINK de envio (`onboardingUrl`)
 * quando ele existe.
 *
 * ⚠️ Logo depois de criar a conta a lista pode vir vazia (o Asaas monta em
 * segundos) e o link pode vir `null` — a tela mostra "aguarde" e consulta de novo.
 * Só sai daqui tipo, título, situação e link: nada de dado do titular.
 */
async function listAccountDocuments({ sellerApiKeyEnc } = {}) {
  const apiKey = openSellerKey(sellerApiKeyEnc);
  const d = await call("GET", "/myAccount/documents", undefined, { apiKey });
  const rows = Array.isArray(d.data) ? d.data : [];
  return rows.map((x) => ({
    type: x.type ? String(x.type) : null,
    title: x.title ? String(x.title).slice(0, 200) : null,
    status: x.status ? String(x.status) : null,
    onboardingUrl: typeof x.onboardingUrl === "string" && /^https:\/\//.test(x.onboardingUrl) ? x.onboardingUrl : null,
  }));
}

/** Eventos que a SUBCONTA precisa nos mandar: as cobranças dela e o cadastro. */
const SELLER_WEBHOOK_EVENTS = Object.freeze([
  "PAYMENT_RECEIVED",
  "PAYMENT_REFUNDED",
  "PAYMENT_PARTIALLY_REFUNDED",
  "PAYMENT_OVERDUE",
  "PAYMENT_DELETED",
  "ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED",
  "ACCOUNT_STATUS_GENERAL_APPROVAL_REJECTED",
  "ACCOUNT_STATUS_GENERAL_APPROVAL_PENDING",
  "ACCOUNT_STATUS_GENERAL_APPROVAL_AWAITING_APPROVAL",
  "ACCOUNT_STATUS_DOCUMENT_APPROVED",
  "ACCOUNT_STATUS_DOCUMENT_REJECTED",
  "ACCOUNT_STATUS_DOCUMENT_PENDING",
  "ACCOUNT_STATUS_DOCUMENT_AWAITING_APPROVAL",
]);

/**
 * Cadastra o NOSSO webhook na subconta (pela chave dela).
 *
 * ⚠️ O webhook da conta-mãe NÃO recebe as cobranças da subconta: sem este
 * cadastro a venda é paga e ninguém aqui fica sabendo. O token é o mesmo que o
 * `/webhooks/asaas` confere; ele vai no corpo para o Asaas e nunca para o log.
 */
async function registerSellerWebhook({ sellerApiKeyEnc, url, authToken, email } = {}) {
  const apiKey = openSellerKey(sellerApiKeyEnc);
  if (!/^https:\/\//.test(String(url || ""))) throw new AsaasError("URL do aviso inválida.", 400, "invalid_webhook_url");
  if (!authToken) throw new AsaasError("Aviso sem token.", 400, "missing_webhook_token");
  const data = await call(
    "POST",
    "/webhooks",
    {
      name: "freelandoo-recebimentos",
      url: String(url),
      email: email || undefined,
      enabled: true,
      interrupted: false,
      apiVersion: 3,
      authToken: String(authToken),
      sendType: "SEQUENTIALLY",
      events: SELLER_WEBHOOK_EVENTS,
    },
    { apiKey }
  );
  return { id: data.id ? String(data.id) : null };
}

// ──────────────────────────────── Cobrança ──────────────────────────────────

/** Cliente (o comprador) DENTRO da subconta: acha pelo documento ou cria. */
async function ensureCustomer(customer, apiKey) {
  const c = customer || {};
  const cpfCnpj = digits(c.cpfCnpj);
  if (cpfCnpj.length !== 11 && cpfCnpj.length !== 14) {
    throw new AsaasError("CPF/CNPJ do comprador inválido.", 400, "invalid_document");
  }
  const found = await call("GET", `/customers?cpfCnpj=${cpfCnpj}&limit=1`, undefined, { apiKey });
  const hit = Array.isArray(found.data) ? found.data[0] : null;
  if (hit && hit.id) return String(hit.id);
  const created = await call(
    "POST",
    "/customers",
    { name: String(c.name || "").trim() || "Comprador", cpfCnpj, email: c.email || undefined, notificationDisabled: true },
    { apiKey }
  );
  if (!created.id) throw new AsaasError("Comprador não registrado.", 502, "customer_failed");
  return String(created.id);
}

/**
 * Split da comissão para a carteira da plataforma: fixa (`platformFeeCents`) OU percentual
 * (`platformFeePercent`), nunca as duas. Sem comissão = `undefined` (sem split).
 */
async function buildSplit(r) {
  const hasFixed = r.platformFeeCents !== undefined && r.platformFeeCents !== null && Number(r.platformFeeCents) !== 0;
  const hasPct = r.platformFeePercent !== undefined && r.platformFeePercent !== null && Number(r.platformFeePercent) !== 0;
  if (hasFixed && hasPct) throw new AsaasError("Comissão fixa OU percentual, não as duas.", 400, "invalid_split");

  let split;
  if (hasFixed || hasPct) {
    const wallet = await platformWalletId();
    if (hasFixed) {
      const feeReais = centsToReais(r.platformFeeCents);
      if (Number(r.platformFeeCents) >= Number(r.amountCents)) {
        throw new AsaasError("Comissão maior que a venda.", 400, "invalid_split");
      }
      split = [{ walletId: wallet, fixedValue: feeReais }];
    } else {
      const pct = Number(r.platformFeePercent);
      if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) {
        throw new AsaasError("Comissão percentual inválida.", 400, "invalid_split");
      }
      split = [{ walletId: wallet, percentualValue: Number(pct.toFixed(4)) }];
    }
  }

  return split;
}

/**
 * Cobrança Pix EMITIDA PELA SUBCONTA do vendedor, com split da comissão para a
 * carteira da plataforma.
 *
 * @param {Object} req
 * @param {string} req.sellerApiKeyEnc    Chave selada da subconta.
 * @param {number} req.amountCents        Total pago pelo comprador.
 * @param {number=} req.platformFeeCents  Comissão fixa (centavos). 0/ausente = sem split.
 * @param {number=} req.platformFeePercent Comissão percentual (0–100). Exclusiva com a fixa.
 * @param {Object} req.customer           { name, cpfCnpj, email }
 * @param {string} req.externalReference  Id do NOSSO pedido/intenção.
 * @param {string} req.dueDate            AAAA-MM-DD.
 * @param {string=} req.description
 */
async function createCharge(req) {
  const r = req || {};
  const value = centsToReais(r.amountCents);
  if (!r.externalReference) throw new AsaasError("Cobrança sem referência do pedido.", 400, "missing_reference");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.dueDate || ""))) {
    throw new AsaasError("Vencimento inválido.", 400, "invalid_due_date");
  }

  const split = await buildSplit(r);

  const apiKey = openSellerKey(r.sellerApiKeyEnc);
  const customerId = await ensureCustomer(r.customer, apiKey);
  const payment = await call(
    "POST",
    "/payments",
    {
      customer: customerId,
      billingType: "PIX",
      value,
      dueDate: r.dueDate,
      description: r.description ? String(r.description).slice(0, 500) : undefined,
      externalReference: String(r.externalReference),
      ...(split ? { split } : {}),
    },
    { apiKey }
  );
  if (!payment.id) throw new AsaasError("Cobrança não criada.", 502, "charge_failed");

  // O QR é leitura: se falhar, a cobrança EXISTE e o pedido segue (a página
  // pode pedir o QR de novo). Por isso não estoura a criação.
  let pix = null;
  try {
    const q = await call("GET", `/payments/${requireId(payment.id, "Cobrança")}/pixQrCode`, undefined, { apiKey });
    pix = { payload: q.payload || null, encodedImage: q.encodedImage || null, expirationDate: q.expirationDate || null };
  } catch (e) {
    log.warn("charge.pix_qr_missing", { code: e && e.code });
  }

  return {
    id: String(payment.id),
    status: payment.status || null,
    amountCents: reaisToCentsOrNull(payment.value),
    invoiceUrl: payment.invoiceUrl || null,
    pix,
    provider: NAME,
  };
}

// ─────────────────────────────── Assinatura ─────────────────────────────────
//
// Mensalidade (comunidade paga, A13): a ASSINATURA é da subconta de quem recebe (o líder). Cada mês o Asaas gera
// uma cobrança Pix dela, com o mesmo split; essas cobranças chegam no webhook como PAYMENT_* comuns, com
// `payment.subscription` preenchido.
//
// ⚠️ Os avisos SUBSCRIPTION_* do Asaas ficam numa aba separada do painel de webhooks (a armadilha da mig 237), e o
// webhook já cadastrado nas subcontas não os assina. Nada aqui depende deles: o ciclo inteiro anda pelos
// PAYMENT_* e pelo que a plataforma decide (cancelar = DELETE nosso).

/**
 * Cria a assinatura mensal por Pix NA SUBCONTA, com o split da comissão.
 * @param {Object} req { sellerApiKeyEnc, amountCents, platformFeeCents?|platformFeePercent?, customer,
 *                       externalReference, nextDueDate (AAAA-MM-DD), description? }
 */
async function createSubscription(req) {
  const r = req || {};
  const value = centsToReais(r.amountCents);
  if (!r.externalReference) throw new AsaasError("Assinatura sem referência.", 400, "missing_reference");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.nextDueDate || ""))) {
    throw new AsaasError("Vencimento inválido.", 400, "invalid_due_date");
  }
  const split = await buildSplit(r);
  const apiKey = openSellerKey(r.sellerApiKeyEnc);
  const customerId = await ensureCustomer(r.customer, apiKey);
  const sub = await call(
    "POST",
    "/subscriptions",
    {
      customer: customerId,
      billingType: "PIX",
      cycle: "MONTHLY",
      value,
      nextDueDate: r.nextDueDate,
      description: r.description ? String(r.description).slice(0, 500) : undefined,
      externalReference: String(r.externalReference),
      ...(split ? { split } : {}),
    },
    { apiKey }
  );
  if (!sub.id) throw new AsaasError("Assinatura não criada.", 502, "subscription_failed");
  return { id: String(sub.id), status: sub.status || null, nextDueDate: sub.nextDueDate || null, provider: NAME };
}

/** Cobranças geradas pela assinatura (as mais recentes primeiro, como o Asaas devolve). */
async function listSubscriptionPayments(subscriptionId, { sellerApiKeyEnc } = {}) {
  const apiKey = openSellerKey(sellerApiKeyEnc);
  const data = await call(
    "GET",
    `/subscriptions/${requireId(subscriptionId, "Assinatura")}/payments?limit=20`,
    undefined,
    { apiKey }
  );
  const list = Array.isArray(data.data) ? data.data : [];
  return list
    .filter((p) => p && p.id)
    .map((p) => ({
      id: String(p.id),
      status: p.status ? String(p.status) : null,
      dueDate: p.dueDate || null,
      amountCents: reaisToCentsOrNull(p.value),
      invoiceUrl: p.invoiceUrl || null,
    }));
}

/** QR do Pix de uma cobrança da subconta (`null` se o Asaas não devolveu). */
async function getPixQrCode(paymentId, { sellerApiKeyEnc } = {}) {
  const apiKey = openSellerKey(sellerApiKeyEnc);
  const q = await call("GET", `/payments/${requireId(paymentId, "Cobrança")}/pixQrCode`, undefined, { apiKey });
  if (!q || !q.payload) return null;
  return { payload: q.payload, encodedImage: q.encodedImage || null, expirationDate: q.expirationDate || null };
}

/**
 * Encerra a assinatura NA HORA (o Asaas não tem "no fim do ciclo": quem guarda o mês pago é a plataforma). Leva
 * junto as cobranças dela ainda não pagas; as pagas ficam. Já apagada (404) = `{ already: true }`.
 */
async function cancelSubscription(subscriptionId, { sellerApiKeyEnc } = {}) {
  const apiKey = openSellerKey(sellerApiKeyEnc);
  try {
    const data = await call("DELETE", `/subscriptions/${requireId(subscriptionId, "Assinatura")}`, undefined, { apiKey });
    return { id: String(subscriptionId), deleted: data.deleted !== false, already: false };
  } catch (e) {
    if (e instanceof AsaasError && e.statusCode === 404) return { id: String(subscriptionId), deleted: true, already: true };
    throw e;
  }
}

/** Carteira da plataforma (destino do split). ENV primeiro; senão, a da conta-mãe. */
let cachedWallet = null;
async function platformWalletId() {
  const cfg = config();
  if (cfg && cfg.platformWalletId) return cfg.platformWalletId;
  if (cachedWallet) return cachedWallet;
  const data = await call("GET", "/wallets");
  const w = Array.isArray(data.data) ? data.data[0] : null;
  if (!w || !w.id) throw new AsaasError("Carteira da plataforma não encontrada.", 503, "no_platform_wallet");
  cachedWallet = String(w.id);
  return cachedWallet;
}

// ──────────────────────────────── Garantia ──────────────────────────────────

/**
 * Estado da garantia de uma cobrança. `null` quando ainda não existe (logo
 * depois do pagamento o Asaas pode não ter criado — sonda S5).
 *
 * ⚠️ É a ÚNICA fonte do estado da garantia. O aviso de split diz que o split
 * foi feito, não que o dinheiro está livre.
 */
async function getEscrow(paymentId, { sellerApiKeyEnc } = {}) {
  const apiKey = sellerApiKeyEnc ? openSellerKey(sellerApiKeyEnc) : undefined;
  let data;
  try {
    data = await call("GET", `/payments/${requireId(paymentId, "Cobrança")}/escrow`, undefined, { apiKey });
  } catch (e) {
    if (e instanceof AsaasError && e.statusCode === 404) return null;
    throw e;
  }
  if (!data || !data.id) return null;
  return {
    id: String(data.id),
    status: data.status || null,
    expirationDate: data.expirationDate || null,
    finishDate: data.finishDate || null,
    finishReason: data.finishReason || null,
  };
}

/**
 * Libera a garantia: o saldo destrava NA SUBCONTA do vendedor.
 *
 * ⚠️ O id é o DA GARANTIA (de `getEscrow`), não o da cobrança. Mandar o da
 * cobrança devolve 404 — e um 404 aqui não pode ser lido como "já liberado".
 */
async function finishEscrow(escrowId, { sellerApiKeyEnc } = {}) {
  const apiKey = sellerApiKeyEnc ? openSellerKey(sellerApiKeyEnc) : undefined;
  const data = await call("POST", `/escrow/${requireId(escrowId, "Garantia")}/finish`, {}, { apiKey });
  return { id: String(data.id || escrowId), status: data.status || null };
}

// ───────────────────────────── Estorno e tarifa ─────────────────────────────

/**
 * Estorno (total, ou parcial com `amountCents`). Pela chave da subconta: a
 * cobrança é dela.
 */
async function refund(paymentId, { sellerApiKeyEnc, amountCents, description } = {}) {
  const apiKey = openSellerKey(sellerApiKeyEnc);
  const body = {};
  if (amountCents !== undefined) body.value = centsToReais(amountCents);
  if (description) body.description = String(description).slice(0, 500);
  const data = await call("POST", `/payments/${requireId(paymentId, "Cobrança")}/refund`, body, { apiKey });
  return { id: String(data.id || paymentId), status: data.status || null };
}

/**
 * Tarifa real cobrada pelo gateway, em centavos (`value − netValue`).
 *
 * ⚠️ `null` quando não dá para apurar (campo ausente, valor incoerente) — NUNCA
 * zero. O livro financeiro distingue "não apurada" de "gratuita".
 */
async function getChargeFee(paymentId, { sellerApiKeyEnc } = {}) {
  const apiKey = sellerApiKeyEnc ? openSellerKey(sellerApiKeyEnc) : undefined;
  const p = await call("GET", `/payments/${requireId(paymentId, "Cobrança")}`, undefined, { apiKey });
  const gross = reaisToCentsOrNull(p.value);
  const net = reaisToCentsOrNull(p.netValue);
  if (gross === null || net === null) return { grossCents: gross, netCents: net, feeCents: null };
  const fee = gross - net;
  return { grossCents: gross, netCents: net, feeCents: fee >= 0 && fee <= gross ? fee : null };
}

/**
 * Situação da cobrança (só o que o EscrowGuard precisa para não pedir o mesmo
 * estorno duas vezes). `refunding` = estorno já pedido ou feito.
 */
const REFUND_STATUSES = new Set(["REFUNDED", "REFUND_REQUESTED", "REFUND_IN_PROGRESS"]);
async function getPaymentStatus(paymentId, { sellerApiKeyEnc } = {}) {
  const apiKey = sellerApiKeyEnc ? openSellerKey(sellerApiKeyEnc) : undefined;
  const p = await call("GET", `/payments/${requireId(paymentId, "Cobrança")}`, undefined, { apiKey });
  const status = p && p.status ? String(p.status) : null;
  return { status, refunding: status !== null && REFUND_STATUSES.has(status) };
}

module.exports = {
  name: NAME,
  AsaasError,
  BASE_URLS,
  config,
  isConfigured,
  environment,
  centsToReais,
  reaisToCentsOrNull,
  // capacidades do trilho de custódia (contract.SELLER_ESCROW_CAPABILITIES)
  createSellerAccount,
  configureEscrow,
  getAccountStatus,
  listAccountDocuments,
  registerSellerWebhook,
  SELLER_WEBHOOK_EVENTS,
  createCharge,
  createSubscription,
  listSubscriptionPayments,
  getPixQrCode,
  cancelSubscription,
  getEscrow,
  finishEscrow,
  refund,
  getPaymentStatus,
  getChargeFee,
  // só para os testes
  _internal: { redactPath, resetWalletCache: () => (cachedWallet = null) },
};
