// src/services/tax/FiscalAdminService.js
//
// Painel admin fiscal — configuração (Projeto B, fatia B3). Tudo o que o
// contador/admin ajusta sem migration:
//   • categorias de receita (tb_tax_stream): item LC 116, CNAE, anexo, código NFS-e;
//   • perfil tributário com vigência (tb_tax_profile): só ABRE perfil novo — o
//     vigente é fechado na véspera; linha antiga nunca é editada;
//   • folha e receita declarada do mês (tb_tax_month), que alimentam Fator R e RBT12;
//   • rota por fluxo (tb_payment_route): taxa, mínimo, máximo e trilho. Trocar o
//     trilho é a chave liga/desliga da D2 e exige confirmação explícita.
//
// Cada função recebe o `client` (pool ou cliente de transação) para o teste
// rodar dentro de BEGIN/ROLLBACK. Erro de entrada = FiscalAdminError com status.

const PaymentRouter = require("../payments/PaymentRouter");
const { resolveRate, brDate } = require("./TaxEngine");
const { OWN_REVENUE_TYPES } = require("../finance/OwnRevenueLedgerHook");

const ANEXOS = ["I", "II", "III", "IV", "V", "III_V"];
const REGIMES = ["SIMPLES_NACIONAL", "LUCRO_PRESUMIDO", "LUCRO_REAL"];
const RATE_SOURCES = ["SIMPLES_EFFECTIVE", "MANUAL"];
const RAILS = ["mp", "mp_split", "asaas_escrow", "legacy_mp_holdback"];
const RATE_FIELDS = ["iss_rate", "pis_rate", "cofins_rate", "irpj_rate", "csll_rate", "cbs_rate", "ibs_rate"];
const OWN_SET = new Set(OWN_REVENUE_TYPES);

class FiscalAdminError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}
const bad = (code, message, extra) => new FiscalAdminError(code, message, 400, extra);

// ── helpers de entrada ──────────────────────────────────────────────────────
function optText(v, max = 200) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (s.length > max) throw bad("too_long", `texto acima de ${max} caracteres`);
  return s;
}

function intCents(v, field, { nullable = false } = {}) {
  if (v === undefined) return undefined;
  if (v === null || v === "") {
    if (nullable) return null;
    throw bad("invalid_" + field, `${field} é obrigatório`);
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 1e13) throw bad("invalid_" + field, `${field} deve ser inteiro ≥ 0 (centavos)`);
  return n;
}

function rateFraction(v, field) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n >= 1) throw bad("invalid_" + field, `${field} deve ser fração entre 0 e 1 (0,06 = 6%)`);
  return Number(n.toFixed(5));
}

function isoDate(v, field) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad("invalid_" + field, `${field} deve ser AAAA-MM-DD`);
  const d = new Date(v + "T12:00:00Z");
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw bad("invalid_" + field, `${field} não é uma data válida`);
  return v;
}

function dayBefore(iso) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// ── categorias de receita ───────────────────────────────────────────────────
async function listStreams(client) {
  const { rows } = await client.query(
    `SELECT s.revenue_stream, s.label, s.lc116_item, s.cnae, s.simples_anexo, s.nfse_service_code,
            s.nfse_municipal_code, s.nfse_nbs_code,
            s.needs_accountant, s.note, s.updated_at,
            COALESCE((SELECT array_agg(r.flow_type ORDER BY r.flow_type)
                        FROM public.tb_payment_route r WHERE r.revenue_stream = s.revenue_stream), '{}') AS flows
       FROM public.tb_tax_stream s
      ORDER BY s.revenue_stream`
  );
  return rows;
}

/**
 * Campos aceitos: lc116_item ('17.25'), cnae ('6319-4/00'), simples_anexo,
 * nfse_service_code, needs_accountant (false = contador confirmou), note.
 */
