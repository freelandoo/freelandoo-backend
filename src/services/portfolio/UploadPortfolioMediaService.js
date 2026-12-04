// src/services/portfolio/UploadPortfolioMediaService.js
const pool = require("../../databases");
const ProfileStorage = require("../../storages/ProfileStorage");
const PortfolioStorage = require("../../storages/PortfolioStorage");
const AudioTrackStorage = require("../../storages/AudioTrackStorage");
const uploadPortfolioMediaToR2 = require("../../integrations/r2/uploadPortfolioMedia");
const { createLogger, runWithLogs } = require("../../utils/logger");
const { processPortfolioMedia, composeVideoFromFile } = require("../../utils/mediaJobs");
const { parseComposeParams } = require("../../utils/composeParams");
const { withComposeAudio } = require("../../utils/audioClip");
const { MAX_VIDEO_INPUT_BYTES } = require("../../utils/mediaProcessing");

const log = createLogger("UploadPortfolioMediaService");

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj || {}, k);

function inferMediaType(file) {
  const mt = (file?.mimetype || "").toLowerCase();
  if (mt.startsWith("image/")) return "image";
  if (mt.startsWith("video/")) return "video";
  return "file";
}

function normalizeMediaType(value, file) {
  if (value === undefined || value === null) return inferMediaType(file);
  if (typeof value !== "string") return { error: "media_type inválido" };

  const t = value.trim().toLowerCase();
  if (!["image", "video", "file"].includes(t))
    return { error: "media_type inválido" };
  return t;
}

function normalizeNonEmptyString(value, fieldName) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return { error: `${fieldName} inválido` };

  const trimmed = value.trim();
  if (trimmed.length === 0) return { error: `${fieldName} não pode ser vazio` };
  return trimmed;
}

function normalizeInt(value, fieldName) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const n = Number(value);
  if (!Number.isInteger(n)) return { error: `${fieldName} inválido` };
  return n;
}

