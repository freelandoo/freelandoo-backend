// Painel fiscal mensal (Projeto B, fatia B7 — master §10). Só leitura, só
// Administrator (a trava fica nas rotas). Tudo sai do livro imutável
// (tb_fin_ledger) + tb_tax_month (folha/receita declarada) + painel de
// contabilidade (DAS lançado em tb_acct_obligation) + fila de NFS-e.
//
// Regras de soma:
//  - "receita" = SALE, REFUND, CHARGEBACK, ADS_REFUND (estornos já vêm negativos);
//    ADS_SPEND e ESCROW_RELEASE são movimento (base 0) e ficam fora da receita.
//  - terceiros: o que passou pelo trilho sem ser nosso (third_party_amount_cents).
//    A liberação da custódia (ESCROW_RELEASE) só conta quando o fluxo não tem
//    SALE própria no livro — assim a mesma venda nunca soma duas vezes.
//  - RBT12 e folha: mesma régua do TaxEngine.resolveRate (12 meses ANTERIORES,
//    declarado no tb_tax_month vence o livro).
//  - teto do Simples: receita do ano-calendário até o mês e a janela móvel de 12
//    meses (incluindo o mês); alerta a partir de 80%.
const { FATOR_R_THRESHOLD, SIMPLES_CEILING } = require("../../utils/accountingTax");
const { previous12Months } = require("../tax/TaxEngine");
const Nfse = require("./NfseQueueService");
const Habituality = require("./HabitualityService");
const { buildZip, buildXlsx } = require("../../utils/xlsx");

const TZ = "America/Sao_Paulo";
const REVENUE_KINDS = ["SALE", "REFUND", "CHARGEBACK", "ADS_REFUND"];
const RETURN_KINDS = ["REFUND", "CHARGEBACK", "ADS_REFUND"];
const CEILING_CENTS = SIMPLES_CEILING * 100;
const CEILING_ALERT = 0.8;
const RAIL_LABELS = {
  mp: "Mercado Pago (receita própria)",
  mp_split: "Mercado Pago Split",
  asaas_escrow: "Asaas (custódia)",
  legacy_mp_holdback: "Mercado Pago com retenção (legado)",
};
const SPLIT_RAILS = new Set(["mp_split", "asaas_escrow"]);

class FiscalReportError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const onlyDigits = (v) => (v ? String(v).replace(/\D/g, "") : "");
const n = (v) => (v == null ? 0 : Number(v));
const nOrNull = (v) => (v == null ? null : Number(v));

function shiftYm(ym, delta) {
  let y = Number(ym.slice(0, 4));
  let m = Number(ym.slice(4, 6)) + delta;
  while (m < 1) { m += 12; y -= 1; }
  while (m > 12) { m -= 12; y += 1; }
  return `${y}${String(m).padStart(2, "0")}`;
}

/** Receita por mês: declarada no tb_tax_month, senão a soma do livro. Folha só do tb_tax_month. */
async function monthSeries(db, yms) {
  const first = `${yms[0].slice(0, 4)}-${yms[0].slice(4)}-01`;
  const endYm = shiftYm(yms[yms.length - 1], 1);
  const end = `${endYm.slice(0, 4)}-${endYm.slice(4)}-01`;
  const { rows } = await db.query(
    `WITH m AS (SELECT unnest($1::text[]) AS ym),
          led AS (
            SELECT to_char(occurred_at AT TIME ZONE '${TZ}', 'YYYYMM') AS ym,
                   SUM(platform_gross_revenue_cents)::bigint AS rev
              FROM public.tb_fin_ledger
             WHERE occurred_at >= ($2::date::timestamp AT TIME ZONE '${TZ}')
               AND occurred_at <  ($3::date::timestamp AT TIME ZONE '${TZ}')
             GROUP BY 1)
     SELECT m.ym, t.revenue_cents_declared::bigint AS declared, led.rev::bigint AS ledger,
            COALESCE(t.payroll_cents, 0)::bigint AS payroll
       FROM m
       LEFT JOIN public.tb_tax_month t ON t.ym = m.ym
       LEFT JOIN led ON led.ym = m.ym
      ORDER BY m.ym`,
    [yms, first, end]
  );
  return rows.map((r) => {
    const declared = nOrNull(r.declared);
    const ledger = n(r.ledger);
    return {
      ym: r.ym,
      revenueCents: declared != null ? declared : ledger,
      source: declared != null ? "declared" : "ledger",
      ledgerCents: ledger,
      payrollCents: n(r.payroll),
    };
  });
}