async function updateStream(client, revenueStream, body = {}) {
  const sets = [];
  const vals = [];
  const put = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };

  const lc = optText(body.lc116_item, 10);
  if (lc !== undefined) {
    if (lc !== null && !/^\d{1,2}\.\d{2}$/.test(lc)) throw bad("invalid_lc116_item", "item LC 116 no formato 17.25");
    put("lc116_item", lc);
  }
  const cnae = optText(body.cnae, 12);
  if (cnae !== undefined) {
    if (cnae !== null && !/^\d{4}-?\d\/?\d{2}$/.test(cnae)) throw bad("invalid_cnae", "CNAE no formato 6319-4/00");
    put("cnae", cnae);
  }
  if (body.simples_anexo !== undefined) {
    const a = body.simples_anexo === null || body.simples_anexo === "" ? null : String(body.simples_anexo);
    if (a !== null && !ANEXOS.includes(a)) throw bad("invalid_simples_anexo", "anexo deve ser I, II, III, IV, V ou III_V");
    put("simples_anexo", a);
  }
  const code = optText(body.nfse_service_code, 20);
  if (code !== undefined) {
    // B11: código de tributação nacional (cTribNac) = 6 dígitos (item, subitem, desdobro). Aceita "01.05.01".
    if (code !== null && !/^\d{2}\.?\d{2}\.?\d{2}$/.test(code)) throw bad("invalid_nfse_service_code", "código de tributação nacional com 6 dígitos (ex.: 01.05.01)");
    put("nfse_service_code", code);
  }
  const mun = optText(body.nfse_municipal_code, 3);
  if (mun !== undefined) {
    if (mun !== null && !/^\d{3}$/.test(mun)) throw bad("invalid_nfse_municipal_code", "código de tributação municipal com 3 dígitos");
    put("nfse_municipal_code", mun);
  }
  const nbs = optText(body.nfse_nbs_code, 12);
  if (nbs !== undefined) {
    if (nbs !== null && !/^\d{9}$/.test(nbs.replace(/\D/g, ""))) throw bad("invalid_nfse_nbs_code", "código NBS com 9 dígitos");
    put("nfse_nbs_code", nbs === null ? null : nbs.replace(/\D/g, ""));
  }
  const note = optText(body.note, 500);
  if (note !== undefined) put("note", note);
  if (body.needs_accountant !== undefined) {
    if (typeof body.needs_accountant !== "boolean") throw bad("invalid_needs_accountant", "needs_accountant é booleano");
    put("needs_accountant", body.needs_accountant);
  }
  if (!sets.length) throw bad("nothing_to_update", "nada para alterar");

  vals.push(revenueStream);
  const { rows } = await client.query(
    `UPDATE public.tb_tax_stream SET ${sets.join(", ")}, updated_at = now()
      WHERE revenue_stream = $${vals.length}
      RETURNING revenue_stream, label, lc116_item, cnae, simples_anexo, nfse_service_code, nfse_municipal_code, nfse_nbs_code,
                needs_accountant, note, updated_at`,
    vals
  );
  if (!rows.length) throw new FiscalAdminError("stream_not_found", "categoria não existe", 404);
  return rows[0];
}

// ── perfil tributário ───────────────────────────────────────────────────────
const PROFILE_COLS = `id_tax_profile, regime, valid_from::text AS valid_from, valid_to::text AS valid_to,
  rate_source, rate_override, ${RATE_FIELDS.join(", ")}, note, created_by, created_at`;

async function listProfiles(client) {
  const { rows } = await client.query(`SELECT ${PROFILE_COLS} FROM public.tb_tax_profile ORDER BY valid_from DESC`);
  return rows;
}

/**
 * Abre um perfil novo a partir de `valid_from` e fecha o vigente na véspera.
 * Nunca retroativo (o livro já gravou alíquota e perfil das vendas passadas):
 * `valid_from` ≥ hoje (Brasília) e depois do início do perfil em aberto.
 * Precisa de transação: usa o `client` como está se `inTransaction`, senão
 * abre BEGIN/COMMIT nele.
 */
