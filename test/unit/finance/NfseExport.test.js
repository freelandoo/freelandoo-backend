// test/unit/finance/NfseExport.test.js
// Exportação da fila de NFS-e (B6): CSV brasileiro e .xlsx gerado sem biblioteca.
const test = require("node:test");
const assert = require("node:assert");
const zlib = require("zlib");

const { toCsv, exportRecords, parseMonth } = require("../../../src/services/finance/NfseQueueService");
const { buildXlsx, crc32 } = require("../../../src/utils/xlsx");

const ITEM = {
  idLedger: 12, status: "PENDING", takerDoc: "12345678909", takerName: 'Ana "A"; B', takerDocSource: "payment",
  occurredAt: "2026-12-01T02:30:00Z", flowType: "polen_purchase", revenueStream: "DIGITAL_LICENSE",
  streamLabel: "Cessão", lc116Item: "1.05", nfseServiceCode: null, baseCents: 12345, reversedCents: 0, providerPaymentId: "mp-9",
};

/** Lê o diretório central do ZIP e devolve { nome: conteúdo }. */
function unzip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.strictEqual(buf.readUInt32LE(p), 0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString("utf8");
    const lnlen = buf.readUInt16LE(off + 26);
    const data = zlib.inflateRawSync(buf.slice(off + 30 + lnlen, off + 30 + lnlen + csize));
    assert.strictEqual(crc32(data), crc, `crc de ${name}`);
    out[name] = data.toString("utf8");
    p += 46 + nlen;
  }
  return out;
}

test("parseMonth aceita AAAA-MM e AAAAMM e corta em Brasília", () => {
  assert.deepStrictEqual(parseMonth("2026-12"), { ym: "202612", label: "2026-12", from: "2026-12-01T00:00:00-03:00", to: "2027-01-01T00:00:00-03:00" });
  assert.strictEqual(parseMonth("202601").to, "2026-02-01T00:00:00-03:00");
  assert.throws(() => parseMonth("2026-13"), /AAAA-MM/);
});

test("CSV: BOM, ponto e vírgula, vírgula decimal, aspas escapadas, data em Brasília", () => {
  const csv = toCsv(exportRecords([ITEM]));
  assert.ok(csv.startsWith("\uFEFFData (Brasília);Tomador;CPF/CNPJ"));
  const line = csv.split("\r\n")[1];
  assert.match(line, /^30\/11\/2026, 23:30;"Ana ""A""; B";12345678909;CPF;payment;1\.05;;Cessão;polen_purchase;123,45;0,00;PENDING;;;12;mp-9$/);
});

test("crc32 bate com o valor conhecido", () => {
  assert.strictEqual(crc32(Buffer.from("123456789")), 0xcbf43926);
});

test("XLSX: ZIP válido com as 6 partes, números como número e texto escapado", () => {
  const buf = buildXlsx([["Nome", "Valor"], ["<Ana & Bia>", 123.45], ["", 0]], { sheetName: "NFS-e 2026-12" });
  const files = unzip(buf);
  assert.deepStrictEqual(Object.keys(files).sort(), [
    "[Content_Types].xml", "_rels/.rels", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml",
  ]);
  const sheet = files["xl/worksheets/sheet1.xml"];
  assert.match(sheet, /<c r="A2" t="inlineStr"><is><t xml:space="preserve">&lt;Ana &amp; Bia&gt;<\/t><\/is><\/c>/);
  assert.match(sheet, /<c r="B2"><v>123.45<\/v><\/c>/);
  assert.match(sheet, /<c r="A1" t="inlineStr" s="1">/);
  assert.match(files["xl/workbook.xml"], /<sheet name="NFS-e 2026-12"/);
});
