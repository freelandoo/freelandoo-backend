const { normalizeFeedKind, feedKindMatchSql } = require("../utils/feedKind");
const { verifiedUserSql } = require("../utils/verifiedBadge");
const { reachBandSql, reachBandParams } = require("../utils/feedReach");

// Faixa de alcance do post para ESTE leitor (mig 328): $11 cidade, $12 área,
// $13 região, $14 UF do leitor, $15 'reach' | 'off'. 0 = o alcance do post
// cobre o leitor; 1..4 = de fora, do mais perto ao mais longe.
const BAND_SQL = reachBandSql("ppi", { city: 11, area: 12, region: 13, uf: 14, mode: 15 });

// Elegibilidade do feed global (vale para os dois pools). Usa os aliases do
// CTE de candidatos: ppi, pro, tu, ca, m, cfp.
const ELIGIBILITY_SQL = `
          ppi.status   = 'published'
        AND ppi.is_active = TRUE
        AND ppi.is_banned = FALSE
        -- Post exclusivo de comunidade privada não entra no feed/bees global.
        AND ppi.id_exclusive_community IS NULL
        AND tu.ativo      = TRUE
        AND pro.is_active = TRUE
        AND (pro.is_visible = TRUE OR pro.is_user_account = TRUE)
        AND pro.feed_visible = TRUE
        AND pro.deleted_at IS NULL
        AND (m.is_active IS NULL OR m.is_active = TRUE)

        -- Feed é visual: só entram posts com pelo menos 1 mídia ativa.
        -- Isentos: publicações de curso (course_feed_publications) e RECADOS
        -- (mig 209), que são só-texto por definição.
        -- Este gate é também o que segura item órfão de upload que falhou no
        -- meio — por isso a isenção é pelo kind explícito, nunca por "não tem
        -- mídia": relaxar para qualquer item sem mídia encheria o feed de post
        -- vazio de upload interrompido.
        AND (
          ppi.feed_kind = 'recado'
          OR EXISTS (
            SELECT 1 FROM tb_profile_portfolio_media ppm2
            WHERE ppm2.id_portfolio_item = ppi.id_portfolio_item
              AND ppm2.is_active = TRUE
          )
          OR cfp.portfolio_item_id IS NOT NULL
        )

        -- Paywall de publicação: a conta publica de graça, perfil ADICIONAL
        -- precisa de assinatura ativa. A régua é a de utils/profilePaywall, e
        -- quem RECUSA é a porta de publicar (PortfolioService/StoryService) —
        -- este SELECT é a SEGUNDA linha, não a primeira. Enquanto ele foi a
        -- única, o post do perfil sem assinatura era aceito, aparecia na
        -- comunidade e no perfil, e sumia do /feed sem uma palavra ao autor.
        -- Fica de pé por dois motivos: os posts que já entraram sob a regra
        -- antiga continuam fora do feed, e porta de publicação nova que esqueça
        -- de chamar o util não vaza conteúdo pago para cá.
        AND (
          pro.is_user_account = TRUE
          OR
          (pro.is_clan = FALSE AND EXISTS (
            SELECT 1 FROM tb_profile_subscription psub
            WHERE psub.id_profile = pro.id_profile
              AND psub.status = 'active'
          ))
          OR
          (pro.is_clan = TRUE AND EXISTS (
            SELECT 1
              FROM tb_clan_member cm
              JOIN tb_profile_subscription psub2
                ON psub2.id_profile = cm.id_member_profile
             WHERE cm.id_clan_profile = pro.id_profile
               AND cm.role = 'owner'
               AND psub2.status = 'active'
          ))
        )

        AND ($1::int  IS NULL OR COALESCE(ca.id_machine, pro.id_machine) = $1)
        AND ($2::int  IS NULL OR ca.id_category = $2)
        AND ($3::text IS NULL OR pro.estado = $3)
        AND ($4::int IS NULL OR pro.id_region = $4)
        AND ($5::uuid[] IS NULL OR NOT (ppi.id_portfolio_item = ANY($5::uuid[])))
        AND ($8::int IS NULL OR pro.xp_level >= $8)
        AND ${feedKindMatchSql("ppi.feed_kind", "$9")}
        AND ($10::text IS NULL OR pro.country = $10)
`;

