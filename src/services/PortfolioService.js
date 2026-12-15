const { parseListPage } = require("../utils/listPage");
const pool = require("../databases");
const ProfileStorage = require("../storages/ProfileStorage");
const PortfolioStorage = require("../storages/PortfolioStorage");
const { normalizeAudioClipMs } = require("../utils/audioClip");
const AudioTrackStorage = require("../storages/AudioTrackStorage");
const ClanStorage = require("../storages/ClanStorage");
const XpStorage = require("../storages/XpStorage");
const ChatModerationService = require("./ChatModerationService");
const { assertMinorPermission } = require("../utils/supervision");
const { normalizeFeedKind } = require("../utils/feedKind");
const { assertProfileCanPublish } = require("../utils/profilePaywall");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("PortfolioService");

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj || {}, k);

/**
 * Verifica permissão de edição de portfólio considerando clans.
 * - Perfil normal: só dono (id_user)
 * - Clan + mode='add': qualquer membro
 * - Clan + mode='modify': só owner do clan
 * Retorna { error } se bloqueado, ou null se ok.
 */
async function checkPortfolioAccess(conn, profile, user, mode) {
  if (!profile.is_clan) {
    if (String(profile.id_user) !== String(user.id_user)) {
      return { error: "Você não tem permissão para alterar este perfil" };
    }
    return null;
  }
  const membership = await ClanStorage.getUserMembership(
    conn,
    profile.id_profile,
    user.id_user
  );
  if (!membership) {
    return { error: "Apenas membros do clan podem editar o portfólio" };
  }
  if (mode === "modify" && membership.role !== "owner") {
    return {
      error: "Apenas o dono do clan pode editar ou remover itens do portfólio",
    };
  }
  return null;
}

function normalizeNonEmptyString(value, fieldName) {
  if (value === undefined) return undefined;
  if (value === null) return null; // permitir limpar com null (em PATCH)
  if (typeof value !== "string") return { error: `${fieldName} inválido` };

  const trimmed = value.trim();
  if (trimmed.length === 0) return { error: `${fieldName} não pode ser vazio` };
  return trimmed;
}

function normalizeOptionalUrl(value, fieldName) {
  // aceita undefined (não mexe), null (limpa no PATCH), string não vazia
  const norm = normalizeNonEmptyString(value, fieldName);
  return norm;
}

const DESCRIPTION_MAX_CHARS = 3000;

function normalizeDescription(value) {
  const norm = normalizeNonEmptyString(value, "description");
  if (norm && typeof norm === "string" && norm.length > DESCRIPTION_MAX_CHARS) {
    return { error: `Descrição muito longa (máximo ${DESCRIPTION_MAX_CHARS} caracteres)` };
  }
  return norm;
}

async function moderatePortfolioText(user, { title, description }) {
  const text = [title, description].filter(Boolean).join("\n").slice(0, 500);
  if (!text.trim()) return null;
  const moderation = await ChatModerationService.moderateMessage({
    id_user: user.id_user,
    room_type: "global",
    original_text: text,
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
  return null;
}

function normalizeBoolean(value, fieldName) {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") return { error: `${fieldName} inválido` };
  return value;
}

function normalizeInt(value, fieldName) {
  if (value === undefined) return undefined;
  if (value === null) return null; // pode limpar em PATCH se quiser
  const n = Number(value);
  if (!Number.isInteger(n)) return { error: `${fieldName} inválido` };
  return n;
}

function normalizeMediaType(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return { error: "media_type inválido" };
  const t = value.trim().toLowerCase();
  if (!["image", "video", "file"].includes(t))
    return { error: "media_type inválido" };
  return t;
}

function normalizeAudioStartMs(value) {
  if (value === undefined || value === null || value === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(10 * 60 * 1000, Math.floor(n)));
}

function normalizeRenderMeta(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    return { error: "render_meta inválido" };
  }
  return value;
}

async function resolveAudioTrackId(conn, value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    return { error: "audio_track_id inválido" };
  }
  const track = await AudioTrackStorage.getById(conn, value);
  if (!track || track.is_active === false) return null;
  return track.id_audio_track;
}