module.exports = class UploadPortfolioMediaService {
  static async execute({ id_user, params, body, file, overlayFile = null, pipFile = null }) {
    return runWithLogs(
      log,
      "execute",
      () => ({
        id_user,
        id_profile: params?.id_profile,
        id_portfolio_item: params?.id_portfolio_item,
        hasFile: !!file,
        hasCompose: !!body?.compose,
      }),
      async () => {
    const { id_profile, id_portfolio_item } = params;

    if (!id_user) {
      const err = new Error("Não autenticado");
      err.statusCode = 401;
      throw err;
    }

    if (!id_profile || !UUID_RE.test(id_profile)) {
      const err = new Error("id_profile inválido");
      err.statusCode = 400;
      throw err;
    }

    if (!id_portfolio_item || !UUID_RE.test(id_portfolio_item)) {
      const err = new Error("id_portfolio_item inválido");
      err.statusCode = 400;
      throw err;
    }

    if (!file) {
      const err = new Error("Arquivo não enviado");
      err.statusCode = 400;
      throw err;
    }

    // media_type opcional (se não vier, inferimos)
    const media_type = normalizeMediaType(body?.media_type, file);
    if (media_type?.error) {
      const err = new Error(media_type.error);
      err.statusCode = 400;
      throw err;
    }

    // ⚠️ O campo `compose` é o que separa os DOIS regimes desta porta:
    //   • ausente → o cliente mandou mídia já pronta (é o que sempre foi).
    //   • presente → o cliente mandou o arquivo ORIGINAL e o servidor compõe.
    // O segundo existe porque codificar vídeo no navegador nunca foi
    // confiável — no iOS produzia buraco preto, quadro congelado e erro de
    // `decoderConfig`, e mesmo quando dava certo era a PRIMEIRA de duas
    // codificações, jogando qualidade fora antes de o servidor comprimir.
    // Manter a porta ÚNICA (em vez de abrir uma rota nova) é o que faz
    // cliente antigo continuar publicando sem saber que algo mudou.
    const compose = parseComposeParams(body?.compose);
    if (compose?.error) {
      const err = new Error(compose.error);
      err.statusCode = 400;
      throw err;
    }
    const serverCompose = !!compose && media_type === "video";

    // Sem composição, o pipeline antigo precisa dos bytes em memória — e aí
    // o teto de vídeo de sempre volta a valer. Com composição, os bytes ficam
    // no disco e só o ffmpeg os lê: é o que permite receber um 4K de celular
    // sem que o heap do Node encoste nele.
    // Quem leva os bytes para a memória é `ensureFileBuffer`, dentro de
    // mediaProcessing — aqui só vale o teto de sempre, checado ANTES de abrir
    // transação e de ler o arquivo.
    if (!serverCompose && media_type === "video" && file.size > MAX_VIDEO_INPUT_BYTES) {
      const err = new Error("O video precisa ter no maximo 100MB.");
      err.statusCode = 400;
      throw err;
    }

    // thumbnail_url opcional (não aceita string vazia).
    // Se o body trouxer um valor explícito, prevalece sobre a extração automática.
    let thumbnail_url = null;
    let thumbnail_url_explicit = false;
    if (has(body, "thumbnail_url")) {
      const t = normalizeNonEmptyString(body.thumbnail_url, "thumbnail_url");
      if (t?.error) {
        const err = new Error(t.error);
        err.statusCode = 400;
        throw err;
      }
      thumbnail_url = t; // string ou null
      thumbnail_url_explicit = true;
    }

    // sort_order opcional
    let sort_order = 0;
    if (has(body, "sort_order")) {
      const s = normalizeInt(body.sort_order, "sort_order");
      if (s?.error) {
        const err = new Error(s.error);
        err.statusCode = 400;
        throw err;
      }
      if (s === null) {
        const err = new Error("sort_order não pode ser null");
        err.statusCode = 400;
        throw err;
      }
      sort_order = s ?? 0;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // ownership do perfil — clans permitem qualquer membro adicionar mídia
      const profile = await ProfileStorage.getProfileById(client, id_profile);
      if (!profile) {
        const err = new Error("Perfil não encontrado");
        err.statusCode = 404;
        throw err;
      }
      if (profile.is_clan) {
        const ClanStorage = require("../../storages/ClanStorage");
        const membership = await ClanStorage.getUserMembership(
          client,
          id_profile,
          id_user
        );
        if (!membership) {
          const err = new Error(
            "Apenas membros do clan podem enviar mídia"
          );
          err.statusCode = 403;
          throw err;
        }
      } else if (String(profile.id_user) !== String(id_user)) {
        const err = new Error(
          "Você não tem permissão para alterar este perfil"
        );
        err.statusCode = 403;
        throw err;
      }

      // item pertence ao profile
      const belongs = await PortfolioStorage.itemBelongsToProfile(
        client,
        id_portfolio_item,
        id_profile
      );
      if (!belongs) {
        const err = new Error("Item não encontrado para este perfil");
        err.statusCode = 404;
        throw err;
      }

      const feedKind = await PortfolioStorage.getItemFeedKind(client, id_portfolio_item);
      // Recado é só-texto (mig 209): o card não desenha mídia, então aceitar o
      // upload aqui gastaria R2 com arquivo que ninguém veria.
      if (feedKind === "recado") {
        const err = new Error("Recado não aceita mídia");
        err.statusCode = 400;
        throw err;
      }
      const processedFile = serverCompose
        ? await withComposeAudio(compose.audio, (audioPlan) => composeVideoFromFile(file.path, {
            audioPlan,
            aspect: compose.aspect,
            zoom: compose.zoom,
            panX: compose.panX,
            panY: compose.panY,
            filter: compose.filter,
            overlayPath: overlayFile?.path || null,
            pipPath: pipFile?.path || null,
            pip: compose.pip,
            originalname: file.originalname,
          }))
        : await processPortfolioMedia(file, media_type, { feedKind });
      const finalMediaType = processedFile.mediaMetadata?.media_type || media_type;

      // upload no R2 (thumbnail extraída automaticamente sobe junto, se houver)
      const uploaded = await uploadPortfolioMediaToR2({
        id_profile,
        id_portfolio_item,
        file: processedFile,
      });

      const final_thumbnail_url = thumbnail_url_explicit
        ? thumbnail_url
        : uploaded.thumbnail_url || null;

      // salva no banco
      const media = await PortfolioStorage.addMedia(client, {
        id_portfolio_item,
        media_url: uploaded.url,
        media_type: finalMediaType,
        thumbnail_url: final_thumbnail_url,
        sort_order,
        created_by: id_user,
        metadata: {
          ...processedFile.mediaMetadata,
          storage_key: uploaded.key,
          public_url: uploaded.url,
          ...(uploaded.thumbnail_key
            ? {
                thumbnail_storage_key: uploaded.thumbnail_key,
                thumbnail_public_url: uploaded.thumbnail_url,
              }
            : {}),
        },
      });

      // Música editada no vídeo (sem audio_track_id): conta nas "Mais tocadas".
      if (serverCompose && compose.audio?.clips?.length) {
        await AudioTrackStorage.recordUses(client, "post", id_portfolio_item, compose.audio.clips.map((c) => c.track_id));
      }

      await client.query("COMMIT");
      return { message: "Upload realizado com sucesso", media };
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
      }
    );
  }
};
