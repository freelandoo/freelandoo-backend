// test/helpers/escrowHarness.js — base comum dos e2e do trilho de custódia da A14 (Baú, Vaquinha, Casa Views).
//
// Tudo numa transação que termina em ROLLBACK: o pool dos serviços vira SAVEPOINT dela. Gateway antigo (Mercado
// Pago) e gateway de custódia (subconta) dublados. Chamar ANTES de dar require nos serviços.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function makeChecker() {
  const st = { pass: 0, fail: 0 };
  const check = (label, cond, extra) => {
    if (cond === true) { st.pass++; console.log("  ok   " + label); }
    else { st.fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
  };
  return { st, check };
}

const one = async (c, sql, p = []) => (await c.query(sql, p)).rows[0];

/** Migrations da fase A/B que os fluxos de custódia precisam + as da fatia (`extra`, aplicadas 2× = idempotência). */
async function applyMigrations(c, extra = []) {
  const mig = (f) => c.query(fs.readFileSync(path.join(__dirname, "../../src/databases/migrations", f), "utf8"));
  for (const col of ["nome VARCHAR(160)", "senha TEXT", "cpf VARCHAR(14)", "ativo BOOLEAN DEFAULT TRUE", "blocked_at TIMESTAMPTZ", "is_minor BOOLEAN DEFAULT FALSE"]) {
    await c.query(`ALTER TABLE public.tb_user ADD COLUMN IF NOT EXISTS ${col}`);
  }
  await mig("700_pagamentos_seller_account_escrow.sql");
  await mig("701_pagamentos_seller_onboarding.sql");
  await mig("702_pagamentos_escrow_dispute.sql");
  if (!(await one(c, "SELECT to_regclass('public.tb_payment_route') AS t")).t) {
    await mig("740_payment_route_tax_ledger.sql");
    await mig("741_fin_ledger_user_uuid.sql");
  }
  for (const f of ["743_fin_nfse_queue_taker.sql", "744_affiliate_fiscal_payout.sql", "745_fin_habituality.sql", "746_mp_split_delivery.sql", "747_fin_nfse_emission.sql"]) {
    await c.query("SAVEPOINT mig_b");
    try { await mig(f); await c.query("RELEASE SAVEPOINT mig_b"); }
    catch (e) { await c.query("ROLLBACK TO SAVEPOINT mig_b"); console.log(`  (${f} não aplica aqui: ${e.message})`); }
  }
  await mig("706_store_escrow_rail.sql");
  for (const f of extra) { await mig(f); await mig(f); }
}

/** O pool dos serviços passa a ser savepoints da transação `c`. */
function nestPool(c) {
  let sp = 0;
  const nested = {
    async connect() {
      const name = `sp_${++sp}`;
      let open = false;
      return {
        async query(sql, params) {
          const t = typeof sql === "string" ? sql.trim().toUpperCase() : "";
          if (t === "BEGIN") { open = true; return c.query(`SAVEPOINT ${name}`); }
          if (t === "COMMIT") { open = false; return c.query(`RELEASE SAVEPOINT ${name}`); }
          if (t === "ROLLBACK") {
            if (!open) return { rows: [] };
            open = false;
            return c.query(`ROLLBACK TO SAVEPOINT ${name}`);
          }
          return c.query(sql, params);
        },
        release() {},
      };
    },
    query: (...a) => c.query(...a),
    end: async () => {},
  };
  require.cache[require.resolve("../../src/databases")].exports = nested;
  return nested;
}

/** Mercado Pago dublado (checkout de sempre). */
function fakeLegacyGateway() {
  const gw = { checkouts: [], refunds: [], feeCalls: 0 };
  const payPath = require.resolve("../../src/integrations/payments");
  require(payPath);
  const realPay = require.cache[payPath].exports;
  require.cache[payPath].exports = {
    ...realPay,
    async createCheckout(req) {
      gw.checkouts.push(req);
      const id = `fake_pref_${gw.checkouts.length}`;
      return { id, url: `https://mp.test/${id}`, provider: "mercadopago", provider_ref: id };
    },
    async getChargeFee() { gw.feeCalls++; return { fee_cents: 100, source: "mercadopago_fee", charge_id: null }; },
    async refund(req) { gw.refunds.push(req); return { ok: true }; },
    async cancelSubscription() { return { ok: true }; },
  };
  return gw;
}

