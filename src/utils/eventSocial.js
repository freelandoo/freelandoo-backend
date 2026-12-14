// Eventos E3 — regras PURAS do social do evento (testadas em test/unit).
//
// Participação é AUTODECLARADA: "tenho interesse", "vou", "fui" são o que a
// pessoa diz, nunca prova. Nenhum texto do produto chama isso de "presença
// confirmada". O serviço só busca o estado no banco e chama estas funções.

const REVIEW_MAX = 500;
const HOURS6 = 6 * 3_600_000;

/**
 * Começou / acabou, a partir de `EventsStorage.timing`:
 *  - acabou = nenhuma ocorrência daqui para frente (com folga de 6 h) e o fim
 *    (ou o começo + 6 h, se a fonte não deu fim) já passou;
 *  - começou = acabou, ou a primeira data já chegou.
 */
function eventTiming(t, now = Date.now()) {
  if (!t) return { started: false, ended: false };
  const ms = (v) => (v ? new Date(v).getTime() : null);
  const ends = ms(t.ends_at);
  const starts = ms(t.starts_at);
  const first = ms(t.first_at) ?? starts;
  const ended = !t.has_future && (ends != null ? ends < now : starts != null ? starts < now - HOURS6 : false);
  const started = ended || (first != null && first <= now);
  return { started, ended };
}

const EMPTY = Object.freeze({
  interest: false,
  going: false,
  attended: false,
  saved: false,
  rating: null,
  review: null,
  show_in_attendees: false,
});

const deny = (code, error, statusCode = 409) => ({ error, statusCode, code });

const isBool = (v) => v === true || v === false;

/**
 * Aplica um pedido parcial `{interest?, going?, attended?, saved?,
 * show_in_attendees?}` ao estado atual. `ctx = {started, ended, cancelled,
 * adult}`. Devolve `{ state }` ou um erro de serviço.
 */
function applyInteraction(prev, patch, ctx) {
  const st = { ...EMPTY, ...(prev || {}) };
  const keys = ["interest", "going", "attended", "saved", "show_in_attendees"];
  const p = {};
  for (const k of keys) {
    if (patch?.[k] === undefined) continue;
    if (!isBool(patch[k])) return deny("bad_request", "Pedido inválido.", 400);
    p[k] = patch[k];
  }
  if (!Object.keys(p).length) return deny("bad_request", "Pedido inválido.", 400);

  // "Tenho interesse" e "vou" só antes do fim e se não foi cancelado.
  if ((p.interest || p.going) && ctx.ended) return deny("event_ended", "Esse evento já aconteceu.");
  if ((p.interest || p.going || p.attended) && ctx.cancelled) return deny("event_cancelled", "Esse evento foi cancelado.");
  // "Fui" só depois que começou.
  if (p.attended && !ctx.started) return deny("not_started", "Dá para dizer que foi depois que o evento começar.");
  // Aparecer na lista: só adulto, e só quem disse que foi.
  if (p.show_in_attendees && !ctx.adult) return deny("adults_only", "A lista de quem foi é só para maiores de 18.", 403);

  Object.assign(st, p);
  // "Tenho interesse" e "vou" são uma escolha só.
  if (p.going === true) st.interest = false;
  if (p.interest === true) st.going = false;
  if (p.show_in_attendees && !st.attended) return deny("not_attended", "Marque que você foi antes de aparecer na lista.");
  // Desdizer "fui" leva junto nota, resenha e a lista (tudo dependia disso).
  if (p.attended === false) {
    st.rating = null;
    st.review = null;
    st.show_in_attendees = false;
  }
  if (!ctx.adult) st.show_in_attendees = false;
  return { state: st };
}

/**
 * Nota (1–5) e resenha opcional, só DEPOIS do fim. Dar nota já diz "fui".
 * Resenha escrita é só de adulto (menor dá nota, não publica texto).
 */
function applyReview(prev, body, ctx) {
  if (!ctx.ended) return deny("not_ended", "Nota e resenha abrem depois que o evento acabar.");
  if (ctx.cancelled) return deny("event_cancelled", "Esse evento foi cancelado.");
  const rating = Number(body?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return deny("bad_rating", "Nota inválida.", 400);
  const raw = body?.review == null ? "" : String(body.review).replace(/\r\n?/g, "\n").trim();
  if (raw.length > REVIEW_MAX) return deny("too_long", `Resenha muito longa (limite ${REVIEW_MAX}).`, 400);
  if (raw && !ctx.adult) return deny("adults_only", "Resenha escrita é só para maiores de 18.", 403);
  const st = { ...EMPTY, ...(prev || {}) };
  st.attended = true;
  st.interest = false;
  st.going = false;
  st.rating = rating;
  st.review = raw || null;
  if (!ctx.adult) st.show_in_attendees = false;
  return { state: st };
}

/** O que o front recebe de "eu" (sem datas internas). */
function publicMe(st) {
  const s = { ...EMPTY, ...(st || {}) };
  return {
    interest: !!s.interest,
    going: !!s.going,
    attended: !!s.attended,
    saved: !!s.saved,
    rating: s.rating ?? null,
    review: s.review ?? null,
    show_in_attendees: !!s.show_in_attendees,
  };
}

module.exports = { REVIEW_MAX, EMPTY, eventTiming, applyInteraction, applyReview, publicMe };
