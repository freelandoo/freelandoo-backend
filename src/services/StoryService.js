const pool = require("../databases");
const StoryStorage = require("../storages/StoryStorage");
const CommunityStorage = require("../storages/CommunityStorage");
const CondoStorage = require("../storages/CondoStorage");
const AudioTrackStorage = require("../storages/AudioTrackStorage");
const uploadStoryVideoToR2 = require("../integrations/r2/uploadStoryVideo");
const presignStory = require("../integrations/r2/presignStoryUpload");
const { publicUrl: audioPublicUrl } = require("../integrations/r2/uploadAudioTrack");
const ChatModerationService = require("./ChatModerationService");
const ConversationService = require("./ConversationService");
const { processPortfolioMedia, splitVideoIntoChunks, composeVideoFromFile } = require("../utils/mediaJobs");
const { ensureFileBuffer } = require("../utils/mediaProcessing");
const { parseComposeParams } = require("../utils/composeParams");
const { withComposeAudio, normalizeAudioClipMs } = require("../utils/audioClip");
const { assertProfileCanPublish } = require("../utils/profilePaywall");
const { assertMinorPermission } = require("../utils/supervision");
const { createLogger, runWithLogs } = require("../utils/logger");
// Bee do mural de comunidade exclusiva: ver/reagir só quem é de dentro (A1 lote 2).
const { canViewBee } = require("./communityInsideAccess");

const log = createLogger("StoryService");

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Bees v2 (mig 183): todo story novo é 'bee'. Os kinds 'trampo'/'rest' viraram
// legado — linhas antigas expiram sozinhas; criação nova sempre força 'bee'.

// Câmera (presigned/GPU-local): limites do arquivo final gerado no browser.
const MAX_VIDEO_BYTES = 80 * 1024 * 1024; // 80MB (espelha uploadStoryVideo legado)
const MAX_POSTER_BYTES = 3 * 1024 * 1024; // 3MB
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB — story de foto (WebP gerado no browser)
const VIDEO_CONTENT_TYPE = "video/mp4"; // SEMPRE MP4/H.264 (WebM não toca no iOS)
const IMAGE_CONTENT_TYPE = "image/webp"; // story de foto: WebP queimado no cliente
const POSTER_CONTENT_TYPE = "image/webp";
const DEFAULT_IMAGE_DURATION = 7; // segundos que a foto fica na tela
const FILTER_META_MAX_CHARS = 4000;

// Sanitiza o filterMeta vindo do cliente: aceita só objeto plano pequeno
// (preset/ajustes numéricos). Nunca contém dado facial — é só a "receita" visual.
function normalizeFilterMeta(value) {
  if (value === null || value === undefined) return null;
  let obj = value;
  if (typeof value === "string") {
    try {
      obj = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof obj !== "object" || Array.isArray(obj)) return null;
  let serialized;
  try {
    serialized = JSON.stringify(obj);
  } catch {
    return null;
  }
  if (!serialized || serialized.length > FILTER_META_MAX_CHARS) return null;
  return obj;
}

// body.kind é IGNORADO (compat com front antigo que ainda manda 'rest'/'trampo'
// até o slice F3 do Bees v2 ir ao ar).
function normalizeKind() {
  return "bee";
}

const MAX_LINKS = 3;
const LINK_STYLES = new Set(["gold", "paper", "ink"]);

function normalizeLocation(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

// Links estilizados: [{label, url, style}] — máx 3; url http(s) absoluta.
// Link inválido → erro explícito (400), não silencioso.
function normalizeLinks(value) {
  if (value === undefined || value === null || value === "") return { links: [] };
  let arr = value;
  if (typeof value === "string") {
    try { arr = JSON.parse(value); } catch { return { error: "links inválido (JSON malformado)" }; }
  }
  if (!Array.isArray(arr)) return { error: "links deve ser uma lista" };
  if (arr.length > MAX_LINKS) return { error: `Máximo ${MAX_LINKS} links por bee` };
  const links = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") return { error: "link inválido" };
    const label = typeof raw.label === "string" ? raw.label.trim().slice(0, 30) : "";
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!label) return { error: "Todo link precisa de um rótulo" };
    if (url.length > 500) return { error: "URL do link longa demais (máx 500)" };
    let parsed;
    try { parsed = new URL(url); } catch { return { error: `URL inválida: ${url.slice(0, 60)}` }; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { error: "Só links http(s) são permitidos" };
    }
    const style = LINK_STYLES.has(raw.style) ? raw.style : "gold";
    links.push({ label, url: parsed.toString(), style });
  }
  return { links };
}

