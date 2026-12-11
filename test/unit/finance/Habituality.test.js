// test/unit/finance/Habituality.test.js
// B9: alerta de habitualidade do vendedor PF (master §11) e as linhas CBS/IBS do resumo (D18).
const test = require("node:test");
const assert = require("node:assert");

const H = require("../../../src/services/finance/HabitualityService");
const { summaryRows } = require("../../../src/services/finance/FiscalMonthReportService");

const S = { maxSalesMonth: 10, maxAmountCents: 200000 };

test("assess: limite é estritamente acima (10 vendas e R$ 2.000 não disparam)", () => {
  assert.deepStrictEqual(H.assess({ sales: 10, grossCents: 200000 }, S), []);
  assert.deepStrictEqual(H.assess({ sales: 11, grossCents: 0 }, S), ["sales"]);
  assert.deepStrictEqual(H.assess({ sales: 1, grossCents: 200001 }, S), ["amount"]);
  assert.deepStrictEqual(H.assess({ sales: 50, grossCents: 999999 }, S), ["sales", "amount"]);
  assert.deepStrictEqual(H.assess({ sales: 0, grossCents: 0 }, S), []);
});

test("isPersonDoc: só CPF (11 dígitos), com ou sem máscara", () => {
  assert.strictEqual(H.isPersonDoc("111.444.777-35"), true);
  assert.strictEqual(H.isPersonDoc("11144477735"), true);
  assert.strictEqual(H.isPersonDoc("11.222.333/0001-81"), false);
  assert.strictEqual(H.isPersonDoc(null), false);
  assert.strictEqual(H.isPersonDoc(""), false);
});

test("maskCpf: esconde começo e fim; CNPJ e vazio → null", () => {
  assert.strictEqual(H.maskCpf("111.444.777-35"), "***.444.777-**");
  assert.strictEqual(H.maskCpf("11222333000181"), null);
  assert.strictEqual(H.maskCpf(null), null);
});

test("currentMonth: competência no horário de Brasília", () => {
  assert.strictEqual(H.currentMonth(new Date("2026-12-01T02:59:00Z")), "2026-11");
  assert.strictEqual(H.currentMonth(new Date("2026-12-01T03:00:00Z")), "2026-12");
});

function baseRep(extra = {}) {
  return {
    month: "2031-05",
    revenue: { totals: { saleGrossCents: 0, saleBaseCents: 0, returnsBaseCents: 0, netBaseCents: 0, taxProvisionCents: 0, cbsCents: 0, ibsCents: 0 }, byStream: [], byAnexo: [], byLc116: [] },
    tax: { available: false },
    thirdParty: { splitTotalCents: 0, byRail: [] },
    fees: { totalCents: 0, measured: 0, unmeasured: 0, byRail: [] },
    returns: { byKind: [] },
    simples: { rbt12Cents: 0, payroll12Cents: 0, fatorR: 0, fatorRThreshold: 0.28, anexoByFatorR: "V", payrollGap12Cents: 0, payrollGapMonthlyCents: 0, ceiling: { yearToDateCents: 0, rolling12Cents: 0, pct: 0, alert: false } },
    nfse: { counts: {}, missingDoc: 0 },
    affiliates: null,
    ...extra,
  };
}

test("resumo: CBS/IBS zerados no DAS, com o regime", () => {
  const rows = summaryRows(baseRep({ reform: { regime: "SIMPLES_NACIONAL", inDas: true, cbsCents: 0, ibsCents: 0, nonZeroLines: 0, warning: null } }));
  const reform = rows.filter((r) => r[0] === "Reforma 2027 (CBS/IBS)");
  assert.strictEqual(reform.length, 3);
  assert.deepStrictEqual(reform[1].slice(1, 3), ["CBS (R$)", 0]);
  assert.deepStrictEqual(reform[2].slice(1, 3), ["IBS (R$)", 0]);
  assert.match(reform[1][3], /DAS/);
});

test("resumo: linha com CBS/IBS dentro do DAS vira aviso", () => {
  const rows = summaryRows(baseRep({ reform: { regime: "SIMPLES_NACIONAL", inDas: true, cbsCents: 90, ibsCents: 0, nonZeroLines: 1, warning: "cbs_ibs_in_das" } }));
  assert.ok(rows.some((r) => r[1] === "Linhas com CBS/IBS no DAS" && r[2] === 1));
});

test("resumo: habitualidade lista quem passou com o CPF que veio (ZIP leva inteiro)", () => {
  const rows = summaryRows(baseRep({
    habituality: {
      settings: { maxSalesMonth: 10, maxAmountCents: 200000, notifySeller: false, needsAccountant: true },
      personSellers: 3, near: 1,
      flagged: [{ sellerDoc: "11144477735", sellerDocMasked: "***.444.777-**", sellerName: "Ana", sales: 12, grossCents: 300000, reasons: ["sales", "amount"] }],
    },
  }));
  const h = rows.filter((r) => r[0] === "Habitualidade (vendedor PF)");
  assert.strictEqual(h.length, 4);
  assert.match(h[0][3], /provisórios/);
  assert.match(h[1][3], /desligado/);
  assert.strictEqual(h[3][1], "11144477735 · Ana");
  assert.strictEqual(h[3][2], 3000);
  assert.match(h[3][3], /12 venda\(s\); passou de vendas e valor/);
});
