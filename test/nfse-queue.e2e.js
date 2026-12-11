// test/nfse-queue.e2e.js
//
// Fila de NFS-e (Projeto B, B6) contra o Postgres local: o LedgerService põe a
// venda tributável na fila na mesma transação, com o tomador certo (pagador →
// cadastro → vendedor na intermediação); comissão 0% fica fora; estorno total
// cancela; backfill da mig 743; rotas /admin/fiscal/nfse (lista, CSV, XLSX,
// marcar exportadas) com a trava de papel de verdade.
//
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
    const at = new Date("2026-12-10T15:00:00Z");
    const sale = (o) => ({ entryKind: "SALE", rail: "mp", occurredAt: at, gatewayFeeCents: 50, thirdPartyCents: 0, ...o });
    const tag = crypto.randomUUID().slice(0, 8);

    const g = await record(db, sale({ flowType: "polen_purchase", sourceId: `b6-gold-${tag}`, revenueStream: "DIGITAL_LICENSE", grossCents: 1990, buyerUserId: buyer }));
    const p = await record(db, sale({ flowType: "premium", sourceId: `b6-prem-${tag}`, revenueStream: "SUBSCRIPTION", grossCents: 2990, buyerUserId: buyer, takerDoc: "111.444.777-35", takerName: "Pagador MP" }));
    const n = await record(db, sale({ flowType: "xp_boost", sourceId: `b6-xp-${tag}`, revenueStream: "DIGITAL_LICENSE", grossCents: 990, buyerUserId: buyerNoDoc }));
    const mm = await record(db, sale({ flowType: "mm_char_sale", sourceId: `b6-mm-${tag}`, rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", grossCents: 5000, thirdPartyCents: 5000, buyerUserId: buyer }));
    const r = await record(db, sale({ flowType: "xp_boost", sourceId: `b6-ref-${tag}`, revenueStream: "DIGITAL_LICENSE", grossCents: 500, buyerUserId: buyer }));
    const q = async (id) => (await rawQuery("SELECT * FROM tb_fin_nfse_queue WHERE id_ledger = $1", [id])).rows[0];

    const qg = await q(g.entry.id_ledger);
    check("venda sem doc no pagamento → CPF do cadastro", qg && qg.taker_doc === "00000000191" && qg.taker_doc_source === "profile" && qg.taker_name === "Comprador Teste", qg);
    const qp = await q(p.entry.id_ledger);
    check("doc do pagador vence o cadastro", qp && qp.taker_doc === "11144477735" && qp.taker_doc_source === "payment", qp);
    const qn = await q(n.entry.id_ledger);
    check("sem documento → PENDING com missing_taker_doc", qn && qn.status === "PENDING" && qn.taker_doc === null && qn.error === "missing_taker_doc", qn);
    check("comissão 0% não entra na fila", !(await q(mm.entry.id_ledger)));

    await reverse(db, { flowType: "xp_boost", sourceId: `b6-ref-${tag}`, refundCents: 200, refundSourceId: `b6-ref-${tag}-p1` });
    check("estorno parcial mantém a nota", (await q(r.entry.id_ledger)).status === "PENDING");
    await reverse(db, { flowType: "xp_boost", sourceId: `b6-ref-${tag}`, refundCents: 300, refundSourceId: `b6-ref-${tag}-p2` });
    check("estorno que completa o total cancela", (await q(r.entry.id_ledger)).status === "CANCELED");

    // Backfill da 743: apaga a linha da fila e roda a migration de novo.
    await rawQuery("DELETE FROM tb_fin_nfse_queue WHERE id_ledger = ANY($1)", [[g.entry.id_ledger, r.entry.id_ledger]]);
    await rawQuery(MIG743);
    const bg = await q(g.entry.id_ledger);
    check("backfill recria com o CPF do cadastro", bg && bg.taker_doc === "00000000191" && bg.taker_doc_source === "profile" && bg.status === "PENDING", bg);
    check("backfill de venda estornada por inteiro já nasce CANCELED", (await q(r.entry.id_ledger)).status === "CANCELED");
    check("backfill não duplica comissão 0%", !(await q(mm.entry.id_ledger)));

    // Rotas ────────────────────────────────────────────────────────────────
    check("conta comum → 403", (await call("GET", "/nfse?month=2026-12", undefined, userTok)).status === 403);
    check("mês inválido → 400", (await call("GET", "/nfse?month=2026-13")).status === 400);
    const mine = new Set([g, p, n, r].map((x) => Number(x.entry.id_ledger)));
    const lst = await call("GET", "/nfse?month=2026-12");
    const items = (lst.body?.items || []).filter((it) => mine.has(it.idLedger));
    check("lista do mês traz as 4 notas do teste", lst.status === 200 && items.length === 4, lst.body && lst.body.counts);
    const itG = items.find((it) => it.idLedger === Number(g.entry.id_ledger));
    check("linha com LC 116 e base", itG && itG.lc116Item === "1.05" && itG.baseCents === 1990, itG);
    check("mês vizinho não traz as notas", ((await call("GET", "/nfse?month=2026-11")).body.items || []).every((it) => !mine.has(it.idLedger)));

    const raw = async (qs) => {
      const res = await fetch(`${base}/nfse/export?${qs}`, { headers: { authorization: `Bearer ${adminTok}` } });
      return { status: res.status, type: res.headers.get("content-type"), disp: res.headers.get("content-disposition"), buf: Buffer.from(await res.arrayBuffer()) };
    };
    const csv = await raw("month=2026-12&format=csv");
    const csvText = csv.buf.toString("utf8");
    check("CSV baixa com nome do mês", csv.status === 200 && /nfse-2026-12\.csv/.test(csv.disp) && csvText.startsWith("\uFEFF"), csv.disp);
    check("CSV: CPF do pagador e valor com vírgula", /;11144477735;CPF;payment;1\.05;.*;29,90;0,00;PENDING;/.test(csvText));
    check("CSV não traz a cancelada", !csvText.includes(`;${r.entry.id_ledger};`));
    const xl = await raw("month=2026-12&format=xlsx");
    check("XLSX baixa como planilha", xl.status === 200 && /spreadsheetml/.test(xl.type) && xl.buf.slice(0, 2).toString() === "PK", xl.type);
    const eocd = xl.buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    check("XLSX com 6 partes", eocd > 0 && xl.buf.readUInt16LE(eocd + 10) === 6);
    void zlib;
    check("formato desconhecido → 400", (await raw("month=2026-12&format=pdf")).status === 400);
    const csvAgain = await rawQuery("SELECT status FROM tb_fin_nfse_queue WHERE id_ledger = $1", [p.entry.id_ledger]);
    check("baixar não muda status", csvAgain.rows[0].status === "PENDING");

    const mk = await call("POST", "/nfse/202612/exportadas");
    check("marcar exportadas responde", mk.status === 200 && mk.body.exported >= 2, mk.body);
    const after = async (x) => (await q(x.entry.id_ledger)).status;
    check("com documento → EXPORTED", (await after(g)) === "EXPORTED" && (await after(p)) === "EXPORTED");
    check("sem documento continua PENDING", (await after(n)) === "PENDING");
    check("cancelada continua CANCELED", (await after(r)) === "CANCELED");
    check("conta comum não marca → 403", (await call("POST", "/nfse/202612/exportadas", undefined, userTok)).status === 403);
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
  console.log(`\nnfse-queue: ${pass} ok, ${fail} falha(s)`);
  process.exit(fail ? 1 : 0);
})();
