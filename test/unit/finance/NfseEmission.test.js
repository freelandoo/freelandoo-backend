// test/unit/finance/NfseEmission.test.js
// B11: DPS no leiaute 1.02, assinatura XMLDSig com certificado autoassinado gerado aqui, cliente da Sefin com
// transporte falso (classificação de erro, GZip+Base64, leitura do XML da nota).
const test = require("node:test");
const assert = require("node:assert");
const zlib = require("zlib");

const Dps = require("../../../src/services/finance/nfse/dps");
const Sign = require("../../../src/services/finance/nfse/xmlSign");
const { SefinClient, SefinError, gzipB64, unGzipB64, parseNfseXml, envName, baseUrlFor } = require("../../../src/services/finance/nfse/SefinClient");
const { makeTestCert } = require("../../helpers/nfseTestCert");

const ISSUER = { cnpj: "12345678000195", im: "123", municipio_ibge: "3550308", op_simp_nac: "3", reg_ap_trib_sn: "1", reg_esp_trib: "0", tot_trib_sn_pct: 15.5 };
const BASE = {
  env: "homologacao",
  issuer: ISSUER,
  serie: "900",
  number: 7,
  taker: { doc: "529.982.247-25", name: "Fulana & <Cia>" },
  service: { nationalCode: "01.05.01", description: "Cessão de uso de item digital" },
  valueCents: 1990,
  competence: new Date("2026-12-10T15:00:00Z"),
  now: new Date("2026-12-11T15:00:00Z"),
};

let CERT = null;
function cert() {
  if (!CERT) {
    const t = makeTestCert();
    CERT = Sign.loadPfx(t.pfx, t.password);
  }
  return CERT;
}

test("Id da DPS tem 45 posições: DPS + IBGE + tipo + CNPJ + série(5) + número(15)", () => {
  const id = Dps.dpsId({ municipio: "3550308", cnpj: "12345678000195", serie: "900", number: 7 });
  assert.strictEqual(id, "DPS3550308212345678000195" + "00900" + "000000000000007");
  assert.strictEqual(id.length, 45);
});

test("DPS 1.02: cNBS antes de xDescServ", () => {
  const { xml } = Dps.buildDps({ ...BASE, service: { ...BASE.service, municipalCode: "002", nbsCode: "1.1506.10.00" } });
  assert.match(xml, /<cTribNac>010501<\/cTribNac><cTribMun>002<\/cTribMun><cNBS>115061000<\/cNBS><xDescServ>/);
  assert.match(xml, /<\/toma><indDest>0<\/indDest><serv>/);
  assert.match(xml, /<tpEmit>1<\/tpEmit><finNFSe>0<\/finNFSe><cLocEmi>/);
});

test("DPS: campos na ordem do XSD, valores formatados, escape e homologação", () => {
  const { id, xml, signTag } = Dps.buildDps(BASE);
  assert.strictEqual(signTag, "infDPS");
  assert.ok(xml.startsWith(`<DPS xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.02"><infDPS Id="${id}">`));
  const order = ["tpAmb", "dhEmi", "verAplic", "serie", "nDPS", "dCompet", "tpEmit", "finNFSe", "cLocEmi", "prest", "toma", "indDest", "serv", "cTribNac", "xDescServ", "valores"];
  let last = -1;
  for (const t of order) {
    const i = xml.indexOf(`<${t}>`);
    assert.ok(i > last, `ordem de ${t}`);
    last = i;
  }
  assert.match(xml, /<tpAmb>2<\/tpAmb>/);
  assert.match(xml, /<dhEmi>2026-12-11T11:59:00-03:00<\/dhEmi>/);
  assert.match(xml, /<dCompet>2026-12-10<\/dCompet>/);
  assert.match(xml, /<cTribNac>010501<\/cTribNac>/);
  assert.match(xml, /<CPF>52998224725<\/CPF><xNome>Fulana &amp; &lt;Cia&gt;<\/xNome>/);
  assert.match(xml, /<vServ>19.90<\/vServ>/);
  assert.match(xml, /<regTrib><opSimpNac>3<\/opSimpNac><regApTribSN>1<\/regApTribSN><regEspTrib>0<\/regEspTrib><\/regTrib>/);
  assert.match(xml, /<totTrib><pTotTribSN>15.50<\/pTotTribSN><\/totTrib>/);
  assert.ok(!/<pAliq>/.test(xml), "sem pAliq quando a alíquota não está configurada");
  assert.ok(!/<prest>.*<xNome>/.test(xml.split("<toma>")[0]), "prestador emitente não repete o nome");
});

