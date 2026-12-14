// Cinema (fatia E6 dos Eventos — docs/eventos/PLANO_EVENTOS.md, Q9).
//
// - Cinemas da cidade: OpenStreetMap (Overpass), 1 consulta por município a
//   cada 30 dias, sob demanda (quem abre a aba dispara; a resposta não espera),
//   uma cidade de cada vez, com crédito ODbL. Mais os cadastrados à mão.
// - Filmes: Wikidata (CC0) pelo varredor 1×/dia + busca para o cadastro.
// - Sessões: SÓ cadastro manual (cinema/organizador) ou parceiro. Não existe
//   fonte aberta de horários no Brasil e NUNCA se simula sessão.
// - Ações: quero ver / vi / favorito / nota / resenha com spoiler. Nunca se
//   guarda nem se mostra onde ou quando a pessoa assistiu.

const pool = require("../databases");
const { createLogger, runWithLogs } = require("../utils/logger");
const EventsStorage = require("../storages/EventsStorage");
const CinemaStorage = require("../storages/CinemaStorage");
const Movie = require("../utils/movieSocial");
const osm = require("../integrations/events/osmCinemas");
const wikidata = require("../integrations/events/wikidataMovies");
const { assertSenderEligible } = require("../utils/socialPolicy");
const ChatModerationService = require("./ChatModerationService");

const log = createLogger("CinemaService");

const OSM_KEY = "osm_overpass:cinemas";
const OSM_CREDIT = "© colaboradores do OpenStreetMap (ODbL)";
const WIKIDATA_CREDIT = "Dados de filmes: Wikidata (CC0)";
const SHOW_DAYS = 14;
const OSM_GAP_MS = 10_000;

function parseCod(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1_000_000 && n <= 9_999_999 ? n : null;
}
function parseId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}
const day = (d) => d.toISOString().slice(0, 10);

// Fila do Overpass: uma cidade por vez neste processo, com folga entre elas.
const osmQueue = [];
let osmBusy = false;
let osmLast = 0;

class CinemaService {
  static credits() {
    return { osm: OSM_CREDIT, wikidata: WIKIDATA_CREDIT };
  }

  /** Põe a cidade na fila do OSM se o cache venceu (não espera a resposta). */
  static async ensureCityCinemas(cod) {
    const source = await EventsStorage.sourceByKey(pool, OSM_KEY);
    if (!source?.is_enabled) return { disabled: true };
    if (await CinemaStorage.claimCitySync(pool, cod)) {
      osmQueue.push({ cod, source });
      void this._drainOsm();
    }
    return { disabled: false };
  }

  static async _drainOsm() {
    if (osmBusy) return;
    osmBusy = true;
    try {
      while (osmQueue.length) {
        const { cod, source } = osmQueue.shift();
        const wait = osmLast + OSM_GAP_MS - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        osmLast = Date.now();
        await this.syncCityCinemas(cod, source);
      }
    } finally {
      osmBusy = false;
    }
  }

  static async syncCityCinemas(cod, source) {
    const id_run = await EventsStorage.startRun(pool, source.id_source);
    const stats = { ok: false, requests: 1, fetched: 0, upserted: 0, skipped: 0, error: null };
    try {
      const list = await osm.fetchCinemas(cod, { url: source.base_url || undefined });
      stats.fetched = list.length;
      for (const c of list) {
        await CinemaStorage.upsertCinema(pool, source.id_source, c, cod);
        stats.upserted += 1;
      }
      stats.ok = true;
    } catch (e) {
      stats.error = `cidade ${cod}: ${e.message}`;
      log.warn("osm.fail", { cod, error: e.message });
    }
    await EventsStorage.finishRun(pool, id_run, stats);
    await CinemaStorage.finishCitySync(pool, cod, { ok: stats.ok, found: stats.fetched, error: stats.error });
    return stats;
  }