/** Indicadores do Simples: RBT12, Fator R, distância para 28%, teto. */
async function simplesIndicators(db, ym) {
  const iso = `${ym.slice(0, 4)}-${ym.slice(4)}-01`;
  const prev = previous12Months(iso);
  const yearStart = `${ym.slice(0, 4)}01`;
  // Janela única: dos 12 anteriores até o mês (cobre também o ano-calendário).
  const all = [...prev, ym];
  const series = await monthSeries(db, all);
  const byYm = new Map(series.map((s) => [s.ym, s]));

  const rbt12 = prev.reduce((a, k) => a + Math.max(0, byYm.get(k).revenueCents), 0);
  const payroll12 = prev.reduce((a, k) => a + byYm.get(k).payrollCents, 0);
  const fatorR = rbt12 > 0 ? payroll12 / rbt12 : null;
  // Folha que faltaria nos 12 meses para chegar a 28% (0 se já chegou).
  const payrollGap = rbt12 > 0 ? Math.max(0, Math.ceil((rbt12 * Math.round(FATOR_R_THRESHOLD * 100)) / 100) - payroll12) : 0;

  const rolling12 = all.slice(1).reduce((a, k) => a + Math.max(0, byYm.get(k).revenueCents), 0);
  const yearToDate = all.filter((k) => k >= yearStart).reduce((a, k) => a + Math.max(0, byYm.get(k).revenueCents), 0);
  const worst = Math.max(rolling12, yearToDate);
  const ceilingPct = worst / CEILING_CENTS;

  return {
    rbt12Cents: rbt12,
    payroll12Cents: payroll12,
    fatorR,
    fatorRThreshold: FATOR_R_THRESHOLD,
    fatorRDistance: fatorR == null ? null : fatorR - FATOR_R_THRESHOLD,
    anexoByFatorR: fatorR == null ? "V" : fatorR >= FATOR_R_THRESHOLD ? "III" : "V",
    payrollGap12Cents: payrollGap,
    payrollGapMonthlyCents: Math.ceil(payrollGap / 12),
    monthRevenueCents: byYm.get(ym).revenueCents,
    monthRevenueSource: byYm.get(ym).source,
    ceiling: {
      limitCents: CEILING_CENTS,
      yearToDateCents: yearToDate,
      rolling12Cents: rolling12,
      pct: ceilingPct,
      remainingCents: Math.max(0, CEILING_CENTS - worst),
      alert: ceilingPct >= CEILING_ALERT,
      alertAt: CEILING_ALERT,
    },
    months: series,
  };
}

async function revenueByStream(db, p) {
  const { rows } = await db.query(
    `SELECT l.revenue_stream, s.label, s.simples_anexo, s.lc116_item, s.cnae, s.needs_accountant,
            COALESCE(l.anexo_applied, '') AS anexo_applied,
            COUNT(*) FILTER (WHERE l.entry_kind = 'SALE')::int AS sales,
            COALESCE(SUM(l.gross_amount_cents) FILTER (WHERE l.entry_kind = 'SALE'), 0)::bigint AS sale_gross,
            COALESCE(SUM(l.platform_gross_revenue_cents) FILTER (WHERE l.entry_kind = 'SALE'), 0)::bigint AS sale_base,
            COALESCE(SUM(l.platform_gross_revenue_cents) FILTER (WHERE l.entry_kind <> 'SALE'), 0)::bigint AS returns_base,
            COALESCE(SUM(l.platform_gross_revenue_cents), 0)::bigint AS net_base,
            COALESCE(SUM(l.tax_provision_cents), 0)::bigint AS tax,
            COALESCE(SUM(l.cbs_amount_cents), 0)::bigint AS cbs,
            COALESCE(SUM(l.ibs_amount_cents), 0)::bigint AS ibs
       FROM public.tb_fin_ledger l
       LEFT JOIN public.tb_tax_stream s ON s.revenue_stream = l.revenue_stream
      WHERE l.occurred_at >= $1 AND l.occurred_at < $2
        AND l.entry_kind = ANY($3::text[])
      GROUP BY 1,2,3,4,5,6,7
      ORDER BY net_base DESC, 1, 7`,
    [p.from, p.to, REVENUE_KINDS]
  );
  return rows.map((r) => ({
    revenueStream: r.revenue_stream,
    label: r.label,
    anexo: r.simples_anexo,
    anexoApplied: r.anexo_applied || null,
    lc116Item: r.lc116_item,
    cnae: r.cnae,
    needsAccountant: !!r.needs_accountant,
    sales: r.sales,
    saleGrossCents: n(r.sale_gross),
    saleBaseCents: n(r.sale_base),
    returnsBaseCents: n(r.returns_base),
    netBaseCents: n(r.net_base),
    taxProvisionCents: n(r.tax),
    cbsCents: n(r.cbs),
    ibsCents: n(r.ibs),
  }));
}

