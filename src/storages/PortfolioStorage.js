const { LIST_SAFETY_CAP, finishListPage } = require("../utils/listPage");
const { normalizeFeedKind, feedKindMatchSql } = require("../utils/feedKind");

class PortfolioStorage {
  // --------- Helpers ----------
  static async itemBelongsToProfile(conn, id_portfolio_item, id_profile) {
    const r = await conn.query(
      `
      SELECT 1
      FROM public.tb_profile_portfolio_item
      WHERE id_portfolio_item = $1
        AND id_profile = $2
      LIMIT 1
      `,
      [id_portfolio_item, id_profile]
    );
    return r.rowCount > 0;
  }

  static async getItemFeedKind(conn, id_portfolio_item) {
    const r = await conn.query(
      `SELECT feed_kind FROM public.tb_profile_portfolio_item WHERE id_portfolio_item = $1 LIMIT 1`,
      [id_portfolio_item]
    );
    return r.rows[0]?.feed_kind || null;
  }

  // --------- Create ----------
  static async createItem(
    conn,
    {
      id_profile,
      title,
      description,
      project_url,
      is_featured,
      sort_order,
      created_by,
      feed_kind,
      audio_track_id = null,
      audio_start_ms = 0,
      audio_clip_ms = null,
      render_meta = null,
    }
  ) {
    const kind = normalizeFeedKind(feed_kind, "feed");
    // status default = 'published' (mig 025) → o item já nasce publicado, então
    // published_at tem que ser preenchido aqui. Sem isto ele fica NULL até o
    // próximo boot (a mig 025 faz backfill), bagunçando a ordenação do feed.
    const r = await conn.query(
      `
      INSERT INTO public.tb_profile_portfolio_item
        (id_profile, title, description, project_url, is_featured, sort_order, created_by, updated_by, feed_kind, published_at, audio_track_id, audio_start_ms, render_meta, audio_clip_ms)
      VALUES
        ($1, $2, $3, $4, $5, $6, $7, $7, $8, NOW(), $9, $10, $11, $12)
      RETURNING
        id_portfolio_item, id_profile, title, description, project_url,
        is_featured, sort_order, feed_kind, audio_track_id, audio_start_ms, audio_clip_ms,
        render_meta, created_at, updated_at, is_active, published_at
      `,
      [
        id_profile,
        title,
        description,
        project_url,
        is_featured,
        sort_order,
        created_by,
        kind,
        audio_track_id,
        audio_start_ms || 0,
        render_meta,
        audio_clip_ms || null,
      ]
    );
    return r.rows[0];
  }

  static async addMedia(
    conn,
    {
      id_portfolio_item,
      media_url,
      media_type,
      thumbnail_url,
      sort_order,
      created_by,
      metadata = {},
    }
  ) {
    const mediaMetadata = metadata || {};
    const r = await conn.query(
      `
      INSERT INTO public.tb_profile_portfolio_media
        (
          id_portfolio_item,
          media_url,
          media_type,
          thumbnail_url,
          sort_order,
          created_by,
          original_filename,
          mime_type,
          width,
          height,
          size_bytes,
          duration_seconds,
          storage_key,
          metadata
        )
      VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      RETURNING
        id_portfolio_media, id_portfolio_item, media_url, media_type,
        thumbnail_url, sort_order, created_at, is_active,
        original_filename, mime_type, width, height, size_bytes,
        duration_seconds, storage_key, metadata
      `,
      [
        id_portfolio_item,
        media_url,
        media_type,
        thumbnail_url,
        sort_order,
        created_by,
        mediaMetadata.original_filename || null,
        mediaMetadata.mime_type || null,
        mediaMetadata.width || null,
        mediaMetadata.height || null,
        mediaMetadata.size_bytes || null,
        mediaMetadata.duration_seconds || null,
        mediaMetadata.storage_key || null,
        mediaMetadata,
      ]
    );
    return r.rows[0];
  }

