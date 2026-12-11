// test/unit/tax/TaxEngine.test.js
// Os 7 testes obrigatórios do motor tributário (master de pagamentos §5) e a
// escolha de alíquota. Tudo função pura — roda sem banco.
const test = require("node:test");
const assert = require("node:assert");

const {
  computeBreakdown,
  grossUpPrice,
  splitAmounts,
  rateFromProfile,
  pickProfile,
  previous12Months,
  brDate,
} = require("../../../src/services/tax/TaxEngine");

const SIMPLES = { id_tax_profile: 1, regime: "SIMPLES_NACIONAL", rate_source: "SIMPLES_EFFECTIVE" };

// 1) Anúncio pré-pago ────────────────────────────────────────────────────────
test("1. anúncio R$100 INCLUSIVE: 6% → R$6,00 / R$94,00; 15,5% → R$15,50 / R$84,50", () => {
  const a = computeBreakdown({ grossCents: 10000, thirdPartyCents: 0, gatewayFeeCents: 0, feePayer: "platform", rate: 0.06 });
  assert.deepStrictEqual([a.platformGross, a.tax, a.net], [10000, 600, 9400]);
  const b = computeBreakdown({ grossCents: 10000, thirdPartyCents: 0, gatewayFeeCents: 0, feePayer: "platform", rate: 0.155 });
  assert.deepStrictEqual([b.tax, b.net], [1550, 8450]);
});

test("1b. reembolso do não gasto (R$60 de R$100 a 6%) dá imposto NEGATIVO proporcional: −R$3,60", () => {
  const r = computeBreakdown({ grossCents: -6000, thirdPartyCents: 0, gatewayFeeCents: 0, rate: 0.06 });
  assert.strictEqual(r.platformGross, -6000);
  assert.strictEqual(r.tax, -360);
  assert.strictEqual(r.net, -5640);
});

// 2) Delivery Split 1:1 ──────────────────────────────────────────────────────
test("2. delivery R$15 com taxa R$2: base R$2,00, imposto R$0,12 (nunca sobre R$15)", () => {
  const { thirdPartyCents, platformFeeCents } = splitAmounts(1500, { feeFixedCents: 200 });
  assert.strictEqual(thirdPartyCents, 1300);
  const r = computeBreakdown({ grossCents: 1500, thirdPartyCents, gatewayFeeCents: 0, feePayer: "seller", rate: 0.06 });
  assert.strictEqual(platformFeeCents, 200);
  assert.strictEqual(r.platformGross, 200);
  assert.strictEqual(r.tax, 12);
  assert.notStrictEqual(r.tax, Math.round(1500 * 0.06));
});

// 3) Loja própria ────────────────────────────────────────────────────────────
test("3. loja própria R$50: INCLUSIVE 6% → R$3,00; GROSS_UP líquido R$50 → cobra R$53,20, imposto R$3,19, sobra R$50,01", () => {
  assert.strictEqual(computeBreakdown({ grossCents: 5000, gatewayFeeCents: 0, rate: 0.06 }).tax, 300);
  const price = grossUpPrice(5000, 0.06);
  assert.strictEqual(price, 5320);
  const r = computeBreakdown({ grossCents: price, gatewayFeeCents: 0, rate: 0.06 });
  assert.strictEqual(r.tax, 319);
  assert.strictEqual(r.net, 5001);
});

// 4) Personagem ──────────────────────────────────────────────────────────────
test("4. personagem R$200 com comissão 0%: base 0, imposto 0; com 10%: base R$20, imposto R$1,20", () => {
  const zero = splitAmounts(20000, { feePercent: 0 });
  assert.strictEqual(zero.thirdPartyCents, 20000);
  const r0 = computeBreakdown({ grossCents: 20000, thirdPartyCents: zero.thirdPartyCents, gatewayFeeCents: 199, feePayer: "seller", rate: 0.06 });
  assert.deepStrictEqual([r0.platformGross, r0.tax, r0.net], [0, 0, 0]);
  const ten = splitAmounts(20000, { feePercent: 10 });
  const r10 = computeBreakdown({ grossCents: 20000, thirdPartyCents: ten.thirdPartyCents, gatewayFeeCents: 199, feePayer: "seller", rate: 0.06 });
  assert.deepStrictEqual([r10.platformGross, r10.tax], [2000, 120]);
});

// 5) Tarifa não apurada ──────────────────────────────────────────────────────
test("5. tarifa não apurada (null) → líquido null, nunca zero", () => {
  const r = computeBreakdown({ grossCents: 10000, gatewayFeeCents: null, feePayer: "platform", rate: 0.06 });
  assert.strictEqual(r.net, null);
  assert.strictEqual(r.tax, 600);
  // undefined também é "não apurada"
  assert.strictEqual(computeBreakdown({ grossCents: 10000, rate: 0.06 }).net, null);
  // tarifa paga pelo vendedor não depende de apuração para o NOSSO líquido
  assert.strictEqual(computeBreakdown({ grossCents: 10000, gatewayFeeCents: null, feePayer: "seller", rate: 0.06 }).net, 9400);
});