function normalizeDuration(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const intN = Math.round(n);
  if (intN <= 0 || intN > 60) return null;
  return intN;
}

function normalizeOptionalInt(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  if (n <= 0) return null;
  return n;
}

function normalizeAudioStartMs(value) {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  // Cap em 1h — proteção contra valores absurdos.
  return Math.min(Math.round(n), 3_600_000);
}

// Confirma que a faixa escolhida existe e está ativa. Faixa inexistente/inativa
// → ignora silenciosamente (música é opcional; nunca derruba a publicação).
async function resolveAudioTrackId(value) {
  if (typeof value !== "string" || !UUID_RE.test(value)) return null;
  const track = await AudioTrackStorage.getById(pool, value);
  if (!track || track.is_active === false) return null;
  return track.id_audio_track;
}

function normalizeCaption(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 280);
}

function mapStory(row) {
  if (!row) return null;
  return {
    id_story: row.id_story,
    id_profile: row.id_profile,
    id_user: row.id_user,
    kind: row.kind,
    media_type: row.metadata && row.metadata.media_type === "image" ? "image" : "video",
    video_url: row.video_url,
    thumbnail_url: row.thumbnail_url,
    duration_seconds: row.duration_seconds,
    width: row.width,
    height: row.height,
    caption: row.caption,
    location: row.location || null,
    links: Array.isArray(row.links) ? row.links : [],
    likes_count: Number(row.likes_count) || 0,
    comments_count: Number(row.comments_count) || 0,
    created_at: row.created_at,
    expires_at: row.expires_at,
    // Música anexada (metadado) — só presente quando houve JOIN com tb_audio_track.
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
    profile: row.profile_display_name
      ? {
          id_profile: row.id_profile,
          display_name: row.profile_display_name,
          avatar_url: row.profile_avatar_url,
          is_clan: row.profile_is_clan,
          machine_name: row.machine_name,
          machine_slug: row.machine_slug,
        }
      : undefined,
  };
}

function mapFeedEntry(row) {
  return {
    id_profile: row.id_profile,
    is_self: !!row.is_self,
    has_unviewed: !!row.has_unviewed,
    active_count: Number(row.active_count) || 0,
    last_posted_at: row.last_posted_at,
    profile: {
      id_profile: row.id_profile,
      id_user: row.profile_user_id,
      display_name: row.profile_display_name,
      avatar_url: row.profile_avatar_url,
      is_clan: row.profile_is_clan,
      username: row.profile_username,
      sub_profile_slug: row.profile_slug,
    },
    machine: row.machine_slug
      ? {
          name: row.machine_name,
          slug: row.machine_slug,
          color_from: row.machine_color_from,
          color_to: row.machine_color_to,
          color_ring: row.machine_color_ring,
          color_accent: row.machine_color_accent,
        }
      : null,
  };
}

class StoryService {
  /**
   * O bee publicado no mural de uma comunidade pertence a ela (mig 208). Aqui
   * se confere que o autor PODE publicar lá — a mesma régua do post e do curto:
   * no condomínio, MORADOR; nas demais, membro.
   *
   * Devolve `{ error }` quando não pode, `null` quando pode e não há comunidade.
   * Silenciar isso e gravar o bee global seria pior do que recusar: o autor
   * acharia que publicou no prédio.
   */
  static async _assertCanPostInCommunity(id_community, id_user) {
    if (!id_community) return null;
    const r = await pool.query(
      `SELECT id_profile, community_kind
         FROM public.tb_profile
        WHERE id_profile = $1 AND is_community = TRUE AND deleted_at IS NULL
        LIMIT 1`,
      [id_community]
    );
    if (!r.rowCount) return { error: "Comunidade não encontrada", statusCode: 404 };

    const membership = await CommunityStorage.getMembership(pool, id_community, id_user);
    if (r.rows[0].community_kind === "condo") {
      const resident = await CondoStorage.getResidentStatus(pool, id_community, id_user);
      const isAdmin = membership?.role === "leader" || membership?.role === "vice";
      if (!resident.confirmed && !isAdmin) {
        return {
          error: "Confirme seu apartamento para publicar.",
          statusCode: 403,
          needs_claim: true,
        };
      }
      return null;
    }
    if (!membership) {
      return { error: "Entre na comunidade para publicar.", statusCode: 403 };
    }
    return null;
  }

