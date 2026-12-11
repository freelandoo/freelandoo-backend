// test/escrow-dispute.e2e.js
//
// A5 — garantia de 8 dias contra Postgres de verdade, com o gateway DUBLADO.
// Dia 8 libera (uma ordem só, livro ESCROW_RELEASE); antes do dia 8 nada; contestação congela e só o comprador
// abre, dentro do prazo; vendedor responde uma vez; D-1 sem decisão alerta uma vez; admin decide estorno (sai o
// estorno, uma vez) ou liberação; falha do gateway guarda a decisão e a varredura repete depois de 30 min;
// garantia que ainda não existe / já encerrada / encerrada por estorno; fila do admin.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK. Migrations 700/701/702 aplicadas dentro dela.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pool = require("../src/databases");
const { createEscrowGuard } = require("../src/services/payments/EscrowGuard");
const { createDisputeService } = require("../src/services/payments/DisputeService");

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond === true) { pass++; console.log("  ok   " + label); }
  else { fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
}

/** Os serviços abrem transação própria; aqui ela vira SAVEPOINT da transação do teste. */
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

/** Gateway falso: uma garantia por cobrança. */
function fakeRail() {
  const st = { calls: [], escrow: {}, payment: {}, failFinishOnce: false };
  const rail = {
    async getEscrow(pid) {
      st.calls.push(["getEscrow", pid]);
      return st.escrow[pid] === undefined ? { id: `esc_${pid}`, status: "ACTIVE", finishDate: null } : st.escrow[pid];
    },
    async finishEscrow(eid) {
      st.calls.push(["finish", eid]);
      if (st.failFinishOnce) { st.failFinishOnce = false; throw Object.assign(new Error("gateway fora"), { code: "unavailable", statusCode: 502 }); }
      return { id: eid, status: "DONE" };
    },
    async getPaymentStatus(pid) {
      st.calls.push(["status", pid]);
      const s = st.payment[pid] || "RECEIVED";
      return { status: s, refunding: /REFUND/.test(s) };
    },
    async refund(pid) {
      st.calls.push(["refund", pid]);
      st.payment[pid] = "REFUND_REQUESTED";
      return { id: pid, status: "REFUND_REQUESTED" };
    },
  };
  return { st, rail };
}
const count = (st, k) => st.calls.filter((c) => c[0] === k).length;

async function seedUser(client, nome) {
  const id = crypto.randomUUID();
  await client.query(
    `INSERT INTO public.tb_user (id_user, nome, email, senha) VALUES ($1, $2, $3, 'x')`,
    [id, nome, `a5-${id.slice(0, 8)}@teste.local`]
  );
  return id;
}

async function expectErr(label, p, status, code) {
  try { await p; check(label, false, "não recusou"); }
  catch (e) { check(label, e.statusCode === status && e.code === code, { status: e.statusCode, code: e.code, msg: e.message }); }
}

