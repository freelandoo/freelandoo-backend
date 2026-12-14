// Eventos (mig 763) — regras puras do catálogo e normalização do Mapas Culturais.
const test = require("node:test");
const assert = require("node:assert/strict");
const Cat = require("../../src/utils/eventCategories");
const mapas = require("../../src/integrations/events/mapasCulturais");

test("categorias: chaves únicas e 'free' é virtual", () => {
  const keys = Cat.CATEGORIES.map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(Cat.CATEGORIES.length, 18);
  assert.equal(Cat.isCategory("free"), false);
  assert.equal(Cat.isCategory("music"), true);
});

test("linguagem do Mapas → categoria", () => {
  assert.equal(Cat.categoryFromTerms(["Música Popular"]).category, "music");
  assert.equal(Cat.categoryFromTerms(["Cinema"]).category, "cinema");
  assert.deepEqual(Cat.categoryFromTerms(["Dança"]), { category: "theater", subcategory: "danca" });
  assert.equal(Cat.categoryFromTerms(["Livro e Literatura"]).category, "education");
  assert.equal(Cat.categoryFromTerms(["Rádio"]).category, "community");
  assert.equal(Cat.categoryFromTerms([]).category, "community");
});

test("preço: só dinheiro conta, nunca chuta", () => {
  assert.deepEqual(Cat.parsePrice("Gratuito"), { is_free: true, price_min_cents: 0 });
  assert.deepEqual(Cat.parsePrice("Entrada franca"), { is_free: true, price_min_cents: 0 });
  assert.deepEqual(Cat.parsePrice("R$ 20,00 (inteira) / R$ 10,00 (meia)"), { is_free: false, price_min_cents: 1000 });
  assert.deepEqual(Cat.parsePrice("30 reais"), { is_free: false, price_min_cents: 3000 });
  assert.deepEqual(Cat.parsePrice("Gratuito — doe 1 kg de alimento"), { is_free: true, price_min_cents: 0 });
  assert.deepEqual(Cat.parsePrice("Consulte"), { is_free: null, price_min_cents: null });
  assert.deepEqual(Cat.parsePrice(""), { is_free: null, price_min_cents: null });
});

test("períodos em horário de Brasília", () => {
  // Segunda, 14/12/2026 15:00 BRT = 18:00Z
  const now = new Date("2026-12-14T18:00:00Z");
  const today = Cat.periodRange("today", now);
  assert.equal(today.to.toISOString(), "2026-12-15T03:00:00.000Z");
  const tom = Cat.periodRange("tomorrow", now);
  assert.equal(tom.from.toISOString(), "2026-12-15T03:00:00.000Z");
  assert.equal(tom.to.toISOString(), "2026-12-16T03:00:00.000Z");
  const wk = Cat.periodRange("weekend", now);
  assert.equal(wk.from.toISOString(), "2026-12-18T21:00:00.000Z"); // sexta 18h
  assert.equal(wk.to.toISOString(), "2026-12-21T03:00:00.000Z"); // fim do domingo
  const week = Cat.periodRange("week", now);
  assert.equal(week.to.toISOString(), "2026-12-21T03:00:00.000Z");
  const month = Cat.periodRange("month", now);
  assert.equal(month.to.toISOString(), "2027-01-01T03:00:00.000Z");
  const next = Cat.periodRange("next_month", now);
  assert.equal(next.from.toISOString(), "2027-01-01T03:00:00.000Z");
  assert.equal(next.to.toISOString(), "2027-02-01T03:00:00.000Z");
  const custom = Cat.periodRange("custom", now, { from: "2026-12-20", to: "2026-12-20" });
  assert.equal(custom.from.toISOString(), "2026-12-20T03:00:00.000Z");
  assert.equal(custom.to.toISOString(), "2026-12-21T03:00:00.000Z");
  assert.equal(Cat.periodRange("custom", now, { from: "2026-12-20", to: "2026-12-01" }), null);
  assert.equal(Cat.periodRange("custom", now, { from: "x", to: "y" }), null);
  // domingo à noite: fim de semana = agora até o fim do dia
  const sun = new Date("2026-12-20T22:00:00Z");
  assert.equal(Cat.periodRange("weekend", sun).to.toISOString(), "2026-12-21T03:00:00.000Z");
});

test("distância", () => {
  const km = Cat.distanceKm(-23.55, -46.63, -22.9, -43.2); // SP → RJ
  assert.ok(km > 350 && km < 370, String(km));
});

test("normalize: agrupa ocorrências por evento × espaço e lê o espaço", () => {
  const rows = [
    { event_id: 10, name: "Show na Praça", shortDescription: "Banda", classificacaoEtaria: "Livre",
      terms: { linguagem: ["Música"], tag: ["ao ar livre"] }, owner: { name: "Prefeitura" },
      "@files:avatar.avatarBig": { url: "https://x.gov.br/a.jpg" },
      starts_on: "2026-12-20", starts_at: "19:00:00", ends_at: "21:00:00",
      rule: { price: "Gratuito", spaceId: 5 }, space: { id: 5 } },
    { event_id: 10, name: "Show na Praça", starts_on: "2026-12-21", starts_at: "19:00:00", ends_at: "18:00:00",
      rule: { price: "Gratuito", spaceId: 5 }, space: { id: 5 } },
    { event_id: 11, name: "Sem espaço", starts_on: "2026-12-20", starts_at: "10:00:00", rule: {} },
  ];
  const spaces = new Map([[5, { id: 5, name: "Praça", En_Municipio: "Recife", En_Estado: "pe",
    location: { latitude: "-8.05", longitude: "-34.88" }, endereco: "Rua da Aurora, 463" }]]);
  const out = mapas.normalize(rows, spaces, { categoryFromTerms: Cat.categoryFromTerms, parsePrice: Cat.parsePrice, baseUrl: "https://m.gov.br" });
  assert.equal(out.length, 1);
  const ev = out[0];
  assert.equal(ev.external_id, "10:5");
  assert.equal(ev.category, "music");
  assert.equal(ev.is_free, true);
  assert.equal(ev.occurrences.length, 2);
  assert.equal(ev.occurrences[0].starts_at.toISOString(), "2026-12-20T22:00:00.000Z");
  assert.equal(ev.occurrences[0].ends_at.toISOString(), "2026-12-21T00:00:00.000Z");
  assert.equal(ev.occurrences[1].ends_at, null); // fim antes do início = desconhecido
  assert.equal(ev.venue.uf, "PE");
  assert.equal(ev.venue.municipio, "Recife");
  assert.equal(ev.external_url, "https://m.gov.br/evento/10/");
});

test("normalize: url que não é http some", () => {
  const rows = [{ event_id: 1, name: "X", site: "javascript:alert(1)", starts_on: "2026-12-20", starts_at: "10:00", space: { id: 2 }, rule: {} }];
  const out = mapas.normalize(rows, new Map(), { categoryFromTerms: Cat.categoryFromTerms, parsePrice: Cat.parsePrice, baseUrl: "https://m" });
  assert.equal(out[0].site_url, null);
  assert.equal(out[0].venue, null);
});
