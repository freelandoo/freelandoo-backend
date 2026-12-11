// src/services/finance/nfse/xmlSign.js
//
// Assinatura XMLDSig (enveloped) da DPS e do pedido de evento, com o certificado A1 da empresa.
//
//  - Reference URI="#Id" do elemento assinado (infDPS / infPedReg); Signature fica logo depois dele, como último
//    filho da raiz (TCDPS / TCPedRegEvt: sequence infDPS, ds:Signature).
//  - Transforms: enveloped-signature + C14N 1.0 inclusiva; CanonicalizationMethod: C14N 1.0 inclusiva.
//  - Algoritmo: RSA-SHA256 + SHA-256 por padrão; NFSE_SIGN_ALG=sha1 troca para RSA-SHA1 + SHA-1 (o padrão
//    antigo do SPED) se a Sefin recusar o SHA-256 na primeira emissão em homologação.
//
// Canonicalização: o XML que o dps.js monta já está na forma canônica (sem espaços entre tags, escape da C14N,
// atributos em ordem fixa); no subconjunto assinado a C14N inclusiva só acrescenta a declaração do namespace padrão
// herdada da raiz. Por isso a função não precisa de um parser XML genérico: ela recusa XML fora desse formato.
//
// Certificado: lido de um arquivo .pfx/.p12 (NFSE_CERT_PATH) ou do conteúdo em base64 (NFSE_CERT_PFX_BASE64),
// senha em NFSE_CERT_PASSWORD. Nunca no git; no Railway vai em base64 numa variável.

const crypto = require("crypto");
const fs = require("fs");
const forge = require("node-forge");

const DSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
const C14N = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const ALGS = {
  sha256: {
    signature: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    digest: "http://www.w3.org/2001/04/xmlenc#sha256",
    hash: "sha256",
  },
  sha1: {
    signature: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
    digest: "http://www.w3.org/2000/09/xmldsig#sha1",
    hash: "sha1",
  },
};

class CertError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Lê o PKCS#12. Devolve { pfx (Buffer), passphrase, keyPem, certPem, certB64, subject, cnpj, notAfter }.
 * O CNPJ sai da extensão OtherName OID 2.16.76.1.3.3 (e-CNPJ ICP-Brasil) quando existir.
 */
function loadPfx(pfx, passphrase) {
  let p12;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString("binary")));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, passphrase || "");
  } catch (err) {
    throw new CertError("cert_unreadable", `não consegui abrir o certificado (senha errada ou arquivo inválido): ${err.message}`);
  }
  const keyBags = [
    ...(p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || []),
    ...(p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || []),
  ];
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  const keyBag = keyBags.find((b) => b.key);
  if (!keyBag) throw new CertError("cert_no_key", "o arquivo do certificado não tem a chave privada");
  // O certificado do titular é o que casa com a chave (o arquivo pode trazer a cadeia junto).
  const pub = forge.pki.setRsaPublicKey(keyBag.key.n, keyBag.key.e);
  const pubPem = forge.pki.publicKeyToPem(pub);
  const leaf = certBags.map((b) => b.cert).find((c) => c && forge.pki.publicKeyToPem(c.publicKey) === pubPem);
  if (!leaf) throw new CertError("cert_no_leaf", "o arquivo não tem o certificado da chave");

  // Cadeia (ACs intermediárias) que vier no arquivo: vai junto no TLS para o servidor montar o caminho até a raiz.
  const chainPem = certBags
    .map((b) => b.cert)
    .filter((c) => c && c !== leaf)
    .map((c) => forge.pki.certificateToPem(c))
    .join("");
  const certDer = forge.asn1.toDer(forge.pki.certificateToAsn1(leaf)).getBytes();
  const certB64 = forge.util.encode64(certDer);
  const subject = leaf.subject.attributes.map((a) => `${a.shortName || a.name}=${a.value}`).join(", ");
  // OID 2.16.76.1.3.3 em DER = 06 05 60 4C 01 03 03; o valor (14 dígitos ASCII) vem logo depois.
  let cnpj = null;
  const der = Buffer.from(certDer, "binary");
  const oid = Buffer.from([0x06, 0x05, 0x60, 0x4c, 0x01, 0x03, 0x03]);
  const at = der.indexOf(oid);
  if (at >= 0) {
    const m = /([0-9]{14})/.exec(der.subarray(at + oid.length, at + oid.length + 24).toString("latin1"));
    if (m) cnpj = m[1];
  }
  return {
    pfx,
    passphrase: passphrase || "",
    keyPem: forge.pki.privateKeyToPem(keyBag.key),
    certPem: forge.pki.certificateToPem(leaf),
    chainPem,
    certB64,
    subject,
    cnpj,
    notAfter: leaf.validity.notAfter,
  };
}