(async () => {
  const client = await pool.connect();
  const T0 = new Date("2026-12-11T12:00:00Z");
  const H = 3600 * 1000;
  const D = 24 * H;
  try {
    await client.query("BEGIN");
    const mig = (f) => client.query(fs.readFileSync(path.join(__dirname, "../src/databases/migrations", f), "utf8"));
    await mig("700_pagamentos_seller_account_escrow.sql");
    await mig("701_pagamentos_seller_onboarding.sql");
    await mig("702_pagamentos_escrow_dispute.sql");
    for (const col of ["nome VARCHAR(160)", "senha TEXT"]) {
      await client.query(`ALTER TABLE public.tb_user ADD COLUMN IF NOT EXISTS ${col}`);
    }
    // O livro (Projeto B): aplicado aqui se o banco local ainda não tem.
    const { rows: hasL } = await client.query("SELECT to_regclass('public.tb_fin_ledger') AS t");
    if (!hasL[0].t) {
      await client.query("SAVEPOINT ledger_mig");
      try {
        await mig("740_payment_route_tax_ledger.sql");
        await mig("741_fin_ledger_user_uuid.sql");
        await client.query("RELEASE SAVEPOINT ledger_mig");
      } catch (e) {
        await client.query("ROLLBACK TO SAVEPOINT ledger_mig");
        console.log("  (migs 740/741 não aplicam neste banco: " + e.message + ")");
      }
    }
    const { rows: lg } = await client.query("SELECT to_regclass('public.tb_fin_ledger') AS t");
    const hasLedger = !!lg[0].t;
    if (!hasLedger) console.log("  (sem tb_fin_ledger no banco local: a linha do livro não é conferida)");

    const db = nestedPool(client);
    const { st, rail } = fakeRail();
    let now = T0;
    const notes = [];
    const guard = createEscrowGuard({ pool: db, rail: () => rail, now: () => now, notify: (n) => notes.push(n) });
    const svc = createDisputeService({ pool: db, guard: () => guard, now: () => now, notify: (n) => notes.push(n) });

    const buyer = await seedUser(client, "Comprador A5");
    const seller = await seedUser(client, "Vendedor A5");
    const other = await seedUser(client, "Outra Pessoa");
    const admin = await seedUser(client, "Admin A5");
    const doc = String(crypto.randomInt(10000000000, 99999999999));
    await client.query(
      `INSERT INTO public.tb_seller_account (id_user, asaas_account_id, asaas_wallet_id, asaas_api_key_enc, asaas_status,
         escrow_enabled, escrow_days_to_expire, doc_number, doc_type)
       VALUES ($1, $2, $3, 'v1:selada', 'APPROVED', true, 30, $4, 'CPF')`,
      [seller, `acc_${doc}`, `wal_${doc}`, doc]
    );

    const tag = crypto.randomUUID().slice(0, 8);
    async function hold(name, releaseAt, extra = {}) {
      const { rows } = await client.query(
        `INSERT INTO public.tb_escrow_hold (flow_type, source_id, seller_user_id, buyer_user_id, asaas_payment_id,
           amount_cents, platform_fee_cents, release_at, created_at)
         VALUES ('profile_product_order', $1, $2, $3, $4, 5000, 500, $5, $6) RETURNING id_hold, asaas_payment_id`,
        [`${tag}-${name}`, seller, buyer, `pay_${tag}_${name}`, releaseAt, extra.createdAt || new Date(releaseAt.getTime() - 8 * D)]
      );
      return rows[0];
    }
    const status = async (id) => (await client.query("SELECT * FROM public.tb_escrow_hold WHERE id_hold = $1", [id])).rows[0];

    // ── 1. Dia 8 libera; antes do dia 8 nada ─────────────────────────────────
    console.log("1. dia 8");
    const A = await hold("A", new Date(T0.getTime() - H));
    const B = await hold("B", new Date(T0.getTime() + 2 * D));
    let r = await guard.runDue();
    let a = await status(A.id_hold);
    check("A vencida → RELEASED", a.status === "RELEASED" && !!a.resolved_at, a.status);
    check("uma ordem de liberação, com o id da garantia", count(st, "finish") === 1 && st.calls.find((c) => c[0] === "finish")[1] === `esc_${A.asaas_payment_id}`);
    check("id da garantia carimbado", a.asaas_escrow_id === `esc_${A.asaas_payment_id}`);
    check("B (dia 8 não chegou) segue HELD", (await status(B.id_hold)).status === "HELD");
    check("runDue conta 1 liberada", r.released === 1, r);
    if (hasLedger) {
      const { rows: L } = await client.query(
        "SELECT * FROM public.tb_fin_ledger WHERE entry_kind = 'ESCROW_RELEASE' AND source_id = $1", [`${tag}-A`]);
      check("livro: ESCROW_RELEASE com terceiro = 5000 − 500", L.length === 1 && Number(L[0].third_party_amount_cents) === 4500 && Number(L[0].tax_provision_cents) === 0, L[0]);
    }
    await guard.runDue();
    check("segunda volta não manda nova ordem", count(st, "finish") === 1);

    // ── 2. Contestação ───────────────────────────────────────────────────────
    console.log("2. contestação");
    await expectErr("motivo curto → 422", svc.openDispute(buyer, B.id_hold, { reason: "ruim" }), 422, "reason_too_short");
    await expectErr("quem não comprou → 404", svc.openDispute(other, B.id_hold, { reason: "não recebi o produto" }), 404, "not_found");
    await expectErr("garantia já liberada → 409", svc.openDispute(buyer, A.id_hold, { reason: "não recebi o produto" }), 409, "not_in_guarantee");
    const opened = await svc.openDispute(buyer, B.id_hold, { reason: "  não recebi   o produto  " });
    check("abre → DISPUTED, motivo limpo", opened.status === "DISPUTED" && opened.dispute_reason === "não recebi o produto");
    check("prazo do vendedor = +48 h", opened.seller_response_due_at === new Date(T0.getTime() + 48 * H).toISOString());
    check("vendedor avisado", notes.some((n) => n.type === "escrow_dispute_opened" && n.recipient_user_id === seller));
    await expectErr("abrir de novo → 409", svc.openDispute(buyer, B.id_hold, { reason: "não recebi o produto" }), 409, "already_disputed");
    const C = await hold("C", new Date(T0.getTime() - 1000));
    await expectErr("fora do prazo → 409", svc.openDispute(buyer, C.id_hold, { reason: "não recebi o produto" }), 409, "window_closed");

    await expectErr("comprador não responde como vendedor → 404", svc.respond(buyer, B.id_hold, { text: "x" }), 404, "not_found");
    await expectErr("resposta vazia → 422", svc.respond(seller, B.id_hold, { text: "   " }), 422, "response_empty");
    const ans = await svc.respond(seller, B.id_hold, { text: "Enviei pelos Correios, código AB123" });
    check("vendedor responde", !!ans.seller_responded_at && ans.can_respond === false);
    await expectErr("responder de novo → 409", svc.respond(seller, B.id_hold, { text: "de novo" }), 409, "already_answered");

    // Passa do dia 8 com a contestação aberta: não libera.
    const finishBefore = count(st, "finish");
    now = new Date(T0.getTime() + 3 * D);
    r = await guard.runDue();
    check("contestação aberta segura o dinheiro no dia 8", (await status(B.id_hold)).status === "DISPUTED" && count(st, "finish") === finishBefore + 1 /* só a C */);
    check("C (sem contestação) liberou", (await status(C.id_hold)).status === "RELEASED");

    // ── 3. Alertas ───────────────────────────────────────────────────────────
    console.log("3. alertas");
    const E = await hold("E", new Date(now.getTime() + 10 * H));
    await svc.openDispute(buyer, E.id_hold, { reason: "produto veio quebrado" });
    let al = await guard.raiseAlerts(now);
    check("D-1 sem decisão → alerta (E; a B já foi avisada na volta anterior)", al.d1 === 1, al);
    al = await guard.raiseAlerts(now);
    check("alerta sai uma vez só", al.d1 === 0, al);
    const F = await hold("F", new Date(now.getTime() + 5 * D), { createdAt: new Date(now.getTime() - 28 * D) });
    await svc.openDispute(buyer, F.id_hold, { reason: "produto diferente do anúncio" });
    al = await guard.raiseAlerts(now);
    check("perto do vencimento no gateway → alerta crítico", al.expiry === 1, al);

    // ── 4. Decisão: estorno ──────────────────────────────────────────────────
    console.log("4. decisão");
    await expectErr("decisão inválida → 422", svc.decide(admin, B.id_hold, { decision: "TALVEZ" }), 422, "invalid_decision");
    const dec = await svc.decide(admin, B.id_hold, { decision: "refund", note: "sem prova de envio" });
    const b = await status(B.id_hold);
    check("estorno executado → REFUNDED", dec.executed === true && b.status === "REFUNDED" && b.decision === "REFUND" && b.resolved_by === admin, { dec, s: b.status });
    check("um estorno pedido ao gateway", count(st, "refund") === 1);
    check("as duas partes avisadas", ["escrow_dispute_decided"].every((t) => notes.filter((n) => n.type === t).length === 2));
    await expectErr("decidir de novo → 409", svc.decide(admin, B.id_hold, { decision: "RELEASE" }), 409, "not_disputed");

    // Estorno já pedido (o COMMIT anterior falhou): não pede de novo.
    const G = await hold("G", new Date(now.getTime() + D));
    await svc.openDispute(buyer, G.id_hold, { reason: "não recebi o produto" });
    st.payment[G.asaas_payment_id] = "REFUND_IN_PROGRESS";
    await svc.decide(admin, G.id_hold, { decision: "REFUND" });
    check("estorno já em curso no gateway: fecha sem pedir outro", (await status(G.id_hold)).status === "REFUNDED" && count(st, "refund") === 1);

    // ── 5. Decisão: liberar, com o gateway caindo ────────────────────────────
    console.log("5. falha do gateway");
    st.failFinishOnce = true;
    const decE = await svc.decide(admin, E.id_hold, { decision: "RELEASE" });
    let e = await status(E.id_hold);
    check("gateway caiu: decisão gravada, garantia segue DISPUTED", decE.executed === false && e.status === "DISPUTED" && e.decision === "RELEASE" && e.attempts === 1 && /unavailable/.test(e.last_error || ""), { decE, e: e.status });
    const q1 = await svc.adminQueue();
    check("fila do admin mostra a pendência", q1.some((x) => x.id_hold === Number(E.id_hold) && x.decision === "RELEASE" && x.last_error));
    await guard.runDue();
    check("antes de 30 min não tenta de novo", (await status(E.id_hold)).status === "DISPUTED");
    now = new Date(now.getTime() + 31 * 60 * 1000);
    await guard.runDue();
    e = await status(E.id_hold);
    check("depois de 30 min a varredura executa a decisão", e.status === "RELEASED" && e.last_error === null);

    // ── 6. Estados do gateway ────────────────────────────────────────────────
    console.log("6. estados do gateway");
    const J = await hold("J", new Date(now.getTime() - H));
    st.escrow[J.asaas_payment_id] = null;
    await guard.executeHold(J.id_hold);
    let j = await status(J.id_hold);
    check("garantia ainda não existe (S5): segue HELD com erro", j.status === "HELD" && /escrow_not_found/.test(j.last_error || ""));
    check("…e aparece na fila do admin", (await svc.adminQueue()).some((x) => x.id_hold === Number(J.id_hold)));
    const K = await hold("K", new Date(now.getTime() - H));
    st.escrow[K.asaas_payment_id] = { id: "esc_K", status: "DONE", finishDate: "2026-12-12", finishReason: "FINISHED_BY_PLATFORM" };
    const fK = count(st, "finish");
    await guard.executeHold(K.id_hold);
    check("já liberada no gateway: fecha sem nova ordem", (await status(K.id_hold)).status === "RELEASED" && count(st, "finish") === fK);
    const L2 = await hold("L", new Date(now.getTime() - H));
    st.escrow[L2.asaas_payment_id] = { id: "esc_L", status: "CANCELLED", finishDate: "2026-12-12", finishReason: "PAYMENT_REFUNDED" };
    await guard.executeHold(L2.id_hold);
    check("encerrada por estorno: não marca liberada", (await status(L2.id_hold)).status === "HELD");

    // ── 7. Listas ────────────────────────────────────────────────────────────
    console.log("7. listas");
    const mine = await svc.listMine(buyer, "buyer");
    const fItem = mine.find((x) => x.id_hold === Number(F.id_hold));
    check("comprador vê as compras, sem id do gateway", mine.length >= 8 && !("asaas_payment_id" in mine[0]) && fItem.role === "buyer");
    const sales = await svc.listMine(seller, "seller");
    check("vendedor vê F como contestada e pode responder", sales.find((x) => x.id_hold === Number(F.id_hold)).can_respond === true);
    check("ninguém mais vê", (await svc.listMine(other, "buyer")).length === 0);
  } catch (err) {
    fail++;
    console.error("ERRO", err);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
    console.log(`\n${pass} ok, ${fail} falhas`);
    process.exit(fail ? 1 : 0);
  }
})();
