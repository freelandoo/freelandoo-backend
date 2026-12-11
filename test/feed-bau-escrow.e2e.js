// test/feed-bau-escrow.e2e.js
//
// A14a — Baú de doação do feed (`feed_bau`) no trilho de custódia, contra Postgres de verdade, gateway DUBLADO.
//   rota antiga = checkout de sempre (sorteio na abertura do feed); rota `asaas_escrow`: abaixo do mínimo / sem CPF
//   / ninguém pronto para receber = fora; com tudo = sorteia quem recebe JÁ NA DOAÇÃO (região → estado → Brasil, só
//   quem tem conta aprovada, sem bloqueio, sem baú reservado) e emite o Pix na subconta dela com split da taxa da
//   doação; pago = baú no feed de quem foi sorteado + garantia + livro (sem repasse); reentrega não duplica; o
//   poço e a varredura não mexem nele; abrir = recibo sem taxa de saque; estorno total desfaz (1×); vencido e pago
//   depois vale; sorteado que não pode mais receber = devolve; falha do Pix = 502 e solta a reserva.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK.
//   npm run test:feed-bau-escrow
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
    await H.applyMigrations(c, ["711_feed_bau_escrow_rail.sql"]);
    const nested = H.nestPool(c);
    const gw = H.fakeLegacyGateway();
    const { esc, rail } = H.fakeRail();
    const socket = require("../src/realtime/socket");
    socket.emitToUser = () => {};
    // O banco local tem o tb_user reduzido (sem as colunas da supervisão de menores).
    const sup = require("../src/utils/supervision");
    sup.isMinorUser = async () => false;

    const StoreEscrow = require("../src/services/payments/StoreEscrowService");
    StoreEscrow._setDeps({ pool: nested, rail: () => rail });
    const FeedBauService = require("../src/services/FeedBauService");
    const StripeWebhookService = require("../src/services/StripeWebhookService");
    const { setRail, intentOf, session, charge, holds, ledgerN } = H.helpers(c);
    const FLOW = "feed_bau";

    // ── semente ──────────────────────────────────────────────────────────────
    const region = async (uf, name) =>
      (await one(c, `INSERT INTO public.tb_region (uf, name) VALUES ($1, $2) RETURNING id_region`, [uf, `${name}-${crypto.randomUUID().slice(0, 6)}`])).id_region;
    const rA = await region("SP", "Zona A14");
    const rB = await region("SP", "Zona B14");
    const cat = (await one(c, `SELECT id_category FROM public.tb_category LIMIT 1`)).id_category;
    const person = async (nome, { cpf = "52998224725", uf = null, id_region = null } = {}) => {
      const id = await H.makeUser(c, "a14a", nome, cpf);
      await c.query(
        `INSERT INTO public.tb_profile (id_profile, id_user, display_name, sub_profile_slug, is_user_account, is_clan, is_community, is_visible, id_category, estado, id_region)
         VALUES ($1, $2, $3, $4, TRUE, FALSE, FALSE, TRUE, $5, $6, $7)`,
        [crypto.randomUUID(), id, nome, `a14a-${id.slice(0, 8)}`, cat, uf, id_region]
      );
      return id;
    };
    // Ninguém do banco de desenvolvimento entra no sorteio: só as contas desta semente têm conta de recebimento.
    const donor = await person("Doador A14", { uf: "SP", id_region: rA });
    const donorNoCpf = await person("Doador sem CPF", { cpf: null, uf: "SP" });
    const donor2 = await person("Doadora A14", { cpf: "39053344705", uf: "SP" });

    console.log("— rota no trilho antigo");
    await setRail(FLOW, "legacy_mp_holdback");
    const r711 = await one(c, `SELECT min_amount_cents FROM public.tb_payment_route WHERE flow_type = $1`, [FLOW]);
    check("mig 711: mínimo R$ 10 na rota do baú", Number(r711.min_amount_cents) === 1000, r711);
    const psLeg = await FeedBauService.publicSettings();
    check("legado: tela mostra o trilho antigo com taxa de saque", psLeg.rail === "legacy" && psLeg.withdraw_fee_bps > 0, psLeg);
    const leg = await FeedBauService.create({ id_user: donor, email: "d@t" }, { amount_cents: 2000, uf: "SP" });
    check("legado: vai ao checkout de sempre", !!leg.checkout_url && gw.checkouts.length === 1, leg);
    const legRow = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [leg.id_bau]);
    check("legado: sem quem recebe e no trilho antigo", legRow.payment_rail === "legacy" && legRow.id_receiver === null, legRow);
    check("legado: nada na subconta", esc.charges.length === 0);

    console.log("— rota em asaas_escrow, fora do checkout");
    await setRail(FLOW, "asaas_escrow");
    const ps = await FeedBauService.publicSettings();
    check("tela: trilho novo, sem taxa de saque, mínimo do Pix", ps.rail === "asaas_escrow" && ps.withdraw_fee_bps === 0 && ps.min_cents >= 1000, ps);
    const cheap = await FeedBauService.create({ id_user: donor }, { amount_cents: 500, uf: "SP" });
    check("abaixo do mínimo = below_min", cheap.code === "below_min" && cheap.min_cents === 1000, cheap);
    const noCpf = await FeedBauService.create({ id_user: donorNoCpf }, { amount_cents: 2000, uf: "SP" });
    check("doador sem CPF = pede o CPF", noCpf.statusCode === 400 && noCpf.code === "buyer_document", noCpf);
    const nobody = await FeedBauService.create({ id_user: donor }, { amount_cents: 2000, uf: "SP" });
    check("ninguém com conta aprovada = no_receiver", nobody.statusCode === 409 && nobody.code === "no_receiver", nobody);
    check("nenhuma cobrança nas recusas", esc.charges.length === 0);
    check("recusa não deixa baú pendurado", !(await one(c, `SELECT 1 AS x FROM public.tb_feed_bau_donation WHERE id_donor = $1 AND payment_rail = 'asaas_escrow'`, [donor])));

    // Quem pode receber (todos com conta aprovada, menos rNoAcc):
    const rcvA = await person("Recebe zona A", { uf: "SP", id_region: rA });
    const rcvB = await person("Recebe zona B", { cpf: "11144477735", uf: "SP", id_region: rB });
    const rcvRJ = await person("Recebe RJ", { cpf: "39053344705", uf: "RJ" });
    const rNoAcc = await person("Zona A sem conta", { uf: "SP", id_region: rA });
    const rBlocked = await person("Zona A bloqueado", { uf: "SP", id_region: rA });
    const rMinor = await person("Zona A menor", { uf: "SP", id_region: rA });
    await c.query(`UPDATE public.tb_user SET is_minor = TRUE WHERE id_user = $1`, [rMinor]);
    const keyA = await H.approvedAccount(c, rcvA, "a14a-a");
    const keyB = await H.approvedAccount(c, rcvB, "a14a-b");
    const keyRJ = await H.approvedAccount(c, rcvRJ, "a14a-rj");
    await H.approvedAccount(c, rBlocked, "a14a-bl");
    await H.approvedAccount(c, rMinor, "a14a-mi");
    await c.query(`INSERT INTO public.tb_user_block (blocker_user_id, blocked_user_id) VALUES ($1, $2)`, [donor, rBlocked]);
    await c.query(`INSERT INTO public.tb_user_block (blocker_user_id, blocked_user_id) VALUES ($1, $2)`, [rBlocked, donor2]);

    console.log("— doação no trilho novo");
    const ok = await FeedBauService.create({ id_user: donor }, { amount_cents: 2000, uf: "SP", id_region: rA, message: "boa sorte" });
    check("devolve a página e o copia e cola do Pix", ok.checkout_url && ok.checkout_url.startsWith("https://pix.test/") && /^000201/.test(ok.pix && ok.pix.payload), ok);
    const row1 = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok.id_bau]);
    check("sorteio na doação: a pessoa da zona (com conta, sem bloqueio, adulta)", row1.id_receiver === rcvA, { got: row1.id_receiver });
    check("baú reservado, no trilho novo, taxa travada (5%)", row1.status === "pending_payment" && row1.payment_rail === "asaas_escrow" && Number(row1.platform_fee_cents) === 100, row1);
    const ch1 = esc.charges[0] || {};
    check("Pix pela chave da subconta de quem foi sorteado", ch1.sellerApiKeyEnc === keyA, ch1.sellerApiKeyEnc);
    check("valor cheio e split = taxa da doação", ch1.amountCents === 2000 && ch1.platformFeeCents === 100, ch1);
    check("CPF do doador vai no Pix", ch1.customer && ch1.customer.cpfCnpj === "52998224725");
    const i1 = await intentOf(ok.session_id);
    check("intenção com tipo, trilho e id do baú", i1 && i1.payload.type === FLOW && i1.payload.payment_rail === "asaas_escrow" && i1.payload.id_bau === ok.id_bau, i1 && i1.payload);
    check("baú guarda a intenção e o pagamento", row1.session_id === i1.id_payment_intent && row1.provider_ref === i1.provider_ref && !!row1.provider_ref, row1);
    check("referência externa do Pix = a intenção", ch1.externalReference === i1.id_payment_intent);

    const ok2 = await FeedBauService.create({ id_user: donor2 }, { amount_cents: 3000, uf: "SP", id_region: rA });
    const row2 = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok2.id_bau]);
    check("com baú reservado, a próxima doação vai para outra pessoa (estado)", row2.id_receiver === rcvB, { got: row2.id_receiver });
    const ok3 = await FeedBauService.create({ id_user: donor2 }, { amount_cents: 1500, uf: "SP" });
    const row3 = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok3.id_bau]);
    check("sem ninguém livre no estado, vale o Brasil", row3.id_receiver === rcvRJ, { got: row3.id_receiver });
    check("o doador nunca é sorteado", ![row1, row2, row3].some((r) => r.id_receiver === donor || r.id_receiver === donor2));

    console.log("— pago");
    const f1 = await StripeWebhookService.fulfillCheckoutSession(session(i1, i1.provider_ref));
    const p1 = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok.id_bau]);
    check("pago = baú no feed de quem foi sorteado", p1.status === "assigned" && !!p1.paid_at && !!p1.id_drop, { p1, f1 });
    const drop1 = await one(c, `SELECT * FROM public.tb_feed_drop WHERE id_drop = $1`, [p1.id_drop]);
    check("presente entregue a quem recebe, com o id do baú", drop1 && drop1.id_receiver === rcvA && drop1.status === "delivered" && drop1.payload.id_bau === ok.id_bau, drop1);
    check("sem apurar tarifa", gw.feeCalls === 0, gw.feeCalls);
    const h1 = await holds(FLOW, ok.id_bau);
    check("garantia: quem recebe, quem doou, valor e taxa", h1.length === 1 && h1[0].seller_user_id === rcvA && h1[0].buyer_user_id === donor && Number(h1[0].amount_cents) === 2000 && Number(h1[0].platform_fee_cents) === 100 && h1[0].status === "HELD", h1);
    const nSale = await ledgerN(FLOW, ok.id_bau, "SALE");
    if (nSale !== null) check("livro: SALE", nSale === 1, nSale);
    const f1b = await StripeWebhookService.fulfillCheckoutSession(session(i1, i1.provider_ref));
    check("reentrega não duplica", (await holds(FLOW, ok.id_bau)).length === 1 && (await one(c, `SELECT COUNT(*)::int AS n FROM public.tb_feed_drop WHERE id_receiver = $1`, [rcvA])).n === 1, f1b);

    console.log("— poço e varredura não mexem no baú do trilho novo");
    const other = await person("Outra da zona A", { uf: "SP", id_region: rA });
    const legPaid = await StripeWebhookService.fulfillCheckoutSession({ id: leg.checkout_url.split("/").pop(), metadata: { type: "feed_bau", id_bau: leg.id_bau }, payment_intent: "mp_pi_1" });
    check("baú do trilho antigo pago (vai ao poço)", (await one(c, `SELECT status FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [leg.id_bau])).status === "paid", legPaid);
    const got = await FeedBauService.tryAssign(other, { force: true });
    const legAfter = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [leg.id_bau]);
    check("sorteio do poço só pega baú do trilho antigo", got === true && legAfter.id_receiver === other, legAfter);
    await c.query(`UPDATE public.tb_feed_bau_donation SET assigned_at = NOW() - INTERVAL '30 days' WHERE id_bau = ANY($1::uuid[])`, [[ok.id_bau, leg.id_bau]]);
    await FeedBauService.sweep();
    check("varredura: baú do trilho novo não volta ao poço", (await one(c, `SELECT status, id_receiver FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok.id_bau])).id_receiver === rcvA);
    check("varredura: o do trilho antigo volta (como sempre)", (await one(c, `SELECT status FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [leg.id_bau])).status === "paid");

    console.log("— abrir");
    const rec = await FeedBauService.onOpened(c, drop1, rcvA);
    check("recibo: taxa da doação, sem taxa de saque, líquido = bruto − taxa", rec && rec.gross_cents === 2000 && rec.platform_fee_cents === 100 && rec.withdraw_fee_cents === 0 && rec.net_cents === 1900 && rec.rail === "asaas_escrow", rec);
    check("recibo: libera no dia da garantia", rec && new Date(rec.available_at).getTime() === new Date(h1[0].release_at).getTime(), { rec: rec && rec.available_at, hold: h1[0].release_at });
    check("sem repasse manual", !(await one(c, `SELECT 1 AS x FROM public.tb_feed_bau_payout WHERE id_bau = $1`, [ok.id_bau])));
    check("abrir 2× não repete", (await FeedBauService.onOpened(c, drop1, rcvA)) === null);

    console.log("— estorno total");
    const nR = esc.refunds.length;
    const rf = await FeedBauService.handleChargeRefunded(charge(i1.provider_ref, 2000));
    const p1r = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok.id_bau]);
    check("baú estornado", p1r.status === "refunded" && !!p1r.refunded_at, { p1r, rf });
    check("garantia fechada", (await holds(FLOW, ok.id_bau))[0].status === "REFUNDED");
    const nRef = await ledgerN(FLOW, ok.id_bau, "REFUND");
    if (nRef !== null) check("livro: REFUND", nRef === 1, nRef);
    const rf2 = await FeedBauService.handleChargeRefunded(charge(i1.provider_ref, 2000));
    check("aviso repetido não estorna 2×", rf2 === null && (await ledgerN(FLOW, ok.id_bau, "REFUND")) === (nRef === null ? null : 1), rf2);
    check("estorno do gateway não pede outro estorno", esc.refunds.length === nR);
    const part = await FeedBauService._escrowRefunded(row2, charge("x", 3000, 1000));
    check("estorno parcial só registra", part.partial === true, part);

    console.log("— vencido e pago depois");
    const i2 = await intentOf(ok2.session_id);
    await StripeWebhookService.expireCheckoutSession(session(i2, i2.provider_ref), "asaas.payment_overdue");
    check("venceu = baú expirado", (await one(c, `SELECT status FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok2.id_bau])).status === "expired");
    await StripeWebhookService.fulfillCheckoutSession(session(i2, i2.provider_ref));
    const p2 = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok2.id_bau]);
    check("pago depois vale: cai no feed de quem foi sorteado", p2.status === "assigned" && p2.id_receiver === rcvB && (await holds(FLOW, ok2.id_bau)).length === 1, p2);
    const { isLatePaidFlow } = require("../src/services/payments/AsaasWebhookService");
    check("webhook: baú pago depois de vencer passa ao fluxo só no trilho novo",
      isLatePaidFlow({ type: FLOW, payment_rail: "asaas_escrow" }) === true && isLatePaidFlow({ type: FLOW }) === false);

    console.log("— quem foi sorteado não pode mais receber");
    await c.query(`UPDATE public.tb_user SET ativo = FALSE WHERE id_user = $1`, [rcvRJ]);
    const i3 = await intentOf(ok3.session_id);
    const nR3 = esc.refunds.length;
    const f3 = await StripeWebhookService.fulfillCheckoutSession(session(i3, i3.provider_ref));
    const p3 = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [ok3.id_bau]);
    check("baú devolvido, nada entregue", p3.status === "refunded" && !p3.id_drop && (await holds(FLOW, ok3.id_bau)).length === 0, { p3, f3 });
    check("Pix devolvido pela subconta de quem foi sorteado", esc.refunds.length === nR3 + 1 && esc.refunds[nR3].pid === i3.provider_ref && esc.refunds[nR3].sellerApiKeyEnc === keyRJ, esc.refunds[nR3]);
    const lr3 = await FeedBauService.handleChargeRefunded(charge(i3.provider_ref, 1500));
    check("aviso do estorno do Pix devolvido não mexe em nada", lr3 === null, lr3);
    await c.query(`UPDATE public.tb_user SET ativo = TRUE WHERE id_user = $1`, [rcvRJ]);

    console.log("— falha do Pix");
    esc.failNext = true;
    const pf = await FeedBauService.create({ id_user: donor2 }, { amount_cents: 1200, uf: "RJ" });
    check("falha do Pix = 502", pf.statusCode === 502, pf);
    const fRow = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_donor = $1 AND amount_cents = 1200`, [donor2]);
    check("baú da falha expirado (reserva solta)", fRow && fRow.status === "expired" && fRow.id_receiver === rcvRJ, fRow);
    const pf2 = await FeedBauService.create({ id_user: donor2 }, { amount_cents: 1200, uf: "RJ" });
    const fRow2 = await one(c, `SELECT * FROM public.tb_feed_bau_donation WHERE id_bau = $1`, [pf2.id_bau]);
    check("tentar de novo sorteia a mesma pessoa livre", !!pf2.checkout_url && fRow2.id_receiver === rcvRJ, { pf2, r: fRow2 && fRow2.id_receiver });
    void keyB;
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
