// Adaptador Ticketmaster Discovery API v2 (E10). Grátis com chave
// (developer.ticketmaster.com: 5.000 chamadas/dia, até 5 req/s, página até o
// item 1.000). DESLIGADO sem TICKETMASTER_API_KEY: devolve { inactive }.
// Nunca testado contra a API real (sem chave) — ao ligar, conferir a 1ª corrida
// no painel /administracao/eventos.
//   GET https://app.ticketmaster.com/discovery/v2/events.json
//       ?apikey=&countryCode=BR&startDateTime=…Z&endDateTime=…Z&size=200&page=N&sort=date,asc

const BASE = "https://app.ticketmaster.com/discovery/v2/events.json";
const PAGE_SIZE = 200;
const MAX_PAGES = 5; // 1.000 itens é o teto da API
const GAP_MS = 300;
const { fetchErrorText } = require("../../utils/eventAdmin");

const clip = (s, n) => (s == null ? null : String(s).trim().slice(0, n) || null);
const isoZ = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const safeUrl = (u) => {
  try {
    const x = new URL(String(u));
    return x.protocol === "https:" || x.protocol === "http:" ? x.toString() : null;
  } catch {
    return null;
  }
};

function normalize(e, { categoryFromTerms }) {
  const v = e._embedded?.venues?.[0];
  const startStr = e.dates?.start?.dateTime;
  const starts = startStr ? new Date(startStr) : null;
  if (!v || !starts || Number.isNaN(starts.getTime())) return null;
  const cls = e.classifications?.[0] || {};
  const terms = [cls.segment?.name, cls.genre?.name, cls.subGenre?.name].filter(Boolean);
  const { category, subcategory } = categoryFromTerms(terms);
  const img = (e.images || []).filter((i) => i.ratio === "16_9").sort((a, b) => b.width - a.width)[0] || e.images?.[0];
  const price = e.priceRanges?.[0];
  const status = e.dates?.status?.code; // onsale | offsale | cancelled | postponed | rescheduled
  return {
    external_id: String(e.id),
    external_url: safeUrl(e.url),
    title: clip(e.name, 300) || "Evento",
    short_description: clip(e.info || e.pleaseNote, 600),
    description: clip([e.info, e.pleaseNote].filter(Boolean).join("\n\n"), 20_000),
    category,
    subcategory,
    tags: terms.map((t) => clip(t, 60)).slice(0, 12),
    age_rating: null,
    price_text: price ? clip(`${price.currency || ""} ${price.min ?? ""}${price.max ? `–${price.max}` : ""}`.trim(), 160) : null,
    is_free: null,
    price_min_cents: price && Number.isFinite(price.min) ? Math.round(price.min * 100) : null,
    site_url: safeUrl(e.url),
    image_url: safeUrl(img?.url),
    organizer_name: clip(e.promoter?.name, 240),
    status_hint: status === "cancelled" ? "cancelled" : status === "postponed" || status === "rescheduled" ? "postponed" : null,
    venue: {
      external_id: String(v.id),
      name: clip(v.name, 240) || "Local",
      municipio: clip(v.city?.name, 160),
      uf: clip(v.state?.stateCode, 2)?.toUpperCase() || null,
      address: clip(v.address?.line1, 400),
      bairro: null,
      cep: clip(v.postalCode, 9),
      lat: Number(v.location?.latitude) || null,
      lon: Number(v.location?.longitude) || null,
    },
    occurrences: [{ starts_at: starts, ends_at: null }],
  };
}

async function pull(source, { from, to, helpers }) {
  const key = process.env.TICKETMASTER_API_KEY;
  if (!key) return { inactive: "sem TICKETMASTER_API_KEY" };
  const stats = { requests: 0 };
  const events = [];
  let fetched = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = `${BASE}?apikey=${encodeURIComponent(key)}&countryCode=BR&size=${PAGE_SIZE}&page=${page}&sort=date,asc`
      + `&startDateTime=${isoZ(from)}&endDateTime=${isoZ(to)}`;
    stats.requests += 1;
    let res;
    try {
      res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "FreelandooEventos/1.0" } });
    } catch (e) {
      throw new Error(fetchErrorText(e, "app.ticketmaster.com"));
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} em app.ticketmaster.com`);
    const body = await res.json();
    const list = body._embedded?.events || [];
    fetched += list.length;
    for (const e of list) {
      const ev = normalize(e, helpers);
      if (ev) events.push(ev);
    }
    const total = body.page?.totalPages ?? 0;
    if (page + 1 >= total || !list.length) break;
    await new Promise((r) => setTimeout(r, GAP_MS));
  }
  return { events, fetched, requests: stats.requests };
}

module.exports = { pull, normalize };
