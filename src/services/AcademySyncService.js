// src/services/AcademySyncService.js
// Sweeper de sincronização das academias (pull, ~10min): puxa access-events e
// payments da Gym Provider API pelos cursores persistidos em tb_academy,
// associa por CPF→membro (CPF não vinculado é ignorado em silêncio) e faz
// upsert idempotente (UNIQUE id_academy+external_id). Também refresca o status
// de matrícula dos membros 1x/dia. Erro marca sync_status e NUNCA derruba o
// boot; auth 401/403 marca 'auth_error' pro dono corrigir o token.
const pool = require("../databases");
const AcademyStorage = require("../storages/AcademyStorage");
const gymProvider = require("../integrations/gymProvider");
const secretBox = require("../utils/secretBox");
const { createLogger } = require("../utils/logger");
const { leaderOnly } = require("../utils/schedulerLeader");

const PAYMENT_STATUSES = ["pending", "paid", "overdue", "canceled", "refunded"];

const log = createLogger("academy-sync");
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const PAGE_LIMIT = 200;
const MAX_PAGES_PER_TICK = 10;

let sweeperTimer = null;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class AcademySyncService {
  static async syncAcademy(academy) {
    let token;
    try {
      token = secretBox.open(academy.api_token_enc);
    } catch (err) {
      await AcademyStorage.setSync(pool, academy.id_academy, { status: "error", error: `token ilegível: ${err.message}` });
      return;
    }

    const cpfMap = await AcademyStorage.listCpfMapForAcademy(pool, academy.id_academy);

    // ── eventos de catraca ──
    let eventsCursor = academy.events_cursor;
    for (let page = 0; page < MAX_PAGES_PER_TICK; page++) {
      const res = await gymProvider.getAccessEvents(academy.api_base_url, token, eventsCursor, PAGE_LIMIT);
      if (res.error) {
        await AcademyStorage.setSync(pool, academy.id_academy, {
          status: res.auth_error ? "auth_error" : "error",
          error: res.error,
          events_cursor: eventsCursor,
        });
        return;
      }
      const events = Array.isArray(res.data.events) ? res.data.events : [];
      const rows = [];
      for (const e of events) {
        const id_member = cpfMap[String(e.cpf || "").replace(/\D/g, "")];
        if (!id_member || !e.id || !e.at) continue;
        rows.push({ id_member, external_id: String(e.id), occurred_at: e.at });
      }
      if (rows.length) await AcademyStorage.insertAccessEvents(pool, academy.id_academy, rows);
      const next = res.data.next_cursor || null;
      const advanced = next && next !== eventsCursor;
      if (advanced) eventsCursor = next;
      if (!advanced || events.length < PAGE_LIMIT) break;
    }

    // ── pagamentos ──
    let paymentsCursor = academy.payments_cursor;
    for (let page = 0; page < MAX_PAGES_PER_TICK; page++) {
      const res = await gymProvider.getPayments(academy.api_base_url, token, paymentsCursor, PAGE_LIMIT);
      if (res.error) {
        await AcademyStorage.setSync(pool, academy.id_academy, {
          status: res.auth_error ? "auth_error" : "error",
          error: res.error,
          events_cursor: eventsCursor,
          payments_cursor: paymentsCursor,
        });
        return;
      }
      const payments = Array.isArray(res.data.payments) ? res.data.payments : [];
      const rows = [];
      for (const p of payments) {
        const id_member = cpfMap[String(p.cpf || "").replace(/\D/g, "")];
        if (!id_member || !p.id) continue;
        // canceled/refunded entraram no contrato na mig 273 (Coliseu cancela e estorna pelo Asaas).
        const status = PAYMENT_STATUSES.includes(p.status) ? p.status : "pending";
        rows.push({
          id_member,
          external_id: String(p.id),
          amount_cents: Math.max(0, Math.round(Number(p.amount_cents) || 0)),
          due_date: p.due_date || null,
          status,
          paid_at: p.paid_at || null,
          // mig 310: forma de recebimento (texto curto da academia, só exibição).
          method: typeof p.method === "string" ? p.method.trim().toLowerCase().slice(0, 24) || null : null,
        });
      }
      if (rows.length) await AcademyStorage.upsertPayments(pool, academy.id_academy, rows);
      const next = res.data.next_cursor || null;
      const advanced = next && next !== paymentsCursor;
      if (advanced) paymentsCursor = next;
      if (!advanced || payments.length < PAGE_LIMIT) break;
    }

    // ── refresh diário do status de matrícula ──
    const due = await AcademyStorage.listMembersDueRefresh(pool, academy.id_academy, 24, 50);
    for (const member of due) {
      const res = await gymProvider.getMember(academy.api_base_url, token, member.cpf);
      if (res.error) break; // provider caiu no meio — tenta no próximo tick
      if (!res.data.found) {
        // sumiu do cadastro da academia: marca cancelado (mantém histórico)
        await AcademyStorage.refreshMemberStatus(pool, member.id_member, {
          membership_status: "canceled",
          plan_name: member.plan_name,
          enrolled_at: member.enrolled_at,
          expires_at: member.expires_at,
        });
        continue;
      }
      const ms = res.data.membership;
      await AcademyStorage.refreshMemberStatus(pool, member.id_member, {
        member_name: res.data.name || null,
        membership_status: ms ? ms.status : "pending",
        plan_name: ms ? ms.plan_name : null,
        enrolled_at: ms ? ms.enrolled_at : null,
        expires_at: ms ? ms.expires_at : null,
      });
    }

    // ── capacidade de receber baixa (mig 310), 1x/dia ──
    await this.refreshCapabilities(academy, token);

    await AcademyStorage.setSync(pool, academy.id_academy, {
      status: "ok",
      error: null,
      events_cursor: eventsCursor,
      payments_cursor: paymentsCursor,
    });
  }

  /**
   * A API da academia sabe receber a baixa? Sem isso o "Pagar" não aparece
   * (mig 310). Relida 1x/dia; erro de rede mantém o valor anterior — só uma
   * resposta de verdade (inclusive o 404 de quem não implementa) muda.
   */
  static async refreshCapabilities(academy, token, { force = false } = {}) {
    const last = academy.capabilities_checked_at ? new Date(academy.capabilities_checked_at).getTime() : 0;
    if (!force && Date.now() - last < 24 * 3600 * 1000) return academy.pay_callback === true;
    const res = await gymProvider.getCapabilities(academy.api_base_url, token);
    let supported;
    if (res.data) supported = res.data.supports_paid_callback === true;
    else if (res.status === 404) supported = false;
    else return academy.pay_callback === true;
    await AcademyStorage.setCapabilities(pool, academy.id_academy, { pay_callback: supported });
    return supported;
  }

  // Sync imediato de uma academia (botão do dono / pós-vínculo).
  static async syncNow(id_academy) {
    const academy = await AcademyStorage.getById(pool, id_academy);
    if (!academy) return { error: "Academia não encontrada" };
    try {
      await this.syncAcademy(academy);
      const fresh = await AcademyStorage.getById(pool, id_academy);
      return { sync_status: fresh.sync_status, sync_error: fresh.sync_error, last_sync_at: fresh.last_sync_at };
    } catch (err) {
      log.error("syncNow.fail", { id_academy, error: err.message });
      return { error: "Falha na sincronização" };
    }
  }

  // ─── ADM (PF5b): sincronização só manual por padrão ────────────────────────
  // Lista as academias com o estado da última sincronização, para o botão
  // "Sincronizar agora" do painel. `has_api` = tem endereço e chave da API.
  static async listForAdmin() {
    const r = await pool.query(
      `SELECT id_academy, nome, cidade, uf, is_active, sync_status, sync_error, last_sync_at,
              (api_base_url IS NOT NULL AND api_token_enc IS NOT NULL) AS has_api
         FROM public.tb_academy
        ORDER BY is_active DESC, nome ASC
        LIMIT 500`
    );
    return { academies: r.rows, auto_sync: require("../utils/moduleSchedule").academySyncAuto() };
  }

  static async adminSyncNow(id_academy) {
    if (!UUID_RE.test(String(id_academy || ""))) return { error: "Academia não encontrada", statusCode: 404 };
    const result = await this.syncNow(id_academy);
    if (result.error === "Academia não encontrada") return { ...result, statusCode: 404 };
    if (!result.error) log.info("admin_sync", { id_academy, sync_status: result.sync_status });
    return result;
  }

  static startSweeper() {
    if (sweeperTimer) return;
    sweeperTimer = setInterval(async () => {
      if (!leaderOnly()) return; // auditoria global F6a-2: só a instância líder
      try {
        const academies = await AcademyStorage.listForSync(pool, 10);
        for (const academy of academies) {
          try {
            await this.syncAcademy(academy);
          } catch (err) {
            log.error("sweep.academy.fail", { id_academy: academy.id_academy, error: err.message });
            await AcademyStorage.setSync(pool, academy.id_academy, { status: "error", error: err.message }).catch(() => {});
          }
        }
      } catch (err) {
        log.error("sweep.fail", { error: err.message });
      }
    }, SWEEP_INTERVAL_MS);
    if (sweeperTimer.unref) sweeperTimer.unref();
    log.info("sweeper.started", { interval_ms: SWEEP_INTERVAL_MS });
  }
}

module.exports = AcademySyncService;