  /**
   * GET /events/cinema?city= — cinemas, filmes com sessão na cidade e estreias.
   * Sem `city`: a do perfil; sem nenhuma, needs_city.
   */
  static async overview(query = {}, user = null) {
    return runWithLogs(log, "overview", () => ({ city: query.city }), async () => {
      const cod = parseCod(query.city);
      if (query.city != null && query.city !== "" && !cod) return { error: "Cidade inválida.", statusCode: 400 };
      const city = cod
        ? await EventsStorage.municipioByCode(pool, cod)
        : user?.id_user ? await EventsStorage.cityOfUser(pool, user.id_user) : null;
      const now = new Date();
      const releases = await this._releases(now);
      if (!city) return { needs_city: true, releases, credits: this.credits() };

      const sync = await this.ensureCityCinemas(city.cod_municipio);
      const row = await CinemaStorage.citySync(pool, city.cod_municipio);
      const to = new Date(now.getTime() + SHOW_DAYS * 86_400_000);
      const from = new Date(now.getTime() - 30 * 60_000);
      const [cinemas, showing] = await Promise.all([
        CinemaStorage.cinemasOfCity(pool, city.cod_municipio, user?.id_user || null, { from, to }),
        CinemaStorage.nowShowing(pool, city.cod_municipio, { from, to }),
      ]);
      return {
        city: { cod_municipio: city.cod_municipio, nome: city.nome, uf: city.uf },
        cinemas,
        cinemas_status: {
          syncing: !row?.last_run_at && !sync.disabled,
          synced_at: row?.last_run_at || null,
          ok: row?.ok ?? null,
        },
        now_showing: showing,
        releases,
        credits: this.credits(),
      };
    });
  }

  static async _releases(now) {
    const past = new Date(now.getTime() - 45 * 86_400_000);
    const soon = new Date(now.getTime() + 90 * 86_400_000);
    const tomorrow = new Date(now.getTime() + 86_400_000);
    const [recent, upcoming] = await Promise.all([
      CinemaStorage.releases(pool, { from: day(past), to: day(now), limit: 24, desc: true }),
      CinemaStorage.releases(pool, { from: day(tomorrow), to: day(soon), limit: 24 }),
    ]);
    return { recent, upcoming };
  }

  /** GET /events/cinema/sessions?venue=&movie=&city= — próximos 14 dias. */
  static async sessions(query = {}, user = null) {
    const id_venue = parseId(query.venue);
    const id_movie = parseId(query.movie);
    const cod = parseCod(query.city);
    if (!id_venue && !id_movie) return { error: "Escolha o cinema ou o filme.", statusCode: 400 };
    const now = new Date();
    const items = await CinemaStorage.showtimes(pool, {
      id_venue, id_movie, cod,
      from: new Date(now.getTime() - 30 * 60_000),
      to: new Date(now.getTime() + SHOW_DAYS * 86_400_000),
      viewer: user?.id_user || null,
    });
    return { items };
  }

  // ─── Filme ────────────────────────────────────────────────────────────────
  /** GET /events/movies/:id?city= — ficha, contagens, eu, sessões na cidade. */
  static async movie(id, query = {}, user = null) {
    return runWithLogs(log, "movie", () => ({ id }), async () => {
      const id_movie = parseId(id);
      if (!id_movie) return { error: "Filme inválido.", statusCode: 400 };
      const movie = await CinemaStorage.movie(pool, id_movie);
      if (!movie) return { error: "Filme não encontrado.", statusCode: 404 };
      const cod = parseCod(query.city);
      const city = cod
        ? await EventsStorage.municipioByCode(pool, cod)
        : user?.id_user ? await EventsStorage.cityOfUser(pool, user.id_user) : null;
      const now = new Date();
      const [counts, me, viewer, showtimes] = await Promise.all([
        CinemaStorage.movieCounts(pool, id_movie),
        user?.id_user ? CinemaStorage.interaction(pool, id_movie, user.id_user) : null,
        user?.id_user ? EventsStorage.viewerState(pool, user.id_user) : null,
        city
          ? CinemaStorage.showtimes(pool, {
              id_movie, cod: city.cod_municipio,
              from: new Date(now.getTime() - 30 * 60_000),
              to: new Date(now.getTime() + SHOW_DAYS * 86_400_000),
              viewer: user?.id_user || null,
            })
          : [],
      ]);
      return {
        movie,
        counts,
        me: user?.id_user ? Movie.publicMe(me) : null,
        viewer: { logged: !!user?.id_user, adult: !!viewer?.is_adult },
        city: city ? { cod_municipio: city.cod_municipio, nome: city.nome, uf: city.uf } : null,
        showtimes,
        credits: this.credits(),
      };
    });
  }

  static async _movieCtx(id, id_user) {
    const id_movie = parseId(id);
    if (!id_movie) return { error: "Filme inválido.", statusCode: 400 };
    const movie = await CinemaStorage.movie(pool, id_movie);
    if (!movie) return { error: "Filme não encontrado.", statusCode: 404 };
    const viewer = id_user ? await EventsStorage.viewerState(pool, id_user) : null;
    if (id_user && !viewer?.active) return { error: "Conta indisponível.", statusCode: 403 };
    return { id_movie };
  }

  static async _afterWrite(id_movie, saved) {
    return { me: Movie.publicMe(saved), counts: await CinemaStorage.movieCounts(pool, id_movie) };
  }

