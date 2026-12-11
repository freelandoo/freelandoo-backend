// src/services/finance/NfseQueueService.js
//
// Fila de NFS-e (Projeto B, fatia B6; tabela da mig 740, tomador na 743).
//
//  - enqueueSale: o LedgerService chama na MESMA transação da linha SALE. Só
//    entra venda com base de imposto > 0 (comissão 0% não gera nota).
//  - cancelIfFullyReversed: o estorno que zera a venda cancela a nota que ainda
//    não saiu (PENDING/ERROR). Nota emitida pela API (B11, com chave de acesso)
//    ganha cancel_status = PENDING e a varredura da emissão manda o evento de
//    cancelamento. Exportada ou emitida à mão fica como está (cancelar no emissor).
//  - listMonth / exportMonth / markExported: painel /admin/fiscal/nfse. A emissão
//    automática é a B11 (nfse/NfseEmissionService.js, atrás de chave); a
//    exportação para o contador continua valendo.

const SELLER_TAKER_STREAMS = new Set(["INTERMEDIATION", "DELIVERY_FEE", "CHARACTER_MARKETPLACE_FEE"]);
const STATUSES = ["PENDING", "EXPORTED", "ISSUED", "CANCELED", "ERROR"];
// Venda de mercadoria (mig 713) sai em NF-e, não em NFS-e: não entra nesta fila.
const NO_NFSE_STREAMS = new Set(["GOODS_SALE"]);

function digits(v) {
  if (v == null) return null;
  const s = String(v).replace(/\D/g, "");
  return s || null;
}

/** Resolve o tomador da nota de uma linha SALE do livro. */
async function resolveTaker(client, entry) {
  if (SELLER_TAKER_STREAMS.has(entry.revenue_stream)) {
    const doc = digits(entry.seller_doc);
    return { doc, name: null, source: doc ? "seller" : null };
  }
  const paid = digits(entry.taker_doc);
  if (paid) return { doc: paid, name: entry.taker_name || null, source: "payment" };
  if (entry.buyer_user_id) {
    const { rows } = await client.query("SELECT cpf, nome FROM public.tb_user WHERE id_user = $1", [entry.buyer_user_id]);
    const u = rows[0];
    if (u && digits(u.cpf)) return { doc: digits(u.cpf), name: entry.taker_name || u.nome || null, source: "profile" };
    return { doc: null, name: entry.taker_name || (u && u.nome) || null, source: null };
  }
  return { doc: null, name: entry.taker_name || null, source: null };
}

async function enqueueSale(client, entry) {
  if (!entry || entry.entry_kind !== "SALE") return null;
  if (!(Number(entry.platform_gross_revenue_cents) > 0)) return null;
  if (NO_NFSE_STREAMS.has(entry.revenue_stream)) return null;
  const t = await resolveTaker(client, entry);
  const { rows } = await client.query(
    `INSERT INTO public.tb_fin_nfse_queue (id_ledger, taker_doc, taker_name, taker_doc_source, error)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id_ledger) DO NOTHING
     RETURNING *`,
    [entry.id_ledger, t.doc, t.name, t.source, t.doc ? null : "missing_taker_doc"]
  );
  return rows[0] || null;
}

async function cancelIfFullyReversed(client, original) {
  if (!original || original.entry_kind !== "SALE") return null;
  // B11: nota emitida pela API vira pedido de cancelamento (a varredura manda o evento).
  await client.query(
    `UPDATE public.tb_fin_nfse_queue q
        SET cancel_status = 'PENDING', cancel_requested_at = now(), updated_at = now()
      WHERE q.id_ledger = $1
        AND q.status = 'ISSUED' AND q.access_key IS NOT NULL AND q.cancel_status IS NULL
        AND (SELECT COALESCE(-SUM(x.gross_amount_cents), 0) FROM public.tb_fin_ledger x WHERE x.reverses_id_ledger = $1) >= $2`,
    [original.id_ledger, Number(original.gross_amount_cents)]
  );
  const { rows } = await client.query(
    `UPDATE public.tb_fin_nfse_queue q
        SET status = 'CANCELED', updated_at = now()
      WHERE q.id_ledger = $1
        AND q.status IN ('PENDING','ERROR')
        AND (SELECT COALESCE(-SUM(x.gross_amount_cents), 0) FROM public.tb_fin_ledger x WHERE x.reverses_id_ledger = $1) >= $2
      RETURNING *`,
    [original.id_ledger, Number(original.gross_amount_cents)]
  );
  return rows[0] || null;
}

