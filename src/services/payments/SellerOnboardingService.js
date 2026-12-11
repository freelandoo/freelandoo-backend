// src/services/payments/SellerOnboardingService.js
// A CONTA DE RECEBIMENTO de quem vende (Projeto A, fatia A4).
//
// Dinheiro de outra pessoa cai na subconta DELA, em garantia; a plataforma só
// recebe a comissão. Este serviço cuida do cadastro dessa subconta:
//   1. cria a subconta com os dados do titular (a pessoa da conta, 18+);
//   2. liga a garantia (Conta Escrow) com prazo folgado — quem libera no dia 8
//      é o EscrowGuard, o prazo do gateway é só a rede de segurança (sonda S2:
//      30 aceito, máximo 45);
//   3. cadastra o NOSSO aviso na subconta (sem ele, as cobranças dela são
//      pagas e ninguém aqui fica sabendo);
//   4. acompanha a análise de documentos (KYC): pelo aviso ACCOUNT_STATUS_* e,
//      de reserva, consultando quando a pessoa abre a página.
//
// ⚠️ Só recebe quem está APROVADO E com a garantia ligada (`canReceive`). Uma
// cobrança numa subconta sem garantia cairia livre na mão do vendedor no ato.
//
// ⚠️ A chave da subconta só circula SELADA. Nada aqui a abre; nada aqui a
// devolve em resposta.

const pool = require("../../databases");
const { createLogger } = require("../../utils/logger");
const { isValidCnpj } = require("../../utils/companyNormalize");

const log = createLogger("SellerOnboardingService");

const MIN_AGE = 18;
const DEFAULT_ESCROW_DAYS = 30;
const STATUS_STALE_MS = 60_000;
const COMPANY_TYPES = Object.freeze(["MEI", "LIMITED", "INDIVIDUAL", "ASSOCIATION"]);

