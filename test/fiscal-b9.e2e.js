// test/fiscal-b9.e2e.js
//
// B9 do Projeto B contra o Postgres local: Reforma 2027 (D18, CBS/IBS no fechamento e no ZIP,
// zerados no DAS) e o alerta de habitualidade do vendedor pessoa física (master §11) lendo o
// livro dos fluxos intermediados (seller_doc). Mês sem dado real: 2031-05.
//
// ⚠️ SEM COMMIT: mesmo arnês do fiscal-month.e2e.js — tudo em ROLLBACK.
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

    const MIG745 = fs.readFileSync(path.join(__dirname, "../src/databases/migrations/745_fin_habituality.sql"), "utf8");
    await rawQuery(MIG745);
    await rawQuery(MIG745);
    check("mig 745 aplicada 2x (idempotente)", true);
    const { rows: chk } = await rawQuery("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'tb_notification_type_chk'");
    if (chk.length) {
      check("tipo de notificação novo sem perder os antigos",
        chk[0].d.includes("fiscal_habituality_alert") && chk[0].d.includes("like_received") && (chk[0].d.match(/fiscal_habituality_alert/g) || []).length === 1, chk[0].d.slice(0, 200));
    }
    const { rows: st } = await rawQuery("SELECT * FROM tb_fin_habituality_settings");
    check("limites nascem 10 vendas / R$ 2.000, aviso DESLIGADO", st.length === 1 && st[0].max_sales_month === 10 && Number(st[0].max_amount_cents) === 200000 && st[0].notify_seller === false && st[0].needs_accountant === true, st);

    const at = new Date("2031-05-12T15:00:00Z");
    const tag = crypto.randomUUID().slice(0, 8);
    const mm = (o) => ({ entryKind: "SALE", flowType: "mm_char_sale", rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE",
      occurredAt: at, gatewayFeeCents: null, buyerUserId: buyer, ...o, thirdPartyCents: o.thirdPartyCents ?? o.grossCents });
    // Vendedor A (PF com conta de recebimento): 12 vendas de R$ 50, 1 estornada inteira, 1 com liberação da custódia.
    const { rows: su } = await rawQuery("SELECT id_user FROM tb_user WHERE id_user <> $1 AND id_user <> $2 LIMIT 1", [buyer, buyerNoDoc]);
    const sellerA = su[0].id_user;
    const CPF_A = "52998224725", CPF_B = "39053344705", CPF_C = "11144477735", CPF_E = "15350946056";
    await rawQuery("UPDATE tb_user SET nome = 'Vendedora A' WHERE id_user = $1", [sellerA]);
    await rawQuery("DELETE FROM tb_seller_account WHERE id_user = $1 OR doc_number = $2", [sellerA, CPF_A]);
    await rawQuery("INSERT INTO tb_seller_account (id_user, doc_number, doc_type) VALUES ($1, $2, 'CPF')", [sellerA, CPF_A]);
    for (let i = 0; i < 12; i++) await record(db, mm({ sourceId: `b9-a${i}-${tag}`, grossCents: 5000, sellerDoc: "529.982.247-25" }));
    await reverse(db, { flowType: "mm_char_sale", sourceId: `b9-a0-${tag}`, refundCents: 5000, refundSourceId: `b9-a0-${tag}-r`, occurredAt: at });
    await record(db, { entryKind: "ESCROW_RELEASE", flowType: "mm_char_sale", sourceId: `b9-a1-${tag}`, rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", occurredAt: at, grossCents: 5000, thirdPartyCents: 5000, sellerDoc: CPF_A });
    // B (PF sem conta cadastrada): 2 vendas de R$ 1.500 → passa no valor.
    for (let i = 0; i < 2; i++) await record(db, mm({ sourceId: `b9-b${i}-${tag}`, grossCents: 150000, sellerDoc: CPF_B }));
    // C (PF): 9 vendas de R$ 10 → perto (80%), não passa. Estorno de venda de abril e venda de junho não contam.
    for (let i = 0; i < 9; i++) await record(db, mm({ sourceId: `b9-c${i}-${tag}`, grossCents: 1000, sellerDoc: CPF_C }));
    await record(db, mm({ sourceId: `b9-cabr-${tag}`, grossCents: 1000, sellerDoc: CPF_C, occurredAt: new Date("2031-04-20T15:00:00Z") }));
    await reverse(db, { flowType: "mm_char_sale", sourceId: `b9-cabr-${tag}`, refundCents: 1000, refundSourceId: `b9-cabr-${tag}-r`, occurredAt: at });
    for (let i = 0; i < 5; i++) await record(db, mm({ sourceId: `b9-cjun${i}-${tag}`, grossCents: 1000, sellerDoc: CPF_C, occurredAt: new Date("2031-06-01T03:00:00Z") }));
    // D (CNPJ): 30 vendas → nunca entra.
    for (let i = 0; i < 30; i++) await record(db, mm({ sourceId: `b9-d${i}-${tag}`, grossCents: 9000, sellerDoc: "11222333000181" }));
    // E (PF): só a liberação da custódia, sem SALE no livro → conta como venda (R$ 2.500).
    await record(db, { entryKind: "ESCROW_RELEASE", flowType: "mm_char_sale", sourceId: `b9-e0-${tag}`, rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", occurredAt: at, grossCents: 250000, thirdPartyCents: 250000, sellerDoc: CPF_E });
    // Receita própria do mês (sem vendedor) para o CBS/IBS do relatório.
    await record(db, { entryKind: "SALE", flowType: "premium", sourceId: `b9-prem-${tag}`, rail: "mp", revenueStream: "SUBSCRIPTION", occurredAt: at, grossCents: 5000, thirdPartyCents: 0, gatewayFeeCents: null, buyerUserId: buyer });

    // ── Trava de papel.
    check("habitualidade: conta comum → 403", (await call("GET", "/habitualidade?month=2031-05", undefined, userTok)).status === 403);
    check("habitualidade: sem login → 401", (await call("GET", "/habitualidade?month=2031-05", undefined, null)).status === 401);
    check("habitualidade: mês inválido → 400", (await call("GET", "/habitualidade?month=2031-13")).status === 400);

    const h = await call("GET", "/habitualidade?month=2031-05");
    check("habitualidade responde 200", h.status === 200, h.body);
    const H = h.body;
    const byMask = (cpf) => H.flagged.find((f) => f.sellerDocMasked === `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**`);
    check("4 vendedores PF no mês (CNPJ fora)", H.personSellers === 4, H.personSellers);
    check("3 acima do limite (A, B, E)", H.flagged.length === 3, H.flagged);
    const A = byMask(CPF_A), B = byMask(CPF_B), E = byMask(CPF_E);
    check("A: 11 vendas (estorno total sai, liberação não dobra) e R$ 550", A && A.sales === 11 && A.grossCents === 55000 && A.reasons.join() === "sales", A);
    check("A: ligado à conta de recebimento e ao nome", A && A.sellerUserId === sellerA && A.sellerName === "Vendedora A", A);
    check("B: 2 vendas, R$ 3.000, passou no valor, sem conta", B && B.sales === 2 && B.grossCents === 300000 && B.reasons.join() === "amount" && B.sellerUserId === null, B);
    check("E: liberação sem SALE conta como venda", E && E.sales === 1 && E.grossCents === 250000, E);
    check("C perto do limite (9 > 8), não alertado", H.near === 1 && !byMask(CPF_C), H.near);
    check("tela nunca recebe o CPF inteiro", !JSON.stringify(H).includes(CPF_A) && !JSON.stringify(H).includes(CPF_B));
    check("ninguém avisado ainda", H.flagged.every((f) => f.notifiedAt === null));

    // ── Limites: validação e aviso.
    check("limite de vendas 0 → 400", (await call("PUT", "/habitualidade", { maxSalesMonth: 0 })).status === 400);
    check("valor fracionado → 400", (await call("PUT", "/habitualidade", { maxAmountCents: 10.5 })).status === 400);
    check("aviso não booleano → 400", (await call("PUT", "/habitualidade", { notifySeller: "sim" })).status === 400);
    check("PUT conta comum → 403", (await call("PUT", "/habitualidade", { notifySeller: true }, userTok)).status === 403);

    // Varredura com o aviso DESLIGADO: grava os alertas, não avisa ninguém.
    const s0 = await call("POST", "/habitualidade/varrer?month=2031-05");
    check("varredura com aviso desligado: 3 gravados, 0 avisos", s0.status === 200 && s0.body.saved === 3 && s0.body.notified === 0, s0.body);
    const nNotif = async () => (await rawQuery("SELECT COUNT(*)::int AS n FROM tb_notification WHERE type = 'fiscal_habituality_alert' AND id_recipient_user = $1", [sellerA])).rows[0].n;
    const notifBefore = await nNotif();
    const on = await call("PUT", "/habitualidade", { notifySeller: true });
    check("liga o aviso ao vendedor", on.status === 200 && on.body.settings.notifySeller === true && on.body.settings.maxSalesMonth === 10, on.body);
    const s1 = await call("POST", "/habitualidade/varrer?month=2031-05");
    check("varredura com aviso: só A (único com conta) é avisado", s1.body.saved === 3 && s1.body.notified === 1, s1.body);
    check("notificação gravada para A", (await nNotif()) === notifBefore + 1);
    const s2 = await call("POST", "/habitualidade/varrer?month=2031-05");
    check("varrer de novo não avisa outra vez", s2.body.notified === 0 && (await nNotif()) === notifBefore + 1, s2.body);
    const { rows: al } = await rawQuery("SELECT seller_doc, sales, reasons, notified_at FROM tb_fin_habituality_alert WHERE competence = '2031-05' ORDER BY seller_doc");
    check("alertas: um por documento e mês", al.length === 3 && al.some((x) => x.seller_doc === CPF_A && x.sales === 11 && x.notified_at), al);
    const H2 = (await call("GET", "/habitualidade?month=2031-05")).body;
    check("lista mostra quem foi avisado", byMaskIn(H2, CPF_A).notifiedAt !== null && byMaskIn(H2, CPF_B).notifiedAt === null);
    const up = await call("PUT", "/habitualidade", { maxSalesMonth: 20, maxAmountCents: 500000 });
    check("limites novos gravados", up.status === 200 && up.body.settings.maxSalesMonth === 20 && up.body.settings.maxAmountCents === 500000, up.body);
    const H3 = (await call("GET", "/habitualidade?month=2031-05")).body;
    check("com limites maiores ninguém passa", H3.flagged.length === 0, H3.flagged);
    await call("PUT", "/habitualidade", { maxSalesMonth: 10, maxAmountCents: 200000 });

    // ── Fechamento do mês: CBS/IBS e habitualidade.
    const r = await call("GET", "/mensal?month=2031-05");
    check("fechamento responde 200", r.status === 200, r.body);
    const rep = r.body;
    check("CBS/IBS: totais zerados", rep.revenue.totals.cbsCents === 0 && rep.revenue.totals.ibsCents === 0, rep.revenue.totals);
    check("CBS/IBS por categoria", rep.revenue.byStream.every((s) => s.cbsCents === 0 && s.ibsCents === 0));
    check("reforma: regime do perfil do mês e no DAS", rep.reform && rep.reform.regime === "SIMPLES_NACIONAL" && rep.reform.inDas === true && rep.reform.nonZeroLines === 0 && rep.reform.warning === null, rep.reform);
    check("fechamento traz a habitualidade mascarada", rep.habituality && rep.habituality.flagged.length === 3 && !JSON.stringify(rep.habituality).includes(CPF_A), rep.habituality);

    // ── ZIP.
    const res = await fetch(`${base}/mensal/export?month=2031-05`, { headers: { authorization: `Bearer ${adminTok}` } });
    check("ZIP 200", res.status === 200, res.status);
    const files = unzip(Buffer.from(await res.arrayBuffer()));
    const livro = files["livro-2031-05.csv"].toString("utf8");
    const head = livro.replace(/^\ufeff/, "").split("\r\n")[0].split(";");
    check("livro: colunas CBS e IBS (alíquota e valor)", ["CBS (%)", "CBS (R$)", "IBS (%)", "IBS (R$)"].every((c) => head.includes(c)), head);
    const iCbs = head.indexOf("CBS (R$)");
    const rows = livro.trim().split("\r\n").slice(1).map((l) => l.split(";"));
    check("livro: CBS/IBS zerados em todas as linhas", rows.length > 0 && rows.every((x) => x[iCbs] === "0,00" && x[iCbs + 2] === "0,00"), rows[0]);
    const resumo = files["resumo-2031-05.csv"].toString("utf8");
    check("resumo: seção Reforma 2027 com o regime", resumo.includes("Reforma 2027 (CBS/IBS);CBS (R$);0;zerado: a empresa recolhe pelo DAS") && resumo.includes("Regime do mês;SIMPLES_NACIONAL"), resumo.slice(0, 300));
    check("resumo: habitualidade com CPF inteiro (só o ZIP)", resumo.includes(`Habitualidade (vendedor PF);${CPF_A} · Vendedora A;550`) && resumo.includes("Acima do limite;3"), resumo.split("\r\n").filter((l) => l.startsWith("Habitualidade")));
    check("LEIA-ME cita CBS/IBS", files["LEIA-ME.txt"].toString("utf8").includes("CBS/IBS"));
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
  console.log(`\nfiscal-b9: ${pass} ok, ${fail} falha(s)`);
  process.exit(fail ? 1 : 0);
})();


function byMaskIn(H, cpf) {
  return H.flagged.find((f) => f.sellerDocMasked === `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**`) || {};
}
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
