// test/seller-onboarding.e2e.js
//
// A4 — conta de recebimento contra Postgres de verdade, com o gateway DUBLADO.
// Segura: menor e sem CPF não abrem conta; dois cliques = uma subconta; o mesmo
// documento não abre duas; recusa do gateway volta para a pessoa corrigir; a
// garantia que falhou é ligada na leitura seguinte; só APROVADO + garantia
// recebe; aviso de conta desconhecida é ignorado; saldos líquidos da comissão.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK. Migrations 700/701
// aplicadas dentro dela se o banco ainda não as tem.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pool = require("../src/databases");
const S = require("../src/services/payments/SellerOnboardingService");

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond === true) { pass++; console.log("  ok   " + label); }
  else { fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
}

/** O serviço abre transação própria; aqui ela vira SAVEPOINT da transação do teste. */
function nestedPool(client) {
  let n = 0;
  const wrapped = {
    async query(sql, params) {
      const t = String(sql).trim().toUpperCase();
      if (t === "BEGIN") { n++; return client.query(`SAVEPOINT sp_${n}`); }
      if (t === "COMMIT") { return client.query(`RELEASE SAVEPOINT sp_${n--}`); }
      if (t === "ROLLBACK") { return client.query(`ROLLBACK TO SAVEPOINT sp_${n--}`); }
      return client.query(sql, params);
    },
    release() {},
  };
  // Consulta solta no pool é autônoma em produção: aqui, um savepoint por consulta
  // (um erro de índice único não pode abortar a transação do teste).
  let q = 0;
  async function solo(sql, params) {
    const sp = `q_${++q}`;
    await client.query(`SAVEPOINT ${sp}`);
    try {
      const r = await client.query(sql, params);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      return r;
    } catch (e) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw e;
    }
  }
  return { query: solo, connect: async () => wrapped };
}

function fakeRail() {
  const st = {
    configured: true,
    calls: [],
    createFail: null,
    escrowFailOnce: false,
    kyc: { id: null, general: "PENDING", documentation: "NOT_SENT", commercialInfo: "APPROVED", bankAccountInfo: "APPROVED" },
    seq: 0,
  };
  const rail = {
    isConfigured: () => st.configured,
    async createSellerAccount(u) {
      st.calls.push(["create", u.cpfCnpj]);
      if (st.createFail) { const e = st.createFail; st.createFail = null; throw e; }
      st.seq++;
      return { accountId: `acc_${st.seq}`, walletId: `wal_${st.seq}`, apiKeyEnc: `v1:sealed_${st.seq}`, status: "PENDING" };
    },
    async configureEscrow(id, { daysToExpire }) {
      st.calls.push(["escrow", id, daysToExpire]);
      if (st.escrowFailOnce) { st.escrowFailOnce = false; throw Object.assign(new Error("x"), { code: "unavailable", statusCode: 502 }); }
      return { enabled: true, daysToExpire };
    },
    async registerSellerWebhook({ sellerApiKeyEnc, url }) {
      st.calls.push(["webhook", sellerApiKeyEnc, url]);
      return { id: "wh_1" };
    },
    async getAccountStatus() {
      st.calls.push(["status"]);
      return { ...st.kyc };
    },
    async listAccountDocuments() {
      st.calls.push(["docs"]);
      return [
        { type: "IDENTIFICATION", title: "Documento com foto", status: "NOT_SENT", onboardingUrl: "https://asaas.test/o/1" },
        { type: "ADDRESS", title: "Comprovante", status: "APPROVED", onboardingUrl: null },
      ];
    },
  };
  return { st, rail };
}

const count = (st, k) => st.calls.filter((c) => c[0] === k).length;
const ENV = { ASAAS_WEBHOOK_TOKEN: "tok", ASAAS_WEBHOOK_URL: "https://api.teste/webhooks/asaas" };

