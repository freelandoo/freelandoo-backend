// test/unit/meuMundoWalkSync.test.js — MEU MUNDO 3D: pessoa a pé prevista × sala (2026-11-29)
//
// Celular (walk-sync.ts do front) contra a sala (step de meuMundoMotion.js,
// voltas de 50 ms, estado a 10 Hz) com atraso, oscilação e picos de rede
// (TCP: o que atrasa chega depois, em rajada, na ordem). Correndo em
// zigue-zague e parando. Prova: a correção nova não puxa o personagem (antes:
// comparava a sala ATRASADA com a posição de agora e arrastava para trás).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");
const { step, paceSpeeds } = require("../../src/utils/meuMundoMotion");

process.removeAllListeners("warning");

const WALK_SYNC = path.resolve(__dirname, "../../../freelandoo frontend/freelandoo-website-main/features/meu-mundo/engine/walk-sync.ts");
const loadSync = () => (fs.existsSync(WALK_SYNC) ? import(pathToFileURL(WALK_SYNC).href) : null);

function rng(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/** Correção antiga (player.ts até 2026-11-28), para comparação. */
function oldCorrect(body, server, moving, run, dt) {
  const ex = server.x - body.x;
  const ez = server.z - body.z;
  const err = Math.hypot(ex, ez);
  const tolerance = moving ? run * 0.6 + 0.6 : 0.02;
  if (err > 6) {
    body.x = server.x;
    body.z = server.z;
  } else if (err > tolerance) {
    const k = 1 - Math.exp(-(moving ? 2.5 : 6) * dt);
    body.x += ex * k;
    body.z += ez * k;
  }
}

/**
 * 16 s: corre mudando de rumo a cada 1,5 s, para aos 12 s. Rede: `latMs` ±
 * `jitMs`; `spike` = congela `spike` s a cada 2 s. Devolve o maior puxão num
 * quadro (m), a soma dos puxões e a distância final previsto × sala.
 */
function run(sync, { latMs, jitMs, spike = 0, stride = 1.6, useOld = false, seed = 11 }) {
  const rnd = rng(seed);
  const sp = paceSpeeds(1, stride);
  const profile = { walk: sp.walk, run: sp.run, radius: 0.42, accel: 14 };
  const cli = { x: 0, z: 0, vx: 0, vz: 0, facing: 0 };
  const srv = { x: 0, z: 0, vx: 0, vz: 0, facing: 0 };
  const rec = useOld ? null : new sync.WalkReconciler();
  const toServer = [];
  const toClient = [];
  let lastUp = 0;
  let lastDown = 0;
  const netDelay = (t) => {
    let d = latMs + (rnd() * 2 - 1) * jitMs;
    if (spike) {
      const ph = t % 2000;
      if (ph < spike * 1000) d += spike * 1000 - ph;
    }
    return t + Math.max(5, d);
  };
  let srvIntent = { x: 0, z: 0, run: false };
  let sent = "";
  let serverPos = null;
  let maxPull = 0;
  let sumPull = 0;
  const FRAME = 1000 / 60;
  let nextSrv = 0;
  let nextPatch = 0;
  for (let t = 0; t <= 16000; t += FRAME) {
    // Intenção do jogador.
    const leg = Math.floor(t / 1500);
    const ang = (leg % 2 ? 0.9 : -0.9) + leg * 0.3;
    const intent = t < 12000 ? { x: Math.sin(ang), z: Math.cos(ang), run: true } : { x: 0, z: 0, run: false };
    const key = `${intent.x}|${intent.z}|${intent.run}`;
    if (key !== sent) {
      sent = key;
      lastUp = Math.max(lastUp, netDelay(t));
      toServer.push({ at: lastUp, intent });
    }
    // Sala: voltas de 50 ms; estado a cada 100 ms.
    while (nextSrv <= t) {
      while (toServer.length && toServer[0].at <= nextSrv) srvIntent = toServer.shift().intent;
      step(srv, srvIntent, 0.05, [], 500, profile);
      if (nextSrv >= nextPatch) {
        nextPatch += 100;
        lastDown = Math.max(lastDown, netDelay(nextSrv));
        toClient.push({ at: lastDown, x: srv.x, z: srv.z, facing: srv.facing });
      }
      nextSrv += 50;
    }
    while (toClient.length && toClient[0].at <= t) serverPos = toClient.shift();
    // Celular: passo + correção.
    const dt = FRAME / 1000;
    step(cli, intent, dt, [], 500, profile);
    const bx = cli.x;
    const bz = cli.z;
    if (useOld) {
      if (serverPos) oldCorrect(cli, serverPos, intent.x !== 0 || intent.z !== 0, sp.run, dt);
    } else {
      if (serverPos) rec.observe(cli, serverPos.x, serverPos.z, serverPos.facing);
      serverPos = useOld ? serverPos : null;
      rec.apply(cli, dt);
      rec.record(cli, t);
    }
    const pull = Math.hypot(cli.x - bx, cli.z - bz);
    maxPull = Math.max(maxPull, pull);
    sumPull += pull;
  }
  return { maxPull, sumPull, final: Math.hypot(cli.x - srv.x, cli.z - srv.z) };
}

test("walk-sync: rede boa — quase nada a corrigir e termina junto da sala", async (t) => {
  const sync = await loadSync();
  if (!sync) return t.skip("frontend ausente");
  const r = run(sync, { latMs: 60, jitMs: 20 });
  assert.ok(r.maxPull < 0.03, `puxão máx ${r.maxPull.toFixed(3)} m`);
  assert.ok(r.final < 0.3, `distância final ${r.final.toFixed(3)} m`);
});

test("walk-sync: 4G oscilando com picos — sem puxão e termina junto da sala; a antiga puxava", async (t) => {
  const sync = await loadSync();
  if (!sync) return t.skip("frontend ausente");
  const net = { latMs: 180, jitMs: 90, spike: 0.6 };
  const neu = run(sync, net);
  const old = run(sync, { ...net, useOld: true });
  assert.ok(neu.maxPull < 0.06, `nova: puxão máx ${neu.maxPull.toFixed(3)} m`);
  assert.ok(neu.final < 0.4, `nova: distância final ${neu.final.toFixed(3)} m`);
  assert.ok(old.maxPull > neu.maxPull * 5, `antiga ${old.maxPull.toFixed(3)} m × nova ${neu.maxPull.toFixed(3)} m`);
});

test("walk-sync: pico de 1 s — a antiga teletransportava, a nova desliza", async (t) => {
  const sync = await loadSync();
  if (!sync) return t.skip("frontend ausente");
  const net = { latMs: 300, jitMs: 150, spike: 1 };
  for (const seed of [3, 11, 99]) {
    const neu = run(sync, { ...net, seed });
    const old = run(sync, { ...net, seed, useOld: true });
    assert.ok(neu.maxPull < 0.06, `nova (${seed}): puxão máx ${neu.maxPull.toFixed(3)} m`);
    assert.ok(neu.final < 0.4, `nova (${seed}): distância final ${neu.final.toFixed(3)} m`);
    assert.ok(old.maxPull > 3, `antiga (${seed}): puxão máx ${old.maxPull.toFixed(3)} m`);
  }
});

test("walk-sync: divergência real (sala te parou) é corrigida", async (t) => {
  const sync = await loadSync();
  if (!sync) return t.skip("frontend ausente");
  const rec = new sync.WalkReconciler();
  const b = { x: 0, z: 0, facing: 0 };
  for (let i = 0; i <= 60; i++) {
    b.z = i * 0.05;
    rec.record(b, i * 16);
  }
  // A sala diz 1,5 m ao lado do caminho: não há ponto parecido no passado.
  assert.equal(rec.observe(b, 1.5, 1, 0), "soft");
  for (let i = 0; i < 120; i++) rec.apply(b, 1 / 60);
  assert.ok(Math.abs(b.x - 1.5) < 0.02, `x ${b.x}`);
  // Longe demais: assume a sala de uma vez.
  assert.equal(rec.observe(b, 20, 20, 0), "snap");
  assert.deepEqual([b.x, b.z], [20, 20]);
});
