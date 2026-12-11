// test/community-membership-escrow.e2e.js
//
// A13 — Comunidade paga (`community_membership`) no trilho de custódia, contra Postgres de verdade, gateway DUBLADO.
// O ciclo inteiro de uma assinatura na subconta do líder:
//   rota antiga = checkout de sempre; rota `asaas_escrow`: líder sem conta / abaixo do mínimo = fora; sem CPF = pede;
//   com tudo = assinatura Pix na subconta com split. COBRA: 1º Pix pago = membro + garantia + livro + "pago até".
//   RENOVA: aviso de vencimento (uma vez por mês), 2º mês pago = garantia nova e "pago até" estendido; vencido =
//   inadimplente, pago depois volta a ativo. CANCELA NO FIM DO CICLO: para de cobrar na hora, membro fica até o fim
//   do mês pago e sai na varredura; Pix pago depois do cancelamento volta. ESTORNA: mês devolvido = pagamento
//   revertido, garantia fechada, livro estornado, assinatura encerrada e membro fora. E ainda: inadimplente depois
//   da carência sai; 1º Pix vencido expira; Pix abandonado refeito; sair da comunidade; privada→pública; valor
//   menor; estorno parcial; falha do Pix.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK (o pool dos serviços vira SAVEPOINT dela).
//   npm run test:community-membership-escrow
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
    for (const col of ["nome VARCHAR(160)", "senha TEXT", "cpf VARCHAR(14)", "avatar TEXT"]) {
      await c.query(`ALTER TABLE public.tb_user ADD COLUMN IF NOT EXISTS ${col}`);
    }
    await mig("700_pagamentos_seller_account_escrow.sql");
    await mig("701_pagamentos_seller_onboarding.sql");
    await mig("702_pagamentos_escrow_dispute.sql");
    if (!(await one(c, "SELECT to_regclass('public.tb_payment_route') AS t")).t) {
      await mig("740_payment_route_tax_ledger.sql");
      await mig("741_fin_ledger_user_uuid.sql");
    }
    for (const f of [
      "743_fin_nfse_queue_taker.sql", "744_affiliate_fiscal_payout.sql", "745_fin_habituality.sql",
      "746_mp_split_delivery.sql", "747_fin_nfse_emission.sql",
    ]) {
      await c.query("SAVEPOINT mig_b");
      try { await mig(f); await c.query("RELEASE SAVEPOINT mig_b"); }
      catch (e) { await c.query("ROLLBACK TO SAVEPOINT mig_b"); console.log(`  (${f} não aplica aqui: ${e.message})`); }
    }
    await mig("706_store_escrow_rail.sql");
    await mig("710_community_membership_escrow_rail.sql");
    await mig("710_community_membership_escrow_rail.sql"); // idempotente
    await mig("712_vaquinha_escrow_rail.sql"); // A14b: o webhook de assinatura também pergunta ao patrocínio de bolsa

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

    // ── gateway antigo dublado ───────────────────────────────────────────────
    const gw = { checkouts: [] };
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
    };

    // ── gateway de custódia dublado (subconta do líder) ──────────────────────
    const esc = { subs: [], payments: {}, canceled: [], refunds: [], failNext: false };
    const fakeRail = {
      async createSubscription(req) {
        if (esc.failNext) { esc.failNext = false; throw Object.assign(new Error("fora"), { code: "unavailable", statusCode: 502 }); }
        esc.subs.push(req);
        const id = `sub_${esc.subs.length}_${crypto.randomUUID().slice(0, 6)}`;
        // O Asaas gera a 1ª cobrança junto com a assinatura.
        esc.payments[id] = [{ id: `pay_${id}_1`, status: "PENDING", dueDate: req.nextDueDate, amountCents: req.amountCents, invoiceUrl: `https://pix.test/${id}/1` }];
        return { id, status: "ACTIVE", nextDueDate: req.nextDueDate, provider: "asaas" };
      },
      async listSubscriptionPayments(id) { return (esc.payments[id] || []).slice(); },
      async getPixQrCode(pid) { return { payload: `000201${pid}`, encodedImage: "img" }; },
      async cancelSubscription(id, opts) { esc.canceled.push({ id, ...opts }); return { id, deleted: true, already: false }; },
      async refund(pid, opts) { esc.refunds.push({ pid, ...opts }); return { id: pid, status: "REFUND_REQUESTED" }; },
      async getEscrow(pid) { return { id: `esc_${pid}`, status: "ACTIVE" }; },
    };

    const clock = { t: new Date("2026-12-11T15:00:00Z") };
    const StoreEscrow = require("../src/services/payments/StoreEscrowService");
    StoreEscrow._setDeps({ pool: nested, rail: () => fakeRail, now: () => new Date(clock.t) });
    const PaymentRouter = require("../src/services/payments/PaymentRouter");
    const CommunityStorage = require("../src/storages/CommunityStorage");
    CommunityStorage.getHighestSubprofile = async () => ({ has_subprofile: true });
    CommunityStorage.getEntitlement = async () => ({ member_cap: 99 });
    const PlanService = require("../src/services/PlanService");
    PlanService.businessGates = async () => ({ members_enabled: true });
    const Notif = require("../src/services/NotificationService");
    const reminders = [];
    Notif.notifyCommunityMembershipDue = async (a) => { reminders.push(a); return { ok: true }; };
    const Svc = require("../src/services/CommunityMembershipService");
    const CommunityService = require("../src/services/CommunityService");
    const webhook = require("../src/services/payments/AsaasWebhookService").createAsaasWebhookService({ rail: () => fakeRail });

    // ── semente ──────────────────────────────────────────────────────────────
    const user = async (nome, cpf = null) => {
      const id = crypto.randomUUID();
      await c.query(
        `INSERT INTO public.tb_user (id_user, nome, email, senha, cpf, username) VALUES ($1, $2, $3, 'x', $4, $5)`,
        [id, nome, `a13-${id.slice(0, 8)}@teste.local`, cpf, `a13_${id.slice(0, 8)}`]
      );
      return id;
    };
    const leader = await user("Líder A13");
    const leaderNoAcc = await user("Líder sem conta");
    await c.query(
      `INSERT INTO public.tb_seller_account (id_user, asaas_account_id, asaas_wallet_id, asaas_api_key_enc, asaas_status,
         escrow_enabled, escrow_days_to_expire, doc_number, doc_type)
       VALUES ($1, 'acc_a13', 'wal_a13', 'v1:selada-a13', 'APPROVED', true, 30, '11144477735', 'CPF')`,
      [leader]
    );
    const machine = await one(c, `SELECT id_machine FROM public.tb_machine ORDER BY id_machine LIMIT 1`);
    const community = async (owner, monthly, name) => {
      const co = await CommunityStorage.createCommunity(nested, {
        id_user: owner, id_machine: machine.id_machine, display_name: name, bio: null, avatar_url: null, theme: null,
        kind: "common",
        address: { street: "Rua A13", number: "1", complement: null, neighborhood: "Centro", cep: "01310100", estado: "SP", municipio: "Sao Paulo" },
      });
      await CommunityStorage.setPrivacy(nested, co.id_profile, { privacy: "private", monthly_cents: monthly });
      await CommunityStorage.addMember(nested, co.id_profile, owner, "leader");
      return co.id_profile;
    };
    const cOk = await community(leader, 2990, "Comunidade A13");
    const cNoAcc = await community(leaderNoAcc, 2990, "Comunidade sem conta");
    const cCheap = await community(leader, 500, "Comunidade barata");
    const settings = await CommunityStorage.getSettings(nested);
    const feeWant = Math.round((2990 * Number(settings.platform_fee_percent)) / 100);
    const hasLedger = !!(await one(c, "SELECT to_regclass('public.tb_fin_ledger') AS t")).t;

    const setRail = async (rail) => {
      await c.query(`UPDATE public.tb_payment_route SET rail = $1 WHERE flow_type = 'community_membership'`, [rail]);
      PaymentRouter.invalidateCache();
    };
    const sub = (id) => one(c, `SELECT * FROM public.tb_community_member_sub WHERE id_sub = $1`, [id]);
    const subOf = (comm, u) => one(c, `SELECT * FROM public.tb_community_member_sub WHERE id_community_profile = $1 AND id_user = $2 ORDER BY id_sub DESC LIMIT 1`, [comm, u]);
    const isMember = async (comm, u) => !!(await CommunityStorage.getMembership(nested, comm, u));
    const holds = (pid) => c.query(`SELECT * FROM public.tb_escrow_hold WHERE flow_type = 'community_membership' AND source_id = $1`, [pid]).then((r) => r.rows);
    const ledgerN = async (pid, kind) =>
      hasLedger
        ? (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_fin_ledger WHERE flow_type = 'community_membership' AND source_id = $1 AND entry_kind = $2`, [pid, kind])).n
        : null;
    const payEvent = (event, row, n, over = {}) => ({
      id: `evt_${event}_${n}`,
      event,
      payment: {
        id: `pay_${row.asaas_subscription_id}_${n}`, subscription: row.asaas_subscription_id, externalReference: `cms_${row.id_sub}`,
        value: Number(row.monthly_cents) / 100, billingType: "PIX", ...over,
      },
    });
    const brt = (d) => new Date(d).toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" });
    const checkout = (u, comm, body = {}) => Svc.createCheckout({ id_user: u, email: null }, { id_profile: comm }, body);
    const subscribeAndPay = async (u, comm, dueDate) => {
      const r = await checkout(u, comm);
      const row = await subOf(comm, u);
      await webhook.dispatch(payEvent("PAYMENT_RECEIVED", row, 1, { dueDate }));
      return { r, row: await sub(row.id_sub) };
    };

    const r710 = await one(c, `SELECT min_amount_cents FROM public.tb_payment_route WHERE flow_type = 'community_membership'`);
    check("mig 710: mínimo R$ 10 na rota da comunidade paga", Number(r710 && r710.min_amount_cents) === 1000, r710);
    const nt = await one(c, `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'tb_notification_type_chk'`);
    check("mig 710: aviso community_membership_due aceito (uma vez só)", !nt || (nt.d.match(/community_membership_due/g) || []).length === 1);

    console.log("— trilho antigo");
    await setRail("legacy_mp_holdback");
    const legacyU = await user("Membro do legado", "52998224725");
    const rLeg = await checkout(legacyU, cOk);
    check("rota antiga = checkout de sempre", !!rLeg.checkout_url && gw.checkouts.length === 1 && !rLeg.rail, rLeg);
    check("linha nasce no legado", (await subOf(cOk, legacyU)).payment_rail === "legacy");
    check("nenhuma assinatura na subconta", esc.subs.length === 0);

    console.log("— trilho de custódia: fora do checkout");
    await setRail("asaas_escrow");
    const m1 = await user("Membro A13", "39053344705");
    const noAcc = await checkout(m1, cNoAcc);
    check("líder sem conta de recebimento = seller_receiving", noAcc.code === "seller_receiving" && noAcc.statusCode === 409, noAcc);
    const cheap = await checkout(m1, cCheap);
    check("mensalidade abaixo do mínimo = below_min", cheap.code === "below_min", cheap);
    const noCpfU = await user("Membro sem CPF");
    const noCpf = await checkout(noCpfU, cOk);
    check("sem CPF = buyer_document", noCpf.code === "buyer_document" && noCpf.statusCode === 400, noCpf);
    check("nada foi cobrado", esc.subs.length === 0);
    const pubView = await CommunityService.getById({ id_profile: cNoAcc }, { id_user: m1 });
    const mc = pubView && pubView.community && pubView.community.membership_checkout;
    check("página da comunidade diz que a porta paga está fechada", !!mc && mc.available === false && mc.reason === "seller_receiving", mc);

    console.log("— COBRA: 1º mês");
    const r1 = await checkout(m1, cOk);
    const s1 = esc.subs[0];
    check("assinatura criada na subconta do líder", !!s1 && s1.sellerApiKeyEnc === "v1:selada-a13", s1 && s1.sellerApiKeyEnc);
    check("valor e split da taxa", s1.amountCents === 2990 && s1.platformFeeCents === feeWant, { a: s1.amountCents, f: s1.platformFeeCents, feeWant });
    check("1º vencimento hoje (BRT) e referência da linha", s1.nextDueDate === "2026-12-11" && /^cms_\d+$/.test(s1.externalReference), s1);
    check("CPF de quem paga vai para o Pix", s1.customer.cpfCnpj === "39053344705");
    check("devolve o Pix (link + QR)", r1.rail === "asaas_escrow" && /^https:\/\/pix\.test\//.test(r1.checkout_url) && !!(r1.pix && r1.pix.payload), r1);
    let row1 = await subOf(cOk, m1);
    check("linha pendente no trilho novo, com a subconta e a taxa travadas",
      row1.status === "pending" && row1.payment_rail === "asaas_escrow" && row1.seller_user_id === leader && Number(row1.platform_fee_cents) === feeWant, row1);
    check("ainda não é membro", !(await isMember(cOk, m1)));

    const ev1 = payEvent("PAYMENT_RECEIVED", row1, 1, { dueDate: "2026-12-11" });
    const w1 = await webhook.dispatch(ev1);
    check("webhook: cobrança da assinatura vai para a comunidade", w1.subscription === true && w1.ok === true && w1.renewal === false, w1);
    row1 = await sub(row1.id_sub);
    check("virou membro", await isMember(cOk, m1));
    check("assinatura ativa", row1.status === "active");
    check("pago até 11/01 23:59 (BRT)", brt(row1.paid_until) === "2027-01-11 23:59:59", brt(row1.paid_until));
    const p1 = ev1.payment.id;
    const h1 = await holds(p1);
    check("garantia do mês (8 dias) com a taxa", h1.length === 1 && h1[0].status === "HELD" && Number(h1[0].amount_cents) === 2990 && Number(h1[0].platform_fee_cents) === feeWant && h1[0].seller_user_id === leader && h1[0].buyer_user_id === m1, h1[0]);
    check("id da garantia carimbado", h1[0] && h1[0].asaas_escrow_id === `esc_${p1}`);
    check("livro: venda do mês", hasLedger ? (await ledgerN(p1, "SALE")) === 1 : true);
    const mp1 = await one(c, `SELECT * FROM public.tb_community_member_payment WHERE asaas_payment_id = $1`, [p1]);
    check("pagamento do mês no painel (trilho novo, líquido)", !!mp1 && mp1.payment_rail === "asaas_escrow" && Number(mp1.net_cents) === 2990 - feeWant, mp1);
    const again = await webhook.dispatch(ev1);
    check("reentrega não duplica", again.already === true && (await holds(p1)).length === 1 && (hasLedger ? (await ledgerN(p1, "SALE")) === 1 : true), again);
    const sum1 = await Svc.getSummary({ id_user: leader }, { id_profile: cOk });
    check("resumo do líder: em liberação = líquido do mês", Number(sum1.summary.waiting_cents) === 2990 - feeWant && Number(sum1.summary.available_cents) === 0, sum1.summary);
    const view1 = await CommunityService.getById({ id_profile: cOk }, { id_user: m1 });
    check("página mostra 'pago até' para o membro", view1.community.viewer_sub && view1.community.viewer_sub.rail === "asaas_escrow" && !!view1.community.viewer_sub.paid_until, view1.community.viewer_sub);

    console.log("— RENOVA");
    clock.t = new Date("2027-01-09T12:00:00Z");
    esc.payments[row1.asaas_subscription_id].unshift({ id: `pay_${row1.asaas_subscription_id}_2`, status: "PENDING", dueDate: "2027-01-11", amountCents: 2990, invoiceUrl: "https://pix.test/2" });
    esc.payments[row1.asaas_subscription_id][1].status = "RECEIVED";
    const sw1 = await Svc.sweepEscrow({ now: new Date(clock.t) });
    check("aviso de vencimento mandado", sw1.reminded === 1 && reminders.length === 1 && reminders[0].recipient_user_id === m1 && String(reminders[0].due_date).startsWith("2027-01-11"), { sw1, reminders });
    const sw2 = await Svc.sweepEscrow({ now: new Date(clock.t) });
    check("aviso não repete no mesmo mês", sw2.reminded === 0 && reminders.length === 1, sw2);
    const bill = await Svc.getBill({ id_user: m1 }, { id_profile: cOk });
    check("'Pagar mensalidade' traz o Pix do mês", bill.bill && bill.bill.id === `pay_${row1.asaas_subscription_id}_2` && bill.bill.due_date === "2027-01-11" && !!bill.bill.pix, bill);
    const ev2 = payEvent("PAYMENT_RECEIVED", row1, 2, { dueDate: "2027-01-11" });
    const w2 = await webhook.dispatch(ev2);
    row1 = await sub(row1.id_sub);
    check("2º mês pago = renovação", w2.renewal === true, w2);
    check("pago até 11/02", brt(row1.paid_until) === "2027-02-11 23:59:59", brt(row1.paid_until));
    check("garantia nova para o 2º mês", (await holds(ev2.payment.id)).length === 1 && (await holds(p1)).length === 1);
    check("livro: 2ª venda", hasLedger ? (await ledgerN(ev2.payment.id, "SALE")) === 1 : true);
    const ev3o = payEvent("PAYMENT_OVERDUE", row1, 3, { dueDate: "2027-02-11" });
    clock.t = new Date("2027-02-12T12:00:00Z");
    await webhook.dispatch(ev3o);
    check("mês vencido = inadimplente (segue membro)", (await sub(row1.id_sub)).status === "past_due" && (await isMember(cOk, m1)));
    const sw3 = await Svc.sweepEscrow({ now: new Date(clock.t) });
    check("dentro da carência ninguém sai", sw3.lapsed === 0 && (await isMember(cOk, m1)), sw3);
    await webhook.dispatch(payEvent("PAYMENT_RECEIVED", row1, 3, { dueDate: "2027-02-11" }));
    row1 = await sub(row1.id_sub);
    check("pagou atrasado = volta a ativo, pago até 11/03", row1.status === "active" && brt(row1.paid_until) === "2027-03-11 23:59:59", { s: row1.status, p: brt(row1.paid_until) });

    console.log("— CANCELA NO FIM DO CICLO");
    clock.t = new Date("2027-02-20T12:00:00Z");
    const can = await Svc.cancelAtPeriodEnd({ id_user: m1 }, { id_profile: cOk });
    row1 = await sub(row1.id_sub);
    check("cancelar devolve até quando vale", can.ok === true && brt(can.access_until) === "2027-03-11 23:59:59", can);
    check("assinatura apagada na subconta (para de cobrar já)", esc.canceled.some((x) => x.id === row1.asaas_subscription_id && x.sellerApiKeyEnc === "v1:selada-a13"));
    check("linha cancelada com o acesso pago guardado", row1.status === "canceled" && brt(row1.access_until) === "2027-03-11 23:59:59" && !row1.access_ended_at, row1);
    check("continua membro até o fim do mês pago", await isMember(cOk, m1));
    const can2 = await Svc.cancelAtPeriodEnd({ id_user: m1 }, { id_profile: cOk });
    check("cancelar de novo = nada a cancelar", can2.statusCode === 404, can2);
    const bill2 = await Svc.getBill({ id_user: m1 }, { id_profile: cOk });
    check("a tela mostra 'vale até' e nenhum Pix a pagar", bill2.bill === null && bill2.subscription && !!bill2.subscription.access_until, bill2);
    const view2 = await CommunityService.getById({ id_profile: cOk }, { id_user: m1 });
    check("página mostra 'vale até'", view2.community.viewer_sub && view2.community.viewer_sub.status === "canceled" && !!view2.community.viewer_sub.access_until, view2.community.viewer_sub);
    const late = await webhook.dispatch(payEvent("PAYMENT_RECEIVED", row1, 4, { dueDate: "2027-03-11" }));
    check("Pix pago depois do cancelamento volta na hora", late.refunded_late === true && esc.refunds.some((x) => x.pid === `pay_${row1.asaas_subscription_id}_4`), late);
    check("…sem garantia nem pagamento", (await holds(`pay_${row1.asaas_subscription_id}_4`)).length === 0);
    clock.t = new Date("2027-03-05T12:00:00Z");
    await Svc.sweepEscrow({ now: new Date(clock.t) });
    check("varredura antes do fim: segue membro", await isMember(cOk, m1));
    clock.t = new Date("2027-03-12T12:00:00Z");
    const sw4 = await Svc.sweepEscrow({ now: new Date(clock.t) });
    check("varredura depois do fim: sai", sw4.ended === 1 && !(await isMember(cOk, m1)), sw4);
    const sw5 = await Svc.sweepEscrow({ now: new Date(clock.t) });
    check("…e não repete", sw5.ended === 0 && !!(await sub(row1.id_sub)).access_ended_at, sw5);

    console.log("— ESTORNA");
    const m2 = await user("Membra estornada", "11144477735");
    const { row: row2 } = await subscribeAndPay(m2, cOk, "2027-03-12");
    const p2 = `pay_${row2.asaas_subscription_id}_1`;
    check("pagou e entrou", await isMember(cOk, m2));
    const ref = await webhook.dispatch(payEvent("PAYMENT_REFUNDED", row2, 1));
    check("estorno tratado", ref.ok === true && ref.refunded === true, ref);
    const mp2 = await one(c, `SELECT * FROM public.tb_community_member_payment WHERE asaas_payment_id = $1`, [p2]);
    check("pagamento do mês revertido", mp2.status === "revertido");
    check("garantia fechada como estornada", (await holds(p2))[0].status === "REFUNDED");
    check("livro: estorno", hasLedger ? (await ledgerN(p2, "REFUND")) === 1 : true);
    check("assinatura encerrada na subconta", esc.canceled.some((x) => x.id === row2.asaas_subscription_id) && (await sub(row2.id_sub)).status === "canceled");
    check("membro fora", !(await isMember(cOk, m2)));
    const ref2 = await webhook.dispatch(payEvent("PAYMENT_REFUNDED", row2, 1));
    check("reentrega do estorno não estorna de novo", ref2.already === true && (hasLedger ? (await ledgerN(p2, "REFUND")) === 1 : true), ref2);
    const part = await webhook.dispatch(payEvent("PAYMENT_PARTIALLY_REFUNDED", row1, 3));
    check("estorno parcial não desfaz o mês", part.partial === true && (await one(c, `SELECT status FROM public.tb_community_member_payment WHERE asaas_payment_id = $1`, [`pay_${row1.asaas_subscription_id}_3`])).status !== "revertido", part);
    const sum2 = await Svc.getSummary({ id_user: leader }, { id_profile: cOk });
    check("resumo do líder não conta o mês estornado", Number(sum2.summary.total_net_cents) === 3 * (2990 - feeWant), sum2.summary);

    console.log("— inadimplente depois da carência");
    const m3 = await user("Membro que parou de pagar", "52998224725");
    const { row: row3 } = await subscribeAndPay(m3, cOk, "2027-03-12");
    check("pagou e entrou (pago até 12/04)", (await isMember(cOk, m3)) && brt(row3.paid_until) === "2027-04-12 23:59:59", brt(row3.paid_until));
    clock.t = new Date("2027-04-18T12:00:00Z");
    const sw6 = await Svc.sweepEscrow({ now: new Date(clock.t) });
    check("carência vencida: assinatura encerrada e membro fora",
      sw6.lapsed === 1 && !(await isMember(cOk, m3)) && (await sub(row3.id_sub)).status === "canceled" && esc.canceled.some((x) => x.id === row3.asaas_subscription_id), sw6);

    console.log("— 1º Pix vencido, Pix refeito, valor menor, falha");
    const m4 = await user("Membro que não pagou o 1º", "39053344705");
    await checkout(m4, cOk);
    const row4 = await subOf(cOk, m4);
    await webhook.dispatch(payEvent("PAYMENT_OVERDUE", row4, 1));
    check("1º Pix vencido = expira e apaga a assinatura", (await sub(row4.id_sub)).status === "expired" && esc.canceled.some((x) => x.id === row4.asaas_subscription_id));
    const late4 = await webhook.dispatch(payEvent("PAYMENT_RECEIVED", row4, 1, { dueDate: "2027-04-18" }));
    check("…pago depois = volta", late4.refunded_late === true && !(await isMember(cOk, m4)), late4);
    const m5 = await user("Membro indeciso", "11144477735");
    await checkout(m5, cOk);
    const row5a = await subOf(cOk, m5);
    await checkout(m5, cOk);
    const row5b = await subOf(cOk, m5);
    check("Pix abandonado refeito: mesma linha, assinatura nova, a velha apagada",
      row5a.id_sub === row5b.id_sub && row5a.asaas_subscription_id !== row5b.asaas_subscription_id && esc.canceled.some((x) => x.id === row5a.asaas_subscription_id), { a: row5a.asaas_subscription_id, b: row5b.asaas_subscription_id });
    const low = await webhook.dispatch(payEvent("PAYMENT_RECEIVED", row5b, 1, { value: 1.0, dueDate: "2027-04-18" }));
    check("pagou menos que a mensalidade = não entra", low.ignored === true && low.reason === "amount_mismatch" && !(await isMember(cOk, m5)), low);
    const m6 = await user("Membro do Pix que falhou", "52998224725");
    esc.failNext = true;
    const fail1 = await checkout(m6, cOk);
    check("falha do Pix = 502", fail1.statusCode === 502, fail1);
    const ok6 = await checkout(m6, cOk);
    check("tentar de novo funciona", ok6.rail === "asaas_escrow" && !!ok6.checkout_url, ok6);
    const evOther = await webhook.dispatch({ id: "evt_x", event: "PAYMENT_RECEIVED", payment: { id: "pay_alheio", subscription: "sub_de_outro_produto", value: 10 } });
    check("assinatura que não é de comunidade não é tratada aqui", evOther.ignored === true && evOther.reason === "intent_not_found", evOther);

    console.log("— sair da comunidade e privada→pública");
    const m7 = await user("Membro que sai", "39053344705");
    const { row: row7 } = await subscribeAndPay(m7, cOk, "2027-04-18");
    await Svc.cancelForUser(cOk, m7);
    const r7 = await sub(row7.id_sub);
    check("sair: assinatura apagada, sem acesso pendente", esc.canceled.some((x) => x.id === row7.asaas_subscription_id) && r7.status === "canceled" && !!r7.access_ended_at && !r7.access_until, r7);
    const m8 = await user("Membro que fica de graça", "11144477735");
    const { row: row8 } = await subscribeAndPay(m8, cOk, "2027-04-18");
    await Svc.releaseAllSubscriptions(cOk);
    await c.query(`UPDATE public.tb_profile SET community_privacy = 'public' WHERE id_profile = $1`, [cOk]);
    const r8 = await sub(row8.id_sub);
    check("privada→pública: para de cobrar e o membro fica", esc.canceled.some((x) => x.id === row8.asaas_subscription_id) && r8.status === "canceled" && (await isMember(cOk, m8)), r8.status);
    clock.t = new Date("2027-06-01T12:00:00Z");
    await Svc.sweepEscrow({ now: new Date(clock.t) });
    check("…e a varredura não tira ninguém depois", await isMember(cOk, m8));
    check("pendente do refeito também parou (a comunidade não cobra mais)", (await sub(row5b.id_sub)).status === "canceled");
  } catch (err) {
    fail++;
    console.error("ERRO:", err);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
    console.log(`\n${pass} ok, ${fail} falha(s)`);
    await pool.end().catch(() => {});
    process.exit(fail ? 1 : 0);
  }
})();
