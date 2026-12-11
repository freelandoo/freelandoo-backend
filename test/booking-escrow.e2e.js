// test/booking-escrow.e2e.js
//
// A10 — sinal do agendamento no trilho de custódia, contra Postgres de verdade, gateway DUBLADO.
//   • rota no trilho antigo = nada muda (checkout de sempre, repasse com holdback);
//   • rota em `asaas_escrow`: profissional sem conta de recebimento / abaixo do mínimo / perfil-clan = fora;
//     sem CPF de quem paga = pede o CPF; com tudo = Pix na subconta do profissional com split da taxa;
//     pago = garantia + livro e NENHUM repasse; reentrega não duplica; estorno total cancela, fecha a garantia e
//     estorna no livro; pago depois de expirar = confirma se o horário está livre, senão devolve na hora;
//     falha da cobrança expira a reserva.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK (o pool dos serviços vira SAVEPOINT dela).
//   npm run test:booking-escrow
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pool = require("../src/databases");

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond === true) { pass++; console.log("  ok   " + label); }
  else { fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
}
const one = async (c, sql, p = []) => (await c.query(sql, p)).rows[0];

(async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const mig = (f) => c.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
    // banco local reduzido: colunas que a produção tem
    for (const col of ["nome VARCHAR(160)", "senha TEXT", "cpf VARCHAR(14)"]) {
      await c.query(`ALTER TABLE public.tb_user ADD COLUMN IF NOT EXISTS ${col}`);
    }
    await mig("700_pagamentos_seller_account_escrow.sql");
    await mig("701_pagamentos_seller_onboarding.sql");
    await mig("702_pagamentos_escrow_dispute.sql");
    if (!(await one(c, "SELECT to_regclass('public.tb_payment_route') AS t")).t) {
      await mig("740_payment_route_tax_ledger.sql");
      await mig("741_fin_ledger_user_uuid.sql");
    }
    // colunas do livro que vieram depois (B6–B9), se o banco local não tem
    for (const f of ["743_fin_nfse_queue_taker.sql", "744_affiliate_fiscal_payout.sql", "745_fin_habituality.sql"]) {
      await c.query("SAVEPOINT mig_b");
      try { await mig(f); await c.query("RELEASE SAVEPOINT mig_b"); }
      catch (e) { await c.query("ROLLBACK TO SAVEPOINT mig_b"); console.log(`  (${f} não aplica aqui: ${e.message})`); }
    }
    await mig("706_store_escrow_rail.sql");
    await mig("707_booking_escrow_rail.sql");

    // ── pool dos serviços = savepoints desta transação ───────────────────────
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
    require.cache[require.resolve("../src/databases")].exports = nested;

    // ── gateway antigo dublado (Mercado Pago) ────────────────────────────────
    const gw = { checkouts: [], refunds: [] };
    const payPath = require.resolve("../src/integrations/payments");
    require(payPath);
    const realPay = require.cache[payPath].exports;
    require.cache[payPath].exports = {
      ...realPay,
      async createCheckout(req) {
        gw.checkouts.push(req);
        const id = `fake_pref_${gw.checkouts.length}`;
        return { id, url: `https://mp.test/${id}`, provider: "mercadopago", provider_ref: id };
      },
      async getChargeFee() { return { fee_cents: 100, source: "mercadopago_fee", charge_id: null }; },
      async refund(a) { gw.refunds.push(a); return { ok: true }; },
    };

    // ── gateway de custódia dublado (subconta do vendedor) ───────────────────
    const esc = { charges: [], refunds: [], failNext: false };
    const fakeRail = {
      async createCharge(req) {
        if (esc.failNext) { esc.failNext = false; throw Object.assign(new Error("fora"), { code: "unavailable", statusCode: 502 }); }
        esc.charges.push(req);
        const id = `pay_${esc.charges.length}_${crypto.randomUUID().slice(0, 6)}`;
        return { id, invoiceUrl: `https://pix.test/${id}`, pix: { payload: `000201${id}`, encodedImage: "img" } };
      },
      async refund(pid, opts) { esc.refunds.push({ pid, ...opts }); return { id: pid, status: "REFUND_REQUESTED" }; },
    };

    // avisos (assíncronos, fora do teste): dublados
    require("../src/services/NotificationService").notifyBookingReceived = async () => ({ ok: true });
    require("../src/services/BookingAlertService").notifyBookingConfirmed = async () => ({ ok: true });

    const StoreEscrow = require("../src/services/payments/StoreEscrowService");
    StoreEscrow._setDeps({ pool: nested, rail: () => fakeRail });
    const PaymentRouter = require("../src/services/payments/PaymentRouter");
    const StoreGovernanceService = require("../src/services/StoreGovernanceService");
    const BookingService = require("../src/services/BookingService");
    const BookingPayoutService = require("../src/services/BookingPayoutService");
    const BookingStorage = require("../src/storages/BookingStorage");
    const { resolvePlatformFee, estimateProcessorFee, professionalNet } = require("../src/utils/bookingFee");

    let feeCalls = 0;
    const payNow = require.cache[payPath].exports;
    const origFee = payNow.getChargeFee;
    payNow.getChargeFee = async (...a) => { feeCalls++; return origFee(...a); };

    // ── semente ──────────────────────────────────────────────────────────────
    const user = async (nome, cpf = null) => {
      const id = crypto.randomUUID();
      await c.query(
        `INSERT INTO public.tb_user (id_user, nome, email, senha, cpf, username) VALUES ($1, $2, $3, 'x', $4, $5)`,
        [id, nome, `a10-${id.slice(0, 8)}@teste.local`, cpf, `a10_${id.slice(0, 8)}`]
      );
      return id;
    };
    const pro = await user("Profissional A10");
    const proNoAcc = await user("Profissional sem conta");
    const clanOwner = await user("Dono do clan A10");
    const clientNoCpf = await user("Cliente sem CPF");
    const clientCpf = await user("Cliente A10", "52998224725");
    const profile = async (owner, clan = false) => {
      const id = crypto.randomUUID();
      await c.query(
        `INSERT INTO public.tb_profile (id_profile, id_user, display_name, sub_profile_slug, is_user_account, is_clan, is_community, is_visible, id_category)
         VALUES ($1, $2, 'Agenda A10', $3, TRUE, $4, FALSE, TRUE, (SELECT id_category FROM public.tb_category LIMIT 1))`,
        [id, owner, `a10-${id.slice(0, 8)}`, clan]
      );
      return id;
    };
    const pPro = await profile(pro);
    const pNoAcc = await profile(proNoAcc);
    // perfil-clan de verdade exige taxonomia própria (chk_profile_clan_taxonomy): aqui o perfil é comum e a
    // leitura do perfil o devolve como clan.
    const pClan = await profile(clanOwner);
    const ProfileStorage = require("../src/storages/ProfileStorage");
    const realGetProfile = ProfileStorage.getProfileById;
    ProfileStorage.getProfileById = async (conn, id) => {
      const p = await realGetProfile.call(ProfileStorage, conn, id);
      return p && String(id) === String(pClan) ? { ...p, is_clan: true } : p;
    };
    const service = async (idProfile, price) =>
      Number((await one(
        c,
        `INSERT INTO public.tb_profile_service (id_profile, name, description, duration_minutes, price_amount, is_active)
         VALUES ($1, 'Corte A10', 'teste', 60, $2, TRUE) RETURNING id_profile_service`,
        [idProfile, price]
      )).id_profile_service);
    const sv = await service(pPro, 5000);
    const svCheap = await service(pPro, 500);
    const svNoAcc = await service(pNoAcc, 5000);
    const svClan = await service(pClan, 5000);
    for (const [owner, acc] of [[pro, "a10"], [clanOwner, "a10c"]]) {
      await c.query(
        `INSERT INTO public.tb_seller_account (id_user, asaas_account_id, asaas_wallet_id, asaas_api_key_enc, asaas_status,
           escrow_enabled, escrow_days_to_expire, doc_number, doc_type)
         VALUES ($1, $2, $3, $4, 'APPROVED', true, 30, $5, 'CPF')`,
        [owner, `acc_${acc}`, `wal_${acc}`, `v1:selada-${acc}`, acc === "a10" ? "11144477735" : "39053344705"]
      );
    }
    const platformFee = await resolvePlatformFee(c, 5000);
    const est = estimateProcessorFee(5000, await StoreGovernanceService.getSettings());
    const profNet = professionalNet({ chargeAmountCents: 5000, platformFeeCents: platformFee, processorFeeCents: est.cents, affiliateCommissionCents: 0 });
    const splitWant = 5000 - profNet - est.cents;
    const hasLedger = !!(await one(c, "SELECT to_regclass('public.tb_fin_ledger') AS t")).t;

    const setRail = async (rail) => {
      await c.query(`UPDATE public.tb_payment_route SET rail = $1 WHERE flow_type = 'booking_deposit'`, [rail]);
      PaymentRouter.invalidateCache();
    };
    const DAY = "2031-03-11";
    const guest = (extra = {}) => ({
      client_name: "Convidada A10",
      client_whatsapp: "11987654321",
      booking_date: DAY,
      id_profile_service: sv,
      ...extra,
    });
    const nBookings = async (idProfile) =>
      (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_profile_bookings WHERE id_profile = $1`, [idProfile])).n;
    const session = (intent, payId) => ({ id: intent.id_payment_intent, metadata: intent.payload, payment_intent: payId, provider: "asaas" });

    console.log("— rota no trilho antigo");
    await setRail("legacy_mp_holdback");
    const r707 = await one(c, `SELECT min_amount_cents FROM public.tb_payment_route WHERE flow_type = 'booking_deposit'`);
    check("mig 707: mínimo da rota do sinal = R$ 10", Number(r707.min_amount_cents) === 1000, r707);
    const leg = await BookingService.createPublicBooking(null, pPro, guest({ start_time: "08:00" }));
    check("legado: vai ao checkout de sempre", !!leg.checkout_url && gw.checkouts.length === 1, leg.error);
    check("legado: reserva no trilho 'legacy'", leg.booking && leg.booking.payment_rail === "legacy");
    check("legado: nenhuma cobrança na subconta, sem pedir CPF", esc.charges.length === 0);

    console.log("— rota em asaas_escrow: fora do checkout");
    await setRail("asaas_escrow");
    const noAcc = await BookingService.createPublicBooking(null, pNoAcc, guest({ start_time: "09:00", id_profile_service: svNoAcc, client_document: "52998224725" }));
    check("profissional sem conta = 409 seller_receiving", noAcc.statusCode === 409 && noAcc.code === "seller_receiving", noAcc);
    check("recusa não cria reserva", (await nBookings(pNoAcc)) === 0);
    const cheap = await BookingService.createPublicBooking(null, pPro, guest({ start_time: "09:00", id_profile_service: svCheap, client_document: "52998224725" }));
    check("sinal abaixo do mínimo = below_min", cheap.code === "below_min", cheap);
    const clan = await BookingService.createPublicBooking(null, pClan, guest({ start_time: "09:00", id_profile_service: svClan, client_document: "52998224725" }));
    check("perfil-clan = clan_receiving (só no local)", clan.code === "clan_receiving", clan);
    const clanSite = await BookingService.createPublicBooking(null, pClan, guest({ start_time: "09:00", id_profile_service: svClan, payment_mode: "on_site" }));
    check("perfil-clan pagando no local continua agendando", clanSite.booking && clanSite.payment_mode === "on_site", clanSite.error);
    const noCpfG = await BookingService.createPublicBooking(null, pPro, guest({ start_time: "09:00" }));
    check("convidado sem CPF = pede o CPF", noCpfG.statusCode === 400 && noCpfG.code === "buyer_document", noCpfG);
    const noCpfU = await BookingService.createPublicBooking({ id_user: clientNoCpf }, pPro, guest({ start_time: "09:00" }));
    check("conta sem CPF = pede o CPF", noCpfU.code === "buyer_document", noCpfU);

    console.log("— sinal no trilho novo");
    const ok = await BookingService.createPublicBooking(null, pPro, guest({ start_time: "10:00", client_document: "529.982.247-25" }));
    check("devolve a página do Pix", ok.checkout_url && ok.checkout_url.startsWith("https://pix.test/"), ok);
    check("devolve o copia e cola", ok.pix && /^000201/.test(ok.pix.payload || ""));
    const ch1 = esc.charges[0] || {};
    check("Pix pela chave da subconta do profissional", ch1.sellerApiKeyEnc === "v1:selada-a10");
    check("valor = o sinal de sempre", ch1.amountCents === 5000, ch1.amountCents);
    check("split = taxa da plataforma", ch1.platformFeeCents === splitWant && splitWant === platformFee, { got: ch1.platformFeeCents, want: splitWant, platformFee });
    check("CPF digitado vai limpo ao Pix", ch1.customer && ch1.customer.cpfCnpj === "52998224725");
    check("nada foi ao checkout antigo", gw.checkouts.length === 1);
    const b1 = await one(c, `SELECT * FROM public.tb_profile_bookings WHERE id = $1`, [ok.booking.id]);
    check("reserva nasce pending_payment no trilho asaas_escrow", b1.status === "pending_payment" && b1.payment_rail === "asaas_escrow");
    check("reserva guarda página, copia e cola e CPF", !!b1.pay_url && !!b1.pix_payload && b1.client_document === "52998224725");
    const intent1 = await one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [b1.stripe_checkout_session_id]);
    check("intenção com o tipo do fluxo e o id do pagamento", intent1 && intent1.payload.type === "booking_deposit" && !!intent1.provider_ref);
    check("referência externa do Pix = a intenção", ch1.externalReference === intent1.id_payment_intent);
    const taken = await BookingService.createPublicBooking({ id_user: clientCpf }, pPro, guest({ start_time: "10:00" }));
    check("horário segurado pela reserva pendente", !!taken.error && !taken.booking, taken);

    const StripeWebhookService = require("../src/services/StripeWebhookService");
    const conf = await StripeWebhookService.fulfillCheckoutSession(session(intent1, intent1.provider_ref));
    const b1c = await one(c, `SELECT * FROM public.tb_profile_bookings WHERE id = $1`, [b1.id]);
    check("pago = reserva confirmada", b1c.status === "confirmed" && b1c.payment_status === "paid", { status: b1c.status, conf: conf && conf.error });
    check("sem apurar tarifa (sai da subconta)", feeCalls === 0, feeCalls);
    const h1 = await one(c, `SELECT * FROM public.tb_escrow_hold WHERE flow_type = 'booking_deposit' AND source_id = $1`, [String(b1.id)]);
    check("garantia criada com valor e comissão", h1 && Number(h1.amount_cents) === 5000 && Number(h1.platform_fee_cents) === splitWant && h1.status === "HELD", h1);
    check("garantia de convidado sem comprador", h1 && h1.buyer_user_id === null);
    const days = h1 ? (new Date(h1.release_at) - Date.now()) / 86400000 : 0;
    check("libera em ~8 dias", days > 7.9 && days < 8.1, days);
    const payout = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_booking_payout WHERE id_booking = $1`, [b1.id]);
    check("nenhum repasse com holdback", payout.n === 0);
    const skip = await BookingPayoutService.createFromBooking(b1c);
    check("repasse recusa reserva do trilho novo", skip && skip.reason === "escrow_rail", skip);
    if (hasLedger) {
      const l1 = await one(c, `SELECT * FROM public.tb_fin_ledger WHERE flow_type = 'booking_deposit' AND source_id = $1 AND entry_kind = 'SALE'`, [String(b1.id)]);
      check("livro: SALE no trilho novo", l1 && l1.rail === "asaas_escrow" && Number(l1.gross_amount_cents) === 5000, l1);
    }
    const dup = await BookingService.confirmBookingFromWebhook(intent1.id_payment_intent, intent1.provider_ref);
    const nh = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_escrow_hold WHERE flow_type = 'booking_deposit' AND source_id = $1`, [String(b1.id)]);
    check("reentrega não duplica", dup === null && nh.n === 1);

    console.log("— estorno total");
    const ref = await BookingPayoutService.handleChargeRefunded({ payment_intent: intent1.provider_ref, amount: 5000, amount_refunded: 5000 });
    const b1r = await one(c, `SELECT status, payment_status FROM public.tb_profile_bookings WHERE id = $1`, [b1.id]);
    check("estorno: reserva cancelada e devolvida", ref.ok && b1r.status === "canceled" && b1r.payment_status === "refunded", { ref, b1r });
    check("estorno: garantia REFUNDED", (await one(c, `SELECT status FROM public.tb_escrow_hold WHERE id_hold = $1`, [h1.id_hold])).status === "REFUNDED");
    if (hasLedger) {
      const lr = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_fin_ledger WHERE flow_type = 'booking_deposit' AND source_id = $1 AND entry_kind = 'REFUND'`, [String(b1.id)]);
      check("livro: estorno registrado", lr.n === 1, lr);
    }
    const ref2 = await BookingPayoutService.handleChargeRefunded({ payment_intent: intent1.provider_ref, amount: 5000, amount_refunded: 5000 });
    check("estorno repetido não faz nada", ref2.duplicate === true, ref2);

    console.log("— pago depois de expirar");
    const lateOk = await BookingService.createPublicBooking({ id_user: clientCpf }, pPro, guest({ start_time: "13:00" }));
    check("conta com CPF usa o CPF da conta", lateOk.checkout_url && esc.charges[esc.charges.length - 1].customer.cpfCnpj === "52998224725", lateOk);
    const b2 = await one(c, `SELECT * FROM public.tb_profile_bookings WHERE id = $1`, [lateOk.booking.id]);
    await BookingStorage.expireBySessionId(c, b2.stripe_checkout_session_id);
    const intent2 = await one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [b2.stripe_checkout_session_id]);
    await BookingService.confirmBookingFromWebhook(intent2.id_payment_intent, intent2.provider_ref);
    const b2c = await one(c, `SELECT status, payment_status FROM public.tb_profile_bookings WHERE id = $1`, [b2.id]);
    check("expirada e paga com horário livre = confirma", b2c.status === "confirmed" && b2c.payment_status === "paid", b2c);

    const lateNo = await BookingService.createPublicBooking(null, pPro, guest({ start_time: "15:00", client_document: "52998224725" }));
    const b3 = await one(c, `SELECT * FROM public.tb_profile_bookings WHERE id = $1`, [lateNo.booking.id]);
    await BookingStorage.expireBySessionId(c, b3.stripe_checkout_session_id);
    const other = await BookingService.createPublicBooking(null, pPro, guest({ start_time: "15:00", payment_mode: "on_site" }));
    check("outro cliente pegou o horário vago", !!(other.booking && other.booking.id), other.error);
    const intent3 = await one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [b3.stripe_checkout_session_id]);
    const nRef = esc.refunds.length;
    const late = await BookingService.confirmBookingFromWebhook(intent3.id_payment_intent, intent3.provider_ref);
    const b3c = await one(c, `SELECT status, payment_status FROM public.tb_profile_bookings WHERE id = $1`, [b3.id]);
    check("expirada e paga com horário tomado = devolve na hora", late && late.error === "refunded_late" && esc.refunds.length === nRef + 1, late);
    check("devolução pela chave da subconta", esc.refunds[esc.refunds.length - 1].sellerApiKeyEnc === "v1:selada-a10");
    check("reserva fica expirada e marcada devolvida", b3c.status === "expired" && b3c.payment_status === "refunded", b3c);
    check("sem garantia para o sinal devolvido", !(await one(c, `SELECT 1 AS x FROM public.tb_escrow_hold WHERE flow_type = 'booking_deposit' AND source_id = $1`, [String(b3.id)])));
    const late2 = await BookingService.confirmBookingFromWebhook(intent3.id_payment_intent, intent3.provider_ref);
    check("reentrega do pago tardio não devolve 2×", late2 === null && esc.refunds.length === nRef + 1, late2);
    const refLate = await BookingPayoutService.handleChargeRefunded({ payment_intent: intent3.provider_ref, amount: 5000, amount_refunded: 5000 });
    check("aviso do estorno tardio não mexe no livro", refLate.duplicate === true, refLate);

    console.log("— falha da cobrança");
    esc.failNext = true;
    const failed = await BookingService.createPublicBooking(null, pPro, guest({ start_time: "17:00", client_document: "52998224725" }));
    check("falha do Pix = 502", failed.statusCode === 502, failed);
    const bf = await one(c, `SELECT status FROM public.tb_profile_bookings WHERE id_profile = $1 AND start_time = '17:00' ORDER BY created_at DESC LIMIT 1`, [pPro]);
    check("reserva da falha expira (horário livre)", bf && bf.status === "expired", bf);

    console.log("— reconciliação do repasse");
    const rec = await BookingPayoutService.reconcileMissing();
    const p2 = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_booking_payout WHERE id_booking = $1`, [b2.id]);
    check("reconciliação não cria repasse do trilho novo", p2.n === 0, rec);
  } catch (err) {
    fail++;
    console.error("ERRO", err);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
    console.log(`\n${pass} ok, ${fail} falha(s)`);
    await pool.end().catch(() => {});
    setTimeout(() => process.exit(fail ? 1 : 0), 200);
  }
})();
