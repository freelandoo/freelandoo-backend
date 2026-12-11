// src/integrations/politics/xlsx.js
// Leitor MÍNIMO de .xlsx (zip + XML) em Node puro, para as planilhas oficiais
// (INEP, SINISA…). Lê a 1ª planilha como linhas de valores; número vira Number,
// texto vira string, célula vazia vira null. Sem estilos, datas nem fórmulas
// (as planilhas de dado aberto trazem o valor pronto).

const zlib = require("zlib");

/** Entradas do zip pelo diretório central: Map nome → Buffer descomprimido (só as pedidas). */
function unzip(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("xlsx: zip sem diretório central");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("xlsx: diretório central inválido");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commLen;
    if (!wanted(name)) continue;
    const lNameLen = buf.readUInt16LE(local + 26);
    const lExtraLen = buf.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + csize);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8) out.set(name, zlib.inflateRawSync(data));
    else throw new Error(`xlsx: compressão ${method} não suportada`);
  }
  return out;
}

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) =>
  s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e]
  );

/** Coluna "AB" → índice 27. */
function colIndex(ref) {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

/** Linhas da 1ª planilha: array de arrays. */
function readXlsx(buf) {
  const files = unzip(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet1\.xml$/.test(n));
  const shared = [];
  const ss = files.get("xl/sharedStrings.xml");
  if (ss) {
    const xml = ss.toString("utf8");
    for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      let t = "";
      for (const tm of m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) t += tm[1];
      shared.push(decode(t));
    }
  }
  const sheet = files.get("xl/worksheets/sheet1.xml");
  if (!sheet) throw new Error("xlsx: sheet1 ausente");
  const xml = sheet.toString("utf8");
  const rows = [];
  for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const row = [];
    const body = rm[1] || "";
    for (const cm of body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1];
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs);
      const idx = ref ? colIndex(ref[1]) : row.length;
      const type = (/\bt="(\w+)"/.exec(attrs) || [])[1];
      const inner = cm[2] || "";
      let v = null;
      if (type === "inlineStr") {
        const t = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/.exec(inner);
        v = t ? decode(t[1]) : null;
      } else {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
        if (vm) {
          if (type === "s") v = shared[Number(vm[1])] ?? null;
          else if (type === "str" || type === "e") v = decode(vm[1]);
          else if (type === "b") v = vm[1] === "1";
          else v = Number(vm[1]);
        }
      }
      while (row.length < idx) row.push(null);
      row[idx] = v;
    }
    rows.push(row);
  }
  return rows;
}

module.exports = { readXlsx, unzip, colIndex };
