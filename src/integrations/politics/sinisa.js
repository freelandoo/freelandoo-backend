// src/integrations/politics/sinisa.js
// SINISA (Ministério das Cidades, sucessor do SNIS) — módulo Esgotamento
// Sanitário, planilha "Indicadores — Base Municipal". Sem API: zip anual em
//   https://www.gov.br/cidades/pt-br/acesso-a-informacao/acoes-e-programas/saneamento/sinisa/resultados-sinisa/SINISA_ESGOTO_Planilhas_<ano>.zip
// Indicador usado: IES2003, esgoto tratado referido à água consumida (o antigo
// IN046 do SNIS, o "índice de esgoto tratado"). Município fora da planilha
// (sem prestador que respondeu) fica sem dado; "Não calculado" também.

const ZIP_URL = (year) =>
  `https://www.gov.br/cidades/pt-br/acesso-a-informacao/acoes-e-programas/saneamento/sinisa/resultados-sinisa/SINISA_ESGOTO_Planilhas_${year}.zip`;

function parseTratamento(rows) {
  let year = null;
  for (const r of rows.slice(0, 12)) {
    for (const c of r || []) {
      const m = /Ano de refer[eê]ncia\s+(\d{4})/i.exec(String(c ?? ""));
      if (m) year = Number(m[1]);
    }
  }
  if (!year) throw new Error("SINISA: 'Ano de referência' não encontrado");
  const hi = rows.findIndex((r) => Array.isArray(r) && r.includes("cod_IBGE") && r.includes("IES2003"));
  if (hi < 0) throw new Error("SINISA: cabeçalho cod_IBGE/IES2003 não encontrado");
  const cCod = rows[hi].indexOf("cod_IBGE");
  const cVal = rows[hi].indexOf("IES2003");
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const cod = r?.[cCod];
    const v = r?.[cVal];
    if (!Number.isInteger(cod) || typeof v !== "number" || !Number.isFinite(v)) continue;
    out.push({ cod, key: "san.tratamento", year, value: Math.round(Math.min(v, 100) * 100) / 100, source_ref: ZIP_URL(year) });
  }
  return out;
}

module.exports = { parseTratamento, ZIP_URL };
