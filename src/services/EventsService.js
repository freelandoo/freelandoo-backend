// Eventos (mig 763) — catálogo de eventos por município.
//
// O front NUNCA chama fonte externa: o varredor (EVENTS_SWEEPER=off desliga)
// puxa cada fonte no intervalo dela (tb_event_source.interval_min), grava,
// deduplica e registra a corrida. As rotas só leem o banco.

const pool = require("../databases");
const { createLogger, runWithLogs } = require("../utils/logger");
const PlatformStorage = require("../storages/PlatformStorage");
const EventsStorage = require("../storages/EventsStorage");
const Cat = require("../utils/eventCategories");
const { providerFor } = require("../integrations/events");

const log = createLogger("EventsService");

const PAGE = 24;

function parseCod(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1_000_000 && n <= 9_999_999 ? n : null;
}

function parseFree(v) {
  if (v === "1" || v === "true" || v === "free") return true;
  if (v === "0" || v === "false" || v === "paid") return false;
  return null;
}

class EventsService {
  static categories() {
    return { categories: Cat.CATEGORIES, periods: Cat.PERIODS, radii: Cat.RADII_KM };
  }

  static async getPlatform() {
    return runWithLogs(log, "getPlatform", () => ({}), async () => {
      const platform = await PlatformStorage.getOrCreatePlatform(pool, PlatformStorage.EVENTS_KIND);
      if (!platform) return { error: "Plataforma indisponível.", statusCode: 503 };
      return { community: platform };
    });
  }

  /** GET /events/cities?q= — até 12 municípios (mín. 2 letras). */
  static async searchCities(q) {
    const term = String(q || "").trim().slice(0, 60);
    if (term.length < 2) return { items: [] };
    return { items: await EventsStorage.searchCities(pool, term) };
  }

  /** GET /events/active-cities — onde já há agenda nos próximos 60 dias. */
  static async activeCities() {
    const from = new Date();
    const to = new Date(from.getTime() + 60 * 86_400_000);
    return { items: await EventsStorage.activeCities(pool, { from, to }) };
  }

  static async sources() {
    return { sources: await EventsStorage.publicSources(pool) };
  }

  /**
   * GET /events?city=<ibge>&period=&from=&to=&category=&free=&radius=&q=&page=
   * Sem `city`: a cidade do perfil (logado). Sem nenhuma: needs_city.
   */
  static async list(query = {}, user = null) {
    return runWithLogs(log, "list", () => ({ city: query.city }), async () => {
      let city = null;
      const cod = parseCod(query.city);
      if (query.city != null && query.city !== "" && !cod) return { error: "Cidade inválida.", statusCode: 400 };
      if (cod) city = await EventsStorage.municipioByCode(pool, cod);
      else if (user?.id_user) city = await EventsStorage.cityOfUser(pool, user.id_user);
      if (!city) return { needs_city: true, events: [], hasMore: false };

      const period = Cat.PERIODS.includes(query.period) ? query.period : "upcoming";
      const range = Cat.periodRange(period, new Date(), { from: query.from, to: query.to });
      if (!range) return { error: "Período inválido.", statusCode: 400 };

      const radius = Cat.RADII_KM.includes(Number(query.radius)) ? Number(query.radius) : 0;
      const category = query.category && query.category !== "free" ? String(query.category) : null;
      if (category && !Cat.isCategory(category)) return { error: "Categoria inválida.", statusCode: 400 };
      const free = query.category === "free" ? true : parseFree(query.free);
      const page = Math.max(0, Math.min(50, Number.parseInt(query.page, 10) || 0));
      const q = query.q ? String(query.q).slice(0, 80) : null;

      const cities = await EventsStorage.nearbyCities(pool, city, radius);
      const cods = cities.map((c) => c.cod_municipio);
      const [{ rows, hasMore }, byCategory] = await Promise.all([
        EventsStorage.list(pool, { cods, from: range.from, to: range.to, category, free, q, limit: PAGE, offset: page * PAGE }),
        page === 0 ? EventsStorage.countByCategory(pool, { cods, from: range.from, to: range.to }) : null,
      ]);
      const km = new Map(cities.map((c) => [c.cod_municipio, c.km]));
      return {
        city: { cod_municipio: city.cod_municipio, nome: city.nome, uf: city.uf },
        period,
        range: { from: range.from, to: range.to },
        radius,
        cities_count: cities.length,
        by_category: byCategory,
        events: rows.map((e) => ({ ...e, distance_km: km.get(e.cod_municipio) ?? null, other_city: e.cod_municipio !== city.cod_municipio })),
        page,
        hasMore,
      };
    });
  }

