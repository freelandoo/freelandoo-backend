// test/unit/meuMundoRemoteVehicle.test.js — MEU MUNDO 3D: veículo dos outros com rede ruim (2026-11-29)
//
// remote-vehicle.ts do front contra a sala mandando estado a 10 Hz (posição,
// rumo e velocidade), com atraso, oscilação e picos (TCP: o que atrasa chega
// depois, em rajada, na ordem). Um carro faz uma curva longa a 12 m/s. Prova:
// o veículo desenhado não para nem dispara e fica sobre a curva de verdade.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");

process.removeAllListeners("warning");

const FRONT = process.env.MM_FRONT_DIR || path.resolve(__dirname, "../../../freelandoo frontend/freelandoo-website-main");
const VEHICLE = process.env.MM_VEHICLE_FILE || path.join(FRONT, "features/meu-mundo/engine/remote-vehicle.ts");

function rng(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

const SPEED = 12;
const R = 40;
/** Carro numa curva de raio R a SPEED m/s: posição, rumo e velocidade no instante t. */
function truth(t) {
  const a = (SPEED / R) * t;
  return { x: R * Math.sin(a), z: R - R * Math.cos(a), facing: a, vx: SPEED * Math.cos(a), vz: SPEED * Math.sin(a) };
}

function watch(RemoteVehicle, { latMs, jitMs, spike = 0, seed = 5 }) {
  const rnd = rng(seed);
  const v = new RemoteVehicle();
  const pose = { x: 0, z: 0, facing: 0 };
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
    inbox.push({ at: lastAt, ...truth(sent) });
  }
  let frozen = 0;
  let frames = 0;
  let maxV = 0;
  let offPath = 0;
  let prev = null;
  for (let i = 0; i <= 60 * 12; i++) {
    const now = i / 60;
    while (inbox.length && inbox[0].at <= now) {
      const m = inbox.shift();
      v.push(now, m.x, m.z, m.facing, m.vx, m.vz);
    }
    if (!v.pose(now, pose)) continue;
    if (now > 2 && now < 11 && prev) {
      const sp = Math.hypot(pose.x - prev.x, pose.z - prev.z) * 60;
      frames++;
      if (sp < SPEED * 0.3) frozen++;
      maxV = Math.max(maxV, sp / SPEED);
      // Distância até a curva de verdade (o círculo).
      offPath = Math.max(offPath, Math.abs(Math.hypot(pose.x, pose.z - R) - R));
    }
    prev = { x: pose.x, z: pose.z };
  }
  return { frozen: frozen / frames, maxV, offPath, delay: v.delay ?? 0.15 };
}

test("veículo dos outros, rede boa: liso, na curva, folga como antes", async (t) => {
  if (!fs.existsSync(VEHICLE)) return t.skip("front fora do lugar");
  const { RemoteVehicle } = await import(pathToFileURL(VEHICLE).href);
  const r = watch(RemoteVehicle, { latMs: 60, jitMs: 20 });
  t.diagnostic(JSON.stringify(r));
  assert.equal(r.frozen, 0);
  assert.ok(r.maxV < 1.2, `vel. máx ${r.maxV.toFixed(2)}×`);
  assert.ok(r.offPath < 0.1, `fora da curva ${r.offPath.toFixed(3)} m`);
  assert.ok(r.delay <= 0.2, `folga ${r.delay}`);
});

test("veículo dos outros, 4G oscilando e com picos: sem parar nem disparar, sobre a curva", async (t) => {
  if (!fs.existsSync(VEHICLE)) return t.skip("front fora do lugar");
  const { RemoteVehicle } = await import(pathToFileURL(VEHICLE).href);
  for (const net of [{ latMs: 150, jitMs: 90 }, { latMs: 180, jitMs: 90, spike: 0.4 }]) {
    for (const seed of [5, 17, 42]) {
      const r = watch(RemoteVehicle, { ...net, seed });
      t.diagnostic(`${JSON.stringify(net)} ${seed} ${JSON.stringify(r)}`);
      assert.ok(r.maxV < 1.4, `(${seed}) vel. máx ${r.maxV.toFixed(2)}×`);
      assert.ok(r.frozen < 0.05, `(${seed}) quadros parados ${(r.frozen * 100).toFixed(1)} %`);
      assert.ok(r.offPath < 0.3, `(${seed}) fora da curva ${r.offPath.toFixed(3)} m`);
    }
  }
});
