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
const Social = require("../utils/eventSocial");
const Showcase = require("../utils/eventShowcase");
const { assertSenderEligible } = require("../utils/socialPolicy");
const ChatModerationService = require("./ChatModerationService");
const CinemaStorage = require("../storages/CinemaStorage");

// Filme "vi" na vitrine (E6): ficha, ano do filme, nota e destaque — nunca
// quando nem onde a pessoa assistiu.
function shapeShowcaseMovie(r, { forOwner = false } = {}) {
  const d = r.release_br || r.release_date;
  const out = {
    id_movie: Number(r.id_movie), title: r.title, genres: r.genres || [], poster_url: r.poster_url || null,
    poster_credit: r.poster_credit || null, year: d ? new Date(d).getUTCFullYear() : null,
    rating: r.rating ?? null, favorite: !!r.favorite,
  };
  if (forOwner) out.hidden = !!r.hidden;
  return out;
}

const Badges = require("../utils/eventBadges");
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

  static async get(id, user = null) {
    return runWithLogs(log, "get", () => ({ id }), async () => {
      const id_event = Number(id);
      if (!Number.isSafeInteger(id_event) || id_event <= 0) return { error: "Evento inválido.", statusCode: 400 };
      const ev = await EventsStorage.get(pool, id_event);
      if (!ev || ev.moderation !== "approved") return { error: "Evento não encontrado.", statusCode: 404 };
      const [occurrences, counts, similar, timing, mine, viewer, postsCount, platform] = await Promise.all([
        EventsStorage.occurrences(pool, id_event),
        EventsStorage.counts(pool, id_event),
        ev.cod_municipio ? EventsStorage.similar(pool, ev) : [],
        EventsStorage.timing(pool, id_event),
        user?.id_user ? EventsStorage.interaction(pool, id_event, user.id_user) : null,
        user?.id_user ? EventsStorage.viewerState(pool, user.id_user) : null,
        EventsStorage.postsCount(pool, id_event),
        PlatformStorage.getOrCreatePlatform(pool, PlatformStorage.EVENTS_KIND).catch(() => null),
      ]);
      const tm = Social.eventTiming(timing);
      const { moderation: _moderation, ...pub } = ev;
      return {
        event: { ...pub, ended: tm.ended, started: tm.started },
        // Social (E3): o estado de quem olha e o que ele pode ver/fazer.
        me: user?.id_user ? Social.publicMe(mine) : null,
        viewer: { logged: !!user?.id_user, adult: !!viewer?.is_adult },
        occurrences,
        counts: { ...counts, posts: postsCount },
        similar,
        duplicate_of: ev.duplicate_of || null,
        // Espaço do evento (E4): o feed da plataforma recortado por este evento.
        // Vai aqui porque /events/platform pede login e o espaço é público.
        platform_id: platform?.id_profile || null,
      };
    });
  }

  // ─── Social (E3) ──────────────────────────────────────────────────────────
  /** Evento aprovado + começo/fim + regras de quem age. */
  static async _socialCtx(id, id_user) {
    const id_event = Number(id);
    if (!Number.isSafeInteger(id_event) || id_event <= 0) return { error: "Evento inválido.", statusCode: 400 };
    const t = await EventsStorage.timing(pool, id_event);
    if (!t || t.moderation !== "approved") return { error: "Evento não encontrado.", statusCode: 404 };
    const viewer = id_user ? await EventsStorage.viewerState(pool, id_user) : null;
    const tm = Social.eventTiming(t);
    return {
      id_event,
      ctx: { ...tm, cancelled: t.status === "cancelled", adult: !!viewer?.is_adult },
    };
  }

  static async _afterWrite(id_event, state) {
    return { me: Social.publicMe(state), counts: await EventsStorage.counts(pool, id_event) };
  }

  /** POST /events/:id/interaction {interest?, going?, attended?, saved?, show_in_attendees?} */
  static async setInteraction(id, user, body) {
    return runWithLogs(log, "setInteraction", () => ({ id }), async () => {
      const denied = await assertSenderEligible(pool, user.id_user);
      if (denied) return denied;
      const c = await this._socialCtx(id, user.id_user);
      if (c.error) return c;
      const prev = await EventsStorage.interaction(pool, c.id_event, user.id_user);
      const r = Social.applyInteraction(prev, body, c.ctx);
      if (r.error) return r;
      const saved = await EventsStorage.saveInteraction(pool, c.id_event, user.id_user, r.state);
      return this._afterWrite(c.id_event, saved);
    });
  }

  /** PUT /events/:id/review {rating, review?} — só depois do fim. */
  static async setReview(id, user, body) {
    return runWithLogs(log, "setReview", () => ({ id }), async () => {
      const denied = await assertSenderEligible(pool, user.id_user);
      if (denied) return denied;
      const c = await this._socialCtx(id, user.id_user);
      if (c.error) return c;
      const prev = await EventsStorage.interaction(pool, c.id_event, user.id_user);
      const r = Social.applyReview(prev, body, c.ctx);
      if (r.error) return r;
      if (r.state.review) {
        // Mesma régua do chat público: termos bloqueados, links, flood.
        const mod = await ChatModerationService.moderateMessage({
          id_user: user.id_user,
          room_type: "event_review",
          original_text: r.state.review,
        });
        if (mod?.action === "mask" && mod.masked_content) r.state.review = mod.masked_content;
        else if (mod && mod.action !== "allow") {
          return { error: mod.user_facing_error || "Resenha não aceita. Revise o texto.", statusCode: 422, code: "moderated" };
        }
      }
      const saved = await EventsStorage.saveInteraction(pool, c.id_event, user.id_user, r.state);
      return this._afterWrite(c.id_event, saved);
    });
  }

  /** DELETE /events/:id/review — tira nota e resenha (continua "fui"). */
  static async deleteReview(id, user) {
    return runWithLogs(log, "deleteReview", () => ({ id }), async () => {
      const c = await this._socialCtx(id, user.id_user);
      if (c.error) return c;
      const prev = await EventsStorage.interaction(pool, c.id_event, user.id_user);
      if (!prev) return this._afterWrite(c.id_event, null);
      const saved = await EventsStorage.saveInteraction(pool, c.id_event, user.id_user, { ...prev, rating: null, review: null });
      return this._afterWrite(c.id_event, saved);
    });
  }

  /**
   * GET /events/:id/attendees — quem DISSE que foi e quis aparecer. Só depois
   * do fim, só para quem olha sendo adulto; bloqueio esconde nos dois sentidos.
   */
  static async attendees(id, user, query = {}) {
    return runWithLogs(log, "attendees", () => ({ id }), async () => {
      const c = await this._socialCtx(id, user.id_user);
      if (c.error) return c;
      if (!c.ctx.adult) return { error: "A lista de quem foi é só para maiores de 18.", statusCode: 403, code: "adults_only" };
      if (!c.ctx.ended) return { error: "A lista abre depois que o evento acabar.", statusCode: 409, code: "not_ended" };
      const page = Math.max(0, Math.min(100, Number.parseInt(query.page, 10) || 0));
      const { rows, hasMore } = await EventsStorage.attendees(pool, c.id_event, user.id_user, { limit: 30, offset: page * 30 });
      return { items: rows, page, hasMore };
    });
  }

  /** GET /events/:id/reviews — texto só de adulto; bloqueio vale para quem está logado. */
  static async reviews(id, user, query = {}) {
    return runWithLogs(log, "reviews", () => ({ id }), async () => {
      const c = await this._socialCtx(id, null);
      if (c.error) return c;
      const page = Math.max(0, Math.min(100, Number.parseInt(query.page, 10) || 0));
      const { rows, hasMore } = await EventsStorage.reviews(pool, c.id_event, user?.id_user || null, { limit: 20, offset: page * 20 });
      return { items: rows, page, hasMore };
    });
  }

  // ─── Plataforma (E4) ──────────────────────────────────────────────────────
  /** GET /events/my-categories — `categories: null` = nunca escolheu (a tela abre a escolha). */
  static async myCategories(user) {
    const categories = await EventsStorage.favoriteCategories(pool, user.id_user);
    return { categories, options: Cat.CATEGORIES.filter((c) => !c.virtual) };
  }

  /** PUT /events/my-categories {categories: string[]} — vazio vale (= "todas"). */
  static async setMyCategories(user, body = {}) {
    const raw = Array.isArray(body.categories) ? body.categories : null;
    if (!raw) return { error: "Escolha as categorias.", statusCode: 400 };
    const categories = [...new Set(raw.map(String).filter(Cat.isCategory))];
    await EventsStorage.setFavoriteCategories(pool, user.id_user, categories);
    return { categories, options: Cat.CATEGORIES.filter((c) => !c.virtual) };
  }

  /** GET /events/series/:key — a série (por slug ou id) e as edições. */
  static async series(key) {
    return runWithLogs(log, "series", () => ({ key }), async () => {
      const k = String(key || "").slice(0, 160);
      if (!k) return { error: "Série inválida.", statusCode: 400 };
      const series = await EventsStorage.series(pool, k);
      if (!series) return { error: "Série não encontrada.", statusCode: 404 };
      const editions = await EventsStorage.seriesEditions(pool, series.id_series);
      return { series, editions };
    });
  }

  /** GET /events/mine?kind=saved|going|interest|attended&page= */
  static async mine(user, query = {}) {
    return runWithLogs(log, "mine", () => ({ kind: query.kind }), async () => {
      const kind = ["saved", "going", "interest", "attended"].includes(query.kind) ? query.kind : "saved";
      const page = Math.max(0, Math.min(100, Number.parseInt(query.page, 10) || 0));
      const { rows, hasMore } = await EventsStorage.mine(pool, user.id_user, kind, { limit: 24, offset: page * 24 });
      return { kind, events: rows, page, hasMore };
    });
  }

  // ─── Vitrine "Experiências" (E5) ──────────────────────────────────────────
  /** GET /events/showcase/me — o dono: configuração, todos os itens (com ocultos) e removidos. */
  static async myShowcase(user) {
    return runWithLogs(log, "myShowcase", () => ({}), async () => {
      const [row, me, rows, movies] = await Promise.all([
        EventsStorage.showcaseSettings(pool, user.id_user),
        EventsStorage.viewerState(pool, user.id_user),
        EventsStorage.showcaseItems(pool, user.id_user, { includeHidden: true, includeRemoved: true }),
        CinemaStorage.showcaseMovies(pool, user.id_user, { includeHidden: true }),
      ]);
      const minor = !me?.is_adult;
      const settings = Showcase.settingsOf(row);
      const all = rows.map((r) => Showcase.shapeItem(r, { ownerAdult: !minor, forOwner: true }));
      const items = all.filter((i) => !i.removed);
      return {
        settings: { ...settings, audience: Showcase.effectiveAudience(settings, minor) },
        minor,
        items: Showcase.sortItems(items),
        removed: all.filter((i) => i.removed),
        stats: Showcase.stats(items.filter((i) => !i.hidden)),
        movies: movies.map((m) => shapeShowcaseMovie(m, { forOwner: true })),
        // E10: selos do que está visível (o dono vê o que os outros veriam).
        badges: Badges.badgesOf(items, movies.map((m) => shapeShowcaseMovie(m, { forOwner: true }))),
      };
    });
  }

  /** PUT /events/showcase/settings {enabled?, audience?, show_stats?} */
  static async setShowcaseSettings(user, body) {
    return runWithLogs(log, "setShowcaseSettings", () => ({}), async () => {
      const [row, me] = await Promise.all([
        EventsStorage.showcaseSettings(pool, user.id_user),
        EventsStorage.viewerState(pool, user.id_user),
      ]);
      const r = Showcase.applySettings(row, body, { ownerMinor: !me?.is_adult });
      if (r.error) return r;
      return { settings: Showcase.settingsOf(await EventsStorage.saveShowcaseSettings(pool, user.id_user, r.state)) };
    });
  }

  /** PATCH /events/showcase/items/:id {hidden?, favorite?, removed?} */
  static async setShowcaseItem(id, user, body) {
    return runWithLogs(log, "setShowcaseItem", () => ({ id }), async () => {
      const id_event = Number(id);
      if (!Number.isSafeInteger(id_event) || id_event <= 0) return { error: "Evento inválido.", statusCode: 400 };
      const prev = await EventsStorage.showcaseItemState(pool, id_event, user.id_user);
      const r = Showcase.applyItem(prev, body);
      if (r.error) return r;
      const saved = await EventsStorage.saveShowcaseItem(pool, id_event, user.id_user, r.state);
      if (!saved) return { error: "Item não encontrado.", statusCode: 404 };
      return {
        item: { id_event, hidden: !saved.show_in_showcase, favorite: saved.favorite, removed: saved.showcase_removed },
      };
    });
  }

  /**
   * GET /events/showcase/u/:username — a vitrine no perfil. Sem permissão a
   * resposta é a MESMA de quem não tem vitrine (404), para não vazar que existe.
   */
  static async showcase(username, user = null) {
    return runWithLogs(log, "showcase", () => ({ username }), async () => {
      const name = String(username || "").replace(/^@/, "").slice(0, 40);
      const none = { error: "Vitrine não encontrada.", statusCode: 404, code: "no_showcase" };
      if (!/^[a-z0-9][a-z0-9_.]{1,39}$/i.test(name)) return none;
      const owner = await EventsStorage.showcaseOwner(pool, name);
      if (!owner) return none;
      const isOwner = !!user && String(user.id_user) === String(owner.id_user);
      const minor = !owner.is_adult;
      const settings = Showcase.settingsOf(await EventsStorage.showcaseSettings(pool, owner.id_user));
      const rel = user && !isOwner
        ? await EventsStorage.showcaseRelation(pool, user.id_user, owner.id_user)
        : { blocked: false, follows: false, mutual: false };
      const ok = Showcase.canView(settings, {
        isOwner, logged: !!user, ownerHidden: !!owner.hidden, ownerMinor: minor, ...rel,
      });
      if (!ok) return none;
      const [rows, movies] = await Promise.all([
        EventsStorage.showcaseItems(pool, owner.id_user),
        CinemaStorage.showcaseMovies(pool, owner.id_user),
      ]);
      const items = Showcase.sortItems(rows.map((r) => Showcase.shapeItem(r, { ownerAdult: !minor })));
      return {
        owner: { username: owner.username, display_name: owner.display_name, avatar_url: owner.avatar_url },
        is_owner: isOwner,
        enabled: settings.enabled,
        audience: Showcase.effectiveAudience(settings, minor),
        items,
        movies: movies.map((m) => shapeShowcaseMovie(m)),
        stats: settings.show_stats || isOwner ? Showcase.stats(items) : null,
        badges: Badges.badgesOf(items, movies),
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
      } else if (res.kind === "movies") {
        // Cinema (E6): fichas de filmes do Wikidata.
        stats.requests = res.requests;
        stats.fetched = res.fetched;
        stats.upserted = await require("./CinemaService").saveMovies(res.movies);
        stats.ok = true;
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
    require("./EventsNotifyService").startSweeper();
  }
}

module.exports = EventsService;
