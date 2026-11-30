// src/integrations/politics/sidra.js
// Adaptador do IBGE/SIDRA para o observatório da Política (mig 475).
//
// Endpoints VERIFICADOS em 2026-11-30 (spec §0): `apisidra.ibge.gov.br/values/
// t/<tabela>/n6/<municípios>/v/<variável>/p/<período>[/c<classif>/<categoria>]`.
// `n6/all` traz os 5.571 municípios numa chamada — por isso o SIDRA é importado
// EM LOTE (todas as cidades de uma vez), uma chamada por variável, e nunca por
// cidade.
//
// Valor "...", "-", "X" (sigilo/não se aplica/não disponível) vira AUSÊNCIA,
// nunca zero.

const BASE = "https://apisidra.ibge.gov.br/values";
const TIMEOUT_MS = 120_000;

/**
 * O que importar. `scale` converte a unidade do IBGE para a da casa (o PIB vem
 * em MIL reais). `key` é a chave do catálogo; `raw` = variável auxiliar usada
 * só para derivar (não vira observação própria).
 */
const SERIES = Object.freeze([
  { key: "pop", path: "/t/6579/n6/{N}/v/9324/p/last%205" },
  { key: "eco.pib", path: "/t/5938/n6/{N}/v/37/p/last%203", scale: 1000 },
  { raw: "vab_total", path: "/t/5938/n6/{N}/v/498/p/last%203" },
  { raw: "vab_agro", path: "/t/5938/n6/{N}/v/513/p/last%203" },
  { raw: "vab_industria", path: "/t/5938/n6/{N}/v/517/p/last%203" },
  { raw: "vab_servicos", path: "/t/5938/n6/{N}/v/6575/p/last%203" },
  { raw: "vab_publico", path: "/t/5938/n6/{N}/v/525/p/last%203" },
  { key: "edu.alfabetizacao", path: "/t/9543/n6/{N}/v/2513/p/all" },
  { key: "san.agua", path: "/t/6803/n6/{N}/v/1000381/p/all/c1821/72144" },
  { key: "san.esgoto", path: "/t/6805/n6/{N}/v/1000381/p/all/c11558/46290" },
  { key: "san.lixo", path: "/t/6892/n6/{N}/v/1000381/p/all/c67/2520" },
  { key: "eco.empresas", path: "/t/9509/n6/{N}/v/367/p/last%203" },
  { key: "eco.pessoal_ocupado", path: "/t/9509/n6/{N}/v/707/p/last%203" },
  { key: "eco.empregos", path: "/t/9509/n6/{N}/v/708/p/last%203" },
  { key: "eco.salario_medio", path: "/t/9509/n6/{N}/v/10143/p/last%203" },
]);

/** Transforma a resposta do SIDRA (1ª linha = cabeçalho) em [{cod, year, value}]. */
function parseSidra(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return [];
  const head = rows[0];
  const dimOf = (label) => Object.keys(head).find((k) => /^D\dC$/.test(k) && head[k] === label);
  const codKey = dimOf("Município (Código)");
  const yearKey = dimOf("Ano (Código)");
  if (!codKey || !yearKey) return [];
  const out = [];
  for (const r of rows.slice(1)) {
    const raw = String(r.V ?? "").trim();
    if (!/^-?\d+(\.\d+)?$/.test(raw)) continue; // "...", "-", "X"
    const cod = Number(r[codKey]);
    const year = Number(r[yearKey]);
    if (!Number.isInteger(cod) || !Number.isInteger(year)) continue;
    out.push({ cod, year, value: Number(raw) });
  }
  return out;
}

async function fetchJson(url, fetchImpl = fetch) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetchImpl(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(`SIDRA ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/**
 * Busca TODAS as séries para `scope` ("all" ou um código IBGE) e devolve as
 * observações prontas do catálogo — inclusive as participações setoriais do
 * valor adicionado, que só fazem sentido dentro da mesma tabela/ano.
 * @returns {Promise<{observations:{cod:number,key:string,year:number,value:number,source_ref:string}[], errors:string[]}>}
 */
async function fetchAll({ scope = "all", fetchImpl } = {}) {
  const observations = [];
  const errors = [];
  const raw = new Map(); // `${cod}|${year}` → {vab_total, ...}
  for (const s of SERIES) {
    const url = BASE + s.path.replace("{N}", String(scope));
    let rows;
    try {
      rows = parseSidra(await fetchJson(url, fetchImpl));
    } catch (e) {
      errors.push(`${s.key || s.raw}: ${e.message}`);
      continue;
    }
    for (const r of rows) {
      if (s.raw) {
        const k = `${r.cod}|${r.year}`;
        raw.set(k, { ...(raw.get(k) || {}), [s.raw]: r.value });
      } else {
        observations.push({ cod: r.cod, key: s.key, year: r.year, value: r.value * (s.scale || 1), source_ref: url });
      }
    }
  }
  const share = { vab_agro: "eco.vab_agro", vab_industria: "eco.vab_industria", vab_servicos: "eco.vab_servicos", vab_publico: "eco.vab_publico" };
  for (const [k, v] of raw) {
    if (!v.vab_total) continue;
    const [cod, year] = k.split("|").map(Number);
    for (const [part, key] of Object.entries(share)) {
      if (v[part] == null) continue;
      observations.push({
        cod, key, year,
        value: Math.round((v[part] / v.vab_total) * 10000) / 100,
        source_ref: `${BASE}/t/5938/n6/${scope}/v/498,513,517,6575,525`,
      });
    }
  }
  return { observations, errors };
}

module.exports = { SERIES, parseSidra, fetchAll };