// Constrói a query base de candidatos elegíveis para o feed.
// `mode === "new"` adiciona o filtro de novidade/sub-exposição e ordena por
// publicação descendente; `mode === "top"` ordena por engagement_score.
// A elegibilidade NÃO espelha mais a vitrine (SearchStorage): ela largou o
// gate de pagamento em 2026-07-19 (`7b9a497`) e o feed manteve o dele de
// propósito — perfil aparece na vitrine sem pagar, mas publicar no feed
// global com perfil ADICIONAL exige assinatura (ver utils/profilePaywall).
function buildCandidateQuery(mode) {
  // "ids" (Feed Interativo, mig 456): os posts pedidos pelo id ($16), com a
  // MESMA elegibilidade do feed global — post de comunidade privada, banido,
  // de conta inativa ou de perfil pago sem assinatura não sai por aqui.
  const newClause =
    mode === "new"
      ? `AND (
            ppi.published_at > NOW() - INTERVAL '72 hours'
            OR ppi.impressions_count < 200
          )`
      : mode === "ids"
        ? `AND ppi.id_portfolio_item = ANY($16::uuid[])`
        : "";

  // Primeiro a faixa de alcance, depois a régua de sempre. A ordenação (e o
  // LIMIT) acontece no CTE só com colunas baratas — os LATERAL pesados de
  // mídia/links/comunidade rodam só para as linhas que passaram.
  const inner =
    mode === "new"
      ? `ORDER BY reach_band, ppi.published_at DESC, ppi.id_portfolio_item DESC`
      : `ORDER BY reach_band, ppi.engagement_score DESC, ppi.published_at DESC, ppi.id_portfolio_item DESC`;
  const outer =
    mode === "new"
      ? `ORDER BY cand.reach_band, ppi.published_at DESC, ppi.id_portfolio_item DESC`
      : `ORDER BY cand.reach_band, ppi.engagement_score DESC, ppi.published_at DESC, ppi.id_portfolio_item DESC`;

  return `
    WITH cand AS (
      SELECT ppi.id_portfolio_item AS cid, ${BAND_SQL} AS reach_band
        FROM tb_profile_portfolio_item ppi
        JOIN tb_profile pro       ON pro.id_profile  = ppi.id_profile
        JOIN tb_user    tu        ON tu.id_user      = pro.id_user
        LEFT JOIN tb_category ca  ON ca.id_category  = pro.id_category
        LEFT JOIN tb_machine  m   ON m.id_machine    = COALESCE(ca.id_machine, pro.id_machine)
        LEFT JOIN course_feed_publications cfp
          ON cfp.portfolio_item_id = ppi.id_portfolio_item
       WHERE ${ELIGIBILITY_SQL}
         ${newClause}
       ${inner}
       LIMIT $6
    )
    SELECT
      cand.reach_band,
      ppi.id_portfolio_item                                AS post_id,
      -- Paths (mig 458): história publicada presa a este post.
      (SELECT ps.id_story FROM tb_path_story ps
        WHERE ps.id_portfolio_item = ppi.id_portfolio_item AND ps.status = 'published'
        LIMIT 1)                                           AS path_story_id,
      ppi.title,
      ppi.description,
      ppi.project_url,
      CASE
        WHEN cfp.course_id IS NOT NULL THEN 'course'
        ELSE 'portfolio'
      END                                                  AS source_type,
      cfp.course_id                                       AS source_course_id,
      ppi.published_at,
      ppi.likes_count,
      ppi.shares_count,
      ppi.impressions_count,
      ppi.profile_clicks_count,
      ppi.whatsapp_clicks_count,
      ppi.social_clicks_count,
      ppi.comments_count,
      ppi.engagement_score,
      ppi.feed_kind,

      -- Alcance (mig 328). O degrau e o lugar só vão ao card do DONO (shapeRow).
      ppi.reach_level,
      ppi.reach_city_name,
      ar.name                                              AS reach_area_name,
      rg.name                                              AS reach_region_name,
      ppi.reach_uf,
      ($7::uuid IS NOT NULL AND tu.id_user = $7::uuid)     AS viewer_is_owner,

      ppi.audio_track_id,
      ppi.audio_start_ms,
      ppi.audio_clip_ms,
      aud.title       AS audio_title,
      aud.artist      AS audio_artist,
      aud.storage_key AS audio_storage_key,
      aud.cover_key   AS audio_cover_key,
      aud.duration_ms AS audio_duration_ms,

      pro.id_profile,
      pro.display_name,
      pro.avatar_url,
      pro.estado,
      pro.municipio,
      pro.is_clan,
      pro.sub_profile_slug,
      pro.xp_level,

      tu.username,
      -- Selo verificado do dono do perfil (mig 268): pagou ou é admin.
      ${verifiedUserSql("tu.id_user")} AS is_verified,

      COALESCE(ca.id_machine, pro.id_machine)              AS id_machine,
      m.slug                                               AS machine_slug,
      m.name                                               AS machine_name,
      m.color_from, m.color_to, m.color_glow,
      m.color_ring, m.color_accent, m.color_text,

      ca.id_category,
      ca.desc_category                                     AS profession_name,
      ca.profession_slug,

      COALESCE(media.media_json,  '[]'::jsonb)             AS media,
      COALESCE(social.links_json, '[]'::jsonb)             AS social_links,
      wa.phone_number_normalized                           AS whatsapp_phone,

      CASE
        WHEN $7::uuid IS NOT NULL AND EXISTS (
          SELECT 1 FROM portfolio_likes pl
          WHERE pl.id_portfolio_item = ppi.id_portfolio_item
            AND pl.id_user = $7::uuid
        ) THEN TRUE ELSE FALSE
      END                                                  AS viewer_has_liked,

      CASE
        WHEN $7::uuid IS NOT NULL AND EXISTS (
          SELECT 1 FROM user_bookmark_item ubi
          WHERE ubi.id_portfolio_item = ppi.id_portfolio_item
            AND ubi.id_user = $7::uuid
        ) THEN TRUE ELSE FALSE
      END                                                  AS viewer_has_bookmarked,

      CASE
        WHEN $7::uuid IS NOT NULL AND EXISTS (
          SELECT 1 FROM tb_portfolio_dislike pd
          WHERE pd.id_portfolio_item = ppi.id_portfolio_item
            AND pd.id_user = $7::uuid
        ) THEN TRUE ELSE FALSE
      END                                                  AS viewer_has_disliked,

      comm.community_id,
      comm.community_name,
      comm.community_avatar,

      acad.academy_id,
      acad.academy_name,
      acad.academy_slug,
      acad.academy_avatar,

      -- Post publicado pela página da vaquinha (mig 272): o card mostra no
      -- header o botão que leva até ela.
      vaq.vaquinha_slug,
      vaq.vaquinha_title

    FROM cand
    JOIN tb_profile_portfolio_item ppi ON ppi.id_portfolio_item = cand.cid
    JOIN tb_profile pro       ON pro.id_profile  = ppi.id_profile
    JOIN tb_user    tu        ON tu.id_user      = pro.id_user
    LEFT JOIN tb_category ca  ON ca.id_category  = pro.id_category
    LEFT JOIN tb_machine  m   ON m.id_machine    = COALESCE(ca.id_machine, pro.id_machine)
    LEFT JOIN course_feed_publications cfp
      ON cfp.portfolio_item_id = ppi.id_portfolio_item
    LEFT JOIN tb_audio_track aud
      ON aud.id_audio_track = ppi.audio_track_id
     AND aud.is_active = TRUE
    LEFT JOIN tb_area   ar ON ar.id_area   = ppi.reach_area_id
    LEFT JOIN tb_region rg ON rg.id_region = ppi.reach_region_id

    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
        jsonb_build_object(
          'url',           ppm.media_url,
          'type',          ppm.media_type,
          'thumbnail_url', ppm.thumbnail_url,
          -- width/height: o card desenha a moldura na orientacao real da midia
          -- (4:5, 1:1 ou 16:9). Sem eles o feed volta a assumir 4:5 pra tudo.
          'width',         ppm.width,
          'height',        ppm.height
        )
        ORDER BY ppm.sort_order, ppm.created_at
      ) AS media_json
      FROM tb_profile_portfolio_media ppm
      WHERE ppm.id_portfolio_item = ppi.id_portfolio_item
        AND ppm.is_active = TRUE
    ) media ON TRUE

    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
        jsonb_build_object(
          'social_id', psm.id_profile_social_media,
          'type',      soty.desc_social_media_type,
          'url',       psm.url
        )
        ORDER BY psm.id_profile_social_media
      ) AS links_json
      FROM tb_profile_social_media psm
      JOIN tb_social_media_type soty
        ON soty.id_social_media_type = psm.id_social_media_type
      WHERE psm.id_profile = pro.id_profile
        AND psm.is_active = TRUE
        AND soty.desc_social_media_type <> 'WhatsApp'
    ) social ON TRUE

    LEFT JOIN LATERAL (
      SELECT psm.phone_number_normalized
      FROM tb_profile_social_media psm
      JOIN tb_social_media_type soty
        ON soty.id_social_media_type = psm.id_social_media_type
      WHERE psm.id_profile = pro.id_profile
        AND psm.is_active = TRUE
        AND soty.desc_social_media_type = 'WhatsApp'
        AND psm.phone_number_normalized IS NOT NULL
      LIMIT 1
    ) wa ON TRUE

    LEFT JOIN LATERAL (
      SELECT cp.id_profile     AS community_id,
             cp.display_name   AS community_name,
             cp.avatar_url     AS community_avatar
      FROM tb_community_feed_item cfi
      JOIN tb_profile cp
        ON cp.id_profile = cfi.id_community_profile
       AND cp.is_community = TRUE
       AND cp.deleted_at IS NULL
      WHERE cfi.id_portfolio_item = ppi.id_portfolio_item
      ORDER BY cfi.created_at DESC
      LIMIT 1
    ) comm ON TRUE

    LEFT JOIN LATERAL (
      SELECT a.id_academy   AS academy_id,
             a.nome         AS academy_name,
             a.slug         AS academy_slug,
             a.avatar_url   AS academy_avatar
      FROM tb_academy_feed_item afi
      JOIN tb_academy a
        ON a.id_academy = afi.id_academy
       AND a.is_active = TRUE
      WHERE afi.id_portfolio_item = ppi.id_portfolio_item
      ORDER BY afi.created_at DESC
      LIMIT 1
    ) acad ON TRUE

    LEFT JOIN LATERAL (
      SELECT v.slug  AS vaquinha_slug,
             v.title AS vaquinha_title
      FROM tb_vaquinha_post vp
      JOIN tb_vaquinha v ON v.id_vaquinha = vp.id_vaquinha
      WHERE vp.id_portfolio_item = ppi.id_portfolio_item
        AND vp.deleted_at IS NULL
      LIMIT 1
    ) vaq ON TRUE

    ${outer}
  `;
}

