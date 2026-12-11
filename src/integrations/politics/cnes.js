// src/integrations/politics/cnes.js
// CNES (Cadastro Nacional de Estabelecimentos de Saúde) — leitos por município
// do ESTABELECIMENTO, uma competência mensal. Arquivos por UF:
//   ftp://ftp.datasus.gov.br/dissemin/publicos/CNES/200508_/Dados/LT/LT<UF><AAMM>.dbc
// Conta só leitos de INTERNAÇÃO (cirúrgico 1, clínico 2, obstétrico 4,
// pediátrico 5, outras especialidades 6), existentes (SUS + não SUS), como o
// indicador "leitos de internação por mil habitantes" do Ministério. Ficam de
// fora os complementares (3: UTI, intermediários) e o hospital-dia (7).

const { readDbc } = require("./dbc");

const LT_URL = (uf, aamm) => `ftp://ftp.datasus.gov.br/dissemin/publicos/CNES/200508_/Dados/LT/LT${uf}${aamm}.dbc`;
const INTERNACAO = new Set(["1", "2", "4", "5", "6"]);

/** Soma num Map cod6 → leitos (acumula entre UFs). */
function aggregateBeds(buf, acc = new Map()) {
  readDbc(buf, ["CODUFMUN", "TP_LEITO", "QT_EXIST"], (get) => {
    if (!INTERNACAO.has(String(get("TP_LEITO")).trim())) return;
    const n = Number(get("QT_EXIST"));
    if (!Number.isFinite(n) || n <= 0) return;
    const cod = String(get("CODUFMUN")).trim();
    acc.set(cod, (acc.get(cod) || 0) + n);
  });
  return acc;
}

/** Observações para TODAS as cidades: sem leito cadastrado = 0 (é dado). */
function toObservations(year, aamm, beds, allCods) {
  return allCods.map((cod) => ({
    cod,
    key: "sau.leitos_n",
    year,
    value: beds.get(String(cod).slice(0, 6)) || 0,
    source_ref: `ftp://ftp.datasus.gov.br/dissemin/publicos/CNES/200508_/Dados/LT/ (LT<UF>${aamm}.dbc)`,
  }));
}

module.exports = { LT_URL, aggregateBeds, toObservations, INTERNACAO };
