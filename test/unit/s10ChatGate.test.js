// test/unit/s10ChatGate.test.js — servidores do jogo S10: travas do chat Global.
// Relógio passado à mão; a presença é a de verdade (com salas falsas).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const SRC = path.join(__dirname, "..", "..", "src");
const presence = require(path.join(SRC, "realtime", "meuMundoPresence"));
const gate = require(path.join(SRC, "realtime", "meuMundoChatGate"));

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

test.beforeEach(() => gate._reset());

test("1 mensagem a cada 3 s por pessoa", () => {
  const t = 1_000_000;
  assert.equal(gate.check(A, t), null);
  const no = gate.check(A, t + 1000);
  assert.equal(no.code, "slow");
  assert.equal(no.key, "chSlow");
  assert.equal(no.statusCode, 429);
  assert.equal(no.wait, 2);
  assert.ok(no.error);
  assert.equal(gate.check(B, t + 1000), null, "outra pessoa não espera");
  assert.equal(gate.check(A, t + 3000), null);
});

test("quem insiste acima do limite fica sem falar por alguns minutos", () => {
  const t = 2_000_000;
  assert.equal(gate.check(A, t), null);
  assert.equal(gate.check(A, t + 100).code, "slow");
  assert.equal(gate.check(A, t + 200).code, "slow");
  const muted = gate.check(A, t + 300);
  assert.equal(muted.code, "mute_temp");
  assert.equal(muted.key, "chMuted");
  assert.equal(muted.wait, Math.ceil(gate.CFG.muteMs / 1000));
  assert.equal(gate.check(A, t + 60_000).code, "mute_temp", "segue silenciado");
  assert.equal(gate.check(A, t + 300 + gate.CFG.muteMs), null, "passou o tempo, volta a falar");
});

test("recusas espaçadas (fora de 30 s) não silenciam", () => {
  let t = 3_000_000;
  for (let i = 0; i < 6; i++) {
    assert.equal(gate.check(A, t), null);
    assert.equal(gate.check(A, t + 500).code, "slow");
    t += 31_000;
  }
});

test("modo lento liga acima do limiar e desliga com histerese", () => {
  const t = 4_000_000;
  const on = gate.CFG.slowOn * (gate.CFG.rateWindowMs / 1000);
  // gente diferente mandando dentro de 5 s até passar do limiar
  for (let i = 0; i <= on; i++) assert.equal(gate.check(`u${i}`, t + i), null);
  assert.equal(gate.stats(t + on + 1).slow, true);
  // no modo lento o intervalo de cada um sobe: 5 s depois ainda não pode
  const no = gate.check("u0", t + 5000);
  assert.equal(no.code, "slow_mode");
  assert.equal(no.key, "chSlowMode");
  // sem mensagens, a taxa cai, mas o modo lento segura pelo menos 30 s
  assert.equal(gate.stats(t + 20_000).slow, true);
  assert.equal(gate.stats(t + on + gate.CFG.slowMinMs + 1).slow, false);
  assert.equal(gate.check("u0", t + on + gate.CFG.slowMinMs + 2), null);
});

test("undo devolve a vez quando a mensagem não saiu", () => {
  const t = 5_000_000;
  assert.equal(gate.check(A, t), null);
  gate.undo(A, t + 10);
  assert.equal(gate.check(A, t + 20), null);
  assert.equal(gate.stats(t + 20).rate, 1 / (gate.CFG.rateWindowMs / 1000));
});

/** Sala falsa com clientes que guardam o que receberam. */
function fakeRoom(...sessions) {
  const room = { clients: sessions.map((s) => ({ sessionId: s, got: [], send(type, p) { this.got.push([type, p]); } })) };
  return room;
}

test("entrega agrupada: lista para quem entende, uma por linha para o cliente antigo", async () => {
  const room = fakeRoom("sa", "sb");
  const [ca, cb] = room.clients;
  presence.claim(A, room, "sa", "nb", 1);
  presence.claim(B, room, "sb", "nb", 1);
  gate.noteClient(ca, { chatBatch: 1 });
  gate.noteClient(cb, {});
  for (const id of ["m1", "m2", "m3"]) {
    gate.enqueue(A, { id });
    gate.enqueue(B, { id });
  }
  assert.equal(ca.got.length + cb.got.length, 0, "nada sai antes da rodada");
  await new Promise((r) => setTimeout(r, gate.CFG.flushMs + 40));
  assert.deepEqual(ca.got, [["chats", [{ id: "m1" }, { id: "m2" }, { id: "m3" }]]]);
  assert.deepEqual(cb.got.map((g) => g[0]), ["chat", "chat", "chat"]);
  assert.deepEqual(cb.got.map((g) => g[1].id), ["m1", "m2", "m3"]);
  presence.release(A, room, "sa");
  presence.release(B, room, "sb");
});

test("fila por destinatário tem teto e quem saiu não recebe", () => {
  const room = fakeRoom("sa");
  const [ca] = room.clients;
  presence.claim(A, room, "sa", "nb", 1);
  gate.noteClient(ca, { chatBatch: true });
  for (let i = 0; i < gate.CFG.maxQueue + 5; i++) gate.enqueue(A, { id: `m${i}` });
  gate.enqueue(B, { id: "fora" }); // B não está em sala nenhuma
  assert.equal(gate.flush(), 1);
  assert.equal(ca.got[0][1].length, gate.CFG.maxQueue);
  assert.equal(ca.got[0][1][0].id, "m5", "as mais antigas caem");
  presence.release(A, room, "sa");
});

test("o serviço recusa antes de tocar no banco", async () => {
  const dbFile = require.resolve(path.join(SRC, "databases"));
  const prev = require.cache[dbFile];
  let touched = 0;
  require.cache[dbFile] = {
    id: dbFile,
    filename: dbFile,
    loaded: true,
    exports: { query: async () => { touched++; throw new Error("banco não devia ser chamado"); } },
  };
  try {
    const svc = require(path.join(SRC, "services", "MeuMundoChatService"));
    // primeira mensagem passa a trava (e aí cairia no banco); a segunda é recusada sem banco
    gate.check(A);
    const r = await svc.send(A, { text: "oi" });
    assert.equal(r.code, "slow");
    assert.equal(r.statusCode, 429);
    assert.equal(touched, 0);
  } finally {
    if (prev) require.cache[dbFile] = prev;
    else delete require.cache[dbFile];
  }
});
