// src/integrations/politics/inep.js
// INEP: IDEB (divulgação por município) e taxa de abandono (Taxas de
// Rendimento Escolar por município). Planilhas oficiais, sem API:
//   https://download.inep.gov.br/ideb/resultados/divulgacao_anos_{iniciais,finais}_municipios_<ano>.zip
//   https://download.inep.gov.br/informacoes_estatisticas/indicadores_educacionais/<ano>/tx_rend_municipios_<ano>.zip
// Rede usada: PÚBLICA (municipal + estadual + federal da cidade) — compara
// cidades com redes divididas de jeito diferente entre prefeitura e estado.
// Célula "-", "ND" ou vazia = sem dado (nunca zero).

const IDEB_URL = (year, fase) => `https://download.inep.gov.br/ideb/resultados/divulgacao_anos_${fase}_municipios_${year}.zip`;
const REND_URL = (year) =>
  `https://download.inep.gov.br/informacoes_estatisticas/indicadores_educacionais/${year}/tx_rend_municipios_${year}.zip`;

const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const headerRow = (rows, col) => rows.findIndex((r) => Array.isArray(r) && r.includes(col));

/**
 * IDEB observado mais recente da rede pública.
 * @param {"ai"|"af"} fase  anos iniciais / finais
 */
function parseIdeb(rows, fase) {
  const hi = headerRow(rows, "CO_MUNICIPIO");
  if (hi < 0) throw new Error("IDEB: cabeçalho CO_MUNICIPIO não encontrado");
  const h = rows[hi];
  const obsCols = h.map((c, j) => [/^VL_OBSERVADO_(\d{4})$/.exec(String(c)), j]).filter(([m]) => m);
  if (!obsCols.length) throw new Error("IDEB: coluna VL_OBSERVADO_<ano> não encontrada");
  const [m, col] = obsCols.sort((a, b) => Number(b[0][1]) - Number(a[0][1]))[0];
  const year = Number(m[1]);
  const cCod = h.indexOf("CO_MUNICIPIO");
  const cRede = h.indexOf("REDE");
  const key = fase === "ai" ? "edu.ideb_ai" : "edu.ideb_af";
  const ref = IDEB_URL(year, fase === "ai" ? "iniciais" : "finais");
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const cod = num(r?.[cCod]);
    if (!cod || norm(r[cRede]) !== "publica") continue;
    const v = num(r[col]);
    if (v == null) continue;
    out.push({ cod, key, year, value: v, source_ref: ref });
  }
  return out;
}

/** Taxa de abandono do ensino fundamental, rede pública, localização total. */
function parseAbandono(rows) {
  const hi = headerRow(rows, "NU_ANO_CENSO");
  if (hi < 0) throw new Error("Rendimento: cabeçalho NU_ANO_CENSO não encontrado");
  const h = rows[hi];
  const c = (name) => {
    const j = h.indexOf(name);
    if (j < 0) throw new Error(`Rendimento: coluna ${name} não encontrada`);
    return j;
  };
  const cYear = c("NU_ANO_CENSO");
  const cCod = c("CO_MUNICIPIO");
  const cCat = c("NO_CATEGORIA");
  const cDep = c("NO_DEPENDENCIA");
  const cAba = c("3_CAT_FUN");
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const cod = num(r?.[cCod]);
    const year = num(r?.[cYear]);
    if (!cod || !year || norm(r[cCat]) !== "total" || norm(r[cDep]) !== "publica") continue;
    const v = num(r[cAba]);
    if (v == null) continue;
    out.push({ cod, key: "edu.evasao", year, value: v, source_ref: REND_URL(year) });
  }
  return out;
}

module.exports = { parseIdeb, parseAbandono, IDEB_URL, REND_URL };
