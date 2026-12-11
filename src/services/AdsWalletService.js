// src/services/AdsWalletService.js
//
// Carteira de anúncios em R$ (mig 742; Projeto B, fatia B4; master D11).
//
// O impulso antigo (AdsService, mig 461) paga campanha a campanha no checkout e
// segue igual. Aqui é o segundo jeito: o anunciante RECARREGA a carteira por Pix
// (mín. R$10) e a campanha `funding = 'wallet'` consome dela por impressão.
//
//  - Receita reconhecida NA RECARGA: o confirmador entrega (`confirmTopupSession`)
//    e o gancho do livro (OwnRevenueLedgerHook, fluxo `ads_wallet_topup`) grava a
//    SALE com base 100%. O consumo é só movimento da carteira (nada no livro).
//  - Consumo (`spend`): FOR UPDATE na campanha e na carteira; campanha que não
//    está ACTIVE não consome (pausa vale na hora). Carteira zerada no meio →
//    campanha PAUSED ('no_balance'); orçamento todo gasto → COMPLETED.
//  - Retomar só com saldo na carteira e orçamento sobrando.
//  - Devolução do não gasto (`requestRefund`): debita a carteira e estorna
//    PARCIALMENTE as recargas no gateway (mais nova primeiro); cada estorno
//    confirmado grava ADS_REFUND (imposto negativo proporcional, mesma alíquota
//    da recarga). Estorno feito fora daqui (painel do gateway) chega pelo
//    webhook (`applyProviderRefund`), debita a carteira e grava do mesmo jeito.
//
// Estados da campanha: DRAFT/ACTIVE/PAUSED/COMPLETED/CANCELED da master. No banco
// ficam em minúsculas na coluna `status` do impulso (mesmos valores que ele já
// usa + 'draft'); a resposta da API devolve `state` em maiúsculas.

const pool = require("../databases");
const { createLogger, runWithLogs } = require("../utils/logger");
const { reverse } = require("./finance/LedgerService");

const log = createLogger("AdsWalletService");
const FLOW = "ads_wallet_topup";
const MIN_TOPUP_CENTS = 1000; // master D11 — piso mesmo se a rota disser menos
const DEFAULT_MAX_TOPUP_CENTS = 5000000;
const REFUND_WINDOW_DAYS = 170; // o gateway aceita estorno até ~180 dias
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATES = Object.freeze({ draft: "DRAFT", active: "ACTIVE", paused: "PAUSED", completed: "COMPLETED", canceled: "CANCELED" });

function stateOf(status) {
  return STATES[status] || String(status || "").toUpperCase();
}

function notAuth() {
  return { error: "Usuário não autenticado", statusCode: 401 };
}

function n(v) {
  return v == null ? 0 : Number(v);
}

function paymentIdOf(obj) {
  const pi = obj && obj.payment_intent;
  if (typeof pi === "string") return pi || null;
  return (pi && pi.id) || null;
}

