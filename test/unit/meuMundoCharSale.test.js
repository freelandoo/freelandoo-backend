// Venda de personagens por R$ (V1): elegibilidade, idade, faixa de preço e a conta (centavos fecham, nada negativo).
const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../../src/utils/mmItems/rules/charSale");

const ok = { mine: true, status: "capsule", final: false, origin: "summon", listed: false, others: 1, open: 0, age: 30, cpf: true, verified: true };

test("charSale: elegível com tudo em ordem (qualquer origem menos admin_test)", () => {
  for (const origin of ["hospede", "heir", "skin", "fusion", "prize", "market", "gift", "summon"]) {
    assert.equal(R.canSell({ ...ok, origin }), null, origin);
  }
  assert.equal(R.canSell({ ...ok, origin: "admin_test" }), "adminTest");
});

test("charSale: motivos na ordem (personagem antes da pessoa)", () => {
  assert.equal(R.canSell({ ...ok, mine: false }), "notFound");
  assert.equal(R.canSell({ ...ok, status: "alive" }), "notCapsule");
  assert.equal(R.canSell({ ...ok, status: "dead" }), "notCapsule");
  assert.equal(R.canSell({ ...ok, final: true }), "final");
  assert.equal(R.canSell({ ...ok, listed: true }), "listed");
  assert.equal(R.canSell({ ...ok, others: 0 }), "last");
  assert.equal(R.canSell({ ...ok, age: null }), "birth");
  assert.equal(R.canSell({ ...ok, age: 17 }), "minor");
  assert.equal(R.canSell({ ...ok, cpf: false }), "cpf");
  assert.equal(R.canSell({ ...ok, verified: false }), "verified");
  assert.equal(R.canSell({ ...ok, open: R.DESIGN.OPEN_MAX }), "openMax");
  // o do personagem vence o da pessoa
  assert.equal(R.canSell({ ...ok, final: true, age: 10, cpf: false }), "final");
});

test("charSale: idade pelo dia de Brasília", () => {
  // 18 anos completos no dia do aniversário (meia-noite de Brasília = 03:00 UTC)
  assert.equal(R.ageYears("2008-12-10", new Date("2026-12-10T03:00:00Z")), 18);
  assert.equal(R.ageYears("2008-12-10", new Date("2026-12-10T02:59:00Z")), 17);
  assert.equal(R.ageYears("2008-12-11", new Date("2026-12-10T12:00:00Z")), 17);
  assert.equal(R.ageYears(new Date("1990-01-01T00:00:00Z"), new Date("2026-06-01T12:00:00Z")), 36);
  assert.equal(R.ageYears(null), null);
  assert.equal(R.ageYears("lixo"), null);
});

test("charSale: faixa de preço em centavos inteiros", () => {
  assert.equal(R.priceError(500), null);
  assert.equal(R.priceError(200000), null);
  assert.equal(R.priceError(499), "price");
  assert.equal(R.priceError(200001), "price");
  assert.equal(R.priceError(10.5), "price");
  assert.equal(R.priceError("1000"), "price");
  assert.equal(R.priceError(NaN), "price");
});

test("charSale: a conta fecha em todo centavo e nenhum líquido é negativo", () => {
  const fees = [0, 1, (p) => Math.round(p * 0.0099), (p) => Math.round(p * 0.0499) + 39, (p) => p, (p) => p + 50];
  for (let p = R.DESIGN.PRICE_MIN_CENTS; p <= R.DESIGN.PRICE_MAX_CENTS; p += p < 5000 ? 1 : 997) {
    for (const f of fees) {
      const fee = typeof f === "function" ? f(p) : f;
      const s = R.split(p, fee);
      assert.equal(s.amount_cents, p);
      assert.ok(s.seller_cents >= 0 && s.platform_fee_cents >= 0 && s.processor_fee_cents >= 0, `p=${p} fee=${fee}`);
      assert.equal(s.platform_fee_cents + s.processor_fee_cents + s.seller_cents, p, `fecha p=${p} fee=${fee}`);
    }
  }
});

test("charSale: 10% da plataforma e a tarifa sai do vendedor", () => {
  assert.deepEqual(R.split(1000, 0), { amount_cents: 1000, price_cents: 1000, platform_fee_cents: 100, processor_fee_cents: 0, seller_cents: 900 });
  assert.deepEqual(R.split(1000, 10), { amount_cents: 1000, price_cents: 1000, platform_fee_cents: 100, processor_fee_cents: 10, seller_cents: 890 });
  assert.equal(R.split(505, 0).platform_fee_cents, 51); // 50,5 arredonda para 51
  // tarifa engole tudo: a plataforma cede, o vendedor fica com zero
  assert.deepEqual(R.split(500, 480), { amount_cents: 500, price_cents: 500, platform_fee_cents: 20, processor_fee_cents: 480, seller_cents: 0 });
});

test("charSale: regras públicas", () => {
  const r = R.publicRules();
  assert.equal(r.priceMinCents, 500);
  assert.equal(r.priceMaxCents, 200000);
  assert.equal(r.platformFeePct, 10);
  assert.equal(r.minAge, 18);
});
