// src/services/finance/nfse/NfseDeliveryService.js
//
// Entrega da NFS-e ao cliente (Projeto B, fatia B12, mig 749).
//
// Quando a emissão automática (B11) deixa a nota ISSUED, o tomador recebe o aviso por dois canais:
//   - chat: pela conta oficial da Freelandoo (InboxDropService) quando `NFSE_OFFICIAL_USER_ID` está configurada;
//     sem ela, pelas notificações do sistema (tipo `nfse_issued`/`nfse_canceled`). Nenhum chat novo inventado.
//   - email: o e-mail cadastrado (tb_user.email), pelo Resend.
// Quando a nota vira CANCELED pelo estorno, sai um aviso igual dizendo que foi cancelada.
//
// Destinatário: o comprador da linha do livro (buyer_user_id). Na intermediação a nota sai contra o vendedor
// (taker_doc_source = 'seller'): o aviso vai para o dono da conta de recebimento com aquele documento.
//
// ⚠️ UMA VEZ SÓ POR CANAL: tb_fin_nfse_delivery tem uma linha por (nota, evento, canal). A reserva é um UPDATE
// que empurra next_attempt_at para frente (lease): duas instâncias não pegam o mesmo envio. Canal que falhou tenta de
// novo com espera crescente até MAX_ATTEMPTS e depois fica FAILED; o outro canal não é tocado.
// ⚠️ ENTREGA NÃO DERRUBA A EMISSÃO: roda depois da varredura, em try/catch próprio; a nota segue ISSUED.

const { createLogger } = require("../../../utils/logger");

const log = createLogger("NfseDeliveryService");

const CHANNELS = Object.freeze(["chat", "email"]);
const MAX_ATTEMPTS = 8;
const BATCH = 30;
const LEASE_MIN = 10;
// Só avisa de nota recente: uma nota antiga que por algum motivo nunca teve entrega não vira e-mail meses depois.
const MAX_AGE_DAYS = 30;

function frontendUrl(env = process.env) {
  return String(env.FRONTEND_URL || "https://freelandoo.com.br").replace(/\/$/, "");
}

function notesLink(env = process.env) {
  return `${frontendUrl(env)}/wallet/carteira/notas-fiscais`;
}

function officialUserId(env = process.env) {
  const v = String(env.NFSE_OFFICIAL_USER_ID || "").trim();
  return /^[0-9a-f-]{36}$/i.test(v) ? v : null;
}

// ── Textos (pt-BR / en / es), na língua guardada do usuário ─────────────────

function lang(locale) {
  const l = String(locale || "").toLowerCase();
  if (l.startsWith("en")) return "en";
  if (l.startsWith("es")) return "es";
  return "pt";
}

function money(cents, l) {
  const v = Number(cents || 0) / 100;
  const tag = l === "en" ? "en-US" : l === "es" ? "es-ES" : "pt-BR";
  try {
    return new Intl.NumberFormat(tag, { style: "currency", currency: "BRL" }).format(v);
  } catch {
    return `R$ ${v.toFixed(2)}`;
  }
}

function dateLabel(d, l) {
  if (!d) return "";
  const tag = l === "en" ? "en-US" : l === "es" ? "es-ES" : "pt-BR";
  try {
    return new Date(d).toLocaleDateString(tag, { timeZone: "America/Sao_Paulo" });
  } catch {
    return new Date(d).toISOString().slice(0, 10);
  }
}

const T = {
  pt: {
    issuedSubject: (n) => `Sua nota fiscal${n ? ` nº ${n}` : ""} foi emitida`,
    canceledSubject: (n) => `Sua nota fiscal${n ? ` nº ${n}` : ""} foi cancelada`,
    issuedLead: "A Freelandoo emitiu a nota fiscal de serviço (NFS-e) da sua compra.",
    canceledLead: "A compra foi estornada e a nota fiscal de serviço (NFS-e) dela foi cancelada.",
    number: "Número",
    value: "Valor",
    date: "Data",
    key: "Chave de acesso",
    see: "Ver em Minhas notas fiscais",
    footer: "Você também consulta a nota no portal nacional da NFS-e (nfse.gov.br) pela chave de acesso.",
  },
  en: {
    issuedSubject: (n) => `Your invoice${n ? ` #${n}` : ""} was issued`,
    canceledSubject: (n) => `Your invoice${n ? ` #${n}` : ""} was canceled`,
    issuedLead: "Freelandoo issued the service invoice (NFS-e) for your purchase.",
    canceledLead: "Your purchase was refunded and its service invoice (NFS-e) was canceled.",
    number: "Number",
    value: "Amount",
    date: "Date",
    key: "Access key",
    see: "See it in My invoices",
    footer: "You can also look up the invoice on the national NFS-e portal (nfse.gov.br) with the access key.",
  },
  es: {
    issuedSubject: (n) => `Tu factura${n ? ` nº ${n}` : ""} fue emitida`,
    canceledSubject: (n) => `Tu factura${n ? ` nº ${n}` : ""} fue cancelada`,
    issuedLead: "Freelandoo emitió la factura de servicio (NFS-e) de tu compra.",
    canceledLead: "Tu compra fue reembolsada y su factura de servicio (NFS-e) fue cancelada.",
    number: "Número",
    value: "Valor",
    date: "Fecha",
    key: "Clave de acceso",
    see: "Ver en Mis facturas",
    footer: "También puedes consultar la factura en el portal nacional de la NFS-e (nfse.gov.br) con la clave de acceso.",
  },
};

