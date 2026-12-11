// src/services/finance/nfse/NfseEmissionService.js
//
// Emissão automática de NFS-e pelo Emissor Nacional (Projeto B, fatia B11; mig 747). Fica atrás da chave
// `nfse_emissao_automatica` (Painel de Controle / aba Notas), que nasce DESLIGADA e é lida fail-closed.
//
// Fluxo da varredura (só com a chave ligada, o prestador completo, o certificado legível e NFSE_AMBIENTE=producao):
//   1. reserva uma linha PENDING com documento do tomador e categoria com código nacional (FOR UPDATE SKIP LOCKED),
//      fixa série + número da DPS (sequência) e marca SENDING — em transação curta, antes de falar com a Sefin;
//   2. se a linha já tinha DPS enviada antes (queda no meio), pergunta à Sefin pela DPS (GET /dps/{id}) antes de
//      reenviar: a retentativa nunca gera nota em dobro;
//   3. monta, assina e envia; sucesso → ISSUED com número, chave e XML; recusa (4xx) → ERROR com a mensagem;
//      falha de rede/5xx → continua PENDING com nova tentativa em 5 min, 10, 20… (8 tentativas, depois ERROR);
//   4. notas emitidas cuja venda foi estornada por inteiro (cancel_status = PENDING, marcado pelo
//      NfseQueueService.cancelIfFullyReversed) recebem o evento de cancelamento e ficam CANCELED.
//
// Em homologação (NFSE_AMBIENTE=homologacao, o padrão) a varredura NÃO roda: nota de teste não pode marcar venda real
// como emitida. O teste é pelo botão "Emitir nota de teste" (emitTest), que não mexe na fila.
//
// A exportação manual da B6 continua valendo: EXPORTED nunca é emitida aqui (o contador já cuidou dela).

const { createLogger } = require("../../../utils/logger");
const FeatureFlagService = require("../../FeatureFlagService");
const Dps = require("./dps");
const Sign = require("./xmlSign");
const { SefinClient, SefinError, envName, baseUrlFor } = require("./SefinClient");

const log = createLogger("NfseEmissionService");

const FLAG = "nfse_emissao_automatica";
const MAX_ATTEMPTS = 8;
const BATCH = 20;
const SENDING_STALE_MIN = 10;
const LOCK_KEY = 74711; // pg_advisory_lock da varredura (uma instância por vez)
const CANCEL_REASON_TEXT = "Venda estornada integralmente ao tomador; servico nao prestado.";