/**
 * Reforma 2027 (D18): CBS e IBS. Enquanto o perfil do mês for Simples Nacional, a empresa
 * recolhe pelo DAS e as colunas do livro ficam zeradas; o relatório mostra o total (0) e o
 * regime. Linha com CBS/IBS ≠ 0 dentro do Simples vira aviso (alguém destacou sem decisão).
 */
async function reformOfMonth(db, p, totals) {
  const { rows } = await db.query(
    `SELECT regime FROM public.tb_tax_profile
      WHERE valid_from <= ($1::timestamptz AT TIME ZONE '${TZ}')::date
        AND (valid_to IS NULL OR valid_to >= ($1::timestamptz AT TIME ZONE '${TZ}')::date)
      ORDER BY valid_from DESC LIMIT 1`,
    [p.from]
  );
  const regime = rows[0] ? rows[0].regime : null;
  const inDas = regime === "SIMPLES_NACIONAL";
  const { rows: nz } = await db.query(
    `SELECT COUNT(*)::int AS n FROM public.tb_fin_ledger
      WHERE occurred_at >= $1 AND occurred_at < $2
        AND (cbs_amount_cents <> 0 OR ibs_amount_cents <> 0 OR cbs_rate <> 0 OR ibs_rate <> 0)`,
    [p.from, p.to]
  );
  const nonZeroLines = nz[0].n;
  return {
    regime,
    inDas,
    cbsCents: totals.cbsCents,
    ibsCents: totals.ibsCents,
    nonZeroLines,
    warning: inDas && nonZeroLines > 0 ? "cbs_ibs_in_das" : null,
  };
}

/** Soma por uma chave (anexo aplicado ou item LC 116). */
function rollup(streams, keyOf) {
  const map = new Map();
  for (const s of streams) {
    const k = keyOf(s) || "(sem)";
    const cur = map.get(k) || { key: k, netBaseCents: 0, taxProvisionCents: 0 };
    cur.netBaseCents += s.netBaseCents;
    cur.taxProvisionCents += s.taxProvisionCents;
    map.set(k, cur);
  }
  return [...map.values()].sort((a, b) => b.netBaseCents - a.netBaseCents);
}

async function thirdParties(db, p) {
  const { rows } = await db.query(
    `SELECT l.rail,
            COALESCE(SUM(l.third_party_amount_cents) FILTER (WHERE l.entry_kind <> 'ESCROW_RELEASE'), 0)::bigint AS via_sales,
            COALESCE(SUM(l.third_party_amount_cents) FILTER (
              WHERE l.entry_kind = 'ESCROW_RELEASE'
                AND NOT EXISTS (SELECT 1 FROM public.tb_fin_ledger s
                                 WHERE s.entry_kind = 'SALE' AND s.flow_type = l.flow_type AND s.source_id = l.source_id)
            ), 0)::bigint AS via_release,
            COUNT(*) FILTER (WHERE l.third_party_amount_cents <> 0)::int AS lines
       FROM public.tb_fin_ledger l
      WHERE l.occurred_at >= $1 AND l.occurred_at < $2
      GROUP BY 1 ORDER BY 1`,
    [p.from, p.to]
  );
  const byRail = rows
    .map((r) => ({
      rail: r.rail,
      label: RAIL_LABELS[r.rail] || r.rail,
      split: SPLIT_RAILS.has(r.rail),
      totalCents: n(r.via_sales) + n(r.via_release),
      releasedFromEscrowCents: n(r.via_release),
      lines: r.lines,
    }))
    .filter((r) => r.totalCents !== 0 || r.lines > 0);
  return {
    splitTotalCents: byRail.filter((r) => r.split).reduce((a, r) => a + r.totalCents, 0),
    allTotalCents: byRail.reduce((a, r) => a + r.totalCents, 0),
    byRail,
  };
}

