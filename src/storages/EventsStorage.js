// Eventos (mig 763) — acesso ao banco do catálogo. Regras puras ficam em
// utils/eventCategories.js; o serviço decide; aqui só SQL.

const crypto = require("crypto");
const { normText } = require("../utils/eventCategories");

const PUBLIC_EVENT_COLS = `
  e.id_event, e.id_series, e.edition_label,
  COALESCE(e.override_title, e.title)             AS title,
  e.short_description,
  COALESCE(e.override_category, e.category)       AS category,
  e.subcategory, e.tags, e.age_rating, e.price_text, e.is_free, e.price_min_cents,
  e.ticket_url, e.site_url,
  COALESCE(e.override_image_url, e.image_url)     AS image_url,
  e.organizer_name, e.cod_municipio, e.starts_at, e.ends_at, e.status, e.origin,
  e.external_url, e.sponsored, e.sponsor_label,
  m.nome AS municipio, m.uf,
  v.id_venue, v.name AS venue_name, v.kind AS venue_kind`;

function hashOf(ev) {
  const pick = {
    t: ev.title, s: ev.short_description, d: ev.description, c: ev.category, p: ev.price_text,
    i: ev.image_url, a: ev.age_rating, o: ev.organizer_name, v: ev.venue?.external_id,
    occ: (ev.occurrences || []).map((x) => +x.starts_at),
  };
  return crypto.createHash("sha256").update(JSON.stringify(pick)).digest("hex");
}

// Maioridade: a flag denormalizada E a data (sem data = adulto, como em
// utils/supervision.isAdultBirthdate).
const ADULT_SQL = (t) =>
  `(COALESCE(${t}.is_minor, FALSE) = FALSE AND (${t}.data_nascimento IS NULL OR ${t}.data_nascimento <= (CURRENT_DATE - INTERVAL '18 years')))`;

// Nenhum dos dois bloqueou o outro (bloqueio social, mig 283 — chave é a CONTA).
const NO_BLOCK = (a, b) => `NOT EXISTS (
  SELECT 1 FROM public.tb_user_block ub
   WHERE (ub.blocker_user_id = ${a} AND ub.blocked_user_id = ${b})
      OR (ub.blocker_user_id = ${b} AND ub.blocked_user_id = ${a}))`;

// A pessoa aparece pelo perfil-conta (a pessoa), nunca por perfil profissional.
const PERSON_COLS = `tu.username, COALESCE(pa.display_name, tu.username) AS display_name, pa.avatar_url`;
const PERSON_JOIN = `LEFT JOIN public.tb_profile pa
    ON pa.id_user = tu.id_user AND pa.is_user_account = TRUE AND pa.deleted_at IS NULL`;

// E9: os horários de um evento incluem os dos duplicados juntados a ele
// (a mesma atração repetida pela fonte vira um card com todas as datas).
const FAMILY_OCC = (e) =>
  `(o.id_event = ${e}.id_event OR o.id_event IN (SELECT d.id_event FROM public.tb_event d WHERE d.duplicate_of = ${e}.id_event))`;

