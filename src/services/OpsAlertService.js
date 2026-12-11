// src/services/OpsAlertService.js
// Alerta para a EQUIPE da Freelandoo (não para usuário): e-mail + WhatsApp.
//
// Para quem vai: só pelas variáveis de ambiente, nunca no código —
//   OPS_ALERT_EMAILS      e-mails separados por vírgula
//   OPS_ALERT_WHATSAPP    telefones (DDI+DDD+número) separados por vírgula
//   OPS_ALERT_WA_PHONE_ID phone_number_id do número OFICIAL da Freelandoo na Meta (quem envia)
//   OPS_ALERT_WA_TEMPLATE nome do modelo aprovado (padrão `alerta_garantia_admin`, pt_BR, 2 variáveis)
// Falta alguma? O canal fica quieto e o log diz qual; o outro canal segue.
//
// ⚠️ NÃO É O WHATSAPP DE ATENDIMENTO. Aquele (WhatsappService / parceiros) só responde quem escreveu, dentro
// da janela de 24 h, pelo número do USUÁRIO. Este sai do número da própria Freelandoo para a equipe, e por isso
// usa modelo aprovado pela Meta (empresa iniciando conversa só com modelo). Fala direto com a Graph API e não
// importa nada do provedor de atendimento, para a ingestão continuar sem caminho até um envio.
//
// Nunca lança: alerta que falha vira log.error, e quem chamou segue o trabalho.

const { createLogger } = require("../utils/logger");

const log = createLogger("OpsAlert");

const DEFAULT_TEMPLATE = "alerta_garantia_admin";
const DEFAULT_GRAPH_VERSION = "v21.0";

function list(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Variável de modelo da Meta: sem quebra de linha, sem tab, sem 4+ espaços seguidos. */
function templateParam(s, max = 200) {
  return String(s == null ? "" : s).replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim().slice(0, max) || "-";
}

function defaultDeps() {
  return {
    env: process.env,
    sendEmail: async ({ to, subject, html }) => {
      const { Resend } = require("resend");
      const key = process.env.RESEND_API_KEY;
      if (!key) throw new Error("RESEND_API_KEY ausente");
      const from = process.env.RESEND_FROM || "Freelandoo <sistema@freelandoo.com.br>";
      const r = await new Resend(key).emails.send({ from, to, subject, html });
      if (r && r.error) throw new Error(r.error.message || "resend_error");
      return r;
    },
    fetch: (...a) => fetch(...a),
  };
}

function createOpsAlert(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };

  async function sendEmail({ subject, lines }) {
    const to = list(deps.env.OPS_ALERT_EMAILS);
    if (!to.length) return { skipped: "sem_destinatario" };
    const html =
      `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#111">` +
      `<p><strong>${escapeHtml(subject)}</strong></p>` +
      lines.map((l) => `<p style="margin:4px 0">${escapeHtml(l)}</p>`).join("") +
      `<p style="margin-top:16px;color:#555">Alerta automático da Freelandoo.</p></div>`;
    await deps.sendEmail({ to, subject: `[Freelandoo] ${subject}`, html });
    return { sent: to.length };
  }

  async function sendWhatsapp({ summary, ref }) {
    const env = deps.env;
    const to = list(env.OPS_ALERT_WHATSAPP).map((p) => p.replace(/\D/g, "")).filter(Boolean);
    if (!to.length) return { skipped: "sem_destinatario" };
    const phoneId = String(env.OPS_ALERT_WA_PHONE_ID || "").trim();
    const token = String(env.META_SYSTEM_USER_TOKEN || "").trim();
    if (!phoneId || !token) return { skipped: "sem_configuracao" };
    const version = String(env.META_GRAPH_VERSION || "").trim() || DEFAULT_GRAPH_VERSION;
    const template = String(env.OPS_ALERT_WA_TEMPLATE || "").trim() || DEFAULT_TEMPLATE;
    let sent = 0;
    for (const dest of to) {
      const res = await deps.fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: dest,
          type: "template",
          template: {
            name: template,
            language: { code: "pt_BR" },
            components: [
              { type: "body", parameters: [{ type: "text", text: templateParam(summary) }, { type: "text", text: templateParam(ref, 40) }] },
            ],
          },
        }),
      });
      if (!res.ok) {
        let detail = "";
        try {
          const j = await res.json();
          detail = (j && j.error && (j.error.code + " " + (j.error.message || ""))) || "";
        } catch (_) {}
        throw new Error(`graph_${res.status} ${detail}`.trim().slice(0, 200));
      }
      sent += 1;
    }
    return { sent };
  }

  /**
   * Manda o alerta pelos dois canais, cada um por si.
   * @param {{ subject: string, summary: string, ref: string|number, lines?: string[] }} a
   *   subject = assunto do e-mail; summary = frase curta (vai na 1ª variável do modelo); ref = nº da garantia.
   */
  async function send(a) {
    const subject = String(a.subject || a.summary || "Alerta");
    const lines = (a.lines && a.lines.length ? a.lines : [a.summary]).map(String);
    const out = {};
    for (const [name, fn] of [
      ["email", () => sendEmail({ subject, lines })],
      ["whatsapp", () => sendWhatsapp({ summary: a.summary || subject, ref: a.ref })],
    ]) {
      try {
        out[name] = await fn();
        if (out[name].skipped) log.warn(`${name}.skipped`, { reason: out[name].skipped });
      } catch (err) {
        out[name] = { error: true };
        log.error(`${name}.fail`, { message: err && err.message });
      }
    }
    return out;
  }

  return { send };
}

const singleton = createOpsAlert();
module.exports = singleton;
module.exports.createOpsAlert = createOpsAlert;
module.exports._internals = { list, templateParam, escapeHtml };