class PortfolioService {
  static async listPublic(params) {
    return runWithLogs(
      log,
      "listPublic",
      () => ({ id_profile: params?.id_profile, feed_kind: params?.feed_kind }),
      async () => {
        const { id_profile } = params;
        if (!id_profile || !UUID_RE.test(id_profile))
          return { error: "id_profile inválido" };

        const feed_kind = normalizeFeedKind(params?.feed_kind);
        const page = parseListPage({ cursor: params?.cursor, limit: params?.limit });
        if (page.error) return { error: page.error };

        const profile = await ProfileStorage.getProfileById(pool, id_profile);
        if (profile?.is_clan) {
          const members = await ClanStorage.listMembers(pool, id_profile);
          const memberIds = members.map((m) => m.id_member_profile);
          return PortfolioStorage.listAggregatedItemsForClanPublicPage(
            pool,
            id_profile,
            memberIds,
            params?.id_user_viewer ?? null,
            feed_kind,
            page
          );
        }

        return PortfolioStorage.listItemsWithMediaPublicPage(
          pool,
          id_profile,
          params?.id_user_viewer ?? null,
          feed_kind,
          page
        );
      }
    );
  }

  static async createItem(user, params, payload) {
    return runWithLogs(
      log,
      "createItem",
      () => ({
        id_user: user?.id_user,
        id_profile: params?.id_profile,
      }),
      async () => {
        const { id_profile } = params;
        if (!user?.id_user) return { error: "Não autenticado" };
    if (!id_profile || !UUID_RE.test(id_profile))
      return { error: "id_profile inválido" };

    // Supervisão: post no feed/bees/recado respeita toggle do responsável.
    // Recado é texto no feed → cai no mesmo can_post_feed do post.
    const feedKind = normalizeFeedKind(payload?.feed_kind, "feed");
    const permKey = feedKind === "bees" ? "can_use_bees" : "can_post_feed";
    const minorBlock = await assertMinorPermission(user.id_user, permKey);
    if (minorBlock) return minorBlock;

    // valida campos
    const title = normalizeNonEmptyString(payload?.title, "title");
    if (title?.error) return title;

    const description = normalizeDescription(payload?.description);
    if (description?.error) return description;

    const moderationError = await moderatePortfolioText(user, { title, description });
    if (moderationError) return moderationError;

    const project_url = normalizeOptionalUrl(
      payload?.project_url,
      "project_url"
    );
    if (project_url?.error) return project_url;

    const is_featured = normalizeBoolean(payload?.is_featured, "is_featured");
    if (is_featured?.error) return is_featured;

    const sort_order = normalizeInt(payload?.sort_order, "sort_order");
    if (sort_order?.error) return sort_order;

    // mídias opcionais
    const media = payload?.media;
    if (media !== undefined && !Array.isArray(media)) {
      return { error: "media deve ser um array" };
    }

    // Recado (mig 209) = post SÓ-TEXTO. As duas metades da regra:
    // exige texto (o card é só o texto) e recusa mídia (senão vira post comum
    // disfarçado, e o card de texto esconderia a imagem que o autor enviou).
    if (feedKind === "recado") {
      if (!description || typeof description !== "string") {
        return { error: "Escreva o texto do recado" };
      }
      if (Array.isArray(media) && media.length > 0) {
        return { error: "Recado não aceita mídia" };
      }
    }

    const render_meta = normalizeRenderMeta(payload?.render_meta);
    if (render_meta?.error) return render_meta;
    const audio_start_ms = normalizeAudioStartMs(payload?.audio_start_ms);
    const audio_clip_ms = normalizeAudioClipMs(payload?.audio_clip_ms);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const profile = await ProfileStorage.getProfileById(client, id_profile);
      if (!profile) {
        await client.query("ROLLBACK");
        return { error: "Perfil não encontrado" };
      }
      const accessErr = await checkPortfolioAccess(client, profile, user, "add");
      if (accessErr) {
        await client.query("ROLLBACK");
        return accessErr;
      }

      // Paywall de publicação (fonte única em utils/profilePaywall): a conta
      // publica de graça; perfil ADICIONAL precisa de assinatura ativa. Recusa
      // aqui, antes de gravar o item — o gate do feed sozinho aceitava o post e
      // o escondia depois, sem uma palavra para quem escreveu.
      const paywallErr = await assertProfileCanPublish(client, id_profile);
      if (paywallErr) {
        await client.query("ROLLBACK");
        return paywallErr;
      }

      const audio_track_id = await resolveAudioTrackId(client, payload?.audio_track_id);
      if (audio_track_id?.error) {
        await client.query("ROLLBACK");
        return audio_track_id;
      }

      const feed_kind = feedKind;

      const item = await PortfolioStorage.createItem(client, {
        id_profile,
        title,
        description: description === undefined ? null : description,
        project_url: project_url === undefined ? null : project_url,
        is_featured: is_featured === undefined ? false : is_featured,
        sort_order:
          sort_order === undefined || sort_order === null ? 0 : sort_order,
        created_by: user.id_user,
        feed_kind,
        audio_track_id,
        audio_start_ms: audio_track_id ? audio_start_ms : 0,
        audio_clip_ms: audio_track_id ? audio_clip_ms : null,
        render_meta: render_meta === undefined ? null : render_meta,
      });

      // inserir mídias
      if (Array.isArray(media) && media.length > 0) {
        for (const m of media) {
          const media_url = normalizeNonEmptyString(m?.media_url, "media_url");
          if (media_url?.error) {
            await client.query("ROLLBACK");
            return media_url;
          }

          const media_type = normalizeMediaType(m?.media_type);
          if (media_type?.error) {
            await client.query("ROLLBACK");
            return media_type;
          }

          const thumbnail_url = normalizeOptionalUrl(
            m?.thumbnail_url,
            "thumbnail_url"
          );
          if (thumbnail_url?.error) {
            await client.query("ROLLBACK");
            return thumbnail_url;
          }

          const mSort = normalizeInt(m?.sort_order, "sort_order");
          if (mSort?.error) {
            await client.query("ROLLBACK");
            return mSort;
          }

          await PortfolioStorage.addMedia(client, {
            id_portfolio_item: item.id_portfolio_item,
            media_url,
            media_type,
            thumbnail_url: thumbnail_url === undefined ? null : thumbnail_url,
            sort_order: mSort === undefined || mSort === null ? 0 : mSort,
            created_by: user.id_user,
          });
        }
      }

      await client.query("COMMIT");

      // XP por publicar um item no portfólio (fire-and-forget, fora da transação)
      XpStorage.award(pool, {
        id_profile,
        event_type: "post_approved",
        source_type: "portfolio_item",
        source_id: item.id_portfolio_item,
      }).catch(() => {});

      // retorna item completo com media[]
      const full = await PortfolioStorage.getItemWithMedia(
        pool,
        item.id_portfolio_item
      );
      return { message: "Item de portfólio criado com sucesso", item: full };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
      }
    );
  }

