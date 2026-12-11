// test/fiscal-month.e2e.js
//
// Painel fiscal mensal (Projeto B, B7 — master §10) contra o Postgres local:
// livro semeado num mês sem dado real (2031-03), meses declarados no
// tb_tax_month e DAS lançado no painel de contabilidade. Confere receita por
// categoria/anexo/item, imposto reservado × DAS pago, terceiros pelo split sem
// contar a custódia duas vezes, tarifas, devoluções, RBT12, Fator R e distância
// para 28%, teto (alerta a 80%), fila de notas e o ZIP para o contador.
//
// ⚠️ SEM COMMIT: mesmo arnês do nfse-queue.e2e.js — tudo em ROLLBACK.
// ⚠️ SEM COMMIT: mesmo arnês do fiscal-admin.e2e.js — tudo em ROLLBACK.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const zlib = require("zlib");
const express = require("express");
const pool = require("../src/databases");
const { record, reverse } = require("../src/services/finance/LedgerService");

const MIG743 = fs.readFileSync(path.join(__dirname, "../src/databases/migrations/743_fin_nfse_queue_taker.sql"), "utf8");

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

(async () => {
  const client = await pool.connect();
  const rawQuery = client.query.bind(client);
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);

  // Fila única: as consultas do app nunca se intercalam no cliente da transação.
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
  try {
    await rawQuery("BEGIN");
    const { rows: has } = await rawQuery("SELECT to_regclass('public.tb_fin_ledger') AS t");
    if (!has[0].t) {
      await rawQuery(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/740_payment_route_tax_ledger.sql"), "utf8"));
      console.log("  (mig 740 aplicada dentro da transação)");
    }
    const { rows: typ } = await rawQuery(
      "SELECT data_type FROM information_schema.columns WHERE table_name='tb_payment_route' AND column_name='updated_by'");
    if (typ[0].data_type !== "uuid") {
      await rawQuery(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/741_fin_ledger_user_uuid.sql"), "utf8"));
      console.log("  (mig 741 aplicada dentro da transação)");
    }
    const { rows: c188 } = await rawQuery("SELECT 1 FROM information_schema.columns WHERE table_name='tb_user' AND column_name='cpf'");
    if (!c188.length) {
      await rawQuery(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/188_user_cpf.sql"), "utf8"));
      console.log("  (mig 188 aplicada dentro da transação)");
    }
    // Banco local é um esboço do tb_user; em produção `nome` vem do schema base.
    await rawQuery("ALTER TABLE tb_user ADD COLUMN IF NOT EXISTS nome VARCHAR(160)");
    const { rows: c743 } = await rawQuery(
      "SELECT 1 FROM information_schema.columns WHERE table_name='tb_fin_nfse_queue' AND column_name='taker_doc'");
    if (!c743.length) {
      await rawQuery(MIG743);
      console.log("  (mig 743 aplicada dentro da transação)");
    }
    await require("./helpers/finHabituality").habitualityTables(rawQuery); // B9: o fechamento lê a habitualidade

    // Desvio do pool do app para a transação.
    // B11: a fila de NFS-e e as categorias usam as colunas da 747 (idempotente).
    await rawQuery(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/747_fin_nfse_emission.sql"), "utf8"));
    pool.query = guarded;
    pool.connect = async () => {
      let n = 0;
      return {
        query: (sql, params) => {
          const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
          // Fora do SAVEPOINT por consulta: soltar o qN soltaria o txN junto.
          if (s === "BEGIN") return serial(() => rawQuery(`SAVEPOINT tx${++n}`));
          if (s === "COMMIT") return serial(() => rawQuery(`RELEASE SAVEPOINT tx${n}`));
          if (s === "ROLLBACK") return serial(() => rawQuery(`ROLLBACK TO SAVEPOINT tx${n}`));
          return guarded(sql, params);
        },
        release: () => {},
      };
    };

    // Administrador = um usuário com o papel ativo; comum = UUID sem papel.
    const { rows: adm } = await rawQuery(
      `SELECT ur.id_user FROM tb_user_role ur JOIN tb_role r ON r.id_role = ur.id_role
        WHERE r.desc_role = 'Administrator' AND ur.is_active AND r.is_active LIMIT 1`);
    if (!adm.length) throw new Error("nenhum Administrator no banco local");
    const adminId = adm[0].id_user;
    const { signSession } = require("../src/utils/sessionToken");
    const adminTok = signSession({ id_user: adminId, email: "admin@freelandoo.test" });
    const userTok = signSession({ id_user: crypto.randomUUID(), email: "comum@freelandoo.test" });

    const app = express();
    app.use(express.json());
    app.use("/admin/fiscal", require("../src/routes/fiscalAdmin.routes"));
    app.use((err, req, res, _next) => res.status(500).json({ error: "internal", message: err.message }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}/admin/fiscal`;
    const call = async (method, p, body, tok = adminTok) => {
      const res = await fetch(base + p, {
        method,
        headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      await serial(async () => {}); // espera a trilha de auditoria (res.finish)
      return { status: res.status, body: json };
    };

    const db = { query: guarded };
    // Comprador com CPF no cadastro (CPF de teste, troca só dentro da transação).
    const { rows: buyers } = await rawQuery("SELECT id_user FROM tb_user WHERE cpf IS NULL LIMIT 2");
    const buyer = buyers[0].id_user;
    const buyerNoDoc = buyers[1].id_user;
    await rawQuery("UPDATE tb_user SET cpf = '00000000191', nome = 'Comprador Teste' WHERE id_user = $1", [buyer]);
    void buyerNoDoc;
    const at = new Date("2031-03-10T15:00:00Z");
    const sale = (o) => ({ entryKind: "SALE", rail: "mp", occurredAt: at, gatewayFeeCents: null, thirdPartyCents: 0, ...o });
    const tag = crypto.randomUUID().slice(0, 8);

    // ── Meses declarados: 2030-03..2030-12 com R$10 mil; 2031-01 e 02 com R$2 milhões.
    //    Folha R$2 mil por mês. RBT12 de 2031-03 = 10×1.000.000 + 2×200.000.000 = 410.000.000.
    for (let k = 0; k < 12; k++) {
      const y = k < 10 ? 2030 : 2031;
      const m = k < 10 ? k + 3 : k - 9;
      const ym = `${y}${String(m).padStart(2, "0")}`;
      const declared = k < 10 ? 1000000 : 200000000;
      await rawQuery(
        `INSERT INTO tb_tax_month (ym, payroll_cents, revenue_cents_declared) VALUES ($1, 200000, $2)
         ON CONFLICT (ym) DO UPDATE SET payroll_cents = EXCLUDED.payroll_cents, revenue_cents_declared = EXCLUDED.revenue_cents_declared`,
        [ym, declared]);
    }

    // ── Livro de 2031-03.
    const gold = await record(db, sale({ flowType: "polen_purchase", sourceId: `b7-gold-${tag}`, revenueStream: "DIGITAL_LICENSE", grossCents: 10000, gatewayFeeCents: 300, gatewayFeePayer: "platform", buyerUserId: buyer }));
    await record(db, sale({ flowType: "premium", sourceId: `b7-prem-${tag}`, revenueStream: "SUBSCRIPTION", grossCents: 5000, buyerUserId: buyer, takerDoc: "111.444.777-35", takerName: "Pagador MP" }));
    const ads = await record(db, sale({ flowType: "ads_wallet_topup", sourceId: `b7-ads-${tag}`, revenueStream: "ADS", grossCents: 10000, gatewayFeeCents: 100, gatewayFeePayer: "platform", buyerUserId: buyer }));
    await record(db, sale({ flowType: "mm_char_sale", sourceId: `b7-mm-${tag}`, rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", grossCents: 20000, thirdPartyCents: 20000, buyerUserId: buyer }));
    // Liberação da MESMA venda: não pode somar de novo nos terceiros.
    await record(db, { entryKind: "ESCROW_RELEASE", flowType: "mm_char_sale", sourceId: `b7-mm-${tag}`, rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", occurredAt: at, grossCents: 20000, thirdPartyCents: 20000 });
    // Liberação sem SALE no livro: entra nos terceiros.
    await record(db, { entryKind: "ESCROW_RELEASE", flowType: "mm_char_sale", sourceId: `b7-mm2-${tag}`, rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", occurredAt: at, grossCents: 8000, thirdPartyCents: 8000 });
    await record(db, sale({ flowType: "delivery", sourceId: `b7-del-${tag}`, rail: "legacy_mp_holdback", revenueStream: "DELIVERY_FEE", grossCents: 10000, thirdPartyCents: 9700, gatewayFeeCents: 50, gatewayFeePayer: "seller", sellerDoc: "11222333000181" }));
    await reverse(db, { flowType: "polen_purchase", sourceId: `b7-gold-${tag}`, refundCents: 4000, refundSourceId: `b7-gold-${tag}-r1`, occurredAt: at });
    await reverse(db, { flowType: "ads_wallet_topup", sourceId: `b7-ads-${tag}`, entryKind: "ADS_REFUND", refundCents: 6000, refundSourceId: `b7-ads-${tag}-r1`, occurredAt: at });
    // Fora do mês (abril): não entra.
    await record(db, sale({ flowType: "xp_boost", sourceId: `b7-abr-${tag}`, revenueStream: "DIGITAL_LICENSE", grossCents: 77700, occurredAt: new Date("2031-04-01T03:30:00Z") }));

    const { rows: tx } = await rawQuery(
      `SELECT COALESCE(SUM(tax_provision_cents),0)::bigint AS t FROM tb_fin_ledger
        WHERE occurred_at >= '2031-03-01T00:00:00-03:00' AND occurred_at < '2031-04-01T00:00:00-03:00'
          AND entry_kind IN ('SALE','REFUND','CHARGEBACK','ADS_REFUND')`);
    const provision = Number(tx[0].t);
    check("imposto do mês semeado é positivo", provision > 0, provision);
    const goldRate = Number(gold.entry.tax_rate_applied);

    // ── Painel de contabilidade: empresa + DAS pago.
    const { rows: before } = await rawQuery("SELECT COUNT(*)::int AS n FROM tb_acct_company WHERE deleted_at IS NULL AND regime = 'simples'");
    const { rows: ca } = await rawQuery("INSERT INTO tb_acct_company (name, regime, simples_anexo) VALUES ('Freelandoo Teste B7', 'simples', 'III_V') RETURNING id_company");
    const companyA = ca[0].id_company;
    const dasPaid = provision + 1234;
    await rawQuery(
      `INSERT INTO tb_acct_obligation (id_company, kind, name, competence, due_date, status, paid_at, amount_cents, paid_amount_cents)
       VALUES ($1,'payment','DAS (PGDAS-D)','2031-03-01','2031-04-20','paid','2031-04-18', $2, $2),
              ($1,'payment','DAS (PGDAS-D)','2031-03-01','2031-04-20','canceled', NULL, 999999, NULL),
              ($1,'declaration','DASN-SIMEI','2031-03-01','2032-05-31','filed', NULL, 555, 555),
              ($1,'payment','DAS (PGDAS-D)','2031-02-01','2031-03-20','paid','2031-03-20', 777, 777)`,
      [companyA, dasPaid]);

    // ── Trava de papel.
    check("conta comum → 403", (await call("GET", "/mensal?month=2031-03", undefined, userTok)).status === 403);
    check("sem login → 401", (await call("GET", "/mensal?month=2031-03", undefined, null)).status === 401);
    check("mês inválido → 400", (await call("GET", "/mensal?month=2031-13")).status === 400);
    check("empresa inválida → 400", (await call("GET", "/mensal?month=2031-03&company=abc")).status === 400);
    check("empresa inexistente → 404", (await call("GET", `/mensal?month=2031-03&company=${crypto.randomUUID()}`)).status === 404);

    const r = await call("GET", `/mensal?month=2031-03&company=${companyA}`);
    check("painel responde 200", r.status === 200, r.body);
    const rep = r.body;
    const T = rep.revenue.totals;
    // Base: gold 10000 + premium 5000 + ads 10000 + mm 0 + delivery 300 = 25300; devoluções −4000 −6000.
    check("vendas: base 25.300 e bruto 55.000", T.saleBaseCents === 25300 && T.saleGrossCents === 55000, T);
    check("devoluções −10.000 e líquido 15.300", T.returnsBaseCents === -10000 && T.netBaseCents === 15300, T);
    check("abril fora do mês", !rep.revenue.byStream.some((s) => s.netBaseCents >= 77700));
    const dl = rep.revenue.byStream.find((s) => s.revenueStream === "DIGITAL_LICENSE");
    check("categoria DIGITAL_LICENSE: 10.000 − 4.000", dl && dl.saleBaseCents === 10000 && dl.returnsBaseCents === -4000 && dl.netBaseCents === 6000 && !!dl.lc116Item, dl);
    const adsS = rep.revenue.byStream.find((s) => s.revenueStream === "ADS");
    check("categoria ADS: 10.000 − 6.000", adsS && adsS.netBaseCents === 4000, adsS);
    check("por anexo soma o líquido", rep.revenue.byAnexo.reduce((a, x) => a + x.netBaseCents, 0) === 15300, rep.revenue.byAnexo);
    check("por item LC 116 soma o líquido", rep.revenue.byLc116.reduce((a, x) => a + x.netBaseCents, 0) === 15300, rep.revenue.byLc116);
    check("imposto reservado = soma do livro", T.taxProvisionCents === provision, { T, provision });
    check("estorno usa a alíquota da venda", Math.abs(dl.taxProvisionCents - (Math.round(10000 * goldRate) - Math.round(4000 * goldRate))) <= 1, { dl, goldRate });

    const D = rep.tax;
    check("DAS: empresa escolhida", D.available && D.company.idCompany === companyA, D);
    check("DAS: só o pago da competência (sem cancelado, DASN e fevereiro)", D.paidCents === dasPaid && D.obligations.length === 1, D);
    check("DAS: diferença pago − reservado", D.diffCents === 1234 && D.provisionCents === provision && D.status === "paid", D);

    const TP = rep.thirdParty;
    const asaas = TP.byRail.find((x) => x.rail === "asaas_escrow");
    check("terceiros Asaas: venda 20.000 + liberação sem venda 8.000 (sem dobrar)", asaas && asaas.totalCents === 28000 && asaas.releasedFromEscrowCents === 8000, asaas);
    check("total pelo split = 28.000", TP.splitTotalCents === 28000, TP);
    const legacy = TP.byRail.find((x) => x.rail === "legacy_mp_holdback");
    check("legado separado do split", legacy && legacy.totalCents === 9700 && legacy.split === false && TP.allTotalCents === 37700, TP);

    const F = rep.fees;
    check("tarifas apuradas: 450 em 3 linhas", F.totalCents === 450 && F.measured === 3, F);
    check("tarifas não apuradas contadas (null ≠ zero)", F.unmeasured === 6, F);
    check("tarifa do vendedor separada", F.byRail.some((x) => x.rail === "legacy_mp_holdback" && x.payer === "seller" && x.totalCents === 50), F.byRail);

    const RT = rep.returns;
    check("devoluções: 1 REFUND e 1 ADS_REFUND", RT.lines === 2 && RT.byKind.find((k) => k.kind === "REFUND").baseCents === -4000 && RT.byKind.find((k) => k.kind === "ADS_REFUND").baseCents === -6000, RT);
    check("devoluções com imposto negativo", RT.taxCents < 0, RT);

    const S = rep.simples;
    check("RBT12 = 410.000.000 (12 meses anteriores, declarado vence livro)", S.rbt12Cents === 410000000, S.rbt12Cents);
    check("folha 12 meses = 2.400.000", S.payroll12Cents === 2400000, S.payroll12Cents);
    check("Fator R ≈ 0,585% → anexo V", Math.abs(S.fatorR - 2400000 / 410000000) < 1e-12 && S.anexoByFatorR === "V", S.fatorR);
    check("distância para 28%: falta 112.400.000 em 12 meses", S.payrollGap12Cents === 112400000 && S.payrollGapMonthlyCents === Math.ceil(112400000 / 12), S);
    check("receita do mês = livro (sem declarado)", S.monthRevenueSource === "ledger" && S.monthRevenueCents === 15300, S);
    check("ano até março = 400.015.300", S.ceiling.yearToDateCents === 400015300, S.ceiling);
    check("teto: passa de 80% → alerta", S.ceiling.alert === true && S.ceiling.pct > 0.83 && S.ceiling.limitCents === 480000000, S.ceiling);

    check("fila de notas do mês", rep.nfse.total >= 3 && rep.nfse.counts.PENDING >= 3, rep.nfse);

    // Dezembro de 2030: sem alerta, ano só com o declarado.
    const dez = (await call("GET", `/mensal?month=2030-12&company=${companyA}`)).body;
    check("dez/2030: ano = 10 meses declarados, sem alerta", dez.simples.ceiling.yearToDateCents === 10000000 && dez.simples.ceiling.alert === false, dez.simples.ceiling);
    check("dez/2030: DAS não lançado", dez.tax.available && dez.tax.paidCents === null && dez.tax.status === "not_launched", dez.tax);

    // Escolha automática da empresa: só com uma do Simples.
    if (before[0].n === 0) {
      const auto = (await call("GET", "/mensal?month=2031-03")).body;
      check("uma empresa do Simples → escolhida sozinha", auto.tax.available && auto.tax.company.idCompany === companyA, auto.tax);
    }
    await rawQuery("INSERT INTO tb_acct_company (name, regime) VALUES ('Outra Empresa B7', 'simples')");
    const amb = (await call("GET", "/mensal?month=2031-03")).body;
    check("duas do Simples sem escolha → pede a empresa", amb.tax.available === false && amb.tax.reason === "choose_company" && amb.tax.companies.length >= 2, amb.tax);

    // ── ZIP.
    const rawZip = async (qs, tok = adminTok) => {
      const res = await fetch(`${base}/mensal/export?${qs}`, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });
      return { status: res.status, type: res.headers.get("content-type"), disp: res.headers.get("content-disposition"), buf: Buffer.from(await res.arrayBuffer()) };
    };
    check("ZIP: conta comum → 403", (await rawZip("month=2031-03", userTok)).status === 403);
    const z = await rawZip(`month=2031-03&company=${companyA}`);
    check("ZIP baixa com nome do mês", z.status === 200 && z.type === "application/zip" && /fiscal-2031-03\.zip/.test(z.disp) && z.buf.slice(0, 2).toString() === "PK", { s: z.status, t: z.type, d: z.disp });
    const files = unzip(z.buf);
    const names = Object.keys(files).sort();
    check("ZIP com 7 arquivos", names.join(",") === ["LEIA-ME.txt", "livro-2031-03.csv", "livro-2031-03.xlsx", "nfse-2031-03.csv", "nfse-2031-03.xlsx", "resumo-2031-03.csv", "resumo-2031-03.xlsx"].join(","), names);
    const livro = files["livro-2031-03.csv"].toString("utf8");
    const livroLines = livro.trim().split("\r\n");
    check("livro: cabeçalho + 9 linhas do mês (sem abril)", livroLines.length === 10 && !livro.includes("777,00"), livroLines.length);
    check("livro: estorno aponta a venda e valor com vírgula", livro.includes(`;-40,00;0,00;-40,00;`) && livro.includes(`;${gold.entry.id_ledger};`));
    check("livro: CPF do tomador (só admin)", livro.includes("11144477735"));
    const resumo = files["resumo-2031-03.csv"].toString("utf8");
    check("resumo: receita líquida e alerta do teto", resumo.includes("Receita líquida do mês (R$);153") && resumo.includes("ALERTA: passou de 80% do teto"), resumo.slice(0, 400));
    check("resumo: DAS pago e terceiros", resumo.includes(`DAS pago (R$);${String(dasPaid / 100).replace(".", ",")}`) && resumo.includes("Total pelo split (Asaas e MP Split, R$);280"));
    check("XLSX do resumo é planilha", files["resumo-2031-03.xlsx"].slice(0, 2).toString() === "PK");
    check("nfse do ZIP = exportação da aba Notas", files["nfse-2031-03.csv"].toString("utf8").includes("11144477735"));
    check("ZIP mês inválido → 400", (await rawZip("month=31-03")).status === 400);
  } catch (err) {
    fail++;
    console.error("  ERRO", err);
  } finally {
    if (server) server.close();
    await rawQuery("ROLLBACK").catch(() => {});
    pool.query = origQuery;
    pool.connect = origConnect;
    client.release();
    await pool.end().catch(() => {});
  }
  console.log(`\nfiscal-month: ${pass} ok, ${fail} falha(s)`);
  process.exit(fail ? 1 : 0);
})();

/** Lê um ZIP pelo diretório central (deflate ou store). */
function unzip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28);
    const xlen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nlen).toString("utf8");
    const lnlen = buf.readUInt16LE(local + 26);
    const lxlen = buf.readUInt16LE(local + 28);
    const data = buf.slice(local + 30 + lnlen + lxlen, local + 30 + lnlen + lxlen + csize);
    out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    off += 46 + nlen + xlen + clen;
  }
  return out;
}
