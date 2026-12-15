// Eventos (E9, mig 770) — SQL do painel admin. Regras puras em
// utils/eventAdmin.js; o serviço decide; aqui só SQL.

const UPCOMING = `EXISTS (SELECT 1 FROM public.tb_event_occurrence o
                   WHERE o.id_event = e.id_event AND o.starts_at >= NOW() - INTERVAL '6 hours')`;

const EventsAdminStorage = {
  // ─── Fontes e corridas ────────────────────────────────────────────────────
  async sources(db) {
    const r = await db.query(
      `SELECT s.id_source, s.provider, s.source_key, s.label, s.base_url, s.is_enabled, s.interval_min,
              s.window_days, s.config, s.next_run_at, s.last_run_at, s.last_ok_at, s.fail_count, s.last_error,
              COALESCE((s.config->>'on_demand')::boolean, FALSE) AS on_demand,
              st.runs_7d, st.fails_7d, st.upserted_7d, st.running,
              ev.n_events, ev.n_upcoming
         FROM public.tb_event_source s
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS runs_7d,
                  COUNT(*) FILTER (WHERE r.ok IS FALSE)::int AS fails_7d,
                  COALESCE(SUM(r.upserted), 0)::int AS upserted_7d,
                  BOOL_OR(r.finished_at IS NULL AND r.started_at > NOW() - INTERVAL '2 hours') AS running
             FROM public.tb_event_sync_run r
            WHERE r.id_source = s.id_source AND r.started_at > NOW() - INTERVAL '7 days'
         ) st ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS n_events,
                  COUNT(*) FILTER (WHERE ${UPCOMING} AND e.duplicate_of IS NULL AND e.moderation = 'approved')::int AS n_upcoming
             FROM public.tb_event e WHERE e.id_source = s.id_source
         ) ev ON TRUE
        ORDER BY s.id_source`
    );
    return r.rows;
  },

  async updateSource(db, id_source, cols) {
    const keys = Object.keys(cols);
    const sets = keys.map((k, i) => `${k} = $${i + 2}`);
    // Religar ou mudar o intervalo: a próxima corrida respeita o novo ritmo.
    if (cols.is_enabled === true) sets.push(`next_run_at = LEAST(next_run_at, NOW())`, `fail_count = 0`);
    if (cols.interval_min) sets.push(`next_run_at = LEAST(next_run_at, NOW() + make_interval(mins => $${keys.indexOf("interval_min") + 2}))`);
    const r = await db.query(
      `UPDATE public.tb_event_source SET ${sets.join(", ")}, updated_at = NOW() WHERE id_source = $1 RETURNING *`,
      [id_source, ...keys.map((k) => cols[k])]
    );
    return r.rows[0] || null;
  },

  async runs(db, { id_source = null, errorsOnly = false, limit = 50 }) {
    const params = [];
    const where = [];
    if (id_source) {
      params.push(id_source);
      where.push(`r.id_source = $${params.length}`);
    }
    if (errorsOnly) where.push(`(r.ok IS FALSE OR r.error IS NOT NULL)`);
    params.push(limit);
    const r = await db.query(
      `SELECT r.id_run, r.id_source, s.label, s.source_key, r.started_at, r.finished_at, r.ok,
              r.requests, r.fetched, r.upserted, r.skipped, r.error,
              EXTRACT(EPOCH FROM (r.finished_at - r.started_at))::int AS seconds
         FROM public.tb_event_sync_run r
         JOIN public.tb_event_source s ON s.id_source = r.id_source
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY r.started_at DESC LIMIT $${params.length}`,
      params
    );
    return r.rows;
  },

  /** Corrida que ficou aberta (processo reiniciou no meio) não fica "rodando" para sempre. */
  async closeStaleRuns(db) {
    await db.query(
      `UPDATE public.tb_event_sync_run SET finished_at = NOW(), ok = FALSE,
              error = COALESCE(error, 'interrompida (o servidor reiniciou no meio)')
        WHERE finished_at IS NULL AND started_at < NOW() - INTERVAL '2 hours'`
    );
  },

  // ─── Cobertura ────────────────────────────────────────────────────────────
  async coverage(db, { uf = null, q = null, limit = 60 }) {
    const params = [];
    const where = [`e.moderation = 'approved'`, `e.duplicate_of IS NULL`, UPCOMING];
    if (uf) {
      params.push(uf);
      where.push(`m.uf = $${params.length}`);
    }
    if (q) {
      params.push(q);
      where.push(`m.municipio_norm LIKE '%' || fl_norm_city($${params.length}) || '%'`);
    }
    params.push(limit);
    const r = await db.query(
      `SELECT m.cod_municipio, m.nome, m.uf,
              COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE e.origin = 'manual')::int AS n_manual,
              COUNT(*) FILTER (WHERE e.status <> 'scheduled')::int AS n_off,
              ARRAY_AGG(DISTINCT s.label) FILTER (WHERE s.label IS NOT NULL) AS sources,
              (SELECT COUNT(*)::int FROM public.tb_event_venue v
                WHERE v.cod_municipio = m.cod_municipio AND v.kind = 'cinema' AND v.moderation = 'approved') AS cinemas
         FROM public.tb_event e
         JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_source s ON s.id_source = e.id_source
        WHERE ${where.join(" AND ")}
        GROUP BY 1, 2, 3
        ORDER BY n DESC, m.nome
        LIMIT $${params.length}`,
      params
    );
    return r.rows;
  },

  async coverageByUf(db) {
    const r = await db.query(
      `SELECT m.uf, COUNT(*)::int AS n, COUNT(DISTINCT e.cod_municipio)::int AS cities
         FROM public.tb_event e
         JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
        WHERE e.moderation = 'approved' AND e.duplicate_of IS NULL AND ${UPCOMING}
        GROUP BY 1 ORDER BY n DESC`
    );
    return r.rows;
  },

  /** Cidades com mais gente cadastrada e nenhum evento futuro (onde falta fonte). */
  async uncoveredCities(db, limit = 20) {
    const r = await db.query(
      `SELECT m.cod_municipio, m.nome, m.uf, COUNT(*)::int AS users
         FROM public.tb_user u
         JOIN public.tb_ibge_municipio m
           ON m.uf = UPPER(TRIM(u.estado)) AND m.municipio_norm = fl_norm_city(TRIM(u.municipio))
        WHERE u.municipio IS NOT NULL AND u.estado IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.tb_event e
                           WHERE e.cod_municipio = m.cod_municipio AND e.moderation = 'approved'
                             AND e.duplicate_of IS NULL AND ${UPCOMING})
        GROUP BY 1, 2, 3
        ORDER BY users DESC, m.nome
        LIMIT $1`,
      [limit]
    );
    return r.rows;
  },

  // ─── Duplicados ───────────────────────────────────────────────────────────
  /** Eventos futuros com o mesmo título na mesma cidade (2+), não juntados ainda. */
  async duplicateCandidates(db, { cod = null, limit = 600 }) {
    const params = [];
    let cityWhere = "";
    if (cod) {
      params.push(cod);
      cityWhere = `AND e.cod_municipio = $${params.length}`;
    }
    params.push(limit);
    const r = await db.query(
      `WITH up AS (
         SELECT e.id_event, e.title_norm, e.cod_municipio
           FROM public.tb_event e
          WHERE e.moderation = 'approved' AND e.duplicate_of IS NULL AND e.cod_municipio IS NOT NULL
            AND ${UPCOMING} ${cityWhere}
       ), dup AS (
         SELECT title_norm, cod_municipio FROM up GROUP BY 1, 2 HAVING COUNT(*) > 1
       )
       SELECT e.id_event, COALESCE(e.override_title, e.title) AS title, e.title_norm, e.cod_municipio,
              m.nome AS municipio, m.uf, e.origin, e.id_venue, v.name AS venue_name, s.label AS source_label,
              e.external_url, e.status,
              (SELECT MIN(o.starts_at) FROM public.tb_event_occurrence o
                WHERE o.id_event = e.id_event AND o.starts_at >= NOW() - INTERVAL '6 hours') AS next_at,
              (SELECT COUNT(*)::int FROM public.tb_event_occurrence o
                WHERE o.id_event = e.id_event AND o.starts_at >= NOW() - INTERVAL '6 hours') AS n_occ
         FROM up
         JOIN dup ON dup.title_norm = up.title_norm AND dup.cod_municipio = up.cod_municipio
         JOIN public.tb_event e ON e.id_event = up.id_event
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
         LEFT JOIN public.tb_event_source s ON s.id_source = e.id_source
        ORDER BY e.cod_municipio, e.title_norm, e.id_event
        LIMIT $${params.length}`,
      params
    );
    return r.rows;
  },

  async eventsBasic(db, ids) {
    const r = await db.query(
      `SELECT id_event, duplicate_of, moderation, cod_municipio, title_norm FROM public.tb_event WHERE id_event = ANY($1::bigint[])`,
      [ids]
    );
    return r.rows;
  },

  /** Junta: os ids viram duplicados do principal, e os que apontavam para eles passam a apontar para o principal. */
  async merge(db, main, ids) {
    await db.query(
      `UPDATE public.tb_event SET duplicate_of = $1, updated_at = NOW()
        WHERE duplicate_of = ANY($2::bigint[])`,
      [main, ids]
    );
    const r = await db.query(
      `UPDATE public.tb_event SET duplicate_of = $1, possible_duplicate_of = NULL, updated_at = NOW()
        WHERE id_event = ANY($2::bigint[]) AND id_event <> $1
        RETURNING id_event`,
      [main, ids]
    );
    return r.rowCount;
  },

  /** Juntados recentes (para desfazer). */
  async merged(db, limit = 40) {
    const r = await db.query(
      `SELECT d.id_event, COALESCE(d.override_title, d.title) AS title, d.duplicate_of,
              COALESCE(p.override_title, p.title) AS main_title, m.nome AS municipio, m.uf,
              sd.label AS source_label, d.updated_at
         FROM public.tb_event d
         JOIN public.tb_event p ON p.id_event = d.duplicate_of
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = d.cod_municipio
         LEFT JOIN public.tb_event_source sd ON sd.id_source = d.id_source
        WHERE d.duplicate_of IS NOT NULL
        ORDER BY d.updated_at DESC LIMIT $1`,
      [limit]
    );
    return r.rows;
  },

  /** Fila "possível duplicado" (cadastro manual parecido com outro) já publicada ou pendente. */
  async possibleDuplicates(db, limit = 50) {
    const r = await db.query(
      `SELECT e.id_event, COALESCE(e.override_title, e.title) AS title, e.moderation, e.origin,
              e.possible_duplicate_of, COALESCE(p.override_title, p.title) AS possible_title,
              m.nome AS municipio, m.uf, tu.username AS created_by_username, e.created_at
         FROM public.tb_event e
         JOIN public.tb_event p ON p.id_event = e.possible_duplicate_of
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_user tu ON tu.id_user = e.created_by
        WHERE e.possible_duplicate_of IS NOT NULL AND e.duplicate_of IS NULL AND e.moderation <> 'rejected'
        ORDER BY e.created_at DESC LIMIT $1`,
      [limit]
    );
    return r.rows;
  },

  async clearPossibleDuplicate(db, id_event) {
    const r = await db.query(
      `UPDATE public.tb_event SET possible_duplicate_of = NULL, updated_at = NOW() WHERE id_event = $1`,
      [id_event]
    );
    return r.rowCount > 0;
  },

  // ─── Cancelados / situação ────────────────────────────────────────────────
  async offEvents(db, limit = 60) {
    const r = await db.query(
      `SELECT e.id_event, COALESCE(e.override_title, e.title) AS title, e.status, e.status_by_admin, e.origin,
              m.nome AS municipio, m.uf, s.label AS source_label, e.updated_at,
              (SELECT MIN(o.starts_at) FROM public.tb_event_occurrence o
                WHERE o.id_event = e.id_event AND o.starts_at >= NOW() - INTERVAL '6 hours') AS next_at
         FROM public.tb_event e
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_source s ON s.id_source = e.id_source
        WHERE e.status <> 'scheduled' AND e.duplicate_of IS NULL AND ${UPCOMING}
        ORDER BY e.updated_at DESC LIMIT $1`,
      [limit]
    );
    return r.rows;
  },

  async search(db, { q = null, id = null, limit = 30 }) {
    const params = [];
    let where;
    if (id) {
      params.push(id);
      where = `e.id_event = $1`;
    } else {
      params.push(`%${q}%`);
      where = `e.title_norm LIKE $1`;
    }
    params.push(limit);
    const r = await db.query(
      `SELECT e.id_event, COALESCE(e.override_title, e.title) AS title, e.status, e.status_by_admin,
              e.moderation, e.origin, e.duplicate_of, e.sponsored, e.sponsor_label, e.affiliate_url, m.nome AS municipio, m.uf, s.label AS source_label,
              (SELECT MIN(o.starts_at) FROM public.tb_event_occurrence o
                WHERE o.id_event = e.id_event AND o.starts_at >= NOW() - INTERVAL '6 hours') AS next_at
         FROM public.tb_event e
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_source s ON s.id_source = e.id_source
        WHERE ${where}
        ORDER BY (e.duplicate_of IS NULL) DESC, e.starts_at DESC NULLS LAST LIMIT $2`,
      params
    );
    return r.rows;
  },

  async raw(db, id_event) {
    const r = await db.query(
      `SELECT id_event, COALESCE(override_title, title) AS title, status, moderation, starts_at, origin
         FROM public.tb_event WHERE id_event = $1`,
      [id_event]
    );
    return r.rows[0] || null;
  },

  async setStatus(db, id_event, status) {
    await db.query(
      `UPDATE public.tb_event SET status = $2::varchar, status_by_admin = ($2::varchar <> 'scheduled'), updated_at = NOW() WHERE id_event = $1`,
      [id_event, status]
    );
  },

  /** Patrocínio (E10, Q17): só marca; nenhuma cobrança passa por aqui. */
  async setSponsor(db, id_event, { sponsored, sponsor_label, affiliate_url }) {
    const r = await db.query(
      `UPDATE public.tb_event SET sponsored = $2, sponsor_label = $3, affiliate_url = $4,
              sponsored_at = CASE WHEN $2 THEN COALESCE(sponsored_at, NOW()) ELSE NULL END, updated_at = NOW()
        WHERE id_event = $1 RETURNING id_event`,
      [id_event, sponsored, sponsor_label, affiliate_url]
    );
    return r.rowCount > 0;
  },

  async sponsoredList(db, limit = 50) {
    const r = await db.query(
      `SELECT e.id_event, COALESCE(e.override_title, e.title) AS title, e.sponsor_label, e.affiliate_url, e.sponsored_at,
              m.nome AS municipio, m.uf
         FROM public.tb_event e
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
        WHERE e.sponsored ORDER BY e.sponsored_at DESC NULLS LAST LIMIT $1`,
      [limit]
    );
    return r.rows;
  },

  // ─── Cinemas ──────────────────────────────────────────────────────────────
  async cinemaCities(db, limit = 40) {
    const r = await db.query(
      `SELECT c.cod_municipio, m.nome, m.uf, c.last_run_at, c.next_run_at, c.ok, c.found, c.last_error,
              (SELECT COUNT(*)::int FROM public.tb_event_venue v
                WHERE v.cod_municipio = c.cod_municipio AND v.kind = 'cinema' AND v.moderation = 'approved') AS cinemas
         FROM public.tb_cinema_city_sync c
         JOIN public.tb_ibge_municipio m ON m.cod_municipio = c.cod_municipio
        ORDER BY c.last_run_at DESC NULLS LAST LIMIT $1`,
      [limit]
    );
    return r.rows;
  },

  async cinemaTotals(db) {
    const r = await db.query(
      `SELECT (SELECT COUNT(*)::int FROM public.tb_event_venue WHERE kind = 'cinema' AND moderation = 'approved') AS cinemas,
              (SELECT COUNT(*)::int FROM public.tb_event_venue WHERE kind = 'cinema' AND moderation = 'pending') AS cinemas_pending,
              (SELECT COUNT(*)::int FROM public.tb_movie) AS movies,
              (SELECT COUNT(*)::int FROM public.tb_movie_showtime WHERE starts_at >= NOW() AND moderation = 'approved') AS showtimes,
              (SELECT COUNT(*)::int FROM public.tb_movie_showtime WHERE starts_at >= NOW() AND moderation = 'pending') AS showtimes_pending`
    );
    return r.rows[0];
  },

  /** Libera a cidade para reconsultar o OpenStreetMap já. */
  async releaseCinemaCity(db, cod) {
    await db.query(`UPDATE public.tb_cinema_city_sync SET next_run_at = NOW() WHERE cod_municipio = $1`, [cod]);
  },

  // ─── Avisos (E8) ──────────────────────────────────────────────────────────
  async notifyStats(db, days = 7) {
    const r = await db.query(
      `SELECT (created_at AT TIME ZONE 'America/Sao_Paulo')::date AS day,
              split_part(kind, ':', 1) AS kind, COUNT(*)::int AS n
         FROM public.tb_event_notify_log
        WHERE created_at > NOW() - make_interval(days => $1)
        GROUP BY 1, 2 ORDER BY 1 DESC, 2`,
      [days]
    );
    return r.rows;
  },

  // ─── Trilha ───────────────────────────────────────────────────────────────
  async log(db, id_admin, action, target, detail = {}) {
    await db.query(
      `INSERT INTO public.tb_event_admin_log (id_admin, action, target, detail) VALUES ($1, $2, $3, $4)`,
      [id_admin || null, action, target == null ? null : String(target).slice(0, 80), JSON.stringify(detail)]
    );
  },

  async recentLog(db, limit = 30) {
    const r = await db.query(
      `SELECT l.id_log, l.action, l.target, l.detail, l.created_at, tu.username
         FROM public.tb_event_admin_log l
         LEFT JOIN public.tb_user tu ON tu.id_user = l.id_admin
        ORDER BY l.created_at DESC LIMIT $1`,
      [limit]
    );
    return r.rows;
  },
};

module.exports = EventsAdminStorage;
