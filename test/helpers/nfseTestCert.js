// test/helpers/nfseTestCert.js
//
// Certificado AUTOASSINADO para os testes da NFS-e (B11): imita um e-CNPJ A1 (OtherName OID 2.16.76.1.3.3 com o
// CNPJ) e serve também de certificado do servidor falso da Sefin (SAN 127.0.0.1/localhost). Gerado na hora, só em
// memória; nunca é um certificado de verdade.
const crypto = require("crypto");
const forge = require("node-forge");

function otherNameCnpj(cnpj) {
  const a = forge.asn1;
  // GeneralName otherName [0] { type-id OID, value [0] EXPLICIT OCTET STRING }
  return a.create(a.Class.UNIVERSAL, a.Type.SEQUENCE, true, [
    a.create(a.Class.CONTEXT_SPECIFIC, 0, true, [
      a.create(a.Class.UNIVERSAL, a.Type.OID, false, a.oidToDer("2.16.76.1.3.3").getBytes()),
      a.create(a.Class.CONTEXT_SPECIFIC, 0, true, [
        a.create(a.Class.UNIVERSAL, a.Type.OCTETSTRING, false, cnpj),
      ]),
    ]),
    a.create(a.Class.CONTEXT_SPECIFIC, 7, false, String.fromCharCode(127, 0, 0, 1)),
    a.create(a.Class.CONTEXT_SPECIFIC, 2, false, "localhost"),
  ]);
}

function makeTestCert({ cnpj = "12345678000195", password = "senha-teste", days = 30 } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyPem = privateKey.export({ type: "pkcs1", format: "pem" });
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const fKey = forge.pki.privateKeyFromPem(keyPem);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(pubPem);
  cert.serialNumber = "0" + crypto.randomBytes(8).toString("hex");
  cert.validity.notBefore = new Date(Date.now() - 60 * 1000);
  cert.validity.notAfter = new Date(Date.now() + days * 86400 * 1000);
  const attrs = [{ name: "commonName", value: `EMPRESA TESTE:${cnpj}` }, { name: "countryName", value: "BR" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: "basicConstraints", cA: true },
    { name: "keyUsage", digitalSignature: true, nonRepudiation: true, keyEncipherment: true, keyCertSign: true },
    { name: "extKeyUsage", serverAuth: true, clientAuth: true },
    { id: "2.5.29.17", critical: false, value: otherNameCnpj(cnpj) },
  ]);
  cert.sign(fKey, forge.md.sha256.create());
  const certPem = forge.pki.certificateToPem(cert);
  const p12 = forge.pkcs12.toPkcs12Asn1(fKey, [cert], password, { algorithm: "3des" });
  const pfx = Buffer.from(forge.asn1.toDer(p12).getBytes(), "binary");
  return { pfx, password, certPem, keyPem, cnpj };
}

module.exports = { makeTestCert };
