// src/integrations/politics/dbc.js
// Leitor dos arquivos .dbc do DATASUS (SIM, SINASC, SIH...) sem dependência.
//
// .dbc = cabeçalho DBF normal + 4 bytes de CRC + registros comprimidos no
// "implode" da PKWare (DCL). O descompressor abaixo segue o blast.c de Mark
// Adler (domínio público), só no modo que o DATASUS usa: literais não
// codificados (lit = 0). Modo codificado = erro (nunca chutar).
//
// Os registros saem em fluxo (callback por registro), com janela de 4 KB:
// arquivo nacional de 600 MB descomprimido nunca fica inteiro na memória.

const MAXBITS = 13;
// Comprimentos de código compactados (blast.c): byte = (repetições-1)<<4 | comprimento.
const LENLEN = [2, 35, 36, 53, 38, 23];
const DISTLEN = [2, 20, 53, 230, 247, 151, 248];
const BASE = [3, 2, 4, 5, 6, 7, 8, 9, 10, 12, 16, 24, 40, 72, 136, 264];
const EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8];

function construct(rep) {
  const length = [];
  for (const b of rep) {
    const len = b & 15;
    for (let left = (b >> 4) + 1; left > 0; left--) length.push(len);
  }
  const count = new Array(MAXBITS + 1).fill(0);
  for (const l of length) count[l]++;
  const offs = new Array(MAXBITS + 1).fill(0);
  for (let len = 1; len < MAXBITS; len++) offs[len + 1] = offs[len] + count[len];
  const symbol = new Array(length.length).fill(0);
  length.forEach((l, s) => {
    if (l !== 0) symbol[offs[l]++] = s;
  });
  return { count, symbol };
}

const LENCODE = construct(LENLEN);
const DISTCODE = construct(DISTLEN);

/**
 * Descomprime `input` (Buffer) e entrega cada byte de saída a `sink(byte)`.
 * Devolve o total de bytes gerados.
 */
function explode(input, sink) {
  let pos = 0;
  let bitbuf = 0;
  let bitcnt = 0;
  const bits = (need) => {
    let val = bitbuf;
    while (bitcnt < need) {
      if (pos >= input.length) throw new Error("dbc: fim inesperado dos dados comprimidos");
      val |= input[pos++] << bitcnt;
      bitcnt += 8;
    }
    bitbuf = val >>> need;
    bitcnt -= need;
    return val & ((1 << need) - 1);
  };
  const decode = (h) => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= MAXBITS; len++) {
      code |= bits(1) ^ 1; // códigos invertidos no implode
      const count = h.count[len];
      if (code - count < first) return h.symbol[index + (code - first)];
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new Error("dbc: código inválido");
  };

  const lit = bits(8);
  if (lit !== 0) throw new Error("dbc: literais codificados não suportados");
  const dict = bits(8);
  if (dict < 4 || dict > 6) throw new Error("dbc: dicionário inválido");

  const WIN = 4096;
  const win = new Uint8Array(WIN);
  let wpos = 0;
  let total = 0;
  const put = (b) => {
    win[wpos] = b;
    wpos = (wpos + 1) & (WIN - 1);
    total++;
    sink(b);
  };

  for (;;) {
    if (bits(1)) {
      const sym = decode(LENCODE);
      const len = BASE[sym] + bits(EXTRA[sym]);
      if (len === 519) break; // fim
      const s = len === 2 ? 2 : dict;
      let dist = (decode(DISTCODE) << s) + bits(s) + 1;
      if (dist > total) throw new Error("dbc: distância além da saída");
      for (let i = 0; i < len; i++) put(win[(wpos - dist + WIN) & (WIN - 1)]);
    } else {
      put(bits(8));
    }
  }
  return total;
}

/** Cabeçalho DBF: registros, tamanho do registro e campos (nome, offset, tamanho). */
function parseDbfHeader(buf) {
  const nRecords = buf.readUInt32LE(4);
  const headerLen = buf.readUInt16LE(8);
  const recordLen = buf.readUInt16LE(10);
  const fields = [];
  let offset = 1; // byte 0 do registro = marca de apagado
  for (let p = 32; p + 32 <= headerLen && buf[p] !== 0x0d; p += 32) {
    const name = buf.toString("latin1", p, p + 11).replace(/\0.*$/, "").trim();
    const size = buf[p + 16];
    fields.push({ name, offset, size });
    offset += size;
  }
  return { nRecords, headerLen, recordLen, fields };
}

/**
 * Lê um .dbc inteiro e chama `onRecord(get)` por registro não apagado, onde
 * `get(nome)` devolve o campo como texto (trim). Só os campos de `want` são lidos.
 * @returns {{nRecords:number, read:number}}
 */
function readDbc(buf, want, onRecord) {
  const headerLen = buf.readUInt16LE(8);
  const head = parseDbfHeader(buf.subarray(0, headerLen));
  const pick = head.fields.filter((f) => want.includes(f.name));
  const missing = want.filter((w) => !pick.some((f) => f.name === w));
  if (missing.length) throw new Error(`dbc: campos ausentes: ${missing.join(", ")}`);

  const rec = Buffer.alloc(head.recordLen);
  let r = 0;
  let read = 0;
  const values = {};
  const get = (name) => values[name];
  explode(buf.subarray(headerLen + 4), (b) => {
    if (read >= head.nRecords) return; // marcador de fim (0x1A) e sobras
    rec[r++] = b;
    if (r < head.recordLen) return;
    r = 0;
    read++;
    if (rec[0] === 0x2a) return; // apagado
    for (const f of pick) values[f.name] = rec.toString("latin1", f.offset, f.offset + f.size).trim();
    onRecord(get);
  });
  return { nRecords: head.nRecords, read };
}

module.exports = { explode, parseDbfHeader, readDbc };
