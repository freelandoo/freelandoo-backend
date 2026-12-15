// Cinema (mig 767, fatia E6) — SQL de filmes, cinemas e sessões. Regras puras
// em utils/movieSocial.js; o serviço decide.
//
// ⚠️ Nenhuma consulta pública devolve QUANDO ou ONDE a pessoa viu um filme:
// tb_movie_interaction nem guarda isso, e as resenhas saem sem data.

const { normText } = require("../utils/eventCategories");
const { verifiedUserSql } = require("../utils/verifiedBadge");

const ADULT_SQL = (t) =>
  `(COALESCE(${t}.is_minor, FALSE) = FALSE AND (${t}.data_nascimento IS NULL OR ${t}.data_nascimento <= (CURRENT_DATE - INTERVAL '18 years')))`;
const NO_BLOCK = (a, b) => `NOT EXISTS (
  SELECT 1 FROM public.tb_user_block ub
   WHERE (ub.blocker_user_id = ${a} AND ub.blocked_user_id = ${b})
      OR (ub.blocker_user_id = ${b} AND ub.blocked_user_id = ${a}))`;
const PERSON_COLS = `tu.username, COALESCE(pa.display_name, tu.username) AS display_name, pa.avatar_url`;
const PERSON_JOIN = `LEFT JOIN public.tb_profile pa
    ON pa.id_user = tu.id_user AND pa.is_user_account = TRUE AND pa.deleted_at IS NULL`;

const MOVIE_COLS = `mv.id_movie, mv.wikidata_id, mv.imdb_id, mv.title, mv.title_original, mv.genres,
  mv.duration_min, mv.directors, mv.cast_names, mv.classind, mv.release_br, mv.release_date,
  mv.poster_url, mv.poster_license, mv.poster_credit, mv.poster_page_url, mv.trailer_youtube_id, mv.origin`;
const MOVIE_CARD = `mv.id_movie, mv.title, mv.genres, mv.duration_min, mv.classind, mv.release_br, mv.release_date,
  mv.poster_url, mv.poster_license, mv.poster_credit`;