// ── Painel ──────────────────────────────────────────────────────────────────

class NfseQueueError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Aceita AAAAMM ou AAAA-MM; devolve { ym:'AAAAMM', from, to } em horário de Brasília. */
function parseMonth(v) {
  const m = /^(\d{4})-?(0[1-9]|1[0-2])$/.exec(String(v || ""));
  if (!m) throw new NfseQueueError("invalid_month", "mês no formato AAAA-MM");
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
  return { ym: `${m[1]}${m[2]}`, label: `${m[1]}-${m[2]}`, from: `${m[1]}-${m[2]}-01T00:00:00-03:00`, to: `${next}-01T00:00:00-03:00` };
}

const ROW_SQL = `
  SELECT q.id_nfse, q.id_ledger, q.status, q.nfse_number, q.issued_at, q.exported_at, q.error,
         q.taker_doc, q.taker_name, q.taker_doc_source,
         q.access_key, q.dps_id, q.emission_env, q.emission_state, q.emission_attempts, q.next_attempt_at,
         q.cancel_status, q.cancel_error, q.canceled_at,
         l.occurred_at, l.flow_type, l.revenue_stream, l.item_ref, l.provider_payment_id,
         l.platform_gross_revenue_cents::bigint AS base_cents,
         l.tax_rate_applied,
         COALESCE((SELECT -SUM(x.platform_gross_revenue_cents) FROM public.tb_fin_ledger x
                    WHERE x.reverses_id_ledger = l.id_ledger), 0)::bigint AS reversed_cents,
         s.label AS stream_label, s.lc116_item, s.nfse_service_code
    FROM public.tb_fin_nfse_queue q
    JOIN public.tb_fin_ledger l ON l.id_ledger = q.id_ledger
    LEFT JOIN public.tb_tax_stream s ON s.revenue_stream = l.revenue_stream
   WHERE l.occurred_at >= $1 AND l.occurred_at < $2`;

function shapeRow(r) {
  return {
    idNfse: Number(r.id_nfse),
    idLedger: Number(r.id_ledger),
    status: r.status,
    nfseNumber: r.nfse_number,
    issuedAt: r.issued_at,
    exportedAt: r.exported_at,
    error: r.error,
    takerDoc: r.taker_doc,
    takerName: r.taker_name,
    takerDocSource: r.taker_doc_source,
    accessKey: r.access_key || null,
    dpsId: r.dps_id || null,
    emissionEnv: r.emission_env || null,
    emissionState: r.emission_state || null,
    emissionAttempts: r.emission_attempts == null ? 0 : Number(r.emission_attempts),
    nextAttemptAt: r.next_attempt_at || null,
    cancelStatus: r.cancel_status || null,
    cancelError: r.cancel_error || null,
    canceledAt: r.canceled_at || null,
    occurredAt: r.occurred_at,
    flowType: r.flow_type,
    revenueStream: r.revenue_stream,
    streamLabel: r.stream_label,
    lc116Item: r.lc116_item,
    nfseServiceCode: r.nfse_service_code,
    itemRef: r.item_ref,
    providerPaymentId: r.provider_payment_id,
    baseCents: Number(r.base_cents),
    reversedCents: Number(r.reversed_cents),
  };
}

async function listMonth(db, month, { status = null } = {}) {
  const p = parseMonth(month);
  if (status && !STATUSES.includes(status)) throw new NfseQueueError("invalid_status", "status inválido");
  const params = [p.from, p.to];
  let sql = ROW_SQL;
  if (status) { params.push(status); sql += ` AND q.status = $3`; }
  sql += " ORDER BY l.occurred_at, q.id_nfse";
  const { rows } = await db.query(sql, params);
  const items = rows.map(shapeRow);
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  let missingDoc = 0;
  let pendingBase = 0;
  for (const it of items) {
    counts[it.status] += 1;
    if (!it.takerDoc && (it.status === "PENDING" || it.status === "ERROR")) missingDoc += 1;
    if (it.status === "PENDING") pendingBase += it.baseCents;
  }
  return { month: p.label, counts, missingDoc, pendingBaseCents: pendingBase, items };
}

// ── Exportação ──────────────────────────────────────────────────────────────

const BRT = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

function docKind(doc) {
  if (!doc) return "";
  if (doc.length === 11) return "CPF";
  if (doc.length === 14) return "CNPJ";
  return "?";
}

