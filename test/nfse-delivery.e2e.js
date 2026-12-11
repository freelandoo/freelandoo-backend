// test/nfse-delivery.e2e.js
//
// Entrega da NFS-e ao cliente e CPF obrigatório antes de pagar (Projeto B, B12), contra o Postgres local.
//
// Cobre: nota ISSUED → aviso no chat e no e-mail uma vez só; canal que falhou tenta de novo sem duplicar o outro;
// depois de MAX_ATTEMPTS fica FAILED; nota cancelada pelo estorno → aviso de cancelamento nos dois canais; sem
// e-mail → SKIPPED; língua guardada do usuário; homologação e nota antiga não avisam; intermediação avisa o dono da
// conta de recebimento; canal "chat" padrão (sem conta oficial) cai nas notificações com o tipo novo da mig 749;
// "Minhas notas fiscais" (lista, XML, PDF, nota alheia 404); checkout de receita própria sem CPF recusado com 428
// CPF_REQUIRED antes de criar a intenção.
//
// ⚠️ SEM COMMIT: mesmo arnês do nfse-emission.e2e.js — tudo em ROLLBACK. Chat e e-mail dublados.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const express = require("express");
const pool = require("../src/databases");
const { record, reverse } = require("../src/services/finance/LedgerService");
const Delivery = require("../src/services/finance/nfse/NfseDeliveryService");

const mig = (f) => fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8");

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

