// Eventos E5 — regras PURAS da vitrine "Experiências" do perfil (testadas em
// test/unit/eventShowcase.test.js). O serviço busca no banco e chama estas.
//
// - A vitrine nasce DESLIGADA (sem linha = desligada).
// - Cada item é um "fui" (autodeclarado): ocultar (`show_in_showcase=false`),
//   destacar (`favorite`) ou remover da vitrine (`showcase_removed`).
// - Só ano/mês e cidade: horário, sessão, sala e local nunca saem daqui.
// - Dono menor de idade: só amigos (seguem-se), qualquer que seja a escolha.

const AUDIENCES = ["public", "followers", "friends"];
const DEFAULTS = Object.freeze({ enabled: false, audience: "public", show_stats: true });

const isBool = (v) => v === true || v === false;
const deny = (error, code, statusCode = 400) => ({ error, statusCode, code });

/** Linha do banco (ou nada) → configuração completa. */
function settingsOf(row) {
  if (!row) return { ...DEFAULTS };
  return {
    enabled: !!row.enabled,
    audience: AUDIENCES.includes(row.audience) ? row.audience : "public",
    show_stats: row.show_stats !== false,
  };
}

/** Quem vê de fato: menor é sempre "friends". */
function effectiveAudience(settings, ownerMinor) {
  return ownerMinor ? "friends" : settings.audience;
}

/** PUT da configuração: só os campos conhecidos, com tipo certo. */
function applySettings(prevRow, body, { ownerMinor = false } = {}) {
  if (!body || typeof body !== "object") return deny("Nada para mudar.", "invalid");
  const next = settingsOf(prevRow);
  let changed = false;
  if (body.enabled !== undefined) {
    if (!isBool(body.enabled)) return deny("`enabled` deve ser verdadeiro ou falso.", "invalid");
    next.enabled = body.enabled;
    changed = true;
  }
  if (body.show_stats !== undefined) {
    if (!isBool(body.show_stats)) return deny("`show_stats` deve ser verdadeiro ou falso.", "invalid");
    next.show_stats = body.show_stats;
    changed = true;
  }
  if (body.audience !== undefined) {
    if (!AUDIENCES.includes(body.audience)) return deny("Público inválido.", "invalid");
    if (ownerMinor && body.audience !== "friends") {
      return deny("Para menores de 18, a vitrine é só para amigos.", "minor_friends_only", 403);
    }
    next.audience = body.audience;
    changed = true;
  }
  if (!changed) return deny("Nada para mudar.", "invalid");
  if (ownerMinor) next.audience = "friends";
  return { state: next };
}

/**
 * Quem olha pode ver a vitrine?
 * ctx: { isOwner, logged, blocked, ownerHidden, follows, mutual, ownerMinor }
 */
function canView(settings, ctx) {
  if (ctx.isOwner) return true;
  if (!settings.enabled || ctx.blocked || ctx.ownerHidden) return false;
  const aud = effectiveAudience(settings, ctx.ownerMinor);
  if (aud === "public") return true;
  if (!ctx.logged) return false;
  if (aud === "followers") return !!(ctx.follows || ctx.mutual);
  return !!ctx.mutual;
}

/** PATCH de um item: {hidden?, favorite?, removed?} → colunas. */
function applyItem(prev, body) {
  if (!prev || !prev.attended) return deny("Só entra na vitrine o que você marcou como \"fui\".", "not_attended", 409);
  if (!body || typeof body !== "object") return deny("Nada para mudar.", "invalid");
  const next = {
    show_in_showcase: prev.show_in_showcase !== false,
    favorite: !!prev.favorite,
    showcase_removed: !!prev.showcase_removed,
  };
  let changed = false;
  for (const [k, col, invert] of [["hidden", "show_in_showcase", true], ["favorite", "favorite", false], ["removed", "showcase_removed", false]]) {
    if (body[k] === undefined) continue;
    if (!isBool(body[k])) return deny(`\`${k}\` deve ser verdadeiro ou falso.`, "invalid");
    next[col] = invert ? !body[k] : body[k];
    changed = true;
  }
  if (!changed) return deny("Nada para mudar.", "invalid");
  // Voltar da lista de removidos devolve o item visível; remover tira o destaque.
  if (body.removed === false && body.hidden === undefined) next.show_in_showcase = true;
  if (next.showcase_removed) next.favorite = false;
  return { state: next };
}

/** Data do item → {year, month} no fuso de Brasília (sem dia, sem hora). */
function yearMonth(when) {
  if (!when) return { year: null, month: null };
  const d = new Date(new Date(when).getTime() - 3 * 3_600_000); // America/Sao_Paulo, sem horário de verão
  if (Number.isNaN(d.getTime())) return { year: null, month: null };
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/**
 * Linha do banco → item público. Lista BRANCA de campos: nada de horário,
 * sessão, sala ou local. Resenha só de dono adulto (mesma régua das resenhas).
 */
function shapeItem(row, { ownerAdult = true, forOwner = false } = {}) {
  const { year, month } = yearMonth(row.when_at);
  const item = {
    id_event: Number(row.id_event),
    title: row.title,
    category: row.category,
    image_url: row.image_url || null,
    municipio: row.municipio || null,
    uf: row.uf || null,
    year,
    month,
    rating: row.rating ?? null,
    review: ownerAdult ? row.review || null : null,
    favorite: !!row.favorite,
    posts_count: Number(row.posts_count) || 0,
    photos: Array.isArray(row.photos) ? row.photos.filter(Boolean).slice(0, 3) : [],
  };
  if (forOwner) {
    item.hidden = row.show_in_showcase === false;
    item.removed = !!row.showcase_removed;
  }
  return item;
}

/** Ordem: destaques primeiro, depois mais recente. */
function sortItems(items) {
  return [...items].sort((a, b) =>
    (b.favorite - a.favorite) || ((b.year || 0) - (a.year || 0)) || ((b.month || 0) - (a.month || 0)) || (b.id_event - a.id_event));
}

/** Estatísticas pessoais a partir dos itens que aparecem. */
function stats(items) {
  const byCat = new Map();
  const byYear = new Map();
  const cities = new Set();
  let rated = 0;
  let ratingSum = 0;
  let reviews = 0;
  let favorites = 0;
  for (const it of items) {
    if (it.category) byCat.set(it.category, (byCat.get(it.category) || 0) + 1);
    if (it.year) byYear.set(it.year, (byYear.get(it.year) || 0) + 1);
    if (it.municipio) cities.add(`${it.municipio}/${it.uf || ""}`);
    if (it.rating != null) { rated += 1; ratingSum += Number(it.rating); }
    if (it.review) reviews += 1;
    if (it.favorite) favorites += 1;
  }
  const by_category = [...byCat].map(([key, n]) => ({ key, n })).sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
  const by_year = [...byYear].map(([year, n]) => ({ year, n })).sort((a, b) => b.year - a.year);
  return {
    total: items.length,
    cities: cities.size,
    rated,
    rating_avg: rated ? Math.round((ratingSum / rated) * 10) / 10 : null,
    reviews,
    favorites,
    top_category: by_category[0]?.key || null,
    by_category,
    by_year,
  };
}

module.exports = { AUDIENCES, DEFAULTS, settingsOf, effectiveAudience, applySettings, canView, applyItem, yearMonth, shapeItem, sortItems, stats };