test("DPS: produção, CNPJ do tomador, pAliq e pTotTribSN quando configurados", () => {
  const { xml } = Dps.buildDps({
    ...BASE,
    env: "producao",
    issuer: { ...ISSUER, iss_aliquota_pct: 2, tot_trib_sn_pct: 6.5, im: null },
    taker: { doc: "11.222.333/0001-81", name: "Loja" },
    valueCents: 5,
  });
  assert.match(xml, /<tpAmb>1<\/tpAmb>/);
  assert.match(xml, /<CNPJ>11222333000181<\/CNPJ>/);
  assert.match(xml, /<pAliq>2.00<\/pAliq>/);
  assert.match(xml, /<pTotTribSN>6.50<\/pTotTribSN>/);
  assert.match(xml, /<vServ>0.05<\/vServ>/);
  assert.ok(!/<IM>/.test(xml));
});

test("DPS: competência nunca depois da emissão", () => {
  const { xml } = Dps.buildDps({ ...BASE, competence: new Date("2026-12-20T12:00:00Z") });
  assert.match(xml, /<dCompet>2026-12-11<\/dCompet>/);
});

test("DPS recusa dado faltando com código próprio", () => {
  const code = (p) => { try { Dps.buildDps(p); return null; } catch (e) { return e.code; } };
  assert.strictEqual(code({ ...BASE, taker: { doc: "123", name: "x" } }), "missing_taker_doc");
  assert.strictEqual(code({ ...BASE, taker: { doc: "52998224725", name: " " } }), "missing_taker_name");
  assert.strictEqual(code({ ...BASE, service: { nationalCode: "1.05", description: "x" } }), "missing_service_code");
  assert.strictEqual(code({ ...BASE, issuer: { ...ISSUER, municipio_ibge: null } }), "issuer_incomplete");
  assert.strictEqual(code({ ...BASE, valueCents: 0 }), "invalid_value");
  assert.strictEqual(code({ ...BASE, service: { nationalCode: "010501", municipalCode: "12", description: "x" } }), "invalid_municipal_code");
});

test("evento de cancelamento: Id PRE + chave + 101101 e motivo com 15+ caracteres", () => {
  const key = "1".repeat(50);
  const e = Dps.buildCancelEvent({ env: "producao", cnpj: ISSUER.cnpj, accessKey: key, reasonText: "Venda estornada ao tomador", now: BASE.now });
  assert.strictEqual(e.id, `PRE${key}101101`);
  assert.match(e.xml, /<e101101><xDesc>Cancelamento de NFS-e<\/xDesc><cMotivo>9<\/cMotivo><xMotivo>Venda estornada ao tomador<\/xMotivo><\/e101101>/);
  assert.throws(() => Dps.buildCancelEvent({ env: "producao", cnpj: ISSUER.cnpj, accessKey: key, reasonText: "curto", now: BASE.now }), /15 a 255/);
});

test("certificado: lê o PFX, acha o CNPJ do OID 2.16.76.1.3.3, recusa senha errada", () => {
  const t = makeTestCert({ cnpj: "98765432000198" });
  const c = Sign.loadPfx(t.pfx, t.password);
  assert.strictEqual(c.cnpj, "98765432000198");
  assert.ok(c.keyPem.includes("PRIVATE KEY"));
  assert.ok(c.notAfter > new Date());
  assert.throws(() => Sign.loadPfx(t.pfx, "errada"), (e) => e.code === "cert_unreadable");
  const viaEnv = Sign.loadFromEnv({ NFSE_CERT_PFX_BASE64: t.pfx.toString("base64"), NFSE_CERT_PASSWORD: t.password });
  assert.strictEqual(viaEnv.cnpj, "98765432000198");
  assert.strictEqual(Sign.loadFromEnv({}), null);
  assert.throws(() => Sign.loadFromEnv({ NFSE_CERT_PFX_BASE64: "AAAA" }), (e) => e.code === "cert_password_missing");
});

test("assinatura: SHA-256 (padrão) e SHA-1, Signature depois do infDPS, adulteração é pega", () => {
  const { id, xml } = Dps.buildDps(BASE);
  for (const alg of ["sha256", "sha1"]) {
    const s = Sign.signXml(xml, { tag: "infDPS", id }, cert(), { alg });
    assert.ok(s.includes(`</infDPS><Signature xmlns="http://www.w3.org/2000/09/xmldsig#">`));
    assert.ok(s.endsWith("</Signature></DPS>"));
    assert.ok(s.includes(`<Reference URI="#${id}">`));
    assert.deepStrictEqual(Sign.verifySignedXml(s), { ok: true, id, tag: "infDPS" });
    const tampered = s.replace("<vServ>19.90</vServ>", "<vServ>1.90</vServ>");
    assert.strictEqual(Sign.verifySignedXml(tampered).reason, "digest");
  }
  assert.match(Sign.signXml(xml, { tag: "infDPS", id }, cert()), /rsa-sha256/);
  assert.throws(() => Sign.signXml(xml, { tag: "infDPS", id: "DPSx" }, cert()), (e) => e.code === "unsupported_xml");
});

