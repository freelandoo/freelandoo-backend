// src/services/finance/nfse/SefinClient.js
//
// Cliente da API da Sefin Nacional (Emissor Nacional da NFS-e, padrão nacional). REST + JSON; o XML vai e volta
// compactado em GZip e codificado em Base64. Autenticação por mTLS com o certificado A1 da empresa (o mesmo da
// assinatura) — vale também na produção restrita (homologação).
//
//   POST /nfse                         { dpsXmlGZipB64 }                  → { chaveAcesso, nfseXmlGZipB64, idDps, ... }
//   GET  /nfse/{chaveAcesso}                                              → { chaveAcesso, nfseXmlGZipB64, ... }
//   GET  /dps/{idDps}                                                     → { chaveAcesso }  (recupera nota de DPS já enviada)
//   POST /nfse/{chaveAcesso}/eventos   { pedidoRegistroEventoXmlGZipB64 } → { eventoXmlGZipB64, ... }
//
// Ambiente por variável: NFSE_AMBIENTE = homologacao (padrão) | producao. NFSE_API_BASE_URL troca a URL base
// (testes, ou se a Receita mudar o caminho). NFSE_CA_PEM_BASE64 acrescenta uma AC confiável para o servidor (a
// validação do certificado do servidor NUNCA é desligada).
//
// Erros: rede, tempo esgotado, 5xx e 429 = `transient` (tenta de novo depois); 4xx = `rejected` (a Sefin recusou a
// DPS; a mensagem vem da lista de erros da resposta).

const https = require("https");
const zlib = require("zlib");

const BASE_URLS = {
  homologacao: "https://sefin.producaorestrita.nfse.gov.br/SefinNacional",
  producao: "https://sefin.nfse.gov.br/SefinNacional",
};
const TIMEOUT_MS = 30 * 1000;

class SefinError extends Error {
  constructor(kind, message, { status = null, body = null, codes = [] } = {}) {
    super(message);
    this.kind = kind; // 'transient' | 'rejected' | 'not_found'
    this.status = status;
    this.body = body;
    this.codes = codes;
  }
}

function envName(env = process.env) {
  const v = String(env.NFSE_AMBIENTE || "homologacao").toLowerCase();
  return v === "producao" || v === "produção" ? "producao" : "homologacao";
}

function baseUrlFor(name, env = process.env) {
  return (env.NFSE_API_BASE_URL || BASE_URLS[name]).replace(/\/+$/, "");
}

// A Sefin recusa sem a declaração de codificação (E1229 "Xml não está utilizando codificação UTF-8").
const XML_DECL = '<?xml version="1.0" encoding="UTF-8"?>';
function withXmlDecl(xml) {
  const s = String(xml).replace(/^﻿/, "");
  return /^<\?xml\s/.test(s) ? s : XML_DECL + s;
}

function gzipB64(xml) {
  return zlib.gzipSync(Buffer.from(withXmlDecl(xml), "utf8")).toString("base64");
}

function unGzipB64(b64) {
  if (!b64) return null;
  const buf = Buffer.from(String(b64), "base64");
  try {
    return zlib.gunzipSync(buf).toString("utf8");
  } catch {
    return buf.toString("utf8"); // alguns retornos vêm só em base64
  }
}

function tagValue(xml, tag) {
  if (!xml) return null;
  const m = new RegExp(`<(?:[A-Za-z0-9]+:)?${tag}(?:\\s[^>]*)?>([^<]*)</(?:[A-Za-z0-9]+:)?${tag}>`).exec(xml);
  return m ? m[1].trim() : null;
}

/** Lê o essencial do XML da NFS-e devolvida: número, chave, data de processamento. */
function parseNfseXml(xml) {
  if (!xml) return {};
  const idAttr = /<(?:[A-Za-z0-9]+:)?infNFSe[^>]*\sId="NFS([0-9A-Za-z]{50})"/.exec(xml);
  return {
    number: tagValue(xml, "nNFSe"),
    accessKey: idAttr ? idAttr[1] : null,
    processedAt: tagValue(xml, "dhProc"),
    status: tagValue(xml, "cStat"),
  };
}

/** Junta a lista de erros da Sefin numa linha legível ("E0001: descrição (complemento)"). */
function errorsOf(body) {
  if (!body || typeof body !== "object") return [];
  const list = body.erros || body.Erros || body.erro || body.Erro || body.errors || [];
  const arr = Array.isArray(list) ? list : [list];
  return arr
    .filter(Boolean)
    .map((e) => (typeof e === "string" ? { code: null, text: e } : {
      code: e.Codigo || e.codigo || e.code || null,
      text: [e.Descricao || e.descricao || e.message || e.Mensagem || e.mensagem, e.Complemento || e.complemento]
        .filter(Boolean).join(" — "),
    }));
}