  static async get(id) {
    return runWithLogs(log, "get", () => ({ id }), async () => {
      const id_event = Number(id);
      if (!Number.isSafeInteger(id_event) || id_event <= 0) return { error: "Evento inválido.", statusCode: 400 };
      const ev = await EventsStorage.get(pool, id_event);
      if (!ev || ev.moderation !== "approved") return { error: "Evento não encontrado.", statusCode: 404 };
      const [occurrences, counts, similar] = await Promise.all([
        EventsStorage.occurrences(pool, id_event),
        EventsStorage.counts(pool, id_event),
        ev.cod_municipio ? EventsStorage.similar(pool, ev) : [],
      ]);
      const now = Date.now();
      const ended = ev.ends_at ? new Date(ev.ends_at).getTime() < now : ev.starts_at ? new Date(ev.starts_at).getTime() < now - 6 * 3_600_000 : false;
      const { moderation: _moderation, ...pub } = ev;
      return {
        event: { ...pub, ended: ended && !occurrences.length },
        occurrences,
        counts,
        similar,
        duplicate_of: ev.duplicate_of || null,
      };
    });
  }

  // ─── Sincronização ────────────────────────────────────────────────────────
  static async syncSource(source) {
    const adapter = providerFor(source.provider);
    const id_run = await EventsStorage.startRun(pool, source.id_source);
    const stats = { ok: false, requests: 0, fetched: 0, upserted: 0, skipped: 0, error: null };
    try {
      if (!adapter) throw new Error(`fornecedor sem adaptador: ${source.provider}`);
      const from = new Date();
      const to = new Date(from.getTime() + source.window_days * 86_400_000);
      const res = await adapter.pull(source, { from, to, helpers: { categoryFromTerms: Cat.categoryFromTerms, parsePrice: Cat.parsePrice } });
      if (res.inactive) {
        stats.ok = true;
        stats.error = `inativo: ${res.inactive}`;
      } else {
        stats.requests = res.requests;
        stats.fetched = res.fetched;
        const cityCache = new Map();
        for (const ev of res.events) {
          const v = ev.venue;
          const key = v ? `${v.uf}|${v.municipio}` : null;
          let cod = key ? cityCache.get(key) : null;
          if (key && cod === undefined) {
            cod = await EventsStorage.municipioByName(pool, v.municipio, v.uf);
            cityCache.set(key, cod);
          }
          if (!cod || !ev.occurrences.length) {
            stats.skipped += 1; // sem município reconhecível não entra na agenda de cidade nenhuma
            continue;
          }
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const id_venue = await EventsStorage.upsertVenue(client, source.id_source, v, cod);
            await EventsStorage.upsertImported(client, source.id_source, ev, { cod, id_venue, windowFrom: from });
            await client.query("COMMIT");
            stats.upserted += 1;
          } catch (e) {
            await client.query("ROLLBACK").catch(() => {});
            stats.skipped += 1;
            log.warn("sync.event_fail", { source: source.source_key, ext: ev.external_id, error: e.message });
          } finally {
            client.release();
          }
        }
        stats.ok = true;
      }
    } catch (e) {
      stats.error = e.message;
      log.error("sync.fail", { source: source.source_key, error: e.message });
    }
    await EventsStorage.finishRun(pool, id_run, stats);
    await EventsStorage.scheduleSource(pool, source.id_source, stats.ok, stats.error);
    return { id_run, ...stats };
  }

  static async adminSync(id_source) {
    const source = await EventsStorage.sourceById(pool, Number(id_source));
    if (!source) return { error: "Fonte não encontrada.", statusCode: 404 };
    return { run: await this.syncSource(source) };
  }

  static async tick() {
    if (this._running) return;
    this._running = true;
    const client = await pool.connect();
    let locked = false;
    try {
      const r = await client.query(`SELECT pg_try_advisory_lock(hashtext('events_sweeper')) AS ok`);
      locked = r.rows[0]?.ok === true;
      if (!locked) return;
      const due = await EventsStorage.dueSources(pool, 2);
      for (const s of due) await this.syncSource(s);
    } catch (e) {
      log.error("sweep.fail", { error: e.message });
    } finally {
      if (locked) await client.query(`SELECT pg_advisory_unlock(hashtext('events_sweeper'))`).catch(() => {});
      client.release();
      this._running = false;
    }
  }

  static startSweeper() {
    if (this._timer || process.env.EVENTS_SWEEPER === "off") return;
    const first = setTimeout(() => void this.tick(), 90_000);
    if (first.unref) first.unref();
    this._timer = setInterval(() => void this.tick(), 10 * 60_000);
    if (this._timer.unref) this._timer.unref();
    log.info("sweeper.started", {});
  }
}

module.exports = EventsService;
