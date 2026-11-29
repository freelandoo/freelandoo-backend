// test/unit/meuMundoRemoteWalker.test.js — MEU MUNDO 3D: pessoa dos outros com rede ruim (2026-11-29)
//
// remote-walker.ts do front contra a sala mandando estado a 10 Hz, com
// atraso, oscilação e picos (TCP: o que atrasa chega depois, em rajada, na
// ordem). Uma pessoa (ou robô) corre em linha reta a 5 m/s. Prova: o boneco
// desenhado não para à espera do próximo ponto nem dispara depois da rajada.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");

process.removeAllListeners("warning");

const WALKER = process.env.MM_WALKER_FILE || path.resolve(__dirname, "../../../freelandoo frontend/freelandoo-website-main/features/meu-mundo/engine/remote-walker.ts");

function rng(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/**
 * 12 s correndo a `speed`. Devolve a fração de quadros "parados" (menos de
 * 30 % da velocidade real), a maior velocidade desenhada (× real) e a
 * folga final.
 */
function watch(RemoteWalker, { latMs, jitMs, spike = 0, seed = 5, speed = 5 }) {
  const rnd = rng(seed);
  const w = new RemoteWalker();
  const pose = { x: 0, z: 0, y: 0, facing: 0 };
  const inbox = [];
  let lastAt = 0;
  for (let k = 0; k * 0.1 <= 12; k++) {
    const sent = k * 0.1;
    let d = (latMs + (rnd() * 2 - 1) * jitMs) / 1000;
    if (spike) {
      const ph = sent % 2;
      if (ph < spike) d += spike - ph;
    }
    lastAt = Math.max(lastAt, sent + Math.max(0.005, d));
    inbox.push({ at: lastAt, x: speed * sent });
  }
  let frozen = 0;
  let frames = 0;
  let maxV = 0;
  let prev = null;
  for (let i = 0; i <= 60 * 12; i++) {
    const now = i / 60;
    while (inbox.length && inbox[0].at <= now) w.push(now, inbox.shift().x, 0, 0);
    if (!w.pose(now, pose)) continue;
    if (now > 2 && now < 11 && prev !== null) {
      const v = (pose.x - prev) * 60;
      frames++;
      if (v < speed * 0.3) frozen++;
      maxV = Math.max(maxV, v / speed);
    }
    prev = pose.x;
  }
  return { frozen: frozen / frames, maxV, delay: w.delay ?? 0.15 };
}

const nets = {
  boa: { latMs: 60, jitMs: 20 },
  oscilando: { latMs: 150, jitMs: 90 },
  picos: { latMs: 180, jitMs: 90, spike: 0.4 },
};

test("pessoa dos outros, rede boa: anda liso com a folga de antes (150 ms)", async (t) => {
  if (!fs.existsSync(WALKER)) return t.skip("front fora do lugar");
  const { RemoteWalker } = await import(pathToFileURL(WALKER).href);
  const r = watch(RemoteWalker, nets.boa);
  t.diagnostic(JSON.stringify(r));
  assert.equal(r.frozen, 0);
  assert.ok(r.maxV < 1.3, `vel. máx ${r.maxV.toFixed(2)}×`);
  assert.ok(r.delay <= 0.2, `folga ${r.delay}`);
});

test("pessoa dos outros, 4G oscilando: não para à espera do próximo ponto", async (t) => {
  if (!fs.existsSync(WALKER)) return t.skip("front fora do lugar");
  const { RemoteWalker } = await import(pathToFileURL(WALKER).href);
  for (const seed of [5, 17, 42]) {
    const r = watch(RemoteWalker, { ...nets.oscilando, seed });
    t.diagnostic(`${seed} ${JSON.stringify(r)}`);
    assert.ok(r.frozen < 0.02, `(${seed}) quadros parados ${(r.frozen * 100).toFixed(1)} %`);
    assert.ok(r.maxV < 1.4, `(${seed}) vel. máx ${r.maxV.toFixed(2)}×`);
  }
});

test("pessoa dos outros, picos de rede: a rajada não faz o boneco disparar", async (t) => {
  if (!fs.existsSync(WALKER)) return t.skip("front fora do lugar");
  const { RemoteWalker } = await import(pathToFileURL(WALKER).href);
  for (const seed of [5, 17, 42]) {
    const r = watch(RemoteWalker, { ...nets.picos, seed });
    t.diagnostic(`${seed} ${JSON.stringify(r)}`);
    assert.ok(r.maxV < 1.4, `(${seed}) vel. máx ${r.maxV.toFixed(2)}×`);
    assert.ok(r.frozen < 0.1, `(${seed}) quadros parados ${(r.frozen * 100).toFixed(1)} %`);
  }
});
