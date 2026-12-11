// src/services/finance/nfse/dps.js
//
// Monta a DPS (Declaração de Prestação de Serviço) e o pedido de cancelamento (evento e101101) no leiaute do
// Sistema Nacional NFS-e, versão 1.02 (NT 009; a produção restrita "SefinNacional_1.8.0" recusa 1.00 e 1.01 com
// E1235 desde 12/2026). Diferenças para a 1.01 que usamos: finNFSe (0 = regular) logo depois de tpEmit, indDest
// (0 = o destinatário é o próprio tomador) logo depois de toma, e cNBS antes de xDescServ. O grupo IBSCBS é
// opcional e fica de fora (Simples). Ordem conferida contra o validador da produção restrita em 11/12/2026.
// Puro: não lê banco nem relógio (o chamador passa `now`).
//
// O XML sai SEM espaços entre as tags e com o mesmo escape da forma canônica (C14N 1.0), para a assinatura
// (xmlSign.js) poder canonicalizar o elemento assinado só acrescentando a declaração de namespace herdada.

const NS = "http://www.sped.fazenda.gov.br/nfse";
const VERSAO = "1.02";
const VER_APLIC = "Freelandoo-B11";

class DpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function digits(v) {
  return v == null ? "" : String(v).replace(/\D/g, "");
}

// Texto: escape da C14N (& < > e \r) e sem caracteres de controle (o XSD não aceita).
function esc(v) {
  return String(v)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#xD;");
}

function el(name, value) {
  if (value === undefined || value === null || value === "") return "";
  return `<${name}>${esc(value)}</${name}>`;
}

function group(name, inner) {
  return inner ? `<${name}>${inner}</${name}>` : "";
}

