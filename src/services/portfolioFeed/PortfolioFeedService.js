const PortfolioFeedStorage = require("../../storages/PortfolioFeedStorage");
const { normalizeFeedKind } = require("../../utils/feedKind");
const { assertMinorPermission } = require("../../utils/supervision");
const { createLogger, runWithLogs } = require("../../utils/logger");
const { slugify, buildProfileUrl } = require("../../utils/slug");
const { publicUrl: audioPublicUrl } = require("../../integrations/r2/uploadAudioTrack");
// Algoritmo do feed (60/25/15, boost de novidade, penalidade, PRNG com seed):
// extraído pra utils/feedMix.js e COMPARTILHADO com a timeline de bees
// (BeeFeedService). Ajustes de peso/boost valem pros dois consumidores.
const {
  generateSeed,
  parseCursor,
  hashSeed,
  makeRng,
  buildPools,
  interleave,
  dedupeRows,
  computeRankInfo,
  orderByReachBands,
} = require("../../utils/feedMix");
// Posts em alta hoje (líder do dia + quem está a até 10% dele) — acendem o anel
// no avatar daquele card (ver FeedHeatStorage). Cache em processo, sem polling.
const { getHotPostTiers } = require("./feedHeat");
// Alcance regional (mig 328): lugar do leitor + selo do dono.
const ReachStorage = require("../../storages/ReachStorage");
const { reachLabel } = require("../../utils/feedReach");

const log = createLogger("PortfolioFeedService");

const MAX_LIMIT = 24;
const DEFAULT_LIMIT = 12;
const WHATSAPP_BASE = "https://wa.me/";

// Pool sizing — limites de quantos candidatos puxamos do banco antes de mixar.
// Mantém custo previsível mesmo quando a base cresce.
const TOP_POOL_FETCH = 300;
const NEW_POOL_FETCH = 200;

