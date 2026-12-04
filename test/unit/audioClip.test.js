const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeAudioClipMs, normalizeComposeAudio, buildAudioMix } = require("../../src/utils/audioClip");
const { parseComposeParams } = require("../../src/utils/composeParams");

const ID = "11111111-2222-3333-4444-555555555555";

test("trecho da foto: ausente = faixa inteira; fora da faixa é aparado", () => {
  assert.equal(normalizeAudioClipMs(undefined), null);
  assert.equal(normalizeAudioClipMs(""), null);
  assert.equal(normalizeAudioClipMs("abc"), null);
  assert.equal(normalizeAudioClipMs(20000), 20000);
  assert.equal(normalizeAudioClipMs(200), 1000);
  assert.equal(normalizeAudioClipMs(10 ** 9), 600000);
});

test("compose.audio: valida faixa, apara números e ignora trecho vazio", () => {
  assert.equal(normalizeComposeAudio(undefined), null);
  assert.deepEqual(normalizeComposeAudio([]), { error: "compose.audio inválido" });
  assert.deepEqual(normalizeComposeAudio({ clips: [{ track_id: "x" }] }), { error: "Música: faixa inválida" });
  assert.equal(normalizeComposeAudio({ clips: [] }), null);
  const a = normalizeComposeAudio({
    clips: [
      { track_id: ID, from_ms: -5, dur_ms: 8000.4, at_ms: 1500 },
      { track_id: ID, from_ms: 0, dur_ms: 100, at_ms: 0 },
    ],
    original: 5,
    music: "x",
  });
  assert.deepEqual(a, { clips: [{ track_id: ID, from_ms: 0, dur_ms: 8000, at_ms: 1500 }], original: 1, music: 1 });
  // Só baixar o som original já é edição.
  assert.deepEqual(normalizeComposeAudio({ original: 0 }), { clips: [], original: 0, music: 1 });
  const many = Array.from({ length: 13 }, () => ({ track_id: ID, dur_ms: 1000 }));
  assert.ok(normalizeComposeAudio({ clips: many }).error);
});

test("parseComposeParams leva o áudio e recusa o inválido", () => {
  const ok = parseComposeParams({ aspect: 0.5625, audio: { clips: [{ track_id: ID, dur_ms: 5000 }] } });
  assert.equal(ok.audio.clips.length, 1);
  assert.equal(parseComposeParams({ aspect: 0.5625 }).audio, null);
  assert.ok(parseComposeParams({ aspect: 0.5625, audio: { clips: [{ track_id: 1 }] } }).error);
});

test("buildAudioMix: entradas com corte, atraso e mistura", () => {
  const plan = { original: 0.5, music: 1, clips: [
    { path: "a.mp3", fromMs: 30000, durMs: 6000, atMs: 0 },
    { path: "b.mp3", fromMs: 1000, durMs: 4000, atMs: 6000 },
  ] };
  const m = buildAudioMix(plan, 2, true);
  assert.deepEqual(m.inputs, ["-ss", "30.000", "-t", "6.000", "-i", "a.mp3", "-ss", "1.000", "-t", "4.000", "-i", "b.mp3"]);
  assert.equal(m.label, "a");
  assert.match(m.parts.join(";"), /\[0:a\].*volume=0\.500\[orig\]/);
  assert.match(m.parts.join(";"), /\[3:a\].*adelay=delays=6000:all=1/);
  assert.match(m.parts.at(-1), /amix=inputs=3/);
  // Sem trilha original e sem música: nada a mapear.
  assert.equal(buildAudioMix({ original: 0, music: 1, clips: [] }, 1, true).label, null);
  // Um trecho só e vídeo mudo: passa direto.
  assert.match(buildAudioMix({ original: 1, music: 1, clips: [plan.clips[0]] }, 1, false).parts.at(-1), /anull\[a\]/);
});
