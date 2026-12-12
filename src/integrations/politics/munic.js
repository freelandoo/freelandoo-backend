// src/integrations/politics/munic.js
// IBGE — MUNIC (Pesquisa de Informações Básicas Municipais), aba "Recursos
// humanos". Sem API: planilha da edição em
//   ftp://ftp.ibge.gov.br/Perfil_Municipios/<ano>/Base_de_Dados/Base_MUNIC_<ano>_<data>.xlsx
// A DCA não separa o gasto com gabinetes e assessorias; o que existe em base
// nacional é a CONTAGEM de pessoal da administração direta "somente
// comissionados" (MREH013: cargo de livre nomeação sem vínculo efetivo).
// "-" ou célula vazia (prefeitura não respondeu) = sem dado.

const FTP_DIR = (year) => `ftp://ftp.ibge.gov.br/Perfil_Municipios/${year}/Base_de_Dados/`;
const SHEET = "Recursos humanos";

function parseComissionados(rows, year) {
  const h = rows[0] || [];
  const cCod = h.indexOf("CodMun");
  const cCom = h.indexOf("MREH013");
  if (cCod < 0 || cCom < 0) throw new Error("MUNIC: colunas CodMun/MREH013 ausentes na aba Recursos humanos");
  const out = [];
  for (const r of rows.slice(1)) {
    const cod = r?.[cCod];
    const v = r?.[cCom];
    if (!Number.isInteger(cod) || typeof v !== "number" || !Number.isFinite(v) || v < 0) continue;
    out.push({ cod, key: "spend.gabinetes", year, value: v, source_ref: FTP_DIR(year) });
  }
  return out;
}

module.exports = { FTP_DIR, SHEET, parseComissionados };