/** Conteúdo do aviso, igual nos dois canais. */
function buildMessage(note, { event, locale, env = process.env }) {
  const l = lang(locale);
  const t = T[l];
  const canceled = event === "CANCELED";
  const when = canceled ? note.canceled_at || note.issued_at : note.issued_at;
  const lines = [
    canceled ? t.canceledLead : t.issuedLead,
    `${t.number}: ${note.nfse_number || "-"}`,
    `${t.value}: ${money(note.value_cents, l)}`,
    `${t.date}: ${dateLabel(when, l)}`,
    `${t.key}: ${note.access_key}`,
  ];
  const link = notesLink(env);
  return {
    lang: l,
    subject: canceled ? t.canceledSubject(note.nfse_number) : t.issuedSubject(note.nfse_number),
    lines,
    link,
    seeLabel: t.see,
    footer: t.footer,
    text: `${lines.join("\n")}\n${t.see}: ${link}`,
  };
}

// ── Valor da nota ───────────────────────────────────────────────────────────

/** vServ da DPS que voltou dentro do XML da nota; sem ele, a base do livro menos o estornado. */
function noteValueCents(row) {
  const m = /<vServ>\s*([0-9]+(?:\.[0-9]{1,2})?)\s*<\/vServ>/.exec(String(row.nfse_xml || ""));
  if (m) return Math.round(Number(m[1]) * 100);
  const base = Number(row.base_cents || 0);
  const reversed = Number(row.reversed_cents || 0);
  return row.status === "CANCELED" ? base : Math.max(base - reversed, 0);
}

// ── Leitura ─────────────────────────────────────────────────────────────────

const NOTE_SQL = `
  SELECT q.id_nfse, q.status, q.nfse_number, q.access_key, q.issued_at, q.canceled_at, q.cancel_status,
         q.taker_doc, q.taker_doc_source, q.nfse_xml, q.emission_env,
         l.buyer_user_id, l.revenue_stream, l.flow_type, l.occurred_at,
         l.platform_gross_revenue_cents::bigint AS base_cents,
         COALESCE((SELECT -SUM(x.platform_gross_revenue_cents) FROM public.tb_fin_ledger x
                    WHERE x.reverses_id_ledger = l.id_ledger), 0)::bigint AS reversed_cents,
         s.label AS stream_label
    FROM public.tb_fin_nfse_queue q
    JOIN public.tb_fin_ledger l ON l.id_ledger = q.id_ledger
    LEFT JOIN public.tb_tax_stream s ON s.revenue_stream = l.revenue_stream`;

async function hasSellerAccounts(db) {
  const { rows } = await db.query("SELECT to_regclass('public.tb_seller_account') AS t");
  return !!rows[0].t;
}

/** Usuário que recebe o aviso desta nota, ou null. */
async function recipientUserId(db, row) {
  if (row.taker_doc_source === "seller") {
    const doc = String(row.taker_doc || "").replace(/\D/g, "");
    if (!doc || !(await hasSellerAccounts(db))) return null;
    const { rows } = await db.query(
      `SELECT a.id_user FROM public.tb_seller_account a
        WHERE regexp_replace(a.doc_number, '\\D', '', 'g') = $1
        ORDER BY a.created_at LIMIT 1`,
      [doc]
    );
    return rows[0] ? rows[0].id_user : null;
  }
  return row.buyer_user_id || null;
}

async function userContact(db, userId) {
  const { rows } = await db.query(
    `SELECT u.id_user, u.email, to_jsonb(u) ->> 'preferred_locale' AS locale
       FROM public.tb_user u WHERE u.id_user = $1`,
    [userId]
  );
  return rows[0] || null;
}

