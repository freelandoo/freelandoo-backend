// Predicado de vida do bee (mig 183): 24h + 1h por ponto de engagement_score,
// teto 7 dias. Substitui o antigo "deleted_at IS NULL AND expires_at > NOW()"
// (linhas legadas trampo/rest têm score 0 → mesma janela de 24h).
const { BEE_ALIVE_SQL } = require("./BeeEngagementStorage");
// Bee do mural de comunidade exclusiva (privada/condomínio/bairro) não sai
// nas superfícies globais (Segurança A1 lote 2) — o lugar dele é o mural.
const { notInExclusiveCommunitySql } = require("../utils/communityPolicy");
const BEE_GLOBAL_SQL = notInExclusiveCommunitySql("s.id_community");

const STORY_COLUMNS = `
  s.id_story,
  s.id_profile,
  s.id_user,
  s.kind,
  s.video_url,
  s.thumbnail_url,
  s.storage_key,
  s.thumbnail_key,
  s.duration_seconds,
  s.width,
  s.height,
  s.caption,
  s.location,
  s.links,
  s.likes_count,
  s.comments_count,
  s.metadata,
  s.audio_track_id,
  s.audio_start_ms,
  s.audio_clip_ms,
  s.created_at,
  s.expires_at,
  s.deleted_at,
  s.id_community
`;

// Faixa de áudio anexada (mig 108) — colunas extras quando há JOIN com tb_audio_track.
// Música é metadado: o player toca; nada é queimado.
const AUDIO_COLUMNS = `
  at.title       AS audio_title,
  at.artist      AS audio_artist,
  at.storage_key AS audio_storage_key,
  at.cover_key   AS audio_cover_key,
  at.duration_ms AS audio_duration_ms
`;
const AUDIO_JOIN = `
  LEFT JOIN public.tb_audio_track at
    ON at.id_audio_track = s.audio_track_id
   AND at.is_active = TRUE
`;

class StoryStorage {
  static async getProfileForOwnership(conn, { id_profile, id_user }) {
    const { rows } = await conn.query(
      `
      SELECT p.id_profile, p.id_user, p.is_active, p.display_name, p.avatar_url,
             p.is_clan, p.id_category, c.id_machine, m.name AS machine_name,
             m.slug AS machine_slug
        FROM public.tb_profile p
        LEFT JOIN public.tb_category c ON c.id_category = p.id_category
        LEFT JOIN public.tb_machine m ON m.id_machine = c.id_machine
       WHERE p.id_profile = $1
         AND p.id_user = $2
       LIMIT 1
      `,
      [id_profile, id_user]
    );
    return rows[0] || null;
  }

  static async profileHasActiveSubscription(conn, id_profile) {
    const { rows } = await conn.query(
      `
      SELECT 1
        FROM public.tb_profile_subscription
       WHERE id_profile = $1
         AND status = 'active'
       LIMIT 1
      `,
      [id_profile]
    );
    return rows.length > 0;
  }

  static async insertStory(conn, data) {
    const { rows } = await conn.query(
      `
      INSERT INTO public.tb_story (
        id_profile, id_user, kind,
        video_url, thumbnail_url, storage_key, thumbnail_key,
        duration_seconds, width, height, caption, metadata,
        audio_track_id, audio_start_ms, render_meta, audio_clip_ms,
        location, links,
        id_community,
        expires_at
      ) VALUES (
        $1, $2, $3,
        $4, $5, $6, $7,
        $8, $9, $10, $11, COALESCE($12, '{}'::jsonb),
        $13, COALESCE($14, 0), $15, $19,
        $16, COALESCE($17, '[]'::jsonb),
        $18,
        NOW() + INTERVAL '7 days'
      )
      RETURNING ${STORY_COLUMNS.replace(/s\./g, "")}
      `,
      [
        data.id_profile,
        data.id_user,
        data.kind,
        data.video_url,
        data.thumbnail_url,
        data.storage_key,
        data.thumbnail_key,
        data.duration_seconds,
        data.width,
        data.height,
        data.caption,
        data.metadata ? JSON.stringify(data.metadata) : null,
        data.audio_track_id || null,
        data.audio_start_ms != null ? data.audio_start_ms : null,
        data.render_meta ? JSON.stringify(data.render_meta) : null,
        data.location || null,
        data.links && data.links.length ? JSON.stringify(data.links) : null,
        // Mig 208: NULL é o normal (bee do /bees e da StoryBar). Preenchido
        // significa "este bee nasceu no mural daquela comunidade".
        data.id_community || null,
        // Mig 481: duração do trecho da música (NULL = faixa inteira).
        data.audio_clip_ms || null,
      ]
    );
    return rows[0] || null;
  }