const EXPORT_COLUMNS = [
  { key: "date", label: "Data (Brasília)" },
  { key: "takerName", label: "Tomador" },
  { key: "takerDoc", label: "CPF/CNPJ" },
  { key: "docKind", label: "Tipo doc." },
  { key: "docSource", label: "Origem doc." },
  { key: "lc116", label: "Item LC 116" },
  { key: "serviceCode", label: "Código NFS-e" },
  { key: "stream", label: "Categoria" },
  { key: "flowType", label: "Fluxo" },
  { key: "base", label: "Valor (R$)", money: true },
  { key: "reversed", label: "Estornado (R$)", money: true },
  { key: "status", label: "Status" },
  { key: "nfseNumber", label: "Nº NFS-e" },
  { key: "accessKey", label: "Chave de acesso" },
  { key: "idLedger", label: "ID livro" },
  { key: "paymentId", label: "ID pagamento" },
];

function exportRecords(items) {
  return items.map((it) => ({
    date: BRT.format(new Date(it.occurredAt)),
    takerName: it.takerName || "",
    takerDoc: it.takerDoc || "",
    docKind: docKind(it.takerDoc),
    docSource: it.takerDocSource || (it.error || ""),
    lc116: it.lc116Item || "",
    serviceCode: it.nfseServiceCode || "",
    stream: it.streamLabel || it.revenueStream,
    flowType: it.flowType,
    base: it.baseCents / 100,
    reversed: it.reversedCents / 100,
    status: it.status,
    nfseNumber: it.nfseNumber || "",
    accessKey: it.accessKey || "",
    idLedger: it.idLedger,
    paymentId: it.providerPaymentId || "",
  }));
}

function csvCell(v, money) {
  if (money) return v.toFixed(2).replace(".", ",");
  const s = String(v == null ? "" : v);
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(records) {
  const head = EXPORT_COLUMNS.map((c) => c.label).join(";");
  const body = records.map((r) => EXPORT_COLUMNS.map((c) => csvCell(r[c.key], c.money)).join(";"));
  return "﻿" + [head, ...body].join("\r\n") + "\r\n";
}

function toXlsx(records, sheetName) {
  const { buildXlsx } = require("../../utils/xlsx");
  const rows = [
    EXPORT_COLUMNS.map((c) => c.label),
    ...records.map((r) => EXPORT_COLUMNS.map((c) => (c.money ? Number(r[c.key]) : r[c.key] == null ? "" : String(r[c.key])))),
  ];
  return buildXlsx(rows, { sheetName });
}

/** Só leitura: não muda status. Exporta as não canceladas (PENDING, ERROR, EXPORTED, ISSUED). */
async function exportMonth(db, month, format) {
  const fmt = String(format || "csv").toLowerCase();
  if (fmt !== "csv" && fmt !== "xlsx") throw new NfseQueueError("invalid_format", "formato csv ou xlsx");
  const data = await listMonth(db, month);
  const items = data.items.filter((it) => it.status !== "CANCELED");
  const records = exportRecords(items);
  const filename = `nfse-${data.month}.${fmt}`;
  if (fmt === "csv") return { filename, contentType: "text/csv; charset=utf-8", body: Buffer.from(toCsv(records), "utf8"), count: items.length };
  return {
    filename,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    body: toXlsx(records, `NFS-e ${data.month}`),
    count: items.length,
  };
}

/** PENDING com documento → EXPORTED. Sem documento continua PENDING (não dá para emitir). */
async function markExported(db, month) {
  const p = parseMonth(month);
  const { rows } = await db.query(
    `UPDATE public.tb_fin_nfse_queue q
        SET status = 'EXPORTED', exported_at = now(), updated_at = now()
       FROM public.tb_fin_ledger l
      WHERE l.id_ledger = q.id_ledger
        AND q.status = 'PENDING'
        AND q.taker_doc IS NOT NULL
        AND l.occurred_at >= $1 AND l.occurred_at < $2
      RETURNING q.id_nfse`,
    [p.from, p.to]
  );
  return { month: p.label, exported: rows.length };
}

module.exports = {
  enqueueSale,
  cancelIfFullyReversed,
  resolveTaker,
  listMonth,
  exportMonth,
  markExported,
  parseMonth,
  toCsv,
  exportRecords,
  NfseQueueError,
  SELLER_TAKER_STREAMS,
  STATUSES,
};