  // --------- Update ----------
  static async updateItem(conn, id_portfolio_item, payload) {
    const fields = [];
    const values = [id_portfolio_item];
    let idx = 2;

    const has = (k) => Object.prototype.hasOwnProperty.call(payload || {}, k);

    if (has("title")) {
      fields.push(`title = $${idx++}`);
      values.push(payload.title);
    }
    if (has("description")) {
      fields.push(`description = $${idx++}`);
      values.push(payload.description);
    }
    if (has("project_url")) {
      fields.push(`project_url = $${idx++}`);
      values.push(payload.project_url);
    }
    if (has("is_featured")) {
      fields.push(`is_featured = $${idx++}`);
      values.push(payload.is_featured);
    }
    if (has("sort_order")) {
      fields.push(`sort_order = $${idx++}`);
      values.push(payload.sort_order);
    }
    if (has("is_active")) {
      fields.push(`is_active = $${idx++}`);
      values.push(payload.is_active);
    }
    if (has("updated_by")) {
      fields.push(`updated_by = $${idx++}`);
      values.push(payload.updated_by);
    }

    // sempre atualiza updated_at quando houver update
    fields.push(`updated_at = now()`);

    const r = await conn.query(
      `
      UPDATE public.tb_profile_portfolio_item
      SET ${fields.join(", ")}
      WHERE id_portfolio_item = $1
      RETURNING
        id_portfolio_item, id_profile, title, description, project_url,
        is_featured, sort_order, created_at, updated_at, is_active
      `,
      values
    );

    return r.rowCount ? r.rows[0] : null;
  }

  // --------- Disable ----------
  static async disableItem(conn, id_portfolio_item, updated_by) {
    const r = await conn.query(
      `
      UPDATE public.tb_profile_portfolio_item
      SET is_active = false, updated_at = now(), updated_by = $2
      WHERE id_portfolio_item = $1
      `,
      [id_portfolio_item, updated_by]
    );
    return r.rowCount > 0;
  }

  static async disableMedia(conn, id_portfolio_media) {
    const r = await conn.query(
      `
      UPDATE public.tb_profile_portfolio_media
      SET is_active = false
      WHERE id_portfolio_media = $1
      `,
      [id_portfolio_media]
    );
    return r.rowCount > 0;
  }

  static async mediaBelongsToItem(conn, id_portfolio_media, id_portfolio_item) {
    const r = await conn.query(
      `
      SELECT 1
      FROM public.tb_profile_portfolio_media
      WHERE id_portfolio_media = $1
        AND id_portfolio_item = $2
      LIMIT 1
      `,
      [id_portfolio_media, id_portfolio_item]
    );
    return r.rowCount > 0;
  }

