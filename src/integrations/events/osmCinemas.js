// Cinemas de um município no OpenStreetMap (Overpass API, dados ODbL).
//
// O Overpass público desaconselha uso comercial pesado: aqui é 1 consulta por
// município a cada 30 dias (cache em tb_cinema_city_sync), uma de cada vez,
// e a tela credita "© colaboradores do OpenStreetMap". O município é achado
// pelo limite administrativo com o código IBGE (`IBGE:GEOCODIGO`).

const UA = "FreelandooEventos/1.0 (https://www.freelandoo.com.br)";
const DEFAULT_URL = "https://overpass-api.de/api/interpreter";

function buildQuery(cod) {
  const c = String(Number(cod));
  return `[out:json][timeout:60];area["IBGE:GEOCODIGO"="${c}"]["boundary"="administrative"]->.a;` +
    `nwr["amenity"="cinema"](area.a);out center tags;`;
}

function clean(s, max) {
  const v = typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
  return v ? v.slice(0, max) : null;
}

/** Um elemento do Overpass → cinema pronto para gravar (ou null sem nome). */
function shapeElement(el) {
  const tags = el?.tags || {};
  const base = clean(tags.name, 200) || clean(tags.brand, 200);
  if (!base) return null;
  const branch = clean(tags.branch, 80);
  const name = branch && !base.toLowerCase().includes(branch.toLowerCase()) ? `${base} — ${branch}` : base;
  const street = clean(tags["addr:street"], 200);
  const num = clean(tags["addr:housenumber"], 20);
  const lat = Number(el.lat ?? el.center?.lat);
  const lon = Number(el.lon ?? el.center?.lon);
  const site = clean(tags.website || tags["contact:website"], 300);
  return {
    external_id: `${el.type}/${el.id}`,
    name: name.slice(0, 240),
    address: street ? `${street}${num ? `, ${num}` : ""}`.slice(0, 400) : null,
    bairro: clean(tags["addr:suburb"] || tags["addr:neighbourhood"], 160),
    cep: (clean(tags["addr:postcode"], 9) || "").replace(/[^\d-]/g, "") || null,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
    website: site && /^https?:\/\//i.test(site) ? site : null,
  };
}

// O Overpass principal responde 502/504/429 no horário cheio e pede nova
// tentativa com espera crescente. Os espelhos públicos testados em 14/12
// (private.coffee, kumi.systems) não têm a base de áreas: só o principal.
const BACKOFF_MS = [0, 20_000, 60_000];

async function fetchOnce(url, cod, timeoutMs) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA, Accept: "application/json" },
    body: `data=${encodeURIComponent(buildQuery(cod))}`,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`overpass HTTP ${res.status}`);
  const text = await res.text();
  if (!text.trimStart().startsWith("{")) throw new Error("overpass respondeu sem JSON");
  return JSON.parse(text);
}

async function fetchCinemas(cod, { url = DEFAULT_URL, timeoutMs = 90_000, backoff = BACKOFF_MS } = {}) {
  let j = null;
  let lastErr = null;
  for (let i = 0; i < backoff.length && !j; i += 1) {
    if (backoff[i]) await new Promise((r) => setTimeout(r, backoff[i]));
    try {
      j = await fetchOnce(url, cod, timeoutMs);
    } catch (e) {
      lastErr = e;
    }
  }
  if (!j) throw lastErr || new Error("overpass sem resposta");
  const seen = new Set();
  const out = [];
  for (const el of j.elements || []) {
    const c = shapeElement(el);
    if (!c || seen.has(c.external_id)) continue;
    seen.add(c.external_id);
    out.push(c);
  }
  return out;
}

module.exports = { buildQuery, shapeElement, fetchCinemas };