test("cliente: GZip+Base64 no envio, chave e número lidos da resposta", async () => {
  const nfseXml = `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infNFSe Id="NFS${"2".repeat(50)}"><nNFSe>15</nNFSe><dhProc>2026-12-11T12:00:00-03:00</dhProc><cStat>100</cStat></infNFSe></NFSe>`;
  const seen = [];
  const client = new SefinClient({
    envName: "homologacao",
    transport: async (req) => {
      seen.push(req);
      return { status: 201, body: { chaveAcesso: "2".repeat(50), idDps: "DPS1", nfseXmlGZipB64: gzipB64(nfseXml) } };
    },
  });
  const out = await client.emit("<DPS/>");
  assert.strictEqual(seen[0].method, "POST");
  assert.strictEqual(seen[0].path, "/nfse");
  assert.strictEqual(zlib.gunzipSync(Buffer.from(seen[0].body.dpsXmlGZipB64, "base64")).toString(), '<?xml version="1.0" encoding="UTF-8"?><DPS/>');
  assert.strictEqual(out.accessKey, "2".repeat(50));
  assert.strictEqual(out.number, "15");
  assert.strictEqual(out.processedAt, "2026-12-11T12:00:00-03:00");
  assert.deepStrictEqual(parseNfseXml(nfseXml).accessKey, "2".repeat(50));
  assert.strictEqual(unGzipB64(gzipB64("ç")), '<?xml version="1.0" encoding="UTF-8"?>ç');
  assert.strictEqual(unGzipB64(gzipB64('<?xml version="1.0"?><a/>')), '<?xml version="1.0"?><a/>');
});

test("cliente: 4xx = recusa com a lista de erros; 5xx/rede = transitório; 404 em /dps = null", async () => {
  const mk = (res) => new SefinClient({ transport: async () => (res instanceof Error ? Promise.reject(res) : res) });
  await assert.rejects(
    mk({ status: 400, body: { erros: [{ Codigo: "E0840", Descricao: "Tomador inválido", Complemento: "CPF" }] } }).emit("<x/>"),
    (e) => e instanceof SefinError && e.kind === "rejected" && e.message === "E0840: Tomador inválido — CPF" && e.codes[0] === "E0840"
  );
  await assert.rejects(mk({ status: 503, body: "fora" }).emit("<x/>"), (e) => e.kind === "transient");
  await assert.rejects(mk(new Error("ECONNRESET")).emit("<x/>"), (e) => e.kind === "transient" && /ECONNRESET/.test(e.message));
  assert.strictEqual(await mk({ status: 404, body: null }).accessKeyByDps("DPS1"), null);
  assert.strictEqual(await mk({ status: 200, body: { chaveAcesso: "9".repeat(50) } }).accessKeyByDps("DPS1"), "9".repeat(50));
});

test("ambiente e URL por variável; produção só quando pedida", () => {
  assert.strictEqual(envName({}), "homologacao");
  assert.strictEqual(envName({ NFSE_AMBIENTE: "producao" }), "producao");
  assert.strictEqual(baseUrlFor("homologacao", {}), "https://sefin.producaorestrita.nfse.gov.br/SefinNacional");
  assert.strictEqual(baseUrlFor("producao", {}), "https://sefin.nfse.gov.br/SefinNacional");
  assert.strictEqual(baseUrlFor("producao", { NFSE_API_BASE_URL: "https://x/y/" }), "https://x/y");
  assert.throws(() => new SefinClient({}), /certificado/);
});

test("DPS 1.02: ME/EPP sem pTotTribSN é recusada aqui (a Sefin dá E0712 para indTotTrib); não optante usa indTotTrib", () => {
  assert.throws(() => Dps.buildDps({ ...BASE, issuer: { ...ISSUER, tot_trib_sn_pct: null } }), (e) => e.code === "missing_tot_trib_sn");
  const { xml } = Dps.buildDps({ ...BASE, issuer: { ...ISSUER, op_simp_nac: "1", tot_trib_sn_pct: null } });
  assert.match(xml, /<totTrib><indTotTrib>0<\/indTotTrib><\/totTrib>/);
});

test("cancelamento aceita a chave alfanumérica do leiaute 1.02", () => {
  const key = "35503082266276281000118000000000000126120090036Y81";
  const evt = Dps.buildCancelEvent({ env: "homologacao", cnpj: "66276281000118", accessKey: key, reasonCode: "1", reasonText: "Nota de teste em homologacao.", now: new Date("2026-12-11T15:00:00Z") });
  assert.strictEqual(evt.id, `PRE${key}101101`);
  assert.match(evt.xml, new RegExp(`<chNFSe>${key}</chNFSe>`));
  assert.throws(() => Dps.buildCancelEvent({ env: "homologacao", cnpj: "66276281000118", accessKey: key.slice(1), reasonText: "Nota de teste em homologacao." }));
});
