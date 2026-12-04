// src/storages/BeeFeedStorage.js
// Leitura da timeline de bees. Colunas espelham o que o front (BeeItem,
// FeedPost-like) precisa; joins de perfil/enxame/profissão copiam o padrão do
// StoryStorage + PortfolioFeedStorage (buildProfileUrl precisa de
// profession_slug/municipio/username/sub_profile_slug).
const { BEE_ALIVE_SQL } = require("./BeeEngagementStorage");
const { BEE_EXPIRES_SQL } = require("../utils/beeLife");
const { reachBandSql, reachBandParams } = require("../utils/feedReach");
// Bee do mural de comunidade exclusiva não entra na timeline (Segurança A1
// lote 2); por id, quem decide é communityInsideAccess.canViewBee.
const { notInExclusiveCommunitySql } = require("../utils/communityPolicy");

const BEE_SELECT = `
  s.id_story, s.id_profile, s.id_user, s.kind, s.id_community,
  s.video_url, s.thumbnail_url, s.duration_seconds, s.width, s.height,
  s.caption, s.metadata, s.location, s.links,
  s.audio_track_id, s.audio_start_ms, s.audio_clip_ms,
  s.likes_count, s.comments_count, s.shares_count, s.impressions_count,
  s.engagement_score, s.created_at,
  s.reach_level, s.reach_city_name, s.reach_uf,
  ar.name AS reach_area_name, rg.name AS reach_region_name,
  ${BEE_EXPIRES_SQL} AS effective_expires_at,
  s.created_at AS published_at,
  p.display_name, p.avatar_url, p.is_clan, p.sub_profile_slug,
  p.municipio, p.estado,
  u.username,
  c.id_category, c.desc_category AS profession_name, c.profession_slug,
  m.id_machine, m.slug AS machine_slug, m.name AS machine_name,
  m.color_from, m.color_to, m.color_glow, m.color_ring, m.color_accent, m.color_text,
  at.title AS audio_title, at.artist AS audio_artist,
  at.storage_key AS audio_storage_key, at.cover_key AS audio_cover_key,
  at.duration_ms AS audio_duration_ms
`;

const BEE_JOINS = `
  JOIN public.tb_profile p ON p.id_profile = s.id_profile
  JOIN public.tb_user u ON u.id_user = p.id_user
  LEFT JOIN public.tb_category c ON c.id_category = p.id_category
  LEFT JOIN public.tb_machine m ON m.id_machine = COALESCE(c.id_machine, p.id_machine)
  LEFT JOIN public.tb_audio_track at
    ON at.id_audio_track = s.audio_track_id AND at.is_active = TRUE
  LEFT JOIN public.tb_area   ar ON ar.id_area   = s.reach_area_id
  LEFT JOIN public.tb_region rg ON rg.id_region = s.reach_region_id
`;

// O viewer (quando presente) é SEMPRE o 1º parâmetro — o scopeClause de
// listCandidates referencia $1 de propósito.
function viewerColumns(params, viewer_id_user) {
  if (!viewer_id_user) {
    return `FALSE AS viewer_has_liked, FALSE AS viewer_has_bookmarked,
            FALSE AS viewer_has_disliked, FALSE AS viewer_is_owner`;
  }
  params.push(viewer_id_user);
  const idx = params.length;
  return `
    EXISTS (SELECT 1 FROM public.tb_story_like sl
             WHERE sl.id_story = s.id_story AND sl.id_user = $${idx}) AS viewer_has_liked,
    EXISTS (SELECT 1 FROM public.tb_story_bookmark sb
             WHERE sb.id_story = s.id_story AND sb.id_user = $${idx}) AS viewer_has_bookmarked,
    EXISTS (SELECT 1 FROM public.tb_story_dislike sd
             WHERE sd.id_story = s.id_story AND sd.id_user = $${idx}) AS viewer_has_disliked,
    (s.id_user = $${idx}) AS viewer_is_owner
  `;
}

class BeeFeedStorage {
  // Candidatos da timeline. order 'top' = por score (pool top do mix);
  // order 'new' = por data. scope 'following' filtra por tb_user_follow do
  // viewer (+ os próprios bees do viewer).
  // viewer_place = lugar do leitor (ReachStorage.viewerPlace): a faixa de
  // alcance (mig 328) vem antes da régua de sempre. No 'following' o leitor já
  // escolheu quem ver — o alcance não se mete (faixa 0 para todos).
  static async listCandidates(conn, { viewer_id_user, scope, order, limit, viewer_place }) {
    const params = [];
    const viewerCols = viewerColumns(params, viewer_id_user);
    const b0 = params.length;
    params.push(...reachBandParams(viewer_place, { off: scope === "following" }));
    const bandSql = reachBandSql("s", { city: b0 + 1, area: b0 + 2, region: b0 + 3, uf: b0 + 4, mode: b0 + 5 });
    let scopeClause = "";
    if (scope === "following" && viewer_id_user) {
      scopeClause = `AND (
        s.id_profile IN (
          SELECT target_profile_id FROM public.tb_user_follow
           WHERE follower_user_id = $1 AND deleted_at IS NULL
        )
        OR s.id_user = $1
      )`;
    }
    params.push(limit);
    const orderClause = order === "new"
      ? `ORDER BY reach_band, s.created_at DESC`
      : `ORDER BY reach_band, s.engagement_score DESC, s.created_at DESC`;
    const { rows } = await conn.query(
      `SELECT ${BEE_SELECT}, ${viewerCols}, ${bandSql} AS reach_band
         FROM public.tb_story s
         ${BEE_JOINS}
        WHERE s.kind = 'bee'
          AND ${BEE_ALIVE_SQL}
          AND p.deleted_at IS NULL AND p.is_active = TRUE
          AND ${notInExclusiveCommunitySql("s.id_community")}
          ${scopeClause}
        ${orderClause}
        LIMIT $${params.length}`,
      params
    );
    return rows;
  }

  static async getById(conn, { id_story, viewer_id_user }) {
    const params = [];
    const viewerCols = viewerColumns(params, viewer_id_user);
    params.push(id_story);
    const { rows } = await conn.query(
      `SELECT ${BEE_SELECT}, ${viewerCols}
         FROM public.tb_story s
         ${BEE_JOINS}
        WHERE s.id_story = $${params.length}
          AND s.kind = 'bee'
          AND ${BEE_ALIVE_SQL}
        LIMIT 1`,
      params
    );
    return rows[0] || null;
  }

  // Salvos: bookmarks do viewer cujo bee ainda está vivo (expirado some).
  static async listBookmarked(conn, { viewer_id_user, limit = 60 }) {
    const params = [];
    const viewerCols = viewerColumns(params, viewer_id_user);
    params.push(limit);
    const { rows } = await conn.query(
      `SELECT ${BEE_SELECT}, ${viewerCols}, sb.created_at AS bookmarked_at
         FROM public.tb_story_bookmark sb
         JOIN public.tb_story s ON s.id_story = sb.id_story
         ${BEE_JOINS}
        WHERE sb.id_user = $1
          AND s.kind = 'bee'
          AND ${BEE_ALIVE_SQL}
          AND p.deleted_at IS NULL AND p.is_active = TRUE
        ORDER BY sb.created_at DESC
        LIMIT $${params.length}`,
      params
    );
    return rows;
  }
}

module.exports = BeeFeedStorage;
