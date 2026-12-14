// Eventos (E7) — regras puras do cadastro manual, da sugestão de correção
// (override de importados) e da denúncia. Sem banco: o serviço decide quem
// publica direto e o storage grava.

const { isCategory, normText } = require("./eventCategories");

const DAY_MS = 86_400_000;
const AHEAD_DAYS = 730;            // cadastro até 2 anos à frente
const MAX_DURATION_DAYS = 31;      // uma ocorrência dura no máximo 1 mês
const MAX_OCCURRENCES = 30;
const DESCRIPTION_MAX = 5000;
const AGE_RATINGS = Object.freeze(["L", "10", "12", "14", "16", "18"]);
const STATUSES = Object.freeze(["scheduled", "cancelled", "postponed"]);
const REPORT_REASONS = Object.freeze([
  "spam", "fraud", "harassment", "inappropriate", "hate", "forbidden_item", "personal_data",
  "wrong_info", "not_exists", "duplicate", "other",
]);
const REPORTS_TO_HIDE = 5;         // denúncias distintas que tiram um evento MANUAL do ar até o admin olhar
const MAX_PENDING_PER_USER = 10;
const MAX_SUBMISSIONS_PER_DAY = 20;

function cleanText(v, max) {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
}

function cleanLong(v, max) {
  if (v == null) return null;
  const s = String(v).replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return s ? s.slice(0, max) : null;
}

function bad(error, code) {
  return { error, statusCode: 400, code };
}

