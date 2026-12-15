// Adaptador Sympla API v3 (E10). A API só entrega os eventos DO PRÓPRIO
// organizador (cabeçalho s_token do organizador); os termos proíbem
// redistribuir o acesso. Por isso NÃO se varre a Sympla: a fonte fica
// DESLIGADA até existir a ligação por organizador (o organizador cola o
// próprio token — pendência, precisa de cofre por usuário). Sem token: inactive.
//   GET https://api.sympla.com.br/public/v3/events?from=AAAA-MM-DD  (s_token)

const BASE = "https://api.sympla.com.br/public/v3/events";
const { fetchErrorText } = require("../../utils/eventAdmin");

const clip = (s, n) => (s == null ? null : String(s).trim().slice(0, n) || null);

function normalize(e, { categoryFromTerms }) {
  const starts = e.start_date ? new Date(e.start_date.replace(" ", "T") + "-03:00") : null;
  if (!starts || Number.isNaN(starts.getTime())) return null;
  const ends = e.end_date ? new Date(e.end_date.replace(" ", "T") + "-03:00") : null;
  const terms = [e.category_prim?.name, e.category_sec?.name].filter(Boolean);
  const { category, subcategory } = categoryFromTerms(terms);
  const a = e.address || {};
  return {
    external_id: String(e.id),
    external_url: clip(e.url, 2000),
    title: clip(e.name, 300) || "Evento",
    short_description: null,
    description: clip(e.detail, 20_000),
    category,
    subcategory,
    tags: [],
    age_rating: null,
    price_text: null,
    is_free: null,
    price_min_cents: null,
    site_url: clip(e.url, 2000),
    image_url: clip(e.image, 2000),
    organizer_name: clip(e.host?.name, 240),
    status_hint: e.cancelled ? "cancelled" : null,
    venue: a.city
      ? {
          external_id: `sympla:${e.id}`,
          name: clip(a.name, 240) || "Local",
          municipio: clip(a.city, 160),
          uf: clip(a.state, 2)?.toUpperCase() || null,
          address: clip([a.address, a.address_num].filter(Boolean).join(", "), 400),
          bairro: clip(a.neighborhood, 160),
          cep: clip(a.zip_code, 9),
          lat: Number(a.lat) || null,
          lon: Number(a.lon) || null,
        }
      : null,
    occurrences: [{ starts_at: starts, ends_at: ends && ends > starts ? ends : null }],
  };
}

async function pull(source, { from, helpers, token = null }) {
  if (!token) return { inactive: "Sympla só com o token do próprio organizador (ligação por organizador pendente)" };
  const ymd = new Date(from.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
  let res;
  try {
    res = await fetch(`${BASE}?from=${ymd}&page_size=200`, { headers: { s_token: token, Accept: "application/json" } });
  } catch (e) {
    throw new Error(fetchErrorText(e, "api.sympla.com.br"));
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} em api.sympla.com.br`);
  const body = await res.json();
  const list = Array.isArray(body.data) ? body.data : [];
  return { events: list.map((e) => normalize(e, helpers)).filter(Boolean), fetched: list.length, requests: 1 };
}

module.exports = { pull, normalize };