async function gatewayFees(db, p) {
  const { rows } = await db.query(
    `SELECT l.rail, COALESCE(l.gateway_fee_payer, '') AS payer,
            COUNT(*) FILTER (WHERE l.gateway_fee_cents IS NOT NULL)::int AS measured,
            COUNT(*) FILTER (WHERE l.gateway_fee_cents IS NULL)::int AS unmeasured,
            COALESCE(SUM(l.gateway_fee_cents), 0)::bigint AS total
       FROM public.tb_fin_ledger l
      WHERE l.occurred_at >= $1 AND l.occurred_at < $2
        AND l.entry_kind IN ('SALE','REFUND','CHARGEBACK','ADS_REFUND','ESCROW_RELEASE')
      GROUP BY 1,2 ORDER BY 1,2`,
    [p.from, p.to]
  );
  const byRail = rows.map((r) => ({
    rail: r.rail,
    label: RAIL_LABELS[r.rail] || r.rail,
    payer: r.payer || null,
    measured: r.measured,
    unmeasured: r.unmeasured,
    totalCents: n(r.total),
  }));
  return {
    totalCents: byRail.reduce((a, r) => a + r.totalCents, 0),
    measured: byRail.reduce((a, r) => a + r.measured, 0),
    unmeasured: byRail.reduce((a, r) => a + r.unmeasured, 0),
    byRail,
  };
}

async function returnsOfMonth(db, p) {
  const { rows } = await db.query(
    `SELECT l.entry_kind, COUNT(*)::int AS lines,
            COALESCE(SUM(l.gross_amount_cents), 0)::bigint AS gross,
            COALESCE(SUM(l.platform_gross_revenue_cents), 0)::bigint AS base,
            COALESCE(SUM(l.tax_provision_cents), 0)::bigint AS tax
       FROM public.tb_fin_ledger l
      WHERE l.occurred_at >= $1 AND l.occurred_at < $2
        AND l.entry_kind = ANY($3::text[])
      GROUP BY 1 ORDER BY 1`,
    [p.from, p.to, RETURN_KINDS]
  );
  const byKind = rows.map((r) => ({
    kind: r.entry_kind,
    lines: r.lines,
    grossCents: n(r.gross),
    baseCents: n(r.base),
    taxCents: n(r.tax),
  }));
  return {
    lines: byKind.reduce((a, r) => a + r.lines, 0),
    grossCents: byKind.reduce((a, r) => a + r.grossCents, 0),
    baseCents: byKind.reduce((a, r) => a + r.baseCents, 0),
    taxCents: byKind.reduce((a, r) => a + r.taxCents, 0),
    byKind,
  };
}

/**
 * B8: comissões de afiliado PAGAS no mês (despesa nossa, não receita). Separa Pix com
 * NFS-e do afiliado (regra fiscal), Pix sem a regra (como antes) e Gold (não é
 * dinheiro). Sem as colunas da mig 744 (banco antigo) devolve available=false.
 */
async function affiliateCommissions(db, p) {
  try {
    const { rows } = await db.query(
      `SELECT b.payout_method, b.fiscal_rule,
              COUNT(*)::int AS batches,
              COUNT(*) FILTER (WHERE b.nfse_number IS NOT NULL)::int AS with_nfse,
              COALESCE(SUM(b.total_cents), 0)::bigint AS cents,
              COALESCE(SUM(b.gold_amount), 0)::bigint AS gold
         FROM public.tb_affiliate_payout_batch b
        WHERE b.status = 'PAID' AND b.paid_at >= $1 AND b.paid_at < $2
        GROUP BY 1, 2 ORDER BY 1, 2`,
      [p.from, p.to]
    );
    const pick = (fn) => rows.filter(fn);
    const sum = (rs, k) => rs.reduce((a, r) => a + n(r[k]), 0);
    const pixB8 = pick((r) => r.payout_method === "pix" && r.fiscal_rule === "b8");
    const pixLegacy = pick((r) => r.payout_method === "pix" && r.fiscal_rule !== "b8");
    const gold = pick((r) => r.payout_method === "gold");
    return {
      available: true,
      pixWithNfseCents: sum(pixB8, "cents"),
      pixWithNfseBatches: sum(pixB8, "batches"),
      pixLegacyCents: sum(pixLegacy, "cents"),
      pixLegacyBatches: sum(pixLegacy, "batches"),
      pixLegacyWithNfse: sum(pixLegacy, "with_nfse"),
      goldCommissionCents: sum(gold, "cents"),
      goldAmount: sum(gold, "gold"),
      goldBatches: sum(gold, "batches"),
    };
  } catch (err) {
    if (err.code === "42P01" || err.code === "42703") return { available: false };
    throw err;
  }
}

/**
 * DAS do mês lido do painel de contabilidade. Empresa: a escolhida (?company=);
 * sem escolha, a única empresa do Simples ativa. Mais de uma → pede a escolha.
 */