  /**
   * A faixa de bees de uma comunidade. Usa a MESMA regra de vida do resto do
   * sistema (BEE_ALIVE_SQL: pelo embalo, utils/beeLife.js) —
   * duplicar a fórmula aqui faria o bee sumir do mural em uma hora diferente da
   * que ele some do /bees, e ninguém entenderia por quê.
   */
  static async listActiveByCommunity(conn, { id_community, limit = 30 }) {
    const { rows } = await conn.query(
      `SELECT ${STORY_COLUMNS},
              p.display_name AS profile_name,
              p.avatar_url   AS profile_avatar,
              us.username    AS author_username
         FROM public.tb_story s
         JOIN public.tb_profile p ON p.id_profile = s.id_profile
         JOIN public.tb_user us ON us.id_user = s.id_user
        WHERE s.id_community = $1
          AND ${BEE_ALIVE_SQL}
        ORDER BY s.created_at DESC
        LIMIT $2`,
      [id_community, Math.min(Number(limit) || 30, 100)]
    );
    return rows;
  }

  static async listActiveByUser(conn, { id_user }) {
    const { rows } = await conn.query(
      `
      SELECT ${STORY_COLUMNS},
             ${AUDIO_COLUMNS},
             p.display_name AS profile_display_name,
             p.avatar_url   AS profile_avatar_url,
             p.is_clan      AS profile_is_clan,
             m.name         AS machine_name,
             m.slug         AS machine_slug
        FROM public.tb_story s
        JOIN public.tb_profile p ON p.id_profile = s.id_profile
        LEFT JOIN public.tb_category c ON c.id_category = p.id_category
        LEFT JOIN public.tb_machine  m ON m.id_machine  = c.id_machine
        ${AUDIO_JOIN}
       WHERE s.id_user = $1
         AND ${BEE_ALIVE_SQL}
       ORDER BY s.created_at ASC
      `,
      [id_user]
    );
    return rows;
  }

  static async getByIdForOwner(conn, { id_story, id_user }) {
    const { rows } = await conn.query(
      `
      SELECT ${STORY_COLUMNS}
        FROM public.tb_story s
       WHERE s.id_story = $1
         AND s.id_user  = $2
       LIMIT 1
      `,
      [id_story, id_user]
    );
    return rows[0] || null;
  }

  /**
   * Lista da faixa horizontal: 1 linha por perfil que o user está acompanhando
   * que tem >=1 story ativa do canal informado. Inclui flag has_unviewed
   * (TRUE se existe alguma story do perfil que o viewer ainda não assistiu).
   */
  static async listFeedForUser(conn, { viewer_user_id }) {
    const { rows } = await conn.query(
      `
      WITH visible_profiles AS (
        -- Perfis que o viewer segue
        SELECT target_profile_id AS id_profile, FALSE AS is_self
          FROM public.tb_user_follow
         WHERE follower_user_id = $1
           AND deleted_at IS NULL
        UNION
        -- Os próprios perfis do viewer (igual Instagram: sua story aparece primeiro)
        SELECT id_profile, TRUE AS is_self
          FROM public.tb_profile
         WHERE id_user = $1
           AND deleted_at IS NULL
      ),
      active_stories AS (
        SELECT
          s.id_profile,
          BOOL_OR(vp.is_self) AS is_self,
          BOOL_OR(NOT EXISTS (
            SELECT 1 FROM public.tb_story_view v
             WHERE v.id_story = s.id_story
               AND v.id_viewer_user = $1
          )) AS has_unviewed,
          MAX(s.created_at) AS last_posted_at,
          COUNT(*)::int    AS active_count
        FROM public.tb_story s
        JOIN visible_profiles vp ON vp.id_profile = s.id_profile
        WHERE ${BEE_ALIVE_SQL}
          -- 'rest' legado segue aparecendo por até 24h pós-deploy do Bees v2.
          AND s.kind IN ('bee', 'rest')
          AND ${BEE_GLOBAL_SQL}
        GROUP BY s.id_profile
      )
      SELECT
        a.id_profile,
        a.is_self,
        a.has_unviewed,
        a.last_posted_at,
        a.active_count,
        p.id_user            AS profile_user_id,
        p.display_name       AS profile_display_name,
        p.avatar_url         AS profile_avatar_url,
        p.is_clan            AS profile_is_clan,
        u.username           AS profile_username,
        p.sub_profile_slug   AS profile_slug,
        m.name               AS machine_name,
        m.slug               AS machine_slug,
        m.color_from         AS machine_color_from,
        m.color_to           AS machine_color_to,
        m.color_ring         AS machine_color_ring,
        m.color_accent       AS machine_color_accent
      FROM active_stories a
      JOIN public.tb_profile p ON p.id_profile = a.id_profile
      JOIN public.tb_user    u ON u.id_user    = p.id_user
      LEFT JOIN public.tb_category c
        ON c.id_category = p.id_category
      LEFT JOIN public.tb_machine  m
        ON m.id_machine = COALESCE(c.id_machine, p.id_machine)
      WHERE p.deleted_at IS NULL
        AND p.is_active  = TRUE
      ORDER BY a.is_self DESC, a.has_unviewed DESC, a.last_posted_at DESC
      `,
      [viewer_user_id]
    );
    return rows;
  }

