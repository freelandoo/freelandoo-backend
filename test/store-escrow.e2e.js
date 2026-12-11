// test/store-escrow.e2e.js
//
// A9 — Loja (pedido avulso) e carrinho no trilho de custódia, contra Postgres de verdade, gateway DUBLADO.
//   • rota no trilho antigo = nada muda (Mercado Pago + saldo com holdback);
//   • rota em `asaas_escrow`: vendedor sem conta de recebimento / abaixo do mínimo = fora do checkout (e a página
//     pública diz por quê); sem CPF de quem paga = pede o CPF; com tudo = Pix na subconta do vendedor com split
//     da comissão (mesmo preço da régua da Loja); pago = garantia + livro e NENHUM saldo com holdback; reentrega
//     não duplica; esgotou = devolve pela subconta; estorno total devolve estoque, fecha a garantia e estorna no
//     livro; falha da cobrança cancela o pedido; carrinho de convidado; carrinho cancelado e pago depois = devolve.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK (o pool dos serviços vira SAVEPOINT dela).
//   npm run test:store-escrow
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
    await c.query(`ALTER TABLE public.tb_profile_product ADD COLUMN IF NOT EXISTS listing_kind TEXT NOT NULL DEFAULT 'sale'`);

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

    // conversa de retirada (assíncrona, fora do teste): dublada
    const inboxPath = require.resolve("../src/services/InboxDropService");
    require.cache[inboxPath] = { id: inboxPath, filename: inboxPath, loaded: true, exports: { send: async () => ({ ok: true }) } };

    const StoreEscrow = require("../src/services/payments/StoreEscrowService");
    StoreEscrow._setDeps({ pool: nested, rail: () => fakeRail });
    const PaymentRouter = require("../src/services/payments/PaymentRouter");
    const StoreGovernanceService = require("../src/services/StoreGovernanceService");
    const ProfileProductOrderService = require("../src/services/ProfileProductOrderService");
    const StoreCartService = require("../src/services/StoreCartService");
    const ProfileProductService = require("../src/services/ProfileProductService");

    // ── semente ──────────────────────────────────────────────────────────────
    const user = async (nome, cpf = null) => {
      const id = crypto.randomUUID();
      await c.query(
        `INSERT INTO public.tb_user (id_user, nome, email, senha, cpf, username) VALUES ($1, $2, $3, 'x', $4, $5)`,
        [id, nome, `a9-${id.slice(0, 8)}@teste.local`, cpf, `a9_${id.slice(0, 8)}`]
      );
      return id;
    };
    const seller = await user("Vendedora A9");
    const sellerNoAcc = await user("Vendedor sem conta");
    const buyerNoCpf = await user("Comprador sem CPF");
    const buyer = await user("Comprador A9", "52998224725");
    const profile = async (owner) => {
      const id = crypto.randomUUID();
      await c.query(
        `INSERT INTO public.tb_profile (id_profile, id_user, display_name, sub_profile_slug, is_user_account, is_clan, is_community, id_category)
         VALUES ($1, $2, 'Loja A9', $3, TRUE, FALSE, FALSE, (SELECT id_category FROM public.tb_category LIMIT 1))`,
        [id, owner, `a9-${id.slice(0, 8)}`]
      );
      return id;
    };
    const pSeller = await profile(seller);
    const pNoAcc = await profile(sellerNoAcc);
    const product = async (idProfile, price, stock = 5) =>
      Number((await one(
        c,
        `INSERT INTO public.tb_profile_product (id_profile, name, price_amount, stock_quantity, is_active, moderation_status, listing_kind, delivery_mode)
         VALUES ($1, 'Unha A9', $2, $3, TRUE, 'active', 'sale', 'local_pickup') RETURNING id_profile_product`,
        [idProfile, price, stock]
      )).id_profile_product);
    const prod = await product(pSeller, 5000, 5);
    const prodCheap = await product(pSeller, 300, 5);
    const prodNoAcc = await product(pNoAcc, 5000, 5);

    const docSeller = "11144477735";
    await c.query(
      `INSERT INTO public.tb_seller_account (id_user, asaas_account_id, asaas_wallet_id, asaas_api_key_enc, asaas_status,
         escrow_enabled, escrow_days_to_expire, doc_number, doc_type)
       VALUES ($1, 'acc_a9', 'wal_a9', 'v1:selada-a9', 'APPROVED', true, 30, $2, 'CPF')`,
      [seller, docSeller]
    );
    const fees = await StoreGovernanceService.computeFeesFor(5000, {});
    const display = fees.display_price_cents;
    const platformFee1 = display - 5000 - fees.processor_fee_cents;
    const hasLedger = !!(await one(c, "SELECT to_regclass('public.tb_fin_ledger') AS t")).t;

    const setRail = async (rail) => {
      await c.query(`UPDATE public.tb_payment_route SET rail = $1 WHERE flow_type IN ('profile_product_order','store_cart')`, [rail]);
      PaymentRouter.invalidateCache();
    };

    console.log("— rota no trilho antigo");
    await setRail("legacy_mp_holdback");
    const r706 = await one(c, `SELECT min_amount_cents FROM public.tb_payment_route WHERE flow_type = 'profile_product_order'`);
    check("mig 706: mínimo da rota da Loja = R$ 10", Number(r706.min_amount_cents) === 1000, r706);
    const leg = await ProfileProductOrderService.createCheckout({ id_user: buyer }, { id_profile_product: prod, quantity: 1 });
    check("legado: vai ao Mercado Pago", !!leg.checkout_url && gw.checkouts.length === 1, leg.error);
    check("legado: pedido no trilho 'legacy'", leg.order && leg.order.payment_rail === "legacy");
    check("legado: nenhuma cobrança na subconta", esc.charges.length === 0);
    const pubLeg = await ProfileProductService.getPublicById(pSeller, prod);
    check("página: trilho antigo = comprar disponível", pubLeg.product && pubLeg.product.checkout && pubLeg.product.checkout.available === true, pubLeg.product && pubLeg.product.checkout);

    console.log("— rota em asaas_escrow: fora do checkout");
    await setRail("asaas_escrow");
    const pubNo = await ProfileProductService.getPublicById(pNoAcc, prodNoAcc);
    check("página: vendedor sem conta = sem comprar (seller_receiving)",
      pubNo.product.checkout.available === false && pubNo.product.checkout.reason === "seller_receiving", pubNo.product.checkout);
    const noAcc = await ProfileProductOrderService.createCheckout({ id_user: buyer }, { id_profile_product: prodNoAcc, quantity: 1 });
    check("compra: vendedor sem conta recusa 409 seller_receiving", noAcc.statusCode === 409 && noAcc.code === "seller_receiving", noAcc);
    const nOrdersNoAcc = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_profile_product_order WHERE id_profile_product = $1`, [prodNoAcc]);
    check("compra recusada não cria pedido", nOrdersNoAcc.n === 0);
    const pubCheap = await ProfileProductService.getPublicById(pSeller, prodCheap);
    check("página: abaixo do mínimo = sem comprar (min)", pubCheap.product.checkout.available === false && pubCheap.product.checkout.reason === "min");
    const cheap = await ProfileProductOrderService.createCheckout({ id_user: buyer }, { id_profile_product: prodCheap, quantity: 1 });
    check("compra: abaixo do mínimo recusa below_min", cheap.code === "below_min", cheap);
    const pubOk = await ProfileProductService.getPublicById(pSeller, prod);
    check("página: vendedor aprovado = comprar disponível no trilho novo",
      pubOk.product.checkout.available === true && pubOk.product.checkout.rail === "asaas_escrow");
    const noCpf = await ProfileProductOrderService.createCheckout({ id_user: buyerNoCpf }, { id_profile_product: prod, quantity: 1 });
    check("sem CPF na conta nem no pedido = pede o CPF", noCpf.statusCode === 400 && noCpf.code === "buyer_document", noCpf);

    console.log("— pedido avulso no trilho novo");
    const ok = await ProfileProductOrderService.createCheckout({ id_user: buyer }, { id_profile_product: prod, quantity: 2 });
    check("checkout devolve a página do Pix", ok.checkout_url && ok.checkout_url.startsWith("https://pix.test/"), ok);
    check("checkout devolve o copia e cola", ok.pix && /^000201/.test(ok.pix.payload || ""));
    const ch1 = esc.charges[0] || {};
    check("Pix emitido pela chave da subconta do vendedor", ch1.sellerApiKeyEnc === "v1:selada-a9");
    check("valor = mesmo preço da régua da Loja × 2", ch1.amountCents === display * 2, { got: ch1.amountCents, want: display * 2 });
    check("split = comissão de hoje (serviço + afiliado) × 2", ch1.platformFeeCents === platformFee1 * 2, { got: ch1.platformFeeCents, want: platformFee1 * 2 });
    check("comprador do Pix = CPF da conta", ch1.customer && ch1.customer.cpfCnpj === "52998224725");
    check("nada foi ao Mercado Pago", gw.checkouts.length === 1);
    const o1 = await one(c, `SELECT * FROM public.tb_profile_product_order WHERE id_order = $1`, [ok.order.id_order]);
    check("pedido nasce pendente no trilho asaas_escrow", o1.status === "pending" && o1.payment_rail === "asaas_escrow");
    check("pedido guarda a página e o copia e cola", !!o1.pay_url && !!o1.pix_payload);
    const intent1 = await one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [o1.stripe_session_id]);
    check("intenção nasce com o tipo do fluxo e o id do pagamento", intent1 && intent1.payload.type === "profile_product_order" && !!intent1.provider_ref);
    check("referência externa do Pix = a intenção", ch1.externalReference === intent1.id_payment_intent);

    const session = (intent, payId) => ({
      id: intent.id_payment_intent,
      metadata: intent.payload,
      payment_intent: payId,
      provider: "asaas",
    });
    const pay1 = intent1.provider_ref;
    const conf = await ProfileProductOrderService.confirmStripeSession(session(intent1, pay1));
    check("pago: pedido 'paid'", conf.order && conf.order.status === "paid", conf);
    const stock1 = await one(c, `SELECT stock_quantity FROM public.tb_profile_product WHERE id_profile_product = $1`, [prod]);
    check("pago: estoque caiu 2", Number(stock1.stock_quantity) === 3);
    const bal1 = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_seller_balance WHERE id_order = $1`, [o1.id_order]);
    check("pago: NENHUM saldo com holdback", bal1.n === 0);
    const h1 = await one(c, `SELECT * FROM public.tb_escrow_hold WHERE flow_type = 'profile_product_order' AND source_id = $1`, [String(o1.id_order)]);
    check("pago: garantia HELD com o pagamento", h1 && h1.status === "HELD" && h1.asaas_payment_id === pay1);
    check("garantia: valor e comissão", h1 && Number(h1.amount_cents) === display * 2 && Number(h1.platform_fee_cents) === platformFee1 * 2, h1);
    const days = h1 ? (new Date(h1.release_at) - Date.now()) / 86400000 : 0;
    check("garantia libera em ~8 dias", days > 7.9 && days < 8.1, days);
    check("garantia: vendedor e comprador", h1 && h1.seller_user_id === seller && h1.buyer_user_id === buyer);
    if (hasLedger) {
      const l1 = await one(c, `SELECT * FROM public.tb_fin_ledger WHERE flow_type = 'profile_product_order' AND source_id = $1 AND entry_kind = 'SALE'`, [String(o1.id_order)]);
      check("livro: SALE no trilho asaas_escrow com a parte de terceiro", l1 && l1.rail === "asaas_escrow" &&
        Number(l1.gross_amount_cents) === display * 2 && Number(l1.third_party_amount_cents) === display * 2 - platformFee1 * 2, l1 && { rail: l1.rail, g: l1.gross_amount_cents, t: l1.third_party_amount_cents });
    }
    const dup = await ProfileProductOrderService.confirmStripeSession(session(intent1, pay1));
    check("reentrega: duplicate, sem segunda garantia", dup.duplicate === true &&
      (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_escrow_hold WHERE source_id = $1 AND flow_type = 'profile_product_order'`, [String(o1.id_order)])).n === 1);

    const ref1 = await ProfileProductOrderService.handleChargeRefunded({ payment_intent: pay1, amount: display * 2, amount_refunded: display * 2 });
    check("estorno total tratado", ref1 && ref1.ok === true, ref1);
    const o1r = await one(c, `SELECT status FROM public.tb_profile_product_order WHERE id_order = $1`, [o1.id_order]);
    check("estorno: pedido 'refunded'", o1r.status === "refunded");
    const stock1r = await one(c, `SELECT stock_quantity FROM public.tb_profile_product WHERE id_profile_product = $1`, [prod]);
    check("estorno: estoque voltou", Number(stock1r.stock_quantity) === 5);
    const h1r = await one(c, `SELECT status FROM public.tb_escrow_hold WHERE id_hold = $1`, [h1.id_hold]);
    check("estorno: garantia REFUNDED", h1r.status === "REFUNDED");
    if (hasLedger) {
      const lr = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_fin_ledger WHERE flow_type = 'profile_product_order' AND source_id = $1 AND entry_kind = 'REFUND'`, [String(o1.id_order)]);
      check("estorno: linha REFUND no livro", lr.n === 1);
    }
    const ref1b = await ProfileProductOrderService.handleChargeRefunded({ payment_intent: pay1, amount: display * 2, amount_refunded: display * 2 });
    check("estorno repetido: nada de novo (estoque fica)", ref1b.duplicate === true &&
      Number((await one(c, `SELECT stock_quantity FROM public.tb_profile_product WHERE id_profile_product = $1`, [prod])).stock_quantity) === 5);

    console.log("— esgotou entre o Pix e o pagamento");
    const ok2 = await ProfileProductOrderService.createCheckout({ id_user: buyer }, { id_profile_product: prod, quantity: 1 });
    const intent2 = await one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [ok2.session_id]);
    await c.query(`UPDATE public.tb_profile_product SET stock_quantity = 0 WHERE id_profile_product = $1`, [prod]);
    const conf2 = await ProfileProductOrderService.confirmStripeSession(session(intent2, intent2.provider_ref));
    check("esgotou: pedido cancelado", conf2.error === "out_of_stock" && conf2.canceled === true, conf2);
    const rf = esc.refunds[esc.refunds.length - 1] || {};
    check("esgotou: devolve pela subconta do vendedor", rf.pid === intent2.provider_ref && rf.sellerApiKeyEnc === "v1:selada-a9", rf);
    check("esgotou: nada ao Mercado Pago", gw.refunds.length === 0);
    check("esgotou: sem garantia", (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_escrow_hold WHERE flow_type = 'profile_product_order' AND source_id = $1`, [String(ok2.order.id_order)])).n === 0);
    await c.query(`UPDATE public.tb_profile_product SET stock_quantity = 5 WHERE id_profile_product = $1`, [prod]);

    console.log("— cobrança falhou");
    esc.failNext = true;
    const bad = await ProfileProductOrderService.createCheckout({ id_user: buyer }, { id_profile_product: prod, quantity: 1, buyer_document: "529.982.247-25" });
    check("falha do gateway = 502", bad.statusCode === 502, bad);
    const badO = await one(c, `SELECT status FROM public.tb_profile_product_order WHERE id_profile_product = $1 ORDER BY id_order DESC LIMIT 1`, [prod]);
    check("falha do gateway = pedido cancelado", badO.status === "canceled");

    console.log("— carrinho");
    const items = [{ id_profile_product: prod, quantity: 1 }];
    const guest = { name: "Convidada A9", email: "convidada-a9@teste.local", whatsapp: "11999990000" };
    const cNoDoc = await StoreCartService.createCheckout(null, { items, buyer: guest });
    check("carrinho convidado sem CPF = pede o CPF", cNoDoc.code === "buyer_document", cNoDoc);
    const cOk = await StoreCartService.createCheckout(null, { items: [{ id_profile_product: prod, quantity: 2 }], buyer: { ...guest, document: "529.982.247-25" } });
    check("carrinho: página do Pix", cOk.checkout_url && cOk.checkout_url.startsWith("https://pix.test/"), cOk);
    const chC = esc.charges[esc.charges.length - 1];
    check("carrinho: split = comissão × 2", chC.platformFeeCents === platformFee1 * 2 && chC.amountCents === display * 2, chC);
    const cart = await one(c, `SELECT * FROM public.tb_store_cart WHERE id_cart = $1`, [cOk.id_cart]);
    check("carrinho: trilho, CPF e copia e cola guardados", cart.payment_rail === "asaas_escrow" && cart.buyer_document === "52998224725" && !!cart.pix_payload);
    const intentC = await one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [cart.session_id]);
    check("carrinho: intenção store_cart com o id do carrinho", intentC.payload.type === "store_cart" && intentC.payload.id_cart === cOk.id_cart);
    const confC = await StoreCartService.confirmStripeSession(session(intentC, intentC.provider_ref));
    check("carrinho pago", confC.cart && confC.cart.status === "paid", confC);
    const balC = await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_seller_balance b JOIN public.tb_profile_product_order o ON o.id_order = b.id_order WHERE o.id_cart = $1`, [cOk.id_cart]);
    check("carrinho: NENHUM saldo com holdback", balC.n === 0);
    const hC = await one(c, `SELECT * FROM public.tb_escrow_hold WHERE flow_type = 'store_cart' AND source_id = $1`, [cOk.id_cart]);
    check("carrinho: UMA garantia, comprador convidado (sem conta)", hC && hC.status === "HELD" && hC.buyer_user_id === null && Number(hC.amount_cents) === display * 2, hC);
    check("carrinho: comissão na garantia", hC && Number(hC.platform_fee_cents) === platformFee1 * 2);
    const refC = await StoreCartService.handleChargeRefunded({ payment_intent: intentC.provider_ref, amount: display * 2, amount_refunded: display * 2 });
    check("carrinho: estorno tratado", refC.handled === true, refC);
    check("carrinho: garantia REFUNDED no estorno", (await one(c, `SELECT status FROM public.tb_escrow_hold WHERE id_hold = $1`, [hC.id_hold])).status === "REFUNDED");
    check("carrinho: estoque voltou", Number((await one(c, `SELECT stock_quantity FROM public.tb_profile_product WHERE id_profile_product = $1`, [prod])).stock_quantity) === 5);

    const cLate = await StoreCartService.createCheckout({ id_user: buyer }, { items, buyer: guest });
    check("carrinho logado usa o CPF da conta", cLate.checkout_url && esc.charges[esc.charges.length - 1].customer.cpfCnpj === "52998224725", cLate);
    const cartL = await one(c, `SELECT * FROM public.tb_store_cart WHERE id_cart = $1`, [cLate.id_cart]);
    await StoreCartService.expireBySession(cartL.session_id);
    const intentL = await one(c, `SELECT * FROM public.tb_payment_intent WHERE id_payment_intent = $1`, [cartL.session_id]);
    const nRef = esc.refunds.length;
    const late = await StoreCartService.confirmStripeSession(session(intentL, intentL.provider_ref));
    check("carrinho vencido e pago depois = devolve na hora", late.error === "refunded_late" && esc.refunds.length === nRef + 1, late);

    const cNoAcc = await StoreCartService.createCheckout(null, { items: [{ id_profile_product: prodNoAcc, quantity: 1 }], buyer: { ...guest, document: "52998224725" } });
    check("carrinho: vendedor sem conta = seller_receiving", cNoAcc.code === "seller_receiving", cNoAcc);

    await setRail("legacy_mp_holdback");
    const nMp = gw.checkouts.length;
    const cLeg = await StoreCartService.createCheckout(null, { items, buyer: guest });
    check("carrinho no trilho antigo: Mercado Pago, sem pedir CPF", !!cLeg.checkout_url && gw.checkouts.length === nMp + 1, cLeg);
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
