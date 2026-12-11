// test/affiliate-fiscal.e2e.js
//
// B8 (Projeto B) contra o Postgres local: afiliados pela regra fiscal (master §12).
// Chave `afiliados_regra_fiscal` desligada = pagamento como antes (lote 'legacy');
// ligada = R$ só para CNPJ com NFS-e do afiliado, sem CNPJ recebe em Gold (1 Gold =
// R$ 1, para cima, uma vez por lote). Rotas /admin/affiliate (pay-now, pay-gold,
// payouts + status) com a trava de papel de verdade, o bloco `fiscal` em
// /me/affiliate e a linha de afiliados no fechamento do mês (B7).
//
// ⚠️ SEM COMMIT: mesmo arnês do nfse-queue.e2e.js — tudo em ROLLBACK.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const express = require("express");
const pool = require("../src/databases");

const MIG744 = fs.readFileSync(path.join(__dirname, "../src/databases/migrations/744_affiliate_fiscal_payout.sql"), "utf8");

const dbUrl = process.env.DATABASE_URL || "";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL precisa apontar para o Postgres LOCAL.");
  process.exit(2);
}

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond === true) { pass++; console.log("  ok   " + label); }
  else { fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
}

const CNPJ = "11222333000181";
const CPF = "11144477735";

(async () => {
  const client = await pool.connect();
  const rawQuery = client.query.bind(client);
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);

  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  let sp = 0;
  const guarded = (sql, params) => serial(async () => {
    const name = `q${++sp}`;
    await rawQuery(`SAVEPOINT ${name}`);
    try {
      const r = await rawQuery(sql, params);
      await rawQuery(`RELEASE SAVEPOINT ${name}`);
      return r;
    } catch (err) {
      await rawQuery(`ROLLBACK TO SAVEPOINT ${name}`);
      throw err;
    }
  });

  let server;
  const FeatureFlagService = require("../src/services/FeatureFlagService");
  try {
    await rawQuery("BEGIN");
    // O fechamento do mês (B7) lê o livro: mesmo preparo do nfse-queue.e2e.js.
    const mig = (f) => fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8");
    const { rows: has } = await rawQuery("SELECT to_regclass('public.tb_fin_ledger') AS t");
    if (!has[0].t) await rawQuery(mig("740_payment_route_tax_ledger.sql"));
    const { rows: typ } = await rawQuery(
      "SELECT data_type FROM information_schema.columns WHERE table_name='tb_payment_route' AND column_name='updated_by'");
    if (typ[0].data_type !== "uuid") await rawQuery(mig("741_fin_ledger_user_uuid.sql"));
    const { rows: c188 } = await rawQuery("SELECT 1 FROM information_schema.columns WHERE table_name='tb_user' AND column_name='cpf'");
    if (!c188.length) await rawQuery(mig("188_user_cpf.sql"));
    await rawQuery("ALTER TABLE tb_user ADD COLUMN IF NOT EXISTS nome VARCHAR(160)");
    const { rows: c743 } = await rawQuery(
      "SELECT 1 FROM information_schema.columns WHERE table_name='tb_fin_nfse_queue' AND column_name='taker_doc'");
    if (!c743.length) await rawQuery(mig("743_fin_nfse_queue_taker.sql"));
    // A 744 duas vezes: tem que ser idempotente.
    await rawQuery(MIG744);
    await rawQuery(MIG744);
    console.log("  (mig 744 aplicada 2x dentro da transação)");
    await require("./helpers/finHabituality").habitualityTables(rawQuery); // B9: o fechamento lê a habitualidade
    const { rows: fl } = await rawQuery("SELECT is_enabled FROM tb_feature_flag WHERE flag_key = 'afiliados_regra_fiscal'");
    check("chave nasce DESLIGADA", fl[0] && fl[0].is_enabled === false, fl);

    // B11: a fila de NFS-e e as categorias usam as colunas da 747 (idempotente).
    await rawQuery(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/747_fin_nfse_emission.sql"), "utf8"));
    pool.query = guarded;
    pool.connect = async () => {
      let n = 0;
      return {
        query: (sql, params) => {
          const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
          if (s === "BEGIN") return serial(() => rawQuery(`SAVEPOINT tx${++n}`));
          if (s === "COMMIT") return serial(() => rawQuery(`RELEASE SAVEPOINT tx${n}`));
          if (s === "ROLLBACK") return serial(() => rawQuery(`ROLLBACK TO SAVEPOINT tx${n}`));
          return guarded(sql, params);
        },
        release: () => {},
      };
    };
    const setFlag = async (on) => {
      await rawQuery("UPDATE tb_feature_flag SET is_enabled = $1 WHERE flag_key = 'afiliados_regra_fiscal'", [on]);
      FeatureFlagService.invalidate();
    };

    const { rows: adm } = await rawQuery(
      `SELECT ur.id_user FROM tb_user_role ur JOIN tb_role r ON r.id_role = ur.id_role
        WHERE r.desc_role = 'Administrator' AND ur.is_active AND r.is_active LIMIT 1`);
    if (!adm.length) throw new Error("nenhum Administrator no banco local");
    const adminId = adm[0].id_user;
    const { rows: users } = await rawQuery(
      `SELECT id_user FROM tb_user u WHERE id_user <> $1
          AND NOT EXISTS (SELECT 1 FROM tb_affiliate a WHERE a.id_user = u.id_user) LIMIT 2`, [adminId]);
    if (users.length < 2) throw new Error("precisa de 2 usuários sem afiliado no banco local");
    const [uPf, uPj] = users.map((u) => u.id_user);

    const { signSession } = require("../src/utils/sessionToken");
    const adminTok = signSession({ id_user: adminId, email: "admin@freelandoo.test" });
    const pfTok = signSession({ id_user: uPf, email: "pf@freelandoo.test" });
    const commonTok = signSession({ id_user: crypto.randomUUID(), email: "comum@freelandoo.test" });

    // Afiliados: um PF (CPF) e um MEI (CNPJ válido).
    const mkAff = async (id_user, tax_id) => (await rawQuery(
      `INSERT INTO tb_affiliate (id_user, status, pix_key, pix_key_type, legal_name, tax_id)
       VALUES ($1, 'ACTIVE', $2, 'cpf', 'Teste B8', $2) RETURNING *`, [id_user, tax_id])).rows[0];
    const affPf = await mkAff(uPf, CPF);
    const affPj = await mkAff(uPj, CNPJ);

    // Conversões aprovadas e elegíveis. Pedido/cupom são FK e o banco local não tem
    // pedidos: as 3 FKs caem só dentro desta transação (o ROLLBACK as devolve).
    for (const fk of ["id_order", "id_order_coupon", "id_coupon"]) {
      await rawQuery(`ALTER TABLE tb_affiliate_conversion DROP CONSTRAINT IF EXISTS tb_affiliate_conversion_${fk}_fkey`);
    }
    const mkConv = async (id_affiliate, cents) => (await rawQuery(
      `INSERT INTO tb_affiliate_conversion
         (id_affiliate, id_order, id_order_coupon, id_coupon, status, order_total_cents, discount_cents,
          commission_base_cents, commission_percent, commission_cents, rule_snapshot, eligible_at, approved_at)
       VALUES ($1, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'APPROVED', $2 * 4, 0,
               $2 * 4, 25, $2, '{}'::jsonb, NOW() - interval '40 days', NOW() - interval '30 days')
       RETURNING id_conversion`, [id_affiliate, cents])).rows[0].id_conversion;
    const pf1 = await mkConv(affPf.id_affiliate, 1000);
    const pf2 = await mkConv(affPf.id_affiliate, 1550);
    const pf3 = await mkConv(affPf.id_affiliate, 49);
    const pj1 = await mkConv(affPj.id_affiliate, 3000);
    const pj2 = await mkConv(affPj.id_affiliate, 2000);
    const pj3 = await mkConv(affPj.id_affiliate, 700);

    const app = express();
    app.use(express.json());
    app.use("/admin/affiliate", require("../src/routes/affiliateAdmin.routes"));
    app.use("/me/affiliate", require("../src/routes/affiliate.routes"));
    app.use((err, req, res, _next) => res.status(500).json({ error: "internal", message: err.message }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body, tok = adminTok) => {
      const res = await fetch(base + p, {
        method,
        headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      await serial(async () => {});
      return { status: res.status, body: json };
    };
    const batchOf = async (id) => (await rawQuery("SELECT * FROM tb_affiliate_payout_batch WHERE id_batch = $1", [id])).rows[0];
    const convStatus = async (id) => (await rawQuery("SELECT status FROM tb_affiliate_conversion WHERE id_conversion = $1", [id])).rows[0].status;
    const goldOf = async (u) => Number((await rawQuery("SELECT COALESCE(balance,0) AS b FROM polen_wallets WHERE user_id = $1", [u])).rows[0]?.b || 0);

    const Report = require("../src/services/finance/FiscalMonthReportService");
    const month = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }).slice(0, 7);
    const db = { query: guarded };
    const rep0 = (await Report.monthReport(db, month)).affiliates;

    // ── Trava de papel ────────────────────────────────────────────────────
    const deny = await call("POST", `/admin/affiliate/${affPf.id_affiliate}/pay-gold`, { conversion_ids: [pf1] }, commonTok);
    check("pay-gold sem papel de admin = 403", deny.status === 403, deny.status);

    // ── Chave DESLIGADA: como antes ───────────────────────────────────────
    await setFlag(false);
    const meOff = await call("GET", "/me/affiliate", undefined, pfTok);
    check("/me/affiliate desligada: fiscal.mode = pix_legacy", meOff.body?.fiscal?.mode === "pix_legacy" && meOff.body?.fiscal?.rule_on === false, meOff.body?.fiscal);
    const goldOff = await call("POST", `/admin/affiliate/${affPf.id_affiliate}/pay-gold`, { conversion_ids: [pf1] });
    check("pay-gold desligada = 403 FISCAL_RULE_OFF", goldOff.status === 403 && goldOff.body?.code === "FISCAL_RULE_OFF", goldOff);
    check("…e a conversão segue APPROVED", (await convStatus(pf1)) === "APPROVED");
    const legacy = await call("POST", `/admin/affiliate/${affPf.id_affiliate}/pay-now`, { conversion_ids: [pf3] });
    check("pay-now desligada paga PF em Pix (201)", legacy.status === 201, legacy);
    const bl = legacy.body && await batchOf(legacy.body.id_batch);
    check("lote legacy: fiscal_rule=legacy, pix, doc cpf, sem nota", bl && bl.fiscal_rule === "legacy" && bl.payout_method === "pix" && bl.payee_doc_kind === "cpf" && bl.nfse_number === null, bl);

    // ── Chave LIGADA ──────────────────────────────────────────────────────
    await setFlag(true);
    const conv = await call("GET", `/admin/affiliate/${affPf.id_affiliate}/conversions`);
    check("conversões do admin trazem fiscal.mode = gold para PF", conv.body?.fiscal?.mode === "gold" && conv.body?.fiscal?.doc_kind === "cpf", conv.body?.fiscal);
    const meOn = await call("GET", "/me/affiliate", undefined, pfTok);
    check("/me/affiliate ligada: PF recebe em gold", meOn.body?.fiscal?.mode === "gold" && meOn.body?.fiscal?.rule_on === true, meOn.body?.fiscal);

    const pfPix = await call("POST", `/admin/affiliate/${affPf.id_affiliate}/pay-now`, { conversion_ids: [pf1] });
    check("pay-now ligada: PF em R$ = 409 AFFILIATE_NEEDS_CNPJ", pfPix.status === 409 && pfPix.body?.code === "AFFILIATE_NEEDS_CNPJ", pfPix);
    const pfBatch = await call("POST", "/admin/affiliate/payouts", { id_affiliate: affPf.id_affiliate, period_end: "2026-12-10", conversion_ids: [pf1] });
    check("lote em R$ para PF também = 409", pfBatch.status === 409, pfBatch);
    check("…nada pago", (await convStatus(pf1)) === "APPROVED");

    const g0 = await goldOf(uPf);
    const gold = await call("POST", `/admin/affiliate/${affPf.id_affiliate}/pay-gold`, { conversion_ids: [pf1, pf2], notes: "b8" });
    check("pay-gold PF = 201", gold.status === 201, gold);
    const bg = gold.body && await batchOf(gold.body.id_batch);
    check("lote Gold: PAID, b8, gold, total 2550, gold_amount 26 (para cima)", bg && bg.status === "PAID" && bg.fiscal_rule === "b8" && bg.payout_method === "gold" && Number(bg.total_cents) === 2550 && bg.gold_amount === 26, bg);
    check("carteira Gold +26", (await goldOf(uPf)) - g0 === 26, { g0, g1: await goldOf(uPf) });
    const { rows: gtx } = await rawQuery("SELECT type, amount, source FROM polen_transactions WHERE source = 'affiliate_payout' AND source_id = $1", [String(bg.id_batch)]);
    check("1 linha earn_affiliate_commission no extrato Gold", gtx.length === 1 && gtx[0].type === "earn_affiliate_commission" && Number(gtx[0].amount) === 26, gtx);
    check("conversões Gold viram PAID", (await convStatus(pf1)) === "PAID" && (await convStatus(pf2)) === "PAID");
    const again = await call("POST", `/admin/affiliate/${affPf.id_affiliate}/pay-gold`, { conversion_ids: [pf1, pf2] });
    check("pagar de novo em Gold = 400 (nada elegível) e Gold não dobra", again.status === 400 && (await goldOf(uPf)) - g0 === 26, again);
    const F = require("../src/services/finance/AffiliateFiscalService");
    const dup = await F.creditGold(db, { id_user: uPf, id_batch: bg.id_batch, gold: 26, total_cents: 2550, id_affiliate: affPf.id_affiliate });
    check("creditGold é idempotente por lote", dup.duplicated === true && (await goldOf(uPf)) - g0 === 26, dup);

    // MEI/CNPJ: R$ só com a nota.
    const noNf = await call("POST", `/admin/affiliate/${affPj.id_affiliate}/pay-now`, { conversion_ids: [pj1] });
    check("pay-now CNPJ sem nota = 400 NFSE_REQUIRED", noNf.status === 400 && noNf.body?.code === "NFSE_REQUIRED", noNf);
    const fut = await call("POST", `/admin/affiliate/${affPj.id_affiliate}/pay-now`, { conversion_ids: [pj1], nfse_number: "9", nfse_issued_at: "2999-01-01" });
    check("nota com data no futuro = 400", fut.status === 400 && fut.body?.code === "NFSE_INVALID", fut);
    check("…pj1 segue APPROVED", (await convStatus(pj1)) === "APPROVED");
    const pjPaid = await call("POST", `/admin/affiliate/${affPj.id_affiliate}/pay-now`,
      { conversion_ids: [pj1], nfse_number: "2026/000123", nfse_issued_at: "2026-12-05", nfse_url: "https://www.nfse.gov.br/x" });
    check("pay-now CNPJ com nota = 201", pjPaid.status === 201, pjPaid);
    const bp = pjPaid.body && await batchOf(pjPaid.body.id_batch);
    check("lote Pix b8: cnpj, snapshot, nota gravada, PAID", bp && bp.fiscal_rule === "b8" && bp.payee_doc_kind === "cnpj" && bp.payee_tax_id_snapshot === CNPJ && bp.nfse_number === "2026/000123" && String(bp.nfse_issued_at).length > 0 && bp.status === "PAID", bp);

    // Lote em duas etapas (DRAFT → PAID com nota).
    const draft = await call("POST", "/admin/affiliate/payouts", { id_affiliate: affPj.id_affiliate, period_end: "2026-12-10", conversion_ids: [pj2] });
    check("lote CNPJ nasce DRAFT b8", draft.status === 201 && draft.body?.fiscal_rule === "b8" && draft.body?.status === "DRAFT", draft);
    const sent = await call("PATCH", `/admin/affiliate/payouts/${draft.body.id_batch}/status`, { status: "SENT" });
    check("SENT não pede nota", sent.status === 200, sent);
    const paidNo = await call("PATCH", `/admin/affiliate/payouts/${draft.body.id_batch}/status`, { status: "PAID" });
    check("PAID sem nota = 400", paidNo.status === 400 && paidNo.body?.code === "NFSE_REQUIRED", paidNo);
    check("…lote segue SENT", (await batchOf(draft.body.id_batch)).status === "SENT");
    const paidOk = await call("PATCH", `/admin/affiliate/payouts/${draft.body.id_batch}/status`, { status: "PAID", nfse_number: "55", nfse_issued_at: "2026-12-06" });
    check("PAID com nota = 200 e grava a nota", paidOk.status === 200 && (await batchOf(draft.body.id_batch)).nfse_number === "55", paidOk);
    check("pj2 PAID", (await convStatus(pj2)) === "PAID");

    // A trava do banco: lote b8 Pix PAGO sem nota não existe nem por SQL direto.
    let blocked = false;
    try {
      await guarded(
        `INSERT INTO tb_affiliate_payout_batch (id_affiliate, period_end, total_cents, status, fiscal_rule, payout_method, payee_doc_kind)
         VALUES ($1, '2026-12-10', 100, 'PAID', 'b8', 'pix', 'cpf')`, [affPf.id_affiliate]);
    } catch (e) { blocked = /tb_affiliate_payout_batch_b8_chk/.test(e.message); }
    check("CHECK b8 recusa Pix PAGO sem CNPJ/nota", blocked);
    let blockedGold = false;
    try {
      await guarded(
        `INSERT INTO tb_affiliate_payout_batch (id_affiliate, period_end, total_cents, status, fiscal_rule, payout_method)
         VALUES ($1, '2026-12-10', 100, 'PAID', 'b8', 'gold')`, [affPf.id_affiliate]);
    } catch (e) { blockedGold = /tb_affiliate_payout_batch_b8_chk/.test(e.message); }
    check("CHECK b8 recusa Gold sem valor", blockedGold);

    // Fechamento do mês (B7): linha de afiliados.
    const rep1 = (await Report.monthReport(db, month)).affiliates;
    check("fechamento: Pix com nota +5000 em 2 lotes", rep1.available && rep1.pixWithNfseCents - rep0.pixWithNfseCents === 5000 && rep1.pixWithNfseBatches - rep0.pixWithNfseBatches === 2, { rep0, rep1 });
    check("fechamento: Pix fora da regra +49", rep1.pixLegacyCents - rep0.pixLegacyCents === 49, { rep0, rep1 });
    check("fechamento: Gold +26 (R$ 25,50)", rep1.goldAmount - rep0.goldAmount === 26 && rep1.goldCommissionCents - rep0.goldCommissionCents === 2550, { rep0, rep1 });
    const rows = Report.summaryRows(await Report.monthReport(db, month));
    check("resumo do ZIP tem a seção Afiliados", rows.filter((r) => r[0] === "Afiliados (despesa)").length === 3);

    // Desligar de novo volta ao comportamento antigo para o que falta.
    await setFlag(false);
    const back = await call("POST", `/admin/affiliate/${affPj.id_affiliate}/pay-now`, { conversion_ids: [pj3] });
    const bb = back.body && await batchOf(back.body.id_batch);
    check("desligada de novo: CNPJ paga sem nota, lote legacy", back.status === 201 && bb.fiscal_rule === "legacy" && bb.nfse_number === null, back);
  } catch (err) {
    fail++;
    console.error("  ERRO", err);
  } finally {
    if (server) server.close();
    await rawQuery("ROLLBACK").catch(() => {});
    FeatureFlagService.invalidate();
    pool.query = origQuery;
    pool.connect = origConnect;
    client.release();
    await pool.end().catch(() => {});
  }
  console.log(`\naffiliate-fiscal: ${pass} ok, ${fail} falha(s)`);
  process.exit(fail ? 1 : 0);
})();
