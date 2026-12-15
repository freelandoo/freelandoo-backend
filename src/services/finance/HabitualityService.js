// Alerta de habitualidade do vendedor pessoa física (Projeto B, fatia B9 — master §11).
//
// Lê o livro (tb_fin_ledger) nas linhas com seller_doc — os fluxos intermediados do Projeto A
// (venda de personagem na custódia e o que vier depois). Por documento com 11 dígitos (CPF),
// no mês de competência (horário de Brasília):
//   - venda = SALE (ou ESCROW_RELEASE de um fluxo sem SALE no livro) que não foi estornada
//     inteira dentro do mês; o estorno aponta a venda (reverses_id_ledger);
//   - valor = bruto das vendas menos o que foi estornado delas.
// Passou de N vendas OU R$ X (tb_fin_habituality_settings) = alerta. CNPJ nunca entra.
//
// O alerta é gravado uma vez por (documento, competência) e atualizado a cada varredura; o
// aviso ao vendedor sai uma vez só, e só com `notify_seller` ligado (nasce desligado: os
// limites são provisórios até o contador).
const { brDate } = require("../tax/TaxEngine");
const Nfse = require("./NfseQueueService");
const { createLogger } = require("../../utils/logger");
const { leaderOnly } = require("../../utils/schedulerLeader");

const log = createLogger("HabitualityService");
const ONE_HOUR = 60 * 60 * 1000;

class HabitualityError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = {};
  }
}

const digits = (v) => (v ? String(v).replace(/\D/g, "") : "");
const isPersonDoc = (v) => digits(v).length === 11;

/** Regra pura: quais limites a pessoa passou (vazio = nenhum). Passar = estritamente acima. */
function assess({ sales, grossCents }, settings) {
  const reasons = [];
  if (Number(sales) > Number(settings.maxSalesMonth)) reasons.push("sales");
  if (Number(grossCents) > Number(settings.maxAmountCents)) reasons.push("amount");
  return reasons;
}

/** CPF mascarado para tela: ***.456.789-** (o ZIP do contador leva inteiro). */
function maskCpf(doc) {
  const d = digits(doc);
  if (d.length !== 11) return null;
  return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
}

function mapSettings(r) {
  return {
    maxSalesMonth: Number(r.max_sales_month),
    maxAmountCents: Number(r.max_amount_cents),
    notifySeller: !!r.notify_seller,
    needsAccountant: !!r.needs_accountant,
    updatedAt: r.updated_at || null,
  };
}

const DEFAULTS = { max_sales_month: 10, max_amount_cents: 200000, notify_seller: false, needs_accountant: true };

async function getSettings(db) {
  const { rows } = await db.query(`SELECT * FROM public.tb_fin_habituality_settings WHERE id = 1`);
  return mapSettings(rows[0] || DEFAULTS);
}

async function updateSettings(db, body = {}, { userId = null } = {}) {
  const cur = await getSettings(db);
  const next = { ...cur };
  if (body.maxSalesMonth !== undefined) {
    const v = Number(body.maxSalesMonth);
    if (!Number.isInteger(v) || v < 1 || v > 100000) throw new HabitualityError("invalid_max_sales", "vendas por mês: inteiro de 1 a 100000");
    next.maxSalesMonth = v;
  }
  if (body.maxAmountCents !== undefined) {
    const v = Number(body.maxAmountCents);
    if (!Number.isInteger(v) || v < 100 || v > 100_000_000_00) throw new HabitualityError("invalid_max_amount", "valor por mês: de R$ 1,00 a R$ 100 milhões, em centavos");
    next.maxAmountCents = v;
  }
  if (body.notifySeller !== undefined) {
    if (typeof body.notifySeller !== "boolean") throw new HabitualityError("invalid_notify", "notifySeller é true ou false");
    next.notifySeller = body.notifySeller;
  }
  if (body.needsAccountant !== undefined) {
    if (typeof body.needsAccountant !== "boolean") throw new HabitualityError("invalid_needs_accountant", "needsAccountant é true ou false");
    next.needsAccountant = body.needsAccountant;
  }
  const { rows } = await db.query(
    `INSERT INTO public.tb_fin_habituality_settings (id, max_sales_month, max_amount_cents, notify_seller, needs_accountant, updated_by, updated_at)
     VALUES (1, $1, $2, $3, $4, $5, now())
     ON CONFLICT (id) DO UPDATE SET max_sales_month = EXCLUDED.max_sales_month, max_amount_cents = EXCLUDED.max_amount_cents,
       notify_seller = EXCLUDED.notify_seller, needs_accountant = EXCLUDED.needs_accountant,
       updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING *`,
    [next.maxSalesMonth, next.maxAmountCents, next.notifySeller, next.needsAccountant, userId]
  );
  return mapSettings(rows[0]);
}

