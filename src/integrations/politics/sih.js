// src/integrations/politics/sih.js
// SIH/SUS (AIH reduzida) — internações pagas pelo SUS, por município de
// RESIDÊNCIA do paciente. Arquivos mensais por UF (mês de processamento):
//   ftp://ftp.datasus.gov.br/dissemin/publicos/SIHSUS/200801_/Dados/RD<UF><AAMM>.dbc
// Conta só AIH normal (IDENT 1; a 5 é continuação de longa permanência).
//
// sau.icsap_n / sau.internacoes_sus_n → sau.internacoes_evitaveis (%):
//   internações por condições sensíveis à atenção primária (lista brasileira,
//   Portaria SAS/MS 221/2008) ÷ todas as internações, sem os partos (O80–O84).
// san.drsai_n → san.internacoes (por 100 mil hab., no crossDerive):
//   doenças relacionadas ao saneamento ambiental inadequado (classificação
//   DRSAI de Costa et al./Funasa, a mesma do Atlas de Saneamento do IBGE).

const { readDbc } = require("./dbc");

const RD_URL = (uf, aamm) => `ftp://ftp.datasus.gov.br/dissemin/publicos/SIHSUS/200801_/Dados/RD${uf}${aamm}.dbc`;

/**
 * Faixas de CID-10 → teste por prefixo. "A15-A16" cobre as categorias
 * inteiras; "J15.3" (escrito J153) casa só a subcategoria.
 */
function matcher(spec) {
  const parts = spec.split(/\s*,\s*/).filter(Boolean);
  const tests = parts.map((p) => {
    const [a, b] = p.replace(/\./g, "").split("-");
    if (!b) return (c) => c.startsWith(a);
    const len = a.length;
    return (c) => {
      const k = c.slice(0, len);
      return k >= a && k <= b;
    };
  });
  return (cid) => tests.some((t) => t(cid));
}

// Portaria SAS/MS nº 221, de 17/04/2008 (19 grupos).
const ICSAP = matcher(
  [
    // 1 preveníveis por imunização e condições sensíveis
    "A37, A36, A33-A35, B26, B06, B05, A95, B16, G00.0, A17.0, A19, A15-A16, A17.1-A17.9, A18, I00-I02, A51-A53, B50-B54, B77",
    "E86, A00-A09", // 2 gastroenterites infecciosas e complicações
    "D50", // 3 anemia
    "E40-E46, E50-E64", // 4 deficiências nutricionais
    "H66, J00-J03, J06, J31", // 5 ouvido, nariz e garganta
    "J13-J14, J15.3-J15.4, J15.8-J15.9, J18.1", // 6 pneumonias bacterianas
    "J45-J46", // 7 asma
    "J20-J21, J40-J44, J47", // 8 doenças pulmonares
    "I10-I11", // 9 hipertensão
    "I20", // 10 angina
    "I50, J81", // 11 insuficiência cardíaca
    "I63-I67, I69, G45-G46", // 12 cerebrovasculares
    "E10-E14", // 13 diabetes
    "G40-G41", // 14 epilepsias
    "N10-N12, N30, N34, N39.0", // 15 infecção no rim e trato urinário
    "A46, L01-L04, L08", // 16 pele e subcutâneo
    "N70-N73, N75-N76", // 17 inflamatória dos órgãos pélvicos femininos
    "K25-K28, K92.0-K92.2", // 18 úlcera gastrointestinal
    "O23, A50, P35.0", // 19 pré-natal e parto
  ].join(", ")
);

// DRSAI (Costa et al., Funasa 2010): feco-oral, inseto vetor, contato com a
// água, higiene, geo-helmintos e teníases.
const DRSAI = matcher(
  [
    "A00-A09, B15", // feco-oral (diarreias, febres entéricas, hepatite A)
    "A90-A91, A97, A95, B55, B74, B50-B54, B57", // inseto vetor
    "B65, A27", // contato com a água (esquistossomose, leptospirose)
    "A71, H10, B35-B36", // higiene (tracoma, conjuntivite, micoses superficiais)
    "B68-B69, B71, B76-B83", // geo-helmintos e teníases
  ].join(", ")
);

const PARTO = matcher("O80-O84");

/** Soma um RD no acumulador: cod6 → { total, icsap, drsai }. */
function aggregate(buf, acc = new Map()) {
  readDbc(buf, ["IDENT", "MUNIC_RES", "DIAG_PRINC"], (get) => {
    if (String(get("IDENT")).trim() !== "1") return;
    const cod = String(get("MUNIC_RES")).trim();
    if (!/^\d{6}$/.test(cod)) return;
    const cid = String(get("DIAG_PRINC")).trim().toUpperCase();
    const a = acc.get(cod) || { total: 0, icsap: 0, drsai: 0 };
    if (!PARTO(cid)) a.total += 1;
    if (ICSAP(cid)) a.icsap += 1;
    if (DRSAI(cid)) a.drsai += 1;
    acc.set(cod, a);
  });
  return acc;
}

/** Observações para TODAS as cidades: sem internação = 0 (é dado); % só com denominador. */
function toObservations(year, acc, allCods) {
  const ref = `ftp://ftp.datasus.gov.br/dissemin/publicos/SIHSUS/200801_/Dados/ (RD<UF>${String(year).slice(2)}MM.dbc)`;
  const out = [];
  for (const cod of allCods) {
    const a = acc.get(String(cod).slice(0, 6)) || { total: 0, icsap: 0, drsai: 0 };
    out.push({ cod, key: "sau.internacoes_sus_n", year, value: a.total, source_ref: ref });
    out.push({ cod, key: "sau.icsap_n", year, value: a.icsap, source_ref: ref });
    out.push({ cod, key: "san.drsai_n", year, value: a.drsai, source_ref: ref });
    if (a.total > 0) {
      out.push({ cod, key: "sau.internacoes_evitaveis", year, value: Math.round((a.icsap / a.total) * 10000) / 100, source_ref: ref });
    }
  }
  return out;
}

module.exports = { RD_URL, ICSAP, DRSAI, PARTO, matcher, aggregate, toObservations };
