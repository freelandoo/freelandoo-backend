// Eventos (fatia E8 — docs/eventos/PLANO_EVENTOS.md, Q14 e Q15).
//
// - Recomendação determinística e explicável (utils/eventRecommend.js):
//   categorias favoritas × histórico × cidade/raio × data × amigos (só
//   contagem, mínimo 2). `personalize=false` = só "popular na cidade".
// - Avisos pelo sino que já existe (tb_notification). Padrão: só
//   alteração/cancelamento de evento salvo/"vou"/interesse. Lembrete da
//   véspera, "amigos vão" e sugestão da semana são opcionais, respeitam o
//   teto diário e só saem das 9h às 21h de Brasília.
// - Mudança vem do cadastro manual (status ou data); o importador do Mapas
//   Culturais não traz status, então não gera aviso.

const pool = require("../databases");
const { createLogger, runWithLogs } = require("../utils/logger");
const EventsStorage = require("../storages/EventsStorage");
const Store = require("../storages/EventsNotifyStorage");
const Rules = require("../utils/eventRecommend");
const NotificationService = require("./NotificationService");

const log = createLogger("EventsNotifyService");

const REC_RADIUS_KM = 50;
const REC_DAYS = 30;
const FRIENDS_DAYS = 14;
const REC_MIN_SCORE = 4;
const TICK_MS = 30 * 60_000;
const USERS_PER_TICK = 2000;

const parseCod = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1_000_000 && n <= 9_999_999 ? n : null;
};
const midnightBrasilia = (now, plusDays = 0) => new Date(`${Rules.brasiliaDate(now, plusDays)}T00:00:00-03:00`);
const short = (s, n = 120) => (typeof s === "string" ? s.slice(0, n) : null);

class EventsNotifyService {
  // ─── Preferências ─────────────────────────────────────────────────────────
  static async getPrefs(user) {
    return { prefs: Rules.prefsOf(await Store.prefs(pool, user.id_user)) };
  }

  static async setPrefs(user, body = {}) {
    return runWithLogs(log, "setPrefs", () => ({ id_user: user.id_user }), async () => {
      const v = Rules.validatePrefs(body);
      if (v.error) return { error: v.error, statusCode: 400 };
      const next = { ...Rules.prefsOf(await Store.prefs(pool, user.id_user)), ...v.value };
      return { prefs: Rules.prefsOf(await Store.savePrefs(pool, user.id_user, next)) };
    });
  }