  static async updateItem(user, params, payload) {
    return runWithLogs(
      log,
      "updateItem",
      () => ({
        id_user: user?.id_user,
        id_profile: params?.id_profile,
        id_portfolio_item: params?.id_portfolio_item,
      }),
      async () => {
    const { id_profile, id_portfolio_item } = params;
    if (!user?.id_user) return { error: "Não autenticado" };
    if (!id_profile || !UUID_RE.test(id_profile))
      return { error: "id_profile inválido" };
    if (!id_portfolio_item || !UUID_RE.test(id_portfolio_item))
      return { error: "id_portfolio_item inválido" };

    const hasAny = [
      "title",
      "description",
      "project_url",
      "is_featured",
      "sort_order",
      "is_active",
    ].some((k) => has(payload, k));
    if (!hasAny) return { error: "Nenhum campo para atualizar" };

    // valida campos se vierem
    let title;
    if (has(payload, "title")) {
      title = normalizeNonEmptyString(payload.title, "title");
      if (title?.error) return title;
    }

    let description;
    if (has(payload, "description")) {
      description = normalizeDescription(payload.description);
      if (description?.error) return description;
    }

    if (title !== undefined || description !== undefined) {
      const moderationError = await moderatePortfolioText(user, { title, description });
      if (moderationError) return moderationError;
    }

    let project_url;
    if (has(payload, "project_url")) {
      project_url = normalizeOptionalUrl(payload.project_url, "project_url");
      if (project_url?.error) return project_url;
    }

    let is_featured;
    if (has(payload, "is_featured")) {
      is_featured = normalizeBoolean(payload.is_featured, "is_featured");
      if (is_featured?.error) return is_featured;
    }

    let sort_order;
    if (has(payload, "sort_order")) {
      sort_order = normalizeInt(payload.sort_order, "sort_order");
      if (sort_order?.error) return sort_order;
      if (sort_order === null) return { error: "sort_order não pode ser null" };
    }

    let is_active;
    if (has(payload, "is_active")) {
      is_active = normalizeBoolean(payload.is_active, "is_active");
      if (is_active?.error) return is_active;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const profile = await ProfileStorage.getProfileById(client, id_profile);
      if (!profile) {
        await client.query("ROLLBACK");
        return { error: "Perfil não encontrado" };
      }
      const accessErr = await checkPortfolioAccess(client, profile, user, "modify");
      if (accessErr) {
        await client.query("ROLLBACK");
        return accessErr;
      }

      // garante que o item pertence ao perfil
      const belongs = await PortfolioStorage.itemBelongsToProfile(
        client,
        id_portfolio_item,
        id_profile
      );
      if (!belongs) {
        await client.query("ROLLBACK");
        return { error: "Item não encontrado para este perfil" };
      }

      const updated = await PortfolioStorage.updateItem(
        client,
        id_portfolio_item,
        {
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(project_url !== undefined ? { project_url } : {}),
          ...(is_featured !== undefined ? { is_featured } : {}),
          ...(sort_order !== undefined ? { sort_order } : {}),
          ...(is_active !== undefined ? { is_active } : {}),
          updated_by: user.id_user,
        }
      );

      if (!updated) {
        await client.query("ROLLBACK");
        return { error: "Item não encontrado" };
      }

      await client.query("COMMIT");

      const full = await PortfolioStorage.getItemWithMedia(
        pool,
        id_portfolio_item
      );
      return {
        message: "Item de portfólio atualizado com sucesso",
        item: full,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
      }
    );
  }

  static async disableItem(user, params) {
    return runWithLogs(
      log,
      "disableItem",
      () => ({
        id_user: user?.id_user,
        id_profile: params?.id_profile,
        id_portfolio_item: params?.id_portfolio_item,
      }),
      async () => {
    const { id_profile, id_portfolio_item } = params;
    if (!user?.id_user) return { error: "Não autenticado" };
    if (!id_profile || !UUID_RE.test(id_profile))
      return { error: "id_profile inválido" };
    if (!id_portfolio_item || !UUID_RE.test(id_portfolio_item))
      return { error: "id_portfolio_item inválido" };

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const profile = await ProfileStorage.getProfileById(client, id_profile);
      if (!profile) {
        await client.query("ROLLBACK");
        return { error: "Perfil não encontrado" };
      }
      const accessErr = await checkPortfolioAccess(client, profile, user, "modify");
      if (accessErr) {
        await client.query("ROLLBACK");
        return accessErr;
      }

      const belongs = await PortfolioStorage.itemBelongsToProfile(
        client,
        id_portfolio_item,
        id_profile
      );
      if (!belongs) {
        await client.query("ROLLBACK");
        return { error: "Item não encontrado para este perfil" };
      }

      const ok = await PortfolioStorage.disableItem(
        client,
        id_portfolio_item,
        user.id_user
      );
      if (!ok) {
        await client.query("ROLLBACK");
        return { error: "Item não encontrado" };
      }

      await client.query("COMMIT");
      return { message: "Item removido com sucesso" };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
      }
    );
  }

  static async addMedia(user, params, payload) {
    return runWithLogs(
      log,
      "addMedia",
      () => ({
        id_user: user?.id_user,
        id_profile: params?.id_profile,
        id_portfolio_item: params?.id_portfolio_item,
      }),
      async () => {
    const { id_profile, id_portfolio_item } = params;
    if (!user?.id_user) return { error: "Não autenticado" };
    if (!id_profile || !UUID_RE.test(id_profile))
      return { error: "id_profile inválido" };
    if (!id_portfolio_item || !UUID_RE.test(id_portfolio_item))
      return { error: "id_portfolio_item inválido" };

    const media_url = normalizeNonEmptyString(payload?.media_url, "media_url");
    if (media_url?.error) return media_url;

    const media_type = normalizeMediaType(payload?.media_type);
    if (media_type?.error) return media_type;

    const thumbnail_url = normalizeOptionalUrl(
      payload?.thumbnail_url,
      "thumbnail_url"
    );
    if (thumbnail_url?.error) return thumbnail_url;

    const sort_order = normalizeInt(payload?.sort_order, "sort_order");
    if (sort_order?.error) return sort_order;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const profile = await ProfileStorage.getProfileById(client, id_profile);
      if (!profile) {
        await client.query("ROLLBACK");
        return { error: "Perfil não encontrado" };
      }
      const accessErr = await checkPortfolioAccess(client, profile, user, "add");
      if (accessErr) {
        await client.query("ROLLBACK");
        return accessErr;
      }

      const belongs = await PortfolioStorage.itemBelongsToProfile(
        client,
        id_portfolio_item,
        id_profile
      );
      if (!belongs) {
        await client.query("ROLLBACK");
        return { error: "Item não encontrado para este perfil" };
      }

      // Recado é só-texto (mig 209): mídia aqui viraria post sem card de mídia.
      const itemKind = await PortfolioStorage.getItemFeedKind(
        client,
        id_portfolio_item
      );
      if (itemKind === "recado") {
        await client.query("ROLLBACK");
        return { error: "Recado não aceita mídia" };
      }

      const m = await PortfolioStorage.addMedia(client, {
        id_portfolio_item,
        media_url,
        media_type,
        thumbnail_url: thumbnail_url === undefined ? null : thumbnail_url,
        sort_order:
          sort_order === undefined || sort_order === null ? 0 : sort_order,
        created_by: user.id_user,
      });

      await client.query("COMMIT");
      return { message: "Mídia adicionada com sucesso", media: m };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
      }
    );
  }

  static async disableMedia(user, params) {
    return runWithLogs(
      log,
      "disableMedia",
      () => ({
        id_user: user?.id_user,
        id_profile: params?.id_profile,
        id_portfolio_item: params?.id_portfolio_item,
        id_portfolio_media: params?.id_portfolio_media,
      }),
      async () => {
    const { id_profile, id_portfolio_item, id_portfolio_media } = params;

    if (!user?.id_user) return { error: "Não autenticado" };
    if (!id_profile || !UUID_RE.test(id_profile))
      return { error: "id_profile inválido" };
    if (!id_portfolio_item || !UUID_RE.test(id_portfolio_item))
      return { error: "id_portfolio_item inválido" };
    if (!id_portfolio_media || !UUID_RE.test(id_portfolio_media))
      return { error: "id_portfolio_media inválido" };

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const profile = await ProfileStorage.getProfileById(client, id_profile);
      if (!profile) {
        await client.query("ROLLBACK");
        return { error: "Perfil não encontrado" };
      }
      const accessErr = await checkPortfolioAccess(client, profile, user, "modify");
      if (accessErr) {
        await client.query("ROLLBACK");
        return accessErr;
      }

      const belongs = await PortfolioStorage.itemBelongsToProfile(
        client,
        id_portfolio_item,
        id_profile
      );
      if (!belongs) {
        await client.query("ROLLBACK");
        return { error: "Item não encontrado para este perfil" };
      }

      const mediaBelongs = await PortfolioStorage.mediaBelongsToItem(
        client,
        id_portfolio_media,
        id_portfolio_item
      );
      if (!mediaBelongs) {
        await client.query("ROLLBACK");
        return { error: "Mídia não encontrada para este item" };
      }

      const ok = await PortfolioStorage.disableMedia(
        client,
        id_portfolio_media
      );
      if (!ok) {
        await client.query("ROLLBACK");
        return { error: "Mídia não encontrada" };
      }

      await client.query("COMMIT");
      return { message: "Mídia removida com sucesso" };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
      }
    );
  }
}

module.exports = PortfolioService;