/**
 * Vendedores PF do mês com vendas e valor (todos, sem filtro de limite).
 * @returns {Promise<Array<{ sellerDoc, sellerUserId, sellerName, sales, grossCents }>>}
 */
async function sellersOfMonth(db, month) {
  const p = Nfse.parseMonth(month);
  const { rows } = await db.query(
    `WITH lines AS (
       SELECT regexp_replace(l.seller_doc, '\\D', '', 'g') AS doc,
              COALESCE(l.reverses_id_ledger, l.id_ledger) AS k,
              l.entry_kind, l.gross_amount_cents
         FROM public.tb_fin_ledger l
        WHERE l.occurred_at >= $1 AND l.occurred_at < $2
          AND l.seller_doc IS NOT NULL
          AND (l.entry_kind IN ('SALE','REFUND','CHARGEBACK')
               OR (l.entry_kind = 'ESCROW_RELEASE'
                   AND NOT EXISTS (SELECT 1 FROM public.tb_fin_ledger s
                                    WHERE s.entry_kind = 'SALE' AND s.flow_type = l.flow_type AND s.source_id = l.source_id)))
     ),
     per_sale AS (
       SELECT doc, k,
              BOOL_OR(entry_kind IN ('SALE','ESCROW_RELEASE')) AS is_sale,
              SUM(gross_amount_cents) AS net
         FROM lines
        WHERE length(doc) = 11
        GROUP BY doc, k
     )
     SELECT ps.doc,
            COUNT(*) FILTER (WHERE ps.is_sale AND ps.net > 0)::int AS sales,
            COALESCE(SUM(GREATEST(ps.net, 0)) FILTER (WHERE ps.is_sale), 0)::bigint AS gross,
            sa.id_user AS seller_user_id, u.nome AS seller_name
       FROM per_sale ps
       LEFT JOIN LATERAL (
         SELECT a.id_user FROM public.tb_seller_account a
          WHERE regexp_replace(a.doc_number, '\\D', '', 'g') = ps.doc
          ORDER BY a.created_at LIMIT 1
       ) sa ON true
       LEFT JOIN public.tb_user u ON u.id_user = sa.id_user
      GROUP BY ps.doc, sa.id_user, u.nome
      ORDER BY gross DESC, ps.doc`,
    [p.from, p.to]
  );
  return rows.map((r) => ({
    sellerDoc: r.doc,
    sellerUserId: r.seller_user_id || null,
    sellerName: r.seller_name || null,
    sales: Number(r.sales),
    grossCents: Number(r.gross),
  }));
}