async function openProfile(client, body = {}, { userId = null, today = brDate(new Date()), inTransaction = false } = {}) {
  const regime = String(body.regime || "");
  if (!REGIMES.includes(regime)) throw bad("invalid_regime", "regime inválido");
  const validFrom = isoDate(body.valid_from, "valid_from");
  if (validFrom < today) throw bad("retroactive_profile", "a vigência não pode começar antes de hoje", { today });
  const rateSource = String(body.rate_source || "SIMPLES_EFFECTIVE");
  if (!RATE_SOURCES.includes(rateSource)) throw bad("invalid_rate_source", "rate_source inválido");
  const rateOverride = rateFraction(body.rate_override, "rate_override");
  if (rateSource === "MANUAL" && rateOverride === null) throw bad("manual_needs_rate", "alíquota manual precisa de rate_override");
  if (regime !== "SIMPLES_NACIONAL" && rateSource !== "MANUAL") {
    throw bad("regime_needs_manual_rate", "fora do Simples a alíquota precisa ser manual");
  }
  const rates = RATE_FIELDS.map((f) => rateFraction(body[f], f));
  const note = optText(body.note, 500) ?? null;

  const own = !inTransaction;
  if (own) await client.query("BEGIN");
  try {
    // Serializa aberturas concorrentes.
    await client.query("LOCK TABLE public.tb_tax_profile IN SHARE ROW EXCLUSIVE MODE");
    const { rows: open } = await client.query(
      `SELECT id_tax_profile, valid_from::text AS valid_from FROM public.tb_tax_profile
        WHERE valid_to IS NULL ORDER BY valid_from DESC LIMIT 1`
    );
    const { rows: later } = await client.query(
      `SELECT 1 FROM public.tb_tax_profile WHERE valid_to IS NOT NULL AND valid_to >= $1::date LIMIT 1`,
      [validFrom]
    );
    if (later.length) throw new FiscalAdminError("profile_overlap", "já existe perfil fechado depois dessa data", 409);
    let closed = null;
    if (open.length) {
      if (validFrom <= open[0].valid_from) {
        throw new FiscalAdminError("profile_overlap", "a vigência nova precisa começar depois do perfil em aberto", 409,
          { open_valid_from: open[0].valid_from });
      }
      const { rows } = await client.query(
        `UPDATE public.tb_tax_profile SET valid_to = $2::date WHERE id_tax_profile = $1
          RETURNING id_tax_profile, valid_to::text AS valid_to`,
        [open[0].id_tax_profile, dayBefore(validFrom)]
      );
      closed = rows[0];
    }
    const { rows } = await client.query(
      `INSERT INTO public.tb_tax_profile (regime, valid_from, rate_source, rate_override, ${RATE_FIELDS.join(", ")}, note, created_by)
       VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING ${PROFILE_COLS}`,
      [regime, validFrom, rateSource, rateOverride, ...rates, note, userId]
    );
    if (own) await client.query("COMMIT");
    return { profile: rows[0], closed };
  } catch (err) {
    if (own) await client.query("ROLLBACK").catch(() => {});
    if (err.constraint === "ex_tax_profile_no_overlap") {
      throw new FiscalAdminError("profile_overlap", "vigência sobreposta a outro perfil", 409);
    }
    throw err;
  }
}

// ── folha e receita do mês ──────────────────────────────────────────────────
async function listMonths(client) {
  const { rows } = await client.query(
    `SELECT ym, payroll_cents::text AS payroll_cents, revenue_cents_declared::text AS revenue_cents_declared, updated_by, updated_at
       FROM public.tb_tax_month ORDER BY ym DESC LIMIT 36`
  );
  return rows.map((r) => ({
    ...r,
    payroll_cents: Number(r.payroll_cents),
    revenue_cents_declared: r.revenue_cents_declared == null ? null : Number(r.revenue_cents_declared),
  }));
}

/** Lança (ou corrige) a folha do mês; receita declarada null = o motor usa o livro. */
async function upsertMonth(client, ym, body = {}, { userId = null } = {}) {
  if (typeof ym !== "string" || !/^\d{4}(0[1-9]|1[0-2])$/.test(ym)) throw bad("invalid_ym", "mês no formato AAAAMM");
  const payroll = intCents(body.payroll_cents, "payroll_cents");
  const declared = intCents(body.revenue_cents_declared === undefined ? null : body.revenue_cents_declared,
    "revenue_cents_declared", { nullable: true });
  const { rows } = await client.query(
    `INSERT INTO public.tb_tax_month (ym, payroll_cents, revenue_cents_declared, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (ym) DO UPDATE SET payroll_cents = EXCLUDED.payroll_cents,
       revenue_cents_declared = EXCLUDED.revenue_cents_declared, updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING ym, payroll_cents::text AS payroll_cents, revenue_cents_declared::text AS revenue_cents_declared, updated_at`,
    [ym, payroll, declared, userId]
  );
  const r = rows[0];
  return { ...r, payroll_cents: Number(r.payroll_cents), revenue_cents_declared: r.revenue_cents_declared == null ? null : Number(r.revenue_cents_declared) };
}

/**
 * Prévia de hoje: Fator R, RBT12, folha 12m e a alíquota que uma venda de
 * licença digital (anexo III_V) pegaria agora. Erro do motor vira campo `error`.
 */
async function ratePreview(client, { date = new Date(), revenueStream = "DIGITAL_LICENSE" } = {}) {
  try {
    const r = await resolveRate(client, { date, revenueStream });
    return {
      date: r.date, revenueStream, rate: r.rate, anexoApplied: r.anexoApplied, fatorR: r.fatorR,
      source: r.source, rbt12Cents: r.rbt12Cents, payroll12Cents: r.payroll12Cents, idTaxProfile: r.idTaxProfile,
      fatorRThreshold: 0.28,
    };
  } catch (err) {
    return { date: brDate(date), revenueStream, error: err.code || err.message };
  }
}