  /**
   * Faixa de bees AGRUPADA POR USUÁRIO (Bees v2, pedido do Alex 2026-07-10):
   * 1 linha por USER que o viewer acompanha (via qualquer perfil dele) com
   * >=1 bee vivo. O tile mostra a foto do USER (tb_user.avatar). O próprio
   * viewer fica FORA da lista — o tile dele é o "Postar" do front.
   */
  static async listFeedByUser(conn, { viewer_user_id }) {
    const { rows } = await conn.query(
      `
      WITH followed_users AS (
        SELECT DISTINCT p.id_user
          FROM public.tb_user_follow uf
          JOIN public.tb_profile p ON p.id_profile = uf.target_profile_id
         WHERE uf.follower_user_id = $1
           AND uf.deleted_at IS NULL
           AND p.deleted_at IS NULL
           AND p.is_active = TRUE
           AND p.id_user <> $1
      ),
      active_stories AS (
        SELECT
          s.id_user,
          BOOL_OR(NOT EXISTS (
            SELECT 1 FROM public.tb_story_view v
             WHERE v.id_story = s.id_story
               AND v.id_viewer_user = $1
          )) AS has_unviewed,
          MAX(s.created_at) AS last_posted_at,
          COUNT(*)::int    AS active_count
        FROM public.tb_story s
        JOIN followed_users fu ON fu.id_user = s.id_user
        JOIN public.tb_profile p ON p.id_profile = s.id_profile
        WHERE ${BEE_ALIVE_SQL}
          AND s.kind IN ('bee', 'rest')
          AND ${BEE_GLOBAL_SQL}
          AND p.deleted_at IS NULL
          AND p.is_active = TRUE
        GROUP BY s.id_user
      )
      SELECT
        a.id_user,
        a.has_unviewed,
        a.last_posted_at,
        a.active_count,
        u.username,
        u.nome   AS user_name,
        u.avatar AS user_avatar
      FROM active_stories a
      JOIN public.tb_user u ON u.id_user = a.id_user
      ORDER BY a.has_unviewed DESC, a.last_posted_at DESC
      `,
      [viewer_user_id]
    );
    return rows;
  }

  /**
   * Bees vivos de TODOS os perfis de um user (player agrupado por user).
   * Inclui os dados do perfil que postou cada bee (header do player).
   */
  static async listActiveByUserPublic(conn, { id_user }) {
    const { rows } = await conn.query(
      `
      SELECT ${STORY_COLUMNS},
             ${AUDIO_COLUMNS},
             p.display_name AS profile_display_name,
             p.avatar_url   AS profile_avatar_url,
             p.is_clan      AS profile_is_clan,
             m.name         AS machine_name,
             m.slug         AS machine_slug
        FROM public.tb_story s
        JOIN public.tb_profile p ON p.id_profile = s.id_profile
        LEFT JOIN public.tb_category c ON c.id_category = p.id_category
        LEFT JOIN public.tb_machine  m ON m.id_machine  = COALESCE(c.id_machine, p.id_machine)
        ${AUDIO_JOIN}
       WHERE s.id_user = $1
         AND ${BEE_ALIVE_SQL}
         AND ${BEE_GLOBAL_SQL}
         AND s.kind IN ('bee', 'rest')
         AND p.deleted_at IS NULL
         AND p.is_active = TRUE
       ORDER BY s.created_at ASC
      `,
      [id_user]
    );
    return rows;
  }