const CPF_OK = "52998224725";
const CPF_VENDEDOR = "86288366757";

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
  try {
    await rawQuery("BEGIN");
    const { rows: has } = await rawQuery("SELECT to_regclass('public.tb_fin_ledger') AS t");
    if (!has[0].t) await rawQuery(mig("740_payment_route_tax_ledger.sql"));
    const { rows: typ } = await rawQuery(
      "SELECT data_type FROM information_schema.columns WHERE table_name='tb_payment_route' AND column_name='updated_by'");
    if (typ[0].data_type !== "uuid") await rawQuery(mig("741_fin_ledger_user_uuid.sql"));
    const { rows: c188 } = await rawQuery("SELECT 1 FROM information_schema.columns WHERE table_name='tb_user' AND column_name='cpf'");
    if (!c188.length) await rawQuery(mig("188_user_cpf.sql"));
    await rawQuery("ALTER TABLE tb_user ADD COLUMN IF NOT EXISTS nome VARCHAR(160)");
    await rawQuery("ALTER TABLE tb_user ADD COLUMN IF NOT EXISTS preferred_locale TEXT");
    const { rows: c743 } = await rawQuery(
      "SELECT 1 FROM information_schema.columns WHERE table_name='tb_fin_nfse_queue' AND column_name='taker_doc'");
    if (!c743.length) await rawQuery(mig("743_fin_nfse_queue_taker.sql"));
    await rawQuery(mig("747_fin_nfse_emission.sql"));
    await rawQuery(mig("750_fin_nfse_access_key_alnum.sql"));
    await rawQuery(mig("749_fin_nfse_delivery.sql"));
    await rawQuery(mig("749_fin_nfse_delivery.sql")); // idempotente
    // Conta de recebimento mínima (o banco local não tem a 700): só o que a entrega lê.
    await rawQuery(`CREATE TABLE IF NOT EXISTS public.tb_seller_account (
      id_user UUID PRIMARY KEY, doc_number TEXT NOT NULL, doc_type TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const { rows: chk } = await rawQuery(
      "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'tb_notification_type_chk'");
    console.log("  (migs 740/741/188/743/747/750/749 conferidas dentro da transação)");
    if (chk.length) {
      check("749: tipos nfse_issued/nfse_canceled na lista e os antigos mantidos",
        /nfse_issued/.test(chk[0].d) && /nfse_canceled/.test(chk[0].d) && /like_received/.test(chk[0].d) && /follow_received/.test(chk[0].d), chk[0].d.slice(0, 200));
    }
    await rawQuery("UPDATE tb_fin_nfse_queue SET status = 'CANCELED' WHERE status IN ('PENDING','ERROR','ISSUED')");
    await rawQuery("DELETE FROM tb_fin_nfse_delivery");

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
    const db = { query: guarded };

    // ── Pessoas ──────────────────────────────────────────────────────────
    const { rows: us } = await rawQuery("SELECT id_user FROM tb_user ORDER BY id_user LIMIT 4");
    if (us.length < 4) throw new Error("o banco local precisa de 4 usuários");
    const [buyer, buyerEn, seller, stranger] = us.map((r) => r.id_user);
    await rawQuery("UPDATE tb_user SET email = 'comprador@freelandoo.test', preferred_locale = 'pt-BR', cpf = NULL WHERE id_user = $1", [buyer]);
    await rawQuery("UPDATE tb_user SET email = 'buyer@freelandoo.test', preferred_locale = 'en' WHERE id_user = $1", [buyerEn]);
    await rawQuery("UPDATE tb_user SET email = NULL WHERE id_user = $1", [seller]);
    await rawQuery("INSERT INTO tb_seller_account (id_user, doc_number, doc_type) VALUES ($1, $2, 'CPF') ON CONFLICT (id_user) DO UPDATE SET doc_number = EXCLUDED.doc_number", [seller, CPF_VENDEDOR]);

    // ── Notas ────────────────────────────────────────────────────────────
    const at = new Date();
    const tag = crypto.randomUUID().slice(0, 8);
    const sale = (id, o) => record(db, { entryKind: "SALE", rail: "mp", occurredAt: at, gatewayFeeCents: 50, thirdPartyCents: 0, flowType: "polen_purchase", sourceId: `b12-${id}-${tag}`, revenueStream: "DIGITAL_LICENSE", grossCents: 1990, buyerUserId: buyer, takerDoc: CPF_OK, takerName: "Tomadora", ...o });
    let keySeq = 0;
    const issue = async (s, o = {}) => {
      const key = String(++keySeq).padStart(50, "3");
      await rawQuery(
        `UPDATE tb_fin_nfse_queue SET status = 'ISSUED', access_key = $2, nfse_number = $3, issued_at = $4,
                emission_env = $5, emission_state = 'DONE',
                nfse_xml = '<NFSe><infNFSe><nNFSe>' || $3 || '</nNFSe><valores><vServPrest><vServ>19.90</vServ></vServPrest></valores></infNFSe></NFSe>'
          WHERE id_ledger = $1`,
        [s.entry.id_ledger, key, String(500 + keySeq), o.issuedAt || new Date(), o.env || "producao"]);
      return (await rawQuery("SELECT * FROM tb_fin_nfse_queue WHERE id_ledger = $1", [s.entry.id_ledger])).rows[0];
    };
    const ok = await issue(await sale("ok"));
    const en = await issue(await sale("en", { buyerUserId: buyerEn }));
    const homolog = await issue(await sale("hom"), { env: "homologacao" });
    const old = await issue(await sale("old"), { issuedAt: new Date(Date.now() - 40 * 86400000) });
    const inter = await issue(await sale("inter", { buyerUserId: stranger, takerDoc: CPF_VENDEDOR, takerName: "Vendedor" }));
    await rawQuery("UPDATE tb_fin_nfse_queue SET taker_doc_source = 'seller' WHERE id_nfse = $1", [inter.id_nfse]);

    // ── Canais dublados ──────────────────────────────────────────────────
    const sent = [];
    let emailFailsFor = new Set([ok.id_nfse]);
    const senders = {
      async chat({ toUserId, note, event, message }) { sent.push({ ch: "chat", to: toUserId, id: note.id_nfse, event, message }); return "notification"; },
      async email({ to, note, event, message }) {
        if (emailFailsFor.has(note.id_nfse)) throw new Error("resend fora do ar");
        sent.push({ ch: "email", to, id: note.id_nfse, event, message });
        return "email";
      },
    };
    const dl = (o = {}) => Delivery.deliverPending(db, { senders, ...o });
    const rowsOf = async (id) => (await rawQuery("SELECT * FROM tb_fin_nfse_delivery WHERE id_nfse = $1 ORDER BY event, channel", [id])).rows;
    const sentFor = (id, ch, event = "ISSUED") => sent.filter((s) => s.id === id && s.ch === ch && s.event === event);

    const r1 = await dl();
    check("1ª rodada: 3 notas (produção, recentes)", r1.notes === 3, r1);
    check("homologação e nota antiga não avisam", (await rowsOf(homolog.id_nfse)).length === 0 && (await rowsOf(old.id_nfse)).length === 0);
    const c1 = sentFor(ok.id_nfse, "chat");
    check("emitida: chat para o comprador, com número, valor, chave e link", c1.length === 1 && c1[0].to === buyer
      && /Número: \d+/.test(c1[0].message.text) && /R\$\s?19,90/.test(c1[0].message.text)
      && c1[0].message.text.includes(ok.access_key) && /\/wallet\/carteira\/notas-fiscais/.test(c1[0].message.text), c1[0] && c1[0].message.text);
    let d = await rowsOf(ok.id_nfse);
    const dChat = d.find((x) => x.channel === "chat");
    const dMail = d.find((x) => x.channel === "email");
    check("chat SENT; e-mail que falhou fica PENDING com erro e próxima tentativa", dChat.status === "SENT" && dChat.via === "notification" && !!dChat.sent_at
      && dMail.status === "PENDING" && dMail.attempts === 1 && /resend fora do ar/.test(dMail.error) && dMail.next_attempt_at > new Date(), { dChat, dMail });
    check("nota continua ISSUED com a entrega falhando", (await rawQuery("SELECT status FROM tb_fin_nfse_queue WHERE id_nfse = $1", [ok.id_nfse])).rows[0].status === "ISSUED");
    const cEn = sentFor(en.id_nfse, "email");
    check("língua guardada (en): assunto e texto em inglês", cEn.length === 1 && /was issued/.test(cEn[0].message.subject) && /Access key/.test(cEn[0].message.text), cEn[0] && cEn[0].message.subject);
    check("e-mail no endereço cadastrado", cEn[0] && cEn[0].to === "buyer@freelandoo.test");
    const cInt = sentFor(inter.id_nfse, "chat");
    const dInt = await rowsOf(inter.id_nfse);
    check("intermediação: aviso vai para o dono da conta de recebimento, não para o comprador", cInt.length === 1 && cInt[0].to === seller, cInt.map((x) => x.to));
    check("sem e-mail cadastrado → e-mail SKIPPED", dInt.find((x) => x.channel === "email").status === "SKIPPED" && dInt.find((x) => x.channel === "email").error === "no_email");

    const before2 = sent.length;
    const r2 = await dl();
    check("2ª rodada logo depois: nada sai de novo (e-mail espera a vez)", sent.length === before2 && r2.notes === 0, r2);

    emailFailsFor = new Set();
    await rawQuery("UPDATE tb_fin_nfse_delivery SET next_attempt_at = now() - interval '1 second' WHERE id_nfse = $1 AND channel = 'email'", [ok.id_nfse]);
    const r3 = await dl();
    check("reenvio: e-mail sai na nova tentativa", sentFor(ok.id_nfse, "email").length === 1 && r3.sent === 1, r3);
    check("reenvio não duplica o chat", sentFor(ok.id_nfse, "chat").length === 1);
    d = await rowsOf(ok.id_nfse);
    check("e-mail SENT com 2 tentativas, erro limpo", d.find((x) => x.channel === "email").status === "SENT" && d.find((x) => x.channel === "email").attempts === 2 && d.find((x) => x.channel === "email").error === null);
    const before4 = sent.length;
    await dl();
    check("4ª rodada: nada mais", sent.length === before4);

    // ── Desistência depois de MAX_ATTEMPTS ───────────────────────────────
    const giveUp = await issue(await sale("giveup"));
    emailFailsFor = new Set([giveUp.id_nfse]);
    for (let i = 0; i < Delivery.MAX_ATTEMPTS; i++) {
      await rawQuery("UPDATE tb_fin_nfse_delivery SET next_attempt_at = now() - interval '1 second' WHERE id_nfse = $1 AND status = 'PENDING'", [giveUp.id_nfse]);
      await dl();
    }
    const dg = (await rowsOf(giveUp.id_nfse)).find((x) => x.channel === "email");
    check(`e-mail que falha ${Delivery.MAX_ATTEMPTS} vezes → FAILED, sem próxima tentativa`, dg.status === "FAILED" && dg.attempts === Delivery.MAX_ATTEMPTS && dg.next_attempt_at === null, dg);
    check("chat da mesma nota saiu uma vez só", sentFor(giveUp.id_nfse, "chat").length === 1);
    emailFailsFor = new Set();

    // ── Cancelamento pelo estorno ────────────────────────────────────────
    await reverse(db, { flowType: "polen_purchase", sourceId: `b12-ok-${tag}`, refundCents: 1990, refundSourceId: `b12-ok-${tag}-r` });
    await rawQuery("UPDATE tb_fin_nfse_queue SET status = 'CANCELED', cancel_status = 'DONE', canceled_at = now() WHERE id_nfse = $1", [ok.id_nfse]);
    await dl();
    const cc = sentFor(ok.id_nfse, "chat", "CANCELED");
    const ce = sentFor(ok.id_nfse, "email", "CANCELED");
    check("cancelada: aviso nos dois canais, dizendo que foi cancelada", cc.length === 1 && ce.length === 1 && /cancelada/.test(ce[0].message.subject) && /estornada/.test(cc[0].message.text), ce[0] && ce[0].message.subject);
    check("cancelada: valor da nota (não zero) no aviso", /R\$\s?19,90/.test(cc[0].message.text), cc[0].message.text);
    check("aviso de emissão não repete no cancelamento", sentFor(ok.id_nfse, "chat").length === 1 && sentFor(ok.id_nfse, "email").length === 1);
    const before5 = sent.length;
    await dl();
    check("cancelamento sai uma vez só", sent.length === before5);

    // ── Canal "chat" padrão: notificação do sistema (sem conta oficial) ──
    const n0 = await issue(await sale("notif"));
    const saved = process.env.NFSE_OFFICIAL_USER_ID;
    delete process.env.NFSE_OFFICIAL_USER_ID;
    await Delivery.deliverPending(db, { senders: { email: senders.email } });
    if (saved !== undefined) process.env.NFSE_OFFICIAL_USER_ID = saved;
    const { rows: nn } = await rawQuery("SELECT type, payload FROM tb_notification WHERE id_recipient_user = $1 AND type = 'nfse_issued' AND (payload->>'id_nfse')::bigint = $2", [buyer, n0.id_nfse]);
    const dn = (await rowsOf(n0.id_nfse)).find((x) => x.channel === "chat");
    check("sem conta oficial: chat vira notificação nfse_issued com número, valor e chave", nn.length === 1 && nn[0].payload.value_cents === 1990 && nn[0].payload.access_key === n0.access_key && dn.status === "SENT" && dn.via === "notification", { nn, dn });

    // ── "Minhas notas fiscais" ───────────────────────────────────────────
    const { signSession } = require("../src/utils/sessionToken");
    const tok = (id) => signSession({ id_user: id, email: "x@freelandoo.test" });
    const app = express();
    app.use(express.json());
    app.use("/me/nfse", require("../src/routes/myNfse.routes"));
    app.get("/cpf-teste", async () => { await require("../src/integrations/payments").assertPayerDoc("premium", buyer, null); });
    app.use(require("../src/middlewares/errorHandler").errorHandler || require("../src/middlewares/errorHandler"));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p, t) => {
      const res = await fetch(base + p, { headers: t ? { authorization: `Bearer ${t}` } : {} });
      const ct = res.headers.get("content-type") || "";
      return { status: res.status, ct, body: ct.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()), disp: res.headers.get("content-disposition") };
    };
    const l1 = await get("/me/nfse", tok(buyer));
    const ids = (l1.body.items || []).map((x) => x.id);
    check("lista do comprador: as notas dele, sem a da intermediação", l1.status === 200 && ids.includes(Number(ok.id_nfse)) && ids.includes(Number(homolog.id_nfse)) === true && !ids.includes(Number(inter.id_nfse)), ids);
    const itOk = l1.body.items.find((x) => x.id === Number(ok.id_nfse));
    check("item: status, valor da nota e chave", itOk.status === "CANCELED" && itOk.valueCents === 1990 && itOk.accessKey === ok.access_key && itOk.hasXml === true, itOk);
    const l2 = await get("/me/nfse", tok(seller));
    check("vendedor vê a nota da intermediação (documento da conta de recebimento)", l2.body.items.map((x) => x.id).includes(Number(inter.id_nfse)), l2.body.items.map((x) => x.id));
    const x1 = await get(`/me/nfse/${ok.id_nfse}/xml`, tok(buyer));
    check("XML da nota para o dono", x1.status === 200 && /xml/.test(x1.ct) && x1.body.toString().includes("<nNFSe>") && /attachment/.test(x1.disp));
    const p1 = await get(`/me/nfse/${ok.id_nfse}/pdf`, tok(buyer));
    check("PDF simplificado para o dono", p1.status === 200 && p1.ct === "application/pdf" && p1.body.slice(0, 5).toString() === "%PDF-" && p1.body.toString("latin1").includes("CANCELADA"));
    check("nota alheia → 404", (await get(`/me/nfse/${ok.id_nfse}/xml`, tok(stranger))).status === 404 && (await get(`/me/nfse/${ok.id_nfse}/pdf`, tok(stranger))).status === 404);
    check("sem login → 401", (await get("/me/nfse")).status === 401);
    check("id torto → 404", (await get("/me/nfse/abc/pdf", tok(buyer))).status === 404);

    // ── CPF obrigatório antes de pagar ───────────────────────────────────
    const Payments = require("../src/integrations/payments");
    const intents = async () => (await rawQuery("SELECT count(*)::int AS n FROM tb_payment_intent WHERE id_user = $1", [buyer])).rows[0].n;
    const i0 = await intents();
    let err = null;
    try {
      await Payments.createCheckout({ amount_cents: 990, currency: "BRL", productName: "Teste", clientReferenceId: buyer, metadata: { type: "xp_boost", user_id: buyer } });
    } catch (e) { err = e; }
    check("checkout de receita própria sem CPF → 428 CPF_REQUIRED", !!err && err.statusCode === 428 && err.publicCode === "CPF_REQUIRED", err && { s: err.statusCode, c: err.publicCode, m: err.message });
    check("…antes de criar a intenção", (await intents()) === i0);
    const h = await get("/cpf-teste");
    check("errorHandler devolve 428 com code CPF_REQUIRED", h.status === 428 && h.body.code === "CPF_REQUIRED" && /CPF/.test(h.body.error), h.body);
    let e2 = null;
    await rawQuery("UPDATE tb_user SET cpf = '11111111111' WHERE id_user = $1", [buyer]);
    try { await Payments.assertPayerDoc("premium", buyer, null); } catch (e) { e2 = e; }
    check("CPF inválido no cadastro também é recusado", !!e2 && e2.publicCode === "CPF_REQUIRED");
    await rawQuery("UPDATE tb_user SET cpf = $2 WHERE id_user = $1", [buyer, CPF_OK]);
    let e3 = null;
    try { await Payments.assertPayerDoc("premium", buyer, null); } catch (e) { e3 = e; }
    check("CPF válido no cadastro passa", e3 === null, e3 && e3.message);
    await rawQuery("UPDATE tb_user SET cpf = NULL WHERE id_user = $1", [buyer]);
    let e4 = null;
    try {
      await Payments.assertPayerDoc("store_cart", buyer, null);
      await Payments.assertPayerDoc("premium", null, null);
      await Payments.assertPayerDoc("premium", buyer, { type: "CPF", number: CPF_OK });
    } catch (e) { e4 = e; }
    check("venda intermediada, sem usuário ou com documento informado → não bloqueia", e4 === null, e4 && e4.message);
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
  console.log(`\nnfse-delivery: ${pass} ok, ${fail} falha(s)`);
  process.exit(fail ? 1 : 0);
})();
