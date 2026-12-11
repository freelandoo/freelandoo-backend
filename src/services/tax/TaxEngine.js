// src/services/tax/TaxEngine.js
//
// Motor tributário dos pagamentos (mig 740). Quebra cada cobrança em: receita
// NOSSA (base do imposto), dinheiro de terceiro (fora da base), imposto a
// reservar e líquido.
//
// Tudo que é conta é função PURA (sem banco, sem relógio implícito) e coberto
// por test/unit/tax/TaxEngine.test.js. Só `resolveRate` toca o banco, e mesmo
// ela delega a decisão para `rateFromProfile`, que é pura.
//
// Regras da casa que este arquivo garante:
//  - terceiro NUNCA entra na base (o imposto do delivery é sobre a taxa, não a corrida);
//  - receita zero → imposto zero (comissão 0% na venda de personagens);
//  - tarifa não apurada é NULL, nunca zero — e aí o líquido também é NULL;
//  - centavos são inteiros: entrada quebrada é recusada, não arredondada em silêncio;
//  - a alíquota vem de resolveRate (efetiva do Simples pelo RBT12), nunca fixa no código.

const { effectiveRate, FATOR_R_THRESHOLD } = require("../../utils/accountingTax");

const RATE_DECIMALS = 5; // NUMERIC(7,5) no livro
const TZ = "America/Sao_Paulo"; // competência fiscal é no horário de Brasília

function isCents(n) {
  return typeof n === "number" && Number.isSafeInteger(n);
}

function assertCents(name, n) {
  if (!isCents(n)) {
    const err = new Error(`invalid_cents:${name}`);
    err.code = "INVALID_CENTS";
    throw err;
  }
}

function assertRate(rate) {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate >= 1) {
    const err = new Error("invalid_rate");
    err.code = "INVALID_RATE";
    throw err;
  }
}

// Arredondamento simétrico: -3,5 vira -4 como 3,5 vira 4 (estorno espelha a venda).
function roundHalfAwayFromZero(x) {
  return Math.sign(x) * Math.round(Math.abs(x));
}

/**
 * Quebra de uma cobrança já feita (ou de um estorno, com valores negativos).
 * @param {{ grossCents:number, thirdPartyCents?:number, gatewayFeeCents:number|null|undefined,
 *           feePayer?:'platform'|'seller', rate:number }} i
 * @returns {{ platformGross:number, tax:number, net:number|null, feeOnUs:number|null }}
 */
function computeBreakdown(i) {
  const gross = i.grossCents;
  const third = i.thirdPartyCents == null ? 0 : i.thirdPartyCents;
  assertCents("grossCents", gross);
  assertCents("thirdPartyCents", third);
  assertRate(i.rate);
  const fee = i.gatewayFeeCents == null ? null : i.gatewayFeeCents;
  if (fee !== null) assertCents("gatewayFeeCents", fee);

  // Venda: tudo ≥ 0. Estorno: tudo ≤ 0. Sinais misturados = dado errado.
  const negative = gross < 0 || third < 0;
  if (negative && (gross > 0 || third > 0)) throw codeError("mixed_signs", "MIXED_SIGNS");

  // 1) A base é SÓ o que é nosso. Terceiro nunca entra.
  const platformGross = gross - third;
  if (Math.abs(third) > Math.abs(gross)) throw codeError("third_party_exceeds_gross", "THIRD_PARTY_EXCEEDS_GROSS");

  // 2) Receita zero → imposto zero.
  const tax = platformGross === 0 ? 0 : roundHalfAwayFromZero(platformGross * i.rate);

  // 3) Tarifa só reduz o NOSSO líquido se quem paga é a plataforma.
  const feePayer = i.feePayer || "platform";
  const feeOnUs = feePayer === "platform" ? fee : 0;
  const net = feeOnUs === null ? null : platformGross - tax - feeOnUs;
  return { platformGross, tax, net, feeOnUs };
}

