// Eventos (E7, mig 768) — cadastro manual, denúncia, sugestão de correção e a
// fila do admin. Só SQL; as regras estão em utils/eventManual.js e o serviço
// decide quem publica direto.

const { normText } = require("../utils/eventCategories");
const { slugify } = require("../utils/slug");

const EDIT_COLS = `
  e.id_event, e.title, e.description, e.category, e.subcategory, e.age_rating, e.price_text, e.is_free,
  e.price_min_cents, e.ticket_url, e.site_url, e.image_url, e.organizer_name, e.edition_label,
  e.id_series, sr.name AS series_name, e.pending_series_name, e.cod_municipio, m.nome AS municipio, m.uf,
  e.starts_at, e.ends_at, e.status, e.moderation, e.moderation_note, e.origin, e.created_by,
  e.possible_duplicate_of, e.duplicate_of, e.submitted_at, e.created_at, e.updated_at,
  v.id_venue, v.name AS venue_name, v.address AS venue_address, v.bairro AS venue_bairro, v.cep AS venue_cep`;

const EDIT_FROM = `
  FROM public.tb_event e
  LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
  LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
  LEFT JOIN public.tb_event_series sr ON sr.id_series = e.id_series`;

const EventsManualStorage = {
  // ─── Autor ────────────────────────────────────────────────────────────────
  async submissionStats(db, id_user) {
    const r = await db.query(
      `SELECT COUNT(*) FILTER (WHERE moderation = 'pending')::int AS pending,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS last_day
         FROM public.tb_event WHERE created_by = $1 AND origin = 'manual'`,
      [id_user]
    );
    return r.rows[0];
  },

  async venue(db, id_venue) {
    const r = await db.query(
      `SELECT id_venue, kind, name, cod_municipio, moderation FROM public.tb_event_venue WHERE id_venue = $1`,
      [id_venue]
    );
    return r.rows[0] || null;
  },

  /** Local digitado: reaproveita o de mesmo nome na cidade, senão cria (sem fonte). */
  async findOrCreateVenue(db, v, cod, id_user) {
    const norm = normText(v.name);
    const found = await db.query(
      `SELECT id_venue FROM public.tb_event_venue
        WHERE cod_municipio = $1 AND name_norm = $2 AND kind = 'venue' ORDER BY id_venue LIMIT 1`,
      [cod, norm]
    );
    if (found.rows[0]) return found.rows[0].id_venue;
    const r = await db.query(
      `INSERT INTO public.tb_event_venue (kind, name, name_norm, cod_municipio, address, bairro, cep, created_by)
       VALUES ('venue', $1, $2, $3, $4, $5, $6, $7) RETURNING id_venue`,
      [v.name, norm, cod, v.address, v.bairro, v.cep, id_user]
    );
    return r.rows[0].id_venue;
  },

  async venuesOfCity(db, cod, q, limit = 12) {
    const norm = normText(q || "");
    const r = await db.query(
      `SELECT v.id_venue, v.name, v.address, v.bairro, v.kind
         FROM public.tb_event_venue v
        WHERE v.cod_municipio = $1 AND v.moderation = 'approved'
          AND ($2 = '' OR v.name_norm LIKE '%' || $2 || '%')
        ORDER BY (SELECT COUNT(*) FROM public.tb_event e WHERE e.id_venue = v.id_venue) DESC, v.name
        LIMIT $3`,
      [cod, norm, limit]
    );
    return r.rows;
  },

  /**
   * Chave fraca do cadastro manual: mesma cidade, título igual ou um contendo
   * o outro, e alguma data a ±1 dia. Só olha o que está no ar.
   */
  async duplicateCandidates(db, { cod, title_norm, starts, exceptId = null }) {
    const r = await db.query(
      `SELECT e.id_event, COALESCE(e.override_title, e.title) AS title, e.origin, v.name AS venue_name,
              (SELECT MIN(o.starts_at) FROM public.tb_event_occurrence o
                WHERE o.id_event = e.id_event AND o.starts_at >= NOW()) AS next_at
         FROM public.tb_event e
         LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
        WHERE e.cod_municipio = $1 AND e.moderation = 'approved' AND e.duplicate_of IS NULL
          AND ($4::bigint IS NULL OR e.id_event <> $4)
          AND (e.title_norm = $2 OR (LENGTH($2) >= 6 AND LENGTH(e.title_norm) >= 6
               AND (POSITION($2 IN e.title_norm) > 0 OR POSITION(e.title_norm IN $2) > 0)))
          AND EXISTS (SELECT 1 FROM public.tb_event_occurrence o
                       WHERE o.id_event = e.id_event
                         AND o.starts_at BETWEEN (SELECT MIN(s) FROM UNNEST($3::timestamptz[]) s) - INTERVAL '1 day'
                                             AND (SELECT MAX(s) FROM UNNEST($3::timestamptz[]) s) + INTERVAL '1 day')
        ORDER BY e.id_event LIMIT 5`,
      [cod, title_norm, starts, exceptId]
    );
    return r.rows;
  },

  async _replaceOccurrences(db, id_event, occ) {
    await db.query(`DELETE FROM public.tb_event_occurrence WHERE id_event = $1`, [id_event]);
    await db.query(
      `INSERT INTO public.tb_event_occurrence (id_event, starts_at, ends_at)
       SELECT $1, s, e FROM UNNEST($2::timestamptz[], $3::timestamptz[]) AS t(s, e)
       ON CONFLICT (id_event, starts_at) DO UPDATE SET ends_at = EXCLUDED.ends_at`,
      [id_event, occ.map((o) => o.starts_at), occ.map((o) => o.ends_at)]
    );
  },

  async insertManual(db, v, { id_user, moderation, id_venue, possible_duplicate_of }) {
    const r = await db.query(
      `INSERT INTO public.tb_event
         (title, title_norm, short_description, description, category, subcategory, age_rating, price_text,
          is_free, price_min_cents, ticket_url, site_url, image_url, organizer_name, edition_label, id_series,
          pending_series_name, id_venue, cod_municipio, starts_at, ends_at, status, moderation, origin,
          created_by, possible_duplicate_of, submitted_at, moderated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::varchar,'manual',
               $24,$25,NOW(), CASE WHEN $23::varchar = 'approved' THEN NOW() END)
       RETURNING id_event, moderation`,
      [
        v.title, v.title_norm, v.short_description, v.description, v.category, v.subcategory, v.age_rating,
        v.price_text, v.is_free, v.price_min_cents, v.ticket_url, v.site_url, v.image_url, v.organizer_name,
        v.edition_label, v.id_series, v.series_name, id_venue, v.cod_municipio, v.starts_at, v.ends_at,
        v.status, moderation, id_user, possible_duplicate_of,
      ]
    );
    await this._replaceOccurrences(db, r.rows[0].id_event, v.occurrences);
    return r.rows[0];
  },

  async updateManual(db, id_event, v, { moderation, id_venue, possible_duplicate_of }) {
    const r = await db.query(
      `UPDATE public.tb_event SET
         title = $2, title_norm = $3, short_description = $4, description = $5, category = $6, subcategory = $7,
         age_rating = $8, price_text = $9, is_free = $10, price_min_cents = $11, ticket_url = $12, site_url = $13,
         image_url = $14, organizer_name = $15, edition_label = $16,
         id_series = COALESCE($17::bigint, id_series), pending_series_name = CASE WHEN $17::bigint IS NULL THEN $18 ELSE NULL END,
         id_venue = $19, cod_municipio = $20, starts_at = $21, ends_at = $22, status = $23,
         moderation = $24::varchar, moderation_note = CASE WHEN $24::varchar = 'pending' THEN NULL ELSE moderation_note END,
         possible_duplicate_of = $25,
         submitted_at = CASE WHEN $24::varchar = 'pending' THEN NOW() ELSE submitted_at END,
         updated_at = NOW()
       WHERE id_event = $1 AND origin = 'manual'
       RETURNING id_event, moderation`,
      [
        id_event, v.title, v.title_norm, v.short_description, v.description, v.category, v.subcategory,
        v.age_rating, v.price_text, v.is_free, v.price_min_cents, v.ticket_url, v.site_url, v.image_url,
        v.organizer_name, v.edition_label, v.id_series, v.series_name, id_venue, v.cod_municipio, v.starts_at,
        v.ends_at, v.status, moderation, possible_duplicate_of,
      ]
    );
    if (r.rows[0]) await this._replaceOccurrences(db, id_event, v.occurrences);
    return r.rows[0] || null;
  },

  async setStatus(db, id_event, status) {
    await db.query(`UPDATE public.tb_event SET status = $2, updated_at = NOW() WHERE id_event = $1`, [id_event, status]);
  },

  async raw(db, id_event) {
    const r = await db.query(`SELECT ${EDIT_COLS} ${EDIT_FROM} WHERE e.id_event = $1`, [id_event]);
    return r.rows[0] || null;
  },

  async occurrences(db, id_event) {
    const r = await db.query(
      `SELECT starts_at, ends_at FROM public.tb_event_occurrence WHERE id_event = $1 ORDER BY starts_at LIMIT 60`,
      [id_event]
    );
    return r.rows;
  },

  async mine(db, id_user, limit = 100) {
    const r = await db.query(
      `SELECT e.id_event, e.title, e.category, e.image_url, e.starts_at, e.ends_at, e.status, e.moderation,
              e.moderation_note, e.created_at, m.nome AS municipio, m.uf, v.name AS venue_name,
              (e.ends_at IS NOT NULL AND e.ends_at < NOW()) AS ended
         ${EDIT_FROM}
        WHERE e.created_by = $1 AND e.origin = 'manual'
        ORDER BY e.created_at DESC LIMIT $2`,
      [id_user, limit]
    );
    return r.rows;
  },

  async deleteManual(db, id_event) {
    await db.query(`DELETE FROM public.tb_event WHERE id_event = $1 AND origin = 'manual' AND moderation <> 'approved'`, [id_event]);
  },

  // ─── Séries ───────────────────────────────────────────────────────────────
  async searchSeries(db, q, limit = 10) {
    const norm = `%${String(q || "").trim().toLowerCase()}%`;
    const r = await db.query(
      `SELECT id_series, slug, name, category FROM public.tb_event_series
        WHERE LOWER(name) LIKE $1 ORDER BY name LIMIT $2`,
      [norm, limit]
    );
    return r.rows;
  },

  async seriesById(db, id_series) {
    const r = await db.query(`SELECT id_series, name FROM public.tb_event_series WHERE id_series = $1`, [id_series]);
    return r.rows[0] || null;
  },

  async createSeries(db, name, category) {
    const base = slugify(name).slice(0, 140) || "serie";
    for (let i = 0; i < 20; i++) {
      const slug = i ? `${base}-${i + 1}` : base;
      const r = await db.query(
        `INSERT INTO public.tb_event_series (slug, name, category) VALUES ($1, $2, $3)
         ON CONFLICT (slug) DO NOTHING RETURNING id_series`,
        [slug, name, category]
      );
      if (r.rows[0]) return r.rows[0].id_series;
    }
    throw new Error("series_slug_exhausted");
  },

  // ─── Denúncia ─────────────────────────────────────────────────────────────
  async report(db, id_event, id_user, v) {
    const r = await db.query(
      `INSERT INTO public.tb_event_report (id_event, reporter_user_id, reason_category, reason)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id_event, reporter_user_id) DO NOTHING RETURNING id_report`,
      [id_event, id_user, v.reason_category, v.reason]
    );
    const c = await db.query(
      `SELECT COUNT(*)::int AS n FROM public.tb_event_report WHERE id_event = $1 AND status = 'pending'`,
      [id_event]
    );
    return { created: !!r.rows[0], pending: c.rows[0].n };
  },

  /** Muitas denúncias: evento MANUAL sai do ar até o admin olhar (importado fica). */
  async hideForReports(db, id_event) {
    const r = await db.query(
      `UPDATE public.tb_event SET moderation = 'pending', moderation_note = 'Em revisão por denúncias.',
              submitted_at = NOW()
        WHERE id_event = $1 AND origin = 'manual' AND moderation = 'approved' RETURNING id_event`,
      [id_event]
    );
    return r.rowCount > 0;
  },

  // ─── Sugestão de correção ─────────────────────────────────────────────────
  async saveSuggestion(db, id_event, id_user, s) {
    await db.query(
      `DELETE FROM public.tb_event_suggestion WHERE id_event = $1 AND id_user = $2 AND status = 'pending'`,
      [id_event, id_user]
    );
    const r = await db.query(
      `INSERT INTO public.tb_event_suggestion (id_event, id_user, fields, note) VALUES ($1, $2, $3, $4)
       RETURNING id_suggestion`,
      [id_event, id_user, JSON.stringify(s.fields), s.note]
    );
    return r.rows[0].id_suggestion;
  },

  // ─── Fila do admin ────────────────────────────────────────────────────────
  async adminQueue(db, limit = 100) {
    const [events, suggestions, reports] = await Promise.all([
      db.query(
        `SELECT ${EDIT_COLS}, tu.username AS created_by_username,
                d.title AS possible_duplicate_title,
                (SELECT COUNT(*)::int FROM public.tb_event_report r WHERE r.id_event = e.id_event AND r.status = 'pending') AS reports
           ${EDIT_FROM}
           LEFT JOIN public.tb_user tu ON tu.id_user = e.created_by
           LEFT JOIN public.tb_event d ON d.id_event = e.possible_duplicate_of
          WHERE e.moderation = 'pending'
          ORDER BY e.submitted_at NULLS LAST, e.id_event LIMIT $1`,
        [limit]
      ),
      db.query(
        `SELECT s.id_suggestion, s.id_event, s.fields, s.note, s.created_at, tu.username,
                COALESCE(e.override_title, e.title) AS title,
                COALESCE(e.override_description, e.description) AS description,
                COALESCE(e.override_category, e.category) AS category,
                COALESCE(e.override_image_url, e.image_url) AS image_url, e.origin
           FROM public.tb_event_suggestion s
           JOIN public.tb_event e ON e.id_event = s.id_event
           LEFT JOIN public.tb_user tu ON tu.id_user = s.id_user
          WHERE s.status = 'pending'
          ORDER BY s.created_at LIMIT $1`,
        [limit]
      ),
      db.query(
        `SELECT r.id_event, COALESCE(e.override_title, e.title) AS title, e.origin, e.moderation,
                COUNT(*)::int AS n, MAX(r.created_at) AS last_at,
                ARRAY_AGG(DISTINCT r.reason_category) AS reasons,
                (ARRAY_AGG(r.reason ORDER BY r.created_at DESC) FILTER (WHERE r.reason IS NOT NULL))[1:5] AS texts
           FROM public.tb_event_report r
           JOIN public.tb_event e ON e.id_event = r.id_event
          WHERE r.status = 'pending'
          GROUP BY r.id_event, e.override_title, e.title, e.origin, e.moderation
          ORDER BY n DESC, last_at DESC LIMIT $1`,
        [limit]
      ),
    ]);
    return { events: events.rows, suggestions: suggestions.rows, reports: reports.rows };
  },

  async moderateEvent(db, id_event, { decision, note, id_admin, id_series, duplicate_of }) {
    const r = await db.query(
      `UPDATE public.tb_event SET moderation = $2::varchar, moderation_note = $3, moderated_at = NOW(), moderated_by = $4,
              id_series = COALESCE($5::bigint, id_series),
              pending_series_name = CASE WHEN $5::bigint IS NOT NULL THEN NULL ELSE pending_series_name END,
              duplicate_of = $6, possible_duplicate_of = CASE WHEN $2::varchar = 'approved' THEN NULL ELSE possible_duplicate_of END,
              updated_at = NOW()
        WHERE id_event = $1 AND origin = 'manual' AND moderation = 'pending'
        RETURNING id_event`,
      [id_event, decision, note, id_admin, id_series, duplicate_of]
    );
    return r.rowCount > 0;
  },

  async suggestion(db, id_suggestion) {
    const r = await db.query(
      `SELECT id_suggestion, id_event, fields, status FROM public.tb_event_suggestion WHERE id_suggestion = $1`,
      [id_suggestion]
    );
    return r.rows[0] || null;
  },

  async decideSuggestion(db, id_suggestion, decision, id_admin) {
    await db.query(
      `UPDATE public.tb_event_suggestion SET status = $2, decided_at = NOW(), decided_by = $3
        WHERE id_suggestion = $1 AND status = 'pending'`,
      [id_suggestion, decision, id_admin]
    );
  },

  /** cols = { override_title?: str|null, … } (já filtradas por overrideColumns). */
  async setOverride(db, id_event, cols) {
    const keys = Object.keys(cols);
    if (!keys.length) return false;
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
    const r = await db.query(
      `UPDATE public.tb_event SET ${sets}, updated_at = NOW() WHERE id_event = $1 RETURNING id_event`,
      [id_event, ...keys.map((k) => cols[k])]
    );
    return r.rowCount > 0;
  },

  async resolveReports(db, id_event, decision, id_admin) {
    await db.query(
      `UPDATE public.tb_event_report SET status = $2, resolved_at = NOW(), resolved_by = $3
        WHERE id_event = $1 AND status = 'pending'`,
      [id_event, decision, id_admin]
    );
    if (decision === "actioned") {
      await db.query(
        `UPDATE public.tb_event SET moderation = 'rejected', moderation_note = 'Removido após denúncias.',
                moderated_at = NOW(), moderated_by = $2, updated_at = NOW()
          WHERE id_event = $1`,
        [id_event, id_admin]
      );
    } else {
      // Dispensadas: se o evento manual saiu do ar só pelas denúncias, volta.
      await db.query(
        `UPDATE public.tb_event SET moderation = 'approved', moderation_note = NULL, updated_at = NOW()
          WHERE id_event = $1 AND moderation = 'pending' AND moderation_note = 'Em revisão por denúncias.'`,
        [id_event]
      );
    }
  },

  async setDuplicate(db, id_event, duplicate_of) {
    const r = await db.query(
      `UPDATE public.tb_event SET duplicate_of = $2, possible_duplicate_of = NULL, updated_at = NOW()
        WHERE id_event = $1 AND ($2::bigint IS NULL OR $2 <> $1) RETURNING id_event`,
      [id_event, duplicate_of]
    );
    return r.rowCount > 0;
  },

  async exists(db, id_event) {
    const r = await db.query(
      `SELECT id_event, moderation, duplicate_of FROM public.tb_event WHERE id_event = $1`,
      [id_event]
    );
    return r.rows[0] || null;
  },
};

module.exports = EventsManualStorage;
