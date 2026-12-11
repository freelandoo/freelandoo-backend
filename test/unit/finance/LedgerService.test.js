// test/unit/finance/LedgerService.test.js
// Livro financeiro com um cliente pg FALSO (sem banco): idempotência do
// record, sinais, base zero da comissão 0% e estorno espelhando a venda.
// A trigger de imutabilidade é provada contra Postgres de verdade em
// test/fin-ledger.e2e.js.
const test = require("node:test");
const assert = require("node:assert");

const { record, reverse } = require("../../../src/services/finance/LedgerService");

/** Cliente que entende só as consultas do LedgerService/TaxEngine. */
function fakeClient({ users = {}, anexo = "III", profile = { id_tax_profile: 7, regime: "SIMPLES_NACIONAL", valid_from: "2026-01-01", valid_to: null, rate_source: "SIMPLES_EFFECTIVE", rate_override: null } } = {}) {
  const rows = [];
  let seq = 0;
  const calls = { insert: 0 };
  const queue = [];
  return {
    rows,
    queue,
    calls,
    async query(sql, params = []) {
      if (/FROM public\.tb_tax_profile/.test(sql)) return { rows: profile ? [profile] : [] };
      if (/FROM public\.tb_tax_stream/.test(sql)) return { rows: [{ simples_anexo: anexo }] };
      if (/WITH m AS/.test(sql)) return { rows: [{ rbt12: "0", payroll: "0" }] };
      if (/^\s*SELECT \* FROM public\.tb_fin_ledger WHERE entry_kind/.test(sql)) {
        const [k, f, s] = params;
        return { rows: rows.filter((r) => r.entry_kind === k && r.flow_type === f && r.source_id === s) };
      }
      if (/INSERT INTO public\.tb_fin_ledger/.test(sql)) {
        calls.insert++;
        const cols = sql.match(/\(([\s\S]*?)\)\s*VALUES/)[1].split(",").map((c) => c.trim());
        const row = { id_ledger: ++seq };
        cols.forEach((c, idx) => { row[c] = params[idx]; });
        if (rows.some((r) => r.entry_kind === row.entry_kind && r.flow_type === row.flow_type && r.source_id === row.source_id)) return { rows: [] };
        rows.push(row);
        return { rows: [row] };
      }
      // Fila de NFS-e (B6)
      if (/FROM public\.tb_user WHERE id_user/.test(sql)) return { rows: users[params[0]] ? [users[params[0]]] : [] };
      if (/INSERT INTO public\.tb_fin_nfse_queue/.test(sql)) {
        if (queue.some((q) => q.id_ledger === params[0])) return { rows: [] };
        const q = { id_ledger: params[0], status: "PENDING", taker_doc: params[1], taker_name: params[2], taker_doc_source: params[3], error: params[4] };
        queue.push(q);
        return { rows: [q] };
      }
      if (/UPDATE public\.tb_fin_nfse_queue q\s+SET status = 'CANCELED'/.test(sql)) {
        const [id, gross] = params;
        const reversed = -rows.filter((r) => r.reverses_id_ledger === id).reduce((n, r) => n + r.gross_amount_cents, 0);
        const q = queue.find((x) => x.id_ledger === id && (x.status === "PENDING" || x.status === "ERROR"));
        if (!q || reversed < gross) return { rows: [] };
        q.status = "CANCELED";
        return { rows: [q] };
      }
      // B11: nota emitida pela API (com chave) e estornada por inteiro vira pedido de cancelamento.
      if (/UPDATE public\.tb_fin_nfse_queue q\s+SET cancel_status = 'PENDING'/.test(sql)) {
        const [id, gross] = params;
        const reversed = -rows.filter((r) => r.reverses_id_ledger === id).reduce((n, r) => n + r.gross_amount_cents, 0);
        const q = queue.find((x) => x.id_ledger === id && x.status === "ISSUED" && x.access_key && !x.cancel_status);
        if (!q || reversed < gross) return { rows: [], rowCount: 0 };
        q.cancel_status = "PENDING";
        return { rows: [], rowCount: 1 };
      }
      throw new Error("consulta inesperada: " + sql.slice(0, 60));
    },
  };
}

const SALE = {
  entryKind: "SALE",
  flowType: "polen_purchase",
  sourceId: "intent-1",
  rail: "mp",
  revenueStream: "DIGITAL_LICENSE",
  occurredAt: new Date("2026-12-10T15:00:00Z"),
  grossCents: 10000,
  thirdPartyCents: 0,
  gatewayFeeCents: 99,
  gatewayFeePayer: "platform",
  buyerUserId: "6f1d2c3b-0000-4000-8000-000000000042",
};

