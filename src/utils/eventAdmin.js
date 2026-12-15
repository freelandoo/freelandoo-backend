// Eventos (E9) — regras puras do painel admin: edição de fonte, texto de erro
// de rede legível, grupos de duplicados e qual evento fica como principal.

const STATUSES = ["scheduled", "cancelled", "postponed"];

/** PATCH de fonte: só liga/desliga, intervalo (min) e janela (dias). */
function sourcePatch(body = {}) {
  const cols = {};
  if (body.is_enabled !== undefined) {
    if (typeof body.is_enabled !== "boolean") return { error: "is_enabled precisa ser verdadeiro ou falso." };
    cols.is_enabled = body.is_enabled;
  }
  if (body.interval_min !== undefined) {
    const n = Number(body.interval_min);
    if (!Number.isInteger(n) || n < 15 || n > 43200) return { error: "Intervalo entre 15 min e 30 dias." };
    cols.interval_min = n;
  }
  if (body.window_days !== undefined) {
    const n = Number(body.window_days);
    if (!Number.isInteger(n) || n < 1 || n > 365) return { error: "Janela entre 1 e 365 dias." };
    cols.window_days = n;
  }
  if (!Object.keys(cols).length) return { error: "Nada para mudar." };
  return { cols };
}

/**
 * O fetch do Node diz só "fetch failed"; a causa real (DNS, conexão recusada,
 * certificado, tempo) fica em e.cause. Sem ela o painel não diz nada útil.
 */
function fetchErrorText(e, host = null) {
  if (!e) return "erro desconhecido";
  const where = host ? ` em ${host}` : "";
  if (e.name === "AbortError") return `tempo esgotado${where}`;
  const c = e.cause;
  if (e.message === "fetch failed" && c) {
    const code = c.code || c.errno || (c.cause && c.cause.code) || null;
    const msg = c.message && c.message !== code ? c.message : null;
    return `fetch failed${where}: ${[code, msg].filter(Boolean).join(" — ") || "sem causa"}`;
  }
  return host && !String(e.message).includes(host) ? `${e.message}${where}` : String(e.message || e);
}

/**
 * Principal do grupo: cadastro manual primeiro (tem dono que corrige), depois
 * o que tem mais horários futuros, depois o mais antigo (id menor).
 */
function pickMain(members = []) {
  if (!members.length) return null;
  const sorted = [...members].sort((a, b) => {
    const ma = a.origin === "manual" ? 0 : 1;
    const mb = b.origin === "manual" ? 0 : 1;
    if (ma !== mb) return ma - mb;
    const oa = Number(a.n_occ || 0);
    const ob = Number(b.n_occ || 0);
    if (oa !== ob) return ob - oa;
    return Number(a.id_event) - Number(b.id_event);
  });
  return Number(sorted[0].id_event);
}

/** Linhas (title_norm, cod_municipio, …) → grupos com 2+ eventos e principal sugerido. */
function groupDuplicates(rows = []) {
  const map = new Map();
  for (const r of rows) {
    const key = `${r.cod_municipio}|${r.title_norm}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r);
  }
  const groups = [];
  for (const [key, members] of map) {
    if (members.length < 2) continue;
    const first = members[0];
    const sameVenue = new Set(members.map((m) => m.id_venue ?? null)).size === 1;
    groups.push({
      key,
      title: first.title,
      municipio: first.municipio,
      uf: first.uf,
      same_venue: sameVenue,
      main: pickMain(members),
      members,
    });
  }
  // Mesmo local primeiro (é quase certo que é a mesma atração), depois os maiores.
  groups.sort((a, b) => (a.same_venue === b.same_venue ? b.members.length - a.members.length : a.same_venue ? -1 : 1));
  return groups;
}

/** Ids válidos (inteiros positivos, sem repetir, sem o principal). */
function mergeIds(main, ids) {
  const m = Number(main);
  if (!Number.isInteger(m) || m <= 0) return null;
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number))].filter((x) => Number.isInteger(x) && x > 0 && x !== m);
  return list.length ? { main: m, ids: list.slice(0, 50) } : null;
}

/** Patrocínio: rótulo curto e link só http(s). */
function sponsorPatch(body = {}) {
  if (typeof body.sponsored !== "boolean") return { error: "sponsored precisa ser verdadeiro ou falso." };
  if (!body.sponsored) return { value: { sponsored: false, sponsor_label: null, affiliate_url: null } };
  const label = body.sponsor_label == null ? null : String(body.sponsor_label).trim().slice(0, 120) || null;
  let url = null;
  if (body.affiliate_url) {
    try {
      const u = new URL(String(body.affiliate_url).trim());
      if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "Link precisa ser http(s)." };
      url = u.toString();
    } catch {
      return { error: "Link inválido." };
    }
  }
  return { value: { sponsored: true, sponsor_label: label, affiliate_url: url } };
}

module.exports = { sponsorPatch, STATUSES, sourcePatch, fetchErrorText, pickMain, groupDuplicates, mergeIds };