async function seedUser(client, { cpf = null, birth = "1990-05-01", phone = "11987654321" } = {}) {
  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO public.tb_user (id_user, nome, email, senha, data_nascimento, cpf, telefone)
     VALUES ($1, $2, $3, 'x', $4, $5, $6)`,
    [id, "Pessoa Teste", `a4-${id.slice(0, 8)}@teste.local`, birth, cpf, phone]
  );
  return id;
}

const FORM = { postalCode: "01310100", address: "Av. Paulista", addressNumber: "1000", province: "Bela Vista", incomeValueCents: 300000 };

async function expectErr(label, p, status, code) {
  try { await p; check(label, false, "não recusou"); }
  catch (e) { check(label, e.statusCode === status && e.code === code, { status: e.statusCode, code: e.code, msg: e.message }); }
}

(async () => {
  const client = await pool.connect();
  const now = new Date("2026-12-10T15:00:00Z");
  try {
    await client.query("BEGIN");
    const { rows: has } = await client.query("SELECT to_regclass('public.tb_seller_account') AS t");
    if (!has[0].t) {
      await client.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/700_pagamentos_seller_account_escrow.sql"), "utf8"));
      console.log("  (mig 700 aplicada dentro da transação)");
    }
    await client.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/701_pagamentos_seller_onboarding.sql"), "utf8"));
    // O banco local de testes tem um tb_user reduzido; produção tem estas (schema base + mig 188).
    for (const col of ["nome VARCHAR(160)", "senha TEXT", "data_nascimento DATE", "telefone VARCHAR(30)", "cpf CHAR(11) UNIQUE"]) {
      await client.query(`ALTER TABLE public.tb_user ADD COLUMN IF NOT EXISTS ${col}`);
    }

    const db = nestedPool(client);
    const { st, rail } = fakeRail();
    const svc = S.createSellerOnboardingService({ pool: db, rail: () => rail, env: ENV, now: () => now });

    // CPFs válidos e únicos por execução (tb_user.cpf é único).
    const cpfs = [];
    while (cpfs.length < 2) {
      const base = String(crypto.randomInt(100000000, 999999999));
      for (let d1 = 0; d1 < 10; d1++) for (let d2 = 0; d2 < 10; d2++) {
        const c = base + d1 + d2;
        if (S.isValidCpf(c) && !cpfs.includes(c) && cpfs.length < 2) { cpfs.push(c); d1 = 10; break; }
      }
    }

    // 1) Sem conta: prefill, nada no gateway.
    const u1 = await seedUser(client, { cpf: cpfs[0] });
    const v0 = await svc.getMine(u1);
    check("sem conta: account null, prefill com CPF mascarado", v0.account === null && v0.prefill.hasCpf && v0.prefill.isAdult && /^\*\*\*\./.test(v0.prefill.cpfMasked), v0.prefill);
    check("sem conta: nenhuma chamada ao gateway", st.calls.length === 0, st.calls);
    check("sem conta: canReceive false, saldos zerados", v0.canReceive === false && v0.balances.heldCents === 0);

    // 2) Menor de idade e sem CPF.
    const kid = await seedUser(client, { cpf: null, birth: "2009-01-01" });
    await expectErr("menor de 18: 403 underage", svc.start(kid, FORM), 403, "underage");
    const noCpf = await seedUser(client, { cpf: null });
    await expectErr("sem CPF na conta: 409 cpf_required", svc.start(noCpf, FORM), 409, "cpf_required");
    const noBirth = await seedUser(client, { cpf: null, birth: null });
    await expectErr("sem nascimento: 409 birth_date_required", svc.start(noBirth, FORM), 409, "birth_date_required");
    check("recusas não chamaram o gateway", count(st, "create") === 0);

    // 3) Gateway recusa o dado → 422 com a frase dele, nada gravado do outro lado.
    st.createFail = Object.assign(new Error("O CEP informado é inválido."), { name: "AsaasError", statusCode: 400, code: "invalid_postalCode" });
    await expectErr("recusa do gateway → 422 com o código dele", svc.start(u1, FORM), 422, "invalid_postalCode");
    const { rows: r3 } = await client.query("SELECT asaas_account_id FROM tb_seller_account WHERE id_user=$1", [u1]);
    check("recusa: linha reservada sem subconta", r3.length === 1 && r3[0].asaas_account_id === null, r3);

    // 4) Cria: garantia 30 dias, aviso cadastrado, KYC lido, documentos pendentes.
    st.escrowFailOnce = true;
    const v1 = await svc.start(u1, FORM);
    check("criada: AWAITING_DOCS", v1.account && v1.account.status === "AWAITING_DOCS", v1.account);
    check("garantia falhou na criação: escrowEnabled false, canReceive false", v1.account.escrowEnabled === false && v1.canReceive === false);
    check("aviso cadastrado na subconta com a chave selada dela", st.calls.some((c) => c[0] === "webhook" && c[1] === "v1:sealed_1" && c[2] === ENV.ASAAS_WEBHOOK_URL));
    check("documentos: só os não aprovados, com link https", v1.documents.length === 1 && v1.documents[0].onboardingUrl === "https://asaas.test/o/1", v1.documents);
    check("resposta não carrega chave nem documento inteiro", !JSON.stringify(v1).includes("sealed") && !JSON.stringify(v1).includes(cpfs[0]));

    // 5) Segundo clique: idempotente.
    const v2 = await svc.start(u1, FORM);
    check("segundo start: 1 subconta só", count(st, "create") === 2 /* 1 recusada + 1 criada */ && v2.account.status === "AWAITING_DOCS");
    check("leitura seguinte liga a garantia que falhou (30 dias)", v2.account.escrowEnabled === true && st.calls.some((c) => c[0] === "escrow" && c[2] === 30));
    check("aviso não é cadastrado duas vezes", count(st, "webhook") === 1);

    // 6) Mesmo documento em duas pessoas (CNPJ).
    const u2 = await seedUser(client, { cpf: cpfs[1] });
    const u3 = await seedUser(client, { cpf: null });
    const CNPJ = { ...FORM, docType: "CNPJ", cnpj: "11222333000181", companyType: "MEI" };
    const v6 = await svc.start(u2, CNPJ);
    check("CNPJ: conta criada", v6.account && v6.account.docType === "CNPJ" && v6.account.docMasked === "**.***.***/0001-**");
    await expectErr("mesmo CNPJ em outra pessoa: 409 doc_in_use", svc.start(u3, CNPJ), 409, "doc_in_use");

    // 7) Aviso do gateway: aprovação geral → APPROVED → pode receber.
    const ign = await svc.applyAccountStatusEvent({ event: "ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", accountStatus: { id: "acc_desconhecida" } });
    check("aviso de conta desconhecida: ignorado", ign.ignored === true && ign.reason === "account_not_found");
    const ap = await svc.applyAccountStatusEvent({ event: "ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", accountStatus: { id: "acc_1" } });
    check("aviso aprovado: APPROVED", ap.status === "APPROVED", ap);
    const before = st.calls.length;
    const v7 = await svc.getMine(u1);
    check("aprovado + garantia: canReceive", v7.canReceive === true && v7.account.kyc.general === "APPROVED");
    check("aprovado: leitura não consulta KYC nem documentos", st.calls.slice(before).every((c) => c[0] !== "status" && c[0] !== "docs"), st.calls.slice(before));
    const ra = await svc.receivingAccount(db, u1);
    check("receivingAccount devolve carteira e chave SELADA", ra && ra.walletId === "wal_1" && ra.apiKeyEnc === "v1:sealed_1");
    check("receivingAccount de quem não pode receber: null", (await svc.receivingAccount(db, u2)) === null);

    // 8) Reprovação de documento depois: volta a ter o que fazer.
    await svc.applyAccountStatusEvent({ event: "ACCOUNT_STATUS_DOCUMENT_REJECTED", accountStatus: { id: "acc_2", general: "AWAITING_APPROVAL" } });
    const { rows: r8 } = await client.query("SELECT asaas_status, asaas_kyc FROM tb_seller_account WHERE id_user=$1", [u2]);
    check("documento recusado: AWAITING_DOCS", r8[0].asaas_status === "AWAITING_DOCS" && r8[0].asaas_kyc.documentation === "REJECTED", r8[0]);

    // 9) Saldos: líquidos da comissão, por situação, próxima liberação.
    await client.query(
      `INSERT INTO tb_escrow_hold (flow_type, source_id, seller_user_id, buyer_user_id, asaas_payment_id, amount_cents, platform_fee_cents, release_at, status, dispute_opened_at, dispute_reason, resolved_at)
       VALUES ('mm_char_sale','1',$1,$2,'pay_a',5000,500,'2026-12-18T12:00:00Z','HELD',NULL,NULL,NULL),
              ('mm_char_sale','2',$1,$2,'pay_b',3000,0,'2026-12-15T12:00:00Z','HELD',NULL,NULL,NULL),
              ('mm_char_sale','3',$1,$2,'pay_c',2000,0,'2026-12-16T12:00:00Z','DISPUTED',now(),'não chegou',NULL),
              ('mm_char_sale','4',$1,$2,'pay_d',10000,1000,'2026-12-01T12:00:00Z','RELEASED',NULL,NULL,now())`,
      [u1, u2]
    );
    const b = (await svc.getMine(u1)).balances;
    check("em garantia = 4500 + 3000", b.heldCents === 7500, b);
    check("em contestação = 2000", b.disputedCents === 2000, b);
    check("liberado = 9000", b.releasedCents === 9000, b);
    check("próxima liberação = a mais cedo em garantia", b.nextReleaseAt === "2026-12-15T12:00:00.000Z", b.nextReleaseAt);
    check("lista só o que está preso, por data", b.holds.length === 3 && b.holds[0].releaseAt === "2026-12-15T12:00:00.000Z");

    // 10) Ambiente sem trilho: 503 e nenhuma chamada.
    st.configured = false;
    const n0 = st.calls.length;
    const v10 = await svc.getMine(u2);
    check("sem trilho: available false, sem chamadas", v10.available === false && st.calls.length === n0);
    await expectErr("sem trilho: start 503", svc.start(u3, FORM), 503, "not_available");
  } catch (err) {
    fail++;
    console.error("  ERRO", err && err.stack);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
    console.log(`\nseller-onboarding: ${pass} ok, ${fail} falha(s)`);
    process.exit(fail ? 1 : 0);
  }
})();