  /** POST /events/movies/:id/interaction {want?, watched?, favorite?, showcase_hidden?} */
  static async setInteraction(id, user, body) {
    return runWithLogs(log, "setInteraction", () => ({ id }), async () => {
      const c = await this._movieCtx(id, user.id_user);
      if (c.error) return c;
      const prev = await CinemaStorage.interaction(pool, c.id_movie, user.id_user);
      const r = Movie.applyInteraction(prev, body || {});
      if (r.error) return r;
      const saved = await CinemaStorage.saveInteraction(pool, c.id_movie, user.id_user, r.state);
      return this._afterWrite(c.id_movie, saved);
    });
  }

  /** PUT /events/movies/:id/review {rating, review?, spoiler?} */
  static async setReview(id, user, body) {
    return runWithLogs(log, "setReview", () => ({ id }), async () => {
      const denied = await assertSenderEligible(pool, user.id_user);
      if (denied) return denied;
      const c = await this._movieCtx(id, user.id_user);
      if (c.error) return c;
      const prev = await CinemaStorage.interaction(pool, c.id_movie, user.id_user);
      const r = Movie.applyReview(prev, body || {});
      if (r.error) return r;
      // Menor dá nota; resenha escrita é só de adulto (mesma régua dos eventos).
      const viewer = await EventsStorage.viewerState(pool, user.id_user);
      if (!viewer?.is_adult) {
        r.state.review = null;
        r.state.review_spoiler = false;
      }
      if (r.state.review) {
        const mod = await ChatModerationService.moderateMessage({
          id_user: user.id_user,
          room_type: "movie_review",
          original_text: r.state.review,
        });
        if (mod?.action === "mask" && mod.masked_content) r.state.review = mod.masked_content;
        else if (mod && mod.action !== "allow") {
          return { error: mod.user_facing_error || "Resenha não aceita. Revise o texto.", statusCode: 422, code: "moderated" };
        }
      }
      const saved = await CinemaStorage.saveInteraction(pool, c.id_movie, user.id_user, r.state);
      return this._afterWrite(c.id_movie, saved);
    });
  }

  /** DELETE /events/movies/:id/review — tira nota e resenha (continua "vi"). */
  static async deleteReview(id, user) {
    return runWithLogs(log, "deleteReview", () => ({ id }), async () => {
      const c = await this._movieCtx(id, user.id_user);
      if (c.error) return c;
      const prev = await CinemaStorage.interaction(pool, c.id_movie, user.id_user);
      if (!prev) return this._afterWrite(c.id_movie, null);
      const saved = await CinemaStorage.saveInteraction(pool, c.id_movie, user.id_user, {
        ...prev, rating: null, review: null, review_spoiler: false,
      });
      return this._afterWrite(c.id_movie, saved);
    });
  }

  /** GET /events/movies/:id/reviews?page=&spoilers=1 — spoiler oculto por padrão. */
  static async reviews(id, user, query = {}) {
    return runWithLogs(log, "reviews", () => ({ id }), async () => {
      const c = await this._movieCtx(id, null);
      if (c.error) return c;
      const page = Math.max(0, Math.min(100, Number.parseInt(query.page, 10) || 0));
      const showSpoilers = query.spoilers === "1" || query.spoilers === "true";
      const { rows, hasMore } = await CinemaStorage.reviews(pool, c.id_movie, user?.id_user || null, { limit: 20, offset: page * 20 });
      return { items: rows.map((r) => Movie.shapeReview(r, { showSpoilers })), page, hasMore };
    });
  }

  /** GET /events/movies/mine?kind=want|watched|favorite */
  static async mine(user, query = {}) {
    const kind = ["want", "watched", "favorite"].includes(query.kind) ? query.kind : "watched";
    const page = Math.max(0, Math.min(100, Number.parseInt(query.page, 10) || 0));
    const { rows, hasMore } = await CinemaStorage.mine(pool, user.id_user, kind, { limit: 30, offset: page * 30 });
    return { kind, items: rows, page, hasMore };
  }

  /**
   * GET /events/movies/search?q=&remote=1 — catálogo local; `remote=1`
   * (logado) busca também no Wikidata e grava as fichas achadas.
   */
  static async search(query = {}, user = null) {
    return runWithLogs(log, "search", () => ({ q: query.q }), async () => {
      const q = String(query.q || "").trim().slice(0, 80);
      if (q.length < 2) return { items: [] };
      let items = await CinemaStorage.searchMovies(pool, q, 20);
      let remote = false;
      if ((query.remote === "1" || query.remote === "true") && user?.id_user) {
        remote = true;
        try {
          const found = await wikidata.search(q);
          if (found.length) {
            await CinemaStorage.upsertMovies(pool, found);
            const ids = await CinemaStorage.idsByWikidata(pool, found.map((m) => m.wikidata_id));
            const local = new Set(items.map((m) => Number(m.id_movie)));
            const extra = await Promise.all(
              found.map((m) => ids.get(m.wikidata_id)).filter((x) => x && !local.has(x)).map((x) => CinemaStorage.movie(pool, x))
            );
            items = [...items, ...extra.filter(Boolean)].slice(0, 30);
          }
        } catch (e) {
          log.warn("wikidata.search_fail", { error: e.message });
          return { items, remote, remote_error: true };
        }
      }
      return { items, remote };
    });
  }