test("record: grava a venda com alíquota resolvida (Anexo III, 1ª faixa = 6%)", async () => {
  const c = fakeClient();
  const r = await record(c, SALE);
  assert.strictEqual(r.created, true);
  assert.strictEqual(r.entry.tax_rate_applied, 0.06);
  assert.strictEqual(r.entry.tax_provision_cents, 600);
  assert.strictEqual(r.entry.platform_gross_revenue_cents, 10000);
  assert.strictEqual(r.entry.platform_net_revenue_cents, 10000 - 600 - 99);
  assert.strictEqual(r.entry.id_tax_profile, 7);
  assert.strictEqual(r.entry.anexo_applied, "III");
});

test("record: idempotente por (entryKind, flowType, sourceId) — webhook repetido não grava de novo", async () => {
  const c = fakeClient();
  const a = await record(c, SALE);
  const b = await record(c, { ...SALE, grossCents: 99999 });
  assert.strictEqual(b.created, false);
  assert.strictEqual(b.entry.id_ledger, a.entry.id_ledger);
  assert.strictEqual(b.entry.gross_amount_cents, 10000);
  assert.strictEqual(c.rows.length, 1);
  assert.strictEqual(c.calls.insert, 1);
});

test("record: tarifa não apurada fica null e o líquido também", async () => {
  const c = fakeClient();
  const r = await record(c, { ...SALE, gatewayFeeCents: null, gatewayFeePayer: null });
  assert.strictEqual(r.entry.gateway_fee_cents, null);
  assert.strictEqual(r.entry.platform_net_revenue_cents, null);
});

test("record: personagem com comissão 0% → base 0 e imposto 0", async () => {
  const c = fakeClient();
  const r = await record(c, {
    ...SALE, flowType: "mm_char_sale", rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE",
    grossCents: 20000, thirdPartyCents: 20000, gatewayFeeCents: 199, gatewayFeePayer: "seller", itemRef: "CERT-1",
  });
  assert.strictEqual(r.entry.platform_gross_revenue_cents, 0);
  assert.strictEqual(r.entry.tax_provision_cents, 0);
  assert.strictEqual(r.entry.platform_net_revenue_cents, 0);
});

test("record: sinal errado é recusado (venda negativa, estorno positivo)", async () => {
  const c = fakeClient();
  await assert.rejects(() => record(c, { ...SALE, grossCents: -100 }), /wrong_sign/);
  await assert.rejects(() => record(c, { ...SALE, entryKind: "REFUND", grossCents: 100 }), /wrong_sign/);
  await assert.rejects(() => record(c, { ...SALE, entryKind: "XYZ" }), /invalid_entry_kind/);
  await assert.rejects(() => record(null, SALE), /ledger_needs_client/);
});

test("record: ADS_SPEND é movimento, não receita (base e imposto zero)", async () => {
  const c = fakeClient();
  const r = await record(c, { ...SALE, entryKind: "ADS_SPEND", flowType: "ads_impulso", revenueStream: "ADS", gatewayFeeCents: null });
  assert.strictEqual(r.entry.platform_gross_revenue_cents, 0);
  assert.strictEqual(r.entry.tax_provision_cents, 0);
  assert.strictEqual(r.entry.tax_rate_applied, 0);
});

test("reverse: estorno parcial usa a alíquota da venda e grava negativo proporcional", async () => {
  const c = fakeClient();
  const sale = await record(c, { ...SALE, flowType: "ads_impulso", revenueStream: "ADS" });
  const r = await reverse(c, { flowType: "ads_impulso", sourceId: "intent-1", entryKind: "ADS_REFUND", refundCents: 6000 });
  assert.strictEqual(r.created, true);
  assert.strictEqual(r.entry.gross_amount_cents, -6000);
  assert.strictEqual(r.entry.tax_provision_cents, -360);
  assert.strictEqual(r.entry.tax_rate_applied, 0.06);
  assert.strictEqual(r.entry.reverses_id_ledger, sale.entry.id_ledger);
  const again = await reverse(c, { flowType: "ads_impulso", sourceId: "intent-1", entryKind: "ADS_REFUND", refundCents: 6000 });
  assert.strictEqual(again.created, false);
  await assert.rejects(() => reverse(c, { flowType: "ads_impulso", sourceId: "intent-1", refundCents: 20000 }), /invalid_refund_amount/);
  await assert.rejects(() => reverse(c, { flowType: "ads_impulso", sourceId: "nao-existe" }), /original_not_found/);
});

