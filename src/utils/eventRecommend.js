// Eventos E8 — regras PURAS de recomendação e de avisos (testadas em
// test/unit/eventRecommend.test.js). O serviço busca no banco e chama estas.
//
// Recomendação (Q14) é DETERMINÍSTICA e explicável: cada ponto vem de um
// motivo que a tela mostra ("das suas categorias", "perto", "em breve",
// "N amigos vão"). Nada de modelo opaco. `personalize=false` desliga tudo o
// que é da pessoa e sobra só o "popular na cidade".
//
// Avisos (Q15): tudo opcional. Padrão = só alteração/cancelamento de evento
// salvo; lembrete, "amigos vão" e sugestão nascem desligados e respeitam o
// teto diário (padrão 3). Alteração/cancelamento não conta no teto: é o aviso
// que a pessoa pediu ao salvar.

const DEFAULT_PREFS = Object.freeze({
  personalize: true,
  notify_changes: true,
  notify_reminders: false,
  notify_friends_going: false,
  notify_recommended: false,
  daily_cap: 3,
});
const PREF_BOOLS = ["personalize", "notify_changes", "notify_reminders", "notify_friends_going", "notify_recommended"];
const CAP_MIN = 1;
const CAP_MAX = 10;
// Contagem de amigos abaixo disso não aparece (com 1 só daria para saber quem é).
const FRIENDS_MIN = 2;
// Avisos só em horário de gente: 9h–21h de Brasília.
const QUIET_FROM_H = 21;
const QUIET_TO_H = 9;
const CHANGE_KINDS = Object.freeze(["cancelled", "postponed", "scheduled", "rescheduled"]);

/** Linha do banco (ou nada) → preferências completas. */
function prefsOf(row) {
  if (!row) return { ...DEFAULT_PREFS };
  const out = { ...DEFAULT_PREFS };
  for (const k of PREF_BOOLS) if (typeof row[k] === "boolean") out[k] = row[k];
  const cap = Number(row.daily_cap);
  if (Number.isInteger(cap) && cap >= CAP_MIN && cap <= CAP_MAX) out.daily_cap = cap;
  return out;
}

/** Corpo do PUT → { value } (só o que veio, validado) ou { error }. */
function validatePrefs(body = {}) {
  const value = {};
  for (const k of PREF_BOOLS) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== "boolean") return { error: `Campo inválido: ${k}.` };
    value[k] = body[k];
  }
  if (body.daily_cap !== undefined) {
    const cap = Number(body.daily_cap);
    if (!Number.isInteger(cap) || cap < CAP_MIN || cap > CAP_MAX) return { error: "Teto diário deve ser de 1 a 10." };
    value.daily_cap = cap;
  }
  if (!Object.keys(value).length) return { error: "Nada para mudar." };
  return { value };
}

const DAY_MS = 86_400_000;

/**
 * Pontua um candidato. `ctx` = { favorites: string[]|null, history: string[],
 * personalize, now }. `ev` = { category, next_at, distance_km, same_city,
 * friends, interested }. Devolve { score, reasons }.
 */
function scoreEvent(ev, ctx) {
  const now = ctx.now instanceof Date ? ctx.now : new Date();
  const reasons = [];
  let score = 0;
  if (ctx.personalize) {
    const favs = Array.isArray(ctx.favorites) ? ctx.favorites : [];
    if (favs.length && favs.includes(ev.category)) {
      score += 3;
      reasons.push("category");
    } else if ((ctx.history || []).includes(ev.category)) {
      score += 2;
      reasons.push("history");
    }
    const friends = Number(ev.friends) || 0;
    if (friends >= FRIENDS_MIN) {
      score += Math.min(friends, 5) * 0.6;
      reasons.push(`friends:${friends}`);
    }
  }
  const days = (new Date(ev.next_at).getTime() - now.getTime()) / DAY_MS;
  if (days <= 2) { score += 2; reasons.push("soon"); }
  else if (days <= 7) { score += 1.5; reasons.push("week"); }
  else if (days <= 14) score += 1;
  else score += 0.5;
  if (ev.same_city) score += 1.5;
  else if (Number(ev.distance_km) <= 25) { score += 1; reasons.push("nearby"); }
  else score += 0.5;
  const interested = Number(ev.interested) || 0;
  if (interested >= 3) {
    score += Math.min(1.5, Math.log10(1 + interested));
    reasons.push("popular");
  }
  return { score: Math.round(score * 100) / 100, reasons };
}

/** Ordena por pontos (empate: o mais cedo, depois o id) — sempre a mesma ordem. */
function rank(candidates, ctx, limit = 12) {
  return candidates
    .map((ev) => ({ ev, ...scoreEvent(ev, ctx) }))
    .sort((a, b) => b.score - a.score
      || new Date(a.ev.next_at) - new Date(b.ev.next_at)
      || Number(a.ev.id_event) - Number(b.ev.id_event))
    .slice(0, limit)
    .map(({ ev, score, reasons }) => ({ ...ev, score, reasons }));
}

/** Hora em Brasília (UTC−3, sem horário de verão desde 2019). */
function brasiliaHour(now = new Date()) {
  return (now.getUTCHours() + 21) % 24;
}

/** AAAA-MM-DD do dia em Brasília (deslocado `plusDays`). */
function brasiliaDate(now = new Date(), plusDays = 0) {
  return new Date(now.getTime() - 3 * 3_600_000 + plusDays * DAY_MS).toISOString().slice(0, 10);
}

function inQuietHours(now = new Date()) {
  const h = brasiliaHour(now);
  return h >= QUIET_FROM_H || h < QUIET_TO_H;
}

/** Quantos avisos que contam no teto ainda cabem hoje. */
function capLeft(prefs, sentToday) {
  return Math.max(0, prefsOf(prefs).daily_cap - (Number(sentToday) || 0));
}

/**
 * O que mudou num evento que alguém salvou → tipo de aviso (ou null).
 * `before`/`after` = { status, starts_at }.
 */
function changeKind(before, after) {
  if (!before || !after) return null;
  if (before.status !== after.status && CHANGE_KINDS.includes(after.status)) return after.status;
  if (after.status === "scheduled" && before.starts_at && after.starts_at
      && new Date(before.starts_at).getTime() !== new Date(after.starts_at).getTime()) return "rescheduled";
  return null;
}

module.exports = {
  DEFAULT_PREFS, PREF_BOOLS, FRIENDS_MIN, CHANGE_KINDS, CAP_MAX,
  prefsOf, validatePrefs, scoreEvent, rank, brasiliaHour, brasiliaDate, inQuietHours, capLeft, changeKind,
};