  // ─── Cadastro manual ──────────────────────────────────────────────────────
  static async _author(user) {
    const denied = await assertSenderEligible(pool, user.id_user);
    if (denied) return { error: denied };
    const a = await CinemaStorage.author(pool, user.id_user);
    if (!a?.active) return { error: { error: "Conta indisponível.", statusCode: 403 } };
    if (!a.is_adult) return { error: { error: "Cadastro só para maiores de 18.", statusCode: 403, code: "adults_only" } };
    return { moderation: a.verified ? "approved" : "pending" };
  }

  /** POST /events/cinema/venues {city, name, address?, bairro?, website?} */
  static async createCinema(user, body) {
    return runWithLogs(log, "createCinema", () => ({}), async () => {
      const a = await this._author(user);
      if (a.error) return a.error;
      const v = Movie.validateCinema(body || {});
      if (v.error) return v;
      if (!(await EventsStorage.municipioByCode(pool, v.value.cod_municipio))) return { error: "Cidade inválida.", statusCode: 400 };
      const cinema = await CinemaStorage.insertCinema(pool, v.value, user.id_user, a.moderation);
      return { cinema, pending: cinema.moderation === "pending" };
    });
  }

  /** POST /events/cinema/showtimes {id_movie, id_venue, starts_at, format?, audio?, room?, price_text?, ticket_url?} */
  static async createShowtime(user, body) {
    return runWithLogs(log, "createShowtime", () => ({}), async () => {
      const a = await this._author(user);
      if (a.error) return a.error;
      const v = Movie.validateShowtime(body || {});
      if (v.error) return v;
      const [venue, movie] = await Promise.all([
        CinemaStorage.cinema(pool, v.value.id_venue),
        CinemaStorage.movie(pool, v.value.id_movie),
      ]);
      if (!movie) return { error: "Filme não encontrado.", statusCode: 404 };
      const venueOk = venue && (venue.moderation === "approved"
        || (venue.moderation === "pending" && String(venue.created_by) === String(user.id_user)));
      if (!venueOk) return { error: "Cinema não encontrado.", statusCode: 404 };
      // Cinema ainda em análise: a sessão espera junto, mesmo de verificado.
      const moderation = venue.moderation === "approved" ? a.moderation : "pending";
      const showtime = await CinemaStorage.insertShowtime(pool, v.value, user.id_user, moderation);
      if (!showtime) return { error: "Essa sessão já está cadastrada.", statusCode: 409, code: "duplicate" };
      return { showtime, pending: showtime.moderation === "pending" };
    });
  }

  /** DELETE /events/cinema/showtimes/:id — quem cadastrou (ou admin). */
  static async deleteShowtime(id, user, { isAdmin = false } = {}) {
    const id_showtime = parseId(id);
    if (!id_showtime) return { error: "Sessão inválida.", statusCode: 400 };
    const s = await CinemaStorage.showtime(pool, id_showtime);
    if (!s) return { error: "Sessão não encontrada.", statusCode: 404 };
    if (!isAdmin && String(s.created_by) !== String(user.id_user)) return { error: "Só quem cadastrou pode apagar.", statusCode: 403 };
    await CinemaStorage.deleteShowtime(pool, id_showtime);
    return { ok: true };
  }

  // ─── Admin (a tela é da E9) ───────────────────────────────────────────────
  static async adminPending() {
    return CinemaStorage.pending(pool);
  }

  static async adminModerate(body = {}) {
    const kind = body.kind === "cinema" ? "cinema" : body.kind === "showtime" ? "showtime" : null;
    const id = parseId(body.id);
    const decision = body.decision === "approved" || body.decision === "rejected" ? body.decision : null;
    if (!kind || !id || !decision) return { error: "Pedido inválido.", statusCode: 400 };
    const ok = await CinemaStorage.moderate(pool, kind, id, decision);
    return ok ? { ok: true } : { error: "Não encontrado.", statusCode: 404 };
  }

  /** Corrida do varredor para a fonte `wikidata_movies`. */
  static async saveMovies(movies) {
    return CinemaStorage.upsertMovies(pool, movies);
  }
}

module.exports = CinemaService;
