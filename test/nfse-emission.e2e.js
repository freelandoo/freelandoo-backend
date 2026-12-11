// test/nfse-emission.e2e.js
//
// Emissão automática de NFS-e (Projeto B, B11) contra o Postgres local e uma Sefin FALSA com mTLS de verdade
// (https com requestCert: sem o certificado do cliente a conexão é recusada). Certificado autoassinado gerado aqui
// (test/helpers/nfseTestCert.js), que faz papel de A1 da empresa, de certificado do servidor e de AC confiável.
//
// Cobre: chave nasce desligada e não liga sem prontidão; prestador e códigos pela tela; varredura emite (ISSUED com
// número/chave/XML), recusa (ERROR com a mensagem da Sefin), não mexe em EXPORTED, sem documento nem categoria sem
// código; idempotência (segunda varredura não reenvia; resposta perdida é recuperada por GET /dps sem POST em
// dobro); reenviar; estorno total cancela a nota emitida pelo evento e101101; homologação não varre e a nota de
// teste não toca a fila; trava de papel.
//
// ⚠️ SEM COMMIT: mesmo arnês do nfse-queue.e2e.js — tudo em ROLLBACK.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const zlib = require("zlib");
const express = require("express");
const pool = require("../src/databases");
const { record, reverse } = require("../src/services/finance/LedgerService");
const Sign = require("../src/services/finance/nfse/xmlSign");
const Emission = require("../src/services/finance/nfse/NfseEmissionService");
const { makeTestCert } = require("./helpers/nfseTestCert");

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