const EventsStorage = {
  hashOf,

  async municipioByName(db, nome, uf) {
    if (!nome || !uf) return null;
    const r = await db.query(
      `SELECT cod_municipio FROM public.tb_ibge_municipio
        WHERE uf = $1 AND municipio_norm = fl_norm_city($2) LIMIT 1`,
      [uf, nome]
    );
    return r.rows[0]?.cod_municipio ?? null;
  },

  /** Busca de município por nome (o seletor de cidade de quem não tem perfil). */
  async searchCities(db, q, limit = 12) {
    const { normCity } = require("../integrations/politics/transparencia");
    const term = normCity(q);
    if (!term) return [];
    const r = await db.query(
      `SELECT cod_municipio, nome, uf FROM public.tb_ibge_municipio
        WHERE municipio_norm LIKE $1
        ORDER BY (municipio_norm = $2) DESC, (municipio_norm LIKE $3) DESC, nome, uf
        LIMIT $4`,
      [`%${term}%`, term, `${term}%`, limit]
    );
    return r.rows;
  },

  /** Cidades que já têm evento por vir (o estado vazio mostra onde a agenda existe). */
  async activeCities(db, { from, to, limit = 12 }) {
    const r = await db.query(
      `SELECT m.cod_municipio, m.nome, m.uf, COUNT(DISTINCT e.id_event)::int AS n
         FROM public.tb_event e
         JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
        WHERE e.moderation = 'approved' AND e.duplicate_of IS NULL
          AND EXISTS (SELECT 1 FROM public.tb_event_occurrence o
                       WHERE ${FAMILY_OCC("e")} AND o.starts_at >= $1 AND o.starts_at < $2)
        GROUP BY 1, 2, 3
        ORDER BY n DESC, m.nome
        LIMIT $3`,
      [from, to, limit]
    );
    return r.rows;
  },

  async municipioByCode(db, cod) {
    const r = await db.query(
      `SELECT cod_municipio, nome, uf, lat, lon FROM public.tb_ibge_municipio WHERE cod_municipio = $1`,
      [cod]
    );
    return r.rows[0] || null;
  },

  /** Município do "Editar perfil" (mesma régua da Política). */
  async cityOfUser(db, id_user) {
    const r = await db.query(
      `SELECT m.cod_municipio, m.nome, m.uf, m.lat, m.lon
         FROM public.tb_user u
         JOIN public.tb_ibge_municipio m
           ON m.uf = UPPER(TRIM(u.estado)) AND m.municipio_norm = fl_norm_city(TRIM(u.municipio))
        WHERE u.id_user = $1 LIMIT 1`,
      [id_user]
    );
    return r.rows[0] || null;
  },

  /** Cidades num raio (km) do centroide, a própria primeiro. */
  async nearbyCities(db, city, radiusKm) {
    if (!radiusKm || city.lat == null) return [{ cod_municipio: city.cod_municipio, nome: city.nome, uf: city.uf, km: 0 }];
    const dLat = radiusKm / 111;
    const dLon = radiusKm / (111 * Math.max(0.2, Math.cos((city.lat * Math.PI) / 180)));
    const r = await db.query(
      `SELECT cod_municipio, nome, uf, km FROM (
         SELECT cod_municipio, nome, uf,
                6371 * 2 * ASIN(LEAST(1, SQRT(
                  POWER(SIN(RADIANS(lat - $1) / 2), 2) +
                  COS(RADIANS($1)) * COS(RADIANS(lat)) * POWER(SIN(RADIANS(lon - $2) / 2), 2)))) AS km
           FROM public.tb_ibge_municipio
          WHERE lat BETWEEN $1 - $3 AND $1 + $3 AND lon BETWEEN $2 - $4 AND $2 + $4
       ) x WHERE km <= $5 ORDER BY km LIMIT 200`,
      [city.lat, city.lon, dLat, dLon, radiusKm]
    );
    return r.rows.map((x) => ({ ...x, km: Math.round(Number(x.km)) }));
  },

  async upsertVenue(db, id_source, v, cod) {
    const r = await db.query(
      `INSERT INTO public.tb_event_venue
         (kind, name, name_norm, cod_municipio, address, bairro, cep, lat, lon, id_source, external_id)
       VALUES ('venue', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id_source, external_id) WHERE external_id IS NOT NULL
       DO UPDATE SET name = EXCLUDED.name, name_norm = EXCLUDED.name_norm,
                     cod_municipio = COALESCE(EXCLUDED.cod_municipio, tb_event_venue.cod_municipio),
                     address = EXCLUDED.address, bairro = EXCLUDED.bairro, cep = EXCLUDED.cep,
                     lat = EXCLUDED.lat, lon = EXCLUDED.lon, updated_at = NOW()
       RETURNING id_venue`,
      [v.name, normText(v.name), cod, v.address, v.bairro, v.cep, v.lat, v.lon, id_source, v.external_id]
    );
    return r.rows[0].id_venue;
  },

  /**
   * Grava o evento importado e troca as ocorrências da janela. Devolve
   * { id_event, changed }. Não toca em override_* nem em moderação.
   */
  async upsertImported(db, id_source, ev, { cod, id_venue, windowFrom }) {
    const hash = hashOf(ev);
    const occ = ev.occurrences;
    const starts = occ.reduce((a, o) => (a && a < o.starts_at ? a : o.starts_at), null);
    const ends = occ.reduce((a, o) => {
      const e = o.ends_at || o.starts_at;
      return a && a > e ? a : e;
    }, null);
    const r = await db.query(
      `INSERT INTO public.tb_event
         (title, title_norm, short_description, description, category, subcategory, tags, age_rating,
          price_text, is_free, price_min_cents, site_url, image_url, organizer_name, id_venue,
          cod_municipio, starts_at, ends_at, origin, id_source, external_id, external_url, content_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'import',$19,$20,$21,$22)
       ON CONFLICT (id_source, external_id) WHERE external_id IS NOT NULL
       DO UPDATE SET
         title = EXCLUDED.title, title_norm = EXCLUDED.title_norm,
         short_description = EXCLUDED.short_description, description = EXCLUDED.description,
         category = EXCLUDED.category, subcategory = EXCLUDED.subcategory, tags = EXCLUDED.tags,
         age_rating = EXCLUDED.age_rating, price_text = EXCLUDED.price_text, is_free = EXCLUDED.is_free,
         price_min_cents = EXCLUDED.price_min_cents, site_url = EXCLUDED.site_url,
         image_url = EXCLUDED.image_url, organizer_name = EXCLUDED.organizer_name,
         id_venue = EXCLUDED.id_venue, cod_municipio = COALESCE(EXCLUDED.cod_municipio, tb_event.cod_municipio),
         starts_at = LEAST(tb_event.starts_at, EXCLUDED.starts_at),
         ends_at = GREATEST(tb_event.ends_at, EXCLUDED.ends_at),
         external_url = EXCLUDED.external_url, content_hash = EXCLUDED.content_hash,
         last_seen_at = NOW(),
         updated_at = CASE WHEN tb_event.content_hash IS DISTINCT FROM EXCLUDED.content_hash
                           THEN NOW() ELSE tb_event.updated_at END
       RETURNING id_event, (xmax = 0) AS inserted`,
      [
        ev.title, normText(ev.title), ev.short_description, ev.description, ev.category, ev.subcategory,
        ev.tags, ev.age_rating, ev.price_text, ev.is_free, ev.price_min_cents, ev.site_url, ev.image_url,
        ev.organizer_name, id_venue, cod, starts, ends, id_source, ev.external_id, ev.external_url, hash,
      ]
    );
    const { id_event, inserted } = r.rows[0];
    // Ocorrências: a janela da fonte é a verdade; o passado fica como histórico.
    await db.query(
      `DELETE FROM public.tb_event_occurrence WHERE id_event = $1 AND starts_at >= $2`,
      [id_event, windowFrom]
    );
    if (occ.length) {
      await db.query(
        `INSERT INTO public.tb_event_occurrence (id_event, starts_at, ends_at)
         SELECT $1, s, e FROM UNNEST($2::timestamptz[], $3::timestamptz[]) AS t(s, e)
         ON CONFLICT (id_event, starts_at) DO UPDATE SET ends_at = EXCLUDED.ends_at`,
        [id_event, occ.map((o) => o.starts_at), occ.map((o) => o.ends_at)]
      );
    }
    if (inserted) await this.markDuplicate(db, id_event);
    return { id_event, inserted };
  },

  /**
   * Chave fraca de duplicidade: mesmo título normalizado, mesma cidade,
   * mesmo dia de início, outra fonte (ou manual). Marca, nunca apaga.
   */
  async markDuplicate(db, id_event) {
    await db.query(
      `UPDATE public.tb_event n SET duplicate_of = o.id_event
         FROM public.tb_event o
        WHERE n.id_event = $1 AND o.id_event <> n.id_event AND o.duplicate_of IS NULL
          AND o.cod_municipio = n.cod_municipio AND o.title_norm = n.title_norm
          AND (o.starts_at AT TIME ZONE 'America/Sao_Paulo')::date = (n.starts_at AT TIME ZONE 'America/Sao_Paulo')::date
          AND o.id_source IS DISTINCT FROM n.id_source
          AND o.id_event < n.id_event`,
      [id_event]
    );
  },

  async list(db, { cods, from, to, category, free, q, limit, offset }) {
    const params = [cods, from, to];
    const where = [
      `e.cod_municipio = ANY($1::int[])`,
      `e.moderation = 'approved'`,
      `e.duplicate_of IS NULL`,
    ];
    if (category) {
      params.push(category);
      where.push(`COALESCE(e.override_category, e.category) = $${params.length}`);
    }
    if (free === true) where.push(`e.is_free = TRUE`);
    if (free === false) where.push(`e.is_free = FALSE`);
    if (q) {
      params.push(`%${normText(q)}%`);
      where.push(`e.title_norm LIKE $${params.length}`);
    }
    params.push(limit + 1, offset);
    const r = await db.query(
      `SELECT ${PUBLIC_EVENT_COLS}, nx.next_at, nx.n_occ
         FROM public.tb_event e
         JOIN LATERAL (
           SELECT MIN(o.starts_at) AS next_at, COUNT(*)::int AS n_occ
             FROM public.tb_event_occurrence o
            WHERE ${FAMILY_OCC("e")} AND o.starts_at >= $2 AND o.starts_at < $3
         ) nx ON nx.next_at IS NOT NULL
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
        WHERE ${where.join(" AND ")}
        ORDER BY e.sponsored DESC, nx.next_at, e.id_event
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    const hasMore = r.rows.length > limit;
    return { rows: r.rows.slice(0, limit), hasMore };
  },

  /** Contagem por categoria no mesmo recorte (chips com número). */
  async countByCategory(db, { cods, from, to }) {
    const r = await db.query(
      `SELECT COALESCE(e.override_category, e.category) AS category, COUNT(*)::int AS n
         FROM public.tb_event e
        WHERE e.cod_municipio = ANY($1::int[]) AND e.moderation = 'approved' AND e.duplicate_of IS NULL
          AND EXISTS (SELECT 1 FROM public.tb_event_occurrence o
                       WHERE ${FAMILY_OCC("e")} AND o.starts_at >= $2 AND o.starts_at < $3)
        GROUP BY 1`,
      [cods, from, to]
    );
    return Object.fromEntries(r.rows.map((x) => [x.category, x.n]));
  },

  async get(db, id_event) {
    const r = await db.query(
      `SELECT ${PUBLIC_EVENT_COLS},
              COALESCE(e.override_description, e.description) AS description,
              e.moderation, e.duplicate_of, e.updated_at,
              v.address AS venue_address, v.bairro AS venue_bairro, v.cep AS venue_cep,
              v.lat AS venue_lat, v.lon AS venue_lon,
              s.label AS source_label, s.attribution AS source_attribution, s.provider AS source_provider,
              sr.name AS series_name, sr.slug AS series_slug
         FROM public.tb_event e
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
         LEFT JOIN public.tb_event_source s ON s.id_source = e.id_source
         LEFT JOIN public.tb_event_series sr ON sr.id_series = e.id_series
        WHERE e.id_event = $1`,
      [id_event]
    );
    return r.rows[0] || null;
  },

  async occurrences(db, id_event, limit = 60) {
    const r = await db.query(
      `SELECT DISTINCT starts_at, ends_at FROM public.tb_event_occurrence
        WHERE (id_event = $1 OR id_event IN (SELECT d.id_event FROM public.tb_event d WHERE d.duplicate_of = $1))
          AND starts_at >= NOW() - INTERVAL '6 hours'
        ORDER BY starts_at LIMIT $2`,
      [id_event, limit]
    );
    return r.rows;
  },

  /** Contagens AGREGADAS (nunca a lista de quem). */
  async counts(db, id_event) {
    const r = await db.query(
      `SELECT COUNT(*) FILTER (WHERE interest)::int AS interested,
              COUNT(*) FILTER (WHERE going)::int    AS going,
              COUNT(*) FILTER (WHERE attended)::int AS attended,
              ROUND(AVG(rating)::numeric, 1)        AS rating_avg,
              COUNT(rating)::int                    AS rating_count
         FROM public.tb_event_interaction WHERE id_event = $1`,
      [id_event]
    );
    return r.rows[0];
  },

  // ─── Social (E3) — participação AUTODECLARADA, nunca prova de presença ───
  /** O que decide se dá para dizer "fui" ou dar nota: começo, fim e futuro. */
  async timing(db, id_event) {
    const r = await db.query(
      `SELECT e.id_event, e.moderation, e.duplicate_of, e.status, e.starts_at, e.ends_at,
              (SELECT MIN(o.starts_at) FROM public.tb_event_occurrence o WHERE o.id_event = e.id_event) AS first_at,
              EXISTS (SELECT 1 FROM public.tb_event_occurrence o
                       WHERE o.id_event = e.id_event AND o.starts_at >= NOW() - INTERVAL '6 hours') AS has_future
         FROM public.tb_event e WHERE e.id_event = $1`,
      [id_event]
    );
    return r.rows[0] || null;
  },

  async interaction(db, id_event, id_user) {
    const r = await db.query(
      `SELECT interest, going, attended, saved, rating, review, show_in_attendees, updated_at
         FROM public.tb_event_interaction WHERE id_event = $1 AND id_user = $2`,
      [id_event, id_user]
    );
    return r.rows[0] || null;
  },

  /** Grava o estado INTEIRO já decidido pelo serviço; linha vazia é apagada. */
  async saveInteraction(db, id_event, id_user, st) {
    const empty = !st.interest && !st.going && !st.attended && !st.saved && st.rating == null && !st.review;
    if (empty) {
      await db.query(`DELETE FROM public.tb_event_interaction WHERE id_event = $1 AND id_user = $2`, [id_event, id_user]);
      return null;
    }
    const r = await db.query(
      `INSERT INTO public.tb_event_interaction
              (id_event, id_user, interest, going, attended, saved, rating, review, show_in_attendees)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id_event, id_user) DO UPDATE SET
              interest = EXCLUDED.interest, going = EXCLUDED.going, attended = EXCLUDED.attended,
              saved = EXCLUDED.saved, rating = EXCLUDED.rating, review = EXCLUDED.review,
              show_in_attendees = EXCLUDED.show_in_attendees, updated_at = NOW()
       RETURNING interest, going, attended, saved, rating, review, show_in_attendees, updated_at`,
      [id_event, id_user, !!st.interest, !!st.going, !!st.attended, !!st.saved, st.rating ?? null, st.review || null, !!st.show_in_attendees]
    );
    return r.rows[0];
  },

  /** Conta adulta, ativa e sem sanção (régua da lista de quem disse que foi). */
  async viewerState(db, id_user) {
    const r = await db.query(
      `SELECT ${ADULT_SQL("tu")} AS is_adult, (tu.ativo AND tu.blocked_at IS NULL) AS active
         FROM public.tb_user tu WHERE tu.id_user = $1`,
      [id_user]
    );
    return r.rows[0] || null;
  },

  /**
   * Quem DISSE que foi e quis aparecer: só adulto, conta ativa, opt-in, e
   * nenhum bloqueio com quem olha (nos dois sentidos).
   */
  async attendees(db, id_event, viewer, { limit, offset }) {
    const r = await db.query(
      `SELECT ${PERSON_COLS}
         FROM public.tb_event_interaction i
         JOIN public.tb_user tu ON tu.id_user = i.id_user
         ${PERSON_JOIN}
        WHERE i.id_event = $1 AND i.attended AND i.show_in_attendees
          AND tu.ativo AND tu.blocked_at IS NULL AND ${ADULT_SQL("tu")}
          AND ${NO_BLOCK("$2::uuid", "tu.id_user")}
        ORDER BY i.updated_at DESC, tu.id_user
        LIMIT $3 OFFSET $4`,
      [id_event, viewer, limit + 1, offset]
    );
    return { rows: r.rows.slice(0, limit), hasMore: r.rows.length > limit };
  },

  /** Resenhas: texto só de adulto; bloqueio vale quando há quem olha. */
  async reviews(db, id_event, viewer, { limit, offset }) {
    const r = await db.query(
      `SELECT ${PERSON_COLS}, i.rating, i.review, i.updated_at
         FROM public.tb_event_interaction i
         JOIN public.tb_user tu ON tu.id_user = i.id_user
         ${PERSON_JOIN}
        WHERE i.id_event = $1 AND i.review IS NOT NULL
          AND tu.ativo AND tu.blocked_at IS NULL AND ${ADULT_SQL("tu")}
          AND ($2::uuid IS NULL OR ${NO_BLOCK("$2::uuid", "tu.id_user")})
        ORDER BY i.updated_at DESC, tu.id_user
        LIMIT $3 OFFSET $4`,
      [id_event, viewer || null, limit + 1, offset]
    );
    return { rows: r.rows.slice(0, limit), hasMore: r.rows.length > limit };
  },

  /** "Meus eventos": salvos / vou / interesse / fui de quem pede. */
  async mine(db, id_user, kind, { limit, offset }) {
    const col = { saved: "saved", going: "going", interest: "interest", attended: "attended" }[kind];
    if (!col) return { rows: [], hasMore: false };
    const r = await db.query(
      `SELECT ${PUBLIC_EVENT_COLS}, nx.next_at, i.rating, i.updated_at AS marked_at
         FROM public.tb_event_interaction i
         JOIN public.tb_event e ON e.id_event = i.id_event
         LEFT JOIN LATERAL (SELECT MIN(starts_at) AS next_at FROM public.tb_event_occurrence o
                             WHERE o.id_event = e.id_event AND o.starts_at >= NOW() - INTERVAL '6 hours') nx ON TRUE
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
        WHERE i.id_user = $1 AND i.${col} AND e.moderation = 'approved'
        ORDER BY (nx.next_at IS NULL), nx.next_at, i.updated_at DESC
        LIMIT $2 OFFSET $3`,
      [id_user, limit + 1, offset]
    );
    return { rows: r.rows.slice(0, limit), hasMore: r.rows.length > limit };
  },

  async similar(db, ev, limit = 6) {
    // Um card por título: a mesma atração em várias datas cadastradas como
    // eventos separados na fonte (ex. CE) não pode encher a lista.
    const r = await db.query(
      `SELECT * FROM (
       SELECT DISTINCT ON (e.title_norm) ${PUBLIC_EVENT_COLS}, nx.next_at
         FROM public.tb_event e
         JOIN LATERAL (SELECT MIN(starts_at) AS next_at FROM public.tb_event_occurrence o
                        WHERE o.id_event = e.id_event AND o.starts_at >= NOW()) nx ON nx.next_at IS NOT NULL
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
        WHERE e.id_event <> $1 AND e.moderation = 'approved' AND e.duplicate_of IS NULL
          AND COALESCE(e.override_category, e.category) = $2 AND e.cod_municipio = $3
          AND e.title_norm <> (SELECT title_norm FROM public.tb_event WHERE id_event = $1)
        ORDER BY e.title_norm, nx.next_at
       ) x ORDER BY x.next_at LIMIT $4`,
      [ev.id_event, ev.category, ev.cod_municipio, limit]
    );
    return r.rows;
  },

  // ─── Fontes e corridas ────────────────────────────────────────────────────
  async dueSources(db, limit = 2) {
    const r = await db.query(
      `SELECT * FROM public.tb_event_source
        WHERE is_enabled AND next_run_at <= NOW()
          AND COALESCE((config->>'on_demand')::boolean, FALSE) = FALSE
        ORDER BY next_run_at LIMIT $1`,
      [limit]
    );
    return r.rows;
  },

  async sourceByKey(db, source_key) {
    const r = await db.query(`SELECT * FROM public.tb_event_source WHERE source_key = $1`, [source_key]);
    return r.rows[0] || null;
  },

  async sourceById(db, id_source) {
    const r = await db.query(`SELECT * FROM public.tb_event_source WHERE id_source = $1`, [id_source]);
    return r.rows[0] || null;
  },

  async publicSources(db) {
    const r = await db.query(
      `SELECT id_source, provider, label, attribution, is_enabled, last_ok_at
         FROM public.tb_event_source ORDER BY id_source`
    );
    return r.rows;
  },

  async startRun(db, id_source) {
    const r = await db.query(
      `INSERT INTO public.tb_event_sync_run (id_source) VALUES ($1) RETURNING id_run`,
      [id_source]
    );
    return r.rows[0].id_run;
  },

  async finishRun(db, id_run, { ok, requests, fetched, upserted, skipped, error }) {
    await db.query(
      `UPDATE public.tb_event_sync_run
          SET finished_at = NOW(), ok = $2, requests = $3, fetched = $4, upserted = $5, skipped = $6, error = $7
        WHERE id_run = $1`,
      [id_run, ok, requests || 0, fetched || 0, upserted || 0, skipped || 0, error ? String(error).slice(0, 2000) : null]
    );
  },

  /** Sucesso: próxima no intervalo. Falha: recuo exponencial (até 24 h). */
  async scheduleSource(db, id_source, ok, error) {
    await db.query(
      `UPDATE public.tb_event_source SET
         last_run_at = NOW(),
         last_ok_at  = CASE WHEN $2 THEN NOW() ELSE last_ok_at END,
         fail_count  = CASE WHEN $2 THEN 0 ELSE fail_count + 1 END,
         last_error  = CASE WHEN $2 THEN NULL ELSE $3 END,
         next_run_at = NOW() + CASE WHEN $2 THEN make_interval(mins => interval_min)
                       ELSE make_interval(mins => LEAST(1440, 15 * POWER(2, LEAST(fail_count, 6))::int)) END,
         updated_at  = NOW()
       WHERE id_source = $1`,
      [id_source, ok, error ? String(error).slice(0, 2000) : null]
    );
  },

  // ─── Espaço do evento e plataforma (E4, mig 765) ──────────────────────────
  /** Evento que pode receber post (aprovado e não duplicado) → id + categoria. */
  async eventTag(db, id_event) {
    const r = await db.query(
      `SELECT e.id_event, COALESCE(e.override_category, e.category) AS category, e.duplicate_of
         FROM public.tb_event e
        WHERE e.id_event = $1 AND e.moderation = 'approved'`,
      [id_event]
    );
    const row = r.rows[0];
    if (!row) return null;
    // Post num duplicado vai para o evento que ficou (o espaço é um só).
    if (row.duplicate_of) return this.eventTag(db, row.duplicate_of);
    return { id_event: Number(row.id_event), category: row.category };
  },

  async favoriteCategories(db, id_user) {
    const r = await db.query(`SELECT categories FROM public.tb_user_event_category WHERE id_user = $1`, [id_user]);
    return r.rows[0] ? r.rows[0].categories : null; // null = nunca escolheu
  },

  async setFavoriteCategories(db, id_user, categories) {
    await db.query(
      `INSERT INTO public.tb_user_event_category (id_user, categories) VALUES ($1, $2::text[])
       ON CONFLICT (id_user) DO UPDATE SET categories = EXCLUDED.categories, updated_at = NOW()`,
      [id_user, categories]
    );
  },

  /** Quantos posts/recados o espaço do evento tem (contador da página). */
  async postsCount(db, id_event) {
    const r = await db.query(
      `SELECT COUNT(*)::int AS n FROM public.tb_community_feed_item WHERE id_event = $1`,
      [id_event]
    );
    return r.rows[0]?.n || 0;
  },

  /**
   * As marcas de evento dos itens de uma página do feed da plataforma: o
   * cartão do post diz de qual evento ele fala (link para o espaço).
   * Posts chegam pelo id do item do portfólio; recados por 'r<id>'.
   */
  async feedRefs(db, id_community, postIds) {
    const uuids = postIds.filter((x) => /^[0-9a-f-]{36}$/i.test(x));
    const recs = postIds.filter((x) => /^r\d+$/.test(x)).map((x) => x.slice(1));
    if (!uuids.length && !recs.length) return new Map();
    const r = await db.query(
      `SELECT COALESCE(cfi.id_portfolio_item::text, 'r' || cfi.id::text) AS pid,
              cfi.event_category, e.id_event, COALESCE(e.override_title, e.title) AS title
         FROM public.tb_community_feed_item cfi
         LEFT JOIN public.tb_event e ON e.id_event = cfi.id_event
        WHERE cfi.id_community_profile = $1
          AND (cfi.id_portfolio_item = ANY($2::uuid[]) OR cfi.id = ANY($3::bigint[]))`,
      [id_community, uuids, recs]
    );
    return new Map(r.rows.map((x) => [x.pid, x]));
  },

  /** Série por slug ou id numérico. */
  async series(db, key) {
    const byId = /^\d+$/.test(String(key));
    const r = await db.query(
      `SELECT id_series, slug, name, category, description, image_url, created_at
         FROM public.tb_event_series WHERE ${byId ? "id_series = $1::bigint" : "slug = $1"}`,
      [String(key)]
    );
    return r.rows[0] || null;
  },

  /** As edições da série: as próximas primeiro (por data), depois as passadas (mais recente primeiro). */
  async seriesEditions(db, id_series) {
    const r = await db.query(
      `SELECT ${PUBLIC_EVENT_COLS},
              (e.ends_at IS NOT NULL AND e.ends_at < NOW()) AS ended,
              (SELECT COUNT(*)::int FROM public.tb_event_interaction i
                WHERE i.id_event = e.id_event AND i.attended) AS attended_count,
              (SELECT ROUND(AVG(i.rating)::numeric, 1) FROM public.tb_event_interaction i
                WHERE i.id_event = e.id_event AND i.rating IS NOT NULL) AS rating_avg
         FROM public.tb_event e
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
        WHERE e.id_series = $1 AND e.moderation = 'approved' AND e.duplicate_of IS NULL
        ORDER BY (e.ends_at IS NOT NULL AND e.ends_at < NOW()),
                 CASE WHEN e.ends_at IS NULL OR e.ends_at >= NOW() THEN e.starts_at END ASC,
                 e.starts_at DESC
        LIMIT 60`,
      [id_series]
    );
    return r.rows;
  },

  // ─── Vitrine "Experiências" (E5, mig 766) ─────────────────────────────────
  /** Dono da vitrine pelo username: conta ativa, maioridade e perfil-conta oculto. */
  async showcaseOwner(db, username) {
    const r = await db.query(
      `SELECT tu.id_user, ${PERSON_COLS}, ${ADULT_SQL("tu")} AS is_adult,
              (pa.id_profile IS NOT NULL AND pa.is_visible = FALSE) AS hidden
         FROM public.tb_user tu
         ${PERSON_JOIN}
        WHERE lower(tu.username) = lower($1) AND tu.ativo AND tu.blocked_at IS NULL
        LIMIT 1`,
      [username]
    );
    return r.rows[0] || null;
  },

  async showcaseSettings(db, id_user) {
    const r = await db.query(
      `SELECT enabled, audience, show_stats FROM public.tb_user_event_showcase WHERE id_user = $1`,
      [id_user]
    );
    return r.rows[0] || null;
  },

  async saveShowcaseSettings(db, id_user, st) {
    const r = await db.query(
      `INSERT INTO public.tb_user_event_showcase (id_user, enabled, audience, show_stats)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id_user) DO UPDATE SET enabled = EXCLUDED.enabled, audience = EXCLUDED.audience,
              show_stats = EXCLUDED.show_stats, updated_at = NOW()
       RETURNING enabled, audience, show_stats`,
      [id_user, !!st.enabled, st.audience, st.show_stats !== false]
    );
    return r.rows[0];
  },

  /** Quem olha × dono: bloqueio (qualquer sentido), segue, seguem-se. */
  async showcaseRelation(db, viewer, owner) {
    const follow = (a, b) => `EXISTS (
      SELECT 1 FROM public.entity_follows f
        JOIN public.tb_profile pf ON pf.id_profile = f.follower_id
        JOIN public.tb_profile pt ON pt.id_profile = f.target_id
       WHERE f.deleted_at IS NULL AND f.follower_type = 'profile' AND f.target_type = 'profile'
         AND pf.id_user = ${a} AND pt.id_user = ${b})`;
    const r = await db.query(
      `SELECT NOT ${NO_BLOCK("$1::uuid", "$2::uuid")} AS blocked,
              ${follow("$1::uuid", "$2::uuid")} AS follows,
              ${follow("$2::uuid", "$1::uuid")} AS followed_by`,
      [viewer, owner]
    );
    const x = r.rows[0] || {};
    return { blocked: !!x.blocked, follows: !!x.follows, mutual: !!(x.follows && x.followed_by) };
  },

  /**
   * Os "fui" da pessoa para a vitrine. Lista BRANCA de colunas: título,
   * categoria, capa, cidade e a data (que o serviço reduz a ano/mês) —
   * nunca local, sala ou horário. Posts/fotos = o que a própria pessoa
   * publicou no espaço do evento.
   */
  async showcaseItems(db, id_user, { includeHidden = false, includeRemoved = false, limit = 400 } = {}) {
    const r = await db.query(
      `SELECT e.id_event,
              COALESCE(e.override_title, e.title)           AS title,
              COALESCE(e.override_category, e.category)     AS category,
              COALESCE(e.override_image_url, e.image_url)   AS image_url,
              m.nome AS municipio, m.uf,
              COALESCE(lo.last_at, e.starts_at, i.created_at) AS when_at,
              i.rating, i.review, i.favorite, i.show_in_showcase, i.showcase_removed,
              COALESCE(pc.n, 0) AS posts_count, ph.photos
         FROM public.tb_event_interaction i
         JOIN public.tb_event e ON e.id_event = i.id_event
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN LATERAL (SELECT MAX(o.starts_at) AS last_at FROM public.tb_event_occurrence o
                             WHERE o.id_event = e.id_event AND o.starts_at <= NOW()) lo ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS n
             FROM public.tb_community_feed_item cfi
             LEFT JOIN public.tb_profile_portfolio_item ppi ON ppi.id_portfolio_item = cfi.id_portfolio_item
            WHERE cfi.id_event = e.id_event AND cfi.id_author_user = i.id_user
              AND (cfi.id_portfolio_item IS NULL
                   OR (ppi.status = 'published' AND ppi.is_active AND ppi.is_banned = FALSE))
         ) pc ON TRUE
         LEFT JOIN LATERAL (
           SELECT jsonb_agg(x.u) AS photos FROM (
             SELECT COALESCE(ppm.thumbnail_url, ppm.media_url) AS u
               FROM public.tb_community_feed_item cfi
               JOIN public.tb_profile_portfolio_item ppi ON ppi.id_portfolio_item = cfi.id_portfolio_item
               JOIN public.tb_profile_portfolio_media ppm
                 ON ppm.id_portfolio_item = ppi.id_portfolio_item AND ppm.is_active = TRUE
              WHERE cfi.id_event = e.id_event AND cfi.id_author_user = i.id_user
                AND ppi.status = 'published' AND ppi.is_active AND ppi.is_banned = FALSE
                AND COALESCE(ppm.media_type, '') <> 'video'
              ORDER BY ppi.published_at DESC, ppm.sort_order
              LIMIT 3) x
         ) ph ON TRUE
        WHERE i.id_user = $1 AND i.attended AND e.moderation = 'approved'
          AND ($2::boolean OR i.show_in_showcase)
          AND ($3::boolean OR i.showcase_removed = FALSE)
        ORDER BY i.favorite DESC, when_at DESC NULLS LAST, e.id_event DESC
        LIMIT $4`,
      [id_user, !!includeHidden, !!includeRemoved, limit]
    );
    return r.rows;
  },

  async showcaseItemState(db, id_event, id_user) {
    const r = await db.query(
      `SELECT attended, show_in_showcase, favorite, showcase_removed
         FROM public.tb_event_interaction WHERE id_event = $1 AND id_user = $2`,
      [id_event, id_user]
    );
    return r.rows[0] || null;
  },

  async saveShowcaseItem(db, id_event, id_user, st) {
    const r = await db.query(
      `UPDATE public.tb_event_interaction
          SET show_in_showcase = $3, favorite = $4, showcase_removed = $5, updated_at = NOW()
        WHERE id_event = $1 AND id_user = $2 AND attended
        RETURNING attended, show_in_showcase, favorite, showcase_removed`,
      [id_event, id_user, !!st.show_in_showcase, !!st.favorite, !!st.showcase_removed]
    );
    return r.rows[0] || null;
  },
};

module.exports = EventsStorage;
