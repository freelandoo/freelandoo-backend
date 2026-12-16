// Servidores do jogo S8: convite pela ponte e no sino, "ir para o servidor do amigo",
// casa em outro servidor e a saída para trocar de servidor (estado no banco antes).
const test = require("node:test");
const assert = require("node:assert");

const adm = require("../../src/realtime/meuMundoAdmission");
const bridge = require("../../src/realtime/gameBridge");
const socket = require("../../src/realtime/socket");
const NotificationService = require("../../src/services/NotificationService");
const invites = require("../../src/services/MeuMundoServerInviteService");
const friends = require("../../src/services/MeuMundoServerFriendService");
const switcher = require("../../src/services/MeuMundoServerSwitchService");
const registry = require("../../src/realtime/gameServerRegistry");

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function setup(inside = []) {
  adm._reset();
  invites._reset();
  process.env.MM_INVITE_SECRET = "chave-de-teste";
  adm.configure({ serverId: "jogo-1", nome: "Jogo 1", insideFn: () => inside, vagaPublica: 10, vagaConvite: 2 });
}

test("convite: chega ao amigo no jogo (ponte) e no sino, com texto em i18n e o token", async () => {
  setup([uid(1)]);
  registry._setPublicUrl("http://127.0.0.1:4001");
  const delivered = [];
  const notified = [];
  const origDeliver = bridge.deliver;
  const origNotify = NotificationService.notifyMmServerInvite;
  bridge.deliver = (u, t, p) => delivered.push({ u, t, p });
  NotificationService.notifyMmServerInvite = async (x) => notified.push(x);
  try {
    const db = { query: async (sql, args) => (/username/.test(sql) ? { rows: [{ username: "ana" }] } : { rows: [{ amigos: true }] }) };
    const ok = await invites.emitir(uid(1), { to: uid(2) }, db);
    assert.ok(ok.token);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(delivered.length, 1);
    const d = delivered[0];
    assert.strictEqual(d.u, uid(2));
    assert.strictEqual(d.t, "server_invite");
    assert.strictEqual(d.p.key, "mmServerInviteNotice");
    assert.strictEqual(d.p.text, "ana convidou você para jogar no servidor Jogo 1.");
    assert.deepStrictEqual(d.p.vars, { nome: "ana", servidor: "Jogo 1" });
    assert.strictEqual(d.p.token, ok.token);
    assert.strictEqual(d.p.server_id, "jogo-1");
    assert.strictEqual(d.p.endpoint, "ws://127.0.0.1:4001/mm-ws");
    assert.deepStrictEqual(d.p.from, { id_user: uid(1), nome: "ana" });
    assert.strictEqual(notified.length, 1);
    assert.strictEqual(notified[0].invited_user_id, uid(2));
    assert.strictEqual(notified[0].actor_user_id, uid(1));
    assert.strictEqual(notified[0].payload.token, ok.token);
    // De novo para o mesmo amigo em menos de 30 s: recusado (não enche o sino).
    const again = await invites.emitir(uid(1), { to: uid(2) }, db);
    assert.strictEqual(again.statusCode, 429);
    assert.strictEqual(again.key, "mmInviteTooSoon");
    assert.strictEqual(delivered.length, 1);
  } finally {
    bridge.deliver = origDeliver;
    NotificationService.notifyMmServerInvite = origNotify;
    registry._setPublicUrl(null);
  }
});