// ──────────────────────────────────────────────────────────────────────────
// Shape do post para a API pública.
// ──────────────────────────────────────────────────────────────────────────
function shapeRow(row) {
  const machine = row.id_machine
    ? {
        id: row.id_machine,
        slug: row.machine_slug,
        name: row.machine_name,
        color_from: row.color_from,
        color_to: row.color_to,
        color_glow: row.color_glow,
        color_ring: row.color_ring,
        color_accent: row.color_accent,
        color_text: row.color_text,
      }
    : null;

  const profession = row.id_category
    ? {
        id: row.id_category,
        name: row.profession_name,
        slug: row.profession_slug,
      }
    : null;

  const profession_slug =
    row.profession_slug || (row.is_clan ? "clan" : null);
  const handle = row.username || "";
  const public_profile_url =
    profession_slug && handle
      ? buildProfileUrl({
          profession_slug,
          municipio: row.municipio,
          handle,
          sub_profile_slug: row.sub_profile_slug,
        })
      : null;

  const whatsapp_url = row.whatsapp_phone
    ? `${WHATSAPP_BASE}${row.whatsapp_phone}`
    : null;

  return {
    post_id: row.post_id,
    profile_id: row.id_profile,
    profile_name: row.display_name,
    avatar_url: row.avatar_url,
    username: row.username,
    is_verified: !!row.is_verified,
    is_clan: row.is_clan,
    sub_profile_slug: row.sub_profile_slug,
    machine,
    profession,
    city: row.municipio,
    state: row.estado,
    title: row.title,
    caption: row.description,
    project_url: row.project_url || null,
    source_type: row.source_type || "portfolio",
    source_course_id: row.source_course_id || null,
    media: row.media || [],
    // Música anexada (metadado, mig 108) — player toca; nada é queimado.
    audio: row.audio_track_id
      ? {
          id_audio_track: row.audio_track_id,
          start_ms: row.audio_start_ms || 0,
          clip_ms: row.audio_clip_ms || null,
          title: row.audio_title || null,
          artist: row.audio_artist || null,
          audio_url: row.audio_storage_key ? audioPublicUrl(row.audio_storage_key) : null,
          cover_url: row.audio_cover_key ? audioPublicUrl(row.audio_cover_key) : null,
          duration_ms: row.audio_duration_ms || 0,
        }
      : null,
    likes_count: row.likes_count,
    shares_count: row.shares_count,
    impressions_count: row.impressions_count,
    profile_clicks_count: row.profile_clicks_count,
    whatsapp_clicks_count: row.whatsapp_clicks_count,
    social_clicks_count: row.social_clicks_count,
    comments_count: row.comments_count ?? 0,
    engagement_score: Number(row.engagement_score) || 0,
    // Engajamento do dia: 'leader' (maior do dia) ou 'rising' (até 10% abaixo
    // dele) acendem o anel no avatar deste card. Só o feed marca; comunidade e
    // academia reusam o shape e saem sempre nulas.
    hot_tier: row.hot_tier === "leader" || row.hot_tier === "rising" ? row.hot_tier : null,
    is_hot: row.hot_tier === "leader" || row.hot_tier === "rising",
    published_at: row.published_at,
    feed_kind: normalizeFeedKind(row.feed_kind, "feed"),
    viewer_has_liked: !!row.viewer_has_liked,
    viewer_has_bookmarked: !!row.viewer_has_bookmarked,
    viewer_has_disliked: !!row.viewer_has_disliked,
    // Patamar do alcance (0 cidade … 4 Brasil) = a COR do post para todos (regra
    // do Alex 2026-11-08, substitui "o degrau dos outros não sai"). Pontos e
    // "não gostei" continuam sem sair.
    reach_tier: Math.min(4, Math.max(0, Number(row.reach_level) || 0)),
    // Até onde o post chegou, com o nome do lugar — SÓ para o dono.
    my_reach: row.viewer_is_owner && row.reach_level != null ? reachLabel(row) : null,
    public_profile_url,
    whatsapp_url,
    social_links: row.social_links || [],
    // Comunidade à qual o post está ligado (mig 160) — alimenta o botão
    // "Acessar comunidade" no header do card do /feed. Null se não pertence.
    community: row.community_id
      ? {
          id_profile: row.community_id,
          display_name: row.community_name || null,
          avatar_url: row.community_avatar || null,
        }
      : null,
    // Academia à qual o post está ligado (mig 181) — alimenta o chip "Acessar
    // academia" no header do card do /feed. Null se não pertence.
    academy: row.academy_id
      ? {
          id_academy: row.academy_id,
          slug: row.academy_slug || null,
          nome: row.academy_name || null,
          avatar_url: row.academy_avatar || null,
        }
      : null,
    // Vaquinha de onde o post saiu (mig 272) — alimenta o botão "Ver vaquinha"
    // no header do card. Null se o post não nasceu numa vaquinha.
    // Freelandoo Ads: só o feed preenche (pickForViewer); aqui sai sempre nulo.
    sponsored: null,
    // Paths (mig 458): este post abre uma história com caminhos.
    path_story_id: row.path_story_id || null,
    vaquinha: row.vaquinha_slug
      ? { slug: row.vaquinha_slug, title: row.vaquinha_title || null }
      : null,
  };
}