test("reverse: estorno de intermediado devolve só a parte nossa da base", async () => {
  const c = fakeClient();
  await record(c, { ...SALE, flowType: "mm_char_sale", rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", grossCents: 20000, thirdPartyCents: 18000, gatewayFeePayer: "seller" });
  const r = await reverse(c, { flowType: "mm_char_sale", sourceId: "intent-1" });
  assert.strictEqual(r.entry.gross_amount_cents, -20000);
  assert.strictEqual(r.entry.third_party_amount_cents, -18000);
  assert.strictEqual(r.entry.platform_gross_revenue_cents, -2000);
  assert.strictEqual(r.entry.tax_provision_cents, -120);
});

// ── Fila de NFS-e (B6) ─────────────────────────────────────────────────────

test("fila NFS-e: venda tributável entra com o CPF do cadastro quando o pagamento não trouxe", async () => {
  const c = fakeClient({ users: { [SALE.buyerUserId]: { cpf: "12345678909", nome: "Ana" } } });
  await record(c, SALE);
  assert.strictEqual(c.queue.length, 1);
  assert.deepStrictEqual(
    [c.queue[0].taker_doc, c.queue[0].taker_name, c.queue[0].taker_doc_source, c.queue[0].error],
    ["12345678909", "Ana", "profile", null]
  );
});

test("fila NFS-e: documento do pagador vence o do cadastro", async () => {
  const c = fakeClient({ users: { [SALE.buyerUserId]: { cpf: "12345678909", nome: "Ana" } } });
  await record(c, { ...SALE, takerDoc: "987.654.321-00", takerName: "Ana Paga" });
  assert.deepStrictEqual([c.queue[0].taker_doc, c.queue[0].taker_doc_source], ["98765432100", "payment"]);
});

test("fila NFS-e: sem documento fica pendente com missing_taker_doc", async () => {
  const c = fakeClient();
  await record(c, SALE);
  assert.strictEqual(c.queue[0].taker_doc, null);
  assert.strictEqual(c.queue[0].error, "missing_taker_doc");
});

test("fila NFS-e: comissão 0% (base zero) não entra; intermediação usa o vendedor", async () => {
  const c = fakeClient();
  await record(c, { ...SALE, flowType: "mm_char_sale", sourceId: "mm-1", rail: "asaas_escrow", revenueStream: "CHARACTER_MARKETPLACE_FEE", thirdPartyCents: 10000 });
  assert.strictEqual(c.queue.length, 0);
  await record(c, { ...SALE, flowType: "service_order", sourceId: "so-1", rail: "mp_split", revenueStream: "INTERMEDIATION", thirdPartyCents: 9000, sellerDoc: "11.222.333/0001-81", takerDoc: "12345678909" });
  assert.deepStrictEqual([c.queue[0].taker_doc, c.queue[0].taker_doc_source], ["11222333000181", "seller"]);
});

test("fila NFS-e: estorno parcial mantém a nota; o total cancela", async () => {
  const c = fakeClient({ users: { [SALE.buyerUserId]: { cpf: "12345678909", nome: "Ana" } } });
  await record(c, SALE);
  await reverse(c, { flowType: SALE.flowType, sourceId: SALE.sourceId, refundCents: 4000, refundSourceId: "r1" });
  assert.strictEqual(c.queue[0].status, "PENDING");
  await reverse(c, { flowType: SALE.flowType, sourceId: SALE.sourceId, refundCents: 6000, refundSourceId: "r2" });
  assert.strictEqual(c.queue[0].status, "CANCELED");
});

test("fila NFS-e (B11): nota emitida pela API e estornada por inteiro vira pedido de cancelamento", async () => {
  const c = fakeClient({ users: { [SALE.buyerUserId]: { cpf: "12345678909", nome: "Ana" } } });
  await record(c, SALE);
  Object.assign(c.queue[0], { status: "ISSUED", access_key: "1".repeat(50) });
  await reverse(c, { flowType: SALE.flowType, sourceId: SALE.sourceId, refundCents: 4000, refundSourceId: "r1" });
  assert.strictEqual(c.queue[0].cancel_status, undefined, "parcial não pede");
  await reverse(c, { flowType: SALE.flowType, sourceId: SALE.sourceId, refundCents: SALE.grossCents - 4000, refundSourceId: "r2" });
  assert.strictEqual(c.queue[0].cancel_status, "PENDING");
  assert.strictEqual(c.queue[0].status, "ISSUED", "fica ISSUED até o evento sair");
});
