// Eventos (E9, mig 770) — painel admin: fontes (ligar, intervalo, rodar agora),
// corridas e erros, cobertura por município, duplicados, cancelados, cinemas e
// o varredor de avisos (E8). Tela: /administracao/eventos.

const pool = require("../databases");
const { createLogger, runWithLogs } = require("../utils/logger");
const EventsStorage = require("../storages/EventsStorage");
const Store = require("../storages/EventsAdminStorage");
const Rules = require("../utils/eventAdmin");
const { normText } = require("../utils/eventCategories");

const log = createLogger("EventsAdminService");
const running = new Set(); // fontes rodando neste processo (o "rodar agora" é em segundo plano)

const parseId = (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

class EventsAdminService {
  /** GET /events/admin/overview — tudo o que a primeira aba precisa numa ida. */
  static async overview() {
    return runWithLogs(log, "overview", () => ({}), async () => {
      await Store.closeStaleRuns(pool);
      const [sources, errors, byUf, notify, recent] = await Promise.all([
        Store.sources(pool),
        Store.runs(pool, { errorsOnly: true, limit: 20 }),
        Store.coverageByUf(pool),
        Store.notifyStats(pool, 7),
        Store.recentLog(pool, 20),
      ]);
      return {
        sources: sources.map((s) => ({ ...s, running: !!s.running || running.has(s.id_source) })),
        errors,
        by_uf: byUf,
        notify,
        log: recent,
      };
    });
  }

  /** PATCH /events/admin/sources/:id {is_enabled?, interval_min?, window_days?} */
  static async updateSource(admin, id, body = {}) {
    const id_source = parseId(id);
    if (!id_source) return { error: "Fonte inválida.", statusCode: 400 };
    const p = Rules.sourcePatch(body);
    if (p.error) return { error: p.error, statusCode: 400 };
    const row = await Store.updateSource(pool, id_source, p.cols);
    if (!row) return { error: "Fonte não encontrada.", statusCode: 404 };
    await Store.log(pool, admin?.id_user, "source_update", row.source_key, p.cols);
    return { source: row };
  }

  /** POST /events/admin/sources/:id/run — roda em segundo plano; a tela acompanha pelas corridas. */
  static async runSource(admin, id) {
    const id_source = parseId(id);
    if (!id_source) return { error: "Fonte inválida.", statusCode: 400 };
    const source = await EventsStorage.sourceById(pool, id_source);
    if (!source) return { error: "Fonte não encontrada.", statusCode: 404 };
    if (source.config?.on_demand) {
      return { error: "Esta fonte roda por cidade (cinemas): use \"Reconsultar\" na aba Cinemas.", statusCode: 409 };
    }
    if (running.has(id_source)) return { started: false, running: true };
    running.add(id_source);
    await Store.log(pool, admin?.id_user, "source_run", source.source_key);
    const EventsService = require("./EventsService");
    void EventsService.syncSource(source)
      .catch((e) => log.error("run.fail", { id_source, error: e.message }))
      .finally(() => running.delete(id_source));
    return { started: true };
  }

  /** GET /events/admin/runs?source=&errors=1 */
  static async runs(query = {}) {
    const id_source = query.source ? parseId(query.source) : null;
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    return { runs: await Store.runs(pool, { id_source, errorsOnly: query.errors === "1", limit }) };
  }

  /** GET /events/admin/coverage?uf=&q= */
  static async coverage(query = {}) {
    const uf = /^[A-Za-z]{2}$/.test(query.uf || "") ? query.uf.toUpperCase() : null;
    const q = typeof query.q === "string" && query.q.trim().length >= 2 ? query.q.trim().slice(0, 60) : null;
    const [cities, by_uf, uncovered] = await Promise.all([
      Store.coverage(pool, { uf, q }),
      Store.coverageByUf(pool),
      Store.uncoveredCities(pool, 20),
    ]);
    return { cities, by_uf, uncovered };
  }

  // ─── Duplicados ───────────────────────────────────────────────────────────
  /** GET /events/admin/duplicates?city= */
  static async duplicates(query = {}) {
    const cod = query.city ? parseId(query.city) : null;
    const [rows, merged, possible] = await Promise.all([
      Store.duplicateCandidates(pool, { cod }),
      Store.merged(pool, 40),
      Store.possibleDuplicates(pool, 50),
    ]);
    return { groups: Rules.groupDuplicates(rows).slice(0, 80), merged, possible };
  }

  /** POST /events/admin/duplicates/merge {main, ids[]} — mesma cidade e mesmo título (ou o admin manda). */
  static async merge(admin, body = {}) {
    const m = Rules.mergeIds(body.main, body.ids);
    if (!m) return { error: "Escolha o principal e ao menos um repetido.", statusCode: 400 };
    const rows = await Store.eventsBasic(pool, [m.main, ...m.ids]);
    const main = rows.find((r) => Number(r.id_event) === m.main);
    if (!main || main.duplicate_of || main.moderation !== "approved") {
      return { error: "O principal precisa existir, estar no ar e não ser duplicado.", statusCode: 400 };
    }
    const others = rows.filter((r) => Number(r.id_event) !== m.main);
    if (others.length !== m.ids.length) return { error: "Algum evento não existe.", statusCode: 404 };
    if (others.some((r) => r.cod_municipio !== main.cod_municipio)) {
      return { error: "Só junta eventos da mesma cidade.", statusCode: 400 };
    }
    const merged = await Store.merge(pool, m.main, m.ids);
    await Store.log(pool, admin?.id_user, "merge", m.main, { ids: m.ids });
    return { merged };
  }

  /** POST /events/admin/duplicates/merge-all {city?, same_venue_only=true} — junta todos os grupos sugeridos. */
  static async mergeAll(admin, body = {}) {
    const cod = body.city ? parseId(body.city) : null;
    const sameVenueOnly = body.same_venue_only !== false;
    const groups = Rules.groupDuplicates(await Store.duplicateCandidates(pool, { cod }));
    let n = 0;
    let g = 0;
    for (const grp of groups) {
      if (sameVenueOnly && !grp.same_venue) continue;
      const ids = grp.members.map((x) => Number(x.id_event)).filter((x) => x !== grp.main);
      n += await Store.merge(pool, grp.main, ids);
      g += 1;
    }
    await Store.log(pool, admin?.id_user, "merge", cod ? `city:${cod}` : "all", { groups: g, events: n, sameVenueOnly });
    return { groups: g, merged: n };
  }

  /** POST /events/admin/duplicates/unmerge {id} */
  static async unmerge(admin, body = {}) {
    const id_event = parseId(body.id);
    if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
    const res = await require("./EventsManualService").adminSetDuplicate(id_event, { duplicate_of: null });
    if (res.error) return res;
    await Store.log(pool, admin?.id_user, "unmerge", id_event);
    return { ok: true };
  }

  /** POST /events/admin/duplicates/possible {id, decision: duplicate|not_duplicate} */
  static async decidePossible(admin, body = {}) {
    const id_event = parseId(body.id);
    if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
    if (body.decision === "not_duplicate") {
      const ok = await Store.clearPossibleDuplicate(pool, id_event);
      if (!ok) return { error: "Não encontrado.", statusCode: 404 };
    } else if (body.decision === "duplicate") {
      const rows = await Store.possibleDuplicates(pool, 500);
      const row = rows.find((r) => Number(r.id_event) === id_event);
      if (!row) return { error: "Não está na fila.", statusCode: 404 };
      const res = await require("./EventsManualService").adminSetDuplicate(id_event, { duplicate_of: row.possible_duplicate_of });
      if (res.error) return res;
      await Store.clearPossibleDuplicate(pool, id_event);
    } else {
      return { error: "Decisão inválida.", statusCode: 400 };
    }
    await Store.log(pool, admin?.id_user, "possible_dup", id_event, { decision: body.decision });
    return { ok: true };
  }

  // ─── Cancelados / situação ────────────────────────────────────────────────
  /** GET /events/admin/status?q=|id= — os fora do normal + busca para mudar. */
  static async statusList(query = {}) {
    const off = await Store.offEvents(pool, 60);
    let found = [];
    const id = parseId(query.id || (/^\d+$/.test(String(query.q || "").trim()) ? query.q.trim() : null));
    if (id) found = await Store.search(pool, { id });
    else if (typeof query.q === "string" && query.q.trim().length >= 3) {
      found = await Store.search(pool, { q: normText(query.q.trim().slice(0, 80)) });
    }
    return { off, found };
  }

  /** POST /events/admin/events/:id/status {status} — vale para importado também; avisa quem marcou. */
  static async setStatus(admin, id, body = {}) {
    const id_event = parseId(id);
    if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
    if (!Rules.STATUSES.includes(body.status)) return { error: "Situação inválida.", statusCode: 400 };
    const ev = await Store.raw(pool, id_event);
    if (!ev) return { error: "Evento não encontrado.", statusCode: 404 };
    if (ev.status === body.status) return { ok: true, unchanged: true };
    await Store.setStatus(pool, id_event, body.status);
    let notified = 0;
    if (ev.moderation === "approved") {
      notified = await require("./EventsNotifyService").notifyChange(
        id_event, ev, { status: body.status, starts_at: ev.starts_at }, { actor: admin?.id_user, title: ev.title }
      );
    }
    await Store.log(pool, admin?.id_user, "status", id_event, { from: ev.status, to: body.status, notified });
    return { ok: true, notified };
  }

  /** PUT /events/admin/events/:id/sponsor {sponsored, sponsor_label?, affiliate_url?} — selo "Patrocinado" (E10). */
  static async setSponsor(admin, id, body = {}) {
    const id_event = parseId(id);
    if (!id_event) return { error: "Evento inválido.", statusCode: 400 };
    const p = Rules.sponsorPatch(body);
    if (p.error) return { error: p.error, statusCode: 400 };
    const ok = await Store.setSponsor(pool, id_event, p.value);
    if (!ok) return { error: "Evento não encontrado.", statusCode: 404 };
    await Store.log(pool, admin?.id_user, "sponsor", id_event, p.value);
    return { ok: true, ...p.value };
  }

  static async sponsored() {
    return { events: await Store.sponsoredList(pool, 50) };
  }

  // ─── Cinemas ──────────────────────────────────────────────────────────────
  /** GET /events/admin/cinemas */
  static async cinemas() {
    const [cities, totals] = await Promise.all([Store.cinemaCities(pool, 60), Store.cinemaTotals(pool)]);
    return { cities, totals };
  }

  /** POST /events/admin/cinemas/resync {city} — reconsulta o OpenStreetMap da cidade (em segundo plano). */
  static async resyncCinemas(admin, body = {}) {
    const cod = parseId(body.city);
    if (!cod) return { error: "Cidade inválida.", statusCode: 400 };
    await Store.releaseCinemaCity(pool, cod);
    const r = await require("./CinemaService").ensureCityCinemas(cod);
    if (r.disabled) return { error: "A fonte de cinemas (OpenStreetMap) está desligada.", statusCode: 409 };
    await Store.log(pool, admin?.id_user, "cinema_resync", cod);
    return { started: true };
  }

  // ─── Avisos (E8) ──────────────────────────────────────────────────────────
  /** POST /events/admin/notify/run — roda o varredor de avisos agora (fora do horário inclusive). */
  static async runNotify(admin) {
    const out = await require("./EventsNotifyService").tick(new Date(), { force: true });
    await Store.log(pool, admin?.id_user, "notify_run", null, out || {});
    return out;
  }
}

module.exports = EventsAdminService;