/** Certificado a partir das variáveis de ambiente; null quando não configurado. */
function loadFromEnv(env = process.env) {
  const pass = env.NFSE_CERT_PASSWORD;
  let pfx = null;
  if (env.NFSE_CERT_PFX_BASE64) pfx = Buffer.from(String(env.NFSE_CERT_PFX_BASE64).replace(/\s+/g, ""), "base64");
  else if (env.NFSE_CERT_PATH) {
    try {
      pfx = fs.readFileSync(env.NFSE_CERT_PATH);
    } catch (err) {
      throw new CertError("cert_file_missing", `arquivo do certificado não encontrado em NFSE_CERT_PATH (${err.code || err.message})`);
    }
  }
  if (!pfx) return null;
  if (pass == null) throw new CertError("cert_password_missing", "NFSE_CERT_PASSWORD não configurada");
  return loadPfx(pfx, pass);
}

function algOf(name) {
  const k = String(name || process.env.NFSE_SIGN_ALG || "sha256").toLowerCase();
  const a = ALGS[k];
  if (!a) throw new CertError("invalid_sign_alg", "NFSE_SIGN_ALG deve ser sha256 ou sha1");
  return a;
}

function b64Hash(hash, data) {
  return crypto.createHash(hash).update(data, "utf8").digest("base64");
}

/**
 * Assina `xml` (saído do dps.js) no elemento `tag` com atributo Id = `id`.
 * Devolve o documento com <Signature> como último filho da raiz.
 */
function signXml(xml, { tag, id }, cert, { alg } = {}) {
  const a = algOf(alg);
  const root = /^<([A-Za-z]+) xmlns="([^"]+)"[^>]*>/.exec(xml);
  if (!root) throw new CertError("unsupported_xml", "XML fora do formato esperado (raiz com xmlns padrão)");
  const [, rootName, ns] = root;
  const open = `<${tag} Id="${id}">`;
  const start = xml.indexOf(open);
  const close = `</${tag}>`;
  const end = xml.indexOf(close, start);
  if (start < 0 || end < 0 || xml.indexOf(open, start + 1) >= 0) {
    throw new CertError("unsupported_xml", `elemento ${tag} com Id ${id} não encontrado (ou repetido)`);
  }
  const rootClose = `</${rootName}>`;
  if (!xml.endsWith(rootClose) || end + close.length !== xml.length - rootClose.length) {
    throw new CertError("unsupported_xml", `${tag} precisa ser o último filho de ${rootName}`);
  }
  const subset = xml.slice(start, end + close.length);
  // C14N inclusiva do subconjunto: o namespace padrão herdado entra no elemento assinado.
  const canonical = `<${tag} xmlns="${ns}" Id="${id}">` + subset.slice(open.length);
  const digest = b64Hash(a.hash, canonical);

  const signedInfoBody =
    `<CanonicalizationMethod Algorithm="${C14N}"></CanonicalizationMethod>` +
    `<SignatureMethod Algorithm="${a.signature}"></SignatureMethod>` +
    `<Reference URI="#${id}"><Transforms>` +
    `<Transform Algorithm="${ENVELOPED}"></Transform>` +
    `<Transform Algorithm="${C14N}"></Transform>` +
    `</Transforms><DigestMethod Algorithm="${a.digest}"></DigestMethod>` +
    `<DigestValue>${digest}</DigestValue></Reference>`;
  const signedInfoCanonical = `<SignedInfo xmlns="${DSIG_NS}">${signedInfoBody}</SignedInfo>`;
  const signatureValue = crypto.sign(a.hash, Buffer.from(signedInfoCanonical, "utf8"), cert.keyPem).toString("base64");

  const signature =
    `<Signature xmlns="${DSIG_NS}"><SignedInfo>${signedInfoBody}</SignedInfo>` +
    `<SignatureValue>${signatureValue}</SignatureValue>` +
    `<KeyInfo><X509Data><X509Certificate>${cert.certB64}</X509Certificate></X509Data></KeyInfo></Signature>`;
  return xml.slice(0, xml.length - rootClose.length) + signature + rootClose;
}

