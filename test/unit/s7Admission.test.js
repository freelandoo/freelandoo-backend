// Servidores do jogo S7: limite de entrada (vaga pública) e vaga de convite.
const test = require("node:test");
const assert = require("node:assert");

const adm = require("../../src/realtime/meuMundoAdmission");
const invites = require("../../src/services/MeuMundoServerInviteService");
// S8: emitir também avisa no sino (banco de verdade); aqui não.
require("../../src/services/NotificationService").notifyMmServerInvite = async () => null;

const KEY = "chave-de-teste";
const NOW = Date.parse("2026-12-15T12:00:00Z");
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function setup({ pub = 3, conv = 2, inside = [] } = {}) {
  adm._reset();
  process.env.MM_INVITE_SECRET = KEY;
  const set = new Set(inside);
  adm.configure({ serverId: "jogo-1", insideFn: () => [...set], vagaPublica: pub, vagaConvite: conv });
  return set;
}

test("sem GAME_SERVER_ID (não configurado): ninguém é barrado, convite não existe", () => {
  adm._reset();
  for (let i = 0; i < 5000; i++) assert.strictEqual(adm.admit(uid(i), NOW), null);
  assert.strictEqual(adm.status(), null);
  assert.strictEqual(adm.acceptInvite(uid(1), "x.y", NOW).code, "no_game_server");
});

test("público entra até vaga_publica; o seguinte recebe server_full (503 + chave i18n)", () => {
  setup({ pub: 3, conv: 2 });
  assert.strictEqual(adm.admit(uid(1), NOW), null);
  assert.strictEqual(adm.admit(uid(2), NOW), null);
  assert.strictEqual(adm.admit(uid(3), NOW), null);
  const no = adm.admit(uid(4), NOW);
  assert.strictEqual(no.statusCode, 503);
  assert.strictEqual(no.code, "server_full");
  assert.strictEqual(no.key, "mmServerFull");
  assert.ok(no.error.length > 10);
  assert.strictEqual(adm.status(NOW).jogadores, 3);
});

test("quem já está dentro (ou tem reserva) passa: troca de sala não conta de novo", () => {
  const inside = setup({ pub: 2, conv: 0, inside: [uid(1), uid(2)] });
  assert.strictEqual(adm.admit(uid(1), NOW), null);
  assert.strictEqual(adm.admit(uid(3), NOW).code, "server_full");
  inside.delete(uid(2)); // saiu do jogo
  assert.strictEqual(adm.admit(uid(3), NOW), null);
  assert.strictEqual(adm.admit(uid(3), NOW + 1000), null); // reserva renovada, não ocupa 2 vagas
  assert.strictEqual(adm.status(NOW + 1000).jogadores, 2);
});

test("reserva pública vence em 30 s; ao conectar ela some da conta (sem contar duas vezes)", () => {
  const inside = setup({ pub: 1, conv: 0 });
  assert.strictEqual(adm.admit(uid(1), NOW), null);
  assert.strictEqual(adm.admit(uid(2), NOW + 1000).code, "server_full");
  assert.strictEqual(adm.admit(uid(2), NOW + adm.PUBLIC_HOLD_MS + 1), null); // a do 1 venceu
  inside.add(uid(2));
  assert.strictEqual(adm.status(NOW + adm.PUBLIC_HOLD_MS + 2).jogadores, 1);
});

test("convite: token assinado, 10 min, para aquele amigo e aquele servidor", () => {
  setup();
  const { token } = adm.issueInvite({ serverId: "jogo-1", from: uid(1), to: uid(9), now: NOW, key: KEY });
  assert.strictEqual(adm.verifyInvite(token, { serverId: "jogo-1", userId: uid(9), now: NOW, key: KEY }).ok, true);
  assert.strictEqual(adm.verifyInvite(token, { serverId: "jogo-1", userId: uid(8), now: NOW, key: KEY }).reason, "not_for_you");
  assert.strictEqual(adm.verifyInvite(token, { serverId: "jogo-2", userId: uid(9), now: NOW, key: KEY }).reason, "other_server");
  assert.strictEqual(adm.verifyInvite(token, { serverId: "jogo-1", userId: uid(9), now: NOW + adm.INVITE_TTL_MS, key: KEY }).reason, "expired");
  assert.strictEqual(adm.verifyInvite(token, { serverId: "jogo-1", userId: uid(9), now: NOW, key: "outra" }).reason, "invalid");
  const [body, sig] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ v: 1, s: "jogo-1", f: uid(1), t: uid(7), e: NOW + 1e6 })).toString("base64url");
  assert.strictEqual(adm.verifyInvite(`${forged}.${sig}`, { serverId: "jogo-1", userId: uid(7), now: NOW, key: KEY }).reason, "invalid");
  assert.strictEqual(adm.verifyInvite(`${body}`, { serverId: "jogo-1", now: NOW, key: KEY }).reason, "invalid");
  assert.strictEqual(adm.verifyInvite(null, { key: KEY }).reason, "invalid");
});

