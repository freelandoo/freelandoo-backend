// test/fin-ledger.e2e.js
//
// Mig 740 contra Postgres de verdade: rotas semeadas, perfil tributário,
// livro imutável (trigger), idempotência do record e alíquota resolvida pelo
// RBT12/Fator R do tb_tax_month.
//
// ⚠️ SEM COMMIT: tudo roda numa transação que termina em ROLLBACK. Se a mig 740
// ainda não rodou no banco apontado, a suíte aplica o SQL dela DENTRO da
// transação (prova também que a migration aplica) e desfaz no fim.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const pool = require("../src/databases");
const { record, reverse } = require("../src/services/finance/LedgerService");
const { resolveRate } = require("../src/services/tax/TaxEngine");
const { routeFor, listRoutes } = require("../src/services/payments/PaymentRouter");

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

(async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: has } = await client.query("SELECT to_regclass('public.tb_fin_ledger') AS t");
    if (!has[0].t) {
      const sql = fs.readFileSync(path.join(__dirname, "../src/databases/migrations/740_payment_route_tax_ledger.sql"), "utf8");
      await client.query(sql);
      console.log("  (mig 740 aplicada dentro da transação)");
    }
    const { rows: typ } = await client.query(
      "SELECT data_type FROM information_schema.columns WHERE table_name='tb_fin_ledger' AND column_name='buyer_user_id'");
    if (typ[0].data_type !== "uuid") {
      const sql = fs.readFileSync(path.join(__dirname, "../src/databases/migrations/741_fin_ledger_user_uuid.sql"), "utf8");
      await client.query(sql);
      console.log("  (mig 741 aplicada dentro da transação)");
    }

    // Rotas ─────────────────────────────────────────────────────────────────
    const routes = await listRoutes(client);
    check("26 rotas semeadas (25 fluxos + mm_char_sale)", routes.length === 26, routes.length);
    const mm = await routeFor("mm_char_sale", { client });
    check("mm_char_sale: asaas_escrow, 0%, R$10–R$2.000, 8 dias, INCLUSIVE",
      mm.rail === "asaas_escrow" && mm.feePercent === 0 && mm.minCents === 1000 && mm.maxCents === 200000 && mm.releaseDays === 8 && mm.pricingMode === "INCLUSIVE", mm);
    const gold = await routeFor("polen_purchase", { client });
    check("polen_purchase no trilho mp, categoria DIGITAL_LICENSE", gold.rail === "mp" && gold.revenueStream === "DIGITAL_LICENSE", gold);
    const del = await routeFor("community_delivery", { client });
    check("delivery segue no holdback antigo com 3%", del.rail === "legacy_mp_holdback" && del.feePercent === 3, del);
    let unknownErr = null;
    try { await routeFor("nao_existe", { client }); } catch (e) { unknownErr = e; }
    check("fluxo sem rota → UNKNOWN_FLOW", unknownErr?.code === "UNKNOWN_FLOW");
    const { rows: own } = await client.query("SELECT count(*)::int n FROM tb_payment_route WHERE rail='mp'");
    check("14 fluxos de receita própria no mp", own[0].n === 14, own[0].n);
    const { rows: acct } = await client.query("SELECT count(*)::int n FROM tb_tax_stream WHERE needs_accountant");
    check("todas as categorias marcadas para o contador", acct[0].n >= 8, acct[0].n);

    // Perfil ────────────────────────────────────────────────────────────────
    await expectError(client, "perfil com vigência sobreposta é recusado",
      "INSERT INTO tb_tax_profile (regime, valid_from) VALUES ('SIMPLES_NACIONAL', '2026-06-01')", [], /ex_tax_profile_no_overlap|conflicting key/);

    // Alíquota ─────────────────────────────────────────────────────────────
    // Isola o RBT12 do que já houver no banco: declara os 12 meses.
    const months = [];
    for (let m = 1; m <= 11; m++) months.push(`2026${String(m).padStart(2, "0")}`);
    months.unshift("202512");
    await client.query(
      `INSERT INTO tb_tax_month (ym, payroll_cents, revenue_cents_declared)
       SELECT unnest($1::text[]), 560000, 2000000
       ON CONFLICT (ym) DO UPDATE SET payroll_cents = EXCLUDED.payroll_cents, revenue_cents_declared = EXCLUDED.revenue_cents_declared`,
      [months]
    );
    // RBT12 = 12 × R$20 mil = R$240 mil; folha 12 × R$5.600 = R$67.200 (28%) → III, efetiva 7,3%
    const r1 = await resolveRate(client, { date: new Date("2026-12-10T15:00:00Z"), revenueStream: "DIGITAL_LICENSE" });
    check("RBT12 lido do tb_tax_month", r1.rbt12Cents === 24000000 && r1.payroll12Cents === 6720000, r1);
    check("Fator R 28% → Anexo III, efetiva 7,3%", r1.anexoApplied === "III" && r1.rate === 0.073, r1);
    await client.query("UPDATE tb_tax_month SET payroll_cents = 100000");
    const r2 = await resolveRate(client, { date: new Date("2026-12-10T15:00:00Z"), revenueStream: "DIGITAL_LICENSE" });
    check("folha baixa → Anexo V", r2.anexoApplied === "V", r2);
    const r3 = await resolveRate(client, { date: new Date("2026-12-10T15:00:00Z"), revenueStream: "ADS" });
    check("ADS (Anexo III fixo) ignora o Fator R", r3.anexoApplied === "III", r3);
    let noProfile = null;
    try { await resolveRate(client, { date: new Date("2025-06-01T12:00:00Z"), revenueStream: "ADS" }); } catch (e) { noProfile = e; }
    check("data antes do 1º perfil → NO_TAX_PROFILE", noProfile?.code === "NO_TAX_PROFILE", noProfile?.message);

    // Livro ────────────────────────────────────────────────────────────────
    const src = `e2e-${Date.now()}`;
    const sale = {
      entryKind: "SALE", flowType: "ads_impulso", sourceId: src, rail: "mp", revenueStream: "ADS",
      occurredAt: new Date("2026-12-10T15:00:00Z"), grossCents: 10000, gatewayFeeCents: null,
      buyerUserId: "6f1d2c3b-0000-4000-8000-000000000042",
    };
    const a = await record(client, sale);
    check("record grava a venda", a.created === true && Number(a.entry.gross_amount_cents) === 10000);
    check("alíquota gravada na linha", Number(a.entry.tax_rate_applied) === r3.rate && Number(a.entry.tax_provision_cents) === Math.round(10000 * r3.rate), a.entry);
    check("comprador gravado como UUID", a.entry.buyer_user_id === "6f1d2c3b-0000-4000-8000-000000000042", a.entry.buyer_user_id);
    check("tarifa não apurada → líquido NULL", a.entry.gateway_fee_cents === null && a.entry.platform_net_revenue_cents === null);
    const b = await record(client, sale);
    check("record repetido não duplica", b.created === false && b.entry.id_ledger === a.entry.id_ledger);
    const { rows: cnt } = await client.query("SELECT count(*)::int n FROM tb_fin_ledger WHERE source_id = $1", [src]);
    check("uma linha só no banco", cnt[0].n === 1, cnt[0].n);

    const rev = await reverse(client, { flowType: "ads_impulso", sourceId: src, entryKind: "ADS_REFUND", refundCents: 6000 });
    check("reembolso grava ADS_REFUND negativo com a mesma alíquota",
      Number(rev.entry.gross_amount_cents) === -6000 && Number(rev.entry.tax_rate_applied) === Number(a.entry.tax_rate_applied)
      && Number(rev.entry.reverses_id_ledger) === Number(a.entry.id_ledger), rev.entry);

    // Imutabilidade ────────────────────────────────────────────────────────
    await expectError(client, "UPDATE no livro é recusado pela trigger",
      "UPDATE tb_fin_ledger SET gross_amount_cents = 1 WHERE id_ledger = $1", [a.entry.id_ledger], /imutável/);
    await expectError(client, "DELETE no livro é recusado pela trigger",
      "DELETE FROM tb_fin_ledger WHERE id_ledger = $1", [a.entry.id_ledger], /imutável/);
    await expectError(client, "TRUNCATE no livro é recusado pela trigger",
      "TRUNCATE tb_fin_ledger CASCADE", [], /imutável/);
    await expectError(client, "venda com valor negativo é recusada pelo CHECK",
      `INSERT INTO tb_fin_ledger (entry_kind, flow_type, source_id, rail, revenue_stream, occurred_at, gross_amount_cents,
         platform_gross_revenue_cents, tax_rate_applied, tax_provision_cents) VALUES ('SALE','x','neg','mp','ADS',now(),-1,-1,0,0)`, [], /chk_fin_ledger_sign/);
    await expectError(client, "base ≠ bruto − terceiro é recusada pelo CHECK",
      `INSERT INTO tb_fin_ledger (entry_kind, flow_type, source_id, rail, revenue_stream, occurred_at, gross_amount_cents,
         third_party_amount_cents, platform_gross_revenue_cents, tax_rate_applied, tax_provision_cents)
       VALUES ('SALE','x','split','mp','ADS',now(),1000,900,1000,0,0)`, [], /chk_fin_ledger_split/);

    // Fila de NFS-e: status muda (a linha do livro não).
    const { rows: q } = await client.query("INSERT INTO tb_fin_nfse_queue (id_ledger) VALUES ($1) RETURNING id_nfse", [a.entry.id_ledger]);
    await client.query("UPDATE tb_fin_nfse_queue SET status = 'EXPORTED', exported_at = now() WHERE id_nfse = $1", [q[0].id_nfse]);
    check("fila de NFS-e aceita troca de status", true);
    await expectError(client, "uma nota por linha do livro",
      "INSERT INTO tb_fin_nfse_queue (id_ledger) VALUES ($1)", [a.entry.id_ledger], /duplicate key|unique/i);
  } catch (err) {
    fail++;
    console.error("  FAIL exceção:", err.message);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
    console.log(`\n${pass} ok, ${fail} falhas`);
    process.exit(fail ? 1 : 0);
  }
})();
