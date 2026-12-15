// Fichas de filmes no Wikidata (CC0 — uso comercial livre).
//
// - Catálogo: estreias no Brasil (P577 com qualificador P291=Brasil) na janela,
//   mais lançamentos da janela que têm artigo na Wikipédia em português.
// - Busca: `wbsearchentities` (pt) + a mesma ficha, filtrando só filmes.
// - Cartaz: SÓ a propriedade "cartaz" (P3383) e SÓ se o Commons disser que a
//   licença é livre (CC0 / domínio público / CC BY / CC BY-SA), com crédito.
//   Sem isso a tela gera a capa — nunca usa foto qualquer (P18) como cartaz.
//
// O front nunca fala com o Wikidata: só o varredor e o serviço (busca do
// cadastro de sessão), com folga entre chamadas.

const UA = "FreelandooEventos/1.0 (https://www.freelandoo.com.br)";
const SPARQL = "https://query.wikidata.org/sparql";
const WD_API = "https://www.wikidata.org/w/api.php";
const COMMONS_API = "https://commons.wikimedia.org/w/api.php";

const QID = /^Q\d{1,12}$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;

// Folga mínima entre chamadas e UMA nova tentativa no 429/5xx (respeita Retry-After, até 30 s).
async function getJson(url, timeoutMs = 45_000) {
  for (let attempt = 0; ; attempt += 1) {
    const wait = lastCall + 1500 - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": UA },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if ((res.status === 429 || res.status >= 500) && attempt === 0) {
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Math.min(30, Number.isFinite(ra) && ra > 0 ? ra : 10) * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`wikidata HTTP ${res.status}`);
    return res.json();
  }
}

async function sparql(q, timeoutMs) {
  const j = await getJson(`${SPARQL}?format=json&query=${encodeURIComponent(q)}`, timeoutMs);
  return j?.results?.bindings || [];
}

const iso = (d) => new Date(d).toISOString().slice(0, 10) + "T00:00:00Z";
const qidOf = (uri) => String(uri || "").split("/").pop();

/** Ids de filmes lançados na janela (Brasil OU com artigo pt). */
async function listWindow(from, to) {
  const f = iso(from);
  const t = iso(to);
  const br = await sparql(`SELECT DISTINCT ?film WHERE {
    ?film p:P577 ?st . ?st ps:P577 ?date ; pq:P291 wd:Q155 .
    ?film wdt:P31 wd:Q11424 .
    FILTER(?date >= "${f}"^^xsd:dateTime && ?date <= "${t}"^^xsd:dateTime)
  } LIMIT 400`);
  const pt = await sparql(`SELECT DISTINCT ?film WHERE {
    ?film wdt:P31 wd:Q11424 ; wdt:P577 ?date .
    FILTER(?date >= "${f}"^^xsd:dateTime && ?date <= "${t}"^^xsd:dateTime)
    ?art schema:about ?film ; schema:isPartOf <https://pt.wikipedia.org/> .
  } LIMIT 400`, 60_000);
  const ids = new Set();
  for (const b of [...br, ...pt]) {
    const q = qidOf(b.film?.value);
    if (QID.test(q)) ids.add(q);
  }
  return [...ids];
}

// "Q123|pt|Nome" × N → nomes na ordem pt > mul > en, um por item.
function pickLabels(concat, max) {
  const by = new Map();
  const rank = { pt: 0, "pt-br": 0, mul: 1, en: 2 };
  for (const part of String(concat || "").split("¦")) {
    const [id, lang, ...rest] = part.split("|");
    const label = rest.join("|").trim();
    if (!id || !label) continue;
    const r = rank[lang] ?? 9;
    const cur = by.get(id);
    if (!cur || r < cur.r) by.set(id, { r, label });
  }
  const seen = new Set();
  const out = [];
  for (const { label } of by.values()) {
    if (/^Q\d+$/.test(label) || seen.has(label)) continue;
    seen.add(label);
    out.push(label.slice(0, 120));
    if (out.length >= max) break;
  }
  return out;
}

function firstDate(concat) {
  const ds = String(concat || "").split("¦").map((s) => s.slice(0, 10)).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)).sort();
  return ds[0] || null;
}

function normClassind(label) {
  const s = String(label || "").trim();
  if (!s) return null;
  if (/^l$|livre/i.test(s)) return "L";
  const m = s.match(/\b(10|12|14|16|18)\b/);
  return m ? m[1] : null;
}

const val = (b, k) => (b[k] ? b[k].value : null);

