// test/vaquinha-escrow.e2e.js
//
// A14b — Vaquinha (doação avulsa, rota NOVA `vaquinha_donation`) e Bolsa patrocínio (mensal, `vaquinha_sponsorship`)
// no trilho de custódia, contra Postgres de verdade, gateway DUBLADO.
//   rota antiga = checkout de sempre; rota `asaas_escrow`: dono sem conta / abaixo do mínimo / sem CPF = fora; com
//   tudo = Pix na subconta do dono com split da taxa (convidado também doa); pago = doação paga + contador + garantia
//   + livro (sem repasse); reentrega não duplica; estorno total desfaz (1×); vencida e paga depois vale; campanha
//   cancelada = devolve; falha do Pix = 502 sem deixar doação pendurada. Patrocínio = assinatura na subconta do dono
//   (reaproveita a linha pendente do trilho antigo), webhook de assinatura passa da comunidade para a vaquinha, mês
//   pago = doação + garantia por pagamento, vencido (pendente → expira, ativo → em atraso → encerra), estorno de
//   mês encerra, cancelar e encerrar a bolsa apagam a assinatura, Pix de patrocínio encerrado = devolve.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK.
//   npm run test:vaquinha-escrow
require("dotenv").config();
const crypto = require("crypto");
const pool = require("../src/databases");
const H = require("./helpers/escrowHarness");

const { st, check } = H.makeChecker();
const one = H.one;