test("ponte: aviso a UMA pessoa do site (direto em all; por mm_site no game)", async () => {
  const calls = [];
  const origUser = socket.emitToUser;
  const origAll = socket.emitToAll;
  socket.emitToUser = (u, ev, p) => calls.push(["user", u, ev, p]);
  socket.emitToAll = (ev, p) => calls.push(["all", ev, p]);
  const origUserLocal = socket.emitToUserLocal;
  const origAllLocal = socket.emitToAllLocal;
  // PF5: o que chega por mm_site sai só aos sockets deste processo.
  socket.emitToUserLocal = (u, ev, p) => calls.push(["user", u, ev, p]);
  socket.emitToAllLocal = (ev, p) => calls.push(["all", ev, p]);
  try {
    bridge._reset();
    bridge.configure({ role: "all" });
    assert.strictEqual(bridge.toSiteUser(uid(7), "notification:new", { type: "mm_server_invite" }), true);
    assert.deepStrictEqual(calls.pop(), ["user", uid(7), "notification:new", { type: "mm_server_invite" }]);

    bridge._reset();
    const sent = [];
    bridge.configure({ role: "game", pool: { query: async (sql, args) => sent.push(args) } });
    assert.strictEqual(bridge.toSiteUser(uid(7), "nav-counts:changed", { reason: "x" }), false);
    assert.strictEqual(bridge.toSiteUser("robo", "x", {}), false); // só UUID
    await bridge.flush();
    assert.strictEqual(sent.length, 1);
    const text = sent[0][1];
    // O site recebe e entrega só àquela pessoa; aviso sem `u` continua para todos.
    assert.strictEqual(bridge.handleSiteNotify(text), 1);
    assert.deepStrictEqual(calls.pop(), ["user", uid(7), "nav-counts:changed", { reason: "x" }]);
    bridge.handleSiteNotify(JSON.stringify({ e: [{ ev: "mm:god", p: { a: 1 } }] }));
    assert.deepStrictEqual(calls.pop(), ["all", "mm:god", { a: 1 }]);
  } finally {
    socket.emitToUser = origUser;
    socket.emitToAll = origAll;
    socket.emitToUserLocal = origUserLocal;
    socket.emitToAllLocal = origAllLocal;
    bridge._reset();
  }
});

function friendDb(row, mine = null) {
  return { query: async () => ({ rows: row ? [{ meu_server: mine, ...row }] : [] }) };
}

test("onde está o amigo: só amigo mútuo; não amigo = 404 igual a quem não existe", async () => {
  const nf = await friends.ondeEsta(uid(1), "nao-e-uuid", friendDb(null));
  assert.strictEqual(nf.statusCode, 404);
  assert.strictEqual(nf.key, "mmFriendNotFound");
  const naoAmigo = await friends.ondeEsta(uid(1), uid(2), friendDb({ id_user: uid(2), amigos: false, no_ar: true, server_id: "jogo-2" }));
  assert.deepStrictEqual(naoAmigo, { ...friends.NOT_FOUND });
  assert.deepStrictEqual(await friends.ondeEsta(uid(1), uid(9), friendDb(null)), { ...friends.NOT_FOUND });
  const eu = await friends.ondeEsta(uid(1), uid(1), friendDb({ id_user: uid(1), amigos: true }));
  assert.strictEqual(eu.statusCode, 404);
});

test("onde está o amigo: fora do jogo, noutro servidor (com o que o front precisa) e lotado", async () => {
  const off = await friends.ondeEsta(uid(1), uid(2), friendDb({ id_user: uid(2), amigos: true, no_ar: false }));
  assert.deepStrictEqual(off, { amigo: { id_user: uid(2) }, online: false, server: null, mesmo_servidor: false });
  const base = { id_user: uid(2), amigos: true, no_ar: true, server_id: "jogo-2", nome: "Jogo 2", url_publica: "https://jogo-2.exemplo", status: "on", vaga_publica: 1500 };
  const on = await friends.ondeEsta(uid(1), uid(2), friendDb({ ...base, jogadores: 100 }, "jogo-1"));
  assert.strictEqual(on.online, true);
  assert.strictEqual(on.mesmo_servidor, false);
  assert.deepStrictEqual(on.server, {
    id: "jogo-2",
    nome: "Jogo 2",
    url: "https://jogo-2.exemplo",
    endpoint: "wss://jogo-2.exemplo/mm-ws",
    situacao: "tranquilo",
    precisa_convite: false,
    pode_entrar: true,
  });
  const cheio = await friends.ondeEsta(uid(1), uid(2), friendDb({ ...base, jogadores: 1500 }, "jogo-2"));
  assert.strictEqual(cheio.server.precisa_convite, true);
  assert.strictEqual(cheio.mesmo_servidor, true);
  const deslig = await friends.ondeEsta(uid(1), uid(2), friendDb({ ...base, jogadores: 5, status: "draining" }));
  assert.strictEqual(deslig.server.pode_entrar, false);
  assert.strictEqual(deslig.server.situacao, "desligando");
});