async function inTx(client, fn) {
  if (client) return fn(client);
  const conn = await pool.connect();
  try {
    await conn.query("BEGIN");
    const out = await fn(conn);
    await conn.query("COMMIT");
    return out;
  } catch (err) {
    await conn.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// ── carteira ────────────────────────────────────────────────────────────────

/** Trava a carteira (cria vazia se não existir) e devolve o saldo. */
async function lockWallet(c, idUser) {
  await c.query(`INSERT INTO public.tb_ads_wallet (id_user) VALUES ($1) ON CONFLICT (id_user) DO NOTHING`, [idUser]);
  const { rows } = await c.query(`SELECT balance_cents FROM public.tb_ads_wallet WHERE id_user = $1 FOR UPDATE`, [idUser]);
  return n(rows[0].balance_cents);
}

/**
 * Lança no extrato e move o saldo. Idempotente por (kind, sourceId): repetir
 * devolve { created:false } sem mexer no saldo.
 */
async function move(c, { idUser, kind, amountCents, sourceId, idCampaign = null }) {
  if (!Number.isSafeInteger(amountCents) || amountCents === 0) throw new Error("ads_wallet_invalid_amount");
  const balance = await lockWallet(c, idUser);
  const after = balance + amountCents;
  if (after < 0) {
    const err = new Error("ads_wallet_insufficient");
    err.code = "ADS_WALLET_INSUFFICIENT";
    throw err;
  }
  const ins = await c.query(
    `INSERT INTO public.tb_ads_wallet_tx (id_user, kind, amount_cents, balance_after, source_id, id_campaign)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (kind, source_id) DO NOTHING RETURNING id_tx`,
    [idUser, kind, amountCents, after, String(sourceId), idCampaign]
  );
  if (!ins.rowCount) return { created: false, balance };
  await c.query(`UPDATE public.tb_ads_wallet SET balance_cents = $2, updated_at = now() WHERE id_user = $1`, [idUser, after]);
  return { created: true, balance: after };
}

async function balanceOf(db, idUser) {
  const { rows } = await db.query(`SELECT balance_cents FROM public.tb_ads_wallet WHERE id_user = $1`, [idUser]);
  return rows[0] ? n(rows[0].balance_cents) : 0;
}

async function topupLimits(db) {
  try {
    const { routeFor } = require("./payments/PaymentRouter");
    const r = await routeFor(FLOW, { client: db });
    return {
      min: Math.max(MIN_TOPUP_CENTS, n(r.minCents)),
      max: r.maxCents == null ? DEFAULT_MAX_TOPUP_CENTS : n(r.maxCents),
    };
  } catch {
    return { min: MIN_TOPUP_CENTS, max: DEFAULT_MAX_TOPUP_CENTS };
  }
}

// ── campanha ────────────────────────────────────────────────────────────────

function publicWalletCampaign(c) {
  return {
    id_campaign: c.id_campaign,
    post_id: c.id_portfolio_item,
    funding: c.funding,
    state: stateOf(c.status),
    status: c.status,
    objective: c.objective,
    tier: c.tier,
    budget_cents: n(c.budget_cents),
    spent_cents: n(c.spent_cents),
    remaining_cents: Math.max(0, n(c.budget_cents) - n(c.spent_cents)),
    impressions: c.impressions,
    goal_impressions: c.goal_impressions,
    days: c.days,
    start_at: c.start_at,
    end_at: c.end_at,
    paused_at: c.paused_at,
    paused_reason: c.paused_reason,
    ended_reason: c.ended_reason,
  };
}

async function lockCampaign(c, idCampaign) {
  const { rows } = await c.query(`SELECT * FROM public.tb_ads_campaign WHERE id_campaign = $1 FOR UPDATE`, [idCampaign]);
  return rows[0] || null;
}

/** Insere a campanha em DRAFT (sem cobrança: ela consome da carteira). */
async function insertDraft(c, f) {
  const { rows } = await c.query(
    `INSERT INTO public.tb_ads_campaign
       (id_user, id_portfolio_item, objective, tier, city_key, city_name, region_id, uf,
        budget_cents, credit_used_cents, cpm_cents, goal_impressions, days, status, funding)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$11,$12,'draft','wallet') RETURNING *`,
    [f.idUser, f.postId, f.objective, f.tier, f.cityKey || null, f.cityName || null, f.regionId || null, f.uf || null,
      f.budgetCents, f.cpmCents, f.goalImpressions, f.days]
  );
  return rows[0];
}

function ownWallet(camp, idUser) {
  return camp && camp.funding === "wallet" && camp.id_user === idUser;
}

async function activate(c, { idUser, idCampaign }) {
  const camp = await lockCampaign(c, idCampaign);
  if (!ownWallet(camp, idUser)) return { error: "Campanha não encontrada", statusCode: 404 };
  if (camp.status !== "draft") return { error: "Só campanha em rascunho pode começar", statusCode: 409 };
  const busy = await c.query(
    `SELECT 1 FROM public.tb_ads_campaign WHERE id_portfolio_item = $1 AND status IN ('active', 'paused') AND id_campaign <> $2`,
    [camp.id_portfolio_item, idCampaign]
  );
  if (busy.rowCount) return { error: "Esse post já está sendo impulsionado", statusCode: 409 };
  const balance = await lockWallet(c, idUser);
  if (balance <= 0) return { error: "Sem saldo na carteira de anúncios. Recarregue para começar.", statusCode: 409 };
  const { rows } = await c.query(
    `UPDATE public.tb_ads_campaign
        SET status = 'active', start_at = now(), end_at = now() + make_interval(days => days)
      WHERE id_campaign = $1 RETURNING *`,
    [idCampaign]
  );
  return { campaign: publicWalletCampaign(rows[0]) };
}

async function pause(c, { idUser, idCampaign }) {
  const camp = await lockCampaign(c, idCampaign);
  if (!ownWallet(camp, idUser)) return { error: "Campanha não encontrada", statusCode: 404 };
  if (camp.status !== "active") return { error: "Só dá para pausar campanha no ar", statusCode: 409 };
  const { rows } = await c.query(
    `UPDATE public.tb_ads_campaign SET status = 'paused', paused_at = now(), paused_reason = 'owner'
      WHERE id_campaign = $1 RETURNING *`,
    [idCampaign]
  );
  return { campaign: publicWalletCampaign(rows[0]) };
}

async function resume(c, { idUser, idCampaign }) {
  const camp = await lockCampaign(c, idCampaign);
  if (!ownWallet(camp, idUser)) return { error: "Campanha não encontrada", statusCode: 404 };
  if (camp.status !== "paused") return { error: "Só dá para retomar campanha pausada", statusCode: 409 };
  if (camp.end_at && new Date(camp.end_at) <= new Date()) return { error: "O prazo dessa campanha acabou", statusCode: 409 };
  if (n(camp.spent_cents) >= n(camp.budget_cents)) return { error: "O orçamento dessa campanha acabou", statusCode: 409 };
  const balance = await lockWallet(c, idUser);
  if (balance <= 0) return { error: "Sem saldo na carteira de anúncios. Recarregue para retomar.", statusCode: 409 };
  const { rows } = await c.query(
    `UPDATE public.tb_ads_campaign SET status = 'active', paused_at = NULL, paused_reason = NULL
      WHERE id_campaign = $1 RETURNING *`,
    [idCampaign]
  );
  return { campaign: publicWalletCampaign(rows[0]) };
}

/** Cancela. Na carteira nada foi reservado: o saldo não gasto já está lá. */
async function cancel(c, { idUser, idCampaign }) {
  const camp = await lockCampaign(c, idCampaign);
  if (!ownWallet(camp, idUser)) return { error: "Campanha não encontrada", statusCode: 404 };
  if (!["draft", "active", "paused"].includes(camp.status)) return { error: "Essa campanha já terminou", statusCode: 409 };
  const { rows } = await c.query(
    `UPDATE public.tb_ads_campaign SET status = 'canceled', ended_at = now(), ended_reason = 'owner', credited_back_cents = 0
      WHERE id_campaign = $1 RETURNING *`,
    [idCampaign]
  );
  return { campaign: publicWalletCampaign(rows[0]) };
}

/**
 * Consumo: debita `cents` da carteira para a campanha. Só campanha `wallet` em
 * ACTIVE consome. Limita ao que falta do orçamento e ao saldo. A chave do
 * extrato é <campanha>:<gasto antes> — sob o FOR UPDATE ela só existe uma vez.
 * @returns {Promise<{ spentCents:number, state:string, stopped?:string }>}
 */
async function spend(c, { idCampaign, cents }) {
  const camp = await lockCampaign(c, idCampaign);
  if (!camp || camp.funding !== "wallet") return { spentCents: 0, state: camp ? stateOf(camp.status) : null, stopped: "not_wallet" };
  if (camp.status !== "active") return { spentCents: 0, state: stateOf(camp.status), stopped: "not_active" };
  const want = Math.min(Math.max(0, Math.floor(cents)), n(camp.budget_cents) - n(camp.spent_cents));
  if (want <= 0) return { spentCents: 0, state: stateOf(camp.status) };
  const balance = await lockWallet(c, camp.id_user);
  const take = Math.min(want, balance);
  const spentBefore = n(camp.spent_cents);
  if (take > 0) {
    const mv = await move(c, {
      idUser: camp.id_user, kind: "SPEND", amountCents: -take,
      sourceId: `${idCampaign}:${spentBefore}`, idCampaign,
    });
    if (!mv.created) return { spentCents: 0, state: stateOf(camp.status), stopped: "duplicate" };
  }
  const spentAfter = spentBefore + take;
  let status = "active";
  let reason = null;
  if (spentAfter >= n(camp.budget_cents)) status = "completed";
  else if (take < want) { status = "paused"; reason = "no_balance"; }
  const { rows } = await c.query(
    `UPDATE public.tb_ads_campaign
        SET spent_cents = $2, status = $3,
            paused_at = CASE WHEN $3 = 'paused' THEN now() ELSE paused_at END,
            paused_reason = CASE WHEN $3 = 'paused' THEN $4 ELSE paused_reason END,
            ended_at = CASE WHEN $3 = 'completed' THEN now() ELSE ended_at END,
            ended_reason = CASE WHEN $3 = 'completed' THEN 'budget' ELSE ended_reason END
      WHERE id_campaign = $1 RETURNING status`,
    [idCampaign, spentAfter, status, reason]
  );
  return { spentCents: take, state: stateOf(rows[0].status), ...(reason ? { stopped: reason } : {}) };
}

/**
 * Cobra as impressões ainda não cobradas (CPM): alvo = impressões × CPM / 1000,
 * limitado ao orçamento. Chamado na transação do evento de impressão.
 */
async function chargeImpressions(c, idCampaign) {
  const camp = await lockCampaign(c, idCampaign);
  if (!camp || camp.funding !== "wallet") return { spentCents: 0 };
  const target = Math.min(n(camp.budget_cents), Math.floor((n(camp.impressions) * n(camp.cpm_cents)) / 1000));
  const delta = target - n(camp.spent_cents);
  if (delta <= 0) return { spentCents: 0, state: stateOf(camp.status) };
  return spend(c, { idCampaign, cents: delta });
}

// ── devolução e livro ─────────────────────────────────────────────────────

/** Grava no livro (ADS_REFUND) o que a recarga já devolveu e ainda não está lá. */
async function syncRefundLedger(c, topup) {
  if (!topup.session_id) return { skipped: "no_session" };
  const { rows: sale } = await c.query(
    `SELECT id_ledger FROM public.tb_fin_ledger WHERE entry_kind = 'SALE' AND flow_type = $1 AND source_id = $2`,
    [FLOW, topup.session_id]
  );
  if (!sale[0]) {
    log.warn("ads_wallet.refund_sale_not_in_ledger", { id_topup: topup.id_topup });
    return { skipped: "sale_not_in_ledger" };
  }
  const { rows: done } = await c.query(
    `SELECT COALESCE(SUM(-gross_amount_cents), 0)::bigint AS d
       FROM public.tb_fin_ledger WHERE reverses_id_ledger = $1 AND entry_kind = 'ADS_REFUND'`,
    [sale[0].id_ledger]
  );
  const refunded = n(topup.refunded_cents);
  const delta = refunded - n(done[0].d);
  if (delta <= 0) return { skipped: "already_refunded" };
  return reverse(c, {
    entryKind: "ADS_REFUND",
    flowType: FLOW,
    sourceId: topup.session_id,
    refundCents: delta,
    refundSourceId: `${topup.session_id}:ads_refund:${refunded}`,
    providerPaymentId: topup.provider_payment_id,
    gatewayFeeCents: null,
  });
}

/** Estorno confirmado pelo gateway: marca feito, soma na recarga, grava o livro. */
async function settleRefund(c, idRefund) {
  // Ordem das travas: recarga → devolução → carteira (a mesma do webhook).
  const { rows: peek } = await c.query(`SELECT id_topup FROM public.tb_ads_wallet_refund WHERE id_refund = $1`, [idRefund]);
  if (!peek[0]) return { skipped: "refund_not_found" };
  const { rows: tr } = await c.query(`SELECT * FROM public.tb_ads_wallet_topup WHERE id_topup = $1 FOR UPDATE`, [peek[0].id_topup]);
  let topup = tr[0];
  const { rows } = await c.query(`SELECT * FROM public.tb_ads_wallet_refund WHERE id_refund = $1 FOR UPDATE`, [idRefund]);
  const r = rows[0];
  if (r.status === "PENDING") {
    await c.query(`UPDATE public.tb_ads_wallet_refund SET status = 'DONE', done_at = now() WHERE id_refund = $1`, [idRefund]);
    const up = await c.query(
      `UPDATE public.tb_ads_wallet_topup SET refunded_cents = refunded_cents + $2 WHERE id_topup = $1 RETURNING *`,
      [r.id_topup, r.amount_cents]
    );
    topup = up.rows[0];
  }
  return syncRefundLedger(c, topup);
}

/** Gateway recusou: devolve o valor à carteira. */
async function failRefund(c, idRefund, message) {
  const { rows } = await c.query(`SELECT * FROM public.tb_ads_wallet_refund WHERE id_refund = $1 FOR UPDATE`, [idRefund]);
  const r = rows[0];
  if (!r || r.status !== "PENDING") return { skipped: "not_pending" };
  await c.query(`UPDATE public.tb_ads_wallet_refund SET status = 'FAILED', error = $2, done_at = now() WHERE id_refund = $1`,
    [idRefund, String(message || "erro").slice(0, 300)]);
  await move(c, { idUser: r.id_user, kind: "REFUND_REVERT", amountCents: n(r.amount_cents), sourceId: idRefund });
  return { reverted: true };
}

/**
 * Webhook de estorno (charge.refunded) de uma recarga — chamado pelo gancho do
 * livro. `cumulativeCents` = total já estornado no gateway para este payment.
 *  - menor que o que pedimos (feito + em curso) → estorno nosso ainda em curso;
 *  - cobre os pedidos em curso → marca feitos;
 *  - passa disso → estorno feito FORA daqui: debita a carteira (até o saldo).
 * No fim grava no livro o que faltar (ADS_REFUND).
 */
async function applyProviderRefund(c, { paymentId, cumulativeCents }) {
  const { rows } = await c.query(
    `SELECT * FROM public.tb_ads_wallet_topup WHERE provider_payment_id = $1 FOR UPDATE`,
    [paymentId]
  );
  const topup = rows[0];
  if (!topup) return { skipped: "topup_not_found" };
  const { rows: pend } = await c.query(
    `SELECT id_refund, amount_cents FROM public.tb_ads_wallet_refund
      WHERE id_topup = $1 AND status = 'PENDING' ORDER BY created_at FOR UPDATE`,
    [topup.id_topup]
  );
  const pendingSum = pend.reduce((s, p) => s + n(p.amount_cents), 0);
  let refunded = n(topup.refunded_cents);
  const cumulative = Math.min(n(cumulativeCents), n(topup.amount_cents));
  if (cumulative < refunded + pendingSum) {
    return { skipped: "refund_in_flight" };
  }
  for (const p of pend) {
    await c.query(`UPDATE public.tb_ads_wallet_refund SET status = 'DONE', done_at = now() WHERE id_refund = $1`, [p.id_refund]);
    refunded += n(p.amount_cents);
  }
  const extra = cumulative - refunded;
  if (extra > 0) {
    const balance = await lockWallet(c, topup.id_user);
    const take = Math.min(extra, balance);
    if (take > 0) {
      await move(c, { idUser: topup.id_user, kind: "PROVIDER_REFUND", amountCents: -take, sourceId: `${topup.id_topup}:${cumulative}` });
    }
    if (take < extra) {
      // O dinheiro já tinha sido gasto em anúncio: o gateway devolveu mais do
      // que sobrava. Fica registrado no livro (é devolução de receita) e no log.
      log.warn("ads_wallet.provider_refund_over_balance", { id_topup: topup.id_topup, extra, take });
    }
    refunded = cumulative;
  }
  const { rows: up } = await c.query(
    `UPDATE public.tb_ads_wallet_topup SET refunded_cents = $2 WHERE id_topup = $1 RETURNING *`,
    [topup.id_topup, refunded]
  );
  return syncRefundLedger(c, up[0]);
}

// ── serviço (rotas e confirmador) ─────────────────────────────────────────

class AdsWalletService {
  static FLOW = FLOW;
  static MIN_TOPUP_CENTS = MIN_TOPUP_CENTS;
  static stateOf = stateOf;
  // núcleo em transação de quem chama (testes e AdsService)
  static lockWallet = lockWallet;
  static move = move;
  static insertDraft = insertDraft;
  static activate = activate;
  static pause = pause;
  static resume = resume;
  static cancel = cancel;
  static spend = spend;
  static chargeImpressions = chargeImpressions;
  static settleRefund = settleRefund;
  static failRefund = failRefund;
  static applyProviderRefund = applyProviderRefund;
  static syncRefundLedger = syncRefundLedger;

  /** Saldo, extrato recente, recargas e campanhas da carteira. */
  static async summary(user) {
    if (!user?.id_user) return notAuth();
    const id = user.id_user;
    const [balance, limits, tx, topups, camps, refundable] = await Promise.all([
      balanceOf(pool, id),
      topupLimits(pool),
      pool.query(
        `SELECT id_tx, kind, amount_cents, balance_after, id_campaign, created_at
           FROM public.tb_ads_wallet_tx WHERE id_user = $1 ORDER BY id_tx DESC LIMIT 50`, [id]),
      pool.query(
        `SELECT id_topup, amount_cents, status, refunded_cents, created_at, paid_at
           FROM public.tb_ads_wallet_topup WHERE id_user = $1 AND status <> 'EXPIRED' ORDER BY created_at DESC LIMIT 20`, [id]),
      pool.query(
        `SELECT * FROM public.tb_ads_campaign WHERE id_user = $1 AND funding = 'wallet' AND status <> 'expired'
          ORDER BY (status IN ('active', 'paused', 'draft')) DESC, created_at DESC LIMIT 100`, [id]),
      AdsWalletService.refundableCents(pool, id),
    ]);
    return {
      balance_cents: balance,
      refundable_cents: Math.min(balance, refundable),
      min_topup_cents: limits.min,
      max_topup_cents: limits.max,
      spent_cents: camps.rows.reduce((s, c) => s + n(c.spent_cents), 0),
      transactions: tx.rows.map((t) => ({ ...t, amount_cents: n(t.amount_cents), balance_after: n(t.balance_after) })),
      topups: topups.rows.map((t) => ({ ...t, amount_cents: n(t.amount_cents), refunded_cents: n(t.refunded_cents) })),
      campaigns: camps.rows.map(publicWalletCampaign),
    };
  }

  /** Quanto das recargas ainda pode voltar pelo gateway (dentro da janela). */
  static async refundableCents(db, idUser) {
    const { rows } = await db.query(
      `SELECT COALESCE(SUM(t.amount_cents - t.refunded_cents - COALESCE(p.pending, 0)), 0)::bigint AS r
         FROM public.tb_ads_wallet_topup t
         LEFT JOIN (SELECT id_topup, SUM(amount_cents) AS pending FROM public.tb_ads_wallet_refund
                     WHERE status = 'PENDING' GROUP BY id_topup) p ON p.id_topup = t.id_topup
        WHERE t.id_user = $1 AND t.status = 'PAID' AND t.provider_payment_id IS NOT NULL
          AND t.paid_at > now() - make_interval(days => $2)`,
      [idUser, REFUND_WINDOW_DAYS]
    );
    return n(rows[0].r);
  }

  /** Abre a recarga por Pix e devolve o link do checkout. */
  static async createTopup(user, body = {}) {
    return runWithLogs(log, "createTopup", () => ({ id_user: user?.id_user }), async () => {
      if (!user?.id_user) return notAuth();
      const { isMinorUser } = require("../utils/supervision");
      if (await isMinorUser(user.id_user)) return { error: "Anúncios não estão disponíveis para contas de menores", statusCode: 403 };
      const amount = Math.round(Number(body.amount_cents));
      const { min, max } = await topupLimits(pool);
      if (!Number.isSafeInteger(amount) || amount < min) {
        return { error: `Recarga mínima de R$ ${(min / 100).toFixed(2).replace(".", ",")}`, statusCode: 400 };
      }
      if (amount > max) return { error: "Recarga acima do máximo", statusCode: 400 };
      const pending = await pool.query(
        `SELECT COUNT(*)::int AS n FROM public.tb_ads_wallet_topup
          WHERE id_user = $1 AND status = 'PENDING' AND created_at > now() - INTERVAL '1 hour'`,
        [user.id_user]
      );
      if (pending.rows[0].n >= 10) return { error: "Muitas recargas esperando pagamento. Termine uma antes.", statusCode: 429 };

      const { rows } = await pool.query(
        `INSERT INTO public.tb_ads_wallet_topup (id_user, amount_cents) VALUES ($1, $2) RETURNING id_topup`,
        [user.id_user, amount]
      );
      const idTopup = rows[0].id_topup;
      const frontend = String(process.env.FRONTEND_URL || "https://freelandoo.com.br").replace(/\/$/, "");
      let session;
      try {
        const PaymentGateway = require("../integrations/payments");
        session = await PaymentGateway.createCheckout({
          amount_cents: amount,
          currency: "BRL",
          productName: "Freelandoo Ads — recarga da carteira",
          customerEmail: user.email || undefined,
          clientReferenceId: user.id_user,
          successUrl: `${frontend}/impulsionar/carteira?recarga=${idTopup}`,
          cancelUrl: `${frontend}/impulsionar/carteira?cancelado=1`,
          pixOnly: true,
          metadata: { type: FLOW, id_topup: idTopup, user_id: user.id_user },
        });
      } catch (err) {
        await pool.query(`UPDATE public.tb_ads_wallet_topup SET status = 'EXPIRED' WHERE id_topup = $1 AND status = 'PENDING'`, [idTopup]);
        throw err;
      }
      await pool.query(`UPDATE public.tb_ads_wallet_topup SET session_id = $2 WHERE id_topup = $1`, [idTopup, session.id]);
      return { id_topup: idTopup, amount_cents: amount, checkout_url: session.url };
    });
  }

  /**
   * Confirmador (regra 15): Pix pago → saldo na carteira. Idempotente (o
   * extrato dedupe por id da recarga). Pago depois de expirar também entra: o
   * dinheiro é do anunciante e pode ser devolvido pela carteira.
   */
  static async confirmTopupSession(session, opts = {}) {
    const meta = session?.metadata || {};
    if (meta.type !== FLOW) return { ignored: true };
    return inTx(opts.client, async (c) => {
      const idTopup = UUID_RE.test(String(meta.id_topup || "")) ? String(meta.id_topup) : null;
      const { rows } = idTopup
        ? await c.query(`SELECT * FROM public.tb_ads_wallet_topup WHERE id_topup = $1 FOR UPDATE`, [idTopup])
        : await c.query(`SELECT * FROM public.tb_ads_wallet_topup WHERE session_id = $1 FOR UPDATE`, [String(session.id || "")]);
      const t = rows[0];
      if (!t) {
        log.error("ads_wallet.topup_not_found", { session_id: session.id, id_topup: idTopup });
        return { error: "topup_not_found" };
      }
      if (t.status === "PAID") return { ok: true, already: true };
      await c.query(
        `UPDATE public.tb_ads_wallet_topup
            SET status = 'PAID', paid_at = now(),
                provider_payment_id = COALESCE($2, provider_payment_id), session_id = COALESCE(session_id, $3)
          WHERE id_topup = $1`,
        [t.id_topup, paymentIdOf(session), session.id || null]
      );
      const mv = await move(c, { idUser: t.id_user, kind: "TOPUP", amountCents: n(t.amount_cents), sourceId: t.id_topup });
      return { ok: true, credited_cents: n(t.amount_cents), balance_cents: mv.balance };
    });
  }

  static async expireTopupBySession(sessionId) {
    if (!sessionId) return false;
    const r = await pool.query(
      `UPDATE public.tb_ads_wallet_topup SET status = 'EXPIRED' WHERE session_id = $1 AND status = 'PENDING' RETURNING id_topup`,
      [sessionId]
    );
    return r.rowCount > 0;
  }

  /** Cria a campanha em DRAFT (mesma validação do impulso). */
  static async createDraft(user, body = {}) {
    return runWithLogs(log, "createDraft", () => ({ id_user: user?.id_user, tier: body?.tier }), async () => {
      const AdsService = require("./AdsService");
      const v = await AdsService._validate(user, body);
      if (v.error) return v;
      const objective = AdsService.OBJECTIVES.includes(body.objective) ? body.objective : "views";
      if (objective === "whatsapp" && !v.post.whatsapp_url) {
        return { error: "Esse perfil não tem WhatsApp cadastrado; escolha outro objetivo" };
      }
      const open = await pool.query(
        `SELECT 1 FROM public.tb_ads_campaign WHERE id_portfolio_item = $1 AND status IN ('draft', 'active', 'paused')`,
        [v.post_id]
      );
      if (open.rowCount) return { error: "Esse post já tem uma campanha aberta", statusCode: 409 };
      const camp = await insertDraft(pool, {
        idUser: user.id_user, postId: v.post_id, objective, tier: v.tier,
        cityKey: v.tier === "cidade" ? v.place.city_key : null,
        cityName: v.place.city_name || null,
        regionId: v.tier === "regiao" || v.tier === "cidade" ? v.place.region_id : null,
        uf: v.tier === "brasil" ? null : v.place.uf,
        budgetCents: v.budget, cpmCents: v.cpm, goalImpressions: v.goal, days: v.days,
      });
      return { campaign: publicWalletCampaign(camp) };
    });
  }

  /** Ações da campanha `wallet`: activate | pause | resume | cancel. */
  static async act(user, idCampaign, action) {
    if (!user?.id_user) return notAuth();
    const fn = { activate, pause, resume, cancel }[action];
    if (!fn) return { error: "Ação inválida" };
    return inTx(null, (c) => fn(c, { idUser: user.id_user, idCampaign }));
  }

  /**
   * Devolve o saldo não gasto (todo, ou `amount_cents`). Duas fases: (1) numa
   * transação debita a carteira e reparte entre as recargas (mais nova
   * primeiro); (2) pede cada estorno parcial ao gateway e liquida (livro) ou
   * desfaz (volta à carteira). Carteira zerada pausa as campanhas no ar.
   * @param {{ client?:object, refundFn?:(args)=>Promise<any> }} [opts]
   */
  static async requestRefund(user, body = {}, opts = {}) {
    if (!user?.id_user) return notAuth();
    const idUser = user.id_user;
    const plan = await inTx(opts.client, async (c) => {
      // Ordem das travas: recargas → carteira (a mesma do confirmador e do
      // webhook de estorno); campanha nunca é travada aqui.
      const { rows: tops } = await c.query(
        `SELECT t.id_topup, t.session_id, t.provider_payment_id, t.amount_cents, t.refunded_cents,
                COALESCE((SELECT SUM(r.amount_cents) FROM public.tb_ads_wallet_refund r
                           WHERE r.id_topup = t.id_topup AND r.status = 'PENDING'), 0) AS pending
           FROM public.tb_ads_wallet_topup t
          WHERE t.id_user = $1 AND t.status = 'PAID' AND t.provider_payment_id IS NOT NULL
            AND t.paid_at > now() - make_interval(days => $2)
          ORDER BY t.paid_at DESC
          FOR UPDATE OF t`,
        [idUser, REFUND_WINDOW_DAYS]
      );
      const balance = await lockWallet(c, idUser);
      const want = body.amount_cents == null ? balance : Math.round(Number(body.amount_cents));
      if (!Number.isSafeInteger(want) || want <= 0) return { error: "Não há saldo para devolver", statusCode: 409 };
      if (want > balance) return { error: "Valor acima do saldo da carteira", statusCode: 409 };
      const parts = [];
      let left = want;
      for (const t of tops) {
        if (left <= 0) break;
        const room = n(t.amount_cents) - n(t.refunded_cents) - n(t.pending);
        const take = Math.min(room, left);
        if (take > 0) { parts.push({ t, take }); left -= take; }
      }
      if (!parts.length) return { error: "Esse saldo não pode mais ser devolvido (recarga fora do prazo)", statusCode: 409 };
      const out = [];
      for (const { t, take } of parts) {
        const { rows } = await c.query(
          `INSERT INTO public.tb_ads_wallet_refund (id_user, id_topup, amount_cents) VALUES ($1, $2, $3) RETURNING id_refund`,
          [idUser, t.id_topup, take]
        );
        const idRefund = rows[0].id_refund;
        await move(c, { idUser, kind: "REFUND", amountCents: -take, sourceId: idRefund });
        out.push({ idRefund, take, paymentId: t.provider_payment_id, intentId: t.session_id });
      }
      return { parts: out, notRefundable: left, drained: balance - (want - left) === 0 };
    });
    if (plan.error) return plan;
    if (plan.drained) {
      // Carteira zerada: campanhas no ar pausam já (transação à parte, sem a
      // trava da carteira — o consumo trava campanha → carteira).
      await inTx(opts.client, (c) => c.query(
        `UPDATE public.tb_ads_campaign SET status = 'paused', paused_at = now(), paused_reason = 'no_balance'
          WHERE id_user = $1 AND funding = 'wallet' AND status = 'active'`,
        [idUser]
      ));
    }

    const refundFn = opts.refundFn || ((args) => require("../integrations/payments").refund(args));
    let refunded = 0;
    let failed = 0;
    const ledger = [];
    for (const p of plan.parts) {
      let ok = true;
      let message = null;
      try {
        await refundFn({
          intent_id: p.intentId,
          payment_intent_id: p.paymentId,
          amount_cents: p.take,
          idempotency_key: `ads-refund:${p.idRefund}`,
        });
      } catch (err) {
        ok = false;
        message = err && err.message;
        log.warn("ads_wallet.refund_gateway_fail", { id_refund: p.idRefund, message });
      }
      if (ok) {
        const r = await inTx(opts.client, (c) => settleRefund(c, p.idRefund));
        if (r && r.entry) ledger.push(r.entry);
        refunded += p.take;
      } else {
        await inTx(opts.client, (c) => failRefund(c, p.idRefund, message));
        failed += p.take;
      }
    }
    return {
      refunded_cents: refunded,
      failed_cents: failed,
      not_refundable_cents: plan.notRefundable,
      balance_cents: await balanceOf(opts.client || pool, idUser),
      ledger_entries: ledger.map((e) => e.id_ledger),
    };
  }
}

module.exports = AdsWalletService;
