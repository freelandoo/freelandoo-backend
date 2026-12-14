// Eventos (fatia E7 — docs/eventos/PLANO_EVENTOS.md, Q11–Q13).
//
// - Cadastro manual: adulto com conta ativa; perfil verificado (inclui admin)
//   publica direto, o resto entra `pending` e só aparece depois do admin.
//   Suspeita de duplicado: a pessoa vê os parecidos antes; se confirmar que é
//   outro, vai para a fila mesmo sendo verificado (o admin decide).
// - Edição pelo autor até o fim do evento; quem não é verificado volta para a
//   fila ao editar. Cancelar/adiar é mudar o status (E8 avisa quem salvou).
// - Denúncia: 1 por pessoa × evento; 5 distintas tiram o evento MANUAL do ar
//   até o admin olhar (importado fica, a fonte é pública).
// - Sugestão de correção de evento importado/alheio: vira override_* quando o
//   admin aprova; o dado da fonte nunca é sobrescrito.

const pool = require("../databases");
const { createLogger, runWithLogs } = require("../utils/logger");
const EventsStorage = require("../storages/EventsStorage");
const CinemaStorage = require("../storages/CinemaStorage");
const Store = require("../storages/EventsManualStorage");
const Rules = require("../utils/eventManual");
const { assertSenderEligible } = require("../utils/socialPolicy");
const ChatModerationService = require("./ChatModerationService");
const uploadEventCoverToR2 = require("../integrations/r2/uploadEventCover");
const EventsNotifyService = require("./EventsNotifyService");

const log = createLogger("EventsManualService");