const CNPJ = "12345678000195";
const CPF_OK = "52998224725";
const CPF_RECUSA = "11144477735"; // a Sefin falsa recusa este tomador
const CPF_PERDIDA = "39053344705"; // a Sefin falsa emite mas "perde" a resposta (503) na 1ª vez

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

  const savedEnv = {};
  const setEnv = (o) => { for (const [k, v] of Object.entries(o)) { if (!(k in savedEnv)) savedEnv[k] = process.env[k]; if (v === null) delete process.env[k]; else process.env[k] = v; } Emission._resetCertCache(); };

  let server;
  let sefin;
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
    const { rows: c743 } = await rawQuery(
      "SELECT 1 FROM information_schema.columns WHERE table_name='tb_fin_nfse_queue' AND column_name='taker_doc'");
    if (!c743.length) await rawQuery(mig("743_fin_nfse_queue_taker.sql"));
    await rawQuery(mig("747_fin_nfse_emission.sql"));
    await rawQuery(mig("747_fin_nfse_emission.sql")); // idempotente
    await rawQuery("UPDATE tb_fin_nfse_issuer SET cnpj = NULL, legal_name = NULL WHERE id = 1");
    await rawQuery(mig("748_fin_nfse_issuer_default.sql"));
    const { rows: iss } = await rawQuery("SELECT cnpj, legal_name, needs_accountant, municipio_ibge FROM tb_fin_nfse_issuer WHERE id = 1");
    const iss0 = iss[0];
    await rawQuery("UPDATE tb_fin_nfse_issuer SET cnpj = '11222333000181' WHERE id = 1");
    await rawQuery(mig("748_fin_nfse_issuer_default.sql"));
    const { rows: iss2 } = await rawQuery("SELECT cnpj FROM tb_fin_nfse_issuer WHERE id = 1");
    await rawQuery("UPDATE tb_fin_nfse_issuer SET cnpj = NULL, legal_name = NULL WHERE id = 1");
    console.log("  (migs 740/741/188/743/747 conferidas dentro da transação)");
    // Base limpa para a fila: o teste conta o que a varredura fez.
    await rawQuery("UPDATE tb_fin_nfse_queue SET status = 'CANCELED' WHERE status IN ('PENDING','ERROR')");
    await rawQuery("UPDATE tb_tax_stream SET nfse_service_code = NULL");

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

    // ── Sefin falsa com mTLS ──────────────────────────────────────────────
    const tc = makeTestCert({ cnpj: CNPJ });
    const calls = [];
    const issuedByDps = new Map();
    const byKey = new Map();
    let seq = 0;
    let lostOnce = true;
    let refuseAll = true; // até o reenviar
    const nfseXml = (key, n) => `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infNFSe Id="NFS${key}"><nNFSe>${n}</nNFSe><dhProc>2026-12-11T10:00:00-03:00</dhProc><cStat>100</cStat></infNFSe></NFSe>`;
    const send = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    sefin = https.createServer({ key: tc.keyPem, cert: tc.certPem, ca: [tc.certPem], requestCert: true, rejectUnauthorized: true }, (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const peer = req.socket.getPeerCertificate();
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        const p = req.url.replace(/^\/SefinNacional/, "");
        calls.push({ method: req.method, path: p, peerCn: peer && peer.subject && peer.subject.CN, body });
        if (req.method === "POST" && p === "/nfse") {
          const xml = zlib.gunzipSync(Buffer.from(body.dpsXmlGZipB64, "base64")).toString();
          const v = Sign.verifySignedXml(xml);
          if (!v.ok) return send(res, 400, { erros: [{ Codigo: "E9999", Descricao: "assinatura inválida " + v.reason }] });
          const cpf = /<toma><CPF>(\d+)<\/CPF>/.exec(xml)?.[1];
          if (refuseAll && cpf === CPF_RECUSA) return send(res, 400, { erros: [{ Codigo: "E0840", Descricao: "Tomador não encontrado no CPF", Complemento: cpf }] });
          if (issuedByDps.has(v.id)) return send(res, 400, { erros: [{ Codigo: "E0014", Descricao: "DPS já utilizada" }] });
          const key = String(++seq).padStart(50, "7");
          issuedByDps.set(v.id, key);
          byKey.set(key, { n: 1000 + seq, xml });
          if (cpf === CPF_PERDIDA && lostOnce) { lostOnce = false; return send(res, 503, { message: "gateway timeout" }); }
          return send(res, 201, { chaveAcesso: key, idDps: v.id, nfseXmlGZipB64: zlib.gzipSync(nfseXml(key, 1000 + seq)).toString("base64") });
        }
        let m = /^\/dps\/(DPS\d{42})$/.exec(p);
        if (req.method === "GET" && m) return issuedByDps.has(m[1]) ? send(res, 200, { chaveAcesso: issuedByDps.get(m[1]) }) : send(res, 404, { erros: [{ Codigo: "E404", Descricao: "não encontrada" }] });
        m = /^\/nfse\/(\d{50})$/.exec(p);
        if (req.method === "GET" && m) {
          const it = byKey.get(m[1]);
          return it ? send(res, 200, { chaveAcesso: m[1], nfseXmlGZipB64: zlib.gzipSync(nfseXml(m[1], it.n)).toString("base64") }) : send(res, 404, {});
        }
        m = /^\/nfse\/(\d{50})\/eventos$/.exec(p);
        if (req.method === "POST" && m) {
          const xml = zlib.gunzipSync(Buffer.from(body.pedidoRegistroEventoXmlGZipB64, "base64")).toString();
          const v = Sign.verifySignedXml(xml);
          if (!v.ok || v.id !== `PRE${m[1]}101101`) return send(res, 400, { erros: [{ Codigo: "E1235", Descricao: "evento inválido" }] });
          return send(res, 200, { eventoXmlGZipB64: zlib.gzipSync(`<evento>${m[1]}</evento>`).toString("base64") });
        }
        return send(res, 404, {});
      });
    });
    await new Promise((r) => sefin.listen(0, "127.0.0.1", r));
    const sefinUrl = `https://127.0.0.1:${sefin.address().port}/SefinNacional`;

    check("748: PJ CODEWORKS como prestador padrão, a confirmar, sem município", iss0.cnpj === "66276281000118" && /CODEWORKS/.test(iss0.legal_name) && iss0.needs_accountant === true && iss0.municipio_ibge === null, iss0);
    check("748 não sobrescreve CNPJ já preenchido", iss2[0].cnpj === "11222333000181", iss2[0]);

    // mTLS de verdade: sem o certificado do cliente o servidor recusa.
    const noCert = await new Promise((resolve) => {
      const r = https.request(`${sefinUrl}/nfse`, { method: "GET", ca: [tc.certPem] }, (res) => resolve("respondeu " + res.statusCode));
      r.on("error", (e) => resolve("erro " + (e.code || e.message)));
      r.end();
    });
    check("Sefin falsa recusa conexão sem certificado de cliente", noCert.startsWith("erro"), noCert);

    // ── App ──────────────────────────────────────────────────────────────
    const { rows: adm } = await rawQuery(
      `SELECT ur.id_user FROM tb_user_role ur JOIN tb_role r ON r.id_role = ur.id_role
        WHERE r.desc_role = 'Administrator' AND ur.is_active AND r.is_active LIMIT 1`);
    if (!adm.length) throw new Error("nenhum Administrator no banco local");
    const { signSession } = require("../src/utils/sessionToken");
    const adminTok = signSession({ id_user: adm[0].id_user, email: "admin@freelandoo.test" });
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
      await serial(async () => {});
      return { status: res.status, body: json };
    };

    setEnv({ NFSE_CERT_PFX_BASE64: null, NFSE_CERT_PATH: null, NFSE_CERT_PASSWORD: null, NFSE_AMBIENTE: "producao", NFSE_API_BASE_URL: sefinUrl, NFSE_CA_PEM_BASE64: Buffer.from(tc.certPem).toString("base64"), NFSE_SIGN_ALG: null });

    // ── Chave desligada e prontidão ─────────────────────────────────────
    check("conta comum → 403", (await call("GET", "/nfse/emissao", undefined, userTok)).status === 403);
    let st = await call("GET", "/nfse/emissao");
    const codes = (x) => (x.body.blocking || []).map((b) => b.code);
    check("chave nasce desligada", st.status === 200 && st.body.on === false && st.body.sweeperActive === false, st.body && st.body.on);
    check("prontidão aponta município, certificado e código de serviço", ["issuer_municipio", "cert_missing", "no_service_code"].every((c) => codes(st).includes(c)), codes(st));
    let sw = await call("PUT", "/nfse/emissao/chave", { on: true });
    check("não liga sem prontidão (409 com a lista)", sw.status === 409 && sw.body.error === "not_ready" && Array.isArray(sw.body.blocking), sw.body);
    check("varredura com a chave desligada não faz nada", (await Emission.sweep(pool)).skipped === "off");

    // Prestador e códigos pela tela.
    check("prestador recusa município com 6 dígitos", (await call("PUT", "/nfse/emissao/prestador", { municipio_ibge: "355030" })).status === 400);
    const pr = await call("PUT", "/nfse/emissao/prestador", { cnpj: "12.345.678/0001-95", municipio_ibge: "3550308", im: "998877", tot_trib_sn_pct: "6,00" });
    check("prestador gravado", pr.status === 200 && pr.body.issuer.cnpj === CNPJ && pr.body.issuer.municipio_ibge === "3550308" && pr.body.issuer.tot_trib_sn_pct === 6, pr.body && pr.body.issuer);
    check("categoria recusa código nacional torto", (await call("PUT", "/streams/DIGITAL_LICENSE", { nfse_service_code: "1.05" })).status === 400);
    const sc = await call("PUT", "/streams/DIGITAL_LICENSE", { nfse_service_code: "01.05.01", nfse_municipal_code: "001" });
    check("código nacional e municipal da categoria", sc.status === 200 && sc.body.stream.nfse_service_code === "01.05.01" && sc.body.stream.nfse_municipal_code === "001", sc.body);

    setEnv({ NFSE_CERT_PFX_BASE64: tc.pfx.toString("base64"), NFSE_CERT_PASSWORD: "errada" });
    st = await call("GET", "/nfse/emissao");
    check("senha errada do certificado aparece na prontidão", codes(st).includes("cert_invalid"), st.body.blocking);
    setEnv({ NFSE_CERT_PASSWORD: tc.password });
    st = await call("GET", "/nfse/emissao");
    check("pronto com certificado, prestador e código", st.body.ready === true && st.body.certificate.cnpj === CNPJ, { b: st.body.blocking, c: st.body.certificate });
    check("aviso de categoria/prestador provisório continua", (st.body.warnings || []).some((w) => w.code === "issuer_provisional"));

    // ── Vendas na fila ──────────────────────────────────────────────────
    const db = { query: guarded };
    const { rows: buyers } = await rawQuery("SELECT id_user FROM tb_user LIMIT 1");
    const buyer = buyers[0].id_user;
    await rawQuery("UPDATE tb_user SET nome = 'Comprador Cadastro' WHERE id_user = $1", [buyer]);
    const at = new Date("2026-12-10T15:00:00Z");
    const tag = crypto.randomUUID().slice(0, 8);
    const sale = (id, o) => record(db, { entryKind: "SALE", rail: "mp", occurredAt: at, gatewayFeeCents: 50, thirdPartyCents: 0, flowType: "polen_purchase", sourceId: `b11-${id}-${tag}`, revenueStream: "DIGITAL_LICENSE", grossCents: 1990, buyerUserId: buyer, ...o });
    const ok = await sale("ok", { takerDoc: CPF_OK, takerName: "Tomadora Boa" });
    const noName = await sale("noname", { takerDoc: "86288366757" }); // nome vem do cadastro
    const recusa = await sale("recusa", { takerDoc: CPF_RECUSA, takerName: "Recusado" });
    const perdida = await sale("perdida", { takerDoc: CPF_PERDIDA, takerName: "Resposta Perdida" });
    const semDoc = await record(db, { entryKind: "SALE", rail: "mp", occurredAt: at, gatewayFeeCents: 0, thirdPartyCents: 0, flowType: "xp_boost", sourceId: `b11-semdoc-${tag}`, revenueStream: "DIGITAL_LICENSE", grossCents: 990 });
    const semCodigo = await record(db, { entryKind: "SALE", rail: "mp", occurredAt: at, gatewayFeeCents: 0, thirdPartyCents: 0, flowType: "ads_topup", sourceId: `b11-ads-${tag}`, revenueStream: "ADS", grossCents: 5000, takerDoc: CPF_OK, takerName: "Anunciante" });
    const exportada = await sale("exp", { takerDoc: CPF_OK, takerName: "Já Exportada" });
    await rawQuery("UPDATE tb_fin_nfse_queue SET status = 'EXPORTED', exported_at = now() WHERE id_ledger = $1", [exportada.entry.id_ledger]);
    const q = async (x) => (await rawQuery("SELECT * FROM tb_fin_nfse_queue WHERE id_ledger = $1", [x.entry.id_ledger])).rows[0];

    sw = await call("PUT", "/nfse/emissao/chave", { on: true });
    check("liga a chave com prontidão completa", sw.status === 200 && sw.body.on === true && sw.body.sweeperActive === true, sw.body && { on: sw.body.on, b: sw.body.blocking });

    let r1 = await call("POST", "/nfse/emissao/varrer");
    check("1ª varredura: 2 emitidas, 1 recusada, 1 para tentar de novo", r1.status === 200 && r1.body.issued === 2 && r1.body.rejected === 1 && r1.body.retry === 1, r1.body);
    const qOk = await q(ok);
    check("emitida: ISSUED com número, chave, XML e ambiente", qOk.status === "ISSUED" && /^\d+$/.test(qOk.nfse_number) && /^\d{50}$/.test(qOk.access_key) && qOk.nfse_xml.includes("<nNFSe>") && qOk.emission_env === "producao" && qOk.emission_state === "DONE" && !!qOk.issued_at, qOk);
    check("DPS reservada com série de produção e Id de 45", qOk.dps_serie === "1" && /^DPS3550308212345678000195/.test(qOk.dps_id) && qOk.dps_id.length === 45, qOk.dps_id);
    const posts = calls.filter((c) => c.method === "POST" && c.path === "/nfse");
    check("toda chamada levou o certificado do cliente (mTLS)", calls.every((c) => c.peerCn === `EMPRESA TESTE:${CNPJ}`));
    const sentOk = zlib.gunzipSync(Buffer.from(posts[0].body.dpsXmlGZipB64, "base64")).toString();
    check("DPS enviada: produção, prestador, tomador, código e valor", /<tpAmb>1<\/tpAmb>/.test(sentOk) && /<CNPJ>12345678000195<\/CNPJ><IM>998877<\/IM>/.test(sentOk) && /<CPF>52998224725<\/CPF><xNome>Tomadora Boa<\/xNome>/.test(sentOk) && /<cTribNac>010501<\/cTribNac><cTribMun>001<\/cTribMun>/.test(sentOk) && /<vServ>19.90<\/vServ>/.test(sentOk) && /<pTotTribSN>6.00<\/pTotTribSN>/.test(sentOk));
    const qNoName = await q(noName);
    const sentNoName = posts.map((c) => zlib.gunzipSync(Buffer.from(c.body.dpsXmlGZipB64, "base64")).toString()).find((x) => x.includes("86288366757"));
    check("sem nome no pagamento → nome do cadastro", qNoName.status === "ISSUED" && /<xNome>Comprador Cadastro<\/xNome>/.test(sentNoName || ""), qNoName.status);
    const qRec = await q(recusa);
    check("recusa da Sefin → ERROR com a mensagem", qRec.status === "ERROR" && qRec.emission_state === "REJECTED" && /E0840: Tomador não encontrado no CPF/.test(qRec.error), qRec.error);
    const qPer = await q(perdida);
    check("resposta perdida (503) → PENDING em RETRY com próxima tentativa", qPer.status === "PENDING" && qPer.emission_state === "RETRY" && qPer.next_attempt_at > new Date() && qPer.emission_attempts === 1, { s: qPer.status, e: qPer.emission_state, a: qPer.emission_attempts });
    check("sem documento não é enviada", (await q(semDoc)).status === "PENDING" && (await q(semDoc)).emission_attempts === 0);
    check("categoria sem código não é enviada", (await q(semCodigo)).status === "PENDING" && (await q(semCodigo)).emission_attempts === 0);
    check("EXPORTED não é emitida (contador cuida)", (await q(exportada)).status === "EXPORTED" && (await q(exportada)).emission_attempts === 0);

    // Idempotência e recuperação.
    const postsBefore = calls.filter((c) => c.method === "POST" && c.path === "/nfse").length;
    const r2 = await Emission.sweep(pool);
    check("2ª varredura antes da hora não reenvia nada", r2.issued === 0 && r2.retry === 0 && calls.filter((c) => c.method === "POST" && c.path === "/nfse").length === postsBefore, r2);
    await rawQuery("UPDATE tb_fin_nfse_queue SET next_attempt_at = now() - interval '1 minute' WHERE id_ledger = $1", [perdida.entry.id_ledger]);
    const r3 = await Emission.sweep(pool);
    const qPer2 = await q(perdida);
    check("resposta perdida recuperada por GET /dps, sem POST em dobro", r3.issued === 1 && r3.results[0].recovered === true && qPer2.status === "ISSUED" && qPer2.access_key === issuedByDps.get(qPer2.dps_id) && calls.filter((c) => c.method === "POST" && c.path === "/nfse").length === postsBefore, { r3: r3.results, s: qPer2.status });

    // Reenviar.
    check("reenviar nota que não está com erro → 409", (await call("POST", `/nfse/${qOk.id_nfse}/reenviar`)).status === 409);
    refuseAll = false;
    const re = await call("POST", `/nfse/${qRec.id_nfse}/reenviar`);
    check("reenviar volta a nota com erro para PENDING", re.status === 200 && re.body.item.status === "PENDING", re.body);
    const r4 = await Emission.sweep(pool);
    const qRec2 = await q(recusa);
    check("depois de reenviar, a nota sai", r4.issued === 1 && qRec2.status === "ISSUED" && qRec2.error === null && qRec2.dps_id === qRec.dps_id, { r4: r4.issued, s: qRec2.status });

    // Estorno total → cancelamento pelo evento.
    await reverse(db, { flowType: "polen_purchase", sourceId: `b11-ok-${tag}`, refundCents: 1000, refundSourceId: `b11-ok-${tag}-p1` });
    check("estorno parcial não pede cancelamento", (await q(ok)).cancel_status === null);
    await reverse(db, { flowType: "polen_purchase", sourceId: `b11-ok-${tag}`, refundCents: 990, refundSourceId: `b11-ok-${tag}-p2` });
    const qc = await q(ok);
    check("estorno total marca o pedido de cancelamento", qc.status === "ISSUED" && qc.cancel_status === "PENDING", { s: qc.status, c: qc.cancel_status });
    const r5 = await Emission.sweep(pool);
    const qc2 = await q(ok);
    const evtCall = calls.find((c) => c.method === "POST" && /\/eventos$/.test(c.path));
    check("varredura manda o evento e101101 assinado e cancela", r5.canceled === 1 && qc2.status === "CANCELED" && qc2.cancel_status === "DONE" && qc2.canceled_at && evtCall && evtCall.path === `/nfse/${qc.access_key}/eventos`, { r5: r5.canceled, s: qc2.status });

    // Lista do mês com o estado da emissão.
    const lst = await call("GET", "/nfse?month=2026-12");
    const it = (lst.body.items || []).find((x) => x.idLedger === Number(qPer2.id_ledger));
    check("lista do mês traz chave e estado da emissão", lst.status === 200 && it && it.accessKey === qPer2.access_key && it.emissionState === "DONE" && it.emissionEnv === "producao", it);
    st = await call("GET", "/nfse/emissao");
    check("painel conta emitidas pela API e pendentes", st.body.counts.issued_api >= 3 && st.body.counts.pending_ready >= 1, st.body.counts);

    // Homologação: não varre; nota de teste não toca a fila.
    setEnv({ NFSE_AMBIENTE: "homologacao" });
    check("homologação: varredura não roda", (await Emission.sweep(pool)).skipped === "homologacao");
    const before = (await rawQuery("SELECT count(*)::int AS n FROM tb_fin_nfse_queue WHERE status = 'ISSUED'")).rows[0].n;
    const t1 = await call("POST", "/nfse/emissao/teste", { takerDoc: CPF_OK, takerName: "Teste Homologação", cancel: true });
    const lastPost = calls.filter((c) => c.method === "POST" && c.path === "/nfse").pop();
    const sentTest = zlib.gunzipSync(Buffer.from(lastPost.body.dpsXmlGZipB64, "base64")).toString();
    check("nota de teste emitida e cancelada em homologação", t1.status === 200 && t1.body.ok === true && t1.body.canceled === true && /^\d{50}$/.test(t1.body.accessKey), t1.body);
    check("nota de teste: tpAmb 2 e série de homologação", /<tpAmb>2<\/tpAmb>/.test(sentTest) && /<serie>900<\/serie>/.test(sentTest));
    check("nota de teste não mexe na fila", (await rawQuery("SELECT count(*)::int AS n FROM tb_fin_nfse_queue WHERE status = 'ISSUED'")).rows[0].n === before);
    setEnv({ NFSE_AMBIENTE: "producao" });
    check("nota de teste recusada em produção", (await call("POST", "/nfse/emissao/teste", { takerDoc: CPF_OK })).status === 409);

    // Desligar.
    sw = await call("PUT", "/nfse/emissao/chave", { on: false });
    check("desliga a chave", sw.status === 200 && sw.body.on === false);
    check("desligada: varredura para", (await Emission.sweep(pool)).skipped === "off");
    check("conta comum não liga → 403", (await call("PUT", "/nfse/emissao/chave", { on: true }, userTok)).status === 403);
  } catch (err) {
    fail++;
    console.error("  ERRO", err);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (server) server.close();
    if (sefin) sefin.close();
    await rawQuery("ROLLBACK").catch(() => {});
    pool.query = origQuery;
    pool.connect = origConnect;
    client.release();
    await pool.end().catch(() => {});
  }
  console.log(`\nnfse-emission: ${pass} ok, ${fail} falha(s)`);
  process.exit(fail ? 1 : 0);
})();