  // ─── Recomendação ─────────────────────────────────────────────────────────
  /** Os candidatos já pontuados para uma pessoa (ou anônimo) numa cidade. */
  static async _ranked(city, user, prefs, { days = REC_DAYS, limit = 12, now = new Date() } = {}) {
    const cities = await EventsStorage.nearbyCities(pool, city, REC_RADIUS_KM);
    const km = new Map(cities.map((c) => [c.cod_municipio, c.km]));
    const to = new Date(now.getTime() + days * 86_400_000);
    const id_user = user?.id_user || null;
    const personalize = !!id_user && prefs.personalize;
    const [rows, favorites, history] = await Promise.all([
      Store.candidates(pool, { cods: cities.map((c) => c.cod_municipio), from: now, to, id_user }),
      personalize ? EventsStorage.favoriteCategories(pool, id_user) : null,
      personalize ? Store.historyCategories(pool, id_user) : [],
    ]);
    // A mesma atração cadastrada 2× pela fonte (ids diferentes) vira 1 card:
    // fica a sessão mais cedo (as linhas já vêm por data).
    const seen = new Set();
    const unique = rows.filter((e) => {
      const k = `${e.title_norm}|${e.cod_municipio}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const cands = unique.map(({ title_norm: _t, ...e }) => ({
      ...e,
      distance_km: km.get(e.cod_municipio) ?? null,
      same_city: e.cod_municipio === city.cod_municipio,
    }));
    return Rules.rank(cands, { favorites, history, personalize, now }, limit);
  }

  /** GET /events/recommended?city=&limit= (optionalAuth). */
  static async recommended(query = {}, user = null) {
    return runWithLogs(log, "recommended", () => ({ city: query.city }), async () => {
      const cod = parseCod(query.city);
      if (query.city != null && query.city !== "" && !cod) return { error: "Cidade inválida.", statusCode: 400 };
      let city = null;
      if (cod) city = await EventsStorage.municipioByCode(pool, cod);
      else if (user?.id_user) city = await EventsStorage.cityOfUser(pool, user.id_user);
      if (!city) return { needs_city: true, events: [] };
      const prefs = user?.id_user ? Rules.prefsOf(await Store.prefs(pool, user.id_user)) : Rules.DEFAULT_PREFS;
      const limit = Math.max(1, Math.min(24, Number.parseInt(query.limit, 10) || 12));
      const ranked = await this._ranked(city, user, prefs, { limit });
      const personal = !!user?.id_user && prefs.personalize;
      return {
        city: { cod_municipio: city.cod_municipio, nome: city.nome, uf: city.uf },
        mode: personal ? "personal" : "popular",
        personalize: prefs.personalize,
        // Só os motivos saem: contagem de amigos abaixo do mínimo nunca aparece.
        events: ranked.map(({ friends: _f, interested: _i, score: _s, same_city, ...e }) => ({
          ...e,
          other_city: !same_city,
          reasons: personal ? e.reasons : e.reasons.filter((r) => !r.startsWith("friends")),
        })),
      };
    });
  }

  // ─── Avisos de mudança (sempre que a pessoa não desligou) ─────────────────
  /**
   * Chamado depois que o autor muda status/data de um evento no ar.
   * Fire-and-forget: erro aqui nunca derruba a edição.
   */
  static async notifyChange(id_event, before, after, { actor = null, title = null } = {}) {
    try {
      const kind = Rules.changeKind(before, after);
      if (!kind) return 0;
      const ids = await Store.changeRecipients(pool, id_event, actor);
      const bucket = new Date().toISOString().slice(0, 16);
      let sent = 0;
      for (const id_user of ids) {
        if (!(await Store.logSent(pool, id_user, id_event, `change:${kind}:${bucket}`, false))) continue;
        await NotificationService.notifyEvent({
          recipient_user_id: id_user,
          type: "event_changed",
          id_event,
          payload: { title: short(title), change: kind, starts_at: after.starts_at || null },
        });
        sent += 1;
      }
      if (sent) log.info("change.sent", { id_event, kind, sent });
      return sent;
    } catch (e) {
      log.warn("change.fail", { id_event, error: e.message });
      return 0;
    }
  }

  /** O autor fica sabendo da decisão da fila (aprovado ou recusado + motivo). */
  static async notifyModerated(ev, approved, note = null) {
    if (!ev?.created_by) return null;
    return NotificationService.notifyEvent({
      recipient_user_id: ev.created_by,
      type: "event_moderated",
      id_event: ev.id_event,
      payload: { title: short(ev.title), approved: !!approved, note: approved ? null : short(note, 300) },
    }).catch(() => null);
  }

  // ─── Varredor dos avisos opcionais ────────────────────────────────────────
  static async _forUser(p, now) {
    const prefs = Rules.prefsOf(p);
    let left = Rules.capLeft(prefs, await Store.sentSince(pool, p.id_user, midnightBrasilia(now)));
    let sent = 0;
    const send = async (id_event, kind, type, payload) => {
      if (!(await Store.logSent(pool, p.id_user, id_event, kind, true))) return false;
      const row = await NotificationService.notifyEvent({ recipient_user_id: p.id_user, type, id_event, payload });
      if (!row) {
        await Store.unlog(pool, p.id_user, id_event, kind); // não gastou o teto à toa
        return false;
      }
      left -= 1;
      sent += 1;
      return true;
    };

    // 1) Lembrete da véspera: o que a pessoa salvou ou disse que vai, amanhã.
    if (prefs.notify_reminders && left > 0) {
      const day = Rules.brasiliaDate(now, 1);
      const evs = await Store.reminderEvents(pool, p.id_user, midnightBrasilia(now, 1), midnightBrasilia(now, 2));
      for (const ev of evs) {
        if (left <= 0) break;
        await send(ev.id_event, `reminder:${day}`, "event_reminder", { title: short(ev.title), starts_at: ev.starts_at });
      }
    }

    const needCity = (prefs.notify_friends_going || prefs.notify_recommended) && left > 0;
    const city = needCity ? await EventsStorage.cityOfUser(pool, p.id_user) : null;

    // 2) "N amigos vão": no máximo 1 por dia, cada evento uma vez só.
    if (city && prefs.notify_friends_going && left > 0) {
      const last = await Store.lastSentOfKind(pool, p.id_user, "friends");
      if (!last || now - new Date(last) > 20 * 3_600_000) {
        const ranked = await this._ranked(city, { id_user: p.id_user }, { ...prefs, personalize: true },
          { days: FRIENDS_DAYS, limit: 200, now });
        const withFriends = ranked.filter((e) => e.friends >= Rules.FRIENDS_MIN)
          .sort((a, b) => b.friends - a.friends || new Date(a.next_at) - new Date(b.next_at));
        for (const ev of withFriends) {
          if (await send(ev.id_event, "friends", "event_friends_going",
            { title: short(ev.title), count: ev.friends, starts_at: ev.next_at })) break;
        }
      }
    }

    // 3) Sugestão da semana: a mais bem pontuada que ainda não foi sugerida.
    if (city && prefs.notify_recommended && left > 0) {
      const last = await Store.lastSentOfKind(pool, p.id_user, "recommended");
      if (!last || now - new Date(last) > 6 * 86_400_000) {
        const ranked = await this._ranked(city, { id_user: p.id_user }, prefs, { limit: 10, now });
        for (const ev of ranked.filter((e) => e.score >= REC_MIN_SCORE)) {
          if (await send(ev.id_event, "recommended", "event_recommended",
            { title: short(ev.title), starts_at: ev.next_at, reasons: ev.reasons.filter((r) => !r.startsWith("friends")) })) break;
        }
      }
    }
    return sent;
  }

  static async tick(now = new Date(), { force = false } = {}) {
    if (this._running) return { skipped: "running" };
    if (!force && Rules.inQuietHours(now)) return { skipped: "quiet_hours" };
    this._running = true;
    const client = await pool.connect();
    let locked = false;
    const out = { users: 0, sent: 0 };
    try {
      const r = await client.query(`SELECT pg_try_advisory_lock(hashtext('events_notify')) AS ok`);
      locked = r.rows[0]?.ok === true;
      if (!locked) return { skipped: "locked" };
      let after = null;
      while (out.users < USERS_PER_TICK) {
        const batch = await Store.optInUsers(pool, after, 200);
        if (!batch.length) break;
        for (const p of batch) {
          try {
            out.sent += await this._forUser(p, now);
          } catch (e) {
            log.warn("notify.user_fail", { error: e.message });
          }
          out.users += 1;
        }
        after = batch[batch.length - 1].id_user;
      }
      if (out.sent) log.info("notify.tick", out);
      return out;
    } catch (e) {
      log.error("notify.fail", { error: e.message });
      return { error: e.message };
    } finally {
      if (locked) await client.query(`SELECT pg_advisory_unlock(hashtext('events_notify'))`).catch(() => {});
      client.release();
      this._running = false;
    }
  }

  static startSweeper() {
    if (this._timer || process.env.EVENTS_SWEEPER === "off" || process.env.EVENTS_NOTIFY === "off") return;
    this._timer = setInterval(() => void this.tick(), TICK_MS);
    if (this._timer.unref) this._timer.unref();
    log.info("notify.sweeper.started", {});
  }
}

module.exports = EventsNotifyService;
