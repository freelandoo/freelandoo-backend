// src/utils/simplePdf.js
// PDF de uma página só com texto (Helvetica, WinAnsi), sem dependência.
//
// Existe para o comprovante simplificado da NFS-e (Projeto B, B12): o DANFSe oficial do Emissor Nacional só sai
// com o certificado da empresa (mTLS), então o tomador baixa o XML guardado e este resumo. Acentos do português e
// do espanhol cabem no WinAnsi; o que não couber vira "?".

function toWinAnsi(str) {
  const out = [];
  for (const ch of String(str == null ? "" : str)) {
    const c = ch.codePointAt(0);
    if (c === 0x20ac) out.push(0x80);
    else if (c === 0x2013 || c === 0x2014) out.push(0x2d);
    else if (c >= 0x20 && c <= 0xff && !(c >= 0x7f && c < 0xa0)) out.push(c);
    else out.push(0x3f);
  }
  return Buffer.from(out);
}

function pdfString(str) {
  const b = toWinAnsi(str);
  let s = "";
  for (const byte of b) {
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) s += "\\" + String.fromCharCode(byte);
    else if (byte < 0x20 || byte > 0x7e) s += "\\" + byte.toString(8).padStart(3, "0");
    else s += String.fromCharCode(byte);
  }
  return `(${s})`;
}

/** Quebra uma linha longa em pedaços de até `max` caracteres (por palavra; palavra maior que max é cortada). */
function wrap(line, max) {
  const words = String(line).split(/\s+/);
  const out = [];
  let cur = "";
  for (let w of words) {
    while (w.length > max) {
      if (cur) { out.push(cur); cur = ""; }
      out.push(w.slice(0, max));
      w = w.slice(max);
    }
    if (!cur) cur = w;
    else if ((cur + " " + w).length <= max) cur += " " + w;
    else { out.push(cur); cur = w; }
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

/**
 * @param {Array<{text: string, size?: number, bold?: boolean, gap?: number}>} items  linhas, de cima para baixo
 * @returns {Buffer}
 */
function buildTextPdf(items) {
  const W = 595;
  const H = 842;
  const left = 50;
  let y = H - 60;
  const ops = [];
  for (const it of items) {
    const size = it.size || 11;
    const max = Math.floor(((W - 2 * left) / (size * 0.5)));
    y -= it.gap || 0;
    for (const piece of wrap(it.text, max)) {
      if (y < 50) break;
      ops.push(`BT /${it.bold ? "F2" : "F1"} ${size} Tf ${left} ${y} Td ${pdfString(piece)} Tj ET`);
      y -= size + 5;
    }
  }
  const content = Buffer.from(ops.join("\n"), "latin1");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    null, // conteúdo
  ];
  const chunks = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let offset = chunks[0].length;
  const xref = [];
  objs.forEach((o, i) => {
    let body;
    if (o === null) {
      body = Buffer.concat([
        Buffer.from(`${i + 1} 0 obj\n<< /Length ${content.length} >>\nstream\n`, "latin1"),
        content,
        Buffer.from("\nendstream\nendobj\n", "latin1"),
      ]);
    } else {
      body = Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, "latin1");
    }
    xref.push(offset);
    offset += body.length;
    chunks.push(body);
  });
  const xrefStart = offset;
  let tail = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of xref) tail += `${String(off).padStart(10, "0")} 00000 n \n`;
  tail += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(tail, "latin1"));
  return Buffer.concat(chunks);
}

module.exports = { buildTextPdf, toWinAnsi };
