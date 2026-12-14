const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../../src/utils/eventManual");

const NOW = new Date("2026-12-14T12:00:00-03:00");
const BASE = "https://cdn.exemplo.com";
const ok = (over = {}) => ({
  title: "Festa Junina do Bairro",
  category: "community",
  description: "Quadrilha, comidas típicas e forró pé de serra a noite toda.",
  occurrences: [{ starts_at: "2026-12-20T19:00:00-03:00", ends_at: "2026-12-20T23:30:00-03:00" }],
  city: 2304400,
  venue_name: "Praça do Ferreira",
  ...over,
});

test("cadastro válido: normaliza título, preço grátis e primeiro/último horário", () => {
  const r = M.validateEvent(ok({ is_free: true, price_text: "R$ 10" }), { now: NOW, imageBase: BASE });
  assert.ok(r.value, JSON.stringify(r));
  assert.equal(r.value.title_norm.includes("festa junina"), true);
  assert.equal(r.value.is_free, true);
  assert.equal(r.value.price_text, "Grátis");
  assert.equal(r.value.price_min_cents, 0);
  assert.equal(r.value.venue.name, "Praça do Ferreira");
  assert.equal(+r.value.ends_at, +new Date("2026-12-20T23:30:00-03:00"));
});

test("cadastro recusa passado, término antes do início, categoria e cidade inválidas", () => {
  assert.equal(M.validateEvent(ok({ occurrences: [{ starts_at: "2026-12-01T10:00:00-03:00" }] }), { now: NOW }).code, "past_time");
  assert.equal(M.validateEvent(ok({ occurrences: [{ starts_at: "2026-12-20T19:00:00-03:00", ends_at: "2026-12-20T18:00:00-03:00" }] }), { now: NOW }).code, "end_before_start");
  assert.equal(M.validateEvent(ok({ category: "free" }), { now: NOW }).code, "bad_category");
  assert.equal(M.validateEvent(ok({ city: 12 }), { now: NOW }).code, "bad_city");
  assert.equal(M.validateEvent(ok({ occurrences: [] }), { now: NOW }).code, "no_dates");
  assert.equal(M.validateEvent(ok({ venue_name: "" }), { now: NOW }).code, "bad_venue");
  assert.equal(M.validateEvent(ok({ description: "curto" }), { now: NOW }).code, "bad_description");
});

test("links só https e capa só do nosso armazenamento", () => {
  assert.equal(M.validateEvent(ok({ ticket_url: "http://x.com" }), { now: NOW }).code, "bad_url");
  assert.equal(M.validateEvent(ok({ image_url: "https://outro.com/a.jpg" }), { now: NOW, imageBase: BASE }).code, "bad_image");
  const r = M.validateEvent(ok({ image_url: `${BASE}/event-covers/c.jpg` }), { now: NOW, imageBase: BASE });
  assert.equal(r.value.image_url, `${BASE}/event-covers/c.jpg`);
});

test("datas repetidas somem e a lista sai em ordem", () => {
  const r = M.validateEvent(ok({ occurrences: [
    { starts_at: "2026-12-22T19:00:00-03:00" },
    { starts_at: "2026-12-20T19:00:00-03:00" },
    { starts_at: "2026-12-22T19:00:00-03:00" },
  ] }), { now: NOW });
  assert.equal(r.value.occurrences.length, 2);
  assert.ok(r.value.occurrences[0].starts_at < r.value.occurrences[1].starts_at);
});

test("série existente ganha da série nova", () => {
  const r = M.validateEvent(ok({ id_series: 3, series_name: "Outra" }), { now: NOW });
  assert.equal(r.value.id_series, 3);
  assert.equal(r.value.series_name, null);
});

test("sugestão: só o que muda; vazia é recusada; override limpa com null", () => {
  const cur = { title: "Show X", description: "Descrição antiga do show X.", category: "music", image_url: null };
  assert.equal(M.validateSuggestion({ title: "Show X" }, cur).code, "empty_suggestion");
  const s = M.validateSuggestion({ title: "Show X — Turnê 2027", category: "festival", note: "nome mudou" }, cur);
  assert.deepEqual(Object.keys(s.value.fields).sort(), ["category", "title"]);
  assert.deepEqual(M.overrideColumns({ title: null, category: "nada", description: "Nova descrição" }),
    { override_title: null, override_description: "Nova descrição" });
});

test("denúncia exige motivo da lista; editar/apagar só o autor", () => {
  assert.equal(M.validateReport({ reason_category: "xyz" }).code, "bad_reason");
  assert.equal(M.validateReport({ reason_category: "not_exists", reason: " não existe " }).value.reason, "não existe");
  const ev = { origin: "manual", created_by: "u1", moderation: "approved", ends_at: "2026-12-20T23:00:00-03:00" };
  assert.equal(M.canEdit(ev, "u1", NOW), true);
  assert.equal(M.canEdit(ev, "u2", NOW), false);
  assert.equal(M.canEdit({ ...ev, origin: "import" }, "u1", NOW), false);
  assert.equal(M.canEdit(ev, "u1", new Date("2026-12-21T00:00:00-03:00")), false);
  assert.equal(M.canDelete(ev, "u1"), false);
  assert.equal(M.canDelete({ ...ev, moderation: "pending" }, "u1"), true);
});