/**
 * Confere a assinatura de um XML assinado por signXml (usado nos testes e no diagnóstico do painel).
 * Recalcula o digest do elemento referenciado e verifica o SignatureValue com o certificado do KeyInfo.
 */
function verifySignedXml(signed) {
  signed = String(signed).replace(/^﻿?<\?xml[^>]*\?>\s*/, ""); // a declaração não entra na assinatura
  const root = /^<([A-Za-z]+) xmlns="([^"]+)"[^>]*>/.exec(signed);
  if (!root) return { ok: false, reason: "root" };
  const ns = root[2];
  const sigStart = signed.indexOf(`<Signature xmlns="${DSIG_NS}">`);
  if (sigStart < 0) return { ok: false, reason: "no_signature" };
  const sig = signed.slice(sigStart);
  const ref = /<Reference URI="#([^"]+)">/.exec(sig);
  const digestAlg = /<DigestMethod Algorithm="([^"]+)">/.exec(sig);
  const sigAlg = /<SignatureMethod Algorithm="([^"]+)">/.exec(sig);
  const digestValue = /<DigestValue>([^<]+)<\/DigestValue>/.exec(sig);
  const signatureValue = /<SignatureValue>([^<]+)<\/SignatureValue>/.exec(sig);
  const certB64 = /<X509Certificate>([^<]+)<\/X509Certificate>/.exec(sig);
  const signedInfo = /<SignedInfo>(.*)<\/SignedInfo>/.exec(sig);
  if (!ref || !digestAlg || !sigAlg || !digestValue || !signatureValue || !certB64 || !signedInfo) return { ok: false, reason: "parts" };
  const a = Object.values(ALGS).find((x) => x.digest === digestAlg[1] && x.signature === sigAlg[1]);
  if (!a) return { ok: false, reason: "alg" };
  const id = ref[1];
  const tagM = new RegExp(`<([A-Za-z]+) Id="${id}">`).exec(signed);
  if (!tagM) return { ok: false, reason: "ref" };
  const tag = tagM[1];
  const s = tagM.index;
  const e = signed.indexOf(`</${tag}>`, s) + tag.length + 3;
  const canonical = `<${tag} xmlns="${ns}" Id="${id}">` + signed.slice(s + tagM[0].length, e);
  if (b64Hash(a.hash, canonical) !== digestValue[1]) return { ok: false, reason: "digest" };
  const certPem = `-----BEGIN CERTIFICATE-----\n${certB64[1].match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
  const ok = crypto.verify(
    a.hash,
    Buffer.from(`<SignedInfo xmlns="${DSIG_NS}">${signedInfo[1]}</SignedInfo>`, "utf8"),
    new crypto.X509Certificate(certPem).publicKey,
    Buffer.from(signatureValue[1], "base64")
  );
  return ok ? { ok: true, id, tag } : { ok: false, reason: "signature" };
}

module.exports = { CertError, loadPfx, loadFromEnv, signXml, verifySignedXml, ALGS, DSIG_NS };