async function dasOfMonth(db, p, companyId, provisionCents) {
  let companies;
  try {
    ({ rows: companies } = await db.query(
      `SELECT id_company, name, cnpj, regime FROM public.tb_acct_company
        WHERE deleted_at IS NULL ORDER BY name`
    ));
  } catch (err) {
    if (err.code === "42P01") return { available: false, reason: "accounting_missing", companies: [] };
    throw err;
  }
  const list = companies.map((c) => ({ idCompany: c.id_company, name: c.name, cnpj: c.cnpj, regime: c.regime }));
  let chosen = null;
  if (companyId) {
    chosen = list.find((c) => c.idCompany === companyId) || null;
    if (!chosen) throw new FiscalReportError("unknown_company", "empresa não encontrada no painel de contabilidade", 404);
  } else {
    const simples = list.filter((c) => c.regime === "simples");
    if (simples.length === 1) chosen = simples[0];
  }
  if (!chosen) {
    return {
      available: false,
      reason: list.length ? "choose_company" : "no_company",
      companies: list,
      provisionCents,
    };
  }
  const competence = `${p.label}-01`;
  const { rows } = await db.query(
    `SELECT id_obligation, name, status, due_date::text AS due_date, paid_at::text AS paid_at,
            amount_cents::bigint AS amount_cents, paid_amount_cents::bigint AS paid_amount_cents
       FROM public.tb_acct_obligation
      WHERE id_company = $1 AND kind = 'payment'
        AND name ILIKE 'DAS%' AND name NOT ILIKE 'DASN%'
        AND competence >= $2::date AND competence < ($2::date + INTERVAL '1 month')
        AND status <> 'canceled'
      ORDER BY due_date`,
    [chosen.idCompany, competence]
  );
  const obligations = rows.map((r) => ({
    idObligation: r.id_obligation,
    name: r.name,
    status: r.status,
    dueDate: r.due_date,
    paidAt: r.paid_at,
    amountCents: nOrNull(r.amount_cents),
    paidAmountCents: nOrNull(r.paid_amount_cents),
  }));
  const paid = obligations
    .filter((o) => o.status === "paid")
    .reduce((a, o) => a + n(o.paidAmountCents != null ? o.paidAmountCents : o.amountCents), 0);
  const launched = obligations.some((o) => o.status === "paid");
  return {
    available: true,
    company: chosen,
    companies: list,
    obligations,
    provisionCents,
    paidCents: launched ? paid : null,
    // positivo = pagou mais do que reservou; negativo = reservou mais do que pagou.
    diffCents: launched ? paid - provisionCents : null,
    status: launched ? "paid" : obligations.length ? "pending" : "not_launched",
  };
}

/**
 * @param {{ query:Function }} db
 * @param {string} month AAAA-MM
 * @param {{ companyId?:string|null }} [opts]
 */
async function monthReport(db, month, { companyId = null, includeDocs = false } = {}) {
  const p = Nfse.parseMonth(month);
  const streams = await revenueByStream(db, p);
  const totals = streams.reduce(
    (a, s) => ({
      saleGrossCents: a.saleGrossCents + s.saleGrossCents,
      saleBaseCents: a.saleBaseCents + s.saleBaseCents,
      returnsBaseCents: a.returnsBaseCents + s.returnsBaseCents,
      netBaseCents: a.netBaseCents + s.netBaseCents,
      taxProvisionCents: a.taxProvisionCents + s.taxProvisionCents,
      cbsCents: a.cbsCents + s.cbsCents,
      ibsCents: a.ibsCents + s.ibsCents,
      sales: a.sales + s.sales,
    }),
    { saleGrossCents: 0, saleBaseCents: 0, returnsBaseCents: 0, netBaseCents: 0, taxProvisionCents: 0, cbsCents: 0, ibsCents: 0, sales: 0 }
  );
  const [thirdParty, fees, returns, simples, nfse, affiliates, reform, habituality] = await Promise.all([
    thirdParties(db, p),
    gatewayFees(db, p),
    returnsOfMonth(db, p),
    simplesIndicators(db, p.ym),
    Nfse.listMonth(db, month),
    affiliateCommissions(db, p),
    reformOfMonth(db, p, totals),
    Habituality.monthAlerts(db, p.label),
  ]);
  const das = await dasOfMonth(db, p, companyId, totals.taxProvisionCents);
  return {
    month: p.label,
    revenue: {
      totals,
      byStream: streams,
      byAnexo: rollup(streams, (s) => s.anexoApplied || s.anexo),
      byLc116: rollup(streams, (s) => s.lc116Item),
    },
    tax: das,
    thirdParty,
    fees,
    returns,
    simples,
    nfse: {
      counts: nfse.counts,
      missingDoc: nfse.missingDoc,
      pendingBaseCents: nfse.pendingBaseCents,
      total: nfse.items.length,
    },
    affiliates,
    reform,
    habituality: {
      settings: habituality.settings,
      personSellers: habituality.personSellers,
      near: habituality.near,
      flagged: habituality.flagged.map((f) => ({
        sellerDocMasked: Habituality.maskCpf(f.sellerDoc),
        ...(includeDocs ? { sellerDoc: f.sellerDoc } : {}), // CPF inteiro só no ZIP do contador
        sellerUserId: f.sellerUserId,
        sellerName: f.sellerName,
        sales: f.sales,
        grossCents: f.grossCents,
        reasons: f.reasons,
        notifiedAt: f.notifiedAt,
      })),
    },
  };
}