/** Gateway de custódia dublado (Pix avulso, assinatura, estorno). */
function fakeRail() {
  const esc = { charges: [], refunds: [], subs: [], canceledSubs: [], failNext: false };
  const rail = {
    async createCharge(req) {
      if (esc.failNext) { esc.failNext = false; throw Object.assign(new Error("fora"), { code: "unavailable", statusCode: 502 }); }
      esc.charges.push(req);
      const id = `pay_${esc.charges.length}_${crypto.randomUUID().slice(0, 6)}`;
      return { id, invoiceUrl: `https://pix.test/${id}`, pix: { payload: `000201${id}`, encodedImage: "img" } };
    },
    async refund(pid, opts) { esc.refunds.push({ pid, ...opts }); return { id: pid, status: "REFUND_REQUESTED" }; },
    async createSubscription(req) {
      if (esc.failNext) { esc.failNext = false; throw Object.assign(new Error("fora"), { code: "unavailable", statusCode: 502 }); }
      esc.subs.push(req);
      const id = `sub_${esc.subs.length}_${crypto.randomUUID().slice(0, 6)}`;
      return { id };
    },
    async cancelSubscription(id, opts) { esc.canceledSubs.push({ id, ...opts }); return { deleted: true }; },
    async listSubscriptionPayments(id) {
      return [{ id: `${id}_p1`, status: "PENDING", dueDate: "2026-12-11", amountCents: 0, invoiceUrl: `https://pix.test/${id}_p1` }];
    },
    async getPixQrCode(id) { return { payload: `000201${id}`, encodedImage: "img" }; },
  };
  return { esc, rail };
}

/** CPF válido aleatório (cada conta de recebimento precisa de um documento só dela). */
function randomCpf() {
  const d = Array.from({ length: 9 }, () => crypto.randomInt(10));
  for (const len of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += d[i] * (len + 1 - i);
    const r = (sum * 10) % 11;
    d.push(r === 10 ? 0 : r);
  }
  return d.join("");
}

async function makeUser(c, prefix, nome, cpf = null) {
  const id = crypto.randomUUID();
  await c.query(
    `INSERT INTO public.tb_user (id_user, nome, email, senha, cpf, username) VALUES ($1, $2, $3, 'x', $4, $5)`,
    [id, nome, `${prefix}-${id.slice(0, 8)}@teste.local`, cpf, `${prefix}_${id.slice(0, 8)}`]
  );
  return id;
}

async function approvedAccount(c, userId, tag, doc = randomCpf()) {
  await c.query(
    `INSERT INTO public.tb_seller_account (id_user, asaas_account_id, asaas_wallet_id, asaas_api_key_enc, asaas_status,
       escrow_enabled, escrow_days_to_expire, doc_number, doc_type)
     VALUES ($1, $2, $3, $4, 'APPROVED', true, 30, $5, 'CPF')`,
    [userId, `acc_${tag}`, `wal_${tag}`, `v1:selada-${tag}`, doc]
  );
  return `v1:selada-${tag}`;
}

function helpers(c) {
  const PaymentRouter = require("../../src/services/payments/PaymentRouter");
  const hasLedgerP = one(c, "SELECT to_regclass('public.tb_fin_ledger') AS t").then((r) => !!r.t);
  return {
    async setRail(flow, rail) {
      await c.query(`UPDATE public.tb_payment_route SET rail = $2 WHERE flow_type = $1`, [flow, rail]);
      PaymentRouter.invalidateCache();
    },
    intentOf: (id) => one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [id]),
    session: (intent, payId) => ({
      id: intent.id_payment_intent, object: "checkout.session", metadata: intent.payload, payment_intent: payId,
      provider: "asaas", amount_total: Number(intent.amount_cents), payment_status: "paid", mode: "payment",
    }),
    charge: (payId, cents, refunded = cents) => ({ id: payId, payment_intent: payId, amount: cents, amount_refunded: refunded, provider: "asaas" }),
    holds: (flow, src) =>
      c.query(`SELECT * FROM public.tb_escrow_hold WHERE flow_type = $1 AND source_id = $2`, [flow, String(src)]).then((r) => r.rows),
    async ledgerN(flow, src, kind) {
      if (!(await hasLedgerP)) return null;
      return (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_fin_ledger WHERE flow_type = $1 AND source_id = $2 AND entry_kind = $3`, [flow, String(src), kind])).n;
    },
    hasLedger: () => hasLedgerP,
  };
}

module.exports = { randomCpf, makeChecker, one, applyMigrations, nestPool, fakeLegacyGateway, fakeRail, makeUser, approvedAccount, helpers };