/** Notas emitidas pela API que ainda têm algum canal por entregar (ou tentar de novo). */
async function pendingNotes(db, limit = BATCH) {
  const { rows } = await db.query(
    `${NOTE_SQL}
      CROSS JOIN LATERAL (SELECT CASE WHEN q.status = 'ISSUED' THEN 'ISSUED' ELSE 'CANCELED' END AS event) e
      WHERE q.access_key IS NOT NULL AND q.emission_env = 'producao'
        AND (q.status = 'ISSUED' OR (q.status = 'CANCELED' AND q.cancel_status = 'DONE'))
        AND COALESCE(q.canceled_at, q.issued_at, q.updated_at) > now() - interval '${MAX_AGE_DAYS} days'
        AND (SELECT count(*) FROM public.tb_fin_nfse_delivery d
              WHERE d.id_nfse = q.id_nfse AND d.event = e.event
                AND (d.status <> 'PENDING' OR d.next_attempt_at > now())) < ${CHANNELS.length}
      ORDER BY q.id_nfse
      LIMIT $1`,
    [limit]
  );
  return rows.map((r) => ({ ...r, event: r.status === "ISSUED" ? "ISSUED" : "CANCELED" }));
}

// ── Reserva e registro por canal ────────────────────────────────────────────

/** Reserva o envio (nota, evento, canal). Devolve a linha reservada ou null (já saiu, ou outra instância pegou). */
async function claim(db, idNfse, event, channel, recipient) {
  await db.query(
    `INSERT INTO public.tb_fin_nfse_delivery (id_nfse, event, channel, recipient_user_id)
     VALUES ($1, $2, $3, $4) ON CONFLICT (id_nfse, event, channel) DO NOTHING`,
    [idNfse, event, channel, recipient]
  );
  const { rows } = await db.query(
    `UPDATE public.tb_fin_nfse_delivery
        SET attempts = attempts + 1, last_attempt_at = now(),
            next_attempt_at = now() + interval '${LEASE_MIN} minutes',
            recipient_user_id = COALESCE($4, recipient_user_id), updated_at = now()
      WHERE id_nfse = $1 AND event = $2 AND channel = $3 AND status = 'PENDING'
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
      RETURNING attempts`,
    [idNfse, event, channel, recipient]
  );
  return rows[0] || null;
}

async function markSent(db, idNfse, event, channel, via) {
  await db.query(
    `UPDATE public.tb_fin_nfse_delivery
        SET status = 'SENT', via = $4, sent_at = now(), error = NULL, next_attempt_at = NULL, updated_at = now()
      WHERE id_nfse = $1 AND event = $2 AND channel = $3`,
    [idNfse, event, channel, via]
  );
}

async function markSkipped(db, idNfse, event, channel, reason) {
  await db.query(
    `UPDATE public.tb_fin_nfse_delivery
        SET status = 'SKIPPED', error = $4, next_attempt_at = NULL, updated_at = now()
      WHERE id_nfse = $1 AND event = $2 AND channel = $3`,
    [idNfse, event, channel, reason]
  );
}

async function markFailed(db, idNfse, event, channel, attempts, message) {
  const final = attempts >= MAX_ATTEMPTS;
  const minutes = Math.min(5 * 2 ** (attempts - 1), 6 * 60);
  await db.query(
    `UPDATE public.tb_fin_nfse_delivery
        SET status = $4, error = $5,
            next_attempt_at = CASE WHEN $4 = 'FAILED' THEN NULL ELSE now() + ($6 || ' minutes')::interval END,
            updated_at = now()
      WHERE id_nfse = $1 AND event = $2 AND channel = $3`,
    [idNfse, event, channel, final ? "FAILED" : "PENDING", String(message || "erro").slice(0, 1000), String(minutes)]
  );
}

// ── Canais ──────────────────────────────────────────────────────────────────

function defaultSenders() {
  return {
    async chat({ toUserId, note, event, message, env }) {
      const official = officialUserId(env);
      if (official) {
        const InboxDropService = require("../../InboxDropService");
        const conv = await InboxDropService.send({ from_user_id: official, to_user_id: toUserId, text: message.text });
        if (!conv) throw new Error("inbox_unavailable");
        return "inbox";
      }
      const NotificationService = require("../../NotificationService");
      const row = await NotificationService.notifyNfse({
        recipient_user_id: toUserId,
        event,
        id_nfse: note.id_nfse,
        number: note.nfse_number,
        value_cents: note.value_cents,
        access_key: note.access_key,
      });
      if (!row) throw new Error("notification_insert_failed");
      return "notification";
    },
    async email({ to, message }) {
      const { sendNfseEmail } = require("../../mailService");
      await sendNfseEmail({ to, message });
      return "email";
    },
  };
}

/**
 * Entrega o que estiver pendente. Nunca lança: erro de um envio fica na linha do canal.
 * @param db    pool (query)
 * @param deps  { senders?: { chat, email }, env?, limit? } — senders dublados nos testes
 */