test("serverOf: servidor no ar da pessoa (visitas) ou null", async () => {
  assert.strictEqual(await friends.serverOf("x", friendDb(null)), null);
  assert.strictEqual(await friends.serverOf(uid(2), { query: async () => ({ rows: [] }) }), null);
  const s = await friends.serverOf(uid(2), { query: async () => ({ rows: [{ id: "jogo-2", nome: "Jogo 2", url_publica: null, status: "on", jogadores: 1, vaga_publica: 10 }] }) });
  assert.strictEqual(s.id, "jogo-2");
  assert.strictEqual(s.endpoint, null);
});

test("sair para trocar: sem GAME_SERVER_ID = 409; em minijogo = 409; senão sai e some da lista", async () => {
  adm._reset();
  assert.strictEqual((await switcher.sair(uid(1), { query: async () => ({}) }, {})).code, "no_game_server");
  setup([uid(1)]);
  const q = [];
  const db = { query: async (sql, args) => q.push([sql, args]) };
  const mini = await switcher.sair(uid(1), db, { leaveForSwitch: async () => ({ error: "in_minigame" }) });
  assert.strictEqual(mini.code, "switch_in_minigame");
  assert.strictEqual(mini.key, "mmSwitchInMinigame");
  assert.strictEqual(q.length, 0);
  const ok = await switcher.sair(uid(1), db, { leaveForSwitch: async () => ({ left: true, scene: "nb" }) });
  assert.deepStrictEqual(ok, { ok: true, server_id: "jogo-1", saiu: true, cena: "nb" });
  assert.deepStrictEqual(q[0][1], [uid(1), "jogo-1"]);
  assert.match(q[0][0], /DELETE FROM public\.mm_player_server/);
});

test("leaveForSwitch: anota o lugar, fecha com MOVED, solta a sala e grava tudo ANTES de responder", async () => {
  const mm = require("../../src/realtime/meuMundo");
  const presence = require("../../src/realtime/meuMundoPresence");
  const lastPlace = require("../../src/realtime/meuMundoLastPlace");
  const Life = require("../../src/services/MeuMundoLifeService");
  const order = [];
  const orig = { note: lastPlace.note, flush: lastPlace.flush, peek: Life.peek };
  lastPlace.note = (u, p) => order.push(["note", u, p.scene, p.x]);
  lastPlace.flush = async () => order.push(["flush"]);
  Life.peek = async (u) => order.push(["life", u]);
  try {
    presence._reset();
    const client = { sessionId: "s1", sent: [], send(t, p) { this.sent.push(t); }, leave(code) { order.push(["leave", code]); } };
    const room = {
      clients: [client],
      sim: new Map([["s1", { userId: uid(1), body: { x: 3, z: 4, facing: 0 } }]]),
      placeOf: (s) => ({ scene: "nb", nbId: 1, x: s.body.x, z: s.body.z, facing: 0, layout: 1 }),
      dropSession(sid) {
        order.push(["drop", sid]);
        this.sim.delete(sid);
      },
    };
    presence.claim(uid(1), room, "s1", "nb", 1);
    const r = await mm.leaveForSwitch(uid(1));
    assert.deepStrictEqual(r, { left: true, scene: "nb" });
    assert.deepStrictEqual(client.sent, ["server_switch"]);
    assert.strictEqual(presence.get(uid(1)), null);
    assert.deepStrictEqual(order, [["note", uid(1), "nb", 3], ["leave", 4011], ["drop", "s1"], ["flush"], ["life", uid(1)]]);
    // Quem não está em sala nenhuma: só grava (nada a fechar).
    order.length = 0;
    assert.deepStrictEqual(await mm.leaveForSwitch(uid(2)), { left: false, scene: null });
    assert.deepStrictEqual(order, [["flush"], ["life", uid(2)]]);
  } finally {
    Object.assign(lastPlace, { note: orig.note, flush: orig.flush });
    Life.peek = orig.peek;
    presence._reset();
  }
});
