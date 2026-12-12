// src/integrations/politics/caged.js
// Novo CAGED (MTE/PDET) — admissões e desligamentos por município, ano fechado.
// Sem API e sem tabela municipal publicada: microdados mensais (7z, CSV ";")
//   ftp://ftp.mtps.gov.br/pdet/microdados/NOVO CAGED/<AAAA>/<AAAAMM>/CAGED{MOV,FOR,EXC}<AAAAMM>.7z
// Mesma conta do MTE: por COMPETÊNCIA da movimentação, MOV (no prazo) + FOR
// (declarado fora do prazo) − EXC (excluído depois). saldomovimentacao 1 =
// admissão, −1 = desligamento. Município vem com 6 dígitos (sem verificador).
// Cidade sem nenhuma movimentação no ano tem 0 (é dado).

const FTP_DIR = "ftp://ftp.mtps.gov.br/pdet/microdados/NOVO CAGED/";

const norm = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/**
 * Soma as linhas de UM arquivo (MOV, FOR ou EXC) no acumulador.
 * @param {Iterable<string>} lines  1ª linha = cabeçalho
 * @param {"MOV"|"FOR"|"EXC"} kind
 * @param {number} year  ano de competência que entra na conta
 * @param {Map<string,{adm:number,desl:number}>} acc  cod6 → contagens
 */
function addFile(lines, kind, year, acc = new Map()) {
  const push = counter(kind, year, acc);
  for (const line of lines) push(line);
  return acc;
}

/** Mesma conta, uma linha por vez (os arquivos MOV têm milhões de linhas). */
function counter(kind, year, acc) {
  let cComp = -1, cMun = -1, cSaldo = -1;
  const sign = kind === "EXC" ? -1 : 1;
  const prefix = String(year);
  let head = true;
  return (line) => {
    if (!line) return;
    const f = line.split(";");
    if (head) {
      const h = f.map(norm);
      cComp = h.indexOf("competenciamov");
      cMun = h.indexOf("municipio");
      cSaldo = h.indexOf("saldomovimentacao");
      if (cComp < 0 || cMun < 0 || cSaldo < 0) throw new Error(`CAGED ${kind}: cabeçalho sem competênciamov/município/saldomovimentação`);
      head = false;
      return;
    }
    if (!String(f[cComp]).startsWith(prefix)) return;
    const cod = String(f[cMun]).trim();
    if (!/^\d{6}$/.test(cod)) return;
    const s = Number(f[cSaldo]);
    const a = acc.get(cod) || { adm: 0, desl: 0 };
    if (s === 1) a.adm += sign;
    else if (s === -1) a.desl += sign;
    else return;
    acc.set(cod, a);
  };
}

/** Observações para TODAS as cidades (sem movimentação = 0). */
function toObservations(year, acc, allCods) {
  const ref = `${FTP_DIR}${year}/ (CAGEDMOV/FOR/EXC por competência ${year})`;
  const out = [];
  for (const cod of allCods) {
    const a = acc.get(String(cod).slice(0, 6)) || { adm: 0, desl: 0 };
    out.push({ cod, key: "eco.admissoes", year, value: Math.max(a.adm, 0), source_ref: ref });
    out.push({ cod, key: "eco.demissoes", year, value: Math.max(a.desl, 0), source_ref: ref });
  }
  return out;
}

module.exports = { FTP_DIR, addFile, counter, toObservations };
