// src/integrations/politics/aps.js
// Cobertura da Atenção Primária (Ministério da Saúde, e-Gestor/relatórios APS):
// a mesma API pública que alimenta https://relatorioaps.saude.gov.br
// ("Cobertura APS" — cobertura potencial pelas equipes eSF/eAP cadastradas e
// a população do DOU). Sem chave. Uma competência mensal, todos os municípios
// numa resposta (~3 MB). O código do município vem com 6 dígitos.

const API = "https://relatorioaps-prd.saude.gov.br/cobertura/aps";
const PAGE = "https://relatorioaps.saude.gov.br/cobertura/aps";
const TIMEOUT_MS = 90000;

const compOf = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;

/**
 * A competência mais recente publicada: tenta do mês passado para trás (o
 * Ministério publica com 1–3 meses de atraso; resposta vazia = ainda não saiu).
 */
async function fetchLatest({ fetchImpl = fetch, now = new Date(), maxBack = 6 } = {}) {
  for (let back = 1; back <= maxBack; back++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    const comp = compOf(d);
    const url = `${API}?unidadeGeografica=MUNICIPIO&nuCompInicio=${comp}&nuCompFim=${comp}`;
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw new Error(`APS ${comp}: HTTP ${r.status}`);
    const rows = await r.json();
    if (Array.isArray(rows) && rows.length) return { comp, rows };
  }
  return { comp: null, rows: [] };
}

/** Observações de cobertura (%) por cidade; sem número = sem dado. */
function toObservations(comp, rows, allCods) {
  const by6 = new Map(allCods.map((c) => [String(c).slice(0, 6), c]));
  const year = Number(String(comp).slice(0, 4));
  const ref = `${PAGE} (competência ${String(comp).slice(4)}/${year})`;
  const out = [];
  for (const r of rows || []) {
    const cod = by6.get(String(r?.coMunicipioIbge || "").trim());
    const v = Number(r?.qtCobertura);
    if (!cod || r?.qtCobertura == null || !Number.isFinite(v)) continue;
    out.push({ cod, key: "sau.atencao_basica", year, value: Math.round(v * 100) / 100, source_ref: ref });
  }
  return out;
}

module.exports = { API, fetchLatest, toObservations, compOf };