class NfseEmissionError extends Error {
  constructor(code, message, status = 400, extra = undefined) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

async function isOn() {
  try {
    const map = await FeatureFlagService.getMap();
    return map[FLAG] === true;
  } catch {
    return false;
  }
}

function digits(v) {
  return v == null ? "" : String(v).replace(/\D/g, "");
}

// ── Prestador ───────────────────────────────────────────────────────────────

const ISSUER_COLS = `cnpj, im, legal_name, municipio_ibge, op_simp_nac, reg_ap_trib_sn, reg_esp_trib,
  iss_aliquota_pct::float8 AS iss_aliquota_pct, tot_trib_sn_pct::float8 AS tot_trib_sn_pct,
  serie_homologacao, serie_producao, needs_accountant, updated_at`;

/** Linha do prestador; CNPJ e razão social caem na empresa do Simples do painel de contabilidade se vazios. */
async function getIssuer(db) {
  const { rows } = await db.query(`SELECT ${ISSUER_COLS} FROM public.tb_fin_nfse_issuer WHERE id = 1`);
  const issuer = rows[0] ? { ...rows[0] } : { op_simp_nac: "3", reg_ap_trib_sn: "1", reg_esp_trib: "0", serie_homologacao: "900", serie_producao: "1", needs_accountant: true };
  issuer.cnpj_source = issuer.cnpj ? "issuer" : null;
  if (!issuer.cnpj || !issuer.legal_name) {
    try {
      const { rows: cs } = await db.query(
        `SELECT name, cnpj FROM public.tb_acct_company WHERE deleted_at IS NULL AND regime = 'simples' ORDER BY name`
      );
      if (cs.length === 1) {
        if (!issuer.cnpj && cs[0].cnpj) { issuer.cnpj = cs[0].cnpj; issuer.cnpj_source = "accounting"; }
        if (!issuer.legal_name && cs[0].name) issuer.legal_name = cs[0].name;
      }
    } catch (err) {
      if (err.code !== "42P01" && err.code !== "42703") throw err;
    }
  }
  return issuer;
}

function optStr(v, max) {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

/** PUT do prestador (painel). Campos vazios ficam NULL (com aviso no painel). */
async function updateIssuer(db, body = {}) {
  const sets = [];
  const vals = [];
  const put = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  const bad = (code, msg) => new NfseEmissionError(code, msg, 400);

  if (body.cnpj !== undefined) {
    const d = digits(body.cnpj);
    if (d && d.length !== 14) throw bad("invalid_cnpj", "CNPJ precisa de 14 dígitos");
    put("cnpj", d || null);
  }
  const im = optStr(body.im, 15);
  if (im !== undefined) put("im", im);
  const name = optStr(body.legal_name, 300);
  if (name !== undefined) put("legal_name", name);
  if (body.municipio_ibge !== undefined) {
    const d = digits(body.municipio_ibge);
    if (d && d.length !== 7) throw bad("invalid_municipio", "código IBGE do município tem 7 dígitos");
    put("municipio_ibge", d || null);
  }
  const pick = (key, allowed, nullable) => {
    if (body[key] === undefined) return;
    const v = body[key] === null || body[key] === "" ? null : String(body[key]);
    if (v === null && !nullable) throw bad(`invalid_${key}`, `${key} obrigatório`);
    if (v !== null && !allowed.includes(v)) throw bad(`invalid_${key}`, `${key} deve ser ${allowed.join(", ")}`);
    put(key, v);
  };
  pick("op_simp_nac", ["1", "2", "3"], false);
  pick("reg_ap_trib_sn", ["1", "2", "3"], true);
  pick("reg_esp_trib", ["0", "1", "2", "3", "4", "5", "6", "9"], false);
  for (const key of ["iss_aliquota_pct", "tot_trib_sn_pct"]) {
    if (body[key] === undefined) continue;
    if (body[key] === null || body[key] === "") { put(key, null); continue; }
    const n = Number(String(body[key]).replace(",", "."));
    if (!Number.isFinite(n) || n < 0 || n >= 100) throw bad(`invalid_${key}`, "percentual entre 0 e 99,99");
    put(key, Math.round(n * 100) / 100);
  }
  for (const key of ["serie_homologacao", "serie_producao"]) {
    if (body[key] === undefined) continue;
    const d = digits(body[key]);
    if (!/^[0-9]{1,5}$/.test(d)) throw bad(`invalid_${key}`, "série com 1 a 5 dígitos");
    put(key, d);
  }
  if (body.needs_accountant !== undefined) {
    if (typeof body.needs_accountant !== "boolean") throw bad("invalid_needs_accountant", "needs_accountant é booleano");
    put("needs_accountant", body.needs_accountant);
  }
  if (!sets.length) throw bad("nothing_to_update", "nada para alterar");
  await db.query(`INSERT INTO public.tb_fin_nfse_issuer (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  await db.query(`UPDATE public.tb_fin_nfse_issuer SET ${sets.join(", ")}, updated_at = now() WHERE id = 1`, vals);
  return getIssuer(db);
}

// ── Certificado ─────────────────────────────────────────────────────────────

let certCache = { key: null, value: null };

/** { configured, ok, cert?, cnpj, notAfter, subject, error } — nunca devolve a chave ao painel. */
function certificate(env = process.env) {
  const key = `${env.NFSE_CERT_PATH || ""}|${(env.NFSE_CERT_PFX_BASE64 || "").length}|${env.NFSE_CERT_PASSWORD ? "p" : ""}`;
  if (certCache.key === key && certCache.value) return certCache.value;
  let value;
  try {
    const cert = Sign.loadFromEnv(env);
    if (!cert) value = { configured: false, ok: false, error: "certificado A1 não configurado (NFSE_CERT_PFX_BASE64 ou NFSE_CERT_PATH)" };
    else {
      const expired = cert.notAfter && cert.notAfter.getTime() < Date.now();
      value = {
        configured: true,
        ok: !expired,
        cert,
        cnpj: cert.cnpj,
        notAfter: cert.notAfter,
        subject: cert.subject,
        error: expired ? "certificado vencido" : null,
      };
    }
  } catch (err) {
    value = { configured: true, ok: false, error: err.message };
  }
  certCache = { key, value };
  return value;
}

function _resetCertCache() {
  certCache = { key: null, value: null };
}

// ── Prontidão ───────────────────────────────────────────────────────────────

/** O que falta para emitir. `blocking` impede ligar a chave e a varredura. */
async function readiness(db, { env = process.env } = {}) {
  const issuer = await getIssuer(db);
  const cert = certificate(env);
  const ambiente = envName(env);
  const blocking = [];
  const warnings = [];
  if (digits(issuer.cnpj).length !== 14) blocking.push({ code: "issuer_cnpj", label: "CNPJ do prestador" });
  if (!/^[0-9]{7}$/.test(digits(issuer.municipio_ibge))) blocking.push({ code: "issuer_municipio", label: "Município (código IBGE, 7 dígitos) — confirmar com o contador" });
  if (!issuer.im) warnings.push({ code: "issuer_im", label: "Inscrição municipal vazia (alguns municípios exigem)" });
  if (String(issuer.op_simp_nac || "3") === "3" && (issuer.tot_trib_sn_pct == null || issuer.tot_trib_sn_pct === "")) {
    blocking.push({ code: "issuer_tot_trib_sn", label: "ME/EPP: alíquota do Simples na nota (a Sefin recusa sem ela, E0712) — confirmar com o contador" });
  }
  if (issuer.needs_accountant) warnings.push({ code: "issuer_provisional", label: "Dados do prestador ainda não confirmados pelo contador" });
  if (!cert.configured) blocking.push({ code: "cert_missing", label: "Certificado A1 (NFSE_CERT_PFX_BASE64 + NFSE_CERT_PASSWORD)" });
  else if (!cert.ok) blocking.push({ code: "cert_invalid", label: `Certificado: ${cert.error}` });
  else if (cert.cnpj && digits(issuer.cnpj) && cert.cnpj !== digits(issuer.cnpj)) {
    blocking.push({ code: "cert_cnpj_mismatch", label: `O certificado é do CNPJ ${cert.cnpj}, diferente do prestador` });
  }

  const { rows: streams } = await db.query(
    `SELECT s.revenue_stream, s.label, s.nfse_service_code, s.nfse_municipal_code, s.nfse_nbs_code, s.needs_accountant,
            (SELECT count(*) FROM public.tb_fin_nfse_queue q JOIN public.tb_fin_ledger l ON l.id_ledger = q.id_ledger
              WHERE l.revenue_stream = s.revenue_stream AND q.status = 'PENDING')::int AS pending
       FROM public.tb_tax_stream s ORDER BY s.revenue_stream`
  );
  const streamInfo = streams.map((s) => ({
    revenueStream: s.revenue_stream,
    label: s.label,
    nationalCode: s.nfse_service_code,
    municipalCode: s.nfse_municipal_code,
    nbsCode: s.nfse_nbs_code,
    needsAccountant: s.needs_accountant,
    pending: s.pending,
    ok: /^[0-9]{6}$/.test(digits(s.nfse_service_code)),
  }));
  for (const s of streamInfo) {
    if (!s.ok && s.pending > 0) warnings.push({ code: "stream_code", label: `Categoria "${s.label}" sem código de tributação nacional (6 dígitos): ${s.pending} nota(s) esperando` });
  }
  if (!streamInfo.some((s) => s.ok)) blocking.push({ code: "no_service_code", label: "Nenhuma categoria com código de tributação nacional (cTribNac)" });

  return {
    ready: blocking.length === 0,
    blocking,
    warnings,
    ambiente,
    baseUrl: baseUrlFor(ambiente, env),
    signAlg: String(env.NFSE_SIGN_ALG || "sha256").toLowerCase(),
    issuer,
    certificate: { configured: cert.configured, ok: cert.ok, cnpj: cert.cnpj || null, notAfter: cert.notAfter || null, subject: cert.subject || null, error: cert.error || null },
    streams: streamInfo,
  };
}

// ── Montagem de uma linha ───────────────────────────────────────────────────

const ROW_SQL = `
  SELECT q.*, l.occurred_at, l.flow_type, l.revenue_stream, l.buyer_user_id,
         l.platform_gross_revenue_cents::bigint AS base_cents,
         COALESCE((SELECT -SUM(x.platform_gross_revenue_cents) FROM public.tb_fin_ledger x
                    WHERE x.reverses_id_ledger = l.id_ledger), 0)::bigint AS reversed_cents,
         s.label AS stream_label, s.nfse_service_code, s.nfse_municipal_code, s.nfse_nbs_code
    FROM public.tb_fin_nfse_queue q
    JOIN public.tb_fin_ledger l ON l.id_ledger = q.id_ledger
    LEFT JOIN public.tb_tax_stream s ON s.revenue_stream = l.revenue_stream`;

async function takerNameOf(db, row) {
  if (row.taker_name) return row.taker_name;
  if (!row.buyer_user_id) return null;
  try {
    const { rows } = await db.query("SELECT nome FROM public.tb_user WHERE id_user = $1", [row.buyer_user_id]);
    return (rows[0] && rows[0].nome) || null;
  } catch {
    return null;
  }
}

function describeService(row) {
  const label = row.stream_label || row.revenue_stream;
  return `${label}. Referência ${row.flow_type} #${row.id_ledger}.`;
}

function buildForRow(row, { issuer, ambiente, serie, number, takerName, now }) {
  return Dps.buildDps({
    env: ambiente,
    issuer,
    serie,
    number,
    taker: { doc: row.taker_doc, name: takerName },
    service: {
      nationalCode: row.nfse_service_code,
      municipalCode: row.nfse_municipal_code,
      nbsCode: row.nfse_nbs_code,
      description: describeService(row),
    },
    valueCents: Number(row.base_cents) - Number(row.reversed_cents),
    competence: row.occurred_at,
    now,
  });
}

// ── Reserva (transação curta) ───────────────────────────────────────────────

async function withTx(pool, fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** Reserva a próxima linha emitível e fixa a DPS. Devolve a linha (com dps_*) ou null. */
async function claimNext(pool, { issuer, ambiente }) {
  return withTx(pool, async (c) => {
    const { rows } = await c.query(
      `${ROW_SQL}
        WHERE q.status = 'PENDING'
          AND q.taker_doc IS NOT NULL
          AND regexp_replace(COALESCE(s.nfse_service_code, ''), '[^0-9]', '', 'g') ~ '^[0-9]{6}$'
          AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= now())
          AND (q.emission_state IS NULL OR q.emission_state = 'RETRY'
               OR (q.emission_state = 'SENDING' AND q.last_attempt_at < now() - interval '${SENDING_STALE_MIN} minutes'))
        ORDER BY q.id_nfse
        LIMIT 1
        FOR UPDATE OF q SKIP LOCKED`
    );
    const row = rows[0];
    if (!row) return null;
    const wasSent = !!row.dps_id && row.emission_env === ambiente && Number(row.emission_attempts) > 0;
    let { dps_id, dps_serie, dps_number } = row;
    if (!dps_id || row.emission_env !== ambiente) {
      const serie = ambiente === "producao" ? issuer.serie_producao : issuer.serie_homologacao;
      const { rows: n } = await c.query("SELECT nextval('public.seq_fin_nfse_dps_number')::bigint AS n");
      dps_number = Number(n[0].n);
      dps_serie = serie;
      dps_id = Dps.dpsId({ municipio: issuer.municipio_ibge, cnpj: issuer.cnpj, serie, number: dps_number });
    }
    const { rows: upd } = await c.query(
      `UPDATE public.tb_fin_nfse_queue
          SET dps_id = $2, dps_serie = $3, dps_number = $4, emission_env = $5, emission_state = 'SENDING',
              emission_attempts = emission_attempts + 1, last_attempt_at = now(), updated_at = now()
        WHERE id_nfse = $1
        RETURNING emission_attempts`,
      [row.id_nfse, dps_id, dps_serie, dps_number, ambiente]
    );
    return { ...row, dps_id, dps_serie, dps_number, emission_attempts: upd[0].emission_attempts, wasSent };
  });
}

async function markIssued(db, id, out) {
  const { rows } = await db.query(
    `UPDATE public.tb_fin_nfse_queue
        SET status = 'ISSUED', emission_state = 'DONE', nfse_number = $2, access_key = $3,
            issued_at = COALESCE($4::timestamptz, now()), processed_at = COALESCE($4::timestamptz, now()),
            nfse_xml = $5, error = NULL, next_attempt_at = NULL, updated_at = now()
      WHERE id_nfse = $1 AND status = 'PENDING'
      RETURNING *`,
    [id, out.number || null, out.accessKey, out.processedAt || null, out.nfseXml || null]
  );
  return rows[0] || null;
}

async function markRejected(db, id, message) {
  await db.query(
    `UPDATE public.tb_fin_nfse_queue
        SET status = 'ERROR', emission_state = 'REJECTED', error = $2, next_attempt_at = NULL, updated_at = now()
      WHERE id_nfse = $1 AND status = 'PENDING'`,
    [id, String(message).slice(0, 1000)]
  );
}

async function markRetry(db, id, attempts, message) {
  if (attempts >= MAX_ATTEMPTS) {
    return markRejected(db, id, `${MAX_ATTEMPTS} tentativas sem resposta da Sefin: ${message}`);
  }
  const minutes = Math.min(5 * 2 ** (attempts - 1), 6 * 60);
  await db.query(
    `UPDATE public.tb_fin_nfse_queue
        SET emission_state = 'RETRY', error = $2, next_attempt_at = now() + ($3 || ' minutes')::interval, updated_at = now()
      WHERE id_nfse = $1 AND status = 'PENDING'`,
    [id, `tentativa ${attempts}: ${String(message).slice(0, 900)}`, String(minutes)]
  );
}

/** Emite uma linha já reservada. Devolve { id, result: 'issued'|'rejected'|'retry', ... }. */
async function emitClaimed(db, row, { client, cert, issuer, ambiente, now = new Date() }) {
  const id = Number(row.id_nfse);
  try {
    if (row.wasSent) {
      // Já mandamos esta DPS antes: se virou nota, só busca (nunca reenvia em dobro).
      const key = await client.accessKeyByDps(row.dps_id);
      if (key) {
        const out = await client.getNfse(key);
        await markIssued(db, id, { ...out, accessKey: out.accessKey || key });
        return { id, result: "issued", recovered: true, accessKey: key };
      }
    }
    const takerName = await takerNameOf(db, row);
    const dps = buildForRow(row, { issuer, ambiente, serie: row.dps_serie, number: row.dps_number, takerName, now });
    if (dps.id !== row.dps_id) throw new Dps.DpsError("dps_id_changed", "dados do prestador mudaram depois da reserva da DPS");
    const signed = Sign.signXml(dps.xml, { tag: dps.signTag, id: dps.id }, cert);
    const out = await client.emit(signed);
    if (!out.accessKey) throw new SefinError("transient", "a Sefin respondeu sem chave de acesso");
    await markIssued(db, id, out);
    return { id, result: "issued", accessKey: out.accessKey, number: out.number };
  } catch (err) {
    if (err instanceof Dps.DpsError || err instanceof Sign.CertError) {
      await markRejected(db, id, err.message);
      return { id, result: "rejected", error: err.message };
    }
    if (err instanceof SefinError && err.kind !== "transient") {
      await markRejected(db, id, err.message);
      return { id, result: "rejected", error: err.message };
    }
    await markRetry(db, id, Number(row.emission_attempts), err.message);
    return { id, result: "retry", error: err.message };
  }
}

// ── Cancelamento ────────────────────────────────────────────────────────────

async function cancelIssued(db, row, { client, cert, issuer, ambiente, now = new Date() }) {
  const id = Number(row.id_nfse);
  try {
    const evt = Dps.buildCancelEvent({ env: ambiente, cnpj: issuer.cnpj, accessKey: row.access_key, reasonCode: "9", reasonText: CANCEL_REASON_TEXT, now });
    const signed = Sign.signXml(evt.xml, { tag: evt.signTag, id: evt.id }, cert);
    await client.registerEvent(row.access_key, signed);
    await db.query(
      `UPDATE public.tb_fin_nfse_queue
          SET status = 'CANCELED', cancel_status = 'DONE', canceled_at = now(), cancel_error = NULL, updated_at = now()
        WHERE id_nfse = $1 AND cancel_status = 'PENDING'`,
      [id]
    );
    return { id, result: "canceled" };
  } catch (err) {
    const transient = err instanceof SefinError && err.kind === "transient";
    await db.query(
      `UPDATE public.tb_fin_nfse_queue
          SET cancel_status = $2, cancel_error = $3, updated_at = now()
        WHERE id_nfse = $1 AND cancel_status = 'PENDING'`,
      [id, transient ? "PENDING" : "ERROR", String(err.message).slice(0, 1000)]
    );
    return { id, result: transient ? "cancel_retry" : "cancel_error", error: err.message };
  }
}

// ── Varredura ───────────────────────────────────────────────────────────────

/**
 * @param pool  pool do pg (precisa de connect() para a reserva)
 * @param deps  { client?, env?, now?, force? } — client injetável nos testes
 */
async function sweep(pool, deps = {}) {
  const env = deps.env || process.env;
  if (!(await isOn())) return { skipped: "off" };
  const ambiente = envName(env);
  if (ambiente !== "producao" && !deps.allowHomologacao) return { skipped: "homologacao" };
  const ready = await readiness(pool, { env });
  if (!ready.ready) return { skipped: "not_ready", blocking: ready.blocking.map((b) => b.code) };
  const certInfo = certificate(env);
  const client = deps.client || new SefinClient({ envName: ambiente, cert: certInfo.cert, baseUrl: baseUrlFor(ambiente, env) });
  const issuer = ready.issuer;

  // Trava de sessão: precisa do MESMO cliente para travar e destravar.
  const lockClient = await pool.connect();
  let locked = false;
  try {
    const lock = await lockClient.query("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    locked = !!(lock.rows[0] && lock.rows[0].ok);
  } catch {
    locked = false;
  }
  if (!locked) { lockClient.release(); return { skipped: "locked" }; }
  const results = [];
  try {
    for (let i = 0; i < BATCH; i++) {
      const row = await claimNext(pool, { issuer, ambiente });
      if (!row) break;
      results.push(await emitClaimed(pool, row, { client, cert: certInfo.cert, issuer, ambiente, now: deps.now || new Date() }));
    }
    const { rows: toCancel } = await pool.query(
      `SELECT id_nfse, access_key FROM public.tb_fin_nfse_queue
        WHERE cancel_status = 'PENDING' AND access_key IS NOT NULL AND emission_env = $1
        ORDER BY id_nfse LIMIT ${BATCH}`,
      [ambiente]
    );
    for (const row of toCancel) {
      results.push(await cancelIssued(pool, row, { client, cert: certInfo.cert, issuer, ambiente, now: deps.now || new Date() }));
    }
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    lockClient.release();
  }
  const count = (r) => results.filter((x) => x.result === r).length;
  return {
    ambiente,
    issued: count("issued"),
    rejected: count("rejected"),
    retry: count("retry"),
    canceled: count("canceled"),
    cancelErrors: count("cancel_error") + count("cancel_retry"),
    results,
  };
}

// ── Nota de teste em homologação ────────────────────────────────────────────

/**
 * Emite UMA nota na produção restrita a partir de uma linha da fila (ou só com tomador informado), SEM mexer na
 * fila. Opcionalmente cancela logo em seguida. Recusa em produção.
 */
async function emitTest(pool, { idNfse = null, takerDoc = null, takerName = null, cancel = false } = {}, deps = {}) {
  const env = deps.env || process.env;
  const ambiente = envName(env);
  if (ambiente !== "homologacao") throw new NfseEmissionError("not_homologacao", "nota de teste só com NFSE_AMBIENTE=homologacao", 409);
  const ready = await readiness(pool, { env });
  if (!ready.ready) throw new NfseEmissionError("not_ready", "faltam dados para emitir", 409, { blocking: ready.blocking });
  const certInfo = certificate(env);
  const client = deps.client || new SefinClient({ envName: ambiente, cert: certInfo.cert, baseUrl: baseUrlFor(ambiente, env) });
  const issuer = ready.issuer;

  let row;
  if (idNfse) {
    const { rows } = await pool.query(`${ROW_SQL} WHERE q.id_nfse = $1`, [Number(idNfse)]);
    row = rows[0];
    if (!row) throw new NfseEmissionError("not_found", "nota não encontrada na fila", 404);
  } else {
    const stream = ready.streams.find((s) => s.ok);
    row = {
      id_ledger: 0, flow_type: "teste_homologacao", revenue_stream: stream.revenueStream, stream_label: stream.label,
      nfse_service_code: stream.nationalCode, nfse_municipal_code: stream.municipalCode, nfse_nbs_code: stream.nbsCode,
      base_cents: 100, reversed_cents: 0, occurred_at: new Date(), taker_doc: null, taker_name: null,
    };
  }
  if (takerDoc) row = { ...row, taker_doc: digits(takerDoc), taker_name: takerName || row.taker_name };
  if (!row.taker_doc) throw new NfseEmissionError("missing_taker_doc", "informe o CPF/CNPJ do tomador do teste");

  const { rows: n } = await pool.query("SELECT nextval('public.seq_fin_nfse_dps_number')::bigint AS n");
  const name = takerName || (await takerNameOf(pool, row)) || "TOMADOR DE TESTE";
  const now = deps.now || new Date();
  let dps;
  try {
    dps = buildForRow(row, { issuer, ambiente, serie: issuer.serie_homologacao, number: Number(n[0].n), takerName: name, now });
  } catch (err) {
    throw new NfseEmissionError(err.code || "dps_invalid", err.message, 400);
  }
  const signed = Sign.signXml(dps.xml, { tag: dps.signTag, id: dps.id }, certInfo.cert);
  const out = { dpsId: dps.id, ambiente };
  try {
    const nf = await client.emit(signed);
    Object.assign(out, { ok: true, accessKey: nf.accessKey, number: nf.number, processedAt: nf.processedAt, alerts: nf.alerts });
  } catch (err) {
    Object.assign(out, { ok: false, error: err.message, kind: err.kind || null, codes: err.codes || [] });
  }
  if (out.ok && cancel && out.accessKey) {
    try {
      const evt = Dps.buildCancelEvent({ env: ambiente, cnpj: issuer.cnpj, accessKey: out.accessKey, reasonCode: "1", reasonText: "Nota de teste em producao restrita (homologacao).", now });
      await client.registerEvent(out.accessKey, Sign.signXml(evt.xml, { tag: evt.signTag, id: evt.id }, certInfo.cert));
      out.canceled = true;
    } catch (err) {
      out.canceled = false;
      out.cancelError = err.message;
    }
  }
  log.info("nfse.test", { ok: out.ok, dpsId: out.dpsId, number: out.number || null, error: out.error || null });
  return out;
}

// ── Painel ──────────────────────────────────────────────────────────────────

async function status(db, { env = process.env } = {}) {
  const [on, ready] = await Promise.all([isOn(), readiness(db, { env })]);
  const { rows } = await db.query(
    `SELECT
        count(*) FILTER (WHERE status = 'PENDING' AND taker_doc IS NOT NULL)::int AS pending_ready,
        count(*) FILTER (WHERE status = 'PENDING' AND emission_state = 'RETRY')::int AS retrying,
        count(*) FILTER (WHERE status = 'ERROR')::int AS errors,
        count(*) FILTER (WHERE status = 'ISSUED' AND access_key IS NOT NULL)::int AS issued_api,
        count(*) FILTER (WHERE cancel_status = 'PENDING')::int AS cancel_pending,
        count(*) FILTER (WHERE cancel_status = 'ERROR')::int AS cancel_errors
       FROM public.tb_fin_nfse_queue`
  );
  return {
    on,
    sweeperActive: on && ready.ready && ready.ambiente === "producao",
    ...ready,
    counts: rows[0],
  };
}

/** Liga/desliga a chave. Ligar exige prontidão completa. */
async function setSwitch(db, on, { env = process.env } = {}) {
  if (typeof on !== "boolean") throw new NfseEmissionError("invalid_on", "on é booleano");
  if (on) {
    const ready = await readiness(db, { env });
    if (!ready.ready) throw new NfseEmissionError("not_ready", "faltam dados para ligar a emissão", 409, { blocking: ready.blocking });
  }
  const { rowCount } = await db.query(
    `UPDATE public.tb_feature_flag SET is_enabled = $2 WHERE flag_key = $1`,
    [FLAG, on]
  );
  if (!rowCount) throw new NfseEmissionError("flag_missing", "chave nfse_emissao_automatica não existe (mig 747)", 500);
  FeatureFlagService.invalidate();
  return status(db, { env });
}

/** Reenviar: nota com erro volta para PENDING (emissão) ou cancelamento com erro volta para PENDING. */
async function retry(db, idNfse) {
  const id = Number(idNfse);
  if (!Number.isSafeInteger(id) || id < 1) throw new NfseEmissionError("invalid_id", "id inválido");
  const { rows } = await db.query(
    `UPDATE public.tb_fin_nfse_queue
        SET status = CASE WHEN status = 'ERROR' THEN 'PENDING' ELSE status END,
            emission_state = CASE WHEN status = 'ERROR' THEN NULL ELSE emission_state END,
            emission_attempts = CASE WHEN status = 'ERROR' THEN 0 ELSE emission_attempts END,
            error = CASE WHEN status = 'ERROR' THEN NULL ELSE error END,
            next_attempt_at = NULL,
            cancel_status = CASE WHEN cancel_status = 'ERROR' THEN 'PENDING' ELSE cancel_status END,
            cancel_error = CASE WHEN cancel_status = 'ERROR' THEN NULL ELSE cancel_error END,
            updated_at = now()
      WHERE id_nfse = $1 AND (status = 'ERROR' OR cancel_status = 'ERROR')
      RETURNING id_nfse, status, cancel_status, taker_doc`,
    [id]
  );
  if (!rows.length) throw new NfseEmissionError("not_retryable", "só nota com erro (emissão ou cancelamento) pode ser reenviada", 409);
  return rows[0];
}

let sweepTimer = null;
function startSweeper() {
  if (sweepTimer) return;
  const pool = require("../../../databases");
  const tick = async () => {
    try {
      const r = await sweep(pool);
      if (!r.skipped && (r.issued || r.rejected || r.retry || r.canceled || r.cancelErrors)) {
        log.info("nfse.sweep", { issued: r.issued, rejected: r.rejected, retry: r.retry, canceled: r.canceled, cancelErrors: r.cancelErrors });
      }
    } catch (err) {
      log.warn("nfse.sweep_fail", { message: err?.message });
    }
    // Entrega ao cliente (B12): depois da emissão e em try/catch próprio — roda mesmo com a chave desligada, para
    // a nota já emitida não ficar sem aviso, e uma falha aqui nunca volta a nota de ISSUED.
    try {
      const d = await require("./NfseDeliveryService").deliverPending(pool);
      if (d.sent || d.failed || d.retry) log.info("nfse.delivery", { sent: d.sent, failed: d.failed, retry: d.retry, skipped: d.skipped });
    } catch (err) {
      log.warn("nfse.delivery_fail", { message: err?.message });
    }
  };
  sweepTimer = setInterval(tick, 5 * 60 * 1000);
  sweepTimer.unref?.();
  setTimeout(tick, 3 * 60 * 1000).unref?.();
}

module.exports = {
  FLAG,
  MAX_ATTEMPTS,
  NfseEmissionError,
  isOn,
  getIssuer,
  updateIssuer,
  certificate,
  readiness,
  claimNext,
  emitClaimed,
  cancelIssued,
  sweep,
  emitTest,
  status,
  setSwitch,
  retry,
  startSweeper,
  _resetCertCache,
};