/** Uma linha agregada do SPARQL → ficha. */
function shapeRow(b) {
  const id = qidOf(val(b, "film"));
  const title = val(b, "titlePt") || val(b, "orig") || val(b, "titleEn");
  if (!QID.test(id) || !title) return null;
  const dur = Math.round(Number(val(b, "dur")));
  const classinds = String(val(b, "classind") || "").split("¦").map(normClassind).filter(Boolean);
  const posterFile = val(b, "poster") ? decodeURIComponent(qidOf(val(b, "poster"))) : null;
  return {
    wikidata_id: id,
    imdb_id: (val(b, "imdb") || "").match(/^tt\d{5,10}$/) ? val(b, "imdb") : null,
    title: title.slice(0, 300),
    title_original: val(b, "orig") ? val(b, "orig").slice(0, 300) : null,
    genres: pickLabels(val(b, "genres"), 6).map((g) => g.replace(/^filme de /i, "").replace(/^cinema /i, "")),
    duration_min: Number.isFinite(dur) && dur > 0 && dur < 1000 ? dur : null,
    directors: pickLabels(val(b, "dirs"), 4),
    cast_names: pickLabels(val(b, "cast"), 10),
    classind: classinds[0] || null,
    release_br: firstDate(val(b, "brs")),
    release_date: firstDate(val(b, "anys")),
    poster_file: posterFile,
    trailer_candidates: trailerCandidates(val(b, "yts")),
  };
}

// Trailer oficial (P1651 = ID de vídeo do YouTube). Ordem: marcado como trailer
// (P3831 = Q622550), outro papel (teaser etc.), sem papel. Só ID com o formato do YouTube.
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const TRAILER_ROLE = "Q622550";
function trailerCandidates(raw) {
  const seen = new Set();
  return String(raw || "")
    .split("¦")
    .map((s) => {
      const [id, role] = s.split("|");
      const q = role ? role.split("/").pop() : "";
      return { id, rank: q === TRAILER_ROLE ? 0 : q ? 1 : 2 };
    })
    .filter((c) => YT_ID.test(c.id) && !seen.has(c.id) && seen.add(c.id))
    .sort((a, b) => a.rank - b.rank)
    .map((c) => c.id)
    .slice(0, 4);
}

