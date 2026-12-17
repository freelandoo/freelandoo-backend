// Show na luta 1.3 (16/12/2026): o PULO (com mergulho e pouso que bate), só para os corpos da onda 1
// (raposas e vampiros: CLAN_BODIES + LINE_BODIES). Roda a cópia GERADA (src/utils/meuMundoFight.js ← laminas/sim).
const test = require("node:test");
const assert = require("node:assert/strict");
const F = require("../../src/utils/meuMundoFight");

const STATS = { strength: 300, speed: 300, intelligence: 300, dexterity: 300 };
const idle = { mx: 0, mz: 0, run: false, attack: false, dodge: false };

function play(setup, steps, input = () => idle) {
  const f = new F.Fight(setup);
  const evs = [];
  for (let i = 0; i < steps && !f.over; i++) {
    f.step(input(i, f));
    evs.push(...f.events);
  }
  return { f, evs };
}

test("pulo: sobe ~JUMP.h, pousa em ~JUMP.dur, gasta fôlego e tem recarga", () => {
  const f = new F.Fight({ kind: "cavaleiro", seed: 3, stats: STATS, body: "vampiro" });
  const stam0 = f.me.stam;
  f.step({ ...idle, jump: true });
  assert.ok(f.events.some((e) => e.t === "jump"));
  assert.equal(f.me.air, true);
  assert.ok(f.me.stam < stam0);
  let top = 0;
  let landAt = -1;
  for (let i = 1; i < 120 && landAt < 0; i++) {
    f.step(idle);
    top = Math.max(top, f.me.y);
    if (f.events.some((e) => e.t === "land")) landAt = i;
  }
  assert.ok(Math.abs(top - F.JUMP.h) < 0.1, `altura ${top}`);
  assert.ok(Math.abs(landAt / 60 - F.JUMP.dur) < 0.05, `pousou em ${landAt}`);
  assert.equal(f.me.y, 0);
  assert.equal(f.me.air, false);
  // logo depois do pouso ainda recarregando: recusa
  f.step(idle);
  f.step({ ...idle, jump: true });
  assert.ok(f.events.some((e) => e.t === "denied" && e.id === "jump"));
  assert.equal(f.me.air, false);
});

test("no ar não esquiva, não solta habilidade nem poder (o escudo sai)", () => {
  const f = new F.Fight({ kind: "cavaleiro", seed: 3, stats: STATS, body: "vampiro" });
  f.me.power = F.POWER.max;
  f.step({ ...idle, jump: true });
  f.step(idle);
  f.step({ ...idle, dodge: true });
  assert.equal(f.me.state, "idle");
  f.step({ ...idle, slash: true });
  assert.equal(f.me.state, "idle");
  f.step({ ...idle, power: true });
  assert.equal(f.me.state, "idle");
  f.step({ ...idle, shield: true });
  assert.ok(f.me.shieldUntil > 0);
});

test("mergulho: atacar no ar desce rápido e o pouso bate em volta", () => {
  const f = new F.Fight({ kind: "brute", seed: 5, stats: STATS, body: "vampiro" });
  const m = f.mobs[0];
  // o monstro fica parado a 1,5 m (sem deixar ele golpear)
  m.state = "spawn";
  m.t = -999;
  m.x = f.me.x;
  m.z = f.me.z + 1.5;
  const hp0 = m.hp;
  f.step({ ...idle, jump: true });
  let i = 0;
  while (f.me.y < F.JUMP.minPlunge + 0.2) {
    f.step(idle);
    i++;
  }
  // monstro em "spawn" não leva o pouso: troca para perseguição parada
  m.state = "chase";
  m.restLeft = 999;
  f.step({ ...idle, attack: true });
  assert.ok(f.events.some((e) => e.t === "plunge"));
  assert.equal(f.me.plunge, true);
  const evs = [];
  for (let k = 0; k < 60 && f.me.air; k++) {
    f.step(idle);
    evs.push(...f.events);
  }
  const land = evs.find((e) => e.t === "land");
  assert.ok(land && land.slam, "pouso do mergulho");
  assert.ok(m.hp < hp0, "o pouso bateu");
  assert.ok(evs.some((e) => e.t === "hit" && e.on === "mob"));
});

