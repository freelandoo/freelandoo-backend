// Servidores do jogo S5: lista de servidores (situação, recomendado, novo, amigos, último).
const test = require("node:test");
const assert = require("node:assert");

const svc = require("../../src/services/MeuMundoServerListService");

const NOW = Date.parse("2026-12-15T12:00:00Z");
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const srv = (id, jogadores, extra = {}) => ({
  id, nome: `Servidor ${id}`, url_publica: `https://${id}.example`, status: "on",
  jogadores, vaga_publica: 1500, criado_em: ago(600), ...extra,
});

test("situação: Tranquilo < 50 %, Movimentado < 85 %, senão Lotado", () => {
  assert.strictEqual(svc.situacao(0, 1500), "tranquilo");
  assert.strictEqual(svc.situacao(749, 1500), "tranquilo");
  assert.strictEqual(svc.situacao(750, 1500), "movimentado");
  assert.strictEqual(svc.situacao(1274, 1500), "movimentado");
  assert.strictEqual(svc.situacao(1275, 1500), "lotado");
  assert.strictEqual(svc.situacao(1500, 1500), "lotado");
  assert.strictEqual(svc.situacao(1580, 1500), "lotado"); // vaga de convite em uso
  assert.strictEqual(svc.situacao(0, 0), "lotado"); // sem vaga pública
  assert.strictEqual(svc.situacao(null, 1500), "tranquilo");
});

test("recomendado: o mais vazio com ao menos 10 %; ignora lotado; empate = menor id", () => {
  assert.strictEqual(svc.recomendado([srv("a", 900), srv("b", 300), srv("c", 20)]), "b");
  assert.strictEqual(svc.recomendado([srv("a", 1400), srv("b", 1300)]), null); // todos lotados
  assert.strictEqual(svc.recomendado([srv("a", 1400), srv("b", 800)]), "b");
  assert.strictEqual(svc.recomendado([srv("b", 300), srv("a", 300)]), "a");
  assert.strictEqual(svc.recomendado([]), null);
});

test("recomendado: todos abaixo de 10 % = o que tem mais gente (junta os jogadores)", () => {
  assert.strictEqual(svc.recomendado([srv("a", 10), srv("b", 140), srv("c", 0)]), "b");
  assert.strictEqual(svc.recomendado([srv("a", 0), srv("b", 0)]), "a");
  // um vazio novo ao lado de um movimentado: vai para o movimentado (não deserto)
  assert.strictEqual(svc.recomendado([srv("jogo-1", 1000), srv("jogo-2", 0)]), "jogo-1");
});

test("montarLista: novo só < 30 min e com mais de um servidor; draining some", () => {
  const um = svc.montarLista([srv("a", 10, { criado_em: ago(5) })], NOW);
  assert.strictEqual(um[0].novo, false);
  const lista = svc.montarLista([
    srv("a", 900),
    srv("b", 10, { criado_em: ago(29) }),
    srv("c", 10, { criado_em: ago(31) }),
    srv("d", 10, { status: "draining" }),
  ], NOW);
  assert.deepStrictEqual(lista.map((s) => [s.id, s.novo, s.recomendado, s.situacao]), [
    ["a", false, true, "movimentado"],
    ["b", true, false, "tranquilo"],
    ["c", false, false, "tranquilo"],
  ]);
});

test("projetar: campos públicos exatos; amigos só número; último só se está no ar", () => {
  const lista = svc.montarLista([srv("a", 900), srv("b", 10)], NOW);
  const out = svc.projetar(lista, { amigos: { a: 2, z: 9 }, ultimo: "b" });
  assert.deepStrictEqual(out, {
    servers: [
      { id: "a", nome: "Servidor a", url: "https://a.example", situacao: "movimentado", recomendado: true, novo: false, ultimo: false, amigos: 2 },
      { id: "b", nome: "Servidor b", url: "https://b.example", situacao: "tranquilo", recomendado: false, novo: false, ultimo: true, amigos: 0 },
    ],
    recomendado: "a",
    ultimo: "b",
  });
  assert.strictEqual(svc.projetar(lista, { ultimo: "fora" }).ultimo, null);
  assert.deepStrictEqual(svc.projetar([]), { servers: [], recomendado: null, ultimo: null });
});

function fakeDb(online, jogador = []) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM public\.mm_game_server/.test(sql)) return { rows: online.map((r) => ({ ...r, agora: NOW })) };
      return { rows: jogador };
    },
  };
}

test("listar: sem servidor no ar = lista vazia e nenhuma consulta do jogador", async () => {
  svc._resetCache();
  const db = fakeDb([]);
  assert.deepStrictEqual(await svc.listar("u1", { db }), { servers: [], recomendado: null, ultimo: null });
  assert.strictEqual(db.calls.length, 1);
});

test("listar: cache de 3 s na parte comum; a do jogador vai sempre ao banco", async () => {
  svc._resetCache();
  let t = 1000;
  const clock = () => t;
  const db = fakeDb([srv("a", 900), srv("b", 10)], [
    { k: "ultimo", server_id: "b", n: 0 },
    { k: "amigos", server_id: "a", n: 3 },
  ]);
  const r1 = await svc.listar("u1", { db, clock });
  assert.strictEqual(r1.ultimo, "b");
  assert.strictEqual(r1.servers[0].amigos, 3);
  assert.deepStrictEqual(db.calls[1].params, ["u1", ["a", "b"]]);
  t += 2999;
  await Promise.all([svc.listar("u2", { db, clock }), svc.listar("u3", { db, clock })]);
  assert.strictEqual(db.calls.filter((c) => /mm_game_server/.test(c.sql)).length, 1);
  t += 2;
  await svc.listar("u1", { db, clock });
  assert.strictEqual(db.calls.filter((c) => /mm_game_server/.test(c.sql)).length, 2);
  svc._resetCache();
});
