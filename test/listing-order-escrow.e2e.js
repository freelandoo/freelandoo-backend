// test/listing-order-escrow.e2e.js
//
// A11 — venda da Vitrine do condomínio/bairro no trilho de custódia, contra Postgres de verdade, gateway DUBLADO.
//   • rota no trilho antigo = nada muda (checkout de sempre, entrega "+R$3" no mesmo pagamento);
//   • rota em `asaas_escrow`: abaixo do mínimo (D10) / vendedor sem conta de recebimento = "a combinar" (sem
//     pedido); sem CPF de quem paga = pede o CPF; com tudo = Pix na subconta de quem vende com split da taxa, e a
//     entrega fica FORA do Pix (cobrada no aceite);
//   • pago = garantia + livro e NENHUM repasse; entrega aberta sem pagamento; reentrega não duplica;
//   • contestação congela a garantia; admin libera (finish) ou estorna (pela subconta) e o webhook do estorno
//     devolve o pedido e estorna no livro;
//   • pago depois de cancelar = confirma se o anúncio está no ar, senão devolve na hora; falha do Pix cancela;
//   • a lista de anúncios diz "a combinar" (checkout.available=false) sem expor nada do vendedor.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK (o pool dos serviços vira SAVEPOINT dela).
//   npm run test:listing-order-escrow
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
    await mig("708_listing_order_escrow_rail.sql");
    await mig("708_listing_order_escrow_rail.sql"); // idempotente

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

    // ── semente ──────────────────────────────────────────────────────────────
    const user = async (nome, cpf = null) => {
      const id = crypto.randomUUID();
      await c.query(
        `INSERT INTO public.tb_user (id_user, nome, email, senha, cpf, username) VALUES ($1, $2, $3, 'x', $4, $5)`,
        [id, nome, `a11-${id.slice(0, 8)}@teste.local`, cpf, `a11_${id.slice(0, 8)}`]
      );
      return id;
    };
    const seller = await user("Vizinha que vende");
    const sellerNoAcc = await user("Vizinho sem conta");
    const buyerNoCpf = await user("Comprador sem CPF");
    const buyer = await user("Comprador A11", "52998224725");
    const condo = await one(
      c,
      `INSERT INTO public.tb_profile (id_user, id_category, id_machine, is_community, id_leader_user,
         display_name, sub_profile_slug, community_kind)
       VALUES ($1, NULL, NULL, TRUE, $1, 'Condomínio A11', $2, 'condo')
       RETURNING id_profile, display_name, community_kind AS kind`,
      [seller, `condo-a11-${Date.now()}`]
    );
    await c.query(
      `INSERT INTO public.tb_seller_account (id_user, asaas_account_id, asaas_wallet_id, asaas_api_key_enc, asaas_status,
         escrow_enabled, escrow_days_to_expire, doc_number, doc_type)
       VALUES ($1, 'acc_a11', 'wal_a11', 'v1:selada-a11', 'APPROVED', true, 30, '11144477735', 'CPF')`,
      [seller]
    );
    const CommunityListingStorage = require("../src/storages/CommunityListingStorage");
    const listing = async (owner, price, title) => {
      const l = await CommunityListingStorage.create(c, { id_condo: condo.id_profile, id_user: owner, kind: "product", title, price_cents: price });
      await CommunityListingStorage.extendPaidUntil(c, l.id_listing, 1);
      return l.id_listing;
    };
    const lBolo = await listing(seller, 5000, "Bolo de cenoura");
    const lCheap = await listing(seller, 350, "Pão de queijo");
    const lNoAcc = await listing(sellerNoAcc, 5000, "Bicicleta");

    // contexto da vitrine (morador confirmado) e flag: dublados — a regra de quem é morador tem a suíte dela
    const vcPath = require.resolve("../src/utils/vitrineCommunity");
    require(vcPath);
    const realVc = require.cache[vcPath].exports;
    require.cache[vcPath].exports = {
      ...realVc,
      async vitrineContext() {
        return { community: { id_profile: condo.id_profile, display_name: condo.display_name, kind: "condo" } };
      },
    };
    require("../src/services/FeatureFlagService").isEnabled = async () => true;

    // ── gateway de custódia dublado (subconta de quem vende) ─────────────────
    const esc = { charges: [], refunds: [], finishes: [], failNext: false };
    const fakeRail = {
      async createCharge(req) {
        if (esc.failNext) { esc.failNext = false; throw Object.assign(new Error("fora"), { code: "unavailable", statusCode: 502 }); }
        esc.charges.push(req);
        const id = `pay_${esc.charges.length}_${crypto.randomUUID().slice(0, 6)}`;
        return { id, invoiceUrl: `https://pix.test/${id}`, pix: { payload: `000201${id}`, encodedImage: "img" } };
      },
      async refund(pid, opts) { esc.refunds.push({ pid, ...opts }); return { id: pid, status: "REFUND_REQUESTED" }; },
      async finishEscrow(id) { esc.finishes.push(id); return { id, status: "DONE" }; },
      async getEscrow(pid) { return { id: `esc_${pid}`, status: "ACTIVE" }; },
      async getPaymentStatus() { return { refunding: false }; },
    };

    // ── gateway antigo dublado ───────────────────────────────────────────────
    const gw = { checkouts: [], refunds: [] };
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
      async refund(a) { gw.refunds.push(a); return { ok: true }; },
      escrowRail: () => fakeRail,
    };

    require("../src/services/NotificationService").notifyListingOrder = async () => ({ ok: true });
    const StoreEscrow = require("../src/services/payments/StoreEscrowService");
    StoreEscrow._setDeps({ pool: nested, rail: () => fakeRail });
    const PaymentRouter = require("../src/services/payments/PaymentRouter");
    const Svc = require("../src/services/CommunityListingOrderService");
    const ListingSvc = require("../src/services/CommunityListingService");
    const StripeWebhookService = require("../src/services/StripeWebhookService");
    const hasLedger = !!(await one(c, "SELECT to_regclass('public.tb_fin_ledger') AS t")).t;
    const deliveryKind = (await require("../src/utils/deliveryPricing").listDeliveryTypes(c, { onlyActive: true }))[0];

    const setRail = async (rail) => {
      await c.query(`UPDATE public.tb_payment_route SET rail = $1 WHERE flow_type = 'community_listing_order'`, [rail]);
      PaymentRouter.invalidateCache();
    };
    const params = (id_listing) => ({ id_profile: condo.id_profile, id_listing });
    const nOrders = async (id_listing) =>
      (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_community_listing_order WHERE id_listing = $1`, [id_listing])).n;
    const intentOf = async (o) => one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [o.session_id]);
    const session = (intent, payId) => ({ id: intent.id_payment_intent, metadata: intent.payload, payment_intent: payId, provider: "asaas" });
    const holdOf = (id) => one(c, `SELECT * FROM public.tb_escrow_hold WHERE flow_type = 'community_listing_order' AND source_id = $1`, [String(id)]);

    console.log("— rota no trilho antigo");
    await setRail("legacy_mp_holdback");
    const r708 = await one(c, `SELECT min_amount_cents FROM public.tb_payment_route WHERE flow_type = 'community_listing_order'`);
    check("mig 708: mínimo da rota da Vitrine = R$ 10", Number(r708.min_amount_cents) === 1000, r708);
    const leg = await Svc.checkout({ id_user: buyer }, params(lBolo), deliveryKind ? { delivery_kind: deliveryKind.kind } : {});
    check("legado: vai ao checkout de sempre", !!leg.checkout_url && gw.checkouts.length === 1, leg.error);
    check("legado: pedido no trilho 'legacy'", leg.order && leg.order.payment_rail === "legacy");
    if (deliveryKind) check("legado: entrega no mesmo pagamento", Number(leg.order.delivery_cents) === Number(deliveryKind.price_cents));
    check("legado: nada na subconta", esc.charges.length === 0);
    const lst0 = await ListingSvc.list({ id_user: buyer }, { id_profile: condo.id_profile }, {});
    const lb0 = (lst0.listings || []).find((l) => String(l.id_listing) === String(lBolo));
    check("legado: lista diz que compra pela plataforma", lb0 && lb0.checkout && lb0.checkout.available === true && lb0.checkout.rail === "legacy", lb0 ? lb0.checkout : { err: lst0.error, n: (lst0.listings || []).length });

    console.log("— rota em asaas_escrow: a combinar");
    await setRail("asaas_escrow");
    const cheap = await Svc.checkout({ id_user: buyer }, params(lCheap), {});
    check("abaixo do mínimo = below_min (a combinar)", cheap.statusCode === 409 && cheap.code === "below_min" && /combine/.test(cheap.error), cheap);
    check("abaixo do mínimo não cria pedido", (await nOrders(lCheap)) === 0);
    const noAcc = await Svc.checkout({ id_user: buyer }, params(lNoAcc), {});
    check("vendedor sem conta = seller_receiving", noAcc.code === "seller_receiving", noAcc);
    check("sem conta não cria pedido", (await nOrders(lNoAcc)) === 0);
    const noCpf = await Svc.checkout({ id_user: buyerNoCpf }, params(lBolo), {});
    check("comprador sem CPF = pede o CPF", noCpf.statusCode === 400 && noCpf.code === "buyer_document", noCpf);
    const lst = await ListingSvc.list({ id_user: buyer }, { id_profile: condo.id_profile }, {});
    const byId = (id) => (lst.listings || []).find((l) => String(l.id_listing) === String(id));
    check("lista: R$ 50 com conta = compra pela plataforma", byId(lBolo).checkout.available === true && byId(lBolo).checkout.rail === "asaas_escrow");
    check("lista: R$ 3,50 = a combinar (min)", byId(lCheap).checkout.available === false && byId(lCheap).checkout.reason === "min" && byId(lCheap).checkout.min_cents === 1000, byId(lCheap).checkout);
    check("lista: vendedor sem conta = a combinar", byId(lNoAcc).checkout.available === false && byId(lNoAcc).checkout.reason === "seller_receiving");
    check("lista: nada do vendedor além do sim/não", !JSON.stringify(byId(lBolo).checkout).includes("selada"));

    console.log("— compra no trilho novo");
    const ok = await Svc.checkout({ id_user: buyerNoCpf }, params(lBolo), {
      buyer_document: "529.982.247-25",
      ...(deliveryKind ? { delivery_kind: deliveryKind.kind } : {}),
    });
    check("devolve a página do Pix", ok.checkout_url && ok.checkout_url.startsWith("https://pix.test/"), ok);
    check("devolve o copia e cola", ok.pix && /^000201/.test(ok.pix.payload || ""));
    const ch1 = esc.charges[0] || {};
    check("Pix pela chave da subconta de quem vende", ch1.sellerApiKeyEnc === "v1:selada-a11");
    check("valor = só o produto (entrega fora)", ch1.amountCents === 5000, ch1.amountCents);
    if (deliveryKind) check("avisa que a entrega é paga à parte", ok.delivery_separate === true);
    const o1 = await one(c, `SELECT * FROM public.tb_community_listing_order WHERE id_order = $1`, [ok.order.id_order]);
    check("split = taxa da plataforma do pedido", ch1.platformFeeCents === Number(o1.platform_fee_cents), { got: ch1.platformFeeCents, want: o1.platform_fee_cents });
    check("CPF digitado vai limpo ao Pix", ch1.customer && ch1.customer.cpfCnpj === "52998224725");
    check("nada foi ao checkout antigo", gw.checkouts.length === 1);
    check("pedido nasce pending no trilho asaas_escrow", o1.status === "pending" && o1.payment_rail === "asaas_escrow" && o1.payment_provider === "asaas");
    check("pedido guarda página, copia e cola, CPF e id do Pix", !!o1.checkout_url && !!o1.pix_payload && o1.buyer_document === "52998224725" && !!o1.provider_ref);
    check("pedido sem valor de entrega", Number(o1.delivery_cents) === 0 && Number(o1.courier_cents) === 0);
    const intent1 = await intentOf(o1);
    check("intenção com o tipo do fluxo e o pedido", intent1 && intent1.payload.type === "community_listing_order" && intent1.payload.id_order === String(o1.id_order));
    check("referência externa do Pix = a intenção", ch1.externalReference === intent1.id_payment_intent);

    const conf = await StripeWebhookService.fulfillCheckoutSession(session(intent1, o1.provider_ref));
    const o1c = await one(c, `SELECT * FROM public.tb_community_listing_order WHERE id_order = $1`, [o1.id_order]);
    check("pago = pedido pago", o1c.status === "paid" && !!o1c.paid_at, { status: o1c.status, conf: conf && conf.error });
    check("sem apurar tarifa (sai da subconta)", feeCalls === 0, feeCalls);
    const h1 = await holdOf(o1.id_order);
    check("garantia com valor, comissão e comprador", h1 && Number(h1.amount_cents) === 5000 && Number(h1.platform_fee_cents) === Number(o1.platform_fee_cents) && h1.status === "HELD" && h1.buyer_user_id === buyerNoCpf, h1);
    const days = h1 ? (new Date(h1.release_at) - Date.now()) / 86400000 : 0;
    check("libera em ~8 dias", days > 7.9 && days < 8.1, days);
    const po = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_community_listing_payout WHERE id_order = $1`, [o1.id_order]);
    check("nenhum repasse com holdback", po.n === 0);
    if (hasLedger) {
      const l1 = await one(c, `SELECT * FROM public.tb_fin_ledger WHERE flow_type = 'community_listing_order' AND source_id = $1 AND entry_kind = 'SALE'`, [String(o1.id_order)]);
      check("livro: SALE no trilho novo", l1 && l1.rail === "asaas_escrow" && Number(l1.gross_amount_cents) === 5000, l1);
    }
    if (deliveryKind) {
      const d1 = await one(c, `SELECT * FROM public.tb_community_delivery_request WHERE id_delivery = $1`, [o1c.id_delivery]);
      check("entrega aberta SEM pagamento e sem marca de pré-paga", d1 && d1.payment_status !== "paid" && d1.id_listing_order === null && Number(d1.price_cents) === Number(deliveryKind.price_cents), d1);
    }
    const dup = await Svc.confirmStripeSession(session(intent1, o1.provider_ref));
    const nh = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_escrow_hold WHERE flow_type = 'community_listing_order' AND source_id = $1`, [String(o1.id_order)]);
    check("reentrega não duplica", dup && dup.already === true && nh.n === 1, dup);
    const mine = await Svc.listMine({ id_user: seller }, { id_profile: condo.id_profile }, {});
    const sold = (mine.sold || []).find((o) => String(o.id_order) === String(o1.id_order));
    check("quem vende não vê CPF nem Pix de quem comprou", sold && sold.buyer_document === undefined && sold.pix_payload === undefined && sold.checkout_url === undefined);
    const dlv = await Svc.markDelivered({ id_user: seller }, { id_profile: condo.id_profile, id_order: o1.id_order });
    check("marcar entregue não devolve o CPF", dlv.order && dlv.order.buyer_document === undefined, dlv.error);

    console.log("— contestação e decisão (liberar)");
    const disp = await Svc.openDispute({ id_user: buyerNoCpf }, { id_profile: condo.id_profile, id_order: o1.id_order }, { reason: "not_as_described", detail: "veio queimado" });
    check("contestação aberta", disp.dispute && disp.dispute.status === "open", disp);
    const h1d = await holdOf(o1.id_order);
    check("garantia congelada (DISPUTED) com o motivo", h1d.status === "DISPUTED" && /queimado/.test(h1d.dispute_reason || ""), h1d.status);
    const disp2 = await Svc.openDispute({ id_user: buyerNoCpf }, { id_profile: condo.id_profile, id_order: o1.id_order }, { reason: "other" });
    check("segunda contestação recusada", !!disp2.error && disp2.statusCode === 409, disp2);
    const admin = await user("Admin A11");
    const dec = await Svc.decideDispute({ id_user: admin }, { id_dispute: disp.dispute.id_dispute }, { verdict: "release" });
    const o1r = await one(c, `SELECT status FROM public.tb_community_listing_order WHERE id_order = $1`, [o1.id_order]);
    const h1r = await holdOf(o1.id_order);
    check("liberar: pedido concluído e disputa fechada", o1r.status === "completed" && dec.dispute && dec.dispute.status === "released", { o1r, dec: dec.error });
    check("liberar: garantia decidida RELEASE e executada (finish)", h1r.decision === "RELEASE" && h1r.status === "RELEASED" && esc.finishes.length === 1, { d: h1r.decision, s: h1r.status, f: esc.finishes.length });

    console.log("— contestação e decisão (estornar)");
    const ok2 = await Svc.checkout({ id_user: buyer }, params(lBolo), {});
    check("conta com CPF usa o CPF da conta", ok2.checkout_url && esc.charges[esc.charges.length - 1].customer.cpfCnpj === "52998224725", ok2);
    const o2 = await one(c, `SELECT * FROM public.tb_community_listing_order WHERE id_order = $1`, [ok2.order.id_order]);
    await StripeWebhookService.fulfillCheckoutSession(session(await intentOf(o2), o2.provider_ref));
    const d2 = await Svc.openDispute({ id_user: buyer }, { id_profile: condo.id_profile, id_order: o2.id_order }, { reason: "not_received" });
    check("contestação do 2º pedido", d2.dispute && (await holdOf(o2.id_order)).status === "DISPUTED", d2);
    const dec2 = await Svc.decideDispute({ id_user: admin }, { id_dispute: d2.dispute.id_dispute }, { verdict: "refund" });
    const h2 = await holdOf(o2.id_order);
    check("estornar: decisão REFUND gravada na garantia", h2.decision === "REFUND" && dec2.dispute && dec2.dispute.status === "refunded", { h2: h2.decision, e: dec2.error });
    check("estornar: estorno pedido pela subconta", esc.refunds.some((r) => r.pid === o2.provider_ref && r.sellerApiKeyEnc === "v1:selada-a11"));
    check("estornar: pedido ainda não marcado devolvido (espera o webhook)", (await one(c, `SELECT refunded_at FROM public.tb_community_listing_order WHERE id_order = $1`, [o2.id_order])).refunded_at === null);
    const ref = await Svc.handleChargeRefunded({ payment_intent: o2.provider_ref, amount: 5000, amount_refunded: 5000 });
    const o2r = await one(c, `SELECT status, refunded_at FROM public.tb_community_listing_order WHERE id_order = $1`, [o2.id_order]);
    check("webhook do estorno: pedido devolvido", ref.handled && o2r.status === "refunded" && !!o2r.refunded_at, { ref, o2r });
    check("webhook do estorno: garantia REFUNDED", (await holdOf(o2.id_order)).status === "REFUNDED");
    if (hasLedger) {
      const lr = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_fin_ledger WHERE flow_type = 'community_listing_order' AND source_id = $1 AND entry_kind = 'REFUND'`, [String(o2.id_order)]);
      check("livro: estorno registrado", lr.n === 1, lr);
    }
    const ref2 = await Svc.handleChargeRefunded({ payment_intent: o2.provider_ref, amount: 5000, amount_refunded: 5000 });
    check("estorno repetido não faz nada", ref2.duplicate === true, ref2);
    const part = await Svc.handleChargeRefunded({ payment_intent: o1.provider_ref, amount: 5000, amount_refunded: 1000 });
    check("estorno parcial não devolve o pedido", part.partial === true, part);

    console.log("— pago depois de cancelar");
    const ok3 = await Svc.checkout({ id_user: buyer }, params(lBolo), {});
    const o3 = await one(c, `SELECT * FROM public.tb_community_listing_order WHERE id_order = $1`, [ok3.order.id_order]);
    await Svc.expireBySession(o3.session_id);
    await Svc.confirmStripeSession(session(await intentOf(o3), o3.provider_ref));
    const o3c = await one(c, `SELECT status FROM public.tb_community_listing_order WHERE id_order = $1`, [o3.id_order]);
    check("cancelado e pago com anúncio no ar = pago", o3c.status === "paid" && !!(await holdOf(o3.id_order)), o3c);

    const ok4 = await Svc.checkout({ id_user: buyer }, params(lBolo), {});
    const o4 = await one(c, `SELECT * FROM public.tb_community_listing_order WHERE id_order = $1`, [ok4.order.id_order]);
    await Svc.expireBySession(o4.session_id);
    await c.query(`UPDATE public.tb_condo_listing SET status = 'archived' WHERE id_listing = $1`, [lBolo]);
    const nRef = esc.refunds.length;
    const late = await Svc.confirmStripeSession(session(await intentOf(o4), o4.provider_ref));
    const o4c = await one(c, `SELECT status FROM public.tb_community_listing_order WHERE id_order = $1`, [o4.id_order]);
    check("cancelado e pago com anúncio fora do ar = devolve na hora", late && late.error === "refunded_late" && esc.refunds.length === nRef + 1, late);
    check("devolução pela chave da subconta", esc.refunds[esc.refunds.length - 1].sellerApiKeyEnc === "v1:selada-a11");
    check("pedido devolvido e sem garantia", o4c.status === "refunded" && !(await holdOf(o4.id_order)), o4c);
    const late2 = await Svc.confirmStripeSession(session(await intentOf(o4), o4.provider_ref));
    check("reentrega do pago tardio não devolve 2×", late2 && late2.already === true && esc.refunds.length === nRef + 1, late2);
    const refLate = await Svc.handleChargeRefunded({ payment_intent: o4.provider_ref, amount: 5000, amount_refunded: 5000 });
    check("aviso do estorno tardio não mexe no livro", refLate.duplicate === true, refLate);
    await c.query(`UPDATE public.tb_condo_listing SET status = 'active' WHERE id_listing = $1`, [lBolo]);

    console.log("— falha da cobrança");
    esc.failNext = true;
    const failed = await Svc.checkout({ id_user: buyer }, params(lBolo), {});
    check("falha do Pix = 502", failed.statusCode === 502, failed);
    const of = await one(c, `SELECT status FROM public.tb_community_listing_order WHERE id_listing = $1 ORDER BY id_order DESC LIMIT 1`, [lBolo]);
    check("pedido da falha cancelado", of && of.status === "canceled", of);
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