function httpsUrl(v, max = 1000) {
  const s = cleanText(v, max);
  if (!s) return { value: null };
  if (!/^https:\/\/[^\s<>"']+$/i.test(s)) return { error: true };
  return { value: s };
}

/** Capa só do nosso armazenamento (upload pela rota de capa), nunca link de terceiro. */
function ownImageUrl(v, publicBase) {
  const s = cleanText(v, 1000);
  if (!s) return { value: null };
  const base = String(publicBase || "").replace(/\/+$/, "");
  if (!base || !s.startsWith(`${base}/event-covers/`)) return { error: true };
  return { value: s };
}

function parseOccurrences(list, now) {
  if (!Array.isArray(list) || !list.length) return bad("Informe pelo menos uma data.", "no_dates");
  if (list.length > MAX_OCCURRENCES) return bad(`No máximo ${MAX_OCCURRENCES} datas.`, "too_many_dates");
  const out = [];
  const seen = new Set();
  for (const o of list) {
    const s = new Date(String(o?.starts_at || ""));
    if (Number.isNaN(s.getTime())) return bad("Data e hora inválidas.", "bad_time");
    if (s.getTime() < now.getTime() - 3600_000) return bad("As datas precisam ser no futuro.", "past_time");
    if (s.getTime() > now.getTime() + AHEAD_DAYS * DAY_MS) return bad("Só dá para cadastrar eventos dos próximos 2 anos.", "too_far");
    let e = null;
    if (o?.ends_at) {
      e = new Date(String(o.ends_at));
      if (Number.isNaN(e.getTime())) return bad("Horário de término inválido.", "bad_time");
      if (e.getTime() <= s.getTime()) return bad("O término precisa ser depois do início.", "end_before_start");
      if (e.getTime() - s.getTime() > MAX_DURATION_DAYS * DAY_MS) return bad("Cada data pode durar no máximo 31 dias.", "too_long");
    }
    if (seen.has(s.getTime())) continue;
    seen.add(s.getTime());
    out.push({ starts_at: s, ends_at: e });
  }
  out.sort((a, b) => a.starts_at - b.starts_at);
  return { value: out };
}

/**
 * Corpo do formulário → { value } | { error, statusCode, code }.
 * `opts.imageBase` = R2_PUBLIC_URL (a capa tem de ter subido pela nossa rota).
 */
function validateEvent(body = {}, { now = new Date(), imageBase = "" } = {}) {
  const title = cleanText(body.title, 300);
  if (!title || title.length < 3) return bad("Título muito curto.", "bad_title");
  const category = String(body.category || "");
  if (!isCategory(category)) return bad("Escolha uma categoria.", "bad_category");
  const subcategory = cleanText(body.subcategory, 48);
  const description = cleanLong(body.description, DESCRIPTION_MAX);
  if (!description || description.length < 20) return bad("Conte um pouco mais sobre o evento (20 letras ou mais).", "bad_description");

  const occ = parseOccurrences(body.occurrences, now);
  if (occ.error) return occ;

  const cod = Number(body.city);
  if (!Number.isInteger(cod) || cod < 1_000_000 || cod > 9_999_999) return bad("Cidade inválida.", "bad_city");

  let venue = null;
  const idVenue = Number(body.id_venue);
  if (Number.isInteger(idVenue) && idVenue > 0) {
    venue = { id_venue: idVenue };
  } else {
    const vname = cleanText(body.venue_name, 240);
    if (!vname || vname.length < 2) return bad("Informe o local.", "bad_venue");
    const cep = cleanText(body.venue_cep, 9);
    if (cep && !/^\d{5}-?\d{3}$/.test(cep)) return bad("CEP inválido.", "bad_cep");
    venue = {
      name: vname,
      address: cleanText(body.venue_address, 400),
      bairro: cleanText(body.venue_bairro, 160),
      cep: cep ? cep.replace(/^(\d{5})-?(\d{3})$/, "$1-$2") : null,
    };
  }

  const ticket = httpsUrl(body.ticket_url);
  if (ticket.error) return bad("Link de ingresso precisa começar com https://", "bad_url");
  const site = httpsUrl(body.site_url);
  if (site.error) return bad("Site precisa começar com https://", "bad_url");
  const image = ownImageUrl(body.image_url, imageBase);
  if (image.error) return bad("Envie a capa pelo botão de imagem.", "bad_image");

  let is_free = null;
  if (body.is_free === true || body.is_free === "true") is_free = true;
  else if (body.is_free === false || body.is_free === "false") is_free = false;
  const price_text = is_free ? null : cleanText(body.price_text, 160);
  let price_min_cents = null;
  if (!is_free && body.price_min != null && body.price_min !== "") {
    const p = Number(String(body.price_min).replace(",", "."));
    if (!Number.isFinite(p) || p < 0 || p > 1_000_000) return bad("Preço inválido.", "bad_price");
    price_min_cents = Math.round(p * 100);
  }

  const age = body.age_rating == null || body.age_rating === "" ? null : String(body.age_rating);
  if (age && !AGE_RATINGS.includes(age)) return bad("Classificação indicativa inválida.", "bad_age");

  const idSeries = Number(body.id_series);
  const series_name = cleanText(body.series_name, 240);

  const first = occ.value[0].starts_at;
  const last = occ.value.reduce((a, o) => {
    const e = o.ends_at || o.starts_at;
    return e > a ? e : a;
  }, first);

  return {
    value: {
      title,
      title_norm: normText(title),
      category,
      subcategory,
      description,
      short_description: description.replace(/\s+/g, " ").slice(0, 280),
      occurrences: occ.value,
      starts_at: first,
      ends_at: last,
      cod_municipio: cod,
      venue,
      ticket_url: ticket.value,
      site_url: site.value,
      image_url: image.value,
      is_free,
      price_text: is_free ? "Grátis" : price_text,
      price_min_cents: is_free ? 0 : price_min_cents,
      age_rating: age,
      organizer_name: cleanText(body.organizer_name, 240),
      edition_label: cleanText(body.edition_label, 80),
      id_series: Number.isInteger(idSeries) && idSeries > 0 ? idSeries : null,
      series_name: Number.isInteger(idSeries) && idSeries > 0 ? null : series_name,
      status: STATUSES.includes(body.status) ? body.status : "scheduled",
      confirm_not_duplicate: body.confirm_not_duplicate === true || body.confirm_not_duplicate === "true",
    },
  };
}

/**
 * Sugestão de correção (vira override_* quando o admin aprova).
 * Só os campos que mudam; pelo menos um.
 */
function validateSuggestion(body = {}, current = {}, { imageBase = "" } = {}) {
  const fields = {};
  const title = cleanText(body.title, 300);
  if (title && title.length >= 3 && title !== current.title) fields.title = title;
  const description = cleanLong(body.description, DESCRIPTION_MAX);
  if (description && description.length >= 20 && description !== current.description) fields.description = description;
  if (body.category && isCategory(String(body.category)) && body.category !== current.category) fields.category = String(body.category);
  if (body.image_url) {
    const image = ownImageUrl(body.image_url, imageBase);
    if (image.error) return bad("Envie a capa pelo botão de imagem.", "bad_image");
    if (image.value !== current.image_url) fields.image_url = image.value;
  }
  const note = cleanText(body.note, 600);
  if (!Object.keys(fields).length && !note) return bad("Nada para corrigir.", "empty_suggestion");
  return { value: { fields, note } };
}

function validateReport(body = {}) {
  const reason_category = REPORT_REASONS.includes(body.reason_category) ? body.reason_category : null;
  if (!reason_category) return bad("Escolha o motivo.", "bad_reason");
  return { value: { reason_category, reason: cleanText(body.reason, 1000) } };
}

/** Override aprovado → colunas. `null` num campo enviado limpa o override. */
function overrideColumns(fields = {}) {
  const map = { title: "override_title", description: "override_description", image_url: "override_image_url", category: "override_category" };
  const out = {};
  for (const [k, col] of Object.entries(map)) {
    if (!Object.prototype.hasOwnProperty.call(fields, k)) continue;
    const v = fields[k];
    if (v === null || v === "") out[col] = null;
    else if (k === "category" && !isCategory(String(v))) continue;
    else out[col] = String(v).slice(0, k === "description" ? DESCRIPTION_MAX : 1000);
  }
  return out;
}

/** Quem cadastrou pode editar enquanto o evento não acabou. */
function canEdit(ev, id_user, now = new Date()) {
  if (!ev || ev.origin !== "manual" || ev.created_by !== id_user) return false;
  if (ev.moderation === "rejected") return true; // corrige e reenvia
  const end = ev.ends_at || ev.starts_at;
  return !end || new Date(end).getTime() > now.getTime();
}

/** Só some de vez o que nunca foi ao ar (pendente/recusado); aprovado se cancela. */
function canDelete(ev, id_user) {
  return !!ev && ev.origin === "manual" && ev.created_by === id_user && ev.moderation !== "approved";
}

module.exports = {
  AGE_RATINGS, STATUSES, REPORT_REASONS, REPORTS_TO_HIDE, MAX_PENDING_PER_USER, MAX_SUBMISSIONS_PER_DAY,
  validateEvent, validateSuggestion, validateReport, overrideColumns, canEdit, canDelete,
};