/** Centavos → "123.45" (TSDec15V2: 0 | 0.dd | sem zero à esquerda). */
function money(cents) {
  const c = Math.round(Number(cents));
  if (!Number.isFinite(c) || c <= 0) throw new DpsError("invalid_value", "valor do serviço precisa ser maior que zero");
  return `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;
}

/** Percentual com 2 casas (TSDec1V2 / TSDec2V2). */
function pct(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n >= 100) throw new DpsError("invalid_percent", "percentual inválido");
  if (n === 0) return "0";
  return n.toFixed(2);
}

const BRT_MS = 3 * 60 * 60 * 1000;

/** Data/hora no fuso de Brasília no formato TSDateTimeUTC: AAAA-MM-DDThh:mm:ss-03:00. */
function brDateTime(d) {
  const t = new Date(new Date(d).getTime() - BRT_MS);
  return `${t.toISOString().slice(0, 19)}-03:00`;
}

/** Data (AAAA-MM-DD) em Brasília. */
function brDay(d) {
  return new Date(new Date(d).getTime() - BRT_MS).toISOString().slice(0, 10);
}

function inscription(doc) {
  const d = digits(doc);
  if (d.length === 14) return { tag: "CNPJ", tpInsc: "2", value: d };
  if (d.length === 11) return { tag: "CPF", tpInsc: "1", value: d };
  return null;
}

/**
 * Id da DPS (TSIdDPS, 45 posições): "DPS" + município IBGE (7) + tipo de inscrição (1: CPF, 2: CNPJ)
 * + inscrição federal (14, CPF com zeros à esquerda) + série (5) + número (15).
 */
function dpsId({ municipio, cnpj, serie, number }) {
  const insc = inscription(cnpj);
  if (!insc || insc.tag !== "CNPJ") throw new DpsError("invalid_issuer_cnpj", "CNPJ do prestador inválido");
  const id = `DPS${digits(municipio).padStart(7, "0")}${insc.tpInsc}${insc.value.padStart(14, "0")}` +
    `${digits(serie).padStart(5, "0")}${String(number).padStart(15, "0")}`;
  if (!/^DPS[0-9]{42}$/.test(id)) throw new DpsError("invalid_dps_id", "id da DPS fora do padrão");
  return id;
}

function checkIssuer(issuer) {
  const missing = [];
  if (digits(issuer.cnpj).length !== 14) missing.push("cnpj");
  if (!/^[0-9]{7}$/.test(digits(issuer.municipio_ibge))) missing.push("municipio_ibge");
  if (missing.length) throw new DpsError("issuer_incomplete", `prestador sem: ${missing.join(", ")}`);
}

/**
 * Monta a DPS sem assinatura.
 * @param {object} p
 *  - env: 'homologacao' | 'producao' (tpAmb 2 | 1)
 *  - issuer: linha de tb_fin_nfse_issuer (cnpj, im, municipio_ibge, op_simp_nac, reg_ap_trib_sn, reg_esp_trib,
 *            iss_aliquota_pct, tot_trib_sn_pct)
 *  - serie, number: série e número da DPS reservados para esta linha da fila
 *  - taker: { doc, name }
 *  - service: { nationalCode (cTribNac 6 díg.), municipalCode?, nbsCode?, description }
 *  - valueCents, competence (data da venda), now
 * @returns {{ id, xml }}
 */
function buildDps(p) {
  const { issuer, service, taker } = p;
  checkIssuer(issuer);
  const tpAmb = p.env === "producao" ? "1" : "2";
  const serie = digits(p.serie);
  if (!/^[0-9]{1,5}$/.test(serie)) throw new DpsError("invalid_serie", "série da DPS inválida");
  const number = Number(p.number);
  if (!Number.isSafeInteger(number) || number < 1) throw new DpsError("invalid_number", "número da DPS inválido");

  const toma = inscription(taker && taker.doc);
  if (!toma) throw new DpsError("missing_taker_doc", "tomador sem CPF/CNPJ");
  const takerName = String((taker && taker.name) || "").trim().slice(0, 300);
  if (!takerName) throw new DpsError("missing_taker_name", "tomador sem nome");

  const cTribNac = digits(service && service.nationalCode);
  if (!/^[0-9]{6}$/.test(cTribNac)) throw new DpsError("missing_service_code", "código de tributação nacional (6 dígitos) não configurado na categoria");
  const cTribMun = digits(service.municipalCode);
  if (cTribMun && !/^[0-9]{3}$/.test(cTribMun)) throw new DpsError("invalid_municipal_code", "código de tributação municipal tem 3 dígitos");
  const cNBS = digits(service.nbsCode);
  if (cNBS && !/^[0-9]{9}$/.test(cNBS)) throw new DpsError("invalid_nbs_code", "código NBS tem 9 dígitos");
  const desc = String(service.description || "").trim().slice(0, 2000);
  if (!desc) throw new DpsError("missing_description", "descrição do serviço vazia");

  const municipio = digits(issuer.municipio_ibge);
  const id = dpsId({ municipio, cnpj: issuer.cnpj, serie, number });
  const opSimpNac = String(issuer.op_simp_nac || "3");

  const regTrib =
    el("opSimpNac", opSimpNac) +
    (opSimpNac === "3" ? el("regApTribSN", issuer.reg_ap_trib_sn || "1") : "") +
    el("regEspTrib", issuer.reg_esp_trib || "0");

  // O prestador emitente não repete nome/endereço (vêm do cadastro nacional).
  const prest = el("CNPJ", digits(issuer.cnpj)) + el("IM", issuer.im ? String(issuer.im).trim() : null) +
    group("regTrib", regTrib);

  const tomaXml = el(toma.tag, toma.value) + el("xNome", takerName);

  const cServ = el("cTribNac", cTribNac) + el("cTribMun", cTribMun || null) + el("cNBS", cNBS || null) +
    el("xDescServ", desc);
  const serv = group("locPrest", el("cLocPrestacao", municipio)) + group("cServ", cServ);

  const tribMun = el("tribISSQN", "1") + el("tpRetISSQN", "1") +
    (issuer.iss_aliquota_pct != null && issuer.iss_aliquota_pct !== "" ? el("pAliq", pct(issuer.iss_aliquota_pct)) : "");
  const hasTotTribSN = issuer.tot_trib_sn_pct != null && issuer.tot_trib_sn_pct !== "";
  // ME/EPP não pode mandar indTotTrib (Sefin E0712): precisa do % do Simples na nota (pTotTribSN).
  if (opSimpNac === "3" && !hasTotTribSN) {
    throw new DpsError("missing_tot_trib_sn", "ME/EPP precisa da alíquota do Simples na nota (pTotTribSN)");
  }
  const totTrib = hasTotTribSN && opSimpNac !== "1"
    ? el("pTotTribSN", pct(issuer.tot_trib_sn_pct))
    : el("indTotTrib", "0");
  const valores = group("vServPrest", el("vServ", money(p.valueCents))) +
    group("trib", group("tribMun", tribMun) + group("totTrib", totTrib));

  const competence = brDay(p.competence);
  const emitted = new Date(new Date(p.now).getTime() - 60 * 1000); // folga contra relógio adiantado
  const compDay = competence > brDay(emitted) ? brDay(emitted) : competence;

  const inf =
    el("tpAmb", tpAmb) +
    el("dhEmi", brDateTime(emitted)) +
    el("verAplic", VER_APLIC) +
    el("serie", serie) +
    el("nDPS", String(number)) +
    el("dCompet", compDay) +
    el("tpEmit", "1") +
    el("finNFSe", "0") +
    el("cLocEmi", municipio) +
    group("prest", prest) +
    group("toma", tomaXml) +
    el("indDest", "0") +
    group("serv", serv) +
    group("valores", valores);

  const xml = `<DPS xmlns="${NS}" versao="${VERSAO}"><infDPS Id="${id}">${inf}</infDPS></DPS>`;
  return { id, xml, signTag: "infDPS" };
}

/** Motivos de cancelamento (TSCodJustCanc): 1 erro na emissão, 2 serviço não prestado, 9 outros. */
const CANCEL_REASONS = new Set(["1", "2", "9"]);

/**
 * Pedido de registro de evento de cancelamento (e101101). Id = "PRE" + chave (50) + tipo do evento (6).
 */
function buildCancelEvent({ env, cnpj, accessKey, reasonCode = "9", reasonText, now }) {
  // Leiaute 1.02: a chave pode ter letra (ex.: "...0036Y81"), não só dígitos.
  const key = String(accessKey || "").trim();
  if (!/^[0-9A-Za-z]{50}$/.test(key)) throw new DpsError("invalid_access_key", "chave de acesso da NFS-e inválida");
  if (digits(cnpj).length !== 14) throw new DpsError("invalid_issuer_cnpj", "CNPJ do prestador inválido");
  const code = String(reasonCode);
  if (!CANCEL_REASONS.has(code)) throw new DpsError("invalid_reason", "motivo de cancelamento inválido");
  const text = String(reasonText || "").trim().slice(0, 255);
  if (text.length < 15) throw new DpsError("invalid_reason_text", "motivo do cancelamento precisa de 15 a 255 caracteres");
  const id = `PRE${key}101101`;
  const inf =
    el("tpAmb", env === "producao" ? "1" : "2") +
    el("verAplic", VER_APLIC) +
    el("dhEvento", brDateTime(new Date(new Date(now).getTime() - 60 * 1000))) +
    el("CNPJAutor", digits(cnpj)) +
    el("chNFSe", key) +
    group("e101101", el("xDesc", "Cancelamento de NFS-e") + el("cMotivo", code) + el("xMotivo", text));
  const xml = `<pedRegEvento xmlns="${NS}" versao="${VERSAO}"><infPedReg Id="${id}">${inf}</infPedReg></pedRegEvento>`;
  return { id, xml, signTag: "infPedReg" };
}

module.exports = { NS, VERSAO, DpsError, buildDps, buildCancelEvent, dpsId, brDateTime, brDay, money, esc, digits };
