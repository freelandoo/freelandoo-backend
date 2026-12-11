// test/ads-wallet.e2e.js
//
// B4 — carteira de anúncios em R$ contra Postgres de verdade (mig 742):
// recarga por Pix com livro na recarga, campanha DRAFT/ACTIVE/PAUSED/COMPLETED,
// consumo com FOR UPDATE que para na pausa, retomar só com saldo, devolução do
// não gasto com ADS_REFUND (imposto negativo proporcional) e estorno feito fora.
// Cenário da master §5: R$100 de recarga, gasta R$40, pausa, devolve R$60.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK. Migs 740/741/742
// que faltarem no banco apontado são aplicadas DENTRO da transação.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const pool = require("../src/databases");
const W = require("../src/services/AdsWalletService");
const { resolveRate } = require("../src/services/tax/TaxEngine");
const { recordOwnRevenueSale, recordOwnRevenueRefund } = require("../src/services/finance/OwnRevenueLedgerHook");

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond === true) { pass++; console.log("  ok   " + label); }
  else { fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
}
async function expectError(client, label, sql, params, re) {
  await client.query("SAVEPOINT sp");
  try {
    await client.query(sql, params);
    check(label, false, "não recusou");
  } catch (err) {
    check(label, re.test(err.message), err.message);
  }
  await client.query("ROLLBACK TO SAVEPOINT sp");
}
const mig = (f) => fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8");
const num = (v) => Number(v);