/** O vídeo existe e o dono deixa incorporar? (oEmbed responde 200 só nesse caso). */
async function embeddable(id) {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`, {
      headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10_000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Primeiro candidato incorporável vira `trailer_youtube_id` (sem nenhum = null). */
async function withTrailers(movies) {
  const out = [];
  for (const { trailer_candidates = [], ...m } of movies) {
    let trailer = null;
    for (const id of trailer_candidates) {
      if (await embeddable(id)) {
        trailer = id;
        break;
      }
    }
    out.push({ ...m, trailer_youtube_id: trailer });
  }
  return out;
}

/** Fichas completas de até 40 ids por consulta. */
async function details(ids) {
  const clean = [...new Set(ids)].filter((q) => QID.test(q));
  const out = [];
  for (let i = 0; i < clean.length; i += 40) {
    const chunk = clean.slice(i, i + 40);
    const rows = await sparql(`SELECT ?film
      (SAMPLE(?tPt) AS ?titlePt) (SAMPLE(?tEn) AS ?titleEn) (SAMPLE(?o) AS ?orig)
      (SAMPLE(?d0) AS ?dur) (SAMPLE(?i0) AS ?imdb) (SAMPLE(?p0) AS ?poster)
      (GROUP_CONCAT(DISTINCT CONCAT(STR(?g),"|",LANG(?gL),"|",?gL);separator="¦") AS ?genres)
      (GROUP_CONCAT(DISTINCT CONCAT(STR(?d),"|",LANG(?dL),"|",?dL);separator="¦") AS ?dirs)
      (GROUP_CONCAT(DISTINCT CONCAT(STR(?c),"|",LANG(?cL),"|",?cL);separator="¦") AS ?cast)
      (GROUP_CONCAT(DISTINCT ?ciL;separator="¦") AS ?classind)
      (GROUP_CONCAT(DISTINCT STR(?br);separator="¦") AS ?brs)
      (GROUP_CONCAT(DISTINCT STR(?any);separator="¦") AS ?anys)
      (GROUP_CONCAT(DISTINCT CONCAT(?yt,"|",COALESCE(STR(?ytRole),""));separator="¦") AS ?yts)
    WHERE {
      VALUES ?film { ${chunk.map((q) => `wd:${q}`).join(" ")} }
      FILTER EXISTS { ?film wdt:P31/wdt:P279* wd:Q11424 }
      OPTIONAL { ?film rdfs:label ?tPt FILTER(LANG(?tPt) = "pt") }
      OPTIONAL { ?film rdfs:label ?tEn FILTER(LANG(?tEn) = "en") }
      OPTIONAL { ?film wdt:P1476 ?o }
      OPTIONAL { ?film wdt:P2047 ?d0 }
      OPTIONAL { ?film wdt:P345 ?i0 }
      OPTIONAL { ?film wdt:P3383 ?p0 }
      OPTIONAL { ?film wdt:P136 ?g . ?g rdfs:label ?gL FILTER(LANG(?gL) IN ("pt","pt-br")) }
      OPTIONAL { ?film wdt:P57 ?d . ?d rdfs:label ?dL FILTER(LANG(?dL) IN ("pt","mul","en")) }
      OPTIONAL { ?film wdt:P161 ?c . ?c rdfs:label ?cL FILTER(LANG(?cL) IN ("pt","mul","en")) }
      OPTIONAL { ?film wdt:P3216 ?ci . ?ci rdfs:label ?ciL FILTER(LANG(?ciL) IN ("pt","en")) }
      OPTIONAL { ?film p:P577 ?st . ?st ps:P577 ?br ; pq:P291 wd:Q155 }
      OPTIONAL { ?film wdt:P577 ?any }
      OPTIONAL { ?film p:P1651 ?ys . ?ys ps:P1651 ?yt . OPTIONAL { ?ys pq:P3831 ?ytRole } }
    } GROUP BY ?film`, 60_000);
    for (const b of rows) {
      const m = shapeRow(b);
      if (m) out.push(m);
    }
  }
  return out;
}

const FREE_LICENSE = /^(cc0|cc[- ]zero|public domain|pd\b|pd-|cc[- ]by(-sa)?([- ]\d(\.\d)?)?)/i;

function stripHtml(s) {
  return String(s || "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

/** Arquivos do Commons → {file: {url, license, credit, page}} só os de licença livre. */
async function freePosters(files) {
  const out = {};
  const list = [...new Set(files.filter(Boolean))];
  for (let i = 0; i < list.length; i += 40) {
    const chunk = list.slice(i, i + 40);
    const qs = new URLSearchParams({
      action: "query", format: "json", prop: "imageinfo", iiprop: "url|extmetadata", iiurlwidth: "500",
      titles: chunk.map((f) => `File:${f}`).join("|"),
    });
    const j = await getJson(`${COMMONS_API}?${qs}`);
    const norm = new Map((j?.query?.normalized || []).map((n) => [n.to, n.from]));
    for (const page of Object.values(j?.query?.pages || {})) {
      const info = page.imageinfo?.[0];
      const meta = info?.extmetadata || {};
      const license = stripHtml(meta.LicenseShortName?.value);
      if (!info?.thumburl || !FREE_LICENSE.test(license)) continue;
      const from = (norm.get(page.title) || page.title).replace(/^File:/, "");
      out[from] = {
        url: info.thumburl.split("?")[0],
        license: license.slice(0, 80),
        credit: stripHtml(meta.Artist?.value).slice(0, 240) || null,
        page: info.descriptionurl || null,
      };
    }
  }
  return out;
}

/** Cartazes livres aplicados nas fichas (os outros ficam sem — capa gerada). */
async function withPosters(movies) {
  const files = movies.map((m) => m.poster_file).filter(Boolean);
  let free = {};
  if (files.length) {
    try {
      free = await freePosters(files);
    } catch {
      free = {}; // sem licença conferida, sem cartaz
    }
  }
  return movies.map(({ poster_file, ...m }) => {
    const p = poster_file ? free[poster_file] || free[poster_file.replace(/_/g, " ")] : null;
    return {
      ...m,
      poster_url: p?.url || null,
      poster_license: p?.license || null,
      poster_credit: p ? [p.credit, "Wikimedia Commons"].filter(Boolean).join(" — ").slice(0, 300) : null,
      poster_page_url: p?.page || null,
    };
  });
}

/** Busca por título (até 10 filmes). */
async function search(q) {
  const term = String(q || "").trim().slice(0, 80);
  if (term.length < 2) return [];
  const qs = new URLSearchParams({
    action: "wbsearchentities", format: "json", language: "pt", uselang: "pt", type: "item", limit: "20", search: term,
  });
  const j = await getJson(`${WD_API}?${qs}`, 15_000);
  const ids = (j?.search || []).map((s) => s.id).filter((id) => QID.test(id));
  if (!ids.length) return [];
  const found = await details(ids);
  const order = new Map(ids.map((id, i) => [id, i]));
  found.sort((a, b) => order.get(a.wikidata_id) - order.get(b.wikidata_id));
  return withTrailers(await withPosters(found.slice(0, 10)));
}

/** Adaptador do varredor: estreias da janela (−90 dias … +window_days). */
async function pull(source, { from, to }) {
  const start = new Date(from.getTime() - 90 * 86_400_000);
  const ids = await listWindow(start, to);
  const movies = await withTrailers(await withPosters(await details(ids.slice(0, 300))));
  return { kind: "movies", movies, fetched: ids.length, requests: 2 + Math.ceil(Math.min(ids.length, 300) / 40) + 1 };
}

module.exports = { pull, search, details, withPosters, withTrailers, trailerCandidates, shapeRow, pickLabels, normClassind, firstDate, FREE_LICENSE };