  static async listActiveByProfile(conn, { id_profile }) {
    const { rows } = await conn.query(
      `
      SELECT ${STORY_COLUMNS},
             ${AUDIO_COLUMNS},
             p.display_name AS profile_display_name,
             p.avatar_url   AS profile_avatar_url,
             p.is_clan      AS profile_is_clan,
             m.name         AS machine_name,
             m.slug         AS machine_slug
        FROM public.tb_story s
        JOIN public.tb_profile p ON p.id_profile = s.id_profile
        LEFT JOIN public.tb_category c ON c.id_category = p.id_category
        LEFT JOIN public.tb_machine  m ON m.id_machine  = COALESCE(c.id_machine, p.id_machine)
        ${AUDIO_JOIN}
       WHERE s.id_profile = $1
         AND ${BEE_ALIVE_SQL}
         AND ${BEE_GLOBAL_SQL}
       ORDER BY s.created_at ASC
      `,
      [id_profile]
    );
    return rows;
  }

  // Só o necessário para decidir quem pode ver (communityInsideAccess.canViewBee),
  // sem predicado de vida: comentário de bee vencido segue a mesma regra.
  static async getVisibilityById(conn, id_story) {
    const { rows } = await conn.query(
      `SELECT id_story, id_user, id_community FROM public.tb_story WHERE id_story = $1`,
      [id_story]
    );
    return rows[0] || null;
  }

  static async getActiveById(conn, id_story) {
    const { rows } = await conn.query(
      `
      SELECT ${STORY_COLUMNS},
             ${AUDIO_COLUMNS}
        FROM public.tb_story s
        ${AUDIO_JOIN}
       WHERE s.id_story = $1
         AND ${BEE_ALIVE_SQL}
       LIMIT 1
      `,
      [id_story]
    );
    return rows[0] || null;
  }

  static async listViewedIds(conn, { id_viewer_user, story_ids }) {
    if (!story_ids || story_ids.length === 0) return [];
    const { rows } = await conn.query(
      `
      SELECT id_story
        FROM public.tb_story_view
       WHERE id_viewer_user = $1
         AND id_story = ANY($2::uuid[])
      `,
      [id_viewer_user, story_ids]
    );
    return rows.map((r) => r.id_story);
  }

  // Bees v2: quais desses bees o viewer já curtiu (espelho do listViewedIds,
  // alimenta o estado inicial do like no StoryPlayer).
  static async listLikedIds(conn, { id_user, story_ids }) {
    if (!story_ids || story_ids.length === 0) return [];
    const { rows } = await conn.query(
      `
      SELECT id_story
        FROM public.tb_story_like
       WHERE id_user = $1
         AND id_story = ANY($2::uuid[])
      `,
      [id_user, story_ids]
    );
    return rows.map((r) => r.id_story);
  }

  static async markViewed(db, { id_story, id_viewer_user }) {
    // Transação: a view e os pontos de alcance (mig 328) entram juntos.
    return require("./ReachStorage").inTx(db, (conn) =>
      StoryStorage._markViewedTx(conn, { id_story, id_viewer_user })
    );
  }

  static async _markViewedTx(conn, { id_story, id_viewer_user }) {
    const { rows } = await conn.query(
      `
      INSERT INTO public.tb_story_view (id_story, id_viewer_user)
      VALUES ($1, $2)
      ON CONFLICT (id_story, id_viewer_user) DO NOTHING
      RETURNING id_story, id_viewer_user, viewed_at
      `,
      [id_story, id_viewer_user]
    );
    const inserted = rows[0] || null;
    // 1ª view do par (story, viewer) vira impressão. Impressão NÃO pontua no
    // engagement_score (paridade com posts) — alimenta o penalty/underexposed
    // do mix e o contador de alcance.
    if (inserted) {
      await conn.query(
        `UPDATE public.tb_story
            SET impressions_count = impressions_count + 1
          WHERE id_story = $1`,
        [id_story]
      );
      // Alcance: pessoa distinta que viu = 1 ponto, uma vez para sempre.
      await require("./ReachStorage").recordUnique(
        conn, "bee", id_story, { id_user: id_viewer_user }, "view"
      );
    }
    return inserted;
  }

  static async softDelete(conn, { id_story, id_user }) {
    const { rows } = await conn.query(
      `
      UPDATE public.tb_story
         SET deleted_at = NOW()
       WHERE id_story = $1
         AND id_user  = $2
         AND deleted_at IS NULL
       RETURNING ${STORY_COLUMNS.replace(/s\./g, "")}
      `,
      [id_story, id_user]
    );
    return rows[0] || null;
  }
}

module.exports = StoryStorage;