const CinemaStorage = {
  // ─── Filmes ──────────────────────────────────────────────────────────────
  /** Grava fichas do Wikidata (atualiza tudo menos o que é manual). */
  async upsertMovies(db, movies) {
    let n = 0;
    for (const m of movies) {
      await db.query(
        `INSERT INTO public.tb_movie
           (wikidata_id, imdb_id, title, title_original, title_norm, genres, duration_min, directors, cast_names,
            classind, release_br, release_date, poster_url, poster_license, poster_credit, poster_page_url,
            trailer_youtube_id, origin, synced_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'wikidata',NOW())
         ON CONFLICT (wikidata_id) DO UPDATE SET
           imdb_id = EXCLUDED.imdb_id, title = EXCLUDED.title, title_original = EXCLUDED.title_original,
           title_norm = EXCLUDED.title_norm, genres = EXCLUDED.genres, duration_min = EXCLUDED.duration_min,
           directors = EXCLUDED.directors, cast_names = EXCLUDED.cast_names, classind = EXCLUDED.classind,
           release_br = EXCLUDED.release_br, release_date = EXCLUDED.release_date,
           poster_url = EXCLUDED.poster_url, poster_license = EXCLUDED.poster_license,
           poster_credit = EXCLUDED.poster_credit, poster_page_url = EXCLUDED.poster_page_url,
           trailer_youtube_id = EXCLUDED.trailer_youtube_id,
           synced_at = NOW(), updated_at = NOW()`,
        [
          m.wikidata_id, m.imdb_id, m.title, m.title_original, normText(m.title), m.genres || [], m.duration_min,
          m.directors || [], m.cast_names || [], m.classind, m.release_br, m.release_date,
          m.poster_url, m.poster_license, m.poster_credit, m.poster_page_url, m.trailer_youtube_id ?? null,
        ]
      );
      n += 1;
    }
    return n;
  },

  async idsByWikidata(db, qids) {
    if (!qids.length) return new Map();
    const r = await db.query(`SELECT id_movie, wikidata_id FROM public.tb_movie WHERE wikidata_id = ANY($1::text[])`, [qids]);
    return new Map(r.rows.map((x) => [x.wikidata_id, Number(x.id_movie)]));
  },

  async movie(db, id_movie) {
    const r = await db.query(`SELECT ${MOVIE_COLS} FROM public.tb_movie mv WHERE mv.id_movie = $1`, [id_movie]);
    return r.rows[0] || null;
  },

  async searchMovies(db, q, limit = 20) {
    const t = normText(q);
    if (!t) return [];
    const r = await db.query(
      `SELECT ${MOVIE_CARD} FROM public.tb_movie mv
        WHERE mv.title_norm LIKE '%' || $1 || '%'
           OR LOWER(COALESCE(mv.title_original, '')) LIKE '%' || LOWER($2) || '%'
        ORDER BY (mv.title_norm = $1) DESC, COALESCE(mv.release_br, mv.release_date) DESC NULLS LAST
        LIMIT $3`,
      [t, String(q).trim().slice(0, 80), limit]
    );
    return r.rows;
  },

  /** Estreias (Brasil quando há; senão o lançamento) entre duas datas. */
  async releases(db, { from, to, limit = 24, desc = false }) {
    const r = await db.query(
      `SELECT ${MOVIE_CARD} FROM public.tb_movie mv
        WHERE COALESCE(mv.release_br, mv.release_date) BETWEEN $1::date AND $2::date
        ORDER BY (mv.release_br IS NOT NULL) DESC,
                 COALESCE(mv.release_br, mv.release_date) ${desc ? "DESC" : "ASC"}, mv.id_movie
        LIMIT $3`,
      [from, to, limit]
    );
    return r.rows;
  },

  async movieCounts(db, id_movie) {
    const r = await db.query(
      `SELECT COUNT(*) FILTER (WHERE want)::int     AS want,
              COUNT(*) FILTER (WHERE watched)::int  AS watched,
              COUNT(*) FILTER (WHERE favorite)::int AS favorite,
              COUNT(rating)::int                    AS rating_count,
              ROUND(AVG(rating)::numeric, 1)        AS rating_avg,
              COUNT(review)::int                    AS reviews
         FROM public.tb_movie_interaction WHERE id_movie = $1`,
      [id_movie]
    );
    return r.rows[0];
  },

  async interaction(db, id_movie, id_user) {
    const r = await db.query(
      `SELECT want, watched, favorite, rating, review, review_spoiler, showcase_hidden
         FROM public.tb_movie_interaction WHERE id_movie = $1 AND id_user = $2`,
      [id_movie, id_user]
    );
    return r.rows[0] || null;
  },

  async saveInteraction(db, id_movie, id_user, st) {
    const empty = !st.want && !st.watched && !st.favorite && st.rating == null && !st.review;
    if (empty) {
      await db.query(`DELETE FROM public.tb_movie_interaction WHERE id_movie = $1 AND id_user = $2`, [id_movie, id_user]);
      return null;
    }
    const r = await db.query(
      `INSERT INTO public.tb_movie_interaction
         (id_movie, id_user, want, watched, favorite, rating, review, review_spoiler, showcase_hidden)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id_movie, id_user) DO UPDATE SET
         want = EXCLUDED.want, watched = EXCLUDED.watched, favorite = EXCLUDED.favorite,
         rating = EXCLUDED.rating, review = EXCLUDED.review, review_spoiler = EXCLUDED.review_spoiler,
         showcase_hidden = EXCLUDED.showcase_hidden, updated_at = NOW()
       RETURNING want, watched, favorite, rating, review, review_spoiler, showcase_hidden`,
      [id_movie, id_user, !!st.want, !!st.watched, !!st.favorite, st.rating, st.review, !!st.review_spoiler, !!st.showcase_hidden]
    );
    return r.rows[0];
  },

  /** Resenhas: só de adulto com conta ativa; bloqueio vale para quem olha. Sem data. */
  async reviews(db, id_movie, viewer, { limit, offset }) {
    const r = await db.query(
      `SELECT ${PERSON_COLS}, i.rating, i.review, i.review_spoiler
         FROM public.tb_movie_interaction i
         JOIN public.tb_user tu ON tu.id_user = i.id_user
         ${PERSON_JOIN}
        WHERE i.id_movie = $1 AND i.review IS NOT NULL
          AND tu.ativo AND tu.blocked_at IS NULL AND ${ADULT_SQL("tu")}
          AND ($2::uuid IS NULL OR ${NO_BLOCK("$2::uuid", "tu.id_user")})
        ORDER BY i.updated_at DESC, tu.id_user
        LIMIT $3 OFFSET $4`,
      [id_movie, viewer || null, limit + 1, offset]
    );
    return { rows: r.rows.slice(0, limit), hasMore: r.rows.length > limit };
  },

  /** "Meus filmes": quero ver / vi / favoritos de quem pede. */
  async mine(db, id_user, kind, { limit, offset }) {
    const where = kind === "want" ? "i.want" : kind === "favorite" ? "i.favorite" : "i.watched";
    const r = await db.query(
      `SELECT ${MOVIE_CARD}, i.rating, i.favorite
         FROM public.tb_movie_interaction i JOIN public.tb_movie mv ON mv.id_movie = i.id_movie
        WHERE i.id_user = $1 AND ${where}
        ORDER BY i.updated_at DESC, mv.id_movie LIMIT $2 OFFSET $3`,
      [id_user, limit + 1, offset]
    );
    return { rows: r.rows.slice(0, limit), hasMore: r.rows.length > limit };
  },

  /** Filmes "vi" para a vitrine (E5). Só ficha + nota + destaque — nunca data. */
  async showcaseMovies(db, id_user, { includeHidden = false, limit = 200 } = {}) {
    const r = await db.query(
      `SELECT ${MOVIE_CARD}, i.rating, i.favorite, i.showcase_hidden AS hidden
         FROM public.tb_movie_interaction i JOIN public.tb_movie mv ON mv.id_movie = i.id_movie
        WHERE i.id_user = $1 AND i.watched ${includeHidden ? "" : "AND NOT i.showcase_hidden"}
        ORDER BY i.favorite DESC, COALESCE(mv.release_br, mv.release_date) DESC NULLS LAST, mv.id_movie
        LIMIT $2`,
      [id_user, limit]
    );
    return r.rows;
  },

  // ─── Cinemas ─────────────────────────────────────────────────────────────
  async citySync(db, cod) {
    const r = await db.query(`SELECT * FROM public.tb_cinema_city_sync WHERE cod_municipio = $1`, [cod]);
    return r.rows[0] || null;
  },

  /**
   * Reserva a vez da cidade (ninguém mais dispara nos próximos 15 min).
   * Devolve true só para quem pegou — sem linha ou com o prazo vencido.
   */
  async claimCitySync(db, cod) {
    const r = await db.query(
      `INSERT INTO public.tb_cinema_city_sync (cod_municipio, next_run_at)
       VALUES ($1, NOW() + INTERVAL '15 minutes')
       ON CONFLICT (cod_municipio) DO UPDATE SET next_run_at = NOW() + INTERVAL '15 minutes'
         WHERE tb_cinema_city_sync.next_run_at <= NOW()
       RETURNING cod_municipio`,
      [cod]
    );
    return r.rowCount > 0;
  },

  async finishCitySync(db, cod, { ok, found, error }) {
    await db.query(
      `UPDATE public.tb_cinema_city_sync
          SET last_run_at = NOW(), ok = $2, found = $3, last_error = $4,
              next_run_at = NOW() + (CASE WHEN $2 THEN INTERVAL '30 days' ELSE INTERVAL '6 hours' END)
        WHERE cod_municipio = $1`,
      [cod, ok, found, error ? String(error).slice(0, 500) : null]
    );
  },

  async upsertCinema(db, id_source, c, cod) {
    await db.query(
      `INSERT INTO public.tb_event_venue
         (kind, name, name_norm, cod_municipio, address, bairro, cep, lat, lon, id_source, external_id, website, seen_at)
       VALUES ('cinema', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
       ON CONFLICT (id_source, external_id) WHERE external_id IS NOT NULL
       DO UPDATE SET kind = 'cinema', name = EXCLUDED.name, name_norm = EXCLUDED.name_norm,
                     cod_municipio = EXCLUDED.cod_municipio,
                     address = COALESCE(EXCLUDED.address, tb_event_venue.address),
                     bairro = COALESCE(EXCLUDED.bairro, tb_event_venue.bairro),
                     cep = COALESCE(EXCLUDED.cep, tb_event_venue.cep),
                     lat = EXCLUDED.lat, lon = EXCLUDED.lon,
                     website = COALESCE(EXCLUDED.website, tb_event_venue.website),
                     seen_at = NOW(), updated_at = NOW()`,
      [c.name, normText(c.name), cod, c.address, c.bairro, c.cep, c.lat, c.lon, id_source, c.external_id, c.website]
    );
  },

  async insertCinema(db, v, id_user, moderation) {
    const r = await db.query(
      `INSERT INTO public.tb_event_venue (kind, name, name_norm, cod_municipio, address, bairro, website, created_by, moderation)
       VALUES ('cinema', $1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id_venue, name, moderation`,
      [v.name, normText(v.name), v.cod_municipio, v.address, v.bairro, v.website, id_user, moderation]
    );
    return r.rows[0];
  },

  /**
   * Cinemas da cidade: aprovados + os pendentes que a própria pessoa cadastrou.
   * Cinemas que o OSM não devolve há mais de 60 dias somem (fechou ou mudou).
   */
  async cinemasOfCity(db, cod, viewer, { from, to }) {
    const r = await db.query(
      `SELECT v.id_venue, v.name, v.address, v.bairro, v.lat, v.lon, v.website, v.moderation,
              (v.id_source IS NOT NULL) AS from_osm,
              (SELECT COUNT(*)::int FROM public.tb_movie_showtime s
                WHERE s.id_venue = v.id_venue AND s.moderation = 'approved'
                  AND s.starts_at BETWEEN $3 AND $4) AS n_sessions
         FROM public.tb_event_venue v
        WHERE v.kind = 'cinema' AND v.cod_municipio = $1
          AND (v.moderation = 'approved' OR ($2::uuid IS NOT NULL AND v.created_by = $2::uuid AND v.moderation = 'pending'))
          AND (v.id_source IS NULL OR v.seen_at IS NULL OR v.seen_at > NOW() - INTERVAL '60 days')
        ORDER BY n_sessions DESC, v.name`,
      [cod, viewer || null, from, to]
    );
    return r.rows;
  },

  async cinema(db, id_venue) {
    const r = await db.query(
      `SELECT v.id_venue, v.name, v.cod_municipio, v.moderation, v.created_by, m.nome AS municipio, m.uf
         FROM public.tb_event_venue v LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = v.cod_municipio
        WHERE v.id_venue = $1 AND v.kind = 'cinema'`,
      [id_venue]
    );
    return r.rows[0] || null;
  },

  // ─── Sessões ─────────────────────────────────────────────────────────────
  /** Filmes com sessão aprovada na cidade no intervalo. */
  async nowShowing(db, cod, { from, to, limit = 30 }) {
    const r = await db.query(
      `SELECT ${MOVIE_CARD}, x.n_sessions, x.n_cinemas, x.next_at
         FROM (SELECT s.id_movie, COUNT(*)::int AS n_sessions, COUNT(DISTINCT s.id_venue)::int AS n_cinemas,
                      MIN(s.starts_at) AS next_at
                 FROM public.tb_movie_showtime s
                 JOIN public.tb_event_venue v ON v.id_venue = s.id_venue
                WHERE v.cod_municipio = $1 AND v.moderation = 'approved' AND s.moderation = 'approved'
                  AND s.starts_at BETWEEN $2 AND $3
                GROUP BY s.id_movie) x
         JOIN public.tb_movie mv ON mv.id_movie = x.id_movie
        ORDER BY x.n_sessions DESC, x.next_at LIMIT $4`,
      [cod, from, to, limit]
    );
    return r.rows;
  },

  /** Sessões aprovadas (filme e/ou cinema e/ou cidade) — dado PÚBLICO do cinema. */
  async showtimes(db, { id_movie = null, id_venue = null, cod = null, from, to, viewer = null, limit = 200 }) {
    const r = await db.query(
      `SELECT s.id_showtime, s.id_movie, s.id_venue, s.starts_at, s.format, s.audio, s.room, s.price_text,
              s.ticket_url, s.origin, s.moderation, (s.created_by = $6::uuid) AS mine,
              mv.title, v.name AS venue_name, v.address AS venue_address, m.nome AS municipio, m.uf
         FROM public.tb_movie_showtime s
         JOIN public.tb_movie mv ON mv.id_movie = s.id_movie
         JOIN public.tb_event_venue v ON v.id_venue = s.id_venue
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = v.cod_municipio
        WHERE ($1::bigint IS NULL OR s.id_movie = $1) AND ($2::bigint IS NULL OR s.id_venue = $2)
          AND ($3::int IS NULL OR v.cod_municipio = $3)
          AND (s.moderation = 'approved' OR ($6::uuid IS NOT NULL AND s.created_by = $6::uuid AND s.moderation = 'pending'))
          AND s.starts_at BETWEEN $4 AND $5
        ORDER BY s.starts_at, v.name LIMIT $7`,
      [id_movie, id_venue, cod, from, to, viewer || null, limit]
    );
    return r.rows;
  },

  async insertShowtime(db, s, id_user, moderation) {
    const r = await db.query(
      `INSERT INTO public.tb_movie_showtime
         (id_movie, id_venue, starts_at, format, audio, room, price_text, ticket_url, origin, moderation, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'manual',$9,$10)
       ON CONFLICT DO NOTHING
       RETURNING id_showtime, moderation`,
      [s.id_movie, s.id_venue, s.starts_at, s.format, s.audio, s.room, s.price_text, s.ticket_url, moderation, id_user]
    );
    return r.rows[0] || null;
  },

  async showtime(db, id_showtime) {
    const r = await db.query(`SELECT id_showtime, created_by, moderation FROM public.tb_movie_showtime WHERE id_showtime = $1`, [id_showtime]);
    return r.rows[0] || null;
  },

  async deleteShowtime(db, id_showtime) {
    await db.query(`DELETE FROM public.tb_movie_showtime WHERE id_showtime = $1`, [id_showtime]);
  },

  /** Quem cadastra: adulto, conta ativa; verificado (ou admin) publica direto. */
  async author(db, id_user) {
    const r = await db.query(
      `SELECT ${ADULT_SQL("tu")} AS is_adult, (tu.ativo AND tu.blocked_at IS NULL) AS active,
              ${verifiedUserSql("tu.id_user")} AS verified
         FROM public.tb_user tu WHERE tu.id_user = $1`,
      [id_user]
    );
    return r.rows[0] || null;
  },

  // ─── Moderação (admin; a tela vem na E9) ─────────────────────────────────
  async pending(db, limit = 100) {
    const [st, vn] = await Promise.all([
      db.query(
        `SELECT s.id_showtime, s.starts_at, s.format, s.audio, s.room, s.price_text, s.ticket_url, s.created_at,
                mv.title, v.name AS venue_name, m.nome AS municipio, m.uf, tu.username AS created_by_username
           FROM public.tb_movie_showtime s
           JOIN public.tb_movie mv ON mv.id_movie = s.id_movie
           JOIN public.tb_event_venue v ON v.id_venue = s.id_venue
           LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = v.cod_municipio
           LEFT JOIN public.tb_user tu ON tu.id_user = s.created_by
          WHERE s.moderation = 'pending' AND s.starts_at > NOW()
          ORDER BY s.created_at LIMIT $1`,
        [limit]
      ),
      db.query(
        `SELECT v.id_venue, v.name, v.address, v.bairro, v.website, v.created_at, m.nome AS municipio, m.uf,
                tu.username AS created_by_username
           FROM public.tb_event_venue v
           LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = v.cod_municipio
           LEFT JOIN public.tb_user tu ON tu.id_user = v.created_by
          WHERE v.kind = 'cinema' AND v.moderation = 'pending'
          ORDER BY v.created_at LIMIT $1`,
        [limit]
      ),
    ]);
    return { showtimes: st.rows, cinemas: vn.rows };
  },

  async moderate(db, kind, id, decision) {
    const table = kind === "cinema" ? "tb_event_venue" : "tb_movie_showtime";
    const key = kind === "cinema" ? "id_venue" : "id_showtime";
    const r = await db.query(
      `UPDATE public.${table} SET moderation = $2 WHERE ${key} = $1 ${kind === "cinema" ? "AND kind = 'cinema'" : ""}
       RETURNING ${key}`,
      [id, decision]
    );
    return r.rowCount > 0;
  },
};

module.exports = CinemaStorage;