const TOP_QUERY = buildCandidateQuery("top");
const NEW_QUERY = buildCandidateQuery("new");
const IDS_QUERY = buildCandidateQuery("ids");

function buildParams({
  id_machine,
  id_category,
  estado,
  id_region,
  exclude_ids,
  viewer_id_user,
  level_min,
  feed_kind,
  country,
  limit,
  viewer_place,
  reach_off,
}) {
  // Filtro manual de região/estado do leitor ignora o alcance (como antes).
  const off = !!reach_off || !!estado || Number.isFinite(id_region);
  return [
    Number.isFinite(id_machine) ? id_machine : null,                 // $1
    Number.isFinite(id_category) ? id_category : null,                // $2
    estado || null,                                                   // $3
    Number.isFinite(id_region) ? id_region : null,                    // $4 (região)
    Array.isArray(exclude_ids) && exclude_ids.length ? exclude_ids : null, // $5
    limit,                                                            // $6
    viewer_id_user || null,                                           // $7
    Number.isFinite(level_min) ? level_min : null,                    // $8
    normalizeFeedKind(feed_kind),                                     // $9 (null = todos)
    country || null,                                                  // $10
    ...reachBandParams(viewer_place, { off }),                        // $11–$15
  ];
}

module.exports = {
  /**
   * Top candidatos por engagement_score (com toda a elegibilidade da vitrine).
   * Slice 6 — usado pelo serviço para montar o pool ranqueado.
   */
  async listTopCandidates(db, params) {
    const r = await db.query(TOP_QUERY, buildParams(params));
    return r.rows;
  },

  /**
   * Candidatos "novos / sub-expostos": published_at < 72h OU impressions_count < 200.
   */
  async listNewCandidates(db, params) {
    const r = await db.query(NEW_QUERY, buildParams(params));
    return r.rows;
  },

  /**
   * Posts pelo id com a régua do feed global, no shape de candidato (o
   * service passa por shapeRow). Ordem = a de `ids`. Fora da régua = some.
   */
  async listEligibleByIds(db, { ids, viewer_id_user = null }) {
    const list = [...new Set((ids || []).filter(Boolean))].slice(0, 60);
    if (list.length === 0) return [];
    const params = buildParams({ viewer_id_user, limit: list.length, reach_off: true });
    const r = await db.query(IDS_QUERY, [...params, list]);
    const byId = new Map(r.rows.map((row) => [row.post_id, row]));
    return list.map((id) => byId.get(id)).filter(Boolean);
  },
};
