// src/integrations/politics/datasus.js
// SIM (óbitos) e SINASC (nascidos vivos) do DATASUS → contagens por município
// de RESIDÊNCIA e ano. As taxas saem no cálculo (politicsStatus.crossDerive),
// nunca aqui.
//
// Arquivos oficiais FECHADOS (o preliminar fica de fora):
//   ftp://ftp.datasus.gov.br/dissemin/publicos/SIM/CID10/DORES/DOBRAAAA.dbc
//   ftp://ftp.datasus.gov.br/dissemin/publicos/SINASC/1996_/Dados/DNRES/DNBRAAAA.dbc
// O DATASUS usa o código IBGE de 6 dígitos (sem o verificador): casa com os 6
// primeiros do código de 7 em tb_ibge_municipio. Código que não casa (ignorado,
// "xx0000") é descartado — nunca presumir a cidade.

const { readDbc } = require("./dbc");

const FTP = "ftp://ftp.datasus.gov.br/dissemin/publicos";
const simUrl = (year) => `${FTP}/SIM/CID10/DORES/DOBR${year}.dbc`;
const sinascUrl = (year) => `${FTP}/SINASC/1996_/Dados/DNRES/DNBR${year}.dbc`;

/**
 * IDADE do SIM: 3 dígitos, o 1º é a unidade (0 minutos, 1 horas, 2 dias,
 * 3 meses, 4 anos, 5 anos acima de 100). Menor de 1 ano = unidade 0–3, ou
 * "400" (zero anos).
 */
function isInfant(idade) {
  const s = String(idade || "").trim();
  if (!/^\d{3}$/.test(s)) return false;
  return s[0] <= "3" || s === "400";
}

/**
 * Homicídio pela definição do Atlas da Violência (Ipea/FBSP): causa básica
 * CID-10 X85–Y09 (agressões) + Y35–Y36 (intervenções legais).
 */
function isHomicide(cid) {
  const m = /^([XY])(\d{2})/.exec(String(cid || "").trim().toUpperCase());
  if (!m) return false;
  const n = Number(m[2]);
  if (m[1] === "X") return n >= 85;
  return n <= 9 || n === 35 || n === 36;
}

/** Óbitos de um ano: Map cod6 → { infant, homic }. */
function aggregateDeaths(buf) {
  const acc = new Map();
  const info = readDbc(buf, ["CODMUNRES", "IDADE", "CAUSABAS"], (get) => {
    const inf = isInfant(get("IDADE"));
    const hom = isHomicide(get("CAUSABAS"));
    if (!inf && !hom) return;
    const cod = get("CODMUNRES");
    let a = acc.get(cod);
    if (!a) acc.set(cod, (a = { infant: 0, homic: 0 }));
    if (inf) a.infant++;
    if (hom) a.homic++;
  });
  return { byCity: acc, records: info.read };
}

/** Nascidos vivos de um ano: Map cod6 → n. */
function aggregateBirths(buf) {
  const acc = new Map();
  const info = readDbc(buf, ["CODMUNRES"], (get) => {
    const cod = get("CODMUNRES");
    acc.set(cod, (acc.get(cod) || 0) + 1);
  });
  return { byCity: acc, records: info.read };
}

/**
 * Observações de um ano para TODAS as cidades (zero é dado: cidade sem
 * homicídio no ano tem 0, não "sem dado").
 * @param {number[]} allCods  códigos IBGE de 7 dígitos
 */
function toObservations(year, deaths, births, allCods) {
  const out = [];
  const refSim = simUrl(year);
  const refDn = sinascUrl(year);
  for (const cod of allCods) {
    const c6 = String(cod).slice(0, 6);
    const d = deaths.get(c6) || { infant: 0, homic: 0 };
    out.push({ cod, key: "seg.homicidios_n", year, value: d.homic, source_ref: refSim });
    out.push({ cod, key: "sau.obitos_infantis", year, value: d.infant, source_ref: refSim });
    out.push({ cod, key: "sau.nascidos_vivos", year, value: births.get(c6) || 0, source_ref: refDn });
  }
  return out;
}

module.exports = { simUrl, sinascUrl, isInfant, isHomicide, aggregateDeaths, aggregateBirths, toObservations };
