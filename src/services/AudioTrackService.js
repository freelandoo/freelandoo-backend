const pool = require("../databases");
const AudioTrackStorage = require("../storages/AudioTrackStorage");
const { uploadAudioFile, uploadAudioCover, publicUrl } = require("../integrations/r2/uploadAudioTrack");
const audioSearch = require("../utils/audioSearch");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("AudioTrackService");

function clampInt(value, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback = 0 } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

function sanitizeText(value, maxLen) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return maxLen ? s.slice(0, maxLen) : s;
}

function toPublic(track) {
  if (!track) return track;
  return {
    ...track,
    audio_url: publicUrl(track.storage_key),
    cover_url: publicUrl(track.cover_key),
  };
}

// Projeção do picker, campo a campo (sem storage_key, sem a letra inteira).
// lyric_hit = o verso da letra onde a busca apareceu, para mostrar na lista.
function toPicker(track, query = null) {
  let lyric_hit = null;
  if (query && track.lyrics) {
    const terms = audioSearch.norm(query).split(" ").filter((w) => w.length >= 3);
    const lines = String(track.lyrics).split(/\s\/\s|\n/).map((l) => l.trim()).filter(Boolean);
    lyric_hit = lines.find((l) => {
      const n = audioSearch.norm(l);
      return terms.length && terms.every((t) => n.includes(t));
    }) || null;
  }
  return {
    id_audio_track: track.id_audio_track,
    title: track.title,
    artist: track.artist,
    duration_ms: track.duration_ms,
    theme: track.theme || null,
    genre: track.genre || null,
    tags: Array.isArray(track.tags) ? track.tags.slice(0, 8) : [],
    lyric_hit,
    audio_url: publicUrl(track.storage_key),
    cover_url: publicUrl(track.cover_key),
  };
}

function parseTags(v) {
  if (v == null) return undefined;
  const list = Array.isArray(v) ? v : String(v).split(",");
  return [...new Set(list.map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 40).map((t) => t.slice(0, 60));
}

function parseBool(v, fallback = true) {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "boolean") return v;
  const s = String(v).toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}

const TOP_TTL_MS = 10 * 60 * 1000;
let topCache = null;

class AudioTrackService {
  // ---------- Público (picker do composer) ----------
  // Busca enquanto digita: com 3+ letras usa o índice (exatas + relacionadas);
  // sem busca (ou 1–2 letras) devolve a vitrine na ordem do admin.
  // `genre` (select do picker) filtra as duas listas; `genres` volta sempre,
  // para o select mostrar só gêneros que existem na biblioteca.
  static listPublic({ q = null, genre = null } = {}) {
    return runWithLogs(log, "listPublic", () => ({ q, genre }), async () => {
      const query = sanitizeText(q, 80);
      const g = audioSearch.norm(sanitizeText(genre, 40) || "");
      const index = await audioSearch.getIndex(() => AudioTrackStorage.listActiveForSearch(pool));
      const genres = [...new Map(index.filter((e) => e.genre).map((e) => [e.genre, e.track.genre])).values()]
        .sort((a, b) => a.localeCompare(b, "pt-BR"));
      const byGenre = (e) => !g || e.genre === g;
      if (!query || audioSearch.norm(query).length < 3) {
        if (!g) {
          const rows = await AudioTrackStorage.list(pool, { onlyActive: true, limit: 100 });
          return { tracks: rows.map((r) => toPicker(r)), related: [], genres };
        }
        const rows = index.filter(byGenre).slice(0, 150).map((e) => e.track);
        return { tracks: rows.map((r) => toPicker(r)), related: [], genres };
      }
      const { tracks, related } = audioSearch.search(g ? index.filter(byGenre) : index, q);
      return {
        tracks: tracks.map((r) => toPicker(r, query)),
        related: related.map((r) => toPicker(r)),
        genres,
      };
    });
  }