// ── Exportação ZIP ──────────────────────────────────────────────────────────

const BRT = new Intl.DateTimeFormat("pt-BR", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
const reais = (c) => (c == null ? "" : Number(c) / 100);
const pct = (x) => (x == null ? "" : Math.round(x * 10000) / 100);

const LEDGER_COLUMNS = [
  ["idLedger", "ID livro"],
  ["date", "Data (Brasília)"],
  ["kind", "Tipo"],
  ["flowType", "Fluxo"],
  ["rail", "Trilho"],
  ["stream", "Categoria"],
  ["anexo", "Anexo aplicado"],
  ["lc116", "Item LC 116"],
  ["gross", "Bruto (R$)", true],
  ["thirdParty", "Terceiros (R$)", true],
  ["base", "Receita da plataforma (R$)", true],
  ["rate", "Alíquota (%)", true],
  ["tax", "Imposto reservado (R$)", true],
  ["cbsRate", "CBS (%)", true],
  ["cbs", "CBS (R$)", true],
  ["ibsRate", "IBS (%)", true],
  ["ibs", "IBS (R$)", true],
  ["fee", "Tarifa do gateway (R$)", true],
  ["feePayer", "Tarifa paga por"],
  ["takerName", "Tomador"],
  ["takerDoc", "CPF/CNPJ tomador"],
  ["sellerDoc", "CPF/CNPJ vendedor"],
  ["reverses", "Estorna o ID"],
  ["paymentId", "ID pagamento"],
  ["sourceId", "ID origem"],
];

async function ledgerLines(db, p) {
  const { rows } = await db.query(
    `SELECT l.*, s.label AS stream_label, s.lc116_item
       FROM public.tb_fin_ledger l
       LEFT JOIN public.tb_tax_stream s ON s.revenue_stream = l.revenue_stream
      WHERE l.occurred_at >= $1 AND l.occurred_at < $2
      ORDER BY l.occurred_at, l.id_ledger`,
    [p.from, p.to]
  );
  return rows.map((r) => ({
    idLedger: Number(r.id_ledger),
    date: BRT.format(new Date(r.occurred_at)),
    kind: r.entry_kind,
    flowType: r.flow_type,
    rail: r.rail,
    stream: r.stream_label || r.revenue_stream,
    anexo: r.anexo_applied || "",
    lc116: r.lc116_item || "",
    gross: reais(r.gross_amount_cents),
    thirdParty: reais(r.third_party_amount_cents),
    base: reais(r.platform_gross_revenue_cents),
    rate: pct(Number(r.tax_rate_applied)),
    tax: reais(r.tax_provision_cents),
    cbsRate: pct(Number(r.cbs_rate)),
    cbs: reais(r.cbs_amount_cents),
    ibsRate: pct(Number(r.ibs_rate)),
    ibs: reais(r.ibs_amount_cents),
    fee: reais(r.gateway_fee_cents),
    feePayer: r.gateway_fee_payer || "",
    takerName: r.taker_name || "",
    takerDoc: onlyDigits(r.taker_doc),
    sellerDoc: onlyDigits(r.seller_doc),
    reverses: r.reverses_id_ledger ? Number(r.reverses_id_ledger) : "",
    paymentId: r.provider_payment_id || "",
    sourceId: r.source_id,
  }));
}

function csvCell(v, money) {
  if (money && typeof v === "number") return v.toFixed(2).replace(".", ",");
  if (typeof v === "number") return String(v).replace(".", ",");
  const s = String(v == null ? "" : v);
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** rows[0] = cabeçalho; moneyCols = índices numéricos com 2 casas. */
function tableCsv(rows, moneyCols = new Set()) {
  return "﻿" + rows.map((row, i) => row.map((v, c) => csvCell(v, i > 0 && moneyCols.has(c))).join(";")).join("\r\n") + "\r\n";
}

/** Resumo do mês em linhas "seção / item / valor" (vira CSV e XLSX). */
function summaryRows(rep) {
  const out = [["Seção", "Item", "Valor", "Observação"]];
  const add = (sec, item, val, obs = "") => out.push([sec, item, val, obs]);
  const R = rep.revenue.totals;
  add("Receita", "Vendas (bruto, R$)", reais(R.saleGrossCents));
  add("Receita", "Receita da plataforma nas vendas (R$)", reais(R.saleBaseCents));
  add("Receita", "Devoluções e estornos (R$)", reais(R.returnsBaseCents));
  add("Receita", "Receita líquida do mês (R$)", reais(R.netBaseCents));
  for (const s of rep.revenue.byStream) {
    add("Receita por categoria", `${s.label || s.revenueStream} · anexo ${s.anexoApplied || s.anexo || "?"} · LC 116 ${s.lc116Item || "?"}`,
      reais(s.netBaseCents), s.needsAccountant ? "provisório: confirmar com o contador" : "");
  }
  for (const a of rep.revenue.byAnexo) add("Receita por anexo", `Anexo ${a.key}`, reais(a.netBaseCents));
  for (const a of rep.revenue.byLc116) add("Receita por item LC 116", a.key, reais(a.netBaseCents));
  const T = rep.tax;
  add("Imposto", "Reservado no livro (R$)", reais(R.taxProvisionCents));
  if (T.available) {
    add("Imposto", "DAS pago (R$)", T.paidCents == null ? "" : reais(T.paidCents), T.paidCents == null ? "DAS do mês ainda não lançado como pago" : T.company.name);
    add("Imposto", "Diferença pago − reservado (R$)", T.diffCents == null ? "" : reais(T.diffCents));
  } else {
    add("Imposto", "DAS pago (R$)", "", "escolha a empresa no painel de contabilidade");
  }
  const F = rep.reform;
  if (F) {
    const why = F.inDas ? "zerado: a empresa recolhe pelo DAS (Simples Nacional)" : `regime ${F.regime || "?"}: destacar conforme o contador`;
    add("Reforma 2027 (CBS/IBS)", "Regime do mês", F.regime || "sem perfil", F.inDas ? "Simples Nacional (DAS)" : "");
    add("Reforma 2027 (CBS/IBS)", "CBS (R$)", reais(F.cbsCents), why);
    add("Reforma 2027 (CBS/IBS)", "IBS (R$)", reais(F.ibsCents), why);
    if (F.warning) add("Reforma 2027 (CBS/IBS)", "Linhas com CBS/IBS no DAS", F.nonZeroLines, "conferir: no Simples estas colunas ficam zeradas");
  }
  add("Terceiros", "Total pelo split (Asaas e MP Split, R$)", reais(rep.thirdParty.splitTotalCents), "não é receita da plataforma");
  for (const r of rep.thirdParty.byRail) add("Terceiros", r.label, reais(r.totalCents));
  add("Tarifas", "Total apurado (R$)", reais(rep.fees.totalCents), `${rep.fees.measured} apuradas, ${rep.fees.unmeasured} não apuradas`);
  for (const f of rep.fees.byRail) add("Tarifas", `${f.label}${f.payer ? ` (paga por ${f.payer})` : ""}`, reais(f.totalCents), `${f.measured} apuradas, ${f.unmeasured} não apuradas`);
  for (const k of rep.returns.byKind) add("Devoluções", `${k.kind} (${k.lines})`, reais(k.baseCents), `imposto ${reais(k.taxCents)}`);
  const S = rep.simples;
  add("Simples", "RBT12 (R$)", reais(S.rbt12Cents), "12 meses anteriores");
  add("Simples", "Folha 12 meses (R$)", reais(S.payroll12Cents));
  add("Simples", "Fator R (%)", pct(S.fatorR), `limite ${pct(S.fatorRThreshold)}% → anexo ${S.anexoByFatorR}`);
  add("Simples", "Folha que falta em 12 meses para 28% (R$)", reais(S.payrollGap12Cents), `≈ ${reais(S.payrollGapMonthlyCents)} por mês`);
  add("Simples", "Receita no ano até o mês (R$)", reais(S.ceiling.yearToDateCents));
  add("Simples", "Receita em 12 meses até o mês (R$)", reais(S.ceiling.rolling12Cents));
  add("Simples", "Uso do teto (%)", pct(S.ceiling.pct), S.ceiling.alert ? "ALERTA: passou de 80% do teto" : "");
  const N = rep.nfse;
  for (const [st, c] of Object.entries(N.counts)) add("NFS-e", st, c);
  add("NFS-e", "Sem documento do tomador", N.missingDoc);
  const A = rep.affiliates;
  if (A && A.available) {
    add("Afiliados (despesa)", "Comissão paga em R$ com NFS-e do afiliado (CNPJ)", reais(A.pixWithNfseCents), `${A.pixWithNfseBatches} lote(s)`);
    add("Afiliados (despesa)", "Comissão paga em R$ fora da regra fiscal", reais(A.pixLegacyCents),
      A.pixLegacyBatches ? `${A.pixLegacyBatches} lote(s) — conferir com o contador (pessoa física pede RPA)` : "");
    add("Afiliados (despesa)", "Comissão paga em Gold (não é dinheiro)", A.goldAmount, `${A.goldBatches} lote(s), equivale a ${reais(A.goldCommissionCents)}`);
  }
  const H = rep.habituality;
  if (H) {
    const lim = `limites: ${H.settings.maxSalesMonth} vendas ou ${reais(H.settings.maxAmountCents)} no mês${H.settings.needsAccountant ? " (provisórios: confirmar com o contador)" : ""}`;
    add("Habitualidade (vendedor PF)", "Vendedores pessoa física no mês", H.personSellers, lim);
    add("Habitualidade (vendedor PF)", "Acima do limite", H.flagged.length, H.settings.notifySeller ? "aviso ao vendedor ligado" : "aviso ao vendedor desligado");
    add("Habitualidade (vendedor PF)", "Perto do limite (80%)", H.near);
    for (const f of H.flagged) {
      add("Habitualidade (vendedor PF)", `${f.sellerDoc || f.sellerDocMasked}${f.sellerName ? " · " + f.sellerName : ""}`,
        reais(f.grossCents), `${f.sales} venda(s); passou de ${f.reasons.map((r) => (r === "sales" ? "vendas" : "valor")).join(" e ")}`);
    }
  }
  return out;
}

async function exportZip(db, month, opts = {}) {
  const rep = await monthReport(db, month, { ...opts, includeDocs: true });
  const p = Nfse.parseMonth(month);
  const lines = await ledgerLines(db, p);
  const ledgerRows = [LEDGER_COLUMNS.map((c) => c[1]), ...lines.map((l) => LEDGER_COLUMNS.map(([k]) => l[k]))];
  const ledgerMoney = new Set(LEDGER_COLUMNS.map((c, i) => (c[2] ? i : -1)).filter((i) => i >= 0));
  const summary = summaryRows(rep);
  const [nfseCsv, nfseXlsx] = await Promise.all([
    Nfse.exportMonth(db, month, "csv"),
    Nfse.exportMonth(db, month, "xlsx"),
  ]);
  const m = rep.month;
  const readme = [
    `Fechamento fiscal ${m} — Freelandoo`,
    "",
    `resumo-${m}.csv/.xlsx  receita por categoria, anexo e item LC 116; imposto reservado × DAS pago;`,
    "                       terceiros pelo split; tarifas; devoluções; RBT12, Fator R e teto do Simples; fila de NFS-e;",
    "                       Reforma 2027 (CBS/IBS, zerados enquanto a empresa recolhe pelo DAS); habitualidade de vendedor PF.",
    `livro-${m}.csv/.xlsx   todas as linhas do livro fiscal do mês (estorno = linha negativa que aponta a venda),`,
    "                       com as colunas CBS e IBS (alíquota e valor).",
    `nfse-${m}.csv/.xlsx    notas a emitir (mesmo arquivo da aba Notas).`,
    "",
    "Valores em reais. CSV com ponto e vírgula e vírgula decimal. Horário de Brasília.",
    "Contém CPF/CNPJ de tomadores: uso restrito à contabilidade.",
    "",
  ].join("\r\n");
  const files = [
    { name: "LEIA-ME.txt", data: readme },
    { name: `resumo-${m}.csv`, data: tableCsv(summary, new Set()) },
    { name: `resumo-${m}.xlsx`, data: buildXlsx(summary, { sheetName: `Resumo ${m}` }) },
    { name: `livro-${m}.csv`, data: tableCsv(ledgerRows, ledgerMoney) },
    { name: `livro-${m}.xlsx`, data: buildXlsx(ledgerRows, { sheetName: `Livro ${m}` }) },
    { name: nfseCsv.filename, data: nfseCsv.body },
    { name: nfseXlsx.filename, data: nfseXlsx.body },
  ];
  return {
    filename: `fiscal-${m}.zip`,
    contentType: "application/zip",
    body: buildZip(files),
    files: files.map((f) => f.name),
    ledgerLines: lines.length,
  };
}

module.exports = {
  monthReport,
  exportZip,
  summaryRows,
  simplesIndicators,
  FiscalReportError,
  CEILING_ALERT,
};