// ── rotas por fluxo ─────────────────────────────────────────────────────────
async function listRoutes(client) {
  const { rows } = await client.query(
    `SELECT flow_type, rail, revenue_stream, platform_fee_percent::float8 AS platform_fee_percent,
            platform_fee_fixed_cents, min_amount_cents, max_amount_cents, escrow_release_days,
            tax_pricing_mode, updated_by, updated_at
       FROM public.tb_payment_route ORDER BY revenue_stream, flow_type`
  );
  return rows.map((r) => ({ ...r, own_revenue: OWN_SET.has(r.flow_type) }));
}

/**
 * Campos: platform_fee_percent (pontos percentuais, 3 = 3%), platform_fee_fixed_cents,
 * min_amount_cents, max_amount_cents (null = sem teto), rail.
 * Trocar o trilho pede `confirm_rail_change === flowType` (o painel manda depois do
 * "tem certeza?"); sem isso → 409 rail_change_needs_confirmation. Receita própria
 * só anda no `mp` (regra 1.2 da master: Freelandoo vendedora → Mercado Pago).
 * Depois de gravar, limpa o cache do PaymentRouter.
 */
async function updateRoute(client, flowType, body = {}, { userId = null } = {}) {
  const { rows: cur } = await client.query(
    `SELECT flow_type, rail, min_amount_cents, max_amount_cents FROM public.tb_payment_route WHERE flow_type = $1`,
    [flowType]
  );
  if (!cur.length) throw new FiscalAdminError("route_not_found", "fluxo sem rota", 404);
  const now = cur[0];

  const sets = [];
  const vals = [];
  const put = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };

  if (body.platform_fee_percent !== undefined) {
    const n = Number(body.platform_fee_percent);
    if (body.platform_fee_percent === null || !Number.isFinite(n) || n < 0 || n >= 100) {
      throw bad("invalid_platform_fee_percent", "taxa em pontos percentuais, de 0 a 99,99");
    }
    put("platform_fee_percent", Number(n.toFixed(4)));
  }
  const fixed = intCents(body.platform_fee_fixed_cents, "platform_fee_fixed_cents");
  if (fixed !== undefined) put("platform_fee_fixed_cents", fixed);
  const min = intCents(body.min_amount_cents, "min_amount_cents");
  if (min !== undefined) put("min_amount_cents", min);
  const max = intCents(body.max_amount_cents, "max_amount_cents", { nullable: true });
  if (max !== undefined) {
    if (max === 0) throw bad("invalid_max_amount_cents", "máximo precisa ser > 0 ou vazio");
    put("max_amount_cents", max);
  }
  const effMin = min !== undefined ? min : Number(now.min_amount_cents);
  const effMax = max !== undefined ? max : now.max_amount_cents == null ? null : Number(now.max_amount_cents);
  if (effMax != null && effMax < effMin) throw bad("max_below_min", "máximo menor que o mínimo");

  let railChanged = null;
  if (body.rail !== undefined && body.rail !== now.rail) {
    const rail = String(body.rail);
    if (!RAILS.includes(rail)) throw bad("invalid_rail", "trilho inválido");
    if (OWN_SET.has(flowType) && rail !== "mp") {
      throw bad("own_revenue_stays_mp", "receita própria só passa pelo Mercado Pago (trilho mp)");
    }
    if (body.confirm_rail_change !== flowType) {
      throw new FiscalAdminError("rail_change_needs_confirmation", "trocar o trilho pede confirmação", 409,
        { from: now.rail, to: rail });
    }
    put("rail", rail);
    railChanged = { from: now.rail, to: rail };
  }
  if (!sets.length) throw bad("nothing_to_update", "nada para alterar");

  put("updated_by", userId);
  vals.push(flowType);
  const { rows } = await client.query(
    `UPDATE public.tb_payment_route SET ${sets.join(", ")}, updated_at = now()
      WHERE flow_type = $${vals.length}
      RETURNING flow_type, rail, revenue_stream, platform_fee_percent::float8 AS platform_fee_percent,
                platform_fee_fixed_cents, min_amount_cents, max_amount_cents, escrow_release_days,
                tax_pricing_mode, updated_by, updated_at`,
    vals
  );
  PaymentRouter.invalidateCache();
  return { route: { ...rows[0], own_revenue: OWN_SET.has(flowType) }, railChanged };
}

module.exports = {
  FiscalAdminError,
  listStreams,
  updateStream,
  listProfiles,
  openProfile,
  listMonths,
  upsertMonth,
  ratePreview,
  listRoutes,
  updateRoute,
  ANEXOS,
  REGIMES,
  RAILS,
};
