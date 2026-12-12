// Contrato RPG v1 (A1): acréscimos do HUD — puro.
const test = require("node:test");
const assert = require("node:assert");
const { rpgHud, bar } = require("../../src/politics/simulator/hud");
const Career = require("../../src/politics/simulator/career");

const C = { levelBase: 50, levelMax: 50 };

test("hud RPG: XP do próximo nível, barras 0–1 e ranking com totais", () => {
  const car = Career.levelOf(130, C);
  const h = rpgHud({
    car, pos: { nacional: 3, uf: 1, cidade: 1, total_nacional: 40, total_uf: 5, total_cidade: 2 },
    user: { username: "alex", display_name: "Alex", avatar_url: null }, role: "prefeito", office: {},
    municipio: { nome: "Campinas", uf: "SP" }, popularity: 64.3, trust: null,
  });
  assert.strictEqual(h.role_label, "Prefeito(a)");
  assert.deepStrictEqual(h.place, { kind: "municipal", nome: "Campinas", uf: "SP", label: "Campinas – SP" });
  assert.strictEqual(h.xp_level_start, car.level_start_xp);
  assert.strictEqual(h.xp_next_level, car.next_level_xp);
  assert.ok(h.xp_next_level > 130 && h.xp_level_start <= 130);
  assert.ok(h.xp_progress > 0 && h.xp_progress < 1);
  assert.strictEqual(h.popularity_bar, 0.643);
  assert.strictEqual(h.trust_bar, null, "sem dado continua cinza");
  assert.deepStrictEqual(h.ranking, { scope: "nacional", position: 3, total: 40, uf: { position: 1, total: 5 }, cidade: { position: 1, total: 2 } });
  assert.strictEqual(h.player.display_name, "Alex");
});

test("hud RPG: governador mostra o ente; sem ranking nem usuário = null", () => {
  const h = rpgHud({
    car: Career.levelOf(0, C), pos: null, user: null, role: "governador",
    office: { ente: { cod: 35, uf: "SP", nome: "São Paulo", label: "Estado de São Paulo", esfera: "estadual" } },
    municipio: { nome: "Campinas", uf: "SP" }, popularity: null, trust: 50,
  });
  assert.strictEqual(h.role_label, "Governador(a)");
  assert.deepStrictEqual(h.place, { kind: "estadual", nome: "São Paulo", uf: "SP", label: "Estado de São Paulo" });
  assert.strictEqual(h.ranking, null);
  assert.strictEqual(h.player, null);
  assert.strictEqual(h.xp_level_start, 0);
  assert.strictEqual(h.trust_bar, 0.5);
});

test("hud RPG: nível máximo tem próximo nulo e progresso 1; barra limitada", () => {
  const car = Career.levelOf(10_000_000, C);
  const h = rpgHud({ car, pos: null, user: null, role: "presidente", office: {}, municipio: {}, popularity: 140, trust: -3 });
  assert.strictEqual(h.xp_next_level, null);
  assert.strictEqual(h.xp_progress, 1);
  assert.strictEqual(h.popularity_bar, 1);
  assert.strictEqual(h.trust_bar, 0);
  assert.strictEqual(bar("x"), null);
});