// 6) Bordas ──────────────────────────────────────────────────────────────────
test("6. comissão maior que o valor, centavos quebrados e R$0,01: sem negativo, sem NaN", () => {
  // comissão > valor: limitada ao valor, terceiro recebe 0
  const s = splitAmounts(300, { feePercent: 10, feeFixedCents: 500 });
  assert.deepStrictEqual(s, { platformFeeCents: 300, thirdPartyCents: 0 });
  // terceiro maior que o bruto: recusa em vez de base negativa
  assert.throws(() => computeBreakdown({ grossCents: 100, thirdPartyCents: 101, gatewayFeeCents: 0, rate: 0.06 }), /third_party_exceeds_gross/);
  // centavos quebrados / NaN: recusa
  assert.throws(() => computeBreakdown({ grossCents: 10.5, gatewayFeeCents: 0, rate: 0.06 }), /invalid_cents/);
  assert.throws(() => computeBreakdown({ grossCents: NaN, gatewayFeeCents: 0, rate: 0.06 }), /invalid_cents/);
  assert.throws(() => computeBreakdown({ grossCents: 100, gatewayFeeCents: 0, rate: 1.2 }), /invalid_rate/);
  assert.throws(() => computeBreakdown({ grossCents: -100, thirdPartyCents: 50, rate: 0.06 }), /mixed_signs/);
  // R$0,01
  const c = computeBreakdown({ grossCents: 1, gatewayFeeCents: 0, rate: 0.06 });
  assert.deepStrictEqual([c.platformGross, c.tax, c.net], [1, 0, 1]);
  for (const v of Object.values(c)) assert.ok(!Number.isNaN(v));
  // split de valores pequenos nunca dá negativo
  for (let g = 0; g <= 50; g++) {
    const x = splitAmounts(g, { feePercent: 3, feeFixedCents: 2 });
    assert.ok(x.platformFeeCents >= 0 && x.thirdPartyCents >= 0 && x.platformFeeCents + x.thirdPartyCents === g);
  }
});

// 7) Vigência ────────────────────────────────────────────────────────────────
test("7. vigência: operação de 31/12/2026 usa o perfil de 2026, de 01/01/2027 o de 2027", () => {
  const profiles = [
    { id_tax_profile: 1, valid_from: "2026-01-01", valid_to: "2026-12-31" },
    { id_tax_profile: 2, valid_from: "2027-01-01", valid_to: null },
  ];
  // 31/12 às 23:30 em Brasília já é 01/01 em UTC: a competência é a de Brasília.
  assert.strictEqual(brDate(new Date("2027-01-01T02:30:00Z")), "2026-12-31");
  assert.strictEqual(pickProfile(profiles, brDate(new Date("2027-01-01T02:30:00Z"))).id_tax_profile, 1);
  assert.strictEqual(pickProfile(profiles, "2027-01-01").id_tax_profile, 2);
  assert.strictEqual(pickProfile(profiles, "2025-12-31"), null);
});

// Alíquota ───────────────────────────────────────────────────────────────────
test("alíquota: sem receita nos 12 meses, III_V com folha zero cai no V (15,5%)", () => {
  const r = rateFromProfile({ profile: SIMPLES, anexo: "III_V", rbt12Cents: 0, payroll12Cents: 0 });
  assert.strictEqual(r.anexoApplied, "V");
  assert.strictEqual(r.rate, 0.155);
});

test("alíquota: Fator R ≥ 28% cai no III; efetiva da 2ª faixa aplica a dedução", () => {
  // RBT12 R$240 mil, folha R$67.200 (28%) → III, efetiva 7,3%
  const r = rateFromProfile({ profile: SIMPLES, anexo: "III_V", rbt12Cents: 24000000, payroll12Cents: 6720000 });
  assert.strictEqual(r.anexoApplied, "III");
  assert.strictEqual(r.rate, 0.073);
  assert.ok(Math.abs(r.fatorR - 0.28) < 1e-12);
  const v = rateFromProfile({ profile: SIMPLES, anexo: "III_V", rbt12Cents: 24000000, payroll12Cents: 6719999 });
  assert.strictEqual(v.anexoApplied, "V");
});

test("alíquota: perfil MANUAL usa o override; regime fora do Simples sem override recusa; sem perfil recusa", () => {
  const m = rateFromProfile({ profile: { id_tax_profile: 3, regime: "LUCRO_PRESUMIDO", rate_source: "MANUAL", rate_override: "0.11330" }, anexo: "III" });
  assert.strictEqual(m.rate, 0.1133);
  assert.throws(() => rateFromProfile({ profile: { id_tax_profile: 4, regime: "LUCRO_PRESUMIDO", rate_source: "SIMPLES_EFFECTIVE" }, anexo: "III" }), /regime_needs_manual_rate/);
  assert.throws(() => rateFromProfile({ profile: null, anexo: "III" }), /no_tax_profile/);
  // categoria sem anexo: lado conservador
  assert.strictEqual(rateFromProfile({ profile: SIMPLES, anexo: null }).anexoApplied, "V");
});

test("RBT12: os 12 meses ANTERIORES, atravessando o ano", () => {
  const m = previous12Months("2027-02-15");
  assert.strictEqual(m.length, 12);
  assert.strictEqual(m[0], "202602");
  assert.strictEqual(m[11], "202701");
});