test("no alto do pulo a área e o raio reto passam por baixo; o golpe de perto pega", () => {
  const mk = () => {
    const f = new F.Fight({ kind: "stone", seed: 11, stats: STATS, body: "vampiro" });
    const m = f.mobs[0];
    m.x = f.me.x;
    m.z = f.me.z + 3;
    m.facing = Math.PI; // olhando para quem joga (−z)
    m.t = 0;
    return { f, m };
  };
  const beam = { id: "zap", windup: 0.7, active: 0.14, recover: 0.6, range: 10, arc: 0, line: 0.35, dmg: 9, lunge: 0, weight: 2, minD: 0, maxD: 10 };
  const area = { id: "slam", windup: 1, active: 0.2, recover: 1, range: 0, arc: 0, area: 2.6, reach: 0, dmg: 20, lunge: 0, weight: 1, minD: 0, maxD: 5 };
  const cone = { id: "jab", windup: 0.5, active: 0.16, recover: 0.45, range: 4, arc: 1.6, dmg: 9, lunge: 0, weight: 3, minD: 0, maxD: 4 };
  for (const [a, jumpsOver] of [[beam, true], [area, true], [cone, false]]) {
    // no chão: pega
    {
      const { f, m } = mk();
      if (a.area) {
        m.aimX = f.me.x;
        m.aimZ = f.me.z;
      }
      const hp0 = f.me.hp;
      f.events = [];
      f.mobHit(m, a);
      assert.ok(f.me.hp < hp0, `${a.id} no chão pega`);
    }
    // no alto: área e raio passam por baixo
    {
      const { f, m } = mk();
      if (a.area) {
        m.aimX = f.me.x;
        m.aimZ = f.me.z;
      }
      f.me.air = true;
      f.me.y = F.JUMP.over + 0.2;
      const hp0 = f.me.hp;
      f.events = [];
      f.mobHit(m, a);
      if (jumpsOver) {
        assert.equal(f.me.hp, hp0, `${a.id} passa por baixo`);
        assert.ok(f.events.some((e) => e.t === "miss" && e.on === "me"));
      } else assert.ok(f.me.hp < hp0, `${a.id} pega no ar`);
    }
  }
});

test("gravação: o botão do pulo vai no bit 256 e o servidor re-simula igual", () => {
  const setup = { kind: "cavaleiro", seed: 21, stats: STATS, tier: "arena", body: "raposa_bruxa_f" };
  const script = (i) => ({ ...idle, mx: i < 200 ? 0.4 : 0, mz: 0.6, jump: i % 90 === 10, attack: i % 25 === 3 || i % 90 === 30 });
  const frames = [];
  const f = new F.Fight(setup);
  let i = 0;
  let jumps = 0;
  while (!f.over && i < 6 * 3600) {
    const inp = F.quantizeInput(i < 4000 ? script(i) : { ...idle, quit: true });
    F.pushFrame(frames, inp);
    f.step(inp);
    jumps += f.events.filter((e) => e.t === "jump").length;
    i++;
  }
  assert.ok(jumps > 0, "pulou");
  assert.ok(frames.some((fr) => fr[3] & 256));
  const r = F.replayFight(setup, frames);
  assert.equal(r.ok, true);
  assert.equal(r.win, f.over.win);
  assert.equal(r.steps, i);
  // botão fora da lista: gravação recusada
  assert.equal(F.replayFight(setup, [[1, 0, 0, 512]]).reason, "frames");
});


test("só os corpos da onda 1 pulam (deus, monstro e sem corpo: a luta de antes)", () => {
  for (const body of ["raposa", "vampira_adulta", "vampiro_rochedo_jovem", "raposa_manopla_f"]) {
    const f = new F.Fight({ kind: "cavaleiro", seed: 3, stats: STATS, body });
    f.step({ ...idle, jump: true });
    assert.equal(f.me.air, true, body);
  }
  for (const body of ["aurion", "golem", "ciborgue", "normal", undefined]) {
    const f = new F.Fight({ kind: "cavaleiro", seed: 3, stats: STATS, body });
    const stam = f.me.stam;
    f.step({ ...idle, jump: true });
    assert.equal(f.me.air, false, String(body));
    assert.equal(f.me.stam, stam);
    assert.ok(!f.events.some((e) => e.t === "jump" || e.t === "denied"));
  }
});

test("a lista de quem pula é CLAN_BODIES + LINE_BODIES do front", () => {
  const path = require("path");
  const fs = require("fs");
  const FRONT = process.env.MM_FRONT || path.resolve(__dirname, "../../../freelandoo frontend/freelandoo-website-main");
  const list = (file, name) => {
    const src = fs.readFileSync(path.join(FRONT, "features/meu-mundo", file), "utf8");
    const m = new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const`).exec(src);
    assert.ok(m, name);
    return [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]);
  };
  const want = [...list("classes.ts", "CLAN_BODIES"), ...list("clan-lines.ts", "LINE_BODIES")].sort();
  assert.deepEqual([...F.JUMP_BODIES].sort(), want);
});
