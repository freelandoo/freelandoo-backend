// Arcade (18/12): sala por código fora do RPG — código, corpos, espera e a reserva certa por minijogo.
const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../../src/utils/meuMundoArcade");
const Arcade = require("../../src/services/MeuMundoArcadeService");

test("código: normaliza e recusa lixo", () => {
  assert.equal(A.normalizeCode(" ab-12c9 "), "AB12C9");
  assert.equal(A.normalizeCode("abc"), null);
  assert.equal(A.normalizeCode("ABC!23"), null);
  assert.equal(A.normalizeCode(42), null);
});

test("chave de Arcade não confunde com sala do centro", () => {
  assert.equal(A.isArcadeKey(A.arcadeKey("XY12AB")), true);
  assert.equal(A.isArcadeKey("center:abc"), false);
  assert.equal(A.isArcadeKey("arcade:!!"), false);
  assert.equal(A.isArcadeKey(undefined), false);
});

test("espera: 2 min sozinho, larga em 6 s com o segundo", () => {
  assert.equal(A.lobbyMsFor(true, 20000), A.ARCADE_LOBBY_MS);
  assert.equal(A.lobbyMsFor(false, 20000), 20000);
  const now = 1000000;
  assert.equal(A.hurryUntil(now + 100000, 1, now), now + 100000);
  assert.equal(A.hurryUntil(now + 100000, 2, now), now + A.ARCADE_GO_MS);
  assert.equal(A.hurryUntil(now + 2000, 3, now), now + 2000);
});

function deps() {
  const calls = [];
  const seats = {};
  for (const g of A.ARCADE_GAMES) seats[g] = async (o) => (calls.push([g, o]), { roomId: "r1", sessionId: "s1" });
  return { calls, deps: { seats, party: { launch: async (u, l) => (calls.launch = l, 3) }, getName: async () => "Alex", multiplayerFor: (r) => ({ wsPath: "/mm-ws", reservation: r }) } };
}

test("join: recusa jogo, código e corpo fora da lista", async () => {
  const { deps: d, calls } = deps();
  assert.equal((await Arcade.join(1, { game: "laminas", code: "ABCD12", body: "vampiro" }, d)).statusCode, 400);
  assert.equal((await Arcade.join(1, { game: "jetpack", code: "x", body: "vampiro" }, d)).statusCode, 400);
  assert.equal((await Arcade.join(1, { game: "jetpack", code: "ABCD12", body: "sergio" }, d)).statusCode, 400);
  assert.equal((await Arcade.join(1, { game: "paint", code: "ABCD12", body: "raposa", mode: "solo" }, d)).statusCode, 400);
  assert.equal(calls.length, 0);
});

test("join: a sala é a do código, sem velocidade do RPG", async () => {
  const { deps: d, calls } = deps();
  const r = await Arcade.join(7, { game: "jetpack", code: "ab12cd", body: "raposa", phase: "industrial" }, d);
  assert.equal(r.code, "AB12CD");
  assert.equal(r.multiplayer.reservation.roomId, "r1");
  const [g, o] = calls[0];
  assert.equal(g, "jetpack");
  assert.equal(o.centerRoomId, "arcade:AB12CD");
  assert.equal(o.body, "raposa");
  assert.equal(o.speed, 0);
  assert.equal(o.userId, 7);
});

test("join: paint leva modo, corrida leva nave", async () => {
  const { deps: d, calls } = deps();
  const p = await Arcade.join(1, { game: "paint", code: "ZZZZ99", body: "vampiro" }, d);
  assert.equal(p.mode, "1v1");
  assert.equal(calls[0][1].mode, "1v1");
  await Arcade.join(1, { game: "corrida", code: "ZZZZ99", body: "vampiro", ship: "falcao" }, d);
  assert.equal(calls[1][1].ship, "falcao");
  assert.equal(calls[1][1].centerRoomId, "arcade:ZZZZ99");
});

test("join: sala que não abre = 503", async () => {
  const { deps: d } = deps();
  d.seats.gincana = async () => {
    throw new Error("cheio");
  };
  assert.equal((await Arcade.join(1, { game: "gincana", code: "ABCD12", body: "vampiro" }, d)).statusCode, 503);
});

test("join do anfitrião abre a partida da dupla; volta de queda não abre outra", async () => {
  const { deps: d, calls } = deps();
  const r = await Arcade.join(1, { game: "noturno", code: "ABCD12", body: "raposa", ride: "bike", phase: "canion" }, d);
  assert.equal(r.launch, 3);
  assert.deepEqual({ code: calls.launch.code, game: calls.launch.game, roomId: calls.launch.roomId }, { code: "ABCD12", game: "noturno", roomId: "r1" });
  assert.equal(calls.launch.extra.ride, "bike");
  calls.launch = null;
  const b = await Arcade.join(1, { game: "paint", code: "ABCD12", body: "raposa", roomId: "r1" }, d);
  assert.equal(b.launch, undefined);
  assert.equal(calls.launch, null);
});

test("vaga: convidado só na sala do anfitrião; o passe só vale em sala de Arcade", async () => {
  const seen = [];
  const mm = { joinById: async (id, o) => seen.push(["id", id, o]), joinOrCreate: async (n, o) => seen.push(["any", n, o]) };
  await A.seatIn(mm, "jetpack", { userId: "g" }, "sala1");
  await A.seatIn(mm, "jetpack", { userId: "h" });
  assert.deepEqual(seen, [["id", "sala1", { userId: "g", arcadeGuest: true }], ["any", "jetpack", { userId: "h" }]]);
  assert.equal(A.guestPass({ arcade: true }, { arcadeGuest: true }), true);
  assert.equal(A.guestPass({ arcade: false }, { arcadeGuest: true }), false);
  assert.equal(A.guestPass({ arcade: true }, {}), false);
});

test("código novo: 6 letras que o próprio servidor aceita", () => {
  for (let i = 0; i < 50; i++) assert.equal(A.normalizeCode(A.newCode()).length, 6);
});
