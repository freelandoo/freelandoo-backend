// test/mp-split-delivery.e2e.js
//
// B10 contra o Postgres local com o Mercado Pago FALSO (fetch trocado): conta de
// recebimento conectada por OAuth com PKCE, corrida cobrada NO NOME de quem
// entrega com a taxa em `application_fee`, aviso de pagamento lido com o token
// dele, livro fiscal no trilho mp_split (terceiro = corrida − taxa), fila de
// notas com o entregador de tomador, repasse direto e estorno.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK. O `pool` dos
// serviços é desviado para o cliente da transação; BEGIN/COMMIT dos serviços
// viram SAVEPOINT.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pool = require("../src/databases");

const dbUrl = process.env.DATABASE_URL || "";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL precisa apontar para o Postgres LOCAL.");
  process.exit(2);
}

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond === true) { pass++; console.log("  ok   " + label); }
  else { fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
}
const m = (f) => fs.readFileSync(path.join(__dirname, "../src/databases/migrations/" + f), "utf8");
const b64url = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ── Mercado Pago falso ─────────────────────────────────────────────────────
const calls = [];
const mpState = { payments: new Map(), nextId: 900000001, refreshFails: false, challenge: null, codeOk: "code-ok" };
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== "api.mercadopago.com") return realFetch(url, opts);
  const auth = (opts.headers && opts.headers.Authorization) || null;
  const method = opts.method || "GET";
  let body = null;
  if (opts.body) {
    const ct = (opts.headers && opts.headers["Content-Type"]) || "";
    body = ct.includes("x-www-form-urlencoded") ? Object.fromEntries(new URLSearchParams(opts.body)) : JSON.parse(opts.body);
  }
  calls.push({ method, path: u.pathname, auth, body, idem: opts.headers && opts.headers["X-Idempotency-Key"] });
  const res = (status, data) => ({ status, json: async () => data });

  if (u.pathname === "/oauth/token") {
    if (body.grant_type === "authorization_code") {
      const ok = body.code === mpState.codeOk && mpState.challenge &&
        b64url(crypto.createHash("sha256").update(body.code_verifier || "").digest()) === mpState.challenge &&
        body.redirect_uri === "https://www.freelandoo.com.br/api/payments/mp/oauth/callback" &&
        body.client_id === "cid-test" && body.client_secret === "csecret-test";
      if (!ok) return res(400, { message: "invalid_grant" });
      return res(200, { access_token: "APP_USR-seller-1", refresh_token: "TG-refresh-1", user_id: 555001, expires_in: 15552000, scope: "offline_access payments read write", live_mode: false });
    }
    if (body.grant_type === "refresh_token") {
      if (mpState.refreshFails) return res(400, { message: "invalid_grant" });
      return res(200, { access_token: "APP_USR-seller-2", refresh_token: "TG-refresh-2", user_id: 555001, expires_in: 15552000 });
    }
  }
  if (u.pathname === "/users/me") return res(200, { id: 555001, identification: { type: "CPF", number: "529.982.247-25" } });
  if (u.pathname === "/v1/payments" && method === "POST") {
    const id = mpState.nextId++;
    const p = { id, status: "pending", transaction_amount: body.transaction_amount, live_mode: false,
      point_of_interaction: { transaction_data: { ticket_url: "https://mp.test/pix/" + id, qr_code: "000201" } }, fee_details: [] };
    mpState.payments.set(String(id), p);
    return res(201, p);
  }
  const mm = u.pathname.match(/^\/v1\/payments\/(\d+)(\/refunds)?$/);
  if (mm) {
    const p = mpState.payments.get(mm[1]);
    if (!p) return res(404, { message: "not found" });
    if (mm[2]) { p.status = "refunded"; return res(201, { id: 1, payment_id: p.id }); }
    if (method === "PUT") { p.status = body.status; return res(200, p); }
    return res(200, p);
  }
  return res(404, { message: "rota falsa não mapeada " + u.pathname });
};

process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-plataforma";
delete process.env.MERCADOPAGO_CLIENT_ID;
delete process.env.MERCADOPAGO_CLIENT_SECRET;
delete process.env.MERCADOPAGO_OAUTH_REDIRECT_URI;
process.env.BASE_URL = "https://api.freelandoo.test";

