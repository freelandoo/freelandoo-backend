// SQL puro da biblioteca de áudio (tb_audio_track). Sem ORM.
class AudioTrackStorage {
  static async list(conn, { onlyActive = false, q = null, limit = null, offset = 0 } = {}) {
    const conds = [];
    const values = [];
    let i = 1;
    if (onlyActive) conds.push("is_active = TRUE");
    if (q) {
      conds.push(`(lower(title) LIKE $${i} OR lower(COALESCE(artist,'')) LIKE $${i})`);
      values.push(`%${String(q).toLowerCase()}%`);
      i++;
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    let sql = `
      SELECT *
        FROM public.tb_audio_track
       ${where}
       ORDER BY sort_order ASC, created_at DESC`;
    if (limit != null) {
      sql += ` LIMIT $${i++}`;
      values.push(limit);
      sql += ` OFFSET $${i++}`;
      values.push(offset);
    }
    const { rows } = await conn.query(sql, values);
    return rows;
  }

  static async getById(conn, id) {
    const { rows } = await conn.query(
      `SELECT * FROM public.tb_audio_track WHERE id_audio_track = $1 LIMIT 1`,
      [id]
    );
    return rows[0] || null;
  }

  // Linhas ativas com os campos da busca (índice em memória de utils/audioSearch).
  static async listActiveForSearch(conn) {
    const { rows } = await conn.query(
      `SELECT * FROM public.tb_audio_track WHERE is_active = TRUE ORDER BY sort_order ASC, created_at DESC`
    );
    return rows;
  }

  // "Mais tocadas" (mig 482): vezes escolhida + visualizações únicas dos
  // posts/bees que a usam. Post apagado ou bee removido não conta.
  static async topUsed(conn, { limit = 10, useWeight = 25 } = {}) {
    const { rows } = await conn.query(
      `WITH u AS (
         SELECT u.id_audio_track, u.target_kind, u.id_target
           FROM public.tb_audio_track_use u
           LEFT JOIN public.tb_profile_portfolio_item p
             ON u.target_kind = 'post' AND p.id_portfolio_item = u.id_target
           LEFT JOIN public.tb_story s
             ON u.target_kind = 'bee' AND s.id_story = u.id_target
          WHERE (u.target_kind = 'post' AND p.status = 'published')
             OR (u.target_kind = 'bee' AND s.id_story IS NOT NULL AND s.deleted_at IS NULL)
       ), agg AS (
         SELECT u.id_audio_track, COUNT(*)::int AS uses, COALESCE(SUM(v.n), 0)::int AS views
           FROM u
           LEFT JOIN LATERAL (
             SELECT COUNT(*) AS n FROM public.tb_reach_action r
              WHERE r.target_kind = u.target_kind AND r.id_target = u.id_target AND r.action = 'view'
           ) v ON TRUE
          GROUP BY u.id_audio_track
       )
       SELECT t.*, agg.uses, agg.views
         FROM agg
         JOIN public.tb_audio_track t ON t.id_audio_track = agg.id_audio_track AND t.is_active = TRUE
        ORDER BY (agg.uses * $2 + agg.views) DESC, agg.uses DESC, t.title ASC
        LIMIT $1`,
      [limit, useWeight]
    );
    return rows;
  }

  // Vídeo com música editada: as faixas dos trechos (sem audio_track_id).
  static async recordUses(conn, targetKind, idTarget, trackIds) {
    const ids = [...new Set((trackIds || []).filter(Boolean))];
    if (!ids.length || !idTarget) return;
    await conn.query(
      `INSERT INTO public.tb_audio_track_use (target_kind, id_target, id_audio_track)
       SELECT $1, $2, t.id_audio_track FROM public.tb_audio_track t WHERE t.id_audio_track = ANY($3::uuid[])
       ON CONFLICT DO NOTHING`,
      [targetKind, idTarget, ids]
    );
  }

  static async getBySourceRef(conn, source, sourceRef) {
    const { rows } = await conn.query(
      `SELECT * FROM public.tb_audio_track WHERE source = $1 AND source_ref = $2 LIMIT 1`,
      [source, sourceRef]
    );
    return rows[0] || null;
  }

  static async create(conn, {
    title, artist = null, storage_key, cover_key = null, duration_ms = 0, sort_order = 0, is_active = true,
    theme = null, genre = null, tags = [], lyrics = null, source = null, source_ref = null,
  }) {
    const { rows } = await conn.query(
      `INSERT INTO public.tb_audio_track
         (title, artist, storage_key, cover_key, duration_ms, sort_order, is_active,
          theme, genre, tags, lyrics, source, source_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [title, artist, storage_key, cover_key, duration_ms, sort_order, is_active,
        theme, genre, tags, lyrics, source, source_ref]
    );
    return rows[0];
  }

  static async update(conn, id, patch) {
    const allowed = ["title", "artist", "cover_key", "duration_ms", "sort_order", "is_active", "theme", "genre", "tags", "lyrics"];
    const fields = [];
    const values = [];
    let i = 1;
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        fields.push(`${key} = $${i++}`);
        values.push(patch[key]);
      }
    }
    if (!fields.length) return this.getById(conn, id);
    fields.push("updated_at = NOW()");
    values.push(id);
    const { rows } = await conn.query(
      `UPDATE public.tb_audio_track SET ${fields.join(", ")}
       WHERE id_audio_track = $${i}
       RETURNING *`,
      values
    );
    return rows[0] || null;
  }

  static async remove(conn, id) {
    const { rowCount } = await conn.query(
      `DELETE FROM public.tb_audio_track WHERE id_audio_track = $1`,
      [id]
    );
    return rowCount > 0;
  }
}

module.exports = AudioTrackStorage;