  // "Mais tocadas" (mig 482): top 10 por escolhas + visualizações. Muda
  // devagar — guarda 10 min em memória para não somar o alcance a cada aba.
  static listTop() {
    return runWithLogs(log, "listTop", () => ({}), async () => {
      const now = Date.now();
      if (!topCache || now - topCache.at > TOP_TTL_MS) {
        const rows = await AudioTrackStorage.topUsed(pool, { limit: 10 });
        topCache = {
          at: now,
          tracks: rows.map((r) => ({ ...toPicker(r), uses: Number(r.uses) || 0, views: Number(r.views) || 0 })),
        };
      }
      return { tracks: topCache.tracks };
    });
  }

  // ---------- Admin ----------
  static adminList({ q = null } = {}) {
    return runWithLogs(log, "adminList", () => ({ q }), async () => {
      const rows = await AudioTrackStorage.list(pool, { q: sanitizeText(q) });
      return { tracks: rows.map(toPublic) };
    });
  }

  static adminGet(id) {
    return runWithLogs(log, "adminGet", () => ({ id }), async () => {
      if (!id) return { error: "id obrigatório" };
      const track = await AudioTrackStorage.getById(pool, id);
      if (!track) return { error: "Faixa não encontrada" };
      return { track: toPublic(track) };
    });
  }

  static adminCreate(body, files) {
    return runWithLogs(log, "adminCreate", () => ({ title: body?.title }), async () => {
      const title = sanitizeText(body?.title, 160);
      if (!title) return { error: "Título é obrigatório" };
      const audioFile = files?.audio?.[0];
      if (!audioFile) return { error: "Arquivo de áudio é obrigatório" };

      const { storage_key } = await uploadAudioFile(audioFile);
      let cover_key = null;
      if (files?.cover?.[0]) {
        ({ cover_key } = await uploadAudioCover(files.cover[0]));
      }
      const track = await AudioTrackStorage.create(pool, {
        title,
        artist: sanitizeText(body?.artist, 160),
        storage_key,
        cover_key,
        duration_ms: clampInt(body?.duration_ms, { max: 3_600_000 }),
        sort_order: clampInt(body?.sort_order),
        is_active: parseBool(body?.is_active, true),
        theme: sanitizeText(body?.theme, 60),
        genre: sanitizeText(body?.genre, 60),
        tags: parseTags(body?.tags) || [],
        lyrics: sanitizeText(body?.lyrics, 8000),
      });
      audioSearch.invalidate();
      return { track: toPublic(track) };
    });
  }

  static adminUpdate(id, body, files) {
    return runWithLogs(log, "adminUpdate", () => ({ id }), async () => {
      if (!id) return { error: "id obrigatório" };
      const existing = await AudioTrackStorage.getById(pool, id);
      if (!existing) return { error: "Faixa não encontrada" };

      const patch = {};
      if (body?.title !== undefined) {
        const t = sanitizeText(body.title, 160);
        if (!t) return { error: "Título é obrigatório" };
        patch.title = t;
      }
      if (body?.artist !== undefined) patch.artist = sanitizeText(body.artist, 160);
      if (body?.duration_ms !== undefined) patch.duration_ms = clampInt(body.duration_ms, { max: 3_600_000 });
      if (body?.sort_order !== undefined) patch.sort_order = clampInt(body.sort_order);
      if (body?.is_active !== undefined) patch.is_active = parseBool(body.is_active);
      if (body?.theme !== undefined) patch.theme = sanitizeText(body.theme, 60);
      if (body?.genre !== undefined) patch.genre = sanitizeText(body.genre, 60);
      if (body?.tags !== undefined) patch.tags = parseTags(body.tags) || [];
      if (body?.lyrics !== undefined) patch.lyrics = sanitizeText(body.lyrics, 8000);
      if (files?.cover?.[0]) {
        const { cover_key } = await uploadAudioCover(files.cover[0]);
        patch.cover_key = cover_key;
      }
      const track = await AudioTrackStorage.update(pool, id, patch);
      audioSearch.invalidate();
      return { track: toPublic(track) };
    });
  }

  static adminRemove(id) {
    return runWithLogs(log, "adminRemove", () => ({ id }), async () => {
      if (!id) return { error: "id obrigatório" };
      const ok = await AudioTrackStorage.remove(pool, id);
      if (!ok) return { error: "Faixa não encontrada" };
      audioSearch.invalidate();
      return { ok: true };
    });
  }
}

module.exports = AudioTrackService;
