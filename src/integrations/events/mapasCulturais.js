// Adaptador Mapas Culturais (software livre do MinC, usado pelo Mapa da
// Cultura nacional e por secretarias estaduais/municipais). API aberta, sem
// chave, JSON. Endpoints usados (testados em 2026-12-14):
//   GET {base}/api/event/findOccurrences?@from=AAAA-MM-DD&@to=…&@select=…&@limit&@page
//   GET {base}/api/space/find?id=IN(1,2)&@select=…
// Uma "ocorrência" = um dia/horário do evento num espaço. Guardamos o evento
// por (evento × espaço) — mesmo evento em dois teatros = duas edições locais.

const EVENT_SELECT = [
  "id", "name", "shortDescription", "longDescription", "classificacaoEtaria",
  "terms", "site", "owner.name", "project.name",
].join(",");
const SPACE_SELECT = [
  "id", "name", "location", "En_Municipio", "En_Estado", "endereco",
  "En_Nome_Logradouro", "En_Num", "En_Bairro", "En_CEP",
].join(",");

const PAGE_SIZE = 200;
const MAX_PAGES = 40;
const { fetchErrorText } = require("../../utils/eventAdmin");
const GAP_MS = 400; // gentileza com servidor público
const TIMEOUT_MS = 25_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, stats) {
  stats.requests += 1;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "FreelandooEventos/1.0" },
        redirect: "follow",
        signal: ctrl.signal,
      });
    } catch (e) {
      // E9: o painel precisa da causa (DNS, conexão recusada, certificado, tempo).
      throw new Error(fetchErrorText(e, new URL(url).host));
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} em ${new URL(url).host}`);
    const body = await res.json();
    if (!Array.isArray(body)) throw new Error(`resposta inesperada de ${new URL(url).host}`);
    return body;
  } finally {
    clearTimeout(t);
  }
}

function ymd(d) {
  return new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
}

/** "2026-12-14" + "16:30:00" (horário de Brasília) → Date. */
function localToDate(day, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || "")) return null;
  const hhmm = /^\d{2}:\d{2}/.test(time || "") ? time.slice(0, 5) : "00:00";
  const d = new Date(`${day}T${hhmm}:00-03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function clip(s, n) {
  if (s == null) return null;
  const t = String(s).trim();
  return t ? t.slice(0, n) : null;
}

function safeUrl(u) {
  try {
    const x = new URL(String(u));
    return x.protocol === "https:" || x.protocol === "http:" ? x.toString() : null;
  } catch {
    return null;
  }
}

/** Busca todas as ocorrências da janela, página a página. */
async function fetchOccurrences(baseUrl, from, to, stats = { requests: 0 }) {
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const q = new URLSearchParams({
      "@from": ymd(from),
      "@to": ymd(to),
      "@select": EVENT_SELECT,
      "@files": "(avatar.avatarBig,header.header):url",
      "@limit": String(PAGE_SIZE),
      "@page": String(page),
    });
    const rows = await getJson(`${baseUrl}/api/event/findOccurrences?${q}`, stats);
    out.push(...rows);
    if (rows.length < PAGE_SIZE) break;
    await sleep(GAP_MS);
  }
  return out;
}

async function fetchSpaces(baseUrl, ids, stats = { requests: 0 }) {
  const map = new Map();
  const list = [...new Set(ids.filter((x) => Number.isInteger(x) && x > 0))];
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100);
    const q = new URLSearchParams({ id: `IN(${chunk.join(",")})`, "@select": SPACE_SELECT });
    const rows = await getJson(`${baseUrl}/api/space/find?${q}`, stats);
    for (const s of rows) map.set(Number(s.id), s);
    if (i + 100 < list.length) await sleep(GAP_MS);
  }
  return map;
}

function normalizeSpace(s) {
  if (!s) return null;
  const lat = Number(s.location?.latitude);
  const lon = Number(s.location?.longitude);
  // Algumas instâncias montam o endereço com campo vazio escrito "undefined"/"null".
  const cleanAddr = (v) =>
    String(v || "")
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p && !/^(undefined|null)$/i.test(p))
      .join(", ");
  const addr = clip(cleanAddr(s.endereco), 400) ||
    clip(cleanAddr([s.En_Nome_Logradouro, s.En_Num].filter(Boolean).join(", ")), 400);
  return {
    external_id: String(s.id),
    name: clip(s.name, 240) || "Local",
    municipio: clip(s.En_Municipio, 160),
    uf: clip(s.En_Estado, 2)?.toUpperCase() || null,
    address: addr,
    bairro: clip(s.En_Bairro, 160),
    cep: clip(s.En_CEP, 9),
    lat: Number.isFinite(lat) && lat !== 0 ? lat : null,
    lon: Number.isFinite(lon) && lon !== 0 ? lon : null,
  };
}

/**
 * Ocorrências cruas → eventos normalizados (um por evento×espaço) com a
 * lista de ocorrências. Pura: os testes rodam sem rede.
 */
function normalize(rows, spaces, { categoryFromTerms, parsePrice, baseUrl }) {
  const byKey = new Map();
  for (const r of rows) {
    const eventId = Number(r.event_id ?? r.id);
    const spaceId = Number(r.space?.id ?? r.rule?.spaceId ?? r.rule?.space);
    if (!eventId || !spaceId) continue;
    const key = `${eventId}:${spaceId}`;
    const starts = localToDate(r.starts_on, r.starts_at);
    if (!starts) continue;
    let ends = localToDate(r.ends_on || r.starts_on, r.ends_at || r.rule?.endsAt);
    if (ends && ends <= starts) ends = null;
    let ev = byKey.get(key);
    if (!ev) {
      const terms = [...(r.terms?.linguagem || []), ...(r.terms?.tag || [])];
      const { category, subcategory } = categoryFromTerms(terms);
      const priceText = clip(r.rule?.price, 160);
      const image = r["@files:avatar.avatarBig"]?.url || r["@files:header.header"]?.url || null;
      ev = {
        external_id: key,
        external_url: `${baseUrl}/evento/${eventId}/`,
        title: clip(r.name, 300) || "Evento",
        short_description: clip(r.shortDescription, 600),
        description: clip(r.longDescription, 20_000),
        category,
        subcategory,
        tags: (r.terms?.tag || []).map((t) => clip(t, 60)).filter(Boolean).slice(0, 12),
        age_rating: clip(r.classificacaoEtaria, 24),
        price_text: priceText,
        ...parsePrice(priceText),
        site_url: safeUrl(r.site),
        image_url: safeUrl(image),
        organizer_name: clip(r.owner?.name, 240),
        venue: normalizeSpace(spaces.get(spaceId)),
        occurrences: [],
      };
      byKey.set(key, ev);
    }
    if (ev.occurrences.length < 120) ev.occurrences.push({ starts_at: starts, ends_at: ends });
  }
  return [...byKey.values()];
}

async function pull(source, { from, to, helpers }) {
  const stats = { requests: 0 };
  const base = String(source.base_url).replace(/\/+$/, "");
  const rows = await fetchOccurrences(base, from, to, stats);
  const spaceIds = rows.map((r) => Number(r.space?.id ?? r.rule?.spaceId)).filter(Boolean);
  const spaces = await fetchSpaces(base, spaceIds, stats);
  const events = normalize(rows, spaces, { ...helpers, baseUrl: base });
  return { events, fetched: rows.length, requests: stats.requests };
}

module.exports = { pull, normalize, normalizeSpace, localToDate, fetchOccurrences, fetchSpaces };