/** Avaliação do mês (só leitura): limites, quem passou, quem chegou a 80% de algum limite. */
async function monthAlerts(db, month, { settings = null } = {}) {
  const p = Nfse.parseMonth(month);
  const s = settings || (await getSettings(db));
  const sellers = await sellersOfMonth(db, p.label);
  const flagged = [];
  let near = 0;
  for (const x of sellers) {
    const reasons = assess(x, s);
    if (reasons.length) flagged.push({ ...x, reasons });
    else if (x.sales > 0.8 * s.maxSalesMonth || x.grossCents > 0.8 * s.maxAmountCents) near++;
  }
  // Quem já foi avisado (a varredura grava; aqui só lê).
  const { rows } = await db.query(
    `SELECT seller_doc, notified_at FROM public.tb_fin_habituality_alert WHERE competence = $1`,
    [p.label]
  );
  const notified = new Map(rows.map((r) => [r.seller_doc, r.notified_at]));
  for (const f of flagged) f.notifiedAt = notified.get(f.sellerDoc) || null;
  return {
    month: p.label,
    settings: s,
    personSellers: sellers.length,
    near,
    flagged,
  };
}

/**
 * Varredura: grava/atualiza o alerta de cada vendedor acima do limite no mês e, com o aviso
 * ligado, notifica uma vez. Idempotente (UNIQUE + UPDATE ... WHERE notified_at IS NULL).
 */
async function scan(db, month, { notify = null } = {}) {
  const rep = await monthAlerts(db, month);
  const s = rep.settings;
  let saved = 0;
  let notified = 0;
  for (const f of rep.flagged) {
    await db.query(
      `INSERT INTO public.tb_fin_habituality_alert
         (seller_doc, competence, seller_user_id, sales, gross_cents, reasons, max_sales_month, max_amount_cents)
       VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8)
       ON CONFLICT (seller_doc, competence) DO UPDATE SET
         seller_user_id = COALESCE(EXCLUDED.seller_user_id, tb_fin_habituality_alert.seller_user_id),
         sales = EXCLUDED.sales, gross_cents = EXCLUDED.gross_cents, reasons = EXCLUDED.reasons,
         max_sales_month = EXCLUDED.max_sales_month, max_amount_cents = EXCLUDED.max_amount_cents,
         updated_at = now()`,
      [f.sellerDoc, rep.month, f.sellerUserId, f.sales, f.grossCents, f.reasons, s.maxSalesMonth, s.maxAmountCents]
    );
    saved++;
    if (!s.notifySeller || !f.sellerUserId || !notify) continue;
    const { rows } = await db.query(
      `UPDATE public.tb_fin_habituality_alert SET notified_at = now()
        WHERE seller_doc = $1 AND competence = $2 AND notified_at IS NULL
        RETURNING id_alert`,
      [f.sellerDoc, rep.month]
    );
    if (!rows.length) continue;
    try {
      await notify({ recipient_user_id: f.sellerUserId, id_alert: Number(rows[0].id_alert), month: rep.month });
      notified++;
    } catch (err) {
      log.warn("habituality.notify_fail", { id_alert: Number(rows[0].id_alert), message: err?.message });
    }
  }
  return { month: rep.month, flagged: rep.flagged.length, saved, notified };
}

function currentMonth(now = new Date()) {
  return brDate(now).slice(0, 7);
}

let sweepTimer = null;
function startSweeper() {
  if (sweepTimer) return;
  const pool = require("../../databases");
  const NotificationService = require("../NotificationService");
  const tick = async () => {
    if (!leaderOnly()) return; // auditoria global F6a-2: só a instância líder
    try {
      const r = await scan(pool, currentMonth(), { notify: (x) => NotificationService.notifyFiscalHabituality(x) });
      if (r.flagged) log.info("habituality.tick", r);
    } catch (err) {
      log.warn("habituality.sweep_fail", { message: err?.message });
    }
  };
  sweepTimer = setInterval(tick, ONE_HOUR);
  sweepTimer.unref?.();
  setTimeout(tick, 2 * 60 * 1000).unref?.();
}

module.exports = {
  HabitualityError,
  assess,
  maskCpf,
  isPersonDoc,
  getSettings,
  updateSettings,
  sellersOfMonth,
  monthAlerts,
  scan,
  currentMonth,
  startSweeper,
};