(async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (!(await client.query("SELECT to_regclass('public.tb_fin_ledger') t")).rows[0].t) {
      await client.query(mig("740_payment_route_tax_ledger.sql"));
      console.log("  (mig 740 aplicada dentro da transação)");
    }
    const { rows: typ } = await client.query(
      "SELECT data_type FROM information_schema.columns WHERE table_name='tb_fin_ledger' AND column_name='buyer_user_id'");
    if (typ[0].data_type !== "uuid") {
      await client.query(mig("741_fin_ledger_user_uuid.sql"));
      console.log("  (mig 741 aplicada dentro da transação)");
    }
    if (!(await client.query("SELECT to_regclass('public.tb_ads_wallet') t")).rows[0].t) {
      await client.query(mig("742_ads_wallet.sql"));
      console.log("  (mig 742 aplicada dentro da transação)");
    }
    // B6: a fila de NFS-e lê tb_user.cpf/nome (o banco local é um esboço) e usa a 743.
    {
      const { rows: c188 } = await client.query("SELECT 1 FROM information_schema.columns WHERE table_name='tb_user' AND column_name='cpf'");
      if (!c188.length) await client.query(mig("188_user_cpf.sql"));
      await client.query("ALTER TABLE tb_user ADD COLUMN IF NOT EXISTS nome VARCHAR(160)");
      const { rows: c743 } = await client.query("SELECT 1 FROM information_schema.columns WHERE table_name='tb_fin_nfse_queue' AND column_name='taker_doc'");
      if (!c743.length) await client.query(mig("743_fin_nfse_queue_taker.sql"));
      // B11: a fila de NFS-e e as categorias usam as colunas da 747 (idempotente).
      await client.query(mig("747_fin_nfse_emission.sql"));
    }
    await client.query(mig("742_ads_wallet.sql"));
    check("mig 742 é idempotente (roda de novo sem erro)", true);

    // Alíquota de 6%: RBT12 de R$120 mil (12 × R$10 mil) → Anexo III, 1ª faixa.
    const months = ["202512"];
    for (let m = 1; m <= 11; m++) months.push(`2026${String(m).padStart(2, "0")}`);
    await client.query(
      `INSERT INTO tb_tax_month (ym, payroll_cents, revenue_cents_declared)
       SELECT unnest($1::text[]), 0, 1000000
       ON CONFLICT (ym) DO UPDATE SET revenue_cents_declared = EXCLUDED.revenue_cents_declared`,
      [months]
    );
    const when = new Date("2026-12-10T15:00:00Z");
    const rate = await resolveRate(client, { date: when, revenueStream: "ADS" });
    check("ADS a 6% (Anexo III, RBT12 R$120 mil)", rate.rate === 0.06, rate);

    // Dono = usuário que exista em tb_user (as FKs da 742 apontam para lá); de
    // preferência o dono do post, senão qualquer um (o seed local é parcial).
    const { rows: who } = await client.query(
      `SELECT i.id_portfolio_item, u.id_user
         FROM tb_profile_portfolio_item i JOIN tb_profile p USING (id_profile)
         LEFT JOIN tb_user u ON u.id_user = p.id_user
        ORDER BY (u.id_user IS NOT NULL) DESC LIMIT 1`);
    if (!who[0]) throw new Error("banco local sem post para a campanha");
    const postId = who[0].id_portfolio_item;
    const idUser = who[0].id_user || (await client.query("SELECT id_user FROM tb_user LIMIT 1")).rows[0].id_user;
    await client.query("DELETE FROM tb_ads_campaign WHERE id_portfolio_item = $1", [postId]);
    await client.query("DELETE FROM tb_ads_wallet_tx WHERE id_user = $1", [idUser]);
    await client.query("DELETE FROM tb_ads_wallet_refund WHERE id_user = $1", [idUser]);
    await client.query("DELETE FROM tb_ads_wallet_topup WHERE id_user = $1", [idUser]);
    await client.query("DELETE FROM tb_ads_wallet WHERE id_user = $1", [idUser]);
    const bal = async () => num((await client.query("SELECT balance_cents FROM tb_ads_wallet WHERE id_user = $1", [idUser])).rows[0]?.balance_cents || 0);
    const camp = async (id) => (await client.query("SELECT * FROM tb_ads_campaign WHERE id_campaign = $1", [id])).rows[0];

    // Rota ──────────────────────────────────────────────────────────────────
    const { rows: route } = await client.query("SELECT * FROM tb_payment_route WHERE flow_type = 'ads_wallet_topup'");
    check("rota ads_wallet_topup: mp, ADS, mínimo R$10", route[0]?.rail === "mp" && route[0]?.revenue_stream === "ADS" && route[0]?.min_amount_cents === 1000, route[0]);
    await expectError(client, "recarga abaixo de R$10 é recusada pelo CHECK",
      "INSERT INTO tb_ads_wallet_topup (id_user, amount_cents) VALUES ($1, 999)", [idUser], /chk_ads_topup_amount/);

    // Rascunho sem saldo ────────────────────────────────────────────────────
    const draft = await W.insertDraft(client, {
      idUser, postId, objective: "views", tier: "brasil",
      budgetCents: 10000, cpmCents: 600, goalImpressions: 16666, days: 7,
    });
    check("campanha nasce DRAFT, funding wallet, gasto 0", draft.status === "draft" && draft.funding === "wallet" && draft.spent_cents === 0, draft);
    const noFunds = await W.activate(client, { idUser, idCampaign: draft.id_campaign });
    check("DRAFT → ACTIVE recusado sem saldo", noFunds.statusCode === 409 && /saldo/i.test(noFunds.error), noFunds);
    const other = await W.activate(client, { idUser: "00000000-0000-4000-8000-000000000000", idCampaign: draft.id_campaign });
    check("campanha de outro dono: 404", other.statusCode === 404, other);

    // Recarga R$100 (Pix pago) ──────────────────────────────────────────────
    const tag = "b4-" + Date.now();
    const { rows: t1 } = await client.query(
      "INSERT INTO tb_ads_wallet_topup (id_user, amount_cents, session_id) VALUES ($1, 10000, $2) RETURNING id_topup",
      [idUser, tag + "-s1"]);
    const sess1 = {
      id: tag + "-s1", provider: "mercadopago", payment_intent: tag + "-pay1", amount_total: 10000,
      metadata: { type: "ads_wallet_topup", id_topup: t1[0].id_topup, user_id: idUser }, client_reference_id: idUser,
      mercadopago_payment: { date_approved: "2026-12-10T12:00:00-03:00", payer: { identification: { number: "123.456.789-09" } } },
    };
    const c1 = await W.confirmTopupSession(sess1, { client });
    check("Pix pago credita R$100 na carteira", c1.ok === true && c1.credited_cents === 10000 && (await bal()) === 10000, c1);
    const c1b = await W.confirmTopupSession(sess1, { client });
    check("webhook repetido não credita de novo", c1b.already === true && (await bal()) === 10000, c1b);
    const sale = await recordOwnRevenueSale(sess1, { client, feeLookup: async () => ({ fee_cents: 0 }) });
    check("livro na recarga: SALE R$100, ADS, imposto R$6,00, líquido R$94,00",
      sale.created === true && sale.entry.flow_type === "ads_wallet_topup" && sale.entry.revenue_stream === "ADS"
      && num(sale.entry.gross_amount_cents) === 10000 && num(sale.entry.tax_provision_cents) === 600
      && num(sale.entry.platform_net_revenue_cents) === 9400 && sale.entry.item_ref === `ads_wallet_topup:${t1[0].id_topup}`, sale.entry);
    const { rows: tp1 } = await client.query("SELECT status, provider_payment_id FROM tb_ads_wallet_topup WHERE id_topup = $1", [t1[0].id_topup]);
    check("recarga PAID com o payment do gateway", tp1[0].status === "PAID" && tp1[0].provider_payment_id === tag + "-pay1", tp1[0]);

    // Ativa, gasta R$40, pausa ──────────────────────────────────────────────
    const act = await W.activate(client, { idUser, idCampaign: draft.id_campaign });
    check("DRAFT → ACTIVE com saldo", act.campaign?.state === "ACTIVE" && act.campaign.end_at != null, act);
    const s40 = await W.spend(client, { idCampaign: draft.id_campaign, cents: 4000 });
    check("consumo de R$40 debita a carteira", s40.spentCents === 4000 && s40.state === "ACTIVE" && (await bal()) === 6000, s40);
    check("campanha registra spent_cents = R$40", (await camp(draft.id_campaign)).spent_cents === 4000);
    const p1 = await W.pause(client, { idUser, idCampaign: draft.id_campaign });
    check("ACTIVE → PAUSED", p1.campaign?.state === "PAUSED" && p1.campaign.paused_reason === "owner", p1);
    const sPaused = await W.spend(client, { idCampaign: draft.id_campaign, cents: 500 });
    check("pausada não consome; saldo de R$60 continua", sPaused.spentCents === 0 && sPaused.stopped === "not_active" && (await bal()) === 6000, sPaused);

    // Devolve os R$60 ───────────────────────────────────────────────────────
    const gw = [];
    const ref = await W.requestRefund({ id_user: idUser }, {}, { client, refundFn: async (a) => { gw.push(a); return { id: 1 }; } });
    check("devolução de R$60: estorno parcial no payment da recarga",
      ref.refunded_cents === 6000 && ref.failed_cents === 0 && gw.length === 1 && gw[0].amount_cents === 6000
      && gw[0].payment_intent_id === tag + "-pay1" && gw[0].intent_id === tag + "-s1" && /^ads-refund:/.test(gw[0].idempotency_key), { ref, gw });
    check("carteira zerada depois da devolução", (await bal()) === 0);
    const { rows: adsRef } = await client.query(
      "SELECT * FROM tb_fin_ledger WHERE entry_kind = 'ADS_REFUND' AND reverses_id_ledger = $1", [sale.entry.id_ledger]);
    check("ADS_REFUND −R$60 com imposto −R$3,60 (6%), mesma alíquota da recarga",
      adsRef.length === 1 && num(adsRef[0].gross_amount_cents) === -6000 && num(adsRef[0].tax_provision_cents) === -360
      && num(adsRef[0].tax_rate_applied) === 0.06 && adsRef[0].provider_payment_id === tag + "-pay1", adsRef);
    const { rows: tp1b } = await client.query("SELECT refunded_cents FROM tb_ads_wallet_topup WHERE id_topup = $1", [t1[0].id_topup]);
    check("recarga guarda R$60 devolvidos", num(tp1b[0].refunded_cents) === 6000);
    const r0 = await W.requestRefund({ id_user: idUser }, {}, { client, refundFn: async () => ({}) });
    check("sem saldo, nada a devolver (409)", r0.statusCode === 409, r0);

    // O webhook do mesmo estorno chega depois: não debita nem grava de novo.
    const wh1 = await recordOwnRevenueRefund({ payment_intent: tag + "-pay1", amount_refunded: 6000 }, { client });
    const { rows: adsRef2 } = await client.query(
      "SELECT count(*)::int n FROM tb_fin_ledger WHERE reverses_id_ledger = $1", [sale.entry.id_ledger]);
    check("webhook do estorno já feito: nem REFUND nem ADS_REFUND a mais", wh1.skipped === "already_refunded" && adsRef2[0].n === 1, { wh1, n: adsRef2[0].n });

    const rNo = await W.resume(client, { idUser, idCampaign: draft.id_campaign });
    check("retomar sem saldo é recusado", rNo.statusCode === 409 && /saldo/i.test(rNo.error), rNo);

    // Segunda recarga + estorno feito FORA (painel do gateway) ──────────────
    const { rows: t2 } = await client.query(
      "INSERT INTO tb_ads_wallet_topup (id_user, amount_cents, session_id) VALUES ($1, 10000, $2) RETURNING id_topup",
      [idUser, tag + "-s2"]);
    const sess2 = { ...sess1, id: tag + "-s2", payment_intent: tag + "-pay2", metadata: { ...sess1.metadata, id_topup: t2[0].id_topup } };
    await W.confirmTopupSession(sess2, { client });
    const sale2 = await recordOwnRevenueSale(sess2, { client, feeLookup: async () => ({ fee_cents: null }) });
    check("2ª recarga: saldo R$100 e SALE no livro", (await bal()) === 10000 && sale2.created === true);
    const wh2 = await recordOwnRevenueRefund({ payment_intent: tag + "-pay2", amount_refunded: 1000 }, { client });
    check("estorno de R$10 feito fora debita a carteira e grava ADS_REFUND −R$10 / −R$0,60",
      (await bal()) === 9000 && wh2.created === true && wh2.entry.entry_kind === "ADS_REFUND"
      && num(wh2.entry.gross_amount_cents) === -1000 && num(wh2.entry.tax_provision_cents) === -60, wh2.entry);
    const wh2b = await recordOwnRevenueRefund({ payment_intent: tag + "-pay2", amount_refunded: 1000 }, { client });
    check("o mesmo webhook repetido não debita de novo", wh2b.skipped === "already_refunded" && (await bal()) === 9000, wh2b);

    // Gateway recusa a devolução: o valor volta à carteira.
    const rFail = await W.requestRefund({ id_user: idUser }, { amount_cents: 500 }, { client, refundFn: async () => { throw new Error("gateway fora"); } });
    const { rows: fr } = await client.query(
      "SELECT status, amount_cents FROM tb_ads_wallet_refund WHERE id_user = $1 AND status = 'FAILED'", [idUser]);
    check("estorno recusado pelo gateway: FAILED e saldo restaurado",
      rFail.failed_cents === 500 && fr.length === 1 && num(fr[0].amount_cents) === 500 && (await bal()) === 9000, { rFail, fr });

    // Retomar com saldo, consumo por impressão (CPM) e fim por orçamento ────
    const rOk = await W.resume(client, { idUser, idCampaign: draft.id_campaign });
    check("PAUSED → ACTIVE com saldo", rOk.campaign?.state === "ACTIVE" && rOk.campaign.paused_reason === null, rOk);
    await client.query("UPDATE tb_ads_campaign SET impressions = 6667 WHERE id_campaign = $1", [draft.id_campaign]);
    const ci0 = await W.chargeImpressions(client, draft.id_campaign);
    check("impressões já cobradas não cobram de novo (6667 × R$6/mil = R$40)", ci0.spentCents === 0 && (await bal()) === 9000, ci0);
    await client.query("UPDATE tb_ads_campaign SET impressions = 6700 WHERE id_campaign = $1", [draft.id_campaign]);
    const ci1 = await W.chargeImpressions(client, draft.id_campaign);
    check("33 impressões novas cobram R$0,20 do saldo", ci1.spentCents === 20 && (await bal()) === 8980, ci1);
    const sAll = await W.spend(client, { idCampaign: draft.id_campaign, cents: 999999 });
    const cDone = await camp(draft.id_campaign);
    check("consumo limitado ao orçamento → COMPLETED", sAll.spentCents === 5980 && sAll.state === "COMPLETED"
      && cDone.spent_cents === 10000 && cDone.ended_reason === "budget" && (await bal()) === 3000, { sAll, spent: cDone.spent_cents });
    const sAfter = await W.spend(client, { idCampaign: draft.id_campaign, cents: 100 });
    check("COMPLETED não consome", sAfter.spentCents === 0 && (await bal()) === 3000);

    // Carteira acaba no meio: a campanha pausa sozinha ──────────────────────
    const d2 = await W.insertDraft(client, {
      idUser, postId, objective: "views", tier: "brasil", budgetCents: 10000, cpmCents: 600, goalImpressions: 16666, days: 7,
    });
    await W.activate(client, { idUser, idCampaign: d2.id_campaign });
    const sShort = await W.spend(client, { idCampaign: d2.id_campaign, cents: 5000 });
    const c2 = await camp(d2.id_campaign);
    check("saldo de R$30 para R$50 pedidos: debita R$30 e PAUSED (no_balance)",
      sShort.spentCents === 3000 && sShort.state === "PAUSED" && c2.paused_reason === "no_balance" && (await bal()) === 0, sShort);

    // Extrato ───────────────────────────────────────────────────────────────
    const { rows: ext } = await client.query(
      "SELECT kind, amount_cents, balance_after FROM tb_ads_wallet_tx WHERE id_user = $1 ORDER BY id_tx", [idUser]);
    const sum = ext.reduce((s, r) => s + num(r.amount_cents), 0);
    check("extrato soma o saldo e o último balance_after bate", sum === (await bal()) && num(ext[ext.length - 1].balance_after) === (await bal()), { sum, ext });
    check("extrato tem recarga, consumo, devolução, revertida e estorno de fora",
      ["TOPUP", "SPEND", "REFUND", "REFUND_REVERT", "PROVIDER_REFUND"].every((k) => ext.some((r) => r.kind === k)), ext.map((r) => r.kind));
    await expectError(client, "extrato recusa o mesmo lançamento duas vezes (dedupe)",
      "INSERT INTO tb_ads_wallet_tx (id_user, kind, amount_cents, balance_after, source_id) VALUES ($1, 'TOPUP', 10000, 0, $2)",
      [idUser, t1[0].id_topup], /uq_ads_wallet_tx_dedupe/);
    await expectError(client, "saldo negativo é recusado pelo CHECK",
      "UPDATE tb_ads_wallet SET balance_cents = -1 WHERE id_user = $1", [idUser], /chk_ads_wallet_balance/);

    // Livro do mês: R$200 de recarga − R$70 devolvidos.
    const { rows: tot } = await client.query(
      `SELECT SUM(platform_gross_revenue_cents)::bigint g, SUM(tax_provision_cents)::bigint t
         FROM tb_fin_ledger WHERE flow_type = 'ads_wallet_topup' AND source_id LIKE $1`, [tag + "%"]);
    check("livro: base R$130 (200 − 70) e imposto R$7,80", num(tot[0].g) === 13000 && num(tot[0].t) === 780, tot[0]);
  } catch (err) {
    fail++;
    console.error("  FAIL exceção:", err.stack || err.message);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
    console.log(`\n${pass} ok, ${fail} falhas`);
    process.exit(fail ? 1 : 0);
  }
})();