function describe(status, body) {
  const errs = errorsOf(body);
  if (errs.length) return errs.map((e) => (e.code ? `${e.code}: ${e.text}` : e.text)).join(" | ").slice(0, 1000);
  if (body && typeof body === "object" && (body.message || body.title)) return String(body.message || body.title).slice(0, 1000);
  if (typeof body === "string" && body.trim()) return body.trim().slice(0, 500);
  return `HTTP ${status}`;
}

/**
 * Transporte real: https com mTLS. Usa a chave e o certificado já extraídos do PFX (PEM) em vez do PFX cru: os A1
 * ICP-Brasil costumam vir com RC2-40/3DES, que o OpenSSL 3 do Node recusa ao ler PKCS#12 no TLS.
 */
function httpsTransport({ baseUrl, cert, ca }) {
  return ({ method, path, body }) =>
    new Promise((resolve, reject) => {
      const url = new URL(baseUrl + path);
      const payload = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
      const req = https.request(
        {
          method,
          hostname: url.hostname,
          port: url.port || 443,
          path: url.pathname + url.search,
          key: cert.keyPem,
          cert: cert.certPem + (cert.chainPem || ""),
          ...(ca ? { ca } : {}),
          rejectUnauthorized: true,
          timeout: TIMEOUT_MS,
          headers: {
            Accept: "application/json",
            ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json = null;
            try {
              json = text ? JSON.parse(text) : null;
            } catch {
              json = text;
            }
            resolve({ status: res.statusCode, body: json });
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error("tempo esgotado falando com a Sefin")));
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
}

class SefinClient {
  /**
   * @param {object} o
   *  - envName: 'homologacao' | 'producao'
   *  - cert: certificado (xmlSign.loadPfx) — obrigatório no transporte real
   *  - transport: função ({method, path, body}) → {status, body}; injete nos testes
   *  - baseUrl, ca
   */
  constructor({ envName: name = envName(), cert = null, transport = null, baseUrl = null, ca = null } = {}) {
    this.env = name;
    this.baseUrl = baseUrl || baseUrlFor(name);
    if (!transport && !cert) throw new SefinError("rejected", "certificado A1 não configurado");
    const caPem = ca || (process.env.NFSE_CA_PEM_BASE64 ? Buffer.from(process.env.NFSE_CA_PEM_BASE64, "base64") : null);
    this.transport = transport || httpsTransport({ baseUrl: this.baseUrl, cert, ca: caPem });
  }

  async _call(method, path, body) {
    let res;
    try {
      res = await this.transport({ method, path, body });
    } catch (err) {
      throw new SefinError("transient", `falha de comunicação com a Sefin: ${err.message}`);
    }
    const { status } = res;
    if (status >= 200 && status < 300) return res.body || {};
    const msg = describe(status, res.body);
    const codes = errorsOf(res.body).map((e) => e.code).filter(Boolean);
    if (status === 404) throw new SefinError("not_found", msg, { status, body: res.body, codes });
    if (status >= 500 || status === 429 || status === 408) throw new SefinError("transient", msg, { status, body: res.body, codes });
    throw new SefinError("rejected", msg, { status, body: res.body, codes });
  }

  /** Envia a DPS assinada. Devolve { accessKey, number, processedAt, nfseXml, raw }. */
  async emit(signedDpsXml) {
    const body = await this._call("POST", "/nfse", { dpsXmlGZipB64: gzipB64(signedDpsXml) });
    return this._shapeNfse(body);
  }

  async getNfse(accessKey) {
    const body = await this._call("GET", `/nfse/${encodeURIComponent(accessKey)}`);
    return this._shapeNfse(body);
  }

  /** Chave da NFS-e gerada a partir da DPS; null se a DPS ainda não virou nota. */
  async accessKeyByDps(idDps) {
    try {
      const body = await this._call("GET", `/dps/${encodeURIComponent(idDps)}`);
      return body.chaveAcesso || body.ChaveAcesso || null;
    } catch (err) {
      if (err.kind === "not_found") return null;
      throw err;
    }
  }

  /** Registra o evento (cancelamento). Devolve { eventXml, raw }. */
  async registerEvent(accessKey, signedEventXml) {
    const body = await this._call("POST", `/nfse/${encodeURIComponent(accessKey)}/eventos`, {
      pedidoRegistroEventoXmlGZipB64: gzipB64(signedEventXml),
    });
    return { eventXml: unGzipB64(body.eventoXmlGZipB64), raw: body };
  }

  _shapeNfse(body) {
    const nfseXml = unGzipB64(body.nfseXmlGZipB64);
    const parsed = parseNfseXml(nfseXml);
    const accessKey = body.chaveAcesso || parsed.accessKey || null;
    return {
      accessKey,
      number: parsed.number || body.numeroNfse || null,
      processedAt: body.dataHoraProcessamento || parsed.processedAt || null,
      idDps: body.idDps || body.idDPS || null,
      alerts: body.alertas || null,
      nfseXml,
      raw: body,
    };
  }
}

module.exports = { SefinClient, SefinError, BASE_URLS, envName, baseUrlFor, gzipB64, unGzipB64, parseNfseXml, errorsOf, describe };