  // --------- Reads ----------
  // Item público com perfil dono (pra preview de compartilhamento)
  static async getPublicItemWithProfile(conn, id_portfolio_item) {
    const r = await conn.query(
      `
      SELECT
        i.id_portfolio_item,
        i.id_profile,
        i.title,
        i.description,
        i.project_url,
        i.feed_kind,
        i.created_at,
        pro.display_name  AS profile_display_name,
        tu.username       AS profile_username,
        ca.profession_slug,
        pro.municipio     AS profile_municipio,
        mf.manifestation,
        COALESCE(mq.media, '[]'::jsonb) AS media
      FROM public.tb_profile_portfolio_item i
      JOIN public.tb_profile pro ON pro.id_profile = i.id_profile
      JOIN public.tb_user tu ON tu.id_user = pro.id_user
      LEFT JOIN public.tb_category ca ON ca.id_category = pro.id_category
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object(
          'banner_url', mp.banner_url,
          'banner_thumb_url', mp.banner_thumb_url,
          'tag_label', mp.tag_label,
          'tag_color', mp.tag_color,
          'tag_icon', mp.tag_icon,
          'expires_at', um.expires_at
        ) AS manifestation
        FROM public.user_manifestations um
        JOIN public.manifestation_products mp ON mp.id = um.product_id
        WHERE um.user_id = pro.id_user
          AND um.is_active = TRUE
          AND (um.expires_at IS NULL OR um.expires_at > NOW())
          AND COALESCE(pro.is_clan, FALSE) = FALSE
        LIMIT 1
      ) mf ON TRUE
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id_portfolio_media', m.id_portfolio_media,
            'media_url', m.media_url,
            'media_type', m.media_type,
            'thumbnail_url', m.thumbnail_url,
            'sort_order', m.sort_order,
            'width', m.width,
            'height', m.height,
            'size_bytes', m.size_bytes,
            'mime_type', m.mime_type
          )
          ORDER BY m.sort_order, m.created_at
        ) AS media
        FROM public.tb_profile_portfolio_media m
        WHERE m.id_portfolio_item = i.id_portfolio_item
          AND m.is_active = true
      ) mq ON true
      WHERE i.id_portfolio_item = $1
        AND i.is_active = true
        AND i.is_banned = false
        -- Post exclusivo de comunidade privada não tem página pública /p/.
        AND i.id_exclusive_community IS NULL
        AND pro.deleted_at IS NULL
      LIMIT 1
      `,
      [id_portfolio_item]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async getItemWithMedia(conn, id_portfolio_item) {
    const r = await conn.query(
      `
      SELECT
        i.id_portfolio_item,
        i.id_profile,
        i.title,
        i.description,
        i.project_url,
        i.is_featured,
        i.sort_order,
        i.feed_kind,
        i.audio_track_id,
        i.audio_start_ms,
        i.audio_clip_ms,
        i.render_meta,
        i.created_at,
        i.updated_at,
        i.is_active,

        COALESCE(mq.media, '[]'::jsonb) AS media
      FROM public.tb_profile_portfolio_item i
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id_portfolio_media', m.id_portfolio_media,
            'media_url', m.media_url,
            'media_type', m.media_type,
            'thumbnail_url', m.thumbnail_url,
            'sort_order', m.sort_order,
            'width', m.width,
            'height', m.height,
            'size_bytes', m.size_bytes,
            'mime_type', m.mime_type,
            'is_active', m.is_active,
            'created_at', m.created_at
          )
          ORDER BY m.sort_order, m.created_at
        ) AS media
        FROM public.tb_profile_portfolio_media m
        WHERE m.id_portfolio_item = i.id_portfolio_item
          AND m.is_active = true
      ) mq ON true
      WHERE i.id_portfolio_item = $1
      LIMIT 1
      `,
      [id_portfolio_item]
    );

    return r.rowCount ? r.rows[0] : null;
  }

  /**
   * Lista agregada de portfólio para clan (clan próprio + cada membro).
   * Cada item carrega autor (display_name/username/avatar) e flag indicando
   * se veio do clan ou de um membro. Usado pra renderizar badge "Clan/Membro"
   * no portfólio público do clan.
   */
  // G-17: mesma paginação do portfólio do perfil (cursor = id_portfolio_item).
  static async listAggregatedItemsForClanPublicPage(
    conn,
    id_clan_profile,
    member_profile_ids,
    id_user_viewer = null,
    feed_kind = null,
    page = {}
  ) {
    const ids = [id_clan_profile, ...(member_profile_ids ?? [])];
    const kindFilter = normalizeFeedKind(feed_kind);
    const limit = page.limit || LIST_SAFETY_CAP;
    const r = await conn.query(
      `
      SELECT
        i.id_portfolio_item,
        i.id_profile,
        i.title,
        i.description,
        i.project_url,
        i.is_featured,
        i.sort_order,
        i.feed_kind,
        i.comments_count,
        i.created_at,
        i.updated_at,

        COALESCE(lq.likes_count, 0) AS likes_count,
        COALESCE(lme.liked, false) AS liked_by_me,

        COALESCE(mq.media, '[]'::jsonb) AS media,

        pro.display_name AS author_display_name,
        pro.avatar_url   AS author_avatar_url,
        tu.username      AS author_username,
        (i.id_profile = $1::uuid) AS is_clan_self
      FROM public.tb_profile_portfolio_item i
      JOIN public.tb_profile pro ON pro.id_profile = i.id_profile
      JOIN public.tb_user tu ON tu.id_user = pro.id_user
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id_portfolio_media', m.id_portfolio_media,
            'media_url', m.media_url,
            'media_type', m.media_type,
            'thumbnail_url', m.thumbnail_url,
            'sort_order', m.sort_order,
            'width', m.width,
            'height', m.height,
            'size_bytes', m.size_bytes,
            'mime_type', m.mime_type
          )
          ORDER BY m.sort_order, m.created_at
        ) AS media
        FROM public.tb_profile_portfolio_media m
        WHERE m.id_portfolio_item = i.id_portfolio_item
          AND m.is_active = true
      ) mq ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS likes_count
          FROM public.portfolio_likes pl
         WHERE pl.id_portfolio_item = i.id_portfolio_item
      ) lq ON true
      LEFT JOIN LATERAL (
        SELECT TRUE AS liked
          FROM public.portfolio_likes pl
         WHERE pl.id_portfolio_item = i.id_portfolio_item
           AND pl.id_user = $2::uuid
         LIMIT 1
      ) lme ON $2::uuid IS NOT NULL
      WHERE i.id_profile = ANY($3::uuid[])
        AND i.is_active = true
        AND i.is_banned = false
        AND i.id_exclusive_community IS NULL
        AND ${feedKindMatchSql("i.feed_kind", "$4")}
        AND NOT EXISTS (
          SELECT 1
            FROM public.tb_clan_hidden_post h
           WHERE h.id_clan_profile = $1::uuid
             AND h.id_portfolio_item = i.id_portfolio_item
        )
        AND ($5::uuid IS NULL OR (i.is_featured, i.sort_order, i.created_at, i.id_portfolio_item) < (
              SELECT c.is_featured, c.sort_order, c.created_at, c.id_portfolio_item
                FROM public.tb_profile_portfolio_item c
               WHERE c.id_portfolio_item = $5::uuid))
      ORDER BY
        i.is_featured DESC,
        i.sort_order DESC,
        i.created_at DESC,
        i.id_portfolio_item DESC
      LIMIT $6
      `,
      [id_clan_profile, id_user_viewer, ids, kindFilter, page.cursor || null, limit + 1]
    );
    return finishListPage(r.rows, limit, "id_portfolio_item");
  }

  static async listAggregatedItemsForClanPublic(conn, id_clan_profile, member_profile_ids, id_user_viewer = null, feed_kind = null, page = {}) {
    return (await this.listAggregatedItemsForClanPublicPage(conn, id_clan_profile, member_profile_ids, id_user_viewer, feed_kind, page)).items;
  }

  // --------- Clan hidden posts ----------
  static async hideClanPost(conn, { id_clan_profile, id_portfolio_item, hidden_by_user, reason = null }) {
    const r = await conn.query(
      `
      INSERT INTO public.tb_clan_hidden_post
        (id_clan_profile, id_portfolio_item, hidden_by_user, reason)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (id_clan_profile, id_portfolio_item) DO UPDATE
        SET hidden_at = NOW(),
            hidden_by_user = EXCLUDED.hidden_by_user,
            reason = EXCLUDED.reason
      RETURNING id_clan_profile, id_portfolio_item, hidden_at
      `,
      [id_clan_profile, id_portfolio_item, hidden_by_user, reason]
    );
    return r.rows[0] || null;
  }

  static async unhideClanPost(conn, { id_clan_profile, id_portfolio_item }) {
    const r = await conn.query(
      `
      DELETE FROM public.tb_clan_hidden_post
       WHERE id_clan_profile = $1
         AND id_portfolio_item = $2
       RETURNING id_clan_profile, id_portfolio_item
      `,
      [id_clan_profile, id_portfolio_item]
    );
    return r.rowCount > 0;
  }

  static async listHiddenItemsForClan(conn, id_clan_profile) {
    const r = await conn.query(
      `
      SELECT
        h.id_portfolio_item,
        h.hidden_at,
        h.reason,
        i.id_profile,
        i.title,
        pro.display_name AS author_display_name
      FROM public.tb_clan_hidden_post h
      JOIN public.tb_profile_portfolio_item i ON i.id_portfolio_item = h.id_portfolio_item
      JOIN public.tb_profile pro ON pro.id_profile = i.id_profile
      WHERE h.id_clan_profile = $1
      ORDER BY h.hidden_at DESC
      `,
      [id_clan_profile]
    );
    return r.rows;
  }

  static async isPostHiddenInClan(conn, { id_clan_profile, id_portfolio_item }) {
    const r = await conn.query(
      `SELECT 1 FROM public.tb_clan_hidden_post
        WHERE id_clan_profile = $1 AND id_portfolio_item = $2 LIMIT 1`,
      [id_clan_profile, id_portfolio_item]
    );
    return r.rowCount > 0;
  }

  // G-17: `page` = { limit, cursor } (cursor = id_portfolio_item do último post entregue).
  // Sem página = os LIST_SAFETY_CAP primeiros. Devolve { items, next_cursor, has_more }.
  static async listItemsWithMediaPublicPage(conn, id_profile, id_user_viewer = null, feed_kind = null, page = {}) {
    const kindFilter = normalizeFeedKind(feed_kind);
    const limit = page.limit || LIST_SAFETY_CAP;
    const r = await conn.query(
      `
      SELECT
        i.id_portfolio_item,
        i.id_profile,
        i.title,
        i.description,
        i.project_url,
        i.is_featured,
        i.sort_order,
        i.feed_kind,
        i.comments_count,
        i.created_at,
        i.updated_at,

        COALESCE(lq.likes_count, 0) AS likes_count,
        COALESCE(lme.liked, false) AS liked_by_me,

        COALESCE(mq.media, '[]'::jsonb) AS media
      FROM public.tb_profile_portfolio_item i
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id_portfolio_media', m.id_portfolio_media,
            'media_url', m.media_url,
            'media_type', m.media_type,
            'thumbnail_url', m.thumbnail_url,
            'sort_order', m.sort_order,
            'width', m.width,
            'height', m.height,
            'size_bytes', m.size_bytes,
            'mime_type', m.mime_type
          )
          ORDER BY m.sort_order, m.created_at
        ) AS media
        FROM public.tb_profile_portfolio_media m
        WHERE m.id_portfolio_item = i.id_portfolio_item
          AND m.is_active = true
      ) mq ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS likes_count
          FROM public.portfolio_likes pl
         WHERE pl.id_portfolio_item = i.id_portfolio_item
      ) lq ON true
      LEFT JOIN LATERAL (
        SELECT TRUE AS liked
          FROM public.portfolio_likes pl
         WHERE pl.id_portfolio_item = i.id_portfolio_item
           AND pl.id_user = $2::uuid
         LIMIT 1
      ) lme ON $2::uuid IS NOT NULL
      WHERE i.id_profile = $1
        AND i.is_active = true
        AND i.is_banned = false
        -- Post exclusivo de comunidade privada fica só no feed da comunidade.
        AND i.id_exclusive_community IS NULL
        AND ${feedKindMatchSql("i.feed_kind", "$3")}
        AND ($4::uuid IS NULL OR (i.is_featured, i.sort_order, i.created_at, i.id_portfolio_item) < (
              SELECT c.is_featured, c.sort_order, c.created_at, c.id_portfolio_item
                FROM public.tb_profile_portfolio_item c
               WHERE c.id_portfolio_item = $4::uuid))
      ORDER BY
        i.is_featured DESC,
        i.sort_order DESC,
        i.created_at DESC,
        i.id_portfolio_item DESC
      LIMIT $5
      `,
      [id_profile, id_user_viewer, kindFilter, page.cursor || null, limit + 1]
    );

    return finishListPage(r.rows, limit, "id_portfolio_item");
  }

  static async listItemsWithMediaPublic(conn, id_profile, id_user_viewer = null, feed_kind = null, page = {}) {
    return (await this.listItemsWithMediaPublicPage(conn, id_profile, id_user_viewer, feed_kind, page)).items;
  }
}

module.exports = PortfolioStorage;