  static async createStory(user, { id_profile }, body, file, parts = {}) {
    return runWithLogs(
      log,
      "createStory",
      () => ({
        id_user: user?.id_user,
        id_profile,
        kind: body?.kind,
        hasFile: !!file,
        hasCompose: !!body?.compose,
      }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        // Supervisão: tb_story é o BEE — respeita o "Usar Bees" do responsável,
        // a mesma chave do bee pelo portfólio (PortfolioService) e do feed de
        // bees (BeeFeedService). Com can_post_feed, o menor sem bees postava
        // bee pela câmera (B1-05).
        const minorBlock = await assertMinorPermission(user.id_user, "can_use_bees");
        if (minorBlock) return minorBlock;
        if (!id_profile || !UUID_RE.test(id_profile)) {
          return { error: "id_profile inválido" };
        }
        if (!file) return { error: "Arquivo não enviado" };

        const kind = normalizeKind();

        const autoSplit = body?.auto_split === true || body?.auto_split === "true" || body?.auto_split === "1";
        // ⚠️ O campo `compose` separa os DOIS regimes desta porta: ausente = o
        // cliente mandou vídeo já codificado por ele (o que sempre foi);
        // presente = mandou o ORIGINAL e quem compõe é o servidor. Codificar
        // vídeo no navegador nunca foi confiável — no iOS dava buraco preto,
        // quadro congelado e erro de `decoderConfig` — e ainda era a primeira
        // de duas codificações.
        const compose = parseComposeParams(body?.compose);
        if (compose?.error) return { error: compose.error };
        const serverCompose = !!compose;
        const duration_seconds = normalizeDuration(body?.duration_seconds);
        // Compondo aqui, a duração é MEDIDA no arquivo: exigi-la do cliente
        // seria cobrar um número que o servidor já vai apurar melhor.
        if (!autoSplit && !serverCompose && !duration_seconds) {
          return {
            error:
              "duration_seconds inválido — informe a duração em segundos (1..60)",
          };
        }

        const width = normalizeOptionalInt(body?.width);
        const height = normalizeOptionalInt(body?.height);
        const caption = normalizeCaption(body?.caption);
        const location = normalizeLocation(body?.location);
        const linksResult = normalizeLinks(body?.links);
        if (linksResult.error) return { error: linksResult.error };
        const links = linksResult.links;
        // Bee do mural de uma comunidade (mig 208). Recusa ANTES de gravar: um
        // bee global salvo em silêncio faria o autor achar que publicou lá.
        const id_community = body?.id_community || null;
        const communityGuard = await this._assertCanPostInCommunity(
          id_community,
          user.id_user
        );
        if (communityGuard) return communityGuard;
        const audioTrackId = await resolveAudioTrackId(body?.audio_track_id);
        const audioStartMs = audioTrackId ? normalizeAudioStartMs(body?.audio_start_ms) : 0;
        const audioClipMs = audioTrackId ? normalizeAudioClipMs(body?.audio_clip_ms) : null;
        // Modera caption + localização + rótulos dos links numa chamada só.
        const moderatedText = [caption, location, ...links.map((l) => l.label)]
          .filter(Boolean)
          .join("\n");
        if (moderatedText) {
          const moderation = await ChatModerationService.moderateMessage({
            id_user: user.id_user,
            room_type: "global",
            original_text: moderatedText,
          });
          if (["block", "mute_temp", "review"].includes(moderation?.action)) {
            return {
              error:
                moderation.user_facing_error ||
                "Conteudo bloqueado por violar as politicas da plataforma.",
              moderation_action: moderation.action,
              moderation_flags: moderation.flags || [],
            };
          }
        }

        // ─── Pré-checagem de permissões (uma vez, fora da tx por chunk) ─────
        const profile = await StoryStorage.getProfileForOwnership(pool, {
          id_profile,
          id_user: user.id_user,
        });
        if (!profile) return { error: "Sem permissão para postar por este perfil" };
        if (!profile.is_active) return { error: "Perfil inativo não pode postar story" };
        // Mesmo paywall do caminho da câmera (ver `_assertCanPost`): esta porta
        // recebe o arquivo por multipart e faz a checagem por conta própria, e
        // sem esta linha ela seria a brecha por onde o perfil sem assinatura
        // continuaria publicando.
        const paywallErr = await assertProfileCanPublish(pool, id_profile);
        if (paywallErr) return paywallErr;

        // ─── Composição no servidor OU split (no-op se duração ≤ 60s) ───────
        //
        // ⚠️ `compose` presente significa que o cliente mandou o arquivo
        // ORIGINAL do celular, e não um vídeo que ele mesmo codificou. Aqui não
        // há split: o composer entrega um clipe único já limitado, e fatiar uma
        // peça EDITADA repetiria o texto queimado em cada parte, como se cada
        // pedaço fosse uma publicação inteira. O autoSplit continua valendo,
        // intacto, para quem sobe um vídeo longo sem editar.
        let chunks;
        if (serverCompose) {
          chunks = [{ index: 0, duration: null, originalname: file.originalname }];
        } else {
          try {
            // A porta passou a receber o arquivo em DISCO; sem isto o
            // `chunk.buffer.length` abaixo estouraria em `undefined`.
            await ensureFileBuffer(file);
            chunks = autoSplit
              ? await splitVideoIntoChunks(file, 60)
              : [{ buffer: file.buffer, index: 0, duration: duration_seconds, originalname: file.originalname }];
          } catch (err) {
            return { error: err?.message || "Falha ao analisar vídeo" };
          }
        }

        const total = chunks.length;
        const stories = [];
        for (const chunk of chunks) {
          let processedFile;
          try {
            if (serverCompose) {
              processedFile = await withComposeAudio(compose.audio, (audioPlan) => composeVideoFromFile(file.path, {
                audioPlan,
                aspect: compose.aspect,
                zoom: compose.zoom,
                panX: compose.panX,
                panY: compose.panY,
                filter: compose.filter,
                overlayPath: parts?.overlayFile?.path || null,
                pipPath: parts?.pipFile?.path || null,
                pip: compose.pip,
                // Story é limitado a 60s pelo CHECK da mig 055; o corte tem
                // que acontecer no ffmpeg, não na hora de gravar.
                maxSeconds: 60,
                originalname: file.originalname,
              }));
            } else {
              const chunkFile = {
                ...file,
                buffer: chunk.buffer,
                originalname: chunk.originalname,
                size: chunk.buffer.length,
              };
              processedFile = await processPortfolioMedia(chunkFile, "video");
            }
          } catch (err) {
            return { error: err?.message || "Falha ao processar vídeo" };
          }
          const uploaded = await uploadStoryVideoToR2({ id_profile, file: processedFile });
          // ⚠️ Compondo no servidor, quem sabe o tamanho REAL é o servidor: o
          // cliente manda o tamanho-ALVO, e a saída pode ter ficado menor (ele
          // nunca amplia). Confiar no número do cliente faria o player desenhar
          // uma moldura que não é a do arquivo.
          const finalWidth = serverCompose
            ? processedFile.mediaMetadata?.width || width || null
            : width || processedFile.mediaMetadata?.width || null;
          const finalHeight = serverCompose
            ? processedFile.mediaMetadata?.height || height || null
            : height || processedFile.mediaMetadata?.height || null;
          const chunkCaption =
            total > 1
              ? (caption ? `${caption} (Parte ${chunk.index + 1}/${total})` : `Parte ${chunk.index + 1}/${total}`)
              : caption;
          const chunkDuration = serverCompose
            ? Math.max(1, Math.round(processedFile.mediaMetadata?.duration_seconds || duration_seconds || 1))
            : Math.max(1, Math.min(60, Math.round(chunk.duration)));

          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const story = await StoryStorage.insertStory(client, {
              id_profile,
              id_user: user.id_user,
              kind,
              video_url: uploaded.url,
              thumbnail_url: uploaded.thumbnail_url,
              storage_key: uploaded.key,
              thumbnail_key: uploaded.thumbnail_key,
              duration_seconds: chunkDuration,
              width: finalWidth,
              height: finalHeight,
              caption: chunkCaption,
              location,
              links,
              metadata: {
                ...(processedFile.mediaMetadata || {}),
                storage_key: uploaded.key,
                ...(uploaded.thumbnail_key ? { thumbnail_storage_key: uploaded.thumbnail_key } : {}),
                ...(total > 1 ? { split_index: chunk.index, split_total: total } : {}),
              },
              audio_track_id: audioTrackId,
              audio_start_ms: audioStartMs,
              audio_clip_ms: audioClipMs,
              id_community,
            });
            // Música editada no vídeo (sem audio_track_id): conta nas "Mais tocadas".
            if (serverCompose && compose.audio?.clips?.length) {
              await AudioTrackStorage.recordUses(client, "bee", story.id_story, compose.audio.clips.map((c) => c.track_id));
            }
            await client.query("COMMIT");
            stories.push(mapStory(story));
          } catch (err) {
            await client.query("ROLLBACK");
            throw err;
          } finally {
            client.release();
          }
        }

        return { stories, story: stories[0] || null, count: stories.length };
      }
    );
  }

  // Pré-checagem compartilhada de permissão de postar bee por um perfil.
  // Retorna { error } ou { profile } (perfil já validado p/ ownership).
  // Regra do antigo 'rest': qualquer perfil ativo do dono pode postar.
  static async _assertCanPost(user, id_profile) {
    if (!user?.id_user) return { error: "Usuário não autenticado" };
    // Bee = "Usar Bees" (B1-05; ver createStory).
    const minorBlock = await assertMinorPermission(user.id_user, "can_use_bees");
    if (minorBlock) return minorBlock;
    if (!id_profile || !UUID_RE.test(id_profile)) {
      return { error: "id_profile inválido" };
    }
    const profile = await StoryStorage.getProfileForOwnership(pool, {
      id_profile,
      id_user: user.id_user,
    });
    if (!profile) return { error: "Sem permissão para postar por este perfil" };
    if (!profile.is_active) return { error: "Perfil inativo não pode postar story" };
    // Paywall de publicação: a conta publica de graça, perfil ADICIONAL precisa
    // de assinatura. Aqui é o degrau MAIS CEDO do caminho da câmera — este
    // guard roda no presign, então a recusa chega antes de um único byte subir
    // para o R2 (e antes de o usuário gravar o bee inteiro à toa).
    const paywallErr = await assertProfileCanPublish(pool, id_profile);
    if (paywallErr) return paywallErr;
    return { profile };
  }

  // ─── Câmera: passo 1 — emite presigned PUT URLs (vídeo + poster) ───────────
  // O cliente grava/encoda local (WebCodecs) e sobe DIRETO pro R2 nessas URLs.
  // O servidor não recebe bytes de vídeo; só assina keys sob stories/<id_profile>/.
  static async createUploadUrls(user, body = {}) {
    return runWithLogs(
      log,
      "createUploadUrls",
      () => ({ id_user: user?.id_user, id_profile: body?.id_profile, kind: body?.kind }),
      async () => {
        const id_profile = body?.id_profile;
        const kind = normalizeKind();
        const check = await StoryService._assertCanPost(user, id_profile);
        if (check.error) return check;

        const isImage = body?.media_type === "image";
        // Para foto, o "video" slot carrega o WebP (a própria imagem). O poster
        // continua sendo um WebP (no caso de foto, é a mesma imagem reduzida).
        const mainExt = isImage ? "webp" : "mp4";
        const mainType = isImage ? IMAGE_CONTENT_TYPE : VIDEO_CONTENT_TYPE;
        const mainMax = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;

        const videoKey = presignStory.buildKey(id_profile, kind, mainExt);
        const posterKey = presignStory.buildKey(id_profile, kind, "webp", "poster");
        const [videoUrl, posterUrl] = await Promise.all([
          presignStory.presignPut(videoKey, mainType),
          presignStory.presignPut(posterKey, POSTER_CONTENT_TYPE),
        ]);

        return {
          expires_in: presignStory.DEFAULT_EXPIRES,
          media_type: isImage ? "image" : "video",
          video: { key: videoKey, url: videoUrl, content_type: mainType, max_bytes: mainMax },
          poster: { key: posterKey, url: posterUrl, content_type: POSTER_CONTENT_TYPE, max_bytes: MAX_POSTER_BYTES },
        };
      }
    );
  }

  // ─── Câmera: passo 1b — fallback do PUT direto (bucket sem CORS) ────────────
  // O browser tenta o presigned PUT; se a rede/preflight bloquear, manda o blob
  // pra cá e o SERVIDOR grava no R2 na MESMA key assinada. O passo 2
  // (from-upload) segue idêntico — o HeadObject encontra o objeto do mesmo jeito.
  static async uploadProxy(user, body = {}, file) {
    return runWithLogs(
      log,
      "uploadProxy",
      () => ({
        id_user: user?.id_user,
        id_profile: body?.id_profile,
        key: body?.key,
        size: file?.size,
      }),
      async () => {
        const id_profile = body?.id_profile;
        const check = await StoryService._assertCanPost(user, id_profile);
        if (check.error) return check;

        if (!file?.buffer?.length) return { error: "Arquivo não enviado" };
        const key = body?.key;
        if (!presignStory.keyBelongsToProfile(key, id_profile)) {
          return { error: "key inválida para este perfil" };
        }

        const mt = (file.mimetype || "").toLowerCase();
        const isVideo = mt.startsWith("video/");
        const maxBytes = isVideo ? MAX_VIDEO_BYTES : Math.max(MAX_IMAGE_BYTES, MAX_POSTER_BYTES);
        if (file.buffer.length > maxBytes) {
          return { error: "Arquivo excede o tamanho máximo permitido" };
        }

        await presignStory.putObject(key, file.buffer, mt);
        return { key };
      }
    );
  }

  // ─── Câmera: passo 2 — cria a story a partir do que já foi enviado pro R2 ───
  // Valida ownership/subscription/moderação, confirma o objeto via HeadObject
  // (existe? tamanho ok? key no namespace certo?) e grava metadados (+ filterMeta).
  static async createStoryFromUpload(user, body = {}) {
    return runWithLogs(
      log,
      "createStoryFromUpload",
      () => ({ id_user: user?.id_user, id_profile: body?.id_profile, kind: body?.kind }),
      async () => {
        const id_profile = body?.id_profile;
        const kind = normalizeKind();
        const check = await StoryService._assertCanPost(user, id_profile);
        if (check.error) return check;

        const isImage = body?.media_type === "image";
        // Foto não tem duração própria — usa um tempo padrão de exibição.
        const duration_seconds = isImage
          ? DEFAULT_IMAGE_DURATION
          : normalizeDuration(body?.duration_seconds);
        if (!duration_seconds) {
          return { error: "duration_seconds inválido — informe a duração em segundos (1..60)" };
        }
        const width = normalizeOptionalInt(body?.width);
        const height = normalizeOptionalInt(body?.height);
        const caption = normalizeCaption(body?.caption);
        const location = normalizeLocation(body?.location);
        const linksResult = normalizeLinks(body?.links);
        if (linksResult.error) return { error: linksResult.error };
        const links = linksResult.links;
        // Bee do mural de uma comunidade (mig 208). Recusa ANTES de gravar: um
        // bee global salvo em silêncio faria o autor achar que publicou lá.
        const id_community = body?.id_community || null;
        const communityGuard = await this._assertCanPostInCommunity(
          id_community,
          user.id_user
        );
        if (communityGuard) return communityGuard;
        const filterMeta = normalizeFilterMeta(body?.filter_meta);
        const renderMeta = normalizeFilterMeta(body?.render_meta);
        const audioTrackId = await resolveAudioTrackId(body?.audio_track_id);
        const audioStartMs = audioTrackId ? normalizeAudioStartMs(body?.audio_start_ms) : 0;
        const audioClipMs = audioTrackId ? normalizeAudioClipMs(body?.audio_clip_ms) : null;

        const storageKey = body?.storage_key;
        const thumbnailKey = body?.thumbnail_key || null;
        const mainExt = isImage ? ".webp" : ".mp4";
        const mainMaxBytes = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
        if (!presignStory.keyBelongsToProfile(storageKey, id_profile) || !storageKey.endsWith(mainExt)) {
          return { error: "storage_key inválido" };
        }
        if (thumbnailKey && !presignStory.keyBelongsToProfile(thumbnailKey, id_profile)) {
          return { error: "thumbnail_key inválido" };
        }

        // Modera caption + localização + rótulos dos links numa chamada só.
        const moderatedText = [caption, location, ...links.map((l) => l.label)]
          .filter(Boolean)
          .join("\n");
        if (moderatedText) {
          const moderation = await ChatModerationService.moderateMessage({
            id_user: user.id_user,
            room_type: "global",
            original_text: moderatedText,
          });
          if (["block", "mute_temp", "review"].includes(moderation?.action)) {
            // Conteúdo barrado → remove o objeto recém-enviado p/ não virar órfão.
            await presignStory.deleteObject(storageKey);
            if (thumbnailKey) await presignStory.deleteObject(thumbnailKey);
            return {
              error:
                moderation.user_facing_error ||
                "Conteudo bloqueado por violar as politicas da plataforma.",
              moderation_action: moderation.action,
              moderation_flags: moderation.flags || [],
            };
          }
        }

        // Confirma que a mídia realmente chegou no R2 e respeita os limites.
        const videoHead = await presignStory.headObject(storageKey);
        if (!videoHead.exists) {
          return {
            error: isImage
              ? "Upload da imagem não encontrado no storage. Tente novamente."
              : "Upload do vídeo não encontrado no storage. Tente novamente.",
          };
        }
        if (videoHead.size > mainMaxBytes) {
          await presignStory.deleteObject(storageKey);
          if (thumbnailKey) await presignStory.deleteObject(thumbnailKey);
          return { error: isImage ? "A imagem excede o limite de 8MB." : "O vídeo excede o limite de 80MB." };
        }

        let thumbnailUrl = null;
        let validThumbKey = null;
        if (thumbnailKey) {
          const posterHead = await presignStory.headObject(thumbnailKey);
          if (posterHead.exists && posterHead.size <= MAX_POSTER_BYTES) {
            thumbnailUrl = presignStory.publicUrl(thumbnailKey);
            validThumbKey = thumbnailKey;
          } else if (posterHead.exists) {
            await presignStory.deleteObject(thumbnailKey);
          }
        }

        const videoUrl = presignStory.publicUrl(storageKey);
        const metadata = {
          media_type: isImage ? "image" : "video",
          source: "camera",
          storage_key: storageKey,
          ...(validThumbKey ? { thumbnail_storage_key: validThumbKey } : {}),
          ...(filterMeta ? { filter_meta: filterMeta } : {}),
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
        };

        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const story = await StoryStorage.insertStory(client, {
            id_profile,
            id_user: user.id_user,
            kind,
            video_url: videoUrl,
            thumbnail_url: thumbnailUrl,
            storage_key: storageKey,
            thumbnail_key: validThumbKey,
            duration_seconds,
            width,
            height,
            caption,
            location,
            links,
            metadata,
            audio_track_id: audioTrackId,
            audio_start_ms: audioStartMs,
              audio_clip_ms: audioClipMs,
            render_meta: renderMeta,
            id_community,
          });
          await client.query("COMMIT");
          return { story: mapStory(story) };
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      }
    );
  }

  static async listMine(user, query = {}) {
    return runWithLogs(
      log,
      "listMine",
      () => ({ id_user: user?.id_user }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const items = await StoryStorage.listActiveByUser(pool, {
          id_user: user.id_user,
        });
        return { items: items.map(mapStory).filter(Boolean) };
      }
    );
  }

  static async getFeed(user, query = {}) {
    return runWithLogs(
      log,
      "getFeed",
      () => ({ id_user: user?.id_user }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        // Bees v2 (2026-07-10): a StoryBar agrupa por USUÁRIO — 1 tile por user
        // acompanhado com bee vivo, foto do user (tb_user.avatar). O próprio
        // viewer fica fora (o tile dele é o "Postar" do front).
        const rows = await StoryStorage.listFeedByUser(pool, {
          viewer_user_id: user.id_user,
        });
        return {
          items: rows.map((row) => ({
            id_user: row.id_user,
            has_unviewed: !!row.has_unviewed,
            active_count: Number(row.active_count) || 0,
            last_posted_at: row.last_posted_at,
            user: {
              id_user: row.id_user,
              username: row.username,
              name: row.user_name,
              avatar_url: row.user_avatar,
            },
          })),
        };
      }
    );
  }

  // Player agrupado por user: todos os bees vivos dos perfis do user.
  static async getByUser(user, params) {
    return runWithLogs(
      log,
      "getByUser",
      () => ({ id_user: user?.id_user, target_id_user: params?.id_user }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const target = params?.id_user;
        if (!target || !UUID_RE.test(target)) {
          return { error: "id_user inválido" };
        }

        const rows = await StoryStorage.listActiveByUserPublic(pool, {
          id_user: target,
        });
        if (rows.length === 0) {
          return { items: [], viewed_ids: [], liked_ids: [] };
        }

        const storyIds = rows.map((r) => r.id_story);
        const [viewedIds, likedIds] = await Promise.all([
          StoryStorage.listViewedIds(pool, {
            id_viewer_user: user.id_user,
            story_ids: storyIds,
          }),
          StoryStorage.listLikedIds(pool, {
            id_user: user.id_user,
            story_ids: storyIds,
          }),
        ]);

        return {
          items: rows.map(mapStory).filter(Boolean),
          viewed_ids: viewedIds,
          liked_ids: likedIds,
        };
      }
    );
  }

  static async getByProfile(user, params) {
    return runWithLogs(
      log,
      "getByProfile",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const id_profile = params?.id_profile;
        if (!id_profile || !UUID_RE.test(id_profile)) {
          return { error: "id_profile inválido" };
        }

        const rows = await StoryStorage.listActiveByProfile(pool, {
          id_profile,
        });
        if (rows.length === 0) {
          return { items: [], viewed_ids: [] };
        }

        const storyIds = rows.map((r) => r.id_story);
        const [viewedIds, likedIds] = await Promise.all([
          StoryStorage.listViewedIds(pool, {
            id_viewer_user: user.id_user,
            story_ids: storyIds,
          }),
          StoryStorage.listLikedIds(pool, {
            id_user: user.id_user,
            story_ids: storyIds,
          }),
        ]);

        return {
          items: rows.map(mapStory).filter(Boolean),
          viewed_ids: viewedIds,
          liked_ids: likedIds,
        };
      }
    );
  }

  static async markViewed(user, params) {
    return runWithLogs(
      log,
      "markViewed",
      () => ({ id_user: user?.id_user, id_story: params?.id_story }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const id_story = params?.id_story;
        if (!id_story || !UUID_RE.test(id_story)) {
          return { error: "id_story inválido" };
        }

        const story = await StoryStorage.getActiveById(pool, id_story);
        if (!story || !(await canViewBee(story, user.id_user))) {
          return { error: "Story não encontrada" };
        }

        await StoryStorage.markViewed(pool, {
          id_story,
          id_viewer_user: user.id_user,
        });
        return { viewed: true, id_story };
      }
    );
  }

  static async react(user, params, body = {}) {
    return runWithLogs(
      log,
      "react",
      () => ({ id_user: user?.id_user, id_story: params?.id_story }),
      async () => {
        if (!user?.id_user) return { error: "UsuÃ¡rio nÃ£o autenticado" };
        const id_story = params?.id_story;
        if (!id_story || !UUID_RE.test(id_story)) {
          return { error: "id_story invÃ¡lido" };
        }

        const emoji = String(body?.emoji || "").trim().slice(0, 16);
        if (!emoji) return { error: "emoji obrigatÃ³rio" };

        const story = await StoryStorage.getActiveById(pool, id_story);
        if (!story || !(await canViewBee(story, user.id_user))) {
          return { error: "Story nÃ£o encontrada" };
        }

        const messageText = `${emoji} reagiu ao seu bee`;
        const result = await ConversationService.sendMessage(user, {
          target_id: story.id_profile,
          target_type: "profile",
          body: messageText,
        });
        if (result?.error) return result;

        return {
          reacted: true,
          emoji,
          id_story,
          conversation: result.conversation,
          message: result.message,
        };
      }
    );
  }

  static async deleteMine(user, params) {
    return runWithLogs(
      log,
      "deleteMine",
      () => ({ id_user: user?.id_user, id_story: params?.id_story }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const id_story = params?.id_story;
        if (!id_story || !UUID_RE.test(id_story)) {
          return { error: "id_story inválido" };
        }

        const existing = await StoryStorage.getByIdForOwner(pool, {
          id_story,
          id_user: user.id_user,
        });
        if (!existing) return { error: "Story não encontrada" };
        if (existing.deleted_at) return { story: mapStory(existing) };

        const deleted = await StoryStorage.softDelete(pool, {
          id_story,
          id_user: user.id_user,
        });
        return { story: mapStory(deleted || existing) };
      }
    );
  }
}

module.exports = StoryService;