/** GROSS_UP: preço a cobrar para sobrar `netDesiredCents` depois do imposto (arredonda para cima). */
function grossUpPrice(netDesiredCents, rate) {
  assertCents("netDesiredCents", netDesiredCents);
  assertRate(rate);
  if (netDesiredCents <= 0) return Math.max(0, netDesiredCents);
  // toFixed corta o ruído de ponto flutuante (5000/0.94 = 5319.148…; nada de 5320.0000001 → 5321)
  return Math.ceil(Number((netDesiredCents / (1 - rate)).toFixed(6)));
}

/**
 * Divide um valor cobrado entre a comissão da plataforma e o terceiro, pela
 * rota do fluxo. Nunca devolve negativo: comissão maior que o valor fica
 * limitada ao valor (o terceiro recebe 0).
 * @param {number} grossCents
 * @param {{ feePercent?:number, feeFixedCents?:number }} route  feePercent em pontos (3 = 3%)
 */
function splitAmounts(grossCents, route = {}) {
  assertCents("grossCents", grossCents);
  if (grossCents < 0) throw codeError("negative_gross", "NEGATIVE_GROSS");
  const pct = Number(route.feePercent) || 0;
  const fixed = Number(route.feeFixedCents) || 0;
  if (pct < 0 || fixed < 0 || !Number.isFinite(pct) || !Number.isFinite(fixed)) throw codeError("invalid_fee", "INVALID_FEE");
  const raw = Math.round((grossCents * pct) / 100) + Math.round(fixed);
  const platformFeeCents = Math.min(grossCents, Math.max(0, raw));
  return { platformFeeCents, thirdPartyCents: grossCents - platformFeeCents };
}

// ─── Alíquota ───────────────────────────────────────────────────────────────

/** 'AAAA-MM-DD' da data no horário de Brasília. */
function brDate(d) {
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) throw codeError("invalid_date", "INVALID_DATE");
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** Os 12 'AAAAMM' anteriores ao mês de `isoDate` ('AAAA-MM-DD'), do mais antigo ao mais recente. */
function previous12Months(isoDate) {
  let y = Number(isoDate.slice(0, 4));
  let m = Number(isoDate.slice(5, 7));
  const out = [];
  for (let k = 0; k < 12; k++) {
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
    out.unshift(`${y}${String(m).padStart(2, "0")}`);
  }
  return out;
}

