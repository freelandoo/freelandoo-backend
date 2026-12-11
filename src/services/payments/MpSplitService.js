// src/services/payments/MpSplitService.js
//
// Split 1:1 (Projeto B, B10, mig 746): a conta de recebimento CONECTADA de quem
// entrega e a cobrança criada NO NOME dela, com a taxa da plataforma separada
// pelo próprio gateway (`application_fee`). O dinheiro da corrida nunca passa
// pela conta da empresa.
//
//  - OAuth com PKCE: o `state` é de uso único, nasce aqui, fica no banco 10 min
//    preso a quem pediu, junto do `code_verifier` selado. O navegador só leva o
//    `state` e o `code_challenge` (S256).
//  - Tokens selados (`secretBox`); renovação antes de vencer; renovação recusada
//    = `REAUTH` (a pessoa conecta de novo). NUNCA cobrar com o token da
//    plataforma no lugar do da pessoa: seria o dinheiro de terceiro na nossa conta.
//  - Toda cobrança ganha uma linha em `tb_mp_split_charge`; o aviso do gateway
//    acha a corrida por ela.

const crypto = require("crypto");
const pool = require("../../databases");
const mp = require("../../integrations/payments/mercadoPagoClient");
const secretBox = require("../../utils/secretBox");
const { createLogger } = require("../../utils/logger");

const log = createLogger("MpSplitService");

const STATE_TTL_MS = 10 * 60 * 1000;
/** Renova quando faltar menos que isto (o token vale ~180 dias). */
const REFRESH_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;

