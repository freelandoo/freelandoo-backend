// test/course-academy-escrow.e2e.js
//
// A12 — Cursos (`course_purchase`) e mensalidade da Academia (`academy_fee`) no trilho de custódia, contra
// Postgres de verdade, gateway DUBLADO.
//   CURSOS: rota antiga = checkout de sempre; rota `asaas_escrow`: quem vende sem conta / curso de clan / abaixo do
//     mínimo = fora; sem CPF = pede; com tudo = Pix na subconta com split; pago = matrícula + garantia por compra +
//     livro; reentrega não duplica; dois Pix pagos = o segundo volta; estorno total devolve a matrícula, fecha a
//     garantia e estorna no livro; recompra depois do estorno = garantia nova; falha do Pix = 502.
//   ACADEMIA: "Pagar" depende da conta do dono; Pix na subconta com split de R$ 2,50 e CPF do vínculo; pago =
//     garantia + livro, SEM repasse manual, baixa na academia; estorno reabre lá; vencido e pago depois = vale se a
//     mensalidade não foi paga por outro pedido, senão devolve; falha do Pix solta a trava.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK (o pool dos serviços vira SAVEPOINT dela).
//   npm run test:course-academy-escrow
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
    for (const f of ["743_fin_nfse_queue_taker.sql", "744_affiliate_fiscal_payout.sql", "745_fin_habituality.sql"]) {
      await c.query("SAVEPOINT mig_b");
      try { await mig(f); await c.query("RELEASE SAVEPOINT mig_b"); }
      catch (e) { await c.query("ROLLBACK TO SAVEPOINT mig_b"); console.log(`  (${f} não aplica aqui: ${e.message})`); }
    }
    await mig("706_store_escrow_rail.sql");
    await mig("709_course_academy_escrow_rail.sql");
    await mig("709_course_academy_escrow_rail.sql"); // idempotente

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
    let feeCalls = 0;
    require.cache[payPath].exports = {
      ...realPay,
      async createCheckout(req) {
        gw.checkouts.push(req);
        const id = `fake_pref_${gw.checkouts.length}`;
        return { id, url: `https://mp.test/${id}`, provider: "mercadopago", provider_ref: id };
      },
      async getChargeFee() { feeCalls++; return { fee_cents: 100, source: "mercadopago_fee", charge_id: null }; },
    };

    // ── gateway de custódia dublado (subconta) ───────────────────────────────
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

    // ── academia dublada (Gym Provider API) ──────────────────────────────────
    const gym = { charges: {}, marked: [], reopened: [] };
    const gymProvider = require("../src/integrations/gymProvider");
    gymProvider.getPayment = async (_b, _t, id) => (gym.charges[id] ? { data: gym.charges[id] } : { error: "not_found" });
    gymProvider.markPaid = async (_b, _t, id) => { gym.marked.push(id); return { ok: true }; };
    gymProvider.reopen = async (_b, _t, id) => { gym.reopened.push(id); return { ok: true }; };

    const Notif = require("../src/services/NotificationService");
    Notif.notifyCourseSale = async () => ({ ok: true });
    Notif.notifyAcademyFee = async () => ({ ok: true });

    const StoreEscrow = require("../src/services/payments/StoreEscrowService");
    StoreEscrow._setDeps({ pool: nested, rail: () => fakeRail });
    const PaymentRouter = require("../src/services/payments/PaymentRouter");
    const StoreGovernanceService = require("../src/services/StoreGovernanceService");
    const CoursesService = require("../src/services/CoursesService");
    const AcademyFeeService = require("../src/services/AcademyFeeService");
    const StripeWebhookService = require("../src/services/StripeWebhookService");
    const secretBox = require("../src/utils/secretBox");

    // ── semente ──────────────────────────────────────────────────────────────
    const user = async (nome, cpf = null) => {
      const id = crypto.randomUUID();
      await c.query(
        `INSERT INTO public.tb_user (id_user, nome, email, senha, cpf, username) VALUES ($1, $2, $3, 'x', $4, $5)`,
        [id, nome, `a12-${id.slice(0, 8)}@teste.local`, cpf, `a12_${id.slice(0, 8)}`]
      );
      return id;
    };
    const seller = await user("Professora A12");
    const sellerNoAcc = await user("Professor sem conta");
    const clanOwner = await user("Dono do clan A12");
    const gymOwner = await user("Dono da academia A12");
    const gymOwnerNoAcc = await user("Dono de academia sem conta");
    const buyerNoCpf = await user("Aluno sem CPF");
    const buyer = await user("Aluno A12", "52998224725");
    const buyer2 = await user("Aluna A12", "39053344705");
    for (const [owner, acc, doc] of [[seller, "a12", "11144477735"], [clanOwner, "a12c", "39053344705"], [gymOwner, "a12g", "52998224725"]]) {
      await c.query(
        `INSERT INTO public.tb_seller_account (id_user, asaas_account_id, asaas_wallet_id, asaas_api_key_enc, asaas_status,
           escrow_enabled, escrow_days_to_expire, doc_number, doc_type)
         VALUES ($1, $2, $3, $4, 'APPROVED', true, 30, $5, 'CPF')`,
        [owner, `acc_${acc}`, `wal_${acc}`, `v1:selada-${acc}`, doc]
      );
    }
    const pClan = crypto.randomUUID();
    await c.query(
      `INSERT INTO public.tb_profile (id_profile, id_user, display_name, sub_profile_slug, is_user_account, is_clan, is_community, is_visible, id_category)
       VALUES ($1, $2, 'Clan A12', $3, TRUE, FALSE, FALSE, TRUE, (SELECT id_category FROM public.tb_category LIMIT 1))`,
      [pClan, clanOwner, `a12-${pClan.slice(0, 8)}`]
    );
    const ProfileStorage = require("../src/storages/ProfileStorage");
    const realGetProfile = ProfileStorage.getProfileById;
    ProfileStorage.getProfileById = async (conn, id) => {
      const p = await realGetProfile.call(ProfileStorage, conn, id);
      return p && String(id) === String(pClan) ? { ...p, is_clan: true } : p;
    };
    const course = async (owner, price, profileId = null) => {
      const slug = `a12-${crypto.randomUUID().slice(0, 8)}`;
      return (await one(
        c,
        `INSERT INTO public.courses (owner_user_id, profile_id, title, slug, price_cents, status, published_at)
         VALUES ($1, $2, 'Curso A12', $3, $4, 'published', NOW()) RETURNING *`,
        [owner, profileId, slug, price]
      ));
    };
    const cOk = await course(seller, 10000);
    const cCheap = await course(seller, 500);
    const cNoAcc = await course(sellerNoAcc, 10000);
    const cClan = await course(clanOwner, 10000, pClan);
    const pricing = await StoreGovernanceService.computeFeesFor(10000, { affiliatesAllowed: false });
    const display = pricing.display_price_cents;
    const splitWant = display - 10000 - (pricing.processor_fee_cents || 0);
    const hasLedger = !!(await one(c, "SELECT to_regclass('public.tb_fin_ledger') AS t")).t;

    const setRail = async (flow, rail) => {
      await c.query(`UPDATE public.tb_payment_route SET rail = $2 WHERE flow_type = $1`, [flow, rail]);
      PaymentRouter.invalidateCache();
    };
    const intentOf = (id) => one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [id]);
    const session = (intent, payId) => ({
      id: intent.id_payment_intent, object: "checkout.session", metadata: intent.payload, payment_intent: payId,
      provider: "asaas", amount_total: Number(intent.amount_cents), payment_status: "paid", mode: "payment",
    });
    const holds = (flow, src) =>
      c.query(`SELECT * FROM public.tb_escrow_hold WHERE flow_type = $1 AND source_id = $2`, [flow, String(src)]).then((r) => r.rows);
    const ledgerN = async (flow, src, kind) =>
      hasLedger
        ? (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_fin_ledger WHERE flow_type = $1 AND source_id = $2 AND entry_kind = $3`, [flow, String(src), kind])).n
        : null;

    const r709 = await one(c, `SELECT string_agg(flow_type || '=' || min_amount_cents, ',' ORDER BY flow_type) AS s FROM public.tb_payment_route WHERE flow_type IN ('course_purchase','academy_fee')`);
    check("mig 709: mínimo R$ 10 nas rotas de curso e academia", r709.s === "academy_fee=1000,course_purchase=1000", r709);

    // ════════════════════════════ CURSOS ════════════════════════════
    console.log("— cursos: rota no trilho antigo");
    await setRail("course_purchase", "legacy_mp_holdback");
    const leg = await CoursesService.createStripeCheckout({ id_user: buyer, email: "x@t" }, cOk.id, {});
    check("legado: vai ao checkout de sempre", !!leg.checkout_url && gw.checkouts.length === 1, leg);
    check("legado: nada na subconta", esc.charges.length === 0);
    const pubLeg = await CoursesService.getPublicBySlug(cOk.slug);
    check("legado: página pública com checkout disponível", pubLeg.course.checkout.available === true && pubLeg.course.checkout.rail === "legacy", pubLeg.course.checkout);

    console.log("— cursos: rota em asaas_escrow, fora do checkout");
    await setRail("course_purchase", "asaas_escrow");
    const noAcc = await CoursesService.createStripeCheckout({ id_user: buyer }, cNoAcc.id, {});
    check("quem vende sem conta = 409 seller_receiving", noAcc.statusCode === 409 && noAcc.code === "seller_receiving", noAcc);
    const pubNoAcc = await CoursesService.getPublicBySlug(cNoAcc.slug);
    check("página pública avisa seller_receiving", pubNoAcc.course.checkout.available === false && pubNoAcc.course.checkout.reason === "seller_receiving", pubNoAcc.course.checkout);
    const cheap = await CoursesService.createStripeCheckout({ id_user: buyer }, cCheap.id, {});
    check("curso abaixo do mínimo = below_min", cheap.code === "below_min", cheap);
    const clan = await CoursesService.createStripeCheckout({ id_user: buyer }, cClan.id, {});
    check("curso de clan = clan_receiving", clan.code === "clan_receiving", clan);
    const pubClan = await CoursesService.getPublicBySlug(cClan.slug);
    check("página pública do curso de clan = indisponível", pubClan.course.checkout.available === false && pubClan.course.checkout.reason === "clan_receiving", pubClan.course.checkout);
    const noCpf = await CoursesService.createStripeCheckout({ id_user: buyerNoCpf }, cOk.id, {});
    check("conta sem CPF = pede o CPF", noCpf.statusCode === 400 && noCpf.code === "buyer_document", noCpf);
    check("nenhuma cobrança nas recusas", esc.charges.length === 0);

    console.log("— cursos: compra no trilho novo");
    const pubOk = await CoursesService.getPublicBySlug(cOk.slug);
    check("página pública: disponível no trilho novo", pubOk.course.checkout.available === true && pubOk.course.checkout.rail === "asaas_escrow", pubOk.course.checkout);
    const ok = await CoursesService.createStripeCheckout({ id_user: buyerNoCpf }, cOk.id, { buyer_document: "529.982.247-25" });
    check("devolve a página e o copia e cola do Pix", ok.checkout_url && ok.checkout_url.startsWith("https://pix.test/") && /^000201/.test(ok.pix && ok.pix.payload), ok);
    const ch1 = esc.charges[0] || {};
    check("Pix pela chave da subconta de quem vende", ch1.sellerApiKeyEnc === "v1:selada-a12");
    check("valor = o preço de vitrine de sempre", ch1.amountCents === display, { got: ch1.amountCents, display });
    check("split = taxa de serviço (sem a parte da tarifa)", ch1.platformFeeCents === splitWant && splitWant > 0, { got: ch1.platformFeeCents, splitWant });
    check("CPF digitado vai limpo", ch1.customer && ch1.customer.cpfCnpj === "52998224725");
    const i1 = await intentOf(ok.session_id);
    check("intenção com tipo, trilho e id do pagamento", i1 && i1.payload.type === "course_purchase" && i1.payload.payment_rail === "asaas_escrow" && !!i1.provider_ref, i1 && i1.payload);
    check("referência externa do Pix = a intenção", ch1.externalReference === i1.id_payment_intent);
    check("nenhuma matrícula antes de pagar", !(await one(c, `SELECT 1 AS x FROM public.course_enrollments WHERE course_id = $1 AND user_id = $2`, [cOk.id, buyerNoCpf])));

    const f1 = await StripeWebhookService.fulfillCheckoutSession(session(i1, i1.provider_ref));
    const e1 = await one(c, `SELECT * FROM public.course_enrollments WHERE course_id = $1 AND user_id = $2`, [cOk.id, buyerNoCpf]);
    check("pago = matrícula ativa no trilho novo", e1 && e1.status === "active" && e1.payment_rail === "asaas_escrow", { e1, f1 });
    check("matrícula: valor de quem vende, total e comissão", e1 && Number(e1.amount_paid_cents) === 10000 && Number(e1.total_cents) === display && Number(e1.fee_cents) === splitWant, e1);
    check("sem apurar tarifa", feeCalls === 0, feeCalls);
    const h1 = await holds("course_purchase", i1.id_payment_intent);
    check("garantia por compra (intenção), valor e comissão", h1.length === 1 && Number(h1[0].amount_cents) === display && Number(h1[0].platform_fee_cents) === splitWant && h1[0].status === "HELD" && h1[0].seller_user_id === seller && h1[0].buyer_user_id === buyerNoCpf, h1);
    if (hasLedger) check("livro: SALE", (await ledgerN("course_purchase", i1.id_payment_intent, "SALE")) === 1);
    const f1b = await CoursesService.confirmStripeSession(session(i1, i1.provider_ref));
    check("reentrega não duplica", f1b.duplicate === true && (await holds("course_purchase", i1.id_payment_intent)).length === 1, f1b);
    const again = await CoursesService.createStripeCheckout({ id_user: buyerNoCpf }, cOk.id, { buyer_document: "52998224725" });
    check("com o curso, não compra de novo", again.status === 400 && /acesso/.test(again.error), again);

    console.log("— cursos: dois Pix pagos");
    const d1 = await CoursesService.createStripeCheckout({ id_user: buyer }, cOk.id, {});
    const d2 = await CoursesService.createStripeCheckout({ id_user: buyer }, cOk.id, {});
    check("conta com CPF usa o da conta", esc.charges[esc.charges.length - 1].customer.cpfCnpj === "52998224725");
    const di1 = await intentOf(d1.session_id);
    const di2 = await intentOf(d2.session_id);
    await StripeWebhookService.fulfillCheckoutSession(session(di1, di1.provider_ref));
    const nRef = esc.refunds.length;
    const dup = await StripeWebhookService.fulfillCheckoutSession(session(di2, di2.provider_ref));
    check("segundo Pix = devolvido na hora", dup && dup.error === "refunded_late" && esc.refunds.length === nRef + 1, dup);
    check("devolução pela chave da subconta", esc.refunds[esc.refunds.length - 1].sellerApiKeyEnc === "v1:selada-a12" && esc.refunds[esc.refunds.length - 1].pid === di2.provider_ref);
    check("sem garantia para o Pix devolvido", (await holds("course_purchase", di2.id_payment_intent)).length === 0);
    const ed = await one(c, `SELECT * FROM public.course_enrollments WHERE course_id = $1 AND user_id = $2`, [cOk.id, buyer]);
    check("matrícula continua do primeiro Pix", ed.stripe_session_id === di1.id_payment_intent && ed.status === "active", ed);
    const refLate = await CoursesService.handleChargeRefunded({ id: di2.provider_ref, payment_intent: di2.provider_ref, amount: display, amount_refunded: display });
    check("aviso do estorno do Pix devolvido não mexe em nada", refLate.ignored === true, refLate);
    const ownBuy = await CoursesService.confirmStripeSession(session({ ...di1, id_payment_intent: crypto.randomUUID(), payload: { ...di1.payload, user_id: seller } }, "pay_own"));
    check("dono pagando o próprio curso = devolvido", ownBuy.error === "refunded_late" && ownBuy.reason === "own_course", ownBuy);

    console.log("— cursos: estorno total e recompra");
    const ref = await CoursesService.handleChargeRefunded({ id: i1.provider_ref, payment_intent: i1.provider_ref, amount: display, amount_refunded: display });
    const e1r = await one(c, `SELECT status FROM public.course_enrollments WHERE id = $1`, [e1.id]);
    check("estorno: matrícula devolvida", ref.enrollment && e1r.status === "refunded", { ref, e1r });
    check("estorno: garantia REFUNDED", (await holds("course_purchase", i1.id_payment_intent))[0].status === "REFUNDED");
    if (hasLedger) check("livro: estorno registrado", (await ledgerN("course_purchase", i1.id_payment_intent, "REFUND")) === 1);
    const ref2 = await CoursesService.handleChargeRefunded({ id: i1.provider_ref, payment_intent: i1.provider_ref, amount: display, amount_refunded: display });
    check("estorno repetido não faz nada", ref2.duplicate === true, ref2);
    const part = await CoursesService.handleChargeRefunded({ id: di1.provider_ref, payment_intent: di1.provider_ref, amount: display, amount_refunded: 100 });
    check("estorno parcial só registra", part.partial === true && (await holds("course_purchase", di1.id_payment_intent))[0].status === "HELD", part);
    const re = await CoursesService.createStripeCheckout({ id_user: buyerNoCpf }, cOk.id, { buyer_document: "52998224725" });
    const ri = await intentOf(re.session_id);
    await StripeWebhookService.fulfillCheckoutSession(session(ri, ri.provider_ref));
    const e1n = await one(c, `SELECT * FROM public.course_enrollments WHERE id = $1`, [e1.id]);
    check("recompra reabre a matrícula", e1n.status === "active" && e1n.stripe_session_id === ri.id_payment_intent, e1n);
    check("recompra = garantia nova", (await holds("course_purchase", ri.id_payment_intent)).length === 1);

    console.log("— cursos: falha do Pix");
    esc.failNext = true;
    const failed = await CoursesService.createStripeCheckout({ id_user: buyer2 }, cOk.id, {});
    check("falha do Pix = 502", failed.statusCode === 502, failed);
    const fi = await one(c, `SELECT status FROM public.tb_payment_intent WHERE flow = 'course_purchase' AND id_user = $1 ORDER BY created_at DESC LIMIT 1`, [buyer2]);
    check("intenção da falha expira", fi && fi.status === "expired", fi);

    // ════════════════════════════ ACADEMIA ════════════════════════════
    console.log("— academia");
    await c.query(`INSERT INTO public.tb_academy_fee_settings (id, platform_fee_cents, holdback_days, is_active) VALUES (1, 250, 8, TRUE)
                   ON CONFLICT (id) DO UPDATE SET platform_fee_cents = 250, is_active = TRUE`);
    const token = secretBox.seal("tok-a12");
    const academy = async (owner) =>
      one(
        c,
        `INSERT INTO public.tb_academy (id_owner_user, nome, slug, api_base_url, api_token_enc, is_active, pay_callback)
         VALUES ($1, 'Academia A12', $2, 'https://gym.test', $3, TRUE, TRUE) RETURNING *`,
        [owner, `a12-${crypto.randomUUID().slice(0, 8)}`, token]
      );
    const ac = await academy(gymOwner);
    const acNoAcc = await academy(gymOwnerNoAcc);
    const member = await one(
      c,
      `INSERT INTO public.tb_academy_member (id_academy, id_user, cpf, member_name, membership_status)
       VALUES ($1, $2, '39053344705', 'Aluna A12', 'active') RETURNING *`,
      [ac.id_academy, buyer2]
    );
    const gcharge = (id, amount = 15000) => {
      gym.charges[id] = { id, cpf: "39053344705", status: "pending", amount_cents: amount, due_date: "2031-03-10" };
      return c.query(
        `INSERT INTO public.tb_academy_payment (id_academy, id_member, external_id, amount_cents, status) VALUES ($1, $2, $3, $4, 'pending')`,
        [ac.id_academy, member.id_member, id, amount]
      );
    };
    for (const id of ["m1", "m2", "m3", "m4", "mcheap", "mfail"]) await gcharge(id, id === "mcheap" ? 800 : 15000);
    const u2 = { id_user: buyer2, email: "aluna@t" };

    await setRail("academy_fee", "legacy_mp_holdback");
    check("legado: sem chave Pix cadastrada, sem 'Pagar'", (await AcademyFeeService.payEnabled(ac)) === false);
    await setRail("academy_fee", "asaas_escrow");
    check("trilho novo: 'Pagar' com o dono com conta aprovada", (await AcademyFeeService.payEnabled(ac)) === true);
    check("trilho novo: dono sem conta = sem 'Pagar'", (await AcademyFeeService.payEnabled(acNoAcc)) === false);
    const accInfo = await AcademyFeeService.getAccount({ id_user: gymOwner }, ac.id_academy);
    check("conta da academia diz o trilho e a conta pronta", accInfo.escrow_rail === true && accInfo.receiving_ready === true, accInfo);
    const accNo = await AcademyFeeService.getAccount({ id_user: gymOwnerNoAcc }, acNoAcc.id_academy);
    check("dono sem conta: receiving_ready = false", accNo.escrow_rail === true && accNo.receiving_ready === false, accNo);

    const cheapA = await AcademyFeeService.pay(u2, member.id_member, "mcheap");
    check("mensalidade abaixo do mínimo = below_min", cheapA.code === "below_min", cheapA);
    const nCh = esc.charges.length;
    const pa = await AcademyFeeService.pay(u2, member.id_member, "m1");
    const cha = esc.charges[nCh] || {};
    check("Pix da mensalidade na subconta do dono", pa.checkout_url && cha.sellerApiKeyEnc === "v1:selada-a12g", pa);
    check("valor exato e split de R$ 2,50", cha.amountCents === 15000 && cha.platformFeeCents === 250, cha);
    check("CPF = o do vínculo", cha.customer && cha.customer.cpfCnpj === "39053344705");
    const o1 = pa.order;
    check("pedido no trilho novo com sessão = intenção e id do Pix", o1.payment_rail === "asaas_escrow" && o1.session_id === pa.session_id && o1.provider_ref && o1.pix_payload && Number(o1.net_cents) === 14750 && Number(o1.processor_fee_cents) === 0, o1);
    const pa2 = await AcademyFeeService.pay(u2, member.id_member, "m1");
    check("segundo clique reaproveita o Pix", pa2.reused === true && pa2.checkout_url === pa.checkout_url && esc.charges.length === nCh + 1 && pa2.pix && pa2.pix.payload === o1.pix_payload, pa2);

    const ai1 = await intentOf(pa.session_id);
    check("intenção da mensalidade com o trilho", ai1.payload.type === "academy_fee" && ai1.payload.payment_rail === "asaas_escrow");
    const af1 = await StripeWebhookService.fulfillCheckoutSession(session(ai1, ai1.provider_ref));
    const o1p = await one(c, `SELECT * FROM public.tb_academy_fee_order WHERE id_order = $1`, [o1.id_order]);
    check("pago = pedido pago", o1p.status === "paid" && !!o1p.paid_at, { o1p, af1 });
    check("sem apurar tarifa", feeCalls === 0, feeCalls);
    const ha = await holds("academy_fee", o1.id_order);
    check("garantia com comissão de R$ 2,50", ha.length === 1 && Number(ha[0].amount_cents) === 15000 && Number(ha[0].platform_fee_cents) === 250 && ha[0].seller_user_id === gymOwner && ha[0].buyer_user_id === buyer2, ha);
    check("nenhum repasse manual", (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_academy_payout WHERE id_order = $1`, [o1.id_order])).n === 0);
    check("espelho pago e baixa na academia", gym.marked.includes("m1") && (await one(c, `SELECT status FROM public.tb_academy_payment WHERE id_academy = $1 AND external_id = 'm1'`, [ac.id_academy])).status === "paid");
    if (hasLedger) check("livro: SALE", (await ledgerN("academy_fee", o1.id_order, "SALE")) === 1);
    const af1b = await AcademyFeeService.confirmStripeSession(session(ai1, ai1.provider_ref));
    check("reentrega não duplica", af1b.already === true && (await holds("academy_fee", o1.id_order)).length === 1, af1b);

    console.log("— academia: estorno");
    const ar = await AcademyFeeService.handleChargeRefunded({ id: ai1.provider_ref, payment_intent: ai1.provider_ref, amount: 15000, amount_refunded: 15000 });
    const o1r = await one(c, `SELECT * FROM public.tb_academy_fee_order WHERE id_order = $1`, [o1.id_order]);
    check("estorno: pedido devolvido e cobrança reaberta lá", ar.handled === true && o1r.status === "refunded" && gym.reopened.includes("m1"), { ar, s: o1r.status });
    check("estorno: garantia REFUNDED", (await holds("academy_fee", o1.id_order))[0].status === "REFUNDED");
    if (hasLedger) check("livro: estorno registrado", (await ledgerN("academy_fee", o1.id_order, "REFUND")) === 1);
    const ar2 = await AcademyFeeService.handleChargeRefunded({ id: ai1.provider_ref, payment_intent: ai1.provider_ref, amount: 15000, amount_refunded: 15000 });
    check("estorno repetido não faz nada", ar2.duplicate === true, ar2);

    console.log("— academia: vencida e paga depois");
    const p2 = await AcademyFeeService.pay(u2, member.id_member, "m2");
    await StripeWebhookService.expireCheckoutSession({ id: p2.session_id, metadata: { type: "academy_fee" } }, "asaas.payment_overdue");
    check("vencida = pedido cancelado (trava solta)", (await one(c, `SELECT status FROM public.tb_academy_fee_order WHERE id_order = $1`, [p2.order.id_order])).status === "canceled");
    const ai2 = await intentOf(p2.session_id);
    await AcademyFeeService.confirmStripeSession(session(ai2, ai2.provider_ref));
    check("paga depois sem outro pedido = vale", (await one(c, `SELECT status FROM public.tb_academy_fee_order WHERE id_order = $1`, [p2.order.id_order])).status === "paid" && (await holds("academy_fee", p2.order.id_order)).length === 1);

    const p3 = await AcademyFeeService.pay(u2, member.id_member, "m3");
    await AcademyFeeService.expireBySession(p3.session_id);
    const p3b = await AcademyFeeService.pay(u2, member.id_member, "m3");
    check("novo pedido da mesma mensalidade depois de vencer", p3b.order && p3b.order.id_order !== p3.order.id_order && !p3b.reused, p3b);
    const ai3 = await intentOf(p3.session_id);
    const nR = esc.refunds.length;
    const late = await AcademyFeeService.confirmStripeSession(session(ai3, ai3.provider_ref));
    check("o Pix velho pago com outro pedido vivo = devolvido", late.error === "refunded_late" && esc.refunds.length === nR + 1 && esc.refunds[nR].sellerApiKeyEnc === "v1:selada-a12g", late);
    check("pedido velho continua cancelado, sem garantia", (await one(c, `SELECT status FROM public.tb_academy_fee_order WHERE id_order = $1`, [p3.order.id_order])).status === "canceled" && (await holds("academy_fee", p3.order.id_order)).length === 0);
    const late2 = await AcademyFeeService.confirmStripeSession(session(ai3, ai3.provider_ref));
    check("reentrega do Pix devolvido não devolve 2×", late2.already === true && esc.refunds.length === nR + 1, late2);
    const lr = await AcademyFeeService.handleChargeRefunded({ id: ai3.provider_ref, payment_intent: ai3.provider_ref, amount: 15000, amount_refunded: 15000 });
    check("aviso do estorno do Pix devolvido não mexe em nada", lr.duplicate === true, lr);
    const ai3b = await intentOf(p3b.session_id);
    await AcademyFeeService.confirmStripeSession(session(ai3b, ai3b.provider_ref));
    check("o pedido novo paga normal", (await one(c, `SELECT status FROM public.tb_academy_fee_order WHERE id_order = $1`, [p3b.order.id_order])).status === "paid");

    console.log("— academia: falha do Pix");
    esc.failNext = true;
    const pf = await AcademyFeeService.pay(u2, member.id_member, "mfail");
    check("falha do Pix = 502", pf.statusCode === 502, pf);
    check("trava solta (pedido cancelado)", !(await one(c, `SELECT 1 AS x FROM public.tb_academy_fee_order WHERE id_academy = $1 AND external_id = 'mfail' AND status IN ('pending','paid')`, [ac.id_academy])));
    const pf2 = await AcademyFeeService.pay(u2, member.id_member, "mfail");
    check("tentar de novo funciona", !!pf2.checkout_url, pf2);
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
