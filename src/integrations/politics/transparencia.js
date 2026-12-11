// src/integrations/politics/transparencia.js
// Adaptador do Portal da Transparência (CGU) — PRONTO E DESLIGADO até existir
// a chave gratuita (`chave-api-dados`, cadastro por e-mail em
// portaldatransparencia.gov.br/api-de-dados/cadastrar-email) na variável
// PORTAL_TRANSPARENCIA_API_KEY. Sem a chave: `{ status: "needs_key" }` e
// nenhum número.
//
// Contrato VERIFICADO no swagger oficial (api-docs v3, 2026-11-30):
//   GET /api-de-dados/novo-bolsa-familia-por-municipio?mesAno=AAAAMM&codigoIbge=&pagina=
//       → [{ dataReferencia, municipio, valor, quantidadeBeneficiados }]
//   GET /api-de-dados/emendas?ano=&pagina=
//       → [{ ano, nomeAutor, localidadeDoGasto, funcao, valorEmpenhado,
//            valorLiquidado, valorPago, ... }]   (valores em texto "1.234,56")
// A rota de emendas NÃO filtra por município: a importação é por ANO, inteira,
// e agrupa por `localidadeDoGasto` ("CIDADE - UF") casado com o IBGE pelo nome
// normalizado. Emenda "NACIONAL"/estadual sem município não é atribuída a
// nenhuma cidade (nunca presumir destino).

const BASE = "https://api.portaldatransparencia.gov.br/api-de-dados";
const TIMEOUT_MS = 30_000;

function apiKey() {
  return String(process.env.PORTAL_TRANSPARENCIA_API_KEY || "").trim() || null;
}

function status() {
  return apiKey() ? "active" : "needs_key";
}

/** "1.234.567,89" → 1234567.89; vazio/torto → null. */
function parseBrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s.replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

/** Nome sem acento, minúsculo, sem pontuação — o mesmo critério do fl_norm_city. */
function normCity(raw) {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "SÃO PAULO - SP" → { norm:"sao paulo", uf:"SP" }; o resto → null. */
function parseLocalidade(raw) {
  const m = /^(.+?)\s*-\s*([A-Z]{2})$/.exec(String(raw || "").trim());
  if (!m) return null;
  return { norm: normCity(m[1]), uf: m[2] };
}

/** Função da emenda → área do observatório (o resto vira "outras"). */
function areaOfFuncao(funcao) {
  const f = normCity(funcao);
  if (f.startsWith("saude")) return "saude";
  if (f.startsWith("educacao")) return "educacao";
  if (f.startsWith("saneamento")) return "saneamento";
  if (f.startsWith("urbanismo") || f.startsWith("transporte")) return "infraestrutura";
  if (f.startsWith("assistencia")) return "assistencia";
  if (f.startsWith("cultura") || f.startsWith("desporto")) return "cultura_esporte";
  if (f.startsWith("agricultura")) return "agricultura";
  return "outras";
}

// Limite do Portal: 90 consultas/min das 6h à 0h (300/min de madrugada). Uma
// fila única no processo espaça as chamadas (~85/min) e o 429 espera e tenta de
// novo — o lote de emendas tem ~450 páginas por ano.
const MIN_GAP_MS = 700;
const RETRY_429_MS = 20_000;
let nextSlot = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitTurn(gapMs) {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + gapMs;
  if (at > now) await sleep(at - now);
}

async function get(path, fetchImpl = fetch, { gapMs = MIN_GAP_MS, retryMs = RETRY_429_MS } = {}) {
  const key = apiKey();
  if (!key) return { status: "needs_key" };
  for (let attempt = 0; ; attempt++) {
    await waitTurn(gapMs);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const r = await fetchImpl(`${BASE}${path}`, {
        signal: ctrl.signal,
        headers: { Accept: "application/json", "chave-api-dados": key },
      });
      if (r.status === 429 && attempt < 3) {
        await sleep(retryMs);
        continue;
      }
      if (!r.ok) throw new Error(`Portal da Transparência ${r.status}`);
      return { status: "active", data: await r.json() };
    } finally {
      clearTimeout(t);
    }
  }
}

/**
 * Emendas PAGAS de um ano, agrupadas por município e área.
 * @param {(norm:string, uf:string)=>number|null} resolveIbge
 * @returns {Promise<{status:string, observations?:{cod:number,key:string,year:number,value:number,source_ref:string}[]}>}
 */
async function fetchAmendmentsYear(year, resolveIbge, { fetchImpl, maxPages = 2000, gapMs, retryMs } = {}) {
  if (!apiKey()) return { status: "needs_key" };
  const acc = new Map();
  for (let pagina = 1; pagina <= maxPages; pagina++) {
    const r = await get(`/emendas?ano=${year}&pagina=${pagina}`, fetchImpl, { gapMs, retryMs });
    const rows = Array.isArray(r.data) ? r.data : [];
    if (!rows.length) break;
    for (const e of rows) {
      const loc = parseLocalidade(e.localidadeDoGasto);
      if (!loc) continue;
      const cod = resolveIbge(loc.norm, loc.uf);
      const pago = parseBrl(e.valorPago);
      if (!cod || !pago) continue;
      const k = `${cod}|amend.area.${areaOfFuncao(e.funcao)}`;
      acc.set(k, (acc.get(k) || 0) + pago);
    }
  }
  const observations = [...acc].map(([k, value]) => {
    const [cod, key] = k.split("|");
    return { cod: Number(cod), key, year, value: Math.round(value * 100) / 100, source_ref: `${BASE}/emendas?ano=${year}` };
  });
  return { status: "active", observations };
}

/** Bolsa Família de um mês (AAAAMM) numa cidade. */
async function fetchBolsaFamilia(cod, mesAno, { fetchImpl, gapMs, retryMs } = {}) {
  const r = await get(`/novo-bolsa-familia-por-municipio?mesAno=${mesAno}&codigoIbge=${cod}&pagina=1`, fetchImpl, { gapMs, retryMs });
  if (r.status !== "active") return r;
  const row = Array.isArray(r.data) ? r.data[0] : null;
  if (!row) return { status: "active", value: null };
  return { status: "active", familias: Number(row.quantidadeBeneficiados) || null, valor: Number(row.valor) || null };
}

module.exports = { status, parseBrl, parseLocalidade, normCity, areaOfFuncao, fetchAmendmentsYear, fetchBolsaFamilia };