function parseId(v) {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const imageBase = () => process.env.R2_PUBLIC_URL || "";

async function inTx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

class EventsManualService {
  /** Adulto + conta ativa; devolve { verified } ou { error }. */
  static async _author(user) {
    if (!user?.id_user) return { error: { error: "Entre para continuar.", statusCode: 401 } };
    const denied = await assertSenderEligible(pool, user.id_user);
    if (denied) return { error: denied };
    const a = await CinemaStorage.author(pool, user.id_user);
    if (!a?.active) return { error: { error: "Conta indisponível.", statusCode: 403 } };
    if (!a.is_adult) return { error: { error: "Cadastro só para maiores de 18.", statusCode: 403, code: "adults_only" } };
    return { verified: !!a.verified };
  }

  /** Filtro de termos bloqueados (o mesmo do chat) no título e na descrição. */
  static async _screen(_id_user, v) {
    for (const [field, text] of [["title", v.title], ["description", v.description]]) {
      if (!text) continue;
      const mod = await ChatModerationService.screenText(text);
      if (mod.action === "mask" && mod.masked_content) v[field] = mod.masked_content;
      else if (mod.action !== "allow" && mod.action !== "warn") {
        return { error: "Texto não aceito. Revise o cadastro.", statusCode: 422, code: "moderated" };
      }
    }
    return null;
  }

  static async _venueId(db, v, id_user) {
    if (v.venue.id_venue) {
      const venue = await Store.venue(db, v.venue.id_venue);
      if (!venue || venue.cod_municipio !== v.cod_municipio || venue.moderation !== "approved") {
        return { error: "Local inválido para esta cidade.", statusCode: 400, code: "bad_venue" };
      }
      return { id: venue.id_venue };
    }
    return { id: await Store.findOrCreateVenue(db, v.venue, v.cod_municipio, id_user) };
  }

  /** Valida o corpo inteiro (forma, cidade, série, termos). */
  static async _prepare(user, body) {
    const r = Rules.validateEvent(body || {}, { imageBase: imageBase() });
    if (r.error) return r;
    const v = r.value;
    if (!(await EventsStorage.municipioByCode(pool, v.cod_municipio))) return { error: "Cidade inválida.", statusCode: 400, code: "bad_city" };
    if (v.id_series && !(await Store.seriesById(pool, v.id_series))) return { error: "Série não encontrada.", statusCode: 400, code: "bad_series" };
    const blocked = await this._screen(user.id_user, v);
    if (blocked) return blocked;
    return { value: v };
  }

  // ─── Autor ────────────────────────────────────────────────────────────────
  /** POST /events/submissions */
  static async create(user, body) {
    return runWithLogs(log, "create", () => ({ id_user: user?.id_user }), async () => {
      const a = await this._author(user);
      if (a.error) return a.error;
      const stats = await Store.submissionStats(pool, user.id_user);
      if (stats.pending >= Rules.MAX_PENDING_PER_USER) {
        return { error: "Você já tem muitos eventos esperando aprovação. Aguarde a análise.", statusCode: 429, code: "too_many_pending" };
      }
      if (stats.last_day >= Rules.MAX_SUBMISSIONS_PER_DAY) {
        return { error: "Limite de cadastros por dia atingido.", statusCode: 429, code: "daily_limit" };
      }
      const p = await this._prepare(user, body);
      if (p.error) return p;
      const v = p.value;
      const dups = await Store.duplicateCandidates(pool, {
        cod: v.cod_municipio, title_norm: v.title_norm, starts: v.occurrences.map((o) => o.starts_at),
      });
      if (dups.length && !v.confirm_not_duplicate) {
        // 200 com a lista (o envelope de erro não leva os candidatos).
        return { needs_confirm: true, code: "possible_duplicate", candidates: dups };
      }
      // Série nova pedida por verificado nasce na hora; dos outros, o admin cria ao aprovar.
      const moderation = a.verified && !dups.length ? "approved" : "pending";
      const out = await inTx(async (db) => {
        const venue = await this._venueId(db, v, user.id_user);
        if (venue.error) return venue;
        if (v.series_name && moderation === "approved") {
          v.id_series = await Store.createSeries(db, v.series_name, v.category);
          v.series_name = null;
        }
        return Store.insertManual(db, v, {
          id_user: user.id_user, moderation, id_venue: venue.id, possible_duplicate_of: dups[0]?.id_event || null,
        });
      });
      if (out.error) return out;
      log.info("event.manual.created", { id_event: out.id_event, moderation: out.moderation });
      return { id_event: out.id_event, moderation: out.moderation, pending: out.moderation === "pending" };
    });
  }

  /** GET /events/submissions/mine */
  static async mine(user) {
    return runWithLogs(log, "mine", () => ({ id_user: user?.id_user }), async () => {
      const items = await Store.mine(pool, user.id_user);
      return { items };
    });
  }

  /** GET /events/submissions/:id — o formulário de edição (só o autor ou admin). */
  static async getForEdit(id, user) {
    return runWithLogs(log, "getForEdit", () => ({ id }), async () => {
      const id_event = parseId(id);
      if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
      const ev = await Store.raw(pool, id_event);
      if (!ev || ev.origin !== "manual" || ev.created_by !== user.id_user) return { error: "Evento não encontrado.", statusCode: 404 };
      const occurrences = await Store.occurrences(pool, id_event);
      const { created_by: _c, possible_duplicate_of: _p, duplicate_of: _d, ...pub } = ev;
      return {
        event: pub,
        occurrences,
        can_edit: Rules.canEdit(ev, user.id_user),
        can_delete: Rules.canDelete(ev, user.id_user),
      };
    });
  }

  /** PUT /events/submissions/:id */
  static async update(id, user, body) {
    return runWithLogs(log, "update", () => ({ id }), async () => {
      const id_event = parseId(id);
      if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
      const a = await this._author(user);
      if (a.error) return a.error;
      const ev = await Store.raw(pool, id_event);
      if (!ev || ev.origin !== "manual" || ev.created_by !== user.id_user) return { error: "Evento não encontrado.", statusCode: 404 };
      if (!Rules.canEdit(ev, user.id_user)) return { error: "Este evento já acabou e não pode mais ser editado.", statusCode: 409, code: "event_ended" };
      const p = await this._prepare(user, body);
      if (p.error) return p;
      const v = p.value;
      const dups = await Store.duplicateCandidates(pool, {
        cod: v.cod_municipio, title_norm: v.title_norm, starts: v.occurrences.map((o) => o.starts_at), exceptId: id_event,
      });
      if (dups.length && !v.confirm_not_duplicate) {
        // 200 com a lista (o envelope de erro não leva os candidatos).
        return { needs_confirm: true, code: "possible_duplicate", candidates: dups };
      }
      // Verificado continua no ar; quem não é volta para a fila (a mudança precisa ser olhada).
      const moderation = a.verified && !dups.length && ev.moderation !== "rejected" ? ev.moderation : "pending";
      const out = await inTx(async (db) => {
        const venue = await this._venueId(db, v, user.id_user);
        if (venue.error) return venue;
        if (v.series_name && moderation === "approved") {
          v.id_series = await Store.createSeries(db, v.series_name, v.category);
          v.series_name = null;
        }
        return Store.updateManual(db, id_event, v, {
          moderation, id_venue: venue.id, possible_duplicate_of: dups[0]?.id_event || null,
        });
      });
      if (!out || out.error) return out || { error: "Evento não encontrado.", statusCode: 404 };
      // E8: mudou status ou data de um evento que já estava (e continua) no ar → avisa quem salvou.
      if (ev.moderation === "approved" && out.moderation === "approved") {
        void EventsNotifyService.notifyChange(id_event, ev,
          { status: v.status, starts_at: v.occurrences[0]?.starts_at || ev.starts_at },
          { actor: user.id_user, title: v.title });
      }
      return { id_event, moderation: out.moderation, pending: out.moderation === "pending" };
    });
  }

  /** PATCH /events/submissions/:id/status {status} — cancelar/adiar/reativar sem passar pela fila. */
  static async setStatus(id, user, body = {}) {
    return runWithLogs(log, "setStatus", () => ({ id }), async () => {
      const id_event = parseId(id);
      if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
      if (!Rules.STATUSES.includes(body.status)) return { error: "Situação inválida.", statusCode: 400 };
      const ev = await Store.raw(pool, id_event);
      if (!ev || ev.origin !== "manual" || ev.created_by !== user.id_user) return { error: "Evento não encontrado.", statusCode: 404 };
      if (!Rules.canEdit(ev, user.id_user)) return { error: "Este evento já acabou.", statusCode: 409, code: "event_ended" };
      await Store.setStatus(pool, id_event, body.status);
      // E8: cancelado/adiado/reativado → avisa quem salvou, vai ou tem interesse.
      if (ev.moderation === "approved") {
        void EventsNotifyService.notifyChange(id_event, ev, { status: body.status, starts_at: ev.starts_at },
          { actor: user.id_user, title: ev.title });
      }
      return { id_event, status: body.status };
    });
  }

  /** DELETE /events/submissions/:id — só o que nunca foi ao ar. */
  static async remove(id, user) {
    return runWithLogs(log, "remove", () => ({ id }), async () => {
      const id_event = parseId(id);
      if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
      const ev = await Store.raw(pool, id_event);
      if (!ev || ev.origin !== "manual" || ev.created_by !== user.id_user) return { error: "Evento não encontrado.", statusCode: 404 };
      if (!Rules.canDelete(ev, user.id_user)) {
        return { error: "Evento publicado não se apaga: cancele para avisar quem salvou.", statusCode: 409, code: "cancel_instead" };
      }
      await Store.deleteManual(pool, id_event);
      return { ok: true };
    });
  }

  /** POST /events/uploads/cover (multipart `cover`) */
  static async uploadCover(user, file) {
    return runWithLogs(log, "uploadCover", () => ({ id_user: user?.id_user }), async () => {
      const a = await this._author(user);
      if (a.error) return a.error;
      if (!file) return { error: "Envie uma imagem.", statusCode: 400 };
      try {
        return { url: await uploadEventCoverToR2({ file }) };
      } catch (err) {
        log.error("cover.upload.fail", { message: err.message });
        return { error: "Falha ao subir a imagem.", statusCode: 502 };
      }
    });
  }

  /** GET /events/venues?city=&q= — locais já conhecidos na cidade. */
  static async venues(query = {}) {
    const cod = Number(query.city);
    if (!Number.isInteger(cod) || cod < 1_000_000) return { error: "Cidade inválida.", statusCode: 400 };
    return { venues: await Store.venuesOfCity(pool, cod, String(query.q || "").slice(0, 80)) };
  }

  /** GET /events/series-search?q= */
  static async searchSeries(query = {}) {
    const q = String(query.q || "").trim().slice(0, 80);
    if (q.length < 2) return { series: [] };
    return { series: await Store.searchSeries(pool, q) };
  }

  // ─── Denúncia e sugestão (qualquer evento no ar) ──────────────────────────
  static async _live(id) {
    const id_event = parseId(id);
    if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
    const ev = await Store.exists(pool, id_event);
    if (!ev || ev.moderation !== "approved") return { error: "Evento não encontrado.", statusCode: 404 };
    return { id_event };
  }

  /** POST /events/:id/report {reason_category, reason?} */
  static async report(id, user, body) {
    return runWithLogs(log, "report", () => ({ id }), async () => {
      const live = await this._live(id);
      if (live.error) return live;
      const v = Rules.validateReport(body || {});
      if (v.error) return v;
      const r = await Store.report(pool, live.id_event, user.id_user, v.value);
      let hidden = false;
      if (r.created && r.pending >= Rules.REPORTS_TO_HIDE) hidden = await Store.hideForReports(pool, live.id_event);
      if (hidden) log.warn("event.hidden_by_reports", { id_event: live.id_event, reports: r.pending });
      return { ok: true, already: !r.created };
    });
  }

  /** POST /events/:id/suggest {title?, description?, category?, image_url?, note?} */
  static async suggest(id, user, body) {
    return runWithLogs(log, "suggest", () => ({ id }), async () => {
      const live = await this._live(id);
      if (live.error) return live;
      const a = await this._author(user);
      if (a.error) return a.error;
      const cur = await EventsStorage.get(pool, live.id_event);
      const v = Rules.validateSuggestion(body || {}, cur || {}, { imageBase: imageBase() });
      if (v.error) return v;
      const probe = { title: v.value.fields.title, description: v.value.fields.description };
      const blocked = await this._screen(user.id_user, probe);
      if (blocked) return blocked;
      if (probe.title) v.value.fields.title = probe.title;
      if (probe.description) v.value.fields.description = probe.description;
      await Store.saveSuggestion(pool, live.id_event, user.id_user, v.value);
      return { ok: true };
    });
  }

  // ─── Admin ────────────────────────────────────────────────────────────────
  /** GET /events/admin/moderation — eventos, sugestões, denúncias e o cinema (E6). */
  static async adminQueue() {
    const [q, cinema] = await Promise.all([Store.adminQueue(pool), CinemaStorage.pending(pool)]);
    const events = await Promise.all(q.events.map(async (e) => ({ ...e, occurrences: await Store.occurrences(pool, e.id_event) })));
    return { ...q, events, cinema };
  }

  /** POST /events/admin/moderation/event {id, decision, note?, duplicate_of?} */
  static async adminModerateEvent(user, body = {}) {
    const id_event = parseId(body.id);
    const decision = body.decision === "approved" || body.decision === "rejected" ? body.decision : null;
    if (!id_event || !decision) return { error: "Pedido inválido.", statusCode: 400 };
    const duplicate_of = body.duplicate_of == null ? null : parseId(body.duplicate_of);
    const note = body.note ? String(body.note).trim().slice(0, 300) : null;
    return inTx(async (db) => {
      const ev = await Store.raw(db, id_event);
      if (!ev || ev.origin !== "manual" || ev.moderation !== "pending") return { error: "Não encontrado.", statusCode: 404 };
      let id_series = null;
      if (decision === "approved" && ev.pending_series_name && !ev.id_series) {
        id_series = await Store.createSeries(db, ev.pending_series_name, ev.category);
      }
      const ok = await Store.moderateEvent(db, id_event, {
        decision, note: decision === "rejected" ? note || "Não aprovado pela moderação." : null,
        id_admin: user.id_user, id_series, duplicate_of: decision === "rejected" ? duplicate_of : null,
      });
      if (ok) {
        // E8: o autor fica sabendo (fora da transação, sem atrasar a resposta).
        setImmediate(() => void EventsNotifyService.notifyModerated(ev, decision === "approved",
          decision === "rejected" ? note || "Não aprovado pela moderação." : null));
      }
      return ok ? { ok: true } : { error: "Não encontrado.", statusCode: 404 };
    });
  }

  /** POST /events/admin/moderation/suggestion {id, decision} — aprovar grava override_*. */
  static async adminDecideSuggestion(user, body = {}) {
    const id = parseId(body.id);
    const decision = body.decision === "approved" || body.decision === "rejected" ? body.decision : null;
    if (!id || !decision) return { error: "Pedido inválido.", statusCode: 400 };
    const s = await Store.suggestion(pool, id);
    if (!s || s.status !== "pending") return { error: "Não encontrado.", statusCode: 404 };
    if (decision === "approved") await Store.setOverride(pool, s.id_event, Rules.overrideColumns(s.fields || {}));
    await Store.decideSuggestion(pool, id, decision, user.id_user);
    return { ok: true };
  }

  /** POST /events/admin/moderation/report {id_event, decision: dismissed|actioned} */
  static async adminResolveReports(user, body = {}) {
    const id_event = parseId(body.id_event);
    const decision = body.decision === "dismissed" || body.decision === "actioned" ? body.decision : null;
    if (!id_event || !decision) return { error: "Pedido inválido.", statusCode: 400 };
    await Store.resolveReports(pool, id_event, decision, user.id_user);
    return { ok: true };
  }

  /** PUT /events/admin/events/:id/override {title?, description?, image_url?, category?} (null limpa) */
  static async adminOverride(id, body = {}) {
    const id_event = parseId(id);
    if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
    const cols = Rules.overrideColumns(body);
    if (!Object.keys(cols).length) return { error: "Nada para mudar.", statusCode: 400 };
    const ok = await Store.setOverride(pool, id_event, cols);
    return ok ? { ok: true } : { error: "Não encontrado.", statusCode: 404 };
  }

  /** POST /events/admin/events/:id/duplicate {duplicate_of: id|null} */
  static async adminSetDuplicate(id, body = {}) {
    const id_event = parseId(id);
    if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
    const dup = body.duplicate_of == null ? null : parseId(body.duplicate_of);
    if (body.duplicate_of != null && !dup) return { error: "Evento original inválido.", statusCode: 400 };
    if (dup) {
      const orig = await Store.exists(pool, dup);
      if (!orig || orig.duplicate_of) return { error: "O original precisa existir e não ser duplicado.", statusCode: 400 };
    }
    const ok = await Store.setDuplicate(pool, id_event, dup);
    return ok ? { ok: true } : { error: "Não encontrado.", statusCode: 404 };
  }
}

module.exports = EventsManualService;