class PortfolioFeedService {
  static async getFeed({ db, filters, pagination, viewer }) {
    return runWithLogs(
      log,
      "getFeed",
      () => ({
        ...filters,
        cursor: pagination?.cursor || null,
        limit: pagination?.limit,
        viewer: viewer?.id_user ? "auth" : "anon",
      }),
      async () => {
        // Supervisão: bloqueia visualização do feed/bees para menor sem toggle.
        if (viewer?.id_user) {
          const wantsBees = filters?.feed_kind === "bees";
          const permKey = wantsBees ? "can_use_bees" : "can_view_feed";
          const minorBlock = await assertMinorPermission(viewer.id_user, permKey);
          if (minorBlock) return minorBlock;
        }

        const requestedLimit = Number.isFinite(pagination?.limit)
          ? pagination.limit
          : DEFAULT_LIMIT;
        const limit = Math.min(Math.max(requestedLimit, 1), MAX_LIMIT);

        const parsed = parseCursor(pagination?.cursor);
        const seed = parsed.seed || generateSeed();
        const startIndex = parsed.seed ? parsed.index : 0;

        const params = {
          id_machine: filters?.id_machine,
          id_category: filters?.id_category,
          estado: filters?.estado,
          id_region: filters?.id_region,
          level_min: filters?.level_min,
          exclude_ids: filters?.exclude_ids,
          // null = misto (feed + bees + recado). 'feed' traz post E recado
          // (texto é post, ver utils/feedKind); 'bees' e 'recado' filtram um só.
          feed_kind: normalizeFeedKind(filters?.feed_kind),
          country: filters?.country || null,
          viewer_id_user: viewer?.id_user || null,
          // Anônimo / sem lugar: só os nacionais cobrem; o resto vem depois.
          viewer_place: viewer?.id_user ? await ReachStorage.viewerPlace(db, viewer.id_user) : null,
        };

        const [topRows, newRows, hotTiers] = await Promise.all([
          PortfolioFeedStorage.listTopCandidates(db, {
            ...params,
            limit: TOP_POOL_FETCH,
          }),
          PortfolioFeedStorage.listNewCandidates(db, {
            ...params,
            limit: NEW_POOL_FETCH,
          }),
          getHotPostTiers(db),
        ]);

        const candidates = dedupeRows([...topRows, ...newRows]);
        const rng = makeRng(seed);
        // Faixa por faixa (alcance cobre o leitor → mesma área → região →
        // estado → resto), cada uma com o mix 60/25/15 e a mesma semente.
        const ordered = orderByReachBands(candidates, rng);

        const slice = ordered.slice(startIndex, startIndex + limit);
        let nextSeed = seed;
        let nextIndex = startIndex + slice.length;
        // FEED INFINITO (regra do Alex): acabou a volta, começa outra com semente
        // nova — mesma regra (faixas de alcance + mix 60/25/15), outra ordem. A
        // página curta do fim é completada pelo começo da volta nova, sem repetir
        // post dentro da mesma página.
        if (ordered.length > 0 && nextIndex >= ordered.length) {
          nextSeed = generateSeed();
          nextIndex = 0;
          if (slice.length < limit) {
            const seen = new Set(slice.map((r) => r.post_id));
            const again = orderByReachBands(candidates, makeRng(nextSeed));
            while (slice.length < limit && nextIndex < again.length) {
              const row = again[nextIndex++];
              if (!seen.has(row.post_id)) {
                seen.add(row.post_id);
                slice.push(row);
              }
            }
            if (nextIndex >= again.length) {
              nextSeed = generateSeed();
              nextIndex = 0;
            }
          }
        }
        // Post do link compartilhado: abre a 1ª página (sem cursor), com a
        // MESMA régua do feed global — post de comunidade privada, banido ou
        // de perfil sem assinatura não vem (o front cai na página do post).
        // Sai do resto da página para não aparecer duas vezes seguidas.
        if (filters?.pin_id && !parsed.seed) {
          const [pinRow] = await PortfolioFeedStorage.listEligibleByIds(db, {
            ids: [filters.pin_id],
            viewer_id_user: viewer?.id_user || null,
          });
          if (pinRow) {
            const at = slice.findIndex((r) => r.post_id === pinRow.post_id);
            if (at >= 0) slice.splice(at, 1);
            slice.unshift(pinRow);
          }
        }
        // Cópia rasa: as linhas do pool são compartilhadas entre requisições
        // dentro do mix, então marcar direto vazaria estado entre chamadas.
        const items = slice.map((row) =>
          shapeRow({ ...row, hot_tier: hotTiers.get(row.post_id) || null })
        );
        // Freelandoo Ads (mig 461): impulsionados da área do leitor, 1 a cada
        // `slot_every` posts (no feed misto/feed; bees não). Falha = feed sem anúncio.
        if (viewer?.id_user && (!params.feed_kind || params.feed_kind === "feed") && items.length) {
          const AdsService = require("../AdsService");
          const every = await AdsService.slotEvery().catch(() => 6);
          const ads = await AdsService.pickForViewer({
            viewer_id: viewer.id_user,
            place: params.viewer_place,
            excludeIds: items.map((x) => x.post_id),
            count: Math.max(1, Math.floor(items.length / every)),
          });
          ads.forEach((ad, i) => {
            const at = Math.min(items.length, (i + 1) * every - 1 + i);
            items.splice(at, 0, ad);
          });
        }
        const has_more = ordered.length > 0;
        const next_cursor = has_more ? `${nextSeed}:${nextIndex}` : null;

        return { items, next_cursor, has_more };
      }
    );
  }
}

module.exports = PortfolioFeedService;
module.exports.slugify = slugify;
// Reutilizado pelo feed da comunidade (CommunityStorage/Service) para produzir
// o MESMO shape FeedPost que o card do /feed consome.
module.exports.shapeRow = shapeRow;
module.exports._internal = {
  parseCursor,
  generateSeed,
  hashSeed,
  makeRng,
  buildPools,
  interleave,
  computeRankInfo,
};