function fail(message, statusCode = 400, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

const digits = (v) => String(v || "").replace(/\D/g, "");

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Só caminho interno do site (nunca outro domínio: o retorno não pode virar redirecionador aberto). */
function safeReturnTo(v) {
  const s = String(v || "").trim();
  if (!s.startsWith("/") || s.startsWith("//") || s.includes("\\") || s.length > 300) return null;
  return s;
}

function isEnabled() {
  return !!mp.oauthConfig() && mp.isConfigured();
}

/**
 * Começa a conexão. Devolve a URL de autorização do gateway.
 * @returns {Promise<{ url: string }>}
 */
async function startConnect(idUser, { returnTo } = {}, { client = pool } = {}) {
  const cfg = mp.oauthConfig();
  if (!cfg) throw fail("A conexão da conta de recebimento não está disponível agora.", 503, "MP_OAUTH_OFF");
  if (!idUser) throw fail("Entre na sua conta para continuar.", 401);

  const state = b64url(crypto.randomBytes(32));
  const verifier = b64url(crypto.randomBytes(48)); // 64 caracteres (PKCE pede 43–128)
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());

  await client.query(
    `INSERT INTO public.tb_mp_oauth_state (state, id_user, code_verifier_enc, return_to, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [state, idUser, secretBox.seal(verifier), safeReturnTo(returnTo), new Date(Date.now() + STATE_TTL_MS)]
  );

  const q = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    platform_id: "mp",
    state,
    redirect_uri: cfg.redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return { url: `${cfg.authUrl}?${q.toString()}` };
}

/**
 * O callback. Consome o `state` (uma vez só), troca o `code` com o
 * `code_verifier` e grava a conta conectada.
 * @returns {Promise<{ connected: true, returnTo: string|null }>}
 */
async function finishConnect({ code, state, error } = {}, { client = pool } = {}) {
  if (!state) throw fail("Pedido de conexão inválido.", 400, "MP_OAUTH_STATE");
  // Consome antes de tudo: o mesmo `state` nunca serve duas vezes, nem em erro.
  const { rows } = await client.query(
    `UPDATE public.tb_mp_oauth_state SET used_at = now()
      WHERE state = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING id_user, code_verifier_enc, return_to`,
    [String(state)]
  );
  const st = rows[0];
  if (!st) throw fail("Este pedido de conexão expirou. Tente de novo.", 400, "MP_OAUTH_STATE");
  if (error) throw fail("A conexão foi cancelada.", 400, "MP_OAUTH_DENIED");
  if (!code) throw fail("Pedido de conexão inválido.", 400, "MP_OAUTH_CODE");

  const cfg = mp.oauthConfig();
  const tok = await mp.oauthToken({
    grant_type: "authorization_code",
    code: String(code),
    redirect_uri: cfg ? cfg.redirectUri : "",
    code_verifier: secretBox.open(st.code_verifier_enc),
  });
  if (!tok.access_token || !tok.user_id) throw fail("Resposta inesperada na conexão. Tente de novo.", 502);

  // Documento da conta: o do próprio gateway; sem ele, o CPF do cadastro.
  let doc = null;
  let docType = null;
  try {
    const me = await mp.getMeAs(tok.access_token);
    const ident = me && me.identification;
    const n = digits(ident && ident.number);
    if (n.length === 11 || n.length === 14) {
      doc = n;
      docType = n.length === 11 ? "CPF" : "CNPJ";
    }
  } catch (err) {
    log.warn("connect.me_fail", { message: err && err.message });
  }
  if (!doc) {
    const u = (await client.query("SELECT cpf FROM public.tb_user WHERE id_user = $1", [st.id_user])).rows[0];
    const n = digits(u && u.cpf);
    if (n.length === 11) {
      doc = n;
      docType = "CPF";
    }
  }

  const values = [
    st.id_user,
    String(tok.user_id),
    secretBox.seal(String(tok.access_token)),
    tok.refresh_token ? secretBox.seal(String(tok.refresh_token)) : null,
    tok.expires_in ? new Date(Date.now() + Number(tok.expires_in) * 1000) : null,
    tok.scope ? String(tok.scope).slice(0, 300) : null,
    typeof tok.live_mode === "boolean" ? tok.live_mode : null,
  ];

  // A mesma conta do gateway não recebe por dois usuários daqui.
  const other = await client.query(
    "SELECT id_user FROM public.tb_seller_account WHERE mp_user_id = $1 AND id_user <> $2",
    [values[1], st.id_user]
  );
  if (other.rows.length) throw fail("Esta conta de recebimento já está ligada a outro usuário.", 409, "MP_ACCOUNT_TAKEN");

  const updated = await client.query(
    `UPDATE public.tb_seller_account
        SET mp_user_id = $2, mp_access_token_enc = $3, mp_refresh_token_enc = $4, mp_token_expires_at = $5,
            mp_scope = $6, mp_live_mode = $7, mp_status = 'CONNECTED', mp_connected_at = now(),
            mp_refreshed_at = now(), updated_at = now()
      WHERE id_user = $1
      RETURNING id_user`,
    values
  );
  if (!updated.rows.length) {
    if (!doc) throw fail("Cadastre seu CPF no perfil antes de conectar a conta de recebimento.", 422, "MP_NEEDS_DOC");
    try {
      await client.query(
        `INSERT INTO public.tb_seller_account
           (id_user, mp_user_id, mp_access_token_enc, mp_refresh_token_enc, mp_token_expires_at, mp_scope,
            mp_live_mode, mp_status, mp_connected_at, mp_refreshed_at, doc_number, doc_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'CONNECTED',now(),now(),$8,$9)`,
        [...values, doc, docType]
      );
    } catch (err) {
      if (err && err.code === "23505") {
        throw fail("Este documento já tem uma conta de recebimento em outro usuário.", 409, "MP_DOC_TAKEN");
      }
      throw err;
    }
  }
  log.info("connect.ok", { id_user: st.id_user, live_mode: values[6] });
  return { connected: true, returnTo: st.return_to || null };
}

/** O que a tela mostra (nunca token). */
async function getConnection(idUser, { client = pool } = {}) {
  const { rows } = await client.query(
    `SELECT mp_status, mp_connected_at, mp_live_mode FROM public.tb_seller_account WHERE id_user = $1`,
    [idUser]
  );
  const r = rows[0];
  return {
    available: isEnabled(),
    connected: !!(r && r.mp_status === "CONNECTED"),
    needsReauth: !!(r && r.mp_status === "REAUTH"),
    connectedAt: r && r.mp_connected_at ? r.mp_connected_at : null,
  };
}

/** Desconecta (apaga os tokens). A pessoa pode conectar de novo quando quiser. */
async function disconnect(idUser, { client = pool } = {}) {
  await client.query(
    `UPDATE public.tb_seller_account
        SET mp_user_id = NULL, mp_access_token_enc = NULL, mp_refresh_token_enc = NULL, mp_token_expires_at = NULL,
            mp_scope = NULL, mp_live_mode = NULL, mp_status = NULL, updated_at = now()
      WHERE id_user = $1`,
    [idUser]
  );
  return { connected: false };
}

/**
 * O token de acesso da conta conectada, renovado se estiver perto de vencer.
 * @returns {Promise<{ accessToken: string, mpUserId: string, doc: string, docType: string }|null>}
 *   null = sem conta conectada utilizável (nunca cair no token da plataforma).
 */
async function getSellerToken(idUser, { client = pool } = {}) {
  const { rows } = await client.query(
    `SELECT mp_user_id, mp_access_token_enc, mp_refresh_token_enc, mp_token_expires_at, mp_status,
            doc_number, doc_type
       FROM public.tb_seller_account WHERE id_user = $1`,
    [idUser]
  );
  const r = rows[0];
  if (!r || r.mp_status !== "CONNECTED" || !r.mp_access_token_enc) return null;
  const base = { mpUserId: String(r.mp_user_id), doc: r.doc_number, docType: r.doc_type };

  const exp = r.mp_token_expires_at ? new Date(r.mp_token_expires_at).getTime() : null;
  if (exp == null || exp - Date.now() > REFRESH_AHEAD_MS) {
    return { ...base, accessToken: secretBox.open(r.mp_access_token_enc) };
  }
  return refreshToken(idUser, r, base, { client });
}

async function refreshToken(idUser, r, base, { client = pool } = {}) {
  if (!r.mp_refresh_token_enc) {
    await markReauth(idUser, "no_refresh_token", { client });
    return null;
  }
  try {
    const tok = await mp.oauthToken({
      grant_type: "refresh_token",
      refresh_token: secretBox.open(r.mp_refresh_token_enc),
    });
    if (!tok.access_token) throw new Error("no_access_token");
    // Os dois tokens trocam juntos (a renovação gira também o refresh).
    await client.query(
      `UPDATE public.tb_seller_account
          SET mp_access_token_enc = $2, mp_refresh_token_enc = COALESCE($3, mp_refresh_token_enc),
              mp_token_expires_at = $4, mp_refreshed_at = now(), updated_at = now()
        WHERE id_user = $1`,
      [
        idUser,
        secretBox.seal(String(tok.access_token)),
        tok.refresh_token ? secretBox.seal(String(tok.refresh_token)) : null,
        tok.expires_in ? new Date(Date.now() + Number(tok.expires_in) * 1000) : null,
      ]
    );
    return { ...base, accessToken: String(tok.access_token) };
  } catch (err) {
    const exp = r.mp_token_expires_at ? new Date(r.mp_token_expires_at).getTime() : 0;
    // Renovação falhou mas o token ainda vale: usa e tenta de novo na próxima.
    if (exp > Date.now() + 60 * 1000) {
      log.warn("refresh.fail_still_valid", { id_user: idUser, message: err && err.message });
      return { ...base, accessToken: secretBox.open(r.mp_access_token_enc) };
    }
    await markReauth(idUser, err && err.message, { client });
    return null;
  }
}

async function markReauth(idUser, why, { client = pool } = {}) {
  log.warn("connect.reauth", { id_user: idUser, why: String(why || "").slice(0, 120) });
  await client.query(
    `UPDATE public.tb_seller_account SET mp_status = 'REAUTH', updated_at = now() WHERE id_user = $1`,
    [idUser]
  );
}

/**
 * Cria a cobrança Pix NO NOME da conta conectada, com a taxa da plataforma em
 * `application_fee`. A taxa é do servidor (congelada no aceite), nunca do navegador.
 *
 * @returns {Promise<{ paymentId: string, ticketUrl: string|null, status: string, liveMode: boolean|null }>}
 */
async function createCharge(
  { flowType, sourceId, sellerUserId, payerUserId, payerEmail, amountCents, applicationFeeCents, description, notificationUrl, idempotencyKey },
  { client = pool } = {}
) {
  const amount = Math.round(Number(amountCents));
  const fee = Math.round(Number(applicationFeeCents));
  if (!Number.isSafeInteger(amount) || amount <= 0) throw fail("valor inválido", 400);
  if (!Number.isSafeInteger(fee) || fee < 0 || fee >= amount) throw fail("taxa inválida", 400);

  const seller = await getSellerToken(sellerUserId, { client });
  if (!seller) throw fail("Conecte sua conta de recebimento para aceitar corridas pagas.", 409, "MP_SELLER_NOT_CONNECTED");

  const payload = {
    transaction_amount: mp.centsToReais(amount),
    description: String(description || "Freelandoo").slice(0, 120),
    payment_method_id: "pix",
    payer: { email: String(payerEmail || "").trim() || "comprador@freelandoo.com.br" },
    external_reference: `${flowType}:${sourceId}`,
    ...(fee > 0 ? { application_fee: mp.centsToReais(fee) } : {}),
    ...(notificationUrl ? { notification_url: notificationUrl } : {}),
    metadata: { flow_type: flowType, source_id: String(sourceId) },
  };
  const payment = await mp.createPaymentAs(seller.accessToken, payload, { idempotencyKey });
  if (!payment || !payment.id) throw fail("Resposta inesperada do gateway.", 502);
  const paymentId = String(payment.id);
  const td = (payment.point_of_interaction && payment.point_of_interaction.transaction_data) || {};

  await client.query(
    `INSERT INTO public.tb_mp_split_charge
       (payment_id, flow_type, source_id, id_seller, mp_user_id, payer_user_id, amount_cents,
        application_fee_cents, status, live_mode)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (payment_id) DO NOTHING`,
    [
      paymentId, flowType, String(sourceId), sellerUserId, seller.mpUserId, payerUserId || null, amount, fee,
      String(payment.status || "pending"), typeof payment.live_mode === "boolean" ? payment.live_mode : null,
    ]
  );
  return {
    paymentId,
    ticketUrl: td.ticket_url || null,
    status: String(payment.status || "pending"),
    liveMode: typeof payment.live_mode === "boolean" ? payment.live_mode : null,
  };
}

/** A linha da cobrança dividida (ou null: não é desta frente). */
async function findCharge(paymentId, { client = pool } = {}) {
  const { rows } = await client.query("SELECT * FROM public.tb_mp_split_charge WHERE payment_id = $1", [
    String(paymentId),
  ]);
  return rows[0] || null;
}

async function setChargeStatus(paymentId, status, { client = pool } = {}) {
  await client.query(
    "UPDATE public.tb_mp_split_charge SET status = $2, updated_at = now() WHERE payment_id = $1",
    [String(paymentId), String(status).slice(0, 40)]
  );
}

/**
 * Lê o pagamento com o token da conta conectada (o pagamento é dela).
 * Tarifas: `mercadopago_fee` (sai de quem recebe) e `application_fee` (a nossa).
 */
async function fetchPayment(charge, { client = pool } = {}) {
  const seller = await getSellerToken(charge.id_seller, { client });
  if (!seller) throw fail("conta conectada indisponível para ler o pagamento", 503, "MP_SELLER_NOT_CONNECTED");
  const payment = await mp.getPaymentAs(seller.accessToken, charge.payment_id);
  return { payment, fees: feesOf(payment), seller };
}

function feesOf(payment) {
  let gatewayFee = null;
  let applicationFee = null;
  for (const f of (payment && payment.fee_details) || []) {
    const cents = mp.reaisToCents(f.amount);
    if (f.type === "mercadopago_fee") gatewayFee = (gatewayFee || 0) + cents;
    if (f.type === "application_fee") applicationFee = (applicationFee || 0) + cents;
  }
  return { gatewayFeeCents: gatewayFee, applicationFeeCents: applicationFee };
}

/** Estorno total com o token da conta conectada (o gateway devolve as duas partes, proporcional). */
async function refundCharge(charge, { client = pool } = {}) {
  const seller = await getSellerToken(charge.id_seller, { client });
  if (!seller) throw fail("conta conectada indisponível para estornar", 503, "MP_SELLER_NOT_CONNECTED");
  return mp.refundPaymentAs(seller.accessToken, charge.payment_id, {
    idempotencyKey: `refund-${charge.payment_id}`,
  });
}

/** Pix ainda não pago: cancela para não ser pago depois de a corrida voltar à fila. */
async function cancelCharge(charge, { client = pool } = {}) {
  const seller = await getSellerToken(charge.id_seller, { client });
  if (!seller) return null;
  return mp.cancelPaymentAs(seller.accessToken, charge.payment_id);
}

module.exports = {
  STATE_TTL_MS,
  REFRESH_AHEAD_MS,
  isEnabled,
  safeReturnTo,
  startConnect,
  finishConnect,
  getConnection,
  disconnect,
  getSellerToken,
  createCharge,
  findCharge,
  setChargeStatus,
  fetchPayment,
  feesOf,
  refundCharge,
  cancelCharge,
};
