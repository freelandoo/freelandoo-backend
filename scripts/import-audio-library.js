#!/usr/bin/env node
/**
 * Importa faixas geradas fora (Mureka) para a biblioteca de áudio.
 *
 *   node scripts/import-audio-library.js <pasta> [--env <arquivo .env>] [--prod] [--dry]
 *
 * <pasta> tem catalogo.json ({ id: {title, file, dur_ms, tema, estilo, tags, lyrics} })
 * e a subpasta mp3/. Cada faixa sobe pro R2 (audio-library/) e vira uma linha em
 * tb_audio_track com source='mureka' e source_ref=id — rodar de novo não duplica.
 * Quando a mesma música tem 2 versões, só a primeira entra (a "versão 2" fica de fora).
 * Banco remoto só com --prod (trava 0B).
 */
const fs = require("fs");
const path = require("path");

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--env");
const envIdx = args.indexOf("--env");
require("dotenv").config(envIdx >= 0 ? { path: args[envIdx + 1] } : undefined);
const DRY = args.includes("--dry");

if (!dir) {
  console.error("uso: node scripts/import-audio-library.js <pasta> [--env arquivo] [--prod] [--dry]");
  process.exit(1);
}
require("../src/databases/prodGuard").assertDbAllowed(process.env.DATABASE_URL, { label: "DATABASE_URL" });

const pool = require("../src/databases");
const AudioTrackStorage = require("../src/storages/AudioTrackStorage");
const { uploadAudioFile } = require("../src/integrations/r2/uploadAudioTrack");

const GENRE = { sertanejo: "Sertanejo", funk: "Funk", rock: "Rock", pagode: "Pagode", piseiro: "Piseiro", trap: "Trap" };

(async () => {
  const cat = JSON.parse(fs.readFileSync(path.join(dir, "catalogo.json"), "utf8"));
  const items = Object.entries(cat).filter(([k]) => k !== "__meta");
  const seenTitle = new Map();
  let novos = 0, ja = 0, extras = 0;
  // ordem estável: por tema, estilo, título, id
  items.sort(([a, x], [b, y]) => `${x.tema}${x.estilo}${x.title}${a}`.localeCompare(`${y.tema}${y.estilo}${y.title}${b}`));
  for (const [id, t] of items) {
    const n = (seenTitle.get(t.title) || 0) + 1;
    seenTitle.set(t.title, n);
    // Só a versão original de cada música entra; a 2ª versão do Mureka fica de fora.
    if (n > 1) { extras++; continue; }
    // Trap saiu da biblioteca (pedido de 04/12): não sobe mais.
    if (t.estilo === "trap") { extras++; continue; }
    const title = t.title;
    if (await AudioTrackStorage.getBySourceRef(pool, "mureka", id)) { ja++; continue; }
    const file = path.join(dir, "mp3", t.file);
    if (!fs.existsSync(file)) { console.warn("sem arquivo:", t.file); continue; }
    if (DRY) { console.log("[dry]", title, t.tema, t.estilo, (t.tags || []).length, "tags"); novos++; continue; }
    const { storage_key } = await uploadAudioFile({ originalname: t.file, mimetype: "audio/mpeg", buffer: fs.readFileSync(file) });
    await AudioTrackStorage.create(pool, {
      title,
      artist: "Freelandoo",
      storage_key,
      duration_ms: Math.round(t.dur_ms || 0),
      theme: t.tema || null,
      genre: GENRE[t.estilo] || t.estilo || null,
      tags: (t.tags || []).map((x) => String(x).toLowerCase()).slice(0, 40),
      lyrics: t.lyrics || null,
      source: "mureka",
      source_ref: id,
    });
    novos++;
    console.log("ok", title);
  }
  console.log(`novas: ${novos} · já estavam: ${ja} · ignoradas (2ª versão/trap): ${extras}`);
  await pool.end?.();
})().catch((e) => { console.error(e.message); process.exit(1); });
