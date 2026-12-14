// Regras puras do Cinema (fatia E6): ações da pessoa no filme e validação da
// sessão cadastrada à mão. Sem banco — o serviço lê, chama aqui e grava.
//
// ⚠️ NUNCA guarda nem devolve ONDE ou QUANDO a pessoa assistiu: "vi" é só um
// sim/não. A resenha pública não leva data.

const FORMATS = Object.freeze(["2d", "3d", "imax", "4dx", "vip", "other"]);
const AUDIOS = Object.freeze(["dublado", "legendado", "nacional", "original"]);
const REVIEW_MAX = 2000;
const SHOWTIME_AHEAD_DAYS = 60;

const EMPTY = Object.freeze({
  want: false, watched: false, favorite: false, rating: null, review: null, review_spoiler: false, showcase_hidden: false,
});

function base(prev) {
  return { ...EMPTY, ...(prev || {}) };
}

function bool(v) {
  return v === true || v === false ? v : undefined;
}

/**
 * {want?, watched?, favorite?, showcase_hidden?} → { state } | { error }.
 * "vi" e "quero ver" não convivem; desmarcar "vi" apaga nota e resenha.
 */
function applyInteraction(prev, body = {}) {
  const st = base(prev);
  const want = bool(body.want);
  const watched = bool(body.watched);
  const favorite = bool(body.favorite);
  const hidden = bool(body.showcase_hidden);
  if (want === undefined && watched === undefined && favorite === undefined && hidden === undefined) {
    return { error: "Nada para mudar.", statusCode: 400, code: "empty" };
  }
  if (watched === true) {
    st.watched = true;
    st.want = false;
  } else if (watched === false) {
    st.watched = false;
    st.rating = null;
    st.review = null;
    st.review_spoiler = false;
  }
  if (want === true) {
    if (st.watched) return { error: "Você já marcou que viu este filme.", statusCode: 409, code: "already_watched" };
    st.want = true;
  } else if (want === false) st.want = false;
  if (favorite !== undefined) st.favorite = favorite;
  if (hidden !== undefined) st.showcase_hidden = hidden;
  return { state: st };
}

/** {rating, review?, spoiler?} → { state } | { error }. Só depois de "vi". */
function applyReview(prev, body = {}) {
  const st = base(prev);
  if (!st.watched) return { error: "Marque que viu o filme antes de avaliar.", statusCode: 409, code: "not_watched" };
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return { error: "Nota de 1 a 5.", statusCode: 400, code: "bad_rating" };
  }
  const text = typeof body.review === "string" ? body.review.replace(/\r\n/g, "\n").trim() : "";
  if (text.length > REVIEW_MAX) return { error: "Resenha longa demais.", statusCode: 400, code: "too_long" };
  st.rating = rating;
  st.review = text || null;
  st.review_spoiler = !!text && body.spoiler === true;
  return { state: st };
}

/** O estado que volta para a própria pessoa. */
function publicMe(row) {
  if (!row) return { ...EMPTY };
  const st = base(row);
  return {
    want: !!st.want, watched: !!st.watched, favorite: !!st.favorite,
    rating: st.rating ?? null, review: st.review ?? null, review_spoiler: !!st.review_spoiler,
    showcase_hidden: !!st.showcase_hidden,
  };
}

/** Resenha pública: sem data; spoiler fica oculto até quem lê pedir. */
function shapeReview(row, { showSpoilers = false } = {}) {
  const spoiler = !!row.review_spoiler;
  return {
    username: row.username,
    display_name: row.display_name,
    avatar_url: row.avatar_url || null,
    rating: row.rating,
    spoiler,
    review: spoiler && !showSpoilers ? null : row.review,
  };
}

function cleanText(v, max) {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return s ? s.slice(0, max) : null;
}

/**
 * Sessão cadastrada à mão → { value } | { error }. `now` entra por parâmetro
 * (teste). Horário vem em ISO com fuso; só futuro e até 60 dias.
 */
function validateShowtime(body = {}, now = new Date()) {
  const id_movie = Number(body.id_movie);
  const id_venue = Number(body.id_venue);
  if (!Number.isInteger(id_movie) || id_movie <= 0) return { error: "Escolha o filme.", statusCode: 400, code: "bad_movie" };
  if (!Number.isInteger(id_venue) || id_venue <= 0) return { error: "Escolha o cinema.", statusCode: 400, code: "bad_venue" };
  const starts = new Date(String(body.starts_at || ""));
  if (Number.isNaN(starts.getTime())) return { error: "Data e hora inválidas.", statusCode: 400, code: "bad_time" };
  if (starts.getTime() < now.getTime()) return { error: "A sessão precisa ser no futuro.", statusCode: 400, code: "past_time" };
  if (starts.getTime() > now.getTime() + SHOWTIME_AHEAD_DAYS * 86_400_000) {
    return { error: "Só dá para cadastrar sessões dos próximos 60 dias.", statusCode: 400, code: "too_far" };
  }
  const format = FORMATS.includes(body.format) ? body.format : "2d";
  const audio = AUDIOS.includes(body.audio) ? body.audio : "dublado";
  const ticket = cleanText(body.ticket_url, 500);
  if (ticket && !/^https:\/\/[^\s]+$/i.test(ticket)) return { error: "Link de ingresso precisa começar com https://", statusCode: 400, code: "bad_url" };
  return {
    value: {
      id_movie, id_venue, starts_at: starts, format, audio,
      room: cleanText(body.room, 40),
      price_text: cleanText(body.price_text, 120),
      ticket_url: ticket,
    },
  };
}

/** Cinema cadastrado à mão → { value } | { error }. */
function validateCinema(body = {}) {
  const name = cleanText(body.name, 240);
  if (!name || name.length < 3) return { error: "Nome do cinema muito curto.", statusCode: 400, code: "bad_name" };
  const cod = Number(body.city);
  if (!Number.isInteger(cod) || cod < 1_000_000 || cod > 9_999_999) return { error: "Cidade inválida.", statusCode: 400, code: "bad_city" };
  const site = cleanText(body.website, 300);
  if (site && !/^https?:\/\/[^\s]+$/i.test(site)) return { error: "Site inválido.", statusCode: 400, code: "bad_url" };
  return {
    value: { name, cod_municipio: cod, address: cleanText(body.address, 400), bairro: cleanText(body.bairro, 160), website: site },
  };
}

module.exports = {
  FORMATS, AUDIOS, REVIEW_MAX, EMPTY,
  applyInteraction, applyReview, publicMe, shapeReview, validateShowtime, validateCinema,
};
