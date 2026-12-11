// test/fin-ledger-renewal.e2e.js
//
// B2b contra o Postgres local: a mensalidade paga de uma assinatura de receita
// própria (selo, bancos, Atendimento IA, vaga da vitrine) grava SALE no livro,
// entra na fila de NFS-e com o tomador do cadastro e o estorno dela vira REFUND.
// A primeira cobrança NÃO entra por aqui (é do checkout). A cadeia do
// `invoice.paid` só grava depois que o serviço dono tratou a fatura.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK. Os serviços da
// cadeia são trocados por dublês (o que importa aqui é a ligação com o livro);
// o gancho real grava no cliente da transação.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const pool = require("../src/databases");

const dbUrl = process.env.DATABASE_URL || "";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL precisa apontar para o Postgres LOCAL.");
  process.exit(2);
}

const Hook = require("../src/services/finance/OwnRevenueLedgerHook");
const { recordOwnRevenueRenewal, recordOwnRevenueRefund } = Hook;

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond === true) { pass++; console.log("  ok   " + label); }
  else { fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
}

const m = (f) => fs.readFileSync(path.join(__dirname, "../src/databases/migrations/" + f), "utf8");

(async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: has } = await client.query("SELECT to_regclass('public.tb_fin_ledger') AS t");
    if (!has[0].t) await client.query(m("740_payment_route_tax_ledger.sql"));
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
    // O fechamento (B7/B9) lê a habitualidade (migs 700 e 745); no banco local elas podem faltar.
    await require("./helpers/finHabituality").habitualityTables((sql, params) => client.query(sql, params));

    const { rows: users } = await client.query("SELECT id_user FROM tb_user WHERE cpf IS NULL LIMIT 1");
    if (!users.length) throw new Error("banco local sem tb_user livre para o teste");
    const buyer = users[0].id_user;
    await client.query("UPDATE tb_user SET cpf = '00000000191', nome = 'Assinante Teste' WHERE id_user = $1", [buyer]);

    const tag = "b2b-" + Date.now();
    const inv = (over = {}) => ({
      id: tag + "-pay1", object: "invoice", provider: "mercadopago", subscription: tag + "-sub",
      charge: tag + "-pay1", payment_intent: tag + "-pay1", amount_paid: 1990, total: 1990,
      billing_reason: "subscription_cycle", metadata: { type: "verified_badge", user_id: String(buyer), method: "card" },
      lines: { data: [] }, ...over,
    });
    const fee = async () => ({ fee_cents: 99 });

    // Gancho direto ─────────────────────────────────────────────────────────
    const r1 = await recordOwnRevenueRenewal(inv(), { client, feeLookup: fee });
    check("selo: mensalidade paga grava SALE com base 100% e tarifa real",
      r1.created === true && r1.entry.entry_kind === "SALE" && r1.entry.flow_type === "verified_badge"
      && r1.entry.source_id === "invoice:" + tag + "-pay1" && r1.entry.provider_payment_id === tag + "-pay1"
      && Number(r1.entry.gross_amount_cents) === 1990 && Number(r1.entry.third_party_amount_cents) === 0
      && Number(r1.entry.platform_gross_revenue_cents) === 1990 && Number(r1.entry.gateway_fee_cents) === 99
      && r1.entry.rail === "mp" && r1.entry.buyer_user_id === String(buyer), r1.entry);
    check("selo: imposto reservado > 0", Number(r1.entry.tax_provision_cents) > 0, r1.entry.tax_provision_cents);
    const { rows: q1 } = await client.query("SELECT * FROM tb_fin_nfse_queue WHERE id_ledger = $1", [r1.entry.id_ledger]);
    check("mensalidade entra na fila de NFS-e com o tomador do cadastro",
      q1.length === 1 && q1[0].status === "PENDING" && q1[0].taker_doc === "00000000191"
      && q1[0].taker_doc_source === "profile" && q1[0].taker_name === "Assinante Teste", q1[0]);

    const r1b = await recordOwnRevenueRenewal(inv(), { client, feeLookup: fee });
    check("fatura repetida (webhook de novo) não grava outra linha",
      r1b.created === false && Number(r1b.entry.id_ledger) === Number(r1.entry.id_ledger));

    const r2 = await recordOwnRevenueRenewal(inv({ id: tag + "-pay2", charge: tag + "-pay2", payment_intent: tag + "-pay2" }),
      { client, feeLookup: async () => { throw new Error("gateway fora"); } });
    check("mês seguinte = outra SALE; tarifa não apurada fica NULL (≠ zero)",
      r2.created === true && r2.entry.gateway_fee_cents === null && r2.entry.platform_net_revenue_cents === null
      && Number(r2.entry.id_ledger) !== Number(r1.entry.id_ledger), r2.entry);

    const rFirst = await recordOwnRevenueRenewal(inv({ id: tag + "-pay0", payment_intent: tag + "-pay0", billing_reason: "subscription_create" }), { client, feeLookup: fee });
    const { rows: n0 } = await client.query("SELECT count(*)::int n FROM tb_fin_ledger WHERE source_id = $1", ["invoice:" + tag + "-pay0"]);
    check("primeira cobrança não entra por aqui (já é do checkout)", rFirst.skipped === "first_charge_by_checkout" && n0[0].n === 0, rFirst);

    const rThird = await recordOwnRevenueRenewal(inv({ id: tag + "-pay9", metadata: { type: "community_membership" } }), { client, feeLookup: fee });
    check("assinatura de terceiro (comunidade privada) não entra", rThird.skipped === "not_own_revenue", rThird);

    const rZero = await recordOwnRevenueRenewal(inv({ id: tag + "-payz", amount_paid: null, total: null }), { client, feeLookup: fee });
    check("fatura sem valor não vira SALE de R$0", rZero.skipped === "unusable_invoice", rZero);

    const rIa = await recordOwnRevenueRenewal(
      inv({ id: tag + "-ia1", payment_intent: tag + "-ia1", amount_paid: 9900, metadata: { type: "atendimento_ia", id_sub: "7", id_user: String(buyer) } }),
      { client, feeLookup: fee });
    const rBank = await recordOwnRevenueRenewal(
      inv({ id: tag + "-bk1", payment_intent: tag + "-bk1", amount_paid: 990, metadata: { type: "bank_access", user_id: String(buyer) } }),
      { client, feeLookup: fee });
    const rSlot = await recordOwnRevenueRenewal(
      inv({ id: tag + "-sl1", payment_intent: tag + "-sl1", amount_paid: 350, metadata: { type: "condo_listing_slot", user_id: String(buyer), id_listing: "42" } }),
      { client, feeLookup: fee });
    check("IA, bancos e vaga da vitrine também gravam",
      rIa.created === true && rBank.created === true && rSlot.created === true
      && rIa.entry.flow_type === "atendimento_ia" && rBank.entry.flow_type === "bank_access" && rSlot.entry.flow_type === "condo_listing_slot",
      [rIa.entry && rIa.entry.flow_type, rBank.entry && rBank.entry.flow_type, rSlot.entry && rSlot.entry.flow_type]);

    // Estorno de uma mensalidade ────────────────────────────────────────────
    const ref1 = await recordOwnRevenueRefund({ payment_intent: tag + "-pay1", amount_refunded: 1990 }, { client });
    check("estorno da mensalidade grava REFUND com imposto negativo",
      ref1.created === true && ref1.entry.entry_kind === "REFUND" && Number(ref1.entry.gross_amount_cents) === -1990
      && Number(ref1.entry.reverses_id_ledger) === Number(r1.entry.id_ledger)
      && Number(ref1.entry.tax_provision_cents) === -Number(r1.entry.tax_provision_cents), ref1.entry);
    const { rows: q1c } = await client.query("SELECT status FROM tb_fin_nfse_queue WHERE id_ledger = $1", [r1.entry.id_ledger]);
    check("estorno total cancela a nota que ainda não saiu", q1c[0].status === "CANCELED", q1c[0]);
    const { rows: q2 } = await client.query("SELECT status FROM tb_fin_nfse_queue WHERE id_ledger = $1", [r2.entry.id_ledger]);
    check("a nota do outro mês segue de pé", q2[0].status === "PENDING", q2[0]);

    // Fechamento do mês (B7) enxerga a mensalidade ──────────────────────────
    const { monthReport } = require("../src/services/finance/FiscalMonthReportService");
    // Cada consulta do relatório num SAVEPOINT (o Promise.all dele corre em paralelo).
    let chain = Promise.resolve();
    let spn = 0;
    const db = { query: (sql, params) => { const run = async () => {
      const name = "r" + (++spn);
      await client.query("SAVEPOINT " + name);
      try { const r = await client.query(sql, params); await client.query("RELEASE SAVEPOINT " + name); return r; }
      catch (err) { await client.query("ROLLBACK TO SAVEPOINT " + name); console.error("  (relatório) " + err.message); throw err; }
    }; const p = chain.then(run, run); chain = p.catch(() => {}); return p; } };
    const before7 = await monthReport(db, "2031-07");
    const rJul = await recordOwnRevenueRenewal(
      inv({ id: tag + "-jul", payment_intent: tag + "-jul", paid_at: "2031-07-15T15:00:00Z" }), { client, feeLookup: fee });
    const after7 = await monthReport(db, "2031-07");
    check("fechamento do mês soma a mensalidade na competência da fatura",
      rJul.created === true
      && after7.revenue.totals.sales - before7.revenue.totals.sales === 1
      && after7.revenue.totals.saleBaseCents - before7.revenue.totals.saleBaseCents === 1990
      && after7.revenue.totals.taxProvisionCents - before7.revenue.totals.taxProvisionCents === Number(rJul.entry.tax_provision_cents),
      { before: before7.revenue.totals, after: after7.revenue.totals });
    check("e a nota dela entra na fila do mês",
      after7.nfse.total - before7.nfse.total === 1, { before: before7.nfse, after: after7.nfse });

    // Cadeia do invoice.paid (StripeWebhookService) ──────────────────────────
    const S = require("../src/services/StripeWebhookService");
    const services = {
      CommunityMembershipService: require("../src/services/CommunityMembershipService"),
      VaquinhaService: require("../src/services/VaquinhaService"),
      AtendimentoIaService: require("../src/services/AtendimentoIaService"),
      CommunityListingService: require("../src/services/CommunityListingService"),
      VerificationService: require("../src/services/VerificationService"),
      BankAccessService: require("../src/services/BankAccessService"),
      PlanService: require("../src/services/PlanService"),
    };
    const ProfileSubscriptionStorage = require("../src/storages/ProfileSubscriptionStorage");
    const ignored = async () => ({ ignored: true });
    const answers = {};
    const stub = (svc, method, key) => { services[svc][method] = async () => answers[key] || { ignored: true }; };
    stub("CommunityMembershipService", "handleInvoicePaid", "membership");
    services.VaquinhaService.handleSponsorshipInvoicePaid = ignored;
    stub("AtendimentoIaService", "handleInvoicePaid", "ia");
    stub("AtendimentoIaService", "handleInvoicePaidByMetadata", "iaMeta");
    stub("CommunityListingService", "handleInvoicePaid", "listing");
    stub("VerificationService", "handleInvoicePaid", "verified");
    stub("BankAccessService", "handleInvoicePaid", "bank");
    services.PlanService.handleInvoicePaid = ignored;
    services.PlanService.handleInvoicePaidByMetadata = ignored;
    ProfileSubscriptionStorage.findBySubscriptionId = async () => null;

    const realRenewal = Hook.recordOwnRevenueRenewal;
    const calls = [];
    let failNext = false;
    Hook.recordOwnRevenueRenewal = async (invoice, opts) => {
      calls.push(opts.flowType);
      if (failNext) { failNext = false; throw new Error("livro fora do ar"); }
      return realRenewal(invoice, { ...opts, client, feeLookup: fee });
    };
    const fire = (invoice) => S.dispatchEvent({ id: "evt-" + invoice.id, type: "invoice.paid", data: { object: invoice } });
    const countSrc = async (id) => (await client.query("SELECT count(*)::int n FROM tb_fin_ledger WHERE source_id = $1", ["invoice:" + id])).rows[0].n;

    answers.verified = { handled: true };
    await fire(inv({ id: tag + "-c1", payment_intent: tag + "-c1" }));
    check("cadeia: selo renovado pelo dono → SALE verified_badge", calls[calls.length - 1] === "verified_badge" && (await countSrc(tag + "-c1")) === 1, calls);

    answers.verified = { handled: true, duplicate: true };
    await fire(inv({ id: tag + "-c1", payment_intent: tag + "-c1" }));
    check("cadeia: reenvio (dono diz duplicate) não duplica a linha", (await countSrc(tag + "-c1")) === 1);

    answers.verified = { handled: false, reason: "invoice_sem_id" };
    const before = calls.length;
    await fire(inv({ id: tag + "-c2", payment_intent: tag + "-c2" }));
    check("cadeia: fatura que o dono recusou não entra no livro", calls.length === before && (await countSrc(tag + "-c2")) === 0);
    answers.verified = null;

    answers.bank = { handled: true };
    await fire(inv({ id: tag + "-c3", payment_intent: tag + "-c3", metadata: { type: "bank_access", user_id: String(buyer) } }));
    check("cadeia: bancos conectados → SALE bank_access", calls[calls.length - 1] === "bank_access" && (await countSrc(tag + "-c3")) === 1, calls);
    answers.bank = null;

    answers.listing = { handled: true };
    await fire(inv({ id: tag + "-c4", payment_intent: tag + "-c4", metadata: { type: "condo_listing_slot", user_id: String(buyer) } }));
    check("cadeia: vaga da vitrine → SALE condo_listing_slot", calls[calls.length - 1] === "condo_listing_slot" && (await countSrc(tag + "-c4")) === 1, calls);
    answers.listing = null;

    answers.ia = { ok: true };
    await fire(inv({ id: tag + "-c5", payment_intent: tag + "-c5", metadata: { type: "atendimento_ia", id_sub: "7", id_user: String(buyer) } }));
    check("cadeia: Atendimento IA → SALE atendimento_ia", calls[calls.length - 1] === "atendimento_ia" && (await countSrc(tag + "-c5")) === 1, calls);
    answers.ia = null;

    answers.iaMeta = { ok: true };
    await fire(inv({ id: tag + "-c6", payment_intent: tag + "-c6", metadata: { type: "atendimento_ia", id_sub: "7", id_user: String(buyer) } }));
    check("cadeia: IA pela metadata (fatura antes do completed) também grava", (await countSrc(tag + "-c6")) === 1);

    failNext = true;
    let threw = null;
    try { await fire(inv({ id: tag + "-c7", payment_intent: tag + "-c7", metadata: { type: "atendimento_ia", id_sub: "7", id_user: String(buyer) } })); }
    catch (err) { threw = err; }
    check("cadeia: falha do livro no caminho por metadata sobe (evento fica failed e reenvia)",
      threw && /livro fora do ar/.test(threw.message), threw && threw.message);
    answers.iaMeta = null;

    const bc = calls.length;
    await fire(inv({ id: tag + "-c8", payment_intent: tag + "-c8", metadata: { type: "vaquinha_sponsorship" } }));
    check("cadeia: fatura que ninguém reconhece não chama o livro", calls.length === bc && (await countSrc(tag + "-c8")) === 0);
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
