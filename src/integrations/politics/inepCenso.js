// src/integrations/politics/inepCenso.js
// INEP — Censo Escolar, microdados da Educação Básica (uma linha por escola).
// Sem API: zip anual em
//   https://download.inep.gov.br/dados_abertos/microdados_censo_escolar_<ano>.zip
// (arquivo dados/microdados_ed_basica_<ano>.csv, separado por ";", Latin-1).
// Por município da escola:
//   edu.creche_matriculas  = QT_MAT_INF_CRE de todas as redes (pública e privada)
//   edu.matriculas_municipais = QT_MAT_BAS da rede municipal (TP_DEPENDENCIA 3)
//     + escolas privadas em parceria com a prefeitura (TP_PODER_PUBLICO_PARCERIA
//     1 municipal ou 3 municipal e estadual): é a creche conveniada que a
//     prefeitura paga, e o gasto dela está na função 12 do município.
// Cidade sem nenhuma escola com o campo preenchido fica sem dado; cidade com
// escola e zero matrícula tem 0 (é dado).

const ZIP_URL = (year) => `https://download.inep.gov.br/dados_abertos/microdados_censo_escolar_${year}.zip`;
const MUNICIPAL = "3";
const PRIVADA = "4";
const PARCERIA_PREFEITURA = new Set(["1", "3"]);

/** Recebe as linhas do CSV (a 1ª é o cabeçalho) e soma por município (código de 7 dígitos). */
function aggregateSchools(lines) {
  let col = null;
  let year = null;
  const acc = new Map(); // cod → { creche, municipal }
  for (const line of lines) {
    if (!line) continue;
    const f = line.split(";");
    if (!col) {
      col = Object.fromEntries(["NU_ANO_CENSO", "CO_MUNICIPIO", "TP_DEPENDENCIA", "TP_PODER_PUBLICO_PARCERIA", "QT_MAT_INF_CRE", "QT_MAT_BAS"].map((n) => [n, f.indexOf(n)]));
      if (Object.values(col).some((i) => i < 0)) throw new Error("Censo Escolar: cabeçalho sem as colunas esperadas");
      continue;
    }
    const cod = Number(f[col.CO_MUNICIPIO]);
    if (!Number.isInteger(cod) || cod < 1000000) continue;
    year = year || Number(f[col.NU_ANO_CENSO]) || null;
    const cre = f[col.QT_MAT_INF_CRE];
    const bas = f[col.QT_MAT_BAS];
    const a = acc.get(cod) || { creche: null, municipal: null };
    if (cre !== "" && cre != null) a.creche = (a.creche || 0) + Number(cre);
    const dep = f[col.TP_DEPENDENCIA];
    const daPrefeitura = dep === MUNICIPAL || (dep === PRIVADA && PARCERIA_PREFEITURA.has(f[col.TP_PODER_PUBLICO_PARCERIA]));
    if (daPrefeitura && bas !== "" && bas != null) a.municipal = (a.municipal || 0) + Number(bas);
    acc.set(cod, a);
  }
  if (!year) throw new Error("Censo Escolar: ano do censo não encontrado");
  return { year, byCity: acc };
}

function toObservations({ year, byCity }) {
  const ref = ZIP_URL(year);
  const out = [];
  for (const [cod, a] of byCity) {
    if (a.creche != null) out.push({ cod, key: "edu.creche_matriculas", year, value: a.creche, source_ref: ref });
    if (a.municipal != null) out.push({ cod, key: "edu.matriculas_municipais", year, value: a.municipal, source_ref: ref });
  }
  return out;
}

/**
 * População de 0 a 3 anos do Censo 2022 (SIDRA 9514: menos de 1 ano, 1, 2 e 3
 * anos, ambos os sexos), somada por município. Denominador da cobertura de creche.
 */
const POP03_URL =
  "https://apisidra.ibge.gov.br/values/t/9514/n6/all/v/93/p/2022/c2/6794/c287/6557,6558,6559,6560/c286/113635";

function parsePop03(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return [];
  const head = rows[0];
  const codKey = Object.keys(head).find((k) => /^D\dC$/.test(k) && head[k] === "Município (Código)");
  if (!codKey) return [];
  const sum = new Map();
  for (const r of rows.slice(1)) {
    const raw = String(r.V ?? "").trim();
    if (!/^\d+$/.test(raw)) continue;
    const cod = Number(r[codKey]);
    sum.set(cod, (sum.get(cod) || 0) + Number(raw));
  }
  return [...sum].map(([cod, value]) => ({ cod, key: "edu.pop_0a3", year: 2022, value, source_ref: POP03_URL }));
}

module.exports = { ZIP_URL, POP03_URL, aggregateSchools, toObservations, parsePop03 };