(async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // 710 = colunas da comunidade paga (o webhook de assinatura pergunta à comunidade primeiro).
    await H.applyMigrations(c, ["710_community_membership_escrow_rail.sql", "712_vaquinha_escrow_rail.sql"]);
    const nested = H.nestPool(c);
    const gw = H.fakeLegacyGateway();
    const { esc, rail } = H.fakeRail();
    rail.getEscrow = async (pid) => ({ id: `esc_${pid}`, status: "ACTIVE" });

    const StoreEscrow = require("../src/services/payments/StoreEscrowService");
    StoreEscrow._setDeps({ pool: nested, rail: () => rail });
    const VaquinhaService = require("../src/services/VaquinhaService");
    const VaquinhaStorage = require("../src/storages/VaquinhaStorage");
    const StripeWebhookService = require("../src/services/StripeWebhookService");
    const webhook = require("../src/services/payments/AsaasWebhookService").createAsaasWebhookService({ rail: () => rail });
    const { setRail, intentOf, session, charge, holds, ledgerN } = H.helpers(c);
    const FD = "vaquinha_donation";
    const FS = "vaquinha_sponsorship";

    // ── semente ──────────────────────────────────────────────────────────────
    await c.query(`UPDATE public.vaquinha_settings SET platform_fee_percent = 10, min_donation_cents = 100 WHERE id = 1`);
    const owner = await H.makeUser(c, "a14b", "Dona da vaquinha");
    const owner2 = await H.makeUser(c, "a14b", "Dono da bolsa");
    const owner3 = await H.makeUser(c, "a14b", "Dona da vaquinha cancelada");
    const donor = await H.makeUser(c, "a14b", "Doador com CPF", "52998224725");
    const sponsorA = await H.makeUser(c, "a14b", "Patrocinadora A", "39053344705");
    const sponsorB = await H.makeUser(c, "a14b", "Patrocinador B", "11144477735");
    const sponsorNoCpf = await H.makeUser(c, "a14b", "Patrocinador sem CPF");
    const slug = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
    const mkV = (id_user, kind = "vaquinha") =>
      VaquinhaStorage.create(c, {
        id_user, title: kind === "bolsa" ? "Bolsa A14b" : "Vaquinha A14b", slug: slug("a14b"), bio: null, cover_url: null,
        goal_cents: 100000, deadline: kind === "bolsa" ? null : new Date(Date.now() + 10 * 86400_000), kind,
      });
    const vq = await mkV(owner);
    const vq2 = await mkV(owner3);
    const bolsa = await mkV(owner2, "bolsa");
    const vOf = (id) => one(c, `SELECT * FROM public.tb_vaquinha WHERE id_vaquinha = $1`, [id]);
    const dOf = (id) => one(c, `SELECT * FROM public.tb_vaquinha_donation WHERE id_donation = $1`, [id]);
    const sOf = (id) => one(c, `SELECT * FROM public.tb_vaquinha_sponsorship WHERE id_sponsorship = $1`, [id]);

    console.log("— mig 712 e trilho antigo");
    const rD = await one(c, `SELECT * FROM public.tb_payment_route WHERE flow_type = $1`, [FD]);
    check("mig 712: rota nova da doação no trilho antigo, mínimo R$ 10", rD && rD.rail === "legacy_mp_holdback" && Number(rD.min_amount_cents) === 1000, rD);
    const rS = await one(c, `SELECT * FROM public.tb_payment_route WHERE flow_type = $1`, [FS]);
    check("mig 712: mínimo R$ 10 no patrocínio", Number(rS.min_amount_cents) === 1000, rS);
    await setRail(FD, "legacy_mp_holdback");
    await setRail(FS, "legacy_mp_holdback");
    const pubLeg = await VaquinhaService.getPublic(vq.slug);
    check("legado: página no trilho antigo", pubLeg.checkout && pubLeg.checkout.rail === "legacy" && pubLeg.checkout.available === true, pubLeg.checkout);
    const leg = await VaquinhaService.donate(null, vq.slug, { amount_cents: 2000 });
    check("legado: doação vai ao checkout de sempre", !!leg.checkout_url && gw.checkouts.length === 1 && esc.charges.length === 0, leg);
    const legRow = await one(c, `SELECT * FROM public.tb_vaquinha_donation WHERE stripe_session_id = $1`, [leg.session_id]);
    check("legado: doação no trilho antigo", legRow && legRow.payment_rail === "legacy", legRow);
    const legSp = await VaquinhaService.sponsor({ id_user: sponsorA }, bolsa.slug, { amount_cents: 1500, sponsor_name: "A" });
    check("legado: patrocínio vai ao checkout de sempre", !!legSp.checkout_url && gw.checkouts.length === 2 && esc.subs.length === 0, legSp);

    console.log("— trilho novo: fora do checkout");
    await setRail(FD, "asaas_escrow");
    await setRail(FS, "asaas_escrow");
    const pubNo = await VaquinhaService.getPublic(vq.slug);
    check("página: dono sem conta = indisponível", pubNo.checkout.available === false && pubNo.checkout.reason === "seller_receiving" && pubNo.min_donation_cents === 1000, { c: pubNo.checkout, m: pubNo.min_donation_cents });
    const noAcc = await VaquinhaService.donate(null, vq.slug, { amount_cents: 2000, buyer_document: "52998224725" });
    check("dono sem conta de recebimento = seller_receiving", noAcc.code === "seller_receiving" && noAcc.statusCode === 409, noAcc);
    const key = await H.approvedAccount(c, owner, `a14b-${owner.slice(0, 6)}`);
    const key2 = await H.approvedAccount(c, owner2, `a14b-${owner2.slice(0, 6)}`);
    const key3 = await H.approvedAccount(c, owner3, `a14b-${owner3.slice(0, 6)}`);
    const pubOk = await VaquinhaService.getPublic(vq.slug);
    check("página: dono com conta = disponível no trilho novo", pubOk.checkout.available === true && pubOk.checkout.rail === "asaas_escrow", pubOk.checkout);
    const cheap = await VaquinhaService.donate(null, vq.slug, { amount_cents: 500, buyer_document: "52998224725" });
    check("abaixo do mínimo do Pix = below_min", cheap.code === "below_min", cheap);
    const noDoc = await VaquinhaService.donate(null, vq.slug, { amount_cents: 2000 });
    check("convidado sem CPF = buyer_document", noDoc.code === "buyer_document" && noDoc.statusCode === 400, noDoc);

    console.log("— doação avulsa no trilho novo");
    const g = await VaquinhaService.donate(null, vq.slug, { amount_cents: 2000, buyer_document: "529.982.247-25", donor_name: "Maria", email: "m@teste.local" });
    check("convidado com CPF: Pix gerado", !!g.checkout_url && !!g.pix && g.rail === "asaas_escrow", g);
    const ch = esc.charges[esc.charges.length - 1];
    check("Pix na subconta do dono com split de 10%", ch.sellerApiKeyEnc === key && ch.amountCents === 2000 && ch.platformFeeCents === 200 && ch.customer.cpfCnpj === "52998224725" && ch.customer.name === "Maria", ch);
    const gRow = await dOf(g.id_donation);
    check("doação pendente no trilho novo, ligada à intenção", gRow.status === "pending" && gRow.payment_rail === "asaas_escrow" && gRow.stripe_session_id === g.session_id && Number(gRow.platform_fee_cents) === 200, gRow);
    const gi = await intentOf(g.session_id);
    check("intenção do fluxo donation (o confirmador despacha por ele)", gi.flow === "donation" && gi.payload.type === "donation" && gi.payload.payment_rail === "asaas_escrow" && gi.id_user === null, gi);
    const d = await VaquinhaService.donate({ id_user: donor }, vq.slug, { amount_cents: 3000 });
    check("logado: CPF da conta basta", !!d.checkout_url && esc.charges[esc.charges.length - 1].customer.cpfCnpj === "52998224725", d);

    const before = await vOf(vq.id_vaquinha);
    const f1 = await StripeWebhookService.fulfillCheckoutSession(session(gi, gi.provider_ref));
    const gPaid = await dOf(g.id_donation);
    check("pago: doação paga com o id do pagamento", gPaid.status === "paid" && gPaid.stripe_payment_intent_id === gi.provider_ref, { gPaid, f1 });
    const after = await vOf(vq.id_vaquinha);
    check("pago: contador +R$ 20 e +1 apoiador", Number(after.raised_cents) === Number(before.raised_cents) + 2000 && Number(after.donors_count) === Number(before.donors_count) + 1, { before: before.raised_cents, after: after.raised_cents });
    const h1 = await holds(FD, g.id_donation);
    check("garantia: dono, sem comprador (convidado), valor e taxa", h1.length === 1 && h1[0].seller_user_id === owner && h1[0].buyer_user_id === null && Number(h1[0].amount_cents) === 2000 && Number(h1[0].platform_fee_cents) === 200 && h1[0].status === "HELD", h1);
    const nSale = await ledgerN(FD, g.id_donation, "SALE");
    if (nSale !== null) check("livro: SALE", nSale === 1, nSale);
    check("sem repasse manual", !(await one(c, `SELECT 1 AS x FROM public.tb_vaquinha_payout WHERE id_donation = $1`, [g.id_donation])));
    await StripeWebhookService.fulfillCheckoutSession(session(gi, gi.provider_ref));
    check("reentrega não duplica", (await holds(FD, g.id_donation)).length === 1 && Number((await vOf(vq.id_vaquinha)).raised_cents) === Number(after.raised_cents));
    const pubDon = await VaquinhaService.getPublic(vq.slug);
    check("doação aparece na página", pubDon.donors.some((x) => x.id_donation === g.id_donation && x.donor_name === "Maria"));

    console.log("— estorno total");
    const nR = esc.refunds.length;
    const rf = await VaquinhaService.handleChargeRefunded(charge(gi.provider_ref, 2000));
    check("doação estornada", rf && rf.reverted === true && (await dOf(g.id_donation)).status === "refunded", rf);
    const back = await vOf(vq.id_vaquinha);
    check("contador desfeito", Number(back.raised_cents) === Number(before.raised_cents) && Number(back.donors_count) === Number(before.donors_count), back);
    check("garantia fechada", (await holds(FD, g.id_donation))[0].status === "REFUNDED");
    const nRef = await ledgerN(FD, g.id_donation, "REFUND");
    if (nRef !== null) check("livro: REFUND", nRef === 1, nRef);
    const rf2 = await VaquinhaService.handleChargeRefunded(charge(gi.provider_ref, 2000));
    check("aviso repetido não estorna 2×", rf2 === null && Number((await vOf(vq.id_vaquinha)).raised_cents) === Number(back.raised_cents), rf2);
    check("estorno do gateway não pede outro estorno", esc.refunds.length === nR);
    const part = await VaquinhaService._escrowDonationRefunded(gRow, charge("x", 3000, 1000));
    check("estorno parcial só registra", part.partial === true, part);

    console.log("— vencida e paga depois");
    const di = await intentOf(d.session_id);
    await StripeWebhookService.expireCheckoutSession(session(di, di.provider_ref), "asaas.payment_overdue");
    check("venceu: doação segue pendente", (await dOf(d.id_donation)).status === "pending");
    await StripeWebhookService.fulfillCheckoutSession(session(di, di.provider_ref));
    check("paga depois vale", (await dOf(d.id_donation)).status === "paid" && (await holds(FD, d.id_donation)).length === 1);
    const { isLatePaidFlow } = require("../src/services/payments/AsaasWebhookService");
    check("webhook: doação paga depois de vencer passa ao fluxo só no trilho novo",
      isLatePaidFlow({ type: "donation", payment_rail: "asaas_escrow" }) === true && isLatePaidFlow({ type: "donation" }) === false);

    console.log("— campanha cancelada antes do Pix cair");
    const c2 = await VaquinhaService.donate(null, vq2.slug, { amount_cents: 1500, buyer_document: "52998224725" });
    await c.query(`UPDATE public.tb_vaquinha SET status = 'canceled' WHERE id_vaquinha = $1`, [vq2.id_vaquinha]);
    const ci = await intentOf(c2.session_id);
    const nR2 = esc.refunds.length;
    const fc = await StripeWebhookService.fulfillCheckoutSession(session(ci, ci.provider_ref));
    const cRow = await dOf(c2.id_donation);
    check("doação devolvida, sem garantia, sem contador", cRow.status === "refunded" && (await holds(FD, c2.id_donation)).length === 0 && Number((await vOf(vq2.id_vaquinha)).raised_cents) === 0, { cRow, fc });
    check("Pix devolvido pela subconta do dono", esc.refunds.length === nR2 + 1 && esc.refunds[nR2].pid === ci.provider_ref && esc.refunds[nR2].sellerApiKeyEnc === key3, esc.refunds[nR2]);
    check("aviso do estorno do Pix devolvido não mexe em nada", (await VaquinhaService.handleChargeRefunded(charge(ci.provider_ref, 1500))) === null);

    console.log("— falha do Pix");
    esc.failNext = true;
    const nD = (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_vaquinha_donation WHERE id_vaquinha = $1`, [vq.id_vaquinha])).n;
    const pf = await VaquinhaService.donate(null, vq.slug, { amount_cents: 1200, buyer_document: "52998224725" });
    check("falha do Pix = 502", pf.statusCode === 502, pf);
    check("nenhuma doação pendurada", (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_vaquinha_donation WHERE id_vaquinha = $1`, [vq.id_vaquinha])).n === nD);

    // ══ Patrocínio ═══════════════════════════════════════════════════════════
    console.log("— patrocínio no trilho novo");
    const own = await VaquinhaService.sponsor({ id_user: owner2 }, bolsa.slug, { amount_cents: 1500 });
    check("dono não patrocina a própria bolsa", own.statusCode === 400, own);
    const spNo = await VaquinhaService.sponsor({ id_user: sponsorNoCpf }, bolsa.slug, { amount_cents: 1500 });
    check("sem CPF = buyer_document", spNo.code === "buyer_document", spNo);
    const spLow = await VaquinhaService.sponsor({ id_user: sponsorB }, bolsa.slug, { amount_cents: 500 });
    check("abaixo do mínimo do Pix = below_min", spLow.code === "below_min", spLow);
    const pendLeg = await one(c, `SELECT * FROM public.tb_vaquinha_sponsorship WHERE id_vaquinha = $1 AND id_sponsor_user = $2`, [bolsa.id_vaquinha, sponsorA]);
    const spA = await VaquinhaService.sponsor({ id_user: sponsorA }, bolsa.slug, { amount_cents: 2000, sponsor_name: "A" });
    check("assinatura criada com Pix do mês", spA.rail === "asaas_escrow" && !!spA.pix && esc.subs.length === 1, spA);
    const sub = esc.subs[0];
    check("assinatura na subconta do dono, split 10%, referência vqs_", sub.sellerApiKeyEnc === key2 && sub.amountCents === 2000 && sub.platformFeeCents === 200 && sub.externalReference === `vqs_${pendLeg.id_sponsorship}` && sub.customer.cpfCnpj === "39053344705", sub);
    let rowA = await sOf(pendLeg.id_sponsorship);
    check("reaproveita a linha pendente do trilho antigo", rowA.payment_rail === "asaas_escrow" && rowA.status === "pending" && rowA.seller_user_id === owner2 && Number(rowA.platform_fee_cents) === 200 && Number(rowA.monthly_cents) === 2000 && rowA.stripe_session_id === null && !!rowA.asaas_subscription_id, rowA);
    const pubA = await VaquinhaService.getPublic(bolsa.slug, { id_user: sponsorA });
    check("página: meu patrocínio com o Pix do mês", pubA.my_sponsorship && pubA.my_sponsorship.rail === "asaas_escrow" && pubA.my_sponsorship.bill && !!pubA.my_sponsorship.bill.pix, pubA.my_sponsorship);
    // Pix abandonado e gerado de novo: a assinatura velha sai.
    const firstSub = rowA.asaas_subscription_id;
    const spA2 = await VaquinhaService.sponsor({ id_user: sponsorA }, bolsa.slug, { amount_cents: 2000 });
    rowA = await sOf(pendLeg.id_sponsorship);
    check("gerar de novo apaga a assinatura velha", !!spA2.pix && esc.canceledSubs.length === 1 && esc.canceledSubs[0].id === firstSub && esc.canceledSubs[0].sellerApiKeyEnc === key2, esc.canceledSubs);
    check("linha aponta para a assinatura nova", esc.subs.length === 2 && rowA.asaas_subscription_id !== firstSub && rowA.status === "pending", rowA);

    const payEvent = (event, row, n, over = {}) => ({
      id: `evt_${event}_${row.id_sponsorship}_${n}`,
      event,
      payment: {
        id: `pay_${row.asaas_subscription_id}_${n}`, subscription: row.asaas_subscription_id, externalReference: `vqs_${row.id_sponsorship}`,
        value: Number(row.monthly_cents) / 100, billingType: "PIX", ...over,
      },
    });

    console.log("— mês pago pelo webhook de assinatura");
    const b0 = await vOf(bolsa.id_vaquinha);
    const w1 = await webhook.dispatch(payEvent("PAYMENT_RECEIVED", rowA, 1));
    check("webhook: a comunidade passa, a vaquinha responde", w1.subscription === true && w1.ok === true && w1.renewal === false, w1);
    const p1 = `pay_${rowA.asaas_subscription_id}_1`;
    const dn1 = await one(c, `SELECT * FROM public.tb_vaquinha_donation WHERE stripe_invoice_id = $1`, [p1]);
    check("mês pago vira doação paga do trilho novo", dn1 && dn1.status === "paid" && dn1.payment_rail === "asaas_escrow" && dn1.id_sponsorship === rowA.id_sponsorship && Number(dn1.gross_cents) === 2000 && Number(dn1.platform_fee_cents) === 200, dn1);
    const hs1 = await holds(FS, p1);
    check("garantia por pagamento, carimbada", hs1.length === 1 && hs1[0].seller_user_id === owner2 && hs1[0].buyer_user_id === sponsorA && hs1[0].asaas_escrow_id === `esc_${p1}`, hs1);
    const nS = await ledgerN(FS, p1, "SALE");
    if (nS !== null) check("livro: SALE do mês", nS === 1, nS);
    const b1 = await vOf(bolsa.id_vaquinha);
    check("contador: +R$ 20 e +1 apoiador", Number(b1.raised_cents) === Number(b0.raised_cents) + 2000 && Number(b1.donors_count) === Number(b0.donors_count) + 1, b1);
    check("patrocínio ativo", (await sOf(rowA.id_sponsorship)).status === "active");
    check("sem repasse manual", !(await one(c, `SELECT 1 AS x FROM public.tb_vaquinha_payout WHERE id_donation = $1`, [dn1.id_donation])));
    const again = await webhook.dispatch({ ...payEvent("PAYMENT_RECEIVED", rowA, 1), id: "evt_reenvio" });
    check("reentrega não duplica", again.already === true && (await holds(FS, p1)).length === 1, again);
    const pubSp = await VaquinhaService.getPublic(bolsa.slug);
    check("patrocinador aparece na página", pubSp.sponsors.some((x) => x.id_sponsorship === rowA.id_sponsorship));

    console.log("— renovação, atraso, mês pago depois");
    const w2 = await webhook.dispatch(payEvent("PAYMENT_RECEIVED", rowA, 2));
    const b2 = await vOf(bolsa.id_vaquinha);
    check("renovação: soma o valor, não o apoiador", w2.renewal === true && Number(b2.raised_cents) === Number(b1.raised_cents) + 2000 && Number(b2.donors_count) === Number(b1.donors_count), w2);
    await webhook.dispatch(payEvent("PAYMENT_OVERDUE", rowA, 3));
    check("mês vencido: em atraso", (await sOf(rowA.id_sponsorship)).status === "past_due");
    await webhook.dispatch(payEvent("PAYMENT_RECEIVED", rowA, 3));
    check("pago depois: volta a ativo", (await sOf(rowA.id_sponsorship)).status === "active");
    const low = await webhook.dispatch(payEvent("PAYMENT_RECEIVED", rowA, 9, { value: 1.0 }));
    check("valor menor que o mensal = ignorado", low.reason === "amount_mismatch", low);

    console.log("— estorno de um mês");
    const nRs = esc.refunds.length;
    const cs0 = esc.canceledSubs.length;
    const rs = await webhook.dispatch(payEvent("PAYMENT_REFUNDED", rowA, 2));
    const p2 = `pay_${rowA.asaas_subscription_id}_2`;
    check("mês estornado", rs.refunded === true && (await one(c, `SELECT status FROM public.tb_vaquinha_donation WHERE stripe_invoice_id = $1`, [p2])).status === "refunded", rs);
    check("garantia do mês fechada", (await holds(FS, p2))[0].status === "REFUNDED");
    const nRf = await ledgerN(FS, p2, "REFUND");
    if (nRf !== null) check("livro: REFUND do mês", nRf === 1, nRf);
    check("patrocínio encerrado e assinatura apagada", (await sOf(rowA.id_sponsorship)).status === "canceled" && esc.canceledSubs.length === cs0 + 1 && esc.canceledSubs[cs0].id === rowA.asaas_subscription_id && esc.canceledSubs[cs0].sellerApiKeyEnc === key2);
    check("estorno do gateway não pede outro estorno", esc.refunds.length === nRs);
    const rs2 = await webhook.dispatch({ ...payEvent("PAYMENT_REFUNDED", rowA, 2), id: "evt_ref_2x" });
    check("aviso repetido não estorna 2×", rs2.already === true && (nRf === null || (await ledgerN(FS, p2, "REFUND")) === 1), rs2);
    const late = await webhook.dispatch(payEvent("PAYMENT_RECEIVED", rowA, 4));
    check("Pix de patrocínio encerrado = devolvido na hora", late.refunded_late === true && esc.refunds.length === nRs + 1 && esc.refunds[nRs].sellerApiKeyEnc === key2, late);

    console.log("— primeiro Pix vencido, cancelar, encerrar a bolsa");
    const spB = await VaquinhaService.sponsor({ id_user: sponsorB }, bolsa.slug, { amount_cents: 1500 });
    const rowB = await one(c, `SELECT * FROM public.tb_vaquinha_sponsorship WHERE id_vaquinha = $1 AND id_sponsor_user = $2`, [bolsa.id_vaquinha, sponsorB]);
    check("patrocínio B pendente no trilho novo", !!spB.pix && rowB.status === "pending" && rowB.payment_rail === "asaas_escrow", rowB);
    const cs1 = esc.canceledSubs.length;
    await webhook.dispatch(payEvent("PAYMENT_OVERDUE", rowB, 1));
    check("primeiro Pix vencido: expira e apaga a assinatura", (await sOf(rowB.id_sponsorship)).status === "expired" && esc.canceledSubs.length === cs1 + 1);
    await VaquinhaService.sponsor({ id_user: sponsorB }, bolsa.slug, { amount_cents: 1500 });
    const rowB2 = await one(c, `SELECT * FROM public.tb_vaquinha_sponsorship WHERE id_vaquinha = $1 AND id_sponsor_user = $2 AND status = 'pending'`, [bolsa.id_vaquinha, sponsorB]);
    await webhook.dispatch(payEvent("PAYMENT_RECEIVED", rowB2, 1));
    const cs2 = esc.canceledSubs.length;
    const cancel = await VaquinhaService.cancelSponsorship({ id_user: sponsorB }, bolsa.slug);
    check("cancelar: patrocínio encerrado e assinatura apagada", cancel.ok === true && (await sOf(rowB2.id_sponsorship)).status === "canceled" && esc.canceledSubs.length === cs2 + 1 && esc.canceledSubs[cs2].id === rowB2.asaas_subscription_id, esc.canceledSubs[cs2]);
    check("o mês pago fica (garantia segue)", (await holds(FS, `pay_${rowB2.asaas_subscription_id}_1`))[0].status === "HELD");

    const spA3 = await VaquinhaService.sponsor({ id_user: sponsorA }, bolsa.slug, { amount_cents: 1500 });
    const rowA3 = await one(c, `SELECT * FROM public.tb_vaquinha_sponsorship WHERE id_vaquinha = $1 AND id_sponsor_user = $2 AND status = 'pending'`, [bolsa.id_vaquinha, sponsorA]);
    await webhook.dispatch(payEvent("PAYMENT_RECEIVED", rowA3, 1));
    const cs3 = esc.canceledSubs.length;
    await VaquinhaService.close({ id_user: owner2 }, bolsa.id_vaquinha);
    check("encerrar a bolsa apaga as assinaturas", !!spA3.pix && (await sOf(rowA3.id_sponsorship)).status === "canceled" && esc.canceledSubs.length === cs3 + 1, esc.canceledSubs.slice(cs3));
    const afterClose = await webhook.dispatch(payEvent("PAYMENT_RECEIVED", rowA3, 2));
    check("Pix que escapou do encerramento = devolvido", afterClose.refunded_late === true, afterClose);

    console.log("— assinatura que não é de ninguém segue o caminho de sempre");
    const other = await webhook.dispatch({ id: "evt_x", event: "PAYMENT_RECEIVED", payment: { id: "pay_alheio", subscription: "sub_de_outro_produto", value: 10 } });
    check("sem dono: intenção não achada", other.reason === "intent_not_found", other);
  } catch (err) {
    st.fail++;
    console.error("ERRO", err);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
    console.log(`\n${st.pass} ok, ${st.fail} falha(s)`);
    await pool.end().catch(() => {});
    setTimeout(() => process.exit(st.fail ? 1 : 0), 200);
  }
})();