async function deliverPending(db, deps = {}) {
  const env = deps.env || process.env;
  const senders = { ...defaultSenders(), ...(deps.senders || {}) };
  const out = { notes: 0, sent: 0, failed: 0, skipped: 0, retry: 0 };
  let notes;
  try {
    notes = await pendingNotes(db, deps.limit || BATCH);
  } catch (err) {
    log.warn("nfse.delivery.list_fail", { message: err?.message });
    return { ...out, error: err?.message };
  }
  for (const row of notes) {
    out.notes++;
    const note = { ...row, value_cents: noteValueCents(row) };
    let recipient = null;
    let contact = null;
    try {
      recipient = await recipientUserId(db, row);
      contact = recipient ? await userContact(db, recipient) : null;
    } catch (err) {
      log.warn("nfse.delivery.recipient_fail", { id_nfse: row.id_nfse, message: err?.message });
    }
    const message = buildMessage(note, { event: row.event, locale: contact && contact.locale, env });
    for (const channel of CHANNELS) {
      let claimed;
      try {
        claimed = await claim(db, row.id_nfse, row.event, channel, contact ? contact.id_user : null);
      } catch (err) {
        log.warn("nfse.delivery.claim_fail", { id_nfse: row.id_nfse, channel, message: err?.message });
        continue;
      }
      if (!claimed) continue;
      try {
        if (!contact) {
          await markSkipped(db, row.id_nfse, row.event, channel, "no_recipient");
          out.skipped++;
          continue;
        }
        if (channel === "email" && !contact.email) {
          await markSkipped(db, row.id_nfse, row.event, channel, "no_email");
          out.skipped++;
          continue;
        }
        const via = channel === "chat"
          ? await senders.chat({ toUserId: contact.id_user, note, event: row.event, message, env })
          : await senders.email({ to: contact.email, note, event: row.event, message, env });
        await markSent(db, row.id_nfse, row.event, channel, via);
        out.sent++;
      } catch (err) {
        const attempts = Number(claimed.attempts);
        await markFailed(db, row.id_nfse, row.event, channel, attempts, err?.message).catch(() => {});
        if (attempts >= MAX_ATTEMPTS) out.failed++;
        else out.retry++;
        log.warn("nfse.delivery.send_fail", { id_nfse: row.id_nfse, event: row.event, channel, attempts, message: err?.message });
      }
    }
  }
  return out;
}

// ── "Minhas notas fiscais" ──────────────────────────────────────────────────

// A nota é minha quando fui o comprador (venda direta) ou quando o documento do tomador é o de uma conta de
// recebimento minha (intermediação, nota contra o vendedor).
async function mineWhere(db, userId, startAt) {
  const seller = await hasSellerAccounts(db);
  const sellerClause = seller
    ? `OR (q.taker_doc_source = 'seller' AND regexp_replace(COALESCE(q.taker_doc, ''), '\\D', '', 'g') IN (
           SELECT regexp_replace(a.doc_number, '\\D', '', 'g') FROM public.tb_seller_account a WHERE a.id_user = $${startAt}))`
    : "";
  return `q.access_key IS NOT NULL AND q.status IN ('ISSUED','CANCELED')
          AND ((COALESCE(q.taker_doc_source, '') <> 'seller' AND l.buyer_user_id = $${startAt}) ${sellerClause})`;
}

function publicNote(row) {
  return {
    id: Number(row.id_nfse),
    number: row.nfse_number || null,
    accessKey: row.access_key,
    status: row.status,
    issuedAt: row.issued_at,
    canceledAt: row.canceled_at || null,
    valueCents: noteValueCents(row),
    description: row.stream_label || row.revenue_stream,
    hasXml: !!row.nfse_xml,
  };
}

async function listMine(db, userId) {
  if (!userId) return [];
  const where = await mineWhere(db, userId, 1);
  const { rows } = await db.query(`${NOTE_SQL} WHERE ${where} ORDER BY q.issued_at DESC NULLS LAST, q.id_nfse DESC LIMIT 200`, [userId]);
  return rows.map(publicNote);
}

async function getMine(db, userId, idNfse) {
  const id = Number(idNfse);
  if (!userId || !Number.isInteger(id) || id <= 0) return null;
  const where = await mineWhere(db, userId, 2);
  const { rows } = await db.query(`${NOTE_SQL} WHERE q.id_nfse = $1 AND ${where}`, [id, userId]);
  return rows[0] || null;
}

module.exports = {
  CHANNELS,
  MAX_ATTEMPTS,
  buildMessage,
  noteValueCents,
  recipientUserId,
  pendingNotes,
  deliverPending,
  listMine,
  getMine,
  publicNote,
  notesLink,
  officialUserId,
};