test("convidado entra além da vaga pública até pública + convite; depois server_full_invite", () => {
  const inside = setup({ pub: 2, conv: 2, inside: [uid(1), uid(2)] });
  const tok = (to) => adm.issueInvite({ serverId: "jogo-1", from: uid(1), to, now: NOW }).token;
  assert.strictEqual(adm.admit(uid(3), NOW).code, "server_full"); // sem convite
  const a = adm.acceptInvite(uid(3), tok(uid(3)), NOW);
  assert.strictEqual(a.ok, true);
  assert.ok(a.reservada_ate);
  assert.strictEqual(adm.admit(uid(3), NOW + 1000), null); // entra com a vaga reservada
  inside.add(uid(3));
  assert.strictEqual(adm.acceptInvite(uid(4), tok(uid(4)), NOW).ok, true);
  inside.add(uid(4));
  const no = adm.acceptInvite(uid(5), tok(uid(5)), NOW);
  assert.strictEqual(no.code, "server_full_invite");
  assert.strictEqual(no.key, "mmServerFullInvite");
  assert.strictEqual(adm.admit(uid(5), NOW).code, "server_full");
});

test("vaga de convite reservada por 60 s; vencida, a porta volta a recusar", () => {
  setup({ pub: 1, conv: 1, inside: [uid(1)] });
  const { token } = adm.issueInvite({ serverId: "jogo-1", from: uid(1), to: uid(2), now: NOW });
  assert.strictEqual(adm.acceptInvite(uid(2), token, NOW).ok, true);
  // A reserva ocupa a vaga de convite: outro convidado não cabe.
  const t3 = adm.issueInvite({ serverId: "jogo-1", from: uid(1), to: uid(3), now: NOW }).token;
  assert.strictEqual(adm.acceptInvite(uid(3), t3, NOW + 1000).code, "server_full_invite");
  assert.strictEqual(adm.admit(uid(2), NOW + adm.INVITE_HOLD_MS + 1).code, "server_full");
  assert.strictEqual(adm.acceptInvite(uid(3), t3, NOW + adm.INVITE_HOLD_MS + 1).ok, true);
});

test("convite com reserva pública já feita não ocupa duas vagas", () => {
  setup({ pub: 1, conv: 1 });
  assert.strictEqual(adm.admit(uid(1), NOW), null); // reserva pública
  const { token } = adm.issueInvite({ serverId: "jogo-1", from: uid(9), to: uid(1), now: NOW });
  assert.strictEqual(adm.acceptInvite(uid(1), token, NOW).ok, true);
  assert.strictEqual(adm.status(NOW).jogadores, 1);
});

test("vagas relidas do banco: setLimits troca; valor inválido mantém", () => {
  setup({ pub: 1, conv: 0 });
  adm.setLimits({ vagaPublica: 150, vagaConvite: 10 });
  assert.deepStrictEqual([adm.status(NOW).vaga_publica, adm.status(NOW).vaga_convite], [150, 10]);
  adm.setLimits({ vagaPublica: "x", vagaConvite: -1 });
  assert.deepStrictEqual([adm.status(NOW).vaga_publica, adm.status(NOW).vaga_convite], [150, 10]);
});

test("emitir convite: precisa estar dentro e ser amigo (seguimento mútuo)", async () => {
  setup({ inside: [uid(1)] });
  const db = { query: async (sql, [a, b]) => ({ rows: [{ amigos: a === uid(1) && b === uid(2) }] }) };
  assert.strictEqual((await invites.emitir(uid(3), { to: uid(2) }, db)).code, "invite_not_inside");
  assert.strictEqual((await invites.emitir(uid(1), { to: uid(1) }, db)).code, "invite_bad_target");
  assert.strictEqual((await invites.emitir(uid(1), { to: "abc" }, db)).code, "invite_bad_target");
  assert.strictEqual((await invites.emitir(uid(1), { to: uid(5) }, db)).code, "invite_not_friend");
  const ok = await invites.emitir(uid(1), { to: uid(2) }, db);
  assert.strictEqual(ok.server_id, "jogo-1");
  assert.ok(ok.token && ok.expira_em);
  assert.strictEqual((await invites.aceitar(uid(2), { token: ok.token })).ok, true);
  adm._reset();
  assert.strictEqual((await invites.emitir(uid(1), { to: uid(2) }, db)).code, "no_game_server");
});