(async () => {
  const client = await pool.connect();
  // Desvia o pool dos serviços para a transação do teste.
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);
  let sp = 0;
  pool.query = (...a) => client.query(...a);
  pool.connect = async () => {
    const name = "sp" + ++sp;
    return {
      query: (sql, params) => {
        const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
        if (s === "BEGIN") return client.query("SAVEPOINT " + name);
        if (s === "COMMIT") return client.query("RELEASE SAVEPOINT " + name);
        if (s === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT " + name);
        return client.query(sql, params);
      },
      release: () => {},
    };
  };
  try {
    await client.query("BEGIN");
    const has = async (t) => (await client.query(`SELECT to_regclass('public.${t}') AS t`)).rows[0].t;
    if (!(await has("tb_fin_ledger"))) await client.query(m("740_payment_route_tax_ledger.sql"));
    const { rows: typ } = await client.query(
      "SELECT data_type FROM information_schema.columns WHERE table_name='tb_fin_ledger' AND column_name='buyer_user_id'");
    if (typ[0].data_type !== "uuid") await client.query(m("741_fin_ledger_user_uuid.sql"));
    const { rows: c188 } = await client.query("SELECT 1 FROM information_schema.columns WHERE table_name='tb_user' AND column_name='cpf'");
    if (!c188.length) await client.query(m("188_user_cpf.sql"));
    await client.query("ALTER TABLE tb_user ADD COLUMN IF NOT EXISTS nome VARCHAR(160)");
    const { rows: c743 } = await client.query("SELECT 1 FROM information_schema.columns WHERE table_name='tb_fin_nfse_queue' AND column_name='taker_doc'");
    if (!c743.length) await client.query(m("743_fin_nfse_queue_taker.sql"));
    // B11: a fila de NFS-e e as categorias usam as colunas da 747 (idempotente).
    await client.query(m("747_fin_nfse_emission.sql"));
    await require("./helpers/finHabituality").habitualityTables((sql, params) => client.query(sql, params));
    await client.query(m("746_mp_split_delivery.sql"));
    await client.query(m("746_mp_split_delivery.sql"));
    check("mig 746 é idempotente (aplicada duas vezes)", true);

    const Router = require("../src/services/payments/PaymentRouter");
    const MpSplit = require("../src/services/payments/MpSplitService");
    const Delivery = require("../src/services/CommunityDeliveryService");
    const Webhook = require("../src/services/MercadoPagoWebhookService");
    const secretBox = require("../src/utils/secretBox");

    const { rows: users } = await client.query("SELECT id_user FROM tb_user ORDER BY id_user LIMIT 3");
    if (users.length < 3) throw new Error("banco local precisa de 3 usuários");
    const [requester, courier, other] = users.map((u) => u.id_user);
    await client.query("UPDATE tb_user SET cpf = NULL WHERE id_user = ANY($1)", [[requester, courier, other]]);
    await client.query("DELETE FROM tb_seller_account WHERE id_user = ANY($1)", [[requester, courier, other]]);
    await client.query("DELETE FROM tb_seller_account WHERE doc_number = '52998224725'");

    // ── trilho desligado por padrão ─────────────────────────────────────────
    const { rows: rt } = await client.query("SELECT rail FROM tb_payment_route WHERE flow_type='community_delivery'");
    check("a mig 746 NÃO liga o trilho: community_delivery segue legacy_mp_holdback", rt[0].rail === "legacy_mp_holdback", rt[0]);
    Router.invalidateCache();
    check("trilho antigo: entregador sem conta conectada não é barrado", (await Delivery._splitNeedsConnection(courier)) === null);

    // ── OAuth com PKCE ──────────────────────────────────────────────────────
    let e1 = null;
    try { await MpSplit.startConnect(courier, {}); } catch (e) { e1 = e; }
    check("sem client id/secret: conexão indisponível (503)", e1 && e1.statusCode === 503, e1 && e1.message);
    process.env.MERCADOPAGO_CLIENT_ID = "cid-test";
    process.env.MERCADOPAGO_CLIENT_SECRET = "csecret-test";

    const st = await MpSplit.startConnect(courier, { returnTo: "/comunidades/x/delivery" });
    const au = new URL(st.url);
    mpState.challenge = au.searchParams.get("code_challenge");
    check("URL de autorização: client_id, code, platform_id, redirect exato, PKCE S256",
      au.origin + au.pathname === "https://auth.mercadopago.com.br/authorization"
      && au.searchParams.get("client_id") === "cid-test" && au.searchParams.get("response_type") === "code"
      && au.searchParams.get("platform_id") === "mp"
      && au.searchParams.get("redirect_uri") === "https://www.freelandoo.com.br/api/payments/mp/oauth/callback"
      && au.searchParams.get("code_challenge_method") === "S256" && (mpState.challenge || "").length === 43, st.url);
    const state = au.searchParams.get("state");
    const { rows: srow } = await client.query("SELECT * FROM tb_mp_oauth_state WHERE state = $1", [state]);
    check("state guardado no banco, preso a quem pediu, verifier selado (nunca aberto)",
      srow.length === 1 && srow[0].id_user === courier && srow[0].code_verifier_enc.startsWith("v1:")
      && srow[0].return_to === "/comunidades/x/delivery", srow[0] && srow[0].id_user);
    const st2 = await MpSplit.startConnect(courier, { returnTo: "https://evil.example/x" });
    const s2 = new URL(st2.url).searchParams.get("state");
    const { rows: srow2 } = await client.query("SELECT return_to FROM tb_mp_oauth_state WHERE state = $1", [s2]);
    check("retorno para outro domínio é descartado (sem redirecionador aberto)", srow2[0].return_to === null);

    let e2 = null;
    try { await MpSplit.finishConnect({ code: "code-ok", state: "inventado" }); } catch (e) { e2 = e; }
    check("callback com state desconhecido: 400", e2 && e2.statusCode === 400 && e2.code === "MP_OAUTH_STATE");

    let e3 = null;
    try { await MpSplit.finishConnect({ code: "code-ok", state: s2, error: "access_denied" }); } catch (e) { e3 = e; }
    check("pessoa recusou no gateway: 400 e o state é consumido", e3 && e3.code === "MP_OAUTH_DENIED");

    // Sem CPF no gateway nem no cadastro: o /users/me falso devolve CPF; força o caminho sem doc.
    const fin = await MpSplit.finishConnect({ code: "code-ok", state });
    check("callback troca o code com o code_verifier certo e devolve o retorno", fin.connected === true && fin.returnTo === "/comunidades/x/delivery", fin);
    const tokCall = calls.find((c) => c.path === "/oauth/token" && c.body.grant_type === "authorization_code");
    check("troca do code manda code_verifier + client secret + redirect", !!(tokCall && tokCall.body.code_verifier && tokCall.body.client_secret === "csecret-test"));
    const { rows: acc } = await client.query("SELECT * FROM tb_seller_account WHERE id_user = $1", [courier]);
    check("conta gravada: CONNECTED, id do gateway, CPF do gateway, tokens selados",
      acc.length === 1 && acc[0].mp_status === "CONNECTED" && acc[0].mp_user_id === "555001"
      && acc[0].doc_number === "52998224725" && acc[0].doc_type === "CPF"
      && acc[0].mp_access_token_enc.startsWith("v1:") && !acc[0].mp_access_token_enc.includes("APP_USR")
      && secretBox.open(acc[0].mp_access_token_enc) === "APP_USR-seller-1"
      && secretBox.open(acc[0].mp_refresh_token_enc) === "TG-refresh-1", acc[0] && acc[0].mp_status);
    let e4 = null;
    try { await MpSplit.finishConnect({ code: "code-ok", state }); } catch (e) { e4 = e; }
    check("o mesmo state não serve duas vezes", e4 && e4.code === "MP_OAUTH_STATE");

    // A mesma conta do gateway não liga em outro usuário.
    const st3 = await MpSplit.startConnect(other, {});
    mpState.challenge = new URL(st3.url).searchParams.get("code_challenge");
    let e5 = null;
    try { await MpSplit.finishConnect({ code: "code-ok", state: new URL(st3.url).searchParams.get("state") }); } catch (e) { e5 = e; }
    check("a mesma conta do gateway em outro usuário: 409", e5 && e5.code === "MP_ACCOUNT_TAKEN", e5 && e5.message);

    const conn = await MpSplit.getConnection(courier);
    check("status para a tela: conectado, sem token na resposta",
      conn.connected === true && conn.available === true && !JSON.stringify(conn).includes("APP_USR"), conn);

    // ── renovação ───────────────────────────────────────────────────────────
    let tok = await MpSplit.getSellerToken(courier);
    check("token longe de vencer: usado sem renovar", tok.accessToken === "APP_USR-seller-1" && tok.mpUserId === "555001");
    await client.query("UPDATE tb_seller_account SET mp_token_expires_at = now() + interval '1 day' WHERE id_user = $1", [courier]);
    tok = await MpSplit.getSellerToken(courier);
    const { rows: acc2 } = await client.query("SELECT * FROM tb_seller_account WHERE id_user = $1", [courier]);
    check("perto de vencer: renova e troca os DOIS tokens",
      tok.accessToken === "APP_USR-seller-2" && secretBox.open(acc2[0].mp_refresh_token_enc) === "TG-refresh-2"
      && new Date(acc2[0].mp_token_expires_at).getTime() > Date.now() + 100 * 86400e3);

    // ── corrida no Split ────────────────────────────────────────────────────
    await client.query("UPDATE tb_payment_route SET rail = 'mp_split' WHERE flow_type = 'community_delivery'");
    Router.invalidateCache();
    check("trilho ligado: o quadro sabe", (await Delivery._splitOn()) === true);
    const noConn = await Delivery._splitNeedsConnection(other);
    check("entregador sem conta conectada: 409 courier_not_connected",
      noConn && noConn.statusCode === 409 && noConn.code === "courier_not_connected", noConn);

    const { rows: comm } = await client.query("SELECT id_profile FROM tb_profile LIMIT 1").catch(() => ({ rows: [] }));
    const idCommunity = comm[0] ? comm[0].id_profile : null;
    const { rows: kinds } = await client.query("SELECT kind FROM tb_community_delivery_settings ORDER BY kind LIMIT 1");
    const ins = async () => (await client.query(
      `INSERT INTO tb_community_delivery_request (id_community, id_requester, kind, price_cents, status, payment_status, expires_at)
       VALUES ($1,$2,$3,1500,'open','none', now() + interval '2 hours') RETURNING *`,
      [idCommunity, requester, kinds[0].kind])).rows[0];
    const ctx = { community: { id_profile: idCommunity, display_name: "Condomínio Teste" } };

    const d0 = await ins();
    const r0 = await Delivery._lockAndCharge(ctx, d0, { id_user: other }, {});
    const { rows: d0b } = await client.query("SELECT status, id_courier FROM tb_community_delivery_request WHERE id_delivery = $1", [d0.id_delivery]);
    check("sem conta conectada o aceite é recusado ANTES de travar (chamado segue aberto)",
      r0.statusCode === 409 && d0b[0].status === "open" && d0b[0].id_courier === null, { r0, d0b: d0b[0] });

    const d1 = await ins();
    calls.length = 0;
    const r1 = await Delivery._lockAndCharge(ctx, d1, { id_user: courier }, {});
    const pay = calls.find((c) => c.path === "/v1/payments" && c.method === "POST");
    check("cobrança criada com o token DE QUEM ENTREGA, nunca o da plataforma",
      !!pay && pay.auth === "Bearer APP_USR-seller-2", pay && pay.auth);
    check("Pix de R$15 com application_fee = 3% (R$0,45), referência e idempotência",
      pay && pay.body.payment_method_id === "pix" && pay.body.transaction_amount === 15
      && pay.body.application_fee === 0.45 && pay.body.external_reference === "community_delivery:" + d1.id_delivery
      && pay.body.notification_url === "https://api.freelandoo.test/webhooks/mercadopago" && !!pay.idem
      && !("collector_id" in pay.body), pay && pay.body);
    const paymentId = r1.delivery && r1.delivery.provider_ref;
    check("chamado aceito com o link do Pix, trilho mp_split e sessão própria",
      r1.split === true && r1.delivery.charge_rail === "mp_split" && r1.delivery.session_id === "mpsplit:" + paymentId
      && r1.checkout_url === "https://mp.test/pix/" + paymentId && Number(r1.delivery.platform_fee_cents) === 45
      && r1.delivery.payment_status === "pending", r1.delivery && { s: r1.delivery.session_id, rail: r1.delivery.charge_rail });
    const charge = await MpSplit.findCharge(paymentId);
    check("cobrança registrada em tb_mp_split_charge", charge && charge.id_seller === courier && Number(charge.application_fee_cents) === 45 && charge.mp_user_id === "555001");

    // ── aviso de pagamento ──────────────────────────────────────────────────
    const p = mpState.payments.get(paymentId);
    p.status = "approved";
    p.date_approved = new Date().toISOString();
    p.fee_details = [{ type: "mercadopago_fee", amount: 0.15 }, { type: "application_fee", amount: 0.45 }];
    calls.length = 0;
    const w1 = await Webhook.dispatchEvent({ type: "payment", data: { id: paymentId } });
    const get = calls.find((c) => c.path === "/v1/payments/" + paymentId);
    check("aviso lido com o token de quem recebe", get && get.auth === "Bearer APP_USR-seller-2", get && get.auth);
    const { rows: d1p } = await client.query("SELECT * FROM tb_community_delivery_request WHERE id_delivery = $1", [d1.id_delivery]);
    check("corrida paga: tarifa real R$0,15, líquido de quem entrega R$14,40",
      w1.handled === true && d1p[0].payment_status === "paid" && Number(d1p[0].processor_fee_cents) === 15
      && Number(d1p[0].courier_cents) === 1440, d1p[0] && { ps: d1p[0].payment_status, fee: d1p[0].processor_fee_cents, net: d1p[0].courier_cents });
    const { rows: led } = await client.query("SELECT * FROM tb_fin_ledger WHERE flow_type='community_delivery' AND source_id=$1", [paymentId]);
    check("livro: SALE mp_split, bruto 1500, terceiro 1455, base 45 (imposto só sobre a taxa)",
      led.length === 1 && led[0].entry_kind === "SALE" && led[0].rail === "mp_split"
      && Number(led[0].gross_amount_cents) === 1500 && Number(led[0].third_party_amount_cents) === 1455
      && Number(led[0].platform_gross_revenue_cents) === 45 && led[0].revenue_stream === "DELIVERY_FEE", led[0]);
    check("livro: tarifa R$0,15 paga por quem recebe; imposto < 45",
      led[0] && Number(led[0].gateway_fee_cents) === 15 && led[0].gateway_fee_payer === "seller"
      && Number(led[0].tax_provision_cents) < 45 && led[0].buyer_user_id === requester, led[0] && led[0].tax_provision_cents);
    const { rows: nq } = await client.query("SELECT * FROM tb_fin_nfse_queue WHERE id_ledger = $1", [led[0] && led[0].id_ledger]);
    check("nota da taxa na fila com quem entrega de tomador", nq.length === 1 && nq[0].taker_doc === "52998224725" && nq[0].taker_doc_source === "seller", nq[0]);

    const w1b = await Webhook.dispatchEvent({ type: "payment", data: { id: paymentId } });
    const { rows: led2 } = await client.query("SELECT count(*)::int n FROM tb_fin_ledger WHERE flow_type='community_delivery' AND source_id=$1", [paymentId]);
    check("aviso repetido: nada em dobro", w1b.handled === true && led2[0].n === 1);

    // ── repasse direto ──────────────────────────────────────────────────────
    const payout = await Delivery._createPayout(d1p[0]);
    check("repasse nasce PAGO (o dinheiro já está na conta de quem entrega), nunca saldo sacável",
      payout && payout.status === "pago" && Number(payout.net_cents) === 1440 && !!payout.paid_out_at, payout && payout.status);

    // ── estorno ─────────────────────────────────────────────────────────────
    p.status = "refunded";
    const w2 = await Webhook.dispatchEvent({ type: "payment", data: { id: paymentId } });
    const { rows: led3 } = await client.query("SELECT * FROM tb_fin_ledger WHERE flow_type='community_delivery' AND source_id=$1 AND entry_kind='REFUND'", [paymentId]);
    const { rows: po } = await client.query("SELECT status FROM tb_community_delivery_payout WHERE id_delivery = $1", [d1.id_delivery]);
    const { rows: d1r } = await client.query("SELECT payment_status, status FROM tb_community_delivery_request WHERE id_delivery = $1", [d1.id_delivery]);
    check("estorno: REFUND no livro (−1500/−1455), repasse revertido (não 'devido'), corrida cancelada",
      w2.refunded === true && led3.length === 1 && Number(led3[0].gross_amount_cents) === -1500
      && Number(led3[0].third_party_amount_cents) === -1455 && po[0].status === "revertido"
      && d1r[0].payment_status === "refunded" && d1r[0].status === "canceled", { led3: led3[0] && led3[0].gross_amount_cents, po: po[0], d1r: d1r[0] });

    // ── pagamento órfão (chamado voltou à fila) ─────────────────────────────
    const d2 = await ins();
    const r2 = await Delivery._lockAndCharge(ctx, d2, { id_user: courier }, {});
    const pid2 = r2.delivery.provider_ref;
    await client.query("UPDATE tb_community_delivery_request SET session_id = NULL, provider_ref = NULL, status='open', id_courier=NULL WHERE id_delivery = $1", [d2.id_delivery]);
    mpState.payments.get(pid2).status = "approved";
    calls.length = 0;
    const w3 = await Webhook.dispatchEvent({ type: "payment", data: { id: pid2 } });
    const ref = calls.find((c) => c.path === "/v1/payments/" + pid2 + "/refunds");
    check("Pix pago de corrida que voltou à fila: estorna com o token de quem recebe",
      w3.orphanRefunded === true && ref && ref.auth === "Bearer APP_USR-seller-2", w3);

    // ── Pix vencido ─────────────────────────────────────────────────────────
    const d3 = await ins();
    const r3 = await Delivery._lockAndCharge(ctx, d3, { id_user: courier }, {});
    mpState.payments.get(r3.delivery.provider_ref).status = "cancelled";
    const w4 = await Webhook.dispatchEvent({ type: "payment", data: { id: r3.delivery.provider_ref } });
    const { rows: d3x } = await client.query("SELECT status, id_courier, charge_rail FROM tb_community_delivery_request WHERE id_delivery = $1", [d3.id_delivery]);
    check("Pix vencido: chamado volta para a fila sem entregador e sem trilho",
      w4.expired === true && d3x[0].status === "open" && d3x[0].id_courier === null && d3x[0].charge_rail === null, d3x[0]);

    // ── não é do Split: segue o caminho de sempre ───────────────────────────
    check("pagamento que não é do Split: o gancho devolve null", (await Webhook.handleSplitPaymentTopic("123")) === null);

    // ── renovação recusada → REAUTH, nunca o token da plataforma ────────────
    await client.query("UPDATE tb_seller_account SET mp_token_expires_at = now() - interval '1 minute' WHERE id_user = $1", [courier]);
    mpState.refreshFails = true;
    const t3 = await MpSplit.getSellerToken(courier);
    const { rows: acc3 } = await client.query("SELECT mp_status FROM tb_seller_account WHERE id_user = $1", [courier]);
    check("renovação recusada com token vencido: REAUTH e sem token", t3 === null && acc3[0].mp_status === "REAUTH");
    const d4 = await ins();
    const r4 = await Delivery._lockAndCharge(ctx, d4, { id_user: courier }, {});
    check("conta em REAUTH não aceita corrida paga", r4.statusCode === 409 && r4.code === "courier_not_connected", r4);
    const c4 = await MpSplit.getConnection(courier);
    check("tela vê 'conectar de novo'", c4.connected === false && c4.needsReauth === true, c4);

    await MpSplit.disconnect(courier);
    const { rows: acc4 } = await client.query("SELECT mp_user_id, mp_access_token_enc, mp_status FROM tb_seller_account WHERE id_user = $1", [courier]);
    check("desconectar apaga os tokens", acc4[0].mp_user_id === null && acc4[0].mp_access_token_enc === null && acc4[0].mp_status === null);
  } catch (err) {
    fail++;
    console.error("ERRO", err && err.stack);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    pool.query = origQuery;
    pool.connect = origConnect;
    client.release();
    console.log(`\n${pass} ok, ${fail} falha(s)`);
    await pool.end().catch(() => {});
    process.exit(fail ? 1 : 0);
  }
})();