class OnboardingError extends Error {
  constructor(message, statusCode = 400, code = null) {
    super(message);
    this.name = "OnboardingError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

// ─────────────────────────────── Puros ──────────────────────────────────────

function digits(s) {
  return String(s === null || s === undefined ? "" : s).replace(/\D+/g, "");
}

function isValidCpf(raw) {
  const c = digits(raw);
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
  const dv = (len) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(c[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return dv(9) === Number(c[9]) && dv(10) === Number(c[10]);
}

/** Idade em anos completos na data `now` (data de nascimento AAAA-MM-DD ou Date). */
function ageAt(birth, now = new Date()) {
  if (!birth) return null;
  const b = birth instanceof Date ? birth : new Date(`${String(birth).slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(b.getTime())) return null;
  let age = now.getUTCFullYear() - b.getUTCFullYear();
  const m = now.getUTCMonth() - b.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < b.getUTCDate())) age--;
  return age;
}

function isoDate(d) {
  if (!d) return null;
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

// CPF 12345678901 → ***.456.789-** ; CNPJ: só o bloco da filial (0001) aparece.
function maskDoc(type, num) {
  const n = digits(num);
  if (type === "CPF" && n.length === 11) return `***.${n.slice(3, 6)}.${n.slice(6, 9)}-**`;
  if (type === "CNPJ" && n.length === 14) return `**.***.***/${n.slice(8, 12)}-**`;
  return null;
}

/**
 * As quatro partes da análise → o resumo que o backend lê.
 * APPROVED só quando a análise GERAL aprova. Documento faltando/recusado =
 * AWAITING_DOCS (a pessoa tem o que fazer); o resto = PENDING (esperar).
 */
function summarizeKyc(kyc) {
  const k = kyc || {};
  const general = String(k.general || "").toUpperCase();
  const docs = String(k.documentation || "").toUpperCase();
  if (general === "APPROVED") return "APPROVED";
  if (general === "REJECTED") return "REJECTED";
  if (["NOT_SENT", "PENDING", "REJECTED"].includes(docs)) return "AWAITING_DOCS";
  return "PENDING";
}

/**
 * Aviso ACCOUNT_STATUS_<PARTE>_<SITUAÇÃO> → { part, status }.
 * O corpo traz `accountStatus` com as partes; quando não traz, o nome do evento
 * basta para a parte que ele anuncia.
 */
const EVENT_PARTS = Object.freeze({
  GENERAL_APPROVAL: "general",
  DOCUMENT: "documentation",
  COMMERCIAL_INFO: "commercialInfo",
  BANK_ACCOUNT_INFO: "bankAccountInfo",
});
function partFromEvent(name) {
  const m = /^ACCOUNT_STATUS_(GENERAL_APPROVAL|DOCUMENT|COMMERCIAL_INFO|BANK_ACCOUNT_INFO)_(APPROVED|REJECTED|PENDING|AWAITING_APPROVAL)$/.exec(
    String(name || "").toUpperCase()
  );
  return m ? { part: EVENT_PARTS[m[1]], status: m[2] } : null;
}

function cleanKyc(src) {
  const s = src || {};
  const pick = (v) => (typeof v === "string" && /^[A-Z_]{1,40}$/.test(v) ? v : null);
  return {
    commercialInfo: pick(s.commercialInfo),
    bankAccountInfo: pick(s.bankAccountInfo),
    documentation: pick(s.documentation),
    general: pick(s.general),
  };
}

function mergeKyc(base, patch) {
  const out = { ...cleanKyc(base) };
  for (const [k, v] of Object.entries(cleanKyc(patch))) if (v) out[k] = v;
  return out;
}

/** Valida o formulário. Devolve os campos limpos ou lança 422 com o campo. */
function validateForm(input, user) {
  const f = input || {};
  const bad = (field, msg) => {
    throw new OnboardingError(msg, 422, `invalid_${field}`);
  };

  const docType = String(f.docType || "CPF").toUpperCase();
  if (docType !== "CPF" && docType !== "CNPJ") bad("doc_type", "Tipo de documento inválido.");

  let docNumber;
  let companyType;
  if (docType === "CPF") {
    // O CPF é o do TITULAR, já guardado na conta: não se digita outro aqui.
    docNumber = digits(user.cpf);
    if (!isValidCpf(docNumber)) throw new OnboardingError("Cadastre seu CPF na conta antes.", 409, "cpf_required");
  } else {
    docNumber = digits(f.cnpj);
    if (!isValidCnpj(docNumber)) bad("cnpj", "CNPJ inválido.");
    companyType = String(f.companyType || "").toUpperCase();
    if (!COMPANY_TYPES.includes(companyType)) bad("company_type", "Tipo de empresa inválido.");
  }

  const name = String(f.name || user.nome || "").trim();
  if (name.length < 3 || name.length > 160) bad("name", "Nome inválido.");
  const email = String(f.email || user.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) bad("email", "E-mail inválido.");
  const mobilePhone = digits(f.mobilePhone || user.telefone);
  if (mobilePhone.length !== 11) bad("mobile_phone", "Celular inválido (DDD + 9 dígitos).");
  const postalCode = digits(f.postalCode);
  if (postalCode.length !== 8) bad("postal_code", "CEP inválido.");
  const address = String(f.address || "").trim();
  if (address.length < 3 || address.length > 200) bad("address", "Endereço inválido.");
  const addressNumber = String(f.addressNumber || "").trim();
  if (!addressNumber || addressNumber.length > 20) bad("address_number", "Número inválido.");
  const complement = String(f.complement || "").trim().slice(0, 100) || undefined;
  const province = String(f.province || "").trim();
  if (province.length < 2 || province.length > 120) bad("province", "Bairro inválido.");
  const incomeValueCents = Number(f.incomeValueCents);
  if (!Number.isInteger(incomeValueCents) || incomeValueCents < 100 || incomeValueCents > 100_000_000_00) {
    bad("income", "Renda ou faturamento mensal inválido.");
  }

  return {
    docType,
    docNumber,
    companyType,
    name,
    email,
    mobilePhone,
    postalCode,
    address,
    addressNumber,
    complement,
    province,
    incomeValueCents,
  };
}

function webhookUrl(env = process.env) {
  const explicit = String(env.ASAAS_WEBHOOK_URL || "").trim();
  if (explicit) return /^https:\/\//.test(explicit) ? explicit : null;
  const base = String(env.BASE_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : ""))
    .trim()
    .replace(/\/+$/, "");
  if (!/^https:\/\//.test(base)) return null;
  return `${base}/webhooks/asaas`;
}

function escrowDays(env = process.env) {
  const n = Number(env.ASAAS_ESCROW_DAYS_TO_EXPIRE);
  return Number.isInteger(n) && n >= 8 && n <= 45 ? n : DEFAULT_ESCROW_DAYS;
}

// ─────────────────────────────── Serviço ────────────────────────────────────

function defaultDeps() {
  return {
    pool,
    rail: () => require("../../integrations/payments/index").escrowRail(),
    env: process.env,
    now: () => new Date(),
  };
}

const ACCOUNT_COLS = `id_user, asaas_account_id, asaas_wallet_id, asaas_api_key_enc, asaas_status, escrow_enabled,
  escrow_days_to_expire, doc_number, doc_type, birth_date, asaas_kyc, asaas_status_checked_at, asaas_webhook_id`;

function createSellerOnboardingService(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const rail = () => deps.rail();

  async function loadAccount(db, userId, { forUpdate = false } = {}) {
    const { rows } = await db.query(
      `SELECT ${ACCOUNT_COLS} FROM public.tb_seller_account WHERE id_user = $1${forUpdate ? " FOR UPDATE" : ""}`,
      [userId]
    );
    return rows[0] || null;
  }

  async function loadUser(db, userId) {
    const { rows } = await db.query(
      `SELECT id_user, nome, email, cpf, data_nascimento, telefone FROM public.tb_user WHERE id_user = $1`,
      [userId]
    );
    return rows[0] || null;
  }

  async function balances(db, userId) {
    const { rows } = await db.query(
      `SELECT
         COALESCE(SUM(amount_cents - platform_fee_cents) FILTER (WHERE status = 'HELD'), 0)::bigint     AS held,
         COALESCE(SUM(amount_cents - platform_fee_cents) FILTER (WHERE status = 'DISPUTED'), 0)::bigint AS disputed,
         COALESCE(SUM(amount_cents - platform_fee_cents) FILTER (WHERE status = 'RELEASED'), 0)::bigint AS released,
         MIN(release_at) FILTER (WHERE status = 'HELD') AS next_release
       FROM public.tb_escrow_hold WHERE seller_user_id = $1`,
      [userId]
    );
    const { rows: holds } = await db.query(
      `SELECT flow_type, (amount_cents - platform_fee_cents)::bigint AS net, status, release_at
         FROM public.tb_escrow_hold
        WHERE seller_user_id = $1 AND status IN ('HELD','DISPUTED')
        ORDER BY release_at ASC LIMIT 20`,
      [userId]
    );
    const r = rows[0] || {};
    return {
      heldCents: Number(r.held || 0),
      disputedCents: Number(r.disputed || 0),
      releasedCents: Number(r.released || 0),
      nextReleaseAt: r.next_release ? new Date(r.next_release).toISOString() : null,
      holds: holds.map((h) => ({
        flowType: h.flow_type,
        amountCents: Number(h.net),
        status: h.status,
        releaseAt: new Date(h.release_at).toISOString(),
      })),
    };
  }

  function canReceive(acc) {
    return !!(acc && acc.asaas_account_id && acc.asaas_status === "APPROVED" && acc.escrow_enabled);
  }

  async function saveKyc(db, userId, kyc) {
    const clean = cleanKyc(kyc);
    const status = summarizeKyc(clean);
    await db.query(
      `UPDATE public.tb_seller_account
          SET asaas_kyc = $2::jsonb, asaas_status = $3, asaas_status_checked_at = $4, updated_at = now()
        WHERE id_user = $1 AND (asaas_status IS DISTINCT FROM 'BLOCKED')`,
      [userId, JSON.stringify(clean), status, deps.now()]
    );
    return status;
  }

  /** Liga a garantia se ainda não está. Falha não derruba: fica para a próxima leitura. */
  async function ensureEscrow(db, acc) {
    if (!acc || !acc.asaas_account_id || acc.escrow_enabled) return acc && acc.escrow_enabled;
    const days = escrowDays(deps.env);
    try {
      const r = await rail().configureEscrow(acc.asaas_account_id, { daysToExpire: days });
      if (!r || r.enabled === false) return false;
      await db.query(
        `UPDATE public.tb_seller_account SET escrow_enabled = true, escrow_days_to_expire = $2, updated_at = now()
          WHERE id_user = $1`,
        [acc.id_user, r.daysToExpire || days]
      );
      acc.escrow_enabled = true;
      acc.escrow_days_to_expire = r.daysToExpire || days;
      return true;
    } catch (err) {
      log.warn("escrow.configure_later", { code: (err && (err.code || err.statusCode)) || null });
      return false;
    }
  }

  /** Cadastra o aviso na subconta se ainda não está (e se este ambiente tem URL + token). */
  async function ensureWebhook(db, acc) {
    if (!acc || !acc.asaas_account_id || acc.asaas_webhook_id) return !!(acc && acc.asaas_webhook_id);
    const url = webhookUrl(deps.env);
    const token = String(deps.env.ASAAS_WEBHOOK_TOKEN || "").trim();
    if (!url || !token) return false; // ambiente sem aviso: a consulta na página cobre o KYC
    try {
      const r = await rail().registerSellerWebhook({ sellerApiKeyEnc: acc.asaas_api_key_enc, url, authToken: token });
      const id = (r && r.id) || "registered";
      await db.query(
        `UPDATE public.tb_seller_account SET asaas_webhook_id = $2, updated_at = now() WHERE id_user = $1`,
        [acc.id_user, id]
      );
      acc.asaas_webhook_id = id;
      return true;
    } catch (err) {
      log.warn("webhook.register_later", { code: (err && (err.code || err.statusCode)) || null });
      return false;
    }
  }

  /** Lê a situação no gateway (se velha) + documentos pendentes. Erros viram "sem novidade". */
  async function syncRemote(db, acc, { force = false } = {}) {
    let documents = [];
    if (!acc || !acc.asaas_account_id) return documents;
    const r = rail();
    if (!r.isConfigured()) return documents;
    await ensureEscrow(db, acc);
    await ensureWebhook(db, acc);
    if (acc.asaas_status === "APPROVED" || acc.asaas_status === "BLOCKED") return documents;

    const checked = acc.asaas_status_checked_at ? new Date(acc.asaas_status_checked_at).getTime() : 0;
    if (force || deps.now().getTime() - checked > STATUS_STALE_MS) {
      try {
        const st = await r.getAccountStatus({ sellerApiKeyEnc: acc.asaas_api_key_enc });
        acc.asaas_status = await saveKyc(db, acc.id_user, mergeKyc(acc.asaas_kyc, st));
        acc.asaas_kyc = mergeKyc(acc.asaas_kyc, st);
      } catch (err) {
        log.warn("status.read_fail", { code: (err && (err.code || err.statusCode)) || null });
      }
    }
    if (acc.asaas_status !== "APPROVED") {
      try {
        documents = (await r.listAccountDocuments({ sellerApiKeyEnc: acc.asaas_api_key_enc })).filter(
          (d) => d.status !== "APPROVED"
        );
      } catch (err) {
        log.warn("documents.read_fail", { code: (err && (err.code || err.statusCode)) || null });
      }
    }
    return documents;
  }

  function view(acc, user, documents, bal, available) {
    const age = user ? ageAt(user.data_nascimento, deps.now()) : null;
    const out = {
      available,
      canReceive: canReceive(acc),
      account: null,
      prefill: null,
      documents: documents || [],
      balances: bal,
    };
    if (acc && acc.asaas_account_id) {
      out.account = {
        status: acc.asaas_status || "PENDING",
        docType: acc.doc_type,
        docMasked: maskDoc(acc.doc_type, acc.doc_number),
        escrowEnabled: !!acc.escrow_enabled,
        kyc: cleanKyc(acc.asaas_kyc),
      };
    } else if (user) {
      out.prefill = {
        name: user.nome || "",
        email: user.email || "",
        mobilePhone: digits(user.telefone),
        cpfMasked: maskDoc("CPF", user.cpf),
        hasCpf: isValidCpf(user.cpf),
        hasBirthDate: !!user.data_nascimento,
        isAdult: age !== null && age >= MIN_AGE,
      };
    }
    return out;
  }

  /** GET /recebimentos/me */
  async function getMine(userId) {
    if (!userId) throw new OnboardingError("Não autenticado.", 401, "unauthenticated");
    const db = deps.pool;
    const user = await loadUser(db, userId);
    if (!user) throw new OnboardingError("Conta não encontrada.", 404, "not_found");
    const acc = await loadAccount(db, userId);
    const available = rail().isConfigured();
    const documents = available ? await syncRemote(db, acc) : [];
    const bal = await balances(db, userId);
    return view(acc, user, documents, bal, available);
  }

  /** POST /recebimentos/me/refresh — a pessoa voltou do envio de documentos. */
  async function refresh(userId) {
    if (!userId) throw new OnboardingError("Não autenticado.", 401, "unauthenticated");
    const db = deps.pool;
    const acc = await loadAccount(db, userId);
    if (!acc || !acc.asaas_account_id) return getMine(userId);
    const user = await loadUser(db, userId);
    const available = rail().isConfigured();
    const documents = available ? await syncRemote(db, acc, { force: true }) : [];
    return view(acc, user, documents, await balances(db, userId), available);
  }

  /** POST /recebimentos/me — cria a conta de recebimento. Idempotente por pessoa. */
  async function start(userId, input) {
    if (!userId) throw new OnboardingError("Não autenticado.", 401, "unauthenticated");
    const r = rail();
    if (!r.isConfigured()) throw new OnboardingError("Recebimentos ainda não disponíveis.", 503, "not_available");

    const db = deps.pool;
    const user = await loadUser(db, userId);
    if (!user) throw new OnboardingError("Conta não encontrada.", 404, "not_found");
    const age = ageAt(user.data_nascimento, deps.now());
    if (age === null) throw new OnboardingError("Cadastre sua data de nascimento na conta antes.", 409, "birth_date_required");
    if (age < MIN_AGE) throw new OnboardingError("Recebimentos só para maiores de 18 anos.", 403, "underage");

    const existing = await loadAccount(db, userId);
    if (existing && existing.asaas_account_id) return getMine(userId);

    const form = validateForm(input, user);
    const birth = isoDate(user.data_nascimento);

    // 1) Reserva o documento (sem rede). O índice único por documento recusa o
    //    mesmo CPF/CNPJ em duas pessoas — antifraude, e não um detalhe.
    try {
      await db.query(
        `INSERT INTO public.tb_seller_account (id_user, doc_number, doc_type, birth_date)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id_user) DO UPDATE
           SET doc_number = EXCLUDED.doc_number, doc_type = EXCLUDED.doc_type, birth_date = EXCLUDED.birth_date,
               updated_at = now()
         WHERE public.tb_seller_account.asaas_account_id IS NULL`,
        [userId, form.docNumber, form.docType, birth]
      );
    } catch (err) {
      if (err && err.code === "23505") {
        throw new OnboardingError("Este documento já tem uma conta de recebimento.", 409, "doc_in_use");
      }
      throw err;
    }

    // 2) Cria do outro lado com a linha TRAVADA: dois cliques não abrem duas
    //    subcontas. A trava dura uma chamada (≤ 20 s), uma vez na vida da conta.
    const client = await db.connect();
    let acc;
    try {
      await client.query("BEGIN");
      acc = await loadAccount(client, userId, { forUpdate: true });
      if (!acc.asaas_account_id) {
        let created;
        try {
          created = await r.createSellerAccount({
            name: form.name,
            email: form.email,
            cpfCnpj: form.docNumber,
            birthDate: form.docType === "CPF" ? birth : undefined,
            companyType: form.companyType,
            mobilePhone: form.mobilePhone,
            address: form.address,
            addressNumber: form.addressNumber,
            complement: form.complement,
            province: form.province,
            postalCode: form.postalCode,
            incomeValueCents: form.incomeValueCents,
          });
        } catch (err) {
          const st = err && err.statusCode;
          // Recusa de dado (4xx) volta para a pessoa corrigir, com a frase do gateway.
          if (st && st >= 400 && st < 500) {
            throw new OnboardingError(err.message || "Dados recusados.", 422, (err && err.code) || "rejected");
          }
          throw err;
        }
        try {
          const kyc = { commercialInfo: null, bankAccountInfo: null, documentation: null, general: null };
          await client.query(
            `UPDATE public.tb_seller_account
                SET asaas_account_id = $2, asaas_wallet_id = $3, asaas_api_key_enc = $4, asaas_status = $5,
                    asaas_kyc = $6::jsonb, updated_at = now()
              WHERE id_user = $1`,
            [userId, created.accountId, created.walletId, created.apiKeyEnc, "AWAITING_DOCS", JSON.stringify(kyc)]
          );
        } catch (err) {
          // A subconta EXISTE do outro lado e não ficou gravada: erro alto com o
          // id (não a chave) para o suporte reatar à mão.
          log.error("seller.orphan_account", { user_id: userId, account_id: created.accountId });
          throw err;
        }
        acc = await loadAccount(client, userId);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    log.info("seller.created", { user_id: userId, doc_type: form.docType });
    // A leitura liga a garantia, cadastra o aviso e lê o KYC (situação nunca lida = velha).
    return getMine(userId);
  }

  /** Aviso ACCOUNT_STATUS_* do gateway. Idempotente: grava a situação, não soma nada. */
  async function applyAccountStatusEvent(body) {
    const name = String((body && body.event) || "").toUpperCase();
    const parsed = partFromEvent(name);
    if (!parsed) return { ignored: true, reason: `event_${name || "unknown"}` };
    const st = (body && body.accountStatus) || {};
    const accountId = st.id ? String(st.id) : null;
    if (!accountId) return { ignored: true, reason: "no_account" };

    const db = deps.pool;
    const { rows } = await db.query(`SELECT ${ACCOUNT_COLS} FROM public.tb_seller_account WHERE asaas_account_id = $1`, [
      accountId,
    ]);
    const acc = rows[0];
    if (!acc) return { ignored: true, reason: "account_not_found" };

    const kyc = mergeKyc(mergeKyc(acc.asaas_kyc, st), { [parsed.part]: parsed.status });
    const status = await saveKyc(db, acc.id_user, kyc);
    acc.asaas_status = status;
    if (status === "APPROVED") await ensureEscrow(db, acc);
    return { ok: true, status };
  }

  /**
   * Para os fluxos de venda (A6 em diante): a conta que recebe, ou `null` se a
   * pessoa ainda não pode receber. Devolve a chave SELADA.
   */
  async function receivingAccount(db, userId) {
    const acc = await loadAccount(db || deps.pool, userId);
    if (!canReceive(acc)) return null;
    return {
      userId: acc.id_user,
      accountId: acc.asaas_account_id,
      walletId: acc.asaas_wallet_id,
      apiKeyEnc: acc.asaas_api_key_enc,
      docType: acc.doc_type,
      docNumber: acc.doc_number,
    };
  }

  return { getMine, refresh, start, applyAccountStatusEvent, receivingAccount };
}

const defaultService = createSellerOnboardingService();

module.exports = {
  OnboardingError,
  MIN_AGE,
  DEFAULT_ESCROW_DAYS,
  COMPANY_TYPES,
  isValidCpf,
  ageAt,
  maskDoc,
  summarizeKyc,
  partFromEvent,
  mergeKyc,
  validateForm,
  webhookUrl,
  escrowDays,
  createSellerOnboardingService,
  getMine: (userId) => defaultService.getMine(userId),
  refresh: (userId) => defaultService.refresh(userId),
  start: (userId, input) => defaultService.start(userId, input),
  applyAccountStatusEvent: (body) => defaultService.applyAccountStatusEvent(body),
  receivingAccount: (db, userId) => defaultService.receivingAccount(db, userId),
};