function toIso(d) {
  if (d == null) return null;
  if (typeof d === "string") return d.slice(0, 10);
  // DATE do pg chega como Date à meia-noite local; pegar os campos locais.
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Perfil vigente na data ('AAAA-MM-DD'); valid_to é inclusive. Puro. */
function pickProfile(profiles, isoDate) {
  return (
    (profiles || []).find((p) => {
      const from = toIso(p.valid_from);
      const to = toIso(p.valid_to);
      return from <= isoDate && (to == null || to >= isoDate);
    }) || null
  );
}

/**
 * Decide a alíquota. Puro.
 * @param {{ profile:object, anexo:string|null, rbt12Cents:number, payroll12Cents:number }} i
 * @returns {{ rate:number, anexoApplied:string|null, fatorR:number|null, source:string, idTaxProfile:number }}
 */
function rateFromProfile({ profile, anexo, rbt12Cents = 0, payroll12Cents = 0 }) {
  if (!profile) throw codeError("no_tax_profile", "NO_TAX_PROFILE");
  const idTaxProfile = Number(profile.id_tax_profile);
  if (profile.rate_source === "MANUAL") {
    const rate = Number(profile.rate_override);
    assertRate(rate);
    return { rate: round5(rate), anexoApplied: anexo || null, fatorR: null, source: "MANUAL", idTaxProfile };
  }
  if (profile.regime !== "SIMPLES_NACIONAL") {
    // Fora do Simples a efetiva não existe: o admin precisa travar a alíquota.
    throw codeError("regime_needs_manual_rate", "REGIME_NEEDS_MANUAL_RATE");
  }
  // Categoria sem anexo: lado conservador (V = mais imposto, nunca menos).
  let applied = anexo || "V";
  let fatorR = null;
  if (applied === "III_V") {
    fatorR = rbt12Cents > 0 ? payroll12Cents / rbt12Cents : 0;
    applied = fatorR >= FATOR_R_THRESHOLD ? "III" : "V";
  }
  const eff = effectiveRate(applied, rbt12Cents / 100);
  if (!eff) throw codeError("invalid_anexo", "INVALID_ANEXO");
  return { rate: round5(eff.rate), anexoApplied: applied, fatorR, source: "SIMPLES_EFFECTIVE", idTaxProfile };
}

function round5(x) {
  return Number(x.toFixed(RATE_DECIMALS));
}

/**
 * Alíquota de uma operação, lida do banco.
 * RBT12 = soma dos 12 meses anteriores: receita declarada no tb_tax_month quando
 * houver, senão a receita do próprio livro naquele mês. Folha só do tb_tax_month.
 * @param {import('pg').PoolClient} client
 * @param {{ date:Date|string, revenueStream:string }} q
 */
async function resolveRate(client, { date, revenueStream }) {
  const iso = brDate(date || new Date());
  const { rows: profiles } = await client.query(
    `SELECT id_tax_profile, regime, valid_from::text AS valid_from, valid_to::text AS valid_to, rate_source, rate_override
       FROM public.tb_tax_profile
      WHERE valid_from <= $1::date AND (valid_to IS NULL OR valid_to >= $1::date)`,
    [iso]
  );
  const profile = pickProfile(profiles, iso);
  const { rows: streamRows } = await client.query(
    `SELECT simples_anexo FROM public.tb_tax_stream WHERE revenue_stream = $1`,
    [revenueStream]
  );
  if (!streamRows.length) throw codeError(`unknown_revenue_stream:${revenueStream}`, "UNKNOWN_REVENUE_STREAM");
  const anexo = streamRows[0].simples_anexo;

  let rbt12Cents = 0;
  let payroll12Cents = 0;
  if (profile && profile.rate_source !== "MANUAL") {
    const months = previous12Months(iso);
    const first = `${months[0].slice(0, 4)}-${months[0].slice(4)}-01`;
    const { rows } = await client.query(
      `WITH m AS (SELECT unnest($1::text[]) AS ym),
            led AS (
              SELECT to_char(occurred_at AT TIME ZONE '${TZ}', 'YYYYMM') AS ym,
                     SUM(platform_gross_revenue_cents)::bigint AS rev
                FROM public.tb_fin_ledger
               WHERE occurred_at >= ($2::date::timestamp AT TIME ZONE '${TZ}')
                 AND occurred_at <  ($3::date::timestamp AT TIME ZONE '${TZ}')
               GROUP BY 1)
       SELECT COALESCE(SUM(COALESCE(t.revenue_cents_declared, led.rev, 0)), 0)::bigint AS rbt12,
              COALESCE(SUM(COALESCE(t.payroll_cents, 0)), 0)::bigint AS payroll
         FROM m
         LEFT JOIN public.tb_tax_month t ON t.ym = m.ym
         LEFT JOIN led ON led.ym = m.ym`,
      [months, first, `${iso.slice(0, 7)}-01`]
    );
    rbt12Cents = Math.max(0, Number(rows[0].rbt12) || 0);
    payroll12Cents = Math.max(0, Number(rows[0].payroll) || 0);
  }
  return { ...rateFromProfile({ profile, anexo, rbt12Cents, payroll12Cents }), rbt12Cents, payroll12Cents, date: iso };
}

function codeError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

module.exports = {
  computeBreakdown,
  grossUpPrice,
  splitAmounts,
  rateFromProfile,
  pickProfile,
  previous12Months,
  brDate,
  resolveRate,
};
