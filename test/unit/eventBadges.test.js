// Eventos E10 — selos por contagem (só o visível na vitrine conta).
const test = require("node:test");
const assert = require("node:assert/strict");
const B = require("../../src/utils/eventBadges");

const it = (category, municipio = "Fortaleza", extra = {}) => ({ category, municipio, uf: "CE", ...extra });

test("levelOf: limites inclusivos", () => {
  assert.equal(B.levelOf(9, [10, 25, 50]), 0);
  assert.equal(B.levelOf(10, [10, 25, 50]), 1);
  assert.equal(B.levelOf(50, [10, 25, 50]), 3);
});

test("Cinéfilo = 10 filmes vistos; oculto não conta", () => {
  const movies = Array.from({ length: 10 }, (_, i) => ({ id_movie: i }));
  assert.equal(B.badgesOf([], movies).find((b) => b.key === "cinephile").tier, "bronze");
  movies[0].hidden = true;
  assert.equal(B.badgesOf([], movies).find((b) => b.key === "cinephile"), undefined);
});

test("categoria, explorador e crítico", () => {
  const items = [it("music", "A"), it("music", "B"), it("music", "C", { review: "bom" }), it("theater")];
  const b = B.badgesOf(items, []);
  assert.ok(b.find((x) => x.key === "cat:music" && x.level === 1 && x.next === 10));
  assert.ok(b.find((x) => x.key === "explorer"));
  assert.equal(b.find((x) => x.key === "critic"), undefined);
  assert.equal(b.find((x) => x.key === "cat:theater"), undefined);
});

test("item oculto ou removido não conta", () => {
  const items = [it("music"), it("music", "F", { hidden: true }), it("music", "F", { removed: true })];
  assert.equal(B.badgesOf(items, []).length, 0);
});
