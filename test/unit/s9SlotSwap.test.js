// Servidores do jogo S9: troca de vaga (pedido, ondas de aviso, aceite com corrida,
// vaga guardada 30 s, recompensa, limite por dia e expiração em 5 min).
const test = require("node:test");
const assert = require("node:assert");

const adm = require("../../src/realtime/meuMundoAdmission");
const bridge = require("../../src/realtime/gameBridge");
const swap = require("../../src/services/MeuMundoSlotSwapService");

const { SQL } = swap;
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const REQ = uid(100); // quem pede (está no jogo-2)
const FRIEND = uid(1); // o amigo, dentro do jogo-1 (cheio)

/** Banco de mentira: guarda os pedidos e responde às consultas do serviço. */
function fakeDb({ friends = true, pedidosHoje = 0, aceitesHoje = 0, origem = { id: "jogo-2", nome: "Jogo 2" } } = {}) {
  const rows = new Map();
  let seq = 0;
  const titles = new Map();
  const calls = [];
  const db = {
    rows,
    titles,
    calls,
    async query(sql, args = []) {
      calls.push(sql);
      if (/AS amigos/.test(sql)) return { rows: [{ amigos: friends }] };
      if (/SELECT username/.test(sql)) return { rows: [{ username: args[0] === REQ ? "bia" : args[0] === FRIEND ? "caio" : "dani" }] };
      if (sql === SQL.bootClean || sql === SQL.closeStale || sql === SQL.expire) {
        if (sql === SQL.expire) for (const r of rows.values()) if (r.status === "aberto" && r.exp <= Date.now()) r.status = "expirado";
        return { rows: [] };
      }
      if (sql === SQL.openOf) return { rows: [...rows.values()].filter((r) => r.pedido_por === args[0] && r.status === "aberto").map((r) => ({ id: r.id, servidor_alvo: r.alvo, expira_em: new Date(r.exp), vencido: r.exp <= Date.now() })) };
      if (sql === SQL.countDay) return { rows: [{ pedidos: pedidosHoje, aceites: aceitesHoje }] };
      if (sql === SQL.origin) return { rows: origem ? [origem] : [] };
      if (sql === SQL.insert) {
        const id = `aaaaaaaa-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
        const exp = Date.now() + args[4] * 1000;
        rows.set(id, { id, pedido_por: args[0], amigo: args[1], alvo: args[2], origem: args[3], status: "aberto", exp });
        return { rows: [{ id, expira_em: new Date(exp) }] };
      }
      if (sql === SQL.accept) {
        // Como o Postgres: o UPDATE condicional só vale uma vez.
        await new Promise((r) => setImmediate(r));
        const r = rows.get(args[0]);
        if (!r || r.status !== "aberto" || r.exp <= Date.now() || r.alvo !== args[2]) return { rows: [] };
        r.status = "aceito";
        r.aceito_por = args[1];
        return { rows: [{ pedido_por: r.pedido_por, amigo: r.amigo, servidor_origem: r.origem }] };
      }
      if (sql === SQL.reopen) {
        const r = rows.get(args[0]);
        if (r && r.status === "aceito") r.status = "aberto";
        return { rows: [] };
      }
      if (sql === SQL.cancelMine) {
        const r = rows.get(args[0]);
        if (!r || r.pedido_por !== args[1] || r.status !== "aberto") return { rows: [] };
        r.status = "cancelado";
        return { rows: [{ id: r.id }] };
      }
      if (sql === SQL.server) return { rows: [{ id: args[0], nome: "Jogo 2", url_publica: "http://127.0.0.1:4002" }] };
      if (sql === SQL.title) {
        const k = `${args[0]}|${args[1]}`;
        titles.set(k, (titles.get(k) || 0) + 1);
        return { rows: [{ vezes: titles.get(k) }] };
      }
      if (sql === SQL.titles) return { rows: [...titles.keys()].filter((k) => k.startsWith(args[0])).map((k) => ({ titulo: k.split("|")[1], origem: "troca_de_vaga", vezes: titles.get(k), desde: new Date() })) };
      throw new Error(`consulta inesperada: ${sql.slice(0, 60)}`);
    },
  };
  return db;
}

/** Salas de mentira: quem está dentro, parado/sozinho e quem está em luta/minijogo. */
function fakeRealtime(people) {
  const sent = [];
  return {
    sent,
    swapCandidates(exclude = []) {
      const skip = new Set(exclude.map(String));
      return people.filter((p) => !p.busy && !skip.has(p.id)).map((p) => ({ userId: p.id, first: !!p.first }));
    },
    sendToPlayer(u, type, payload) {
      sent.push({ u, type, payload });
      return true;
    },
  };
}

function setup({ inside, vagaPublica = 3 } = {}) {
  adm._reset();
  swap._reset();
  process.env.MM_INVITE_SECRET = "chave-de-teste";
  delete process.env.MM_SWAP_REWARD;
  delete process.env.MM_SWAP_DAILY_LIMIT;
  const ids = inside || [FRIEND, uid(2), uid(3)];
  adm.configure({ serverId: "jogo-1", nome: "Jogo 1", insideFn: () => ids, vagaPublica, vagaConvite: 0 });
  return ids;
}

function withBridge(fn) {
  const delivered = [];
  const orig = bridge.deliver;
  bridge.deliver = (u, t, p) => delivered.push({ u, t, p });
  return Promise.resolve(fn(delivered)).finally(() => {
    bridge.deliver = orig;
  });
}

const PEOPLE = [
  { id: FRIEND, first: true },
  { id: uid(2), first: true }, // parado
  { id: uid(3), first: false }, // andando
  { id: uid(4), first: true, busy: true }, // em luta / minijogo
];

test("sem GAME_SERVER_ID: troca não liga (409 no_game_server)", async () => {
  adm._reset();
  swap._reset();
  const out = await swap.pedir(REQ, { amigo: FRIEND }, fakeDb(), fakeRealtime(PEOPLE));
  assert.strictEqual(out.statusCode, 409);
  assert.strictEqual(out.code, "no_game_server");
  const a = await swap.aceitar(uid(2), "x", fakeDb(), fakeRealtime(PEOPLE));
  assert.strictEqual(a.code, "no_game_server");
});

test("pedido: só com o servidor lotado, o amigo dentro e amizade mútua", async () => {
  setup({ vagaPublica: 10 });
  const rt = fakeRealtime(PEOPLE);
  assert.strictEqual((await swap.pedir(REQ, { amigo: FRIEND }, fakeDb(), rt)).code, "swap_not_needed");
  setup();
  assert.strictEqual((await swap.pedir(REQ, { amigo: uid(9) }, fakeDb(), rt)).code, "swap_friend_not_here");
  assert.strictEqual((await swap.pedir(REQ, { amigo: "x" }, fakeDb(), rt)).code, "swap_bad_friend");
  assert.strictEqual((await swap.pedir(FRIEND, { amigo: uid(2) }, fakeDb(), rt)).code, "swap_already_inside");
  assert.strictEqual((await swap.pedir(REQ, { amigo: FRIEND }, fakeDb({ friends: false }), rt)).code, "swap_not_friend");
  assert.strictEqual((await swap.pedir(REQ, { amigo: FRIEND }, fakeDb({ pedidosHoje: 3 }), rt)).code, "swap_daily_limit");
  process.env.MM_SWAP_DAILY_LIMIT = "0";
  assert.strictEqual((await swap.pedir(REQ, { amigo: FRIEND }, fakeDb(), rt)).code, "swap_disabled");
  delete process.env.MM_SWAP_DAILY_LIMIT;
});

test("pedido: 1ª onda só a quem está parado ou sozinho; nunca em luta, nem quem pediu ou o amigo", async () => {
  setup();
  const rt = fakeRealtime(PEOPLE);
  const db = fakeDb();
  const out = await swap.pedir(REQ, { amigo: FRIEND }, db, rt);
  assert.strictEqual(out.status, "aberto");
  assert.strictEqual(out.avisados, 1);
  assert.deepStrictEqual(rt.sent.map((s) => s.u), [uid(2)]);
  const p = rt.sent[0].payload;
  assert.strictEqual(rt.sent[0].type, "slot_swap_request");
  assert.strictEqual(p.key, "mmSlotSwapRequest");
  assert.strictEqual(p.text, "bia quer entrar neste servidor para jogar com caio. Aceita trocar de servidor para liberar a vaga?");
  assert.deepStrictEqual(p.vars, { nome: "bia", amigo: "caio" });
  assert.deepStrictEqual(p.destino, { server_id: "jogo-2", server_nome: "Jogo 2" });
  assert.strictEqual(p.recompensa.id, "bom_vizinho");
  assert.strictEqual(p.recompensa.key, "mmTitleGoodNeighbor");
  assert.strictEqual(p.recompensa.aviso.key, "mmSlotSwapRewardTitle");
  // Pedir de novo = o mesmo pedido (idempotente), sem novo aviso.
  const again = await swap.pedir(REQ, { amigo: FRIEND }, db, rt);
  assert.strictEqual(again.id, out.id);
  assert.strictEqual(rt.sent.length, 1);
  // Próxima onda (45 s depois): quem anda também recebe; o de luta nunca.
  await swap.tick(Date.now() + swap.WAVE_MS + 1);
  assert.deepStrictEqual(rt.sent.map((s) => s.u), [uid(2), uid(3)]);
});

test("recompensa desligável: MM_SWAP_REWARD=off → pedido sem recompensa e aceite sem título", async () => {
  setup();
  process.env.MM_SWAP_REWARD = "off";
  const rt = fakeRealtime(PEOPLE);
  const db = fakeDb();
  const out = await swap.pedir(REQ, { amigo: FRIEND }, db, rt);
  assert.strictEqual(rt.sent[0].payload.recompensa, null);
  const sw = { sair: async () => ({ ok: true, saiu: true }) };
  await withBridge(async () => {
    const a = await swap.aceitar(uid(2), out.id, db, rt, sw);
    assert.strictEqual(a.ok, true);
    assert.strictEqual(a.recompensa, null);
    assert.strictEqual(db.titles.size, 0);
  });
  delete process.env.MM_SWAP_REWARD;
});

test("corrida: dois aceites ao mesmo tempo → só um vale; vaga guardada 30 s para quem pediu", async () => {
  setup();
  const rt = fakeRealtime(PEOPLE);
  const db = fakeDb();
  const out = await swap.pedir(REQ, { amigo: FRIEND }, db, rt);
  // Lotado: quem pediu não entra pela porta pública.
  assert.strictEqual(adm.admit(REQ).code, "server_full");
  const saidas = [];
  const sw = { sair: async (u) => (saidas.push(u), { ok: true, saiu: true }) };
  await withBridge(async (delivered) => {
    const [a, b] = await Promise.all([swap.aceitar(uid(2), out.id, db, rt, sw), swap.aceitar(uid(3), out.id, db, rt, sw)]);
    const oks = [a, b].filter((x) => x.ok);
    const taken = [a, b].filter((x) => x.code === "swap_taken");
    assert.strictEqual(oks.length, 1);
    assert.strictEqual(taken.length, 1);
    assert.deepStrictEqual(saidas, [uid(2)]);
    const ok = oks[0];
    assert.strictEqual(ok.destino.server_id, "jogo-2");
    assert.strictEqual(ok.destino.endpoint, "ws://127.0.0.1:4002/mm-ws");
    assert.ok(ok.destino.token);
    // O convite vale no jogo-2 para quem aceitou.
    assert.strictEqual(adm.verifyInvite(ok.destino.token, { serverId: "jogo-2", userId: uid(2) }).ok, true);
    assert.deepStrictEqual(
      { id: ok.recompensa.id, key: ok.recompensa.key, text: ok.recompensa.text, vezes: ok.recompensa.vezes },
      { id: "bom_vizinho", key: "mmTitleGoodNeighbor", text: "Bom vizinho", vezes: 1 },
    );
    // Quem pediu passa pela porta (vaga guardada acima do limite) e foi avisado pela ponte.
    assert.strictEqual(adm.admit(REQ), null);
    const ready = delivered.find((d) => d.t === "slot_swap_ready");
    assert.strictEqual(ready.u, REQ);
    assert.strictEqual(ready.p.key, "mmSlotSwapReady");
    assert.deepStrictEqual(ready.p.vars, { nome: "dani", servidor: "Jogo 1" });
    // O pedido fechou para os avisados; aceitar de novo = não está mais aberto.
    assert.ok(rt.sent.some((s) => s.type === "slot_swap_closed" && s.payload.motivo === "aceito"));
    assert.strictEqual((await swap.aceitar(uid(3), out.id, db, rt, sw)).code, "swap_not_found");
  });
  assert.strictEqual(db.rows.get(out.id).status, "aceito");
  assert.strictEqual(db.rows.get(out.id).aceito_por, uid(2));
  const t = await swap.titulos(uid(2), db);
  assert.strictEqual(t.titulos[0].id, "bom_vizinho");
  assert.strictEqual(t.titulos[0].text, "Bom vizinho");
});

test("corrida no banco: memória perdida (outro aceite já gravado) → swap_taken, ninguém sai", async () => {
  setup();
  const rt = fakeRealtime(PEOPLE);
  const db = fakeDb();
  const out = await swap.pedir(REQ, { amigo: FRIEND }, db, rt);
  db.rows.get(out.id).status = "aceito"; // outro aceite já valeu no banco
  const saidas = [];
  const sw = { sair: async (u) => (saidas.push(u), { ok: true }) };
  const a = await swap.aceitar(uid(2), out.id, db, rt, sw);
  assert.strictEqual(a.code, "swap_taken");
  assert.deepStrictEqual(saidas, []);
  assert.strictEqual(adm.admit(REQ).code, "server_full");
});

test("aceite: em luta/minijogo não troca; quem pediu e o amigo não aceitam; limite diário", async () => {
  setup({ inside: [FRIEND, uid(2), uid(3), uid(4)], vagaPublica: 4 });
  const rt = fakeRealtime(PEOPLE);
  const out = await swap.pedir(REQ, { amigo: FRIEND }, fakeDb(), rt);
  const sw = { sair: async () => ({ ok: true }) };
  assert.strictEqual((await swap.aceitar(uid(4), out.id, fakeDb(), rt, sw)).code, "swap_busy");
  assert.strictEqual((await swap.aceitar(FRIEND, out.id, fakeDb(), rt, sw)).code, "swap_self");
  assert.strictEqual((await swap.aceitar(uid(50), out.id, fakeDb(), rt, sw)).code, "swap_not_inside");
  assert.strictEqual((await swap.aceitar(uid(2), out.id, fakeDb({ aceitesHoje: 3 }), rt, sw)).code, "swap_daily_limit");
  // Depois da recusa por limite o pedido continua aberto para outra pessoa.
  assert.strictEqual(swap._open().get(out.id).claimed, null);
});

test("aceite: se quem aceitou não consegue sair (minijogo no meio), a vaga guardada volta e o pedido reabre", async () => {
  setup();
  const rt = fakeRealtime(PEOPLE);
  const db = fakeDb();
  const out = await swap.pedir(REQ, { amigo: FRIEND }, db, rt);
  const sw = { sair: async () => ({ statusCode: 409, code: "switch_in_minigame", key: "mmSwitchInMinigame", error: "x" }) };
  const a = await swap.aceitar(uid(2), out.id, db, rt, sw);
  assert.strictEqual(a.code, "switch_in_minigame");
  assert.strictEqual(adm.admit(REQ).code, "server_full");
  assert.strictEqual(db.rows.get(out.id).status, "aberto");
  assert.strictEqual(swap._open().get(out.id).claimed, null);
});

test("expira em 5 min: quem pediu recebe a sugestão de chamar o amigo para o próprio servidor", async () => {
  setup();
  const rt = fakeRealtime(PEOPLE);
  const db = fakeDb();
  const out = await swap.pedir(REQ, { amigo: FRIEND }, db, rt);
  db.rows.get(out.id).exp = Date.now() - 1;
  swap._open().get(out.id).expiraAt = Date.now() - 1;
  await withBridge(async (delivered) => {
    await swap.tick(Date.now());
    const d = delivered.find((x) => x.t === "slot_swap_expired");
    assert.strictEqual(d.u, REQ);
    assert.strictEqual(d.p.key, "mmSlotSwapExpired");
    assert.strictEqual(d.p.text, "Ninguém aceitou trocar a tempo. Que tal chamar caio para o seu servidor?");
    assert.strictEqual(d.p.sugestao, "convidar_amigo");
    assert.deepStrictEqual(d.p.amigo, { id_user: FRIEND, nome: "caio" });
  });
  assert.strictEqual(db.rows.get(out.id).status, "expirado");
  assert.ok(rt.sent.some((s) => s.type === "slot_swap_closed" && s.payload.motivo === "expirado"));
  assert.strictEqual(swap._open().size, 0);
});

test("cancelar: só quem pediu; avisa quem tinha recebido", async () => {
  setup();
  const rt = fakeRealtime(PEOPLE);
  const db = fakeDb();
  const out = await swap.pedir(REQ, { amigo: FRIEND }, db, rt);
  assert.strictEqual((await swap.cancelar(uid(2), out.id, db, rt)).code, "swap_not_found");
  const c = await swap.cancelar(REQ, out.id, db, rt);
  assert.strictEqual(c.status, "cancelado");
  assert.ok(rt.sent.some((s) => s.type === "slot_swap_closed" && s.payload.motivo === "cancelado"));
  swap._reset();
  adm._reset();
});

test("configuração: recompensa e limite diário", () => {
  assert.strictEqual(swap.reward({}).id, "bom_vizinho");
  assert.strictEqual(swap.reward({ MM_SWAP_REWARD: "titulo" }).text, "Bom vizinho");
  assert.strictEqual(swap.reward({ MM_SWAP_REWARD: "off" }), null);
  assert.strictEqual(swap.reward({ MM_SWAP_REWARD: "nenhuma" }), null);
  assert.strictEqual(swap.dailyLimit({}), 3);
  assert.strictEqual(swap.dailyLimit({ MM_SWAP_DAILY_LIMIT: "5" }), 5);
  assert.strictEqual(swap.dailyLimit({ MM_SWAP_DAILY_LIMIT: "0" }), 0);
  assert.strictEqual(swap.dailyLimit({ MM_SWAP_DAILY_LIMIT: "x" }), 3);
});
