// src/utils/audioClip.js
//
// Música no post/bee/story:
//   • FOTO (e carrossel): metadado — faixa + início + duração do trecho
//     (audio_clip_ms, mig 481). O player repete só o trecho.
//   • VÍDEO editado: os trechos (uma ou várias faixas, cortadas e posicionadas
//     na linha do tempo) são MISTURADOS no arquivo pelo ffmpeg na composição
//     do servidor. Aqui ficam a validação do pedido e o download das faixas.

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { pipeline } = require("stream/promises");
const { GetObjectCommand } = require("@aws-sdk/client-s3");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Trecho de foto: o editor oferece 5–30s (padrão 20s). O servidor aceita uma
// faixa um pouco mais larga para não recusar cliente novo por milissegundo.
const MIN_CLIP_MS = 1000;
const MAX_CLIP_MS = 600000;
const MAX_VIDEO_CLIPS = 12;

/** Duração do trecho (ms) ou null (= faixa inteira, comportamento antigo). */
function normalizeAudioClipMs(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(MIN_CLIP_MS, Math.min(MAX_CLIP_MS, Math.round(n)));
}

function num(v, lo, hi, fallback) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return n < lo ? lo : n > hi ? hi : n;
}

/**
 * Valida `compose.audio` (edição de música do vídeo).
 * @returns null (sem edição), { error } ou { clips, original, music }.
 */
function normalizeComposeAudio(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "compose.audio inválido" };
  const list = Array.isArray(raw.clips) ? raw.clips : [];
  if (list.length > MAX_VIDEO_CLIPS) return { error: "Música: no máximo 12 trechos" };
  const clips = [];
  for (const c of list) {
    if (!c || typeof c !== "object") return { error: "compose.audio inválido" };
    if (typeof c.track_id !== "string" || !UUID_RE.test(c.track_id)) return { error: "Música: faixa inválida" };
    const dur = Math.round(num(c.dur_ms, 0, 600000, 0));
    if (dur < 300) continue;
    clips.push({
      track_id: c.track_id,
      from_ms: Math.round(num(c.from_ms, 0, 3600000, 0)),
      dur_ms: dur,
      at_ms: Math.round(num(c.at_ms, 0, 600000, 0)),
    });
  }
  const original = num(raw.original, 0, 1, 1);
  const music = num(raw.music, 0, 2, 1);
  if (!clips.length && original >= 0.999) return null;
  return { clips, original, music };
}

/**
 * Baixa do R2 as faixas dos trechos para um diretório temporário.
 * @returns { plan: { clips:[{path,fromMs,durMs,atMs}], original, music }, cleanup }
 */
async function prepareComposeAudio(audio, { conn, getTrack, r2 } = {}) {
  if (!audio) return { plan: null, cleanup: async () => {} };
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "freelandoo-music-"));
  const cleanup = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  try {
    const files = new Map();
    const clips = [];
    for (const c of audio.clips) {
      let file = files.get(c.track_id);
      if (file === undefined) {
        const track = await getTrack(conn, c.track_id);
        if (!track || track.is_active === false || !track.storage_key) {
          files.set(c.track_id, null);
          continue;
        }
        file = path.join(dir, `${files.size}.mp3`);
        const out = await r2.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: track.storage_key }));
        await pipeline(out.Body, fs.createWriteStream(file));
        files.set(c.track_id, file);
      }
      if (!file) continue;
      clips.push({ path: file, fromMs: c.from_ms, durMs: c.dur_ms, atMs: c.at_ms });
    }
    if (!clips.length && audio.original >= 0.999) {
      await cleanup();
      return { plan: null, cleanup: async () => {} };
    }
    return { plan: { clips, original: audio.original, music: audio.music }, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Pedaço do grafo de filtros do ffmpeg que mistura a música.
 * @param plan        { clips:[{fromMs,durMs,atMs}], original, music }
 * @param firstInput  índice da 1ª entrada de música no comando
 * @param hasOriginal o vídeo tem trilha própria
 * @returns { inputs: string[], parts: string[], label: string|null }
 */
function buildAudioMix(plan, firstInput, hasOriginal) {
  const inputs = [];
  const parts = [];
  const labels = [];
  const fmt = "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
  if (hasOriginal && plan.original > 0.001) {
    parts.push(`[0:a]${fmt},volume=${plan.original.toFixed(3)}[orig]`);
    labels.push("[orig]");
  }
  plan.clips.forEach((c, k) => {
    const idx = firstInput + k;
    const dur = c.durMs / 1000;
    inputs.push("-ss", (c.fromMs / 1000).toFixed(3), "-t", dur.toFixed(3), "-i", c.path);
    const fade = Math.min(0.4, dur / 4);
    const at = Math.max(0, Math.round(c.atMs));
    parts.push(
      `[${idx}:a]${fmt},afade=t=in:d=${fade.toFixed(3)},afade=t=out:st=${Math.max(0, dur - fade).toFixed(3)}:d=${fade.toFixed(3)},adelay=delays=${at}:all=1,volume=${plan.music.toFixed(3)}[m${k}]`
    );
    labels.push(`[m${k}]`);
  });
  if (!labels.length) return { inputs, parts, label: null };
  if (labels.length === 1) {
    parts.push(`${labels[0]}anull[a]`);
  } else {
    parts.push(`${labels.join("")}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]`);
  }
  return { inputs, parts, label: "a" };
}

/**
 * Baixa as faixas, chama `fn(plan)` (a composição) e apaga os temporários.
 * Sem edição de música, `fn(null)` direto.
 */
async function withComposeAudio(audio, fn) {
  if (!audio) return fn(null);
  const pool = require("../databases");
  const AudioTrackStorage = require("../storages/AudioTrackStorage");
  const r2 = require("../services/r2Client");
  const { plan, cleanup } = await prepareComposeAudio(audio, {
    conn: pool,
    getTrack: (conn, id) => AudioTrackStorage.getById(conn, id),
    r2,
  });
  try {
    return await fn(plan);
  } finally {
    await cleanup();
  }
}

module.exports = {
  withComposeAudio,
  normalizeAudioClipMs,
  normalizeComposeAudio,
  prepareComposeAudio,
  buildAudioMix,
  MAX_VIDEO_CLIPS,
};
