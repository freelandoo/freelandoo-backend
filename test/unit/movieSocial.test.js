const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../../src/utils/movieSocial");
const osm = require("../../src/integrations/events/osmCinemas");
const wd = require("../../src/integrations/events/wikidataMovies");

test("vi e quero ver não convivem; desmarcar vi apaga nota e resenha", () => {
  let r = M.applyInteraction(null, { want: true });
  assert.equal(r.state.want, true);
  r = M.applyInteraction(r.state, { watched: true });
  assert.equal(r.state.watched, true);
  assert.equal(r.state.want, false);
  const rev = M.applyReview(r.state, { rating: 4, review: "Ótimo", spoiler: true });
  assert.equal(rev.state.rating, 4);
  assert.equal(rev.state.review_spoiler, true);
  const blocked = M.applyInteraction(rev.state, { want: true });
  assert.equal(blocked.code, "already_watched");
  const off = M.applyInteraction(rev.state, { watched: false });
  assert.equal(off.state.rating, null);
  assert.equal(off.state.review, null);
  assert.equal(off.state.review_spoiler, false);
  assert.equal(M.applyInteraction(null, {}).code, "empty");
});

test("nota só depois de vi; spoiler só com texto", () => {
  assert.equal(M.applyReview(null, { rating: 5 }).code, "not_watched");
  const w = M.applyInteraction(null, { watched: true }).state;
  assert.equal(M.applyReview(w, { rating: 0 }).code, "bad_rating");
  assert.equal(M.applyReview(w, { rating: 3, review: "x".repeat(2001) }).code, "too_long");
  assert.equal(M.applyReview(w, { rating: 3, review: "  ", spoiler: true }).state.review_spoiler, false);
});

test("resenha pública: sem data e spoiler oculto até pedir", () => {
  const row = { username: "a", display_name: "A", avatar_url: null, rating: 4, review: "morre no fim", review_spoiler: true, updated_at: new Date() };
  const hidden = M.shapeReview(row);
  assert.equal(hidden.review, null);
  assert.equal(hidden.spoiler, true);
  assert.equal("updated_at" in hidden, false);
  assert.equal(M.shapeReview(row, { showSpoilers: true }).review, "morre no fim");
  assert.equal(M.publicMe(null).watched, false);
});

test("sessão manual: futuro, até 60 dias, enums e https", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const ok = M.validateShowtime({ id_movie: 1, id_venue: 2, starts_at: "2026-12-15T22:00:00-03:00", format: "3d", audio: "legendado" }, now);
  assert.equal(ok.value.format, "3d");
  assert.equal(M.validateShowtime({ id_movie: 1, id_venue: 2, starts_at: "2026-12-13T10:00:00Z" }, now).code, "past_time");
  assert.equal(M.validateShowtime({ id_movie: 1, id_venue: 2, starts_at: "2027-03-01T10:00:00Z" }, now).code, "too_far");
  assert.equal(M.validateShowtime({ id_movie: 1, id_venue: 2, starts_at: "2026-12-15T10:00:00Z", ticket_url: "http://x" }, now).code, "bad_url");
  assert.equal(M.validateShowtime({ id_movie: 1, id_venue: 2, starts_at: "2026-12-15T10:00:00Z", format: "8k" }, now).value.format, "2d");
  assert.equal(M.validateCinema({ name: "Cine X", city: 2304400 }).value.cod_municipio, 2304400);
  assert.equal(M.validateCinema({ name: "C", city: 2304400 }).code, "bad_name");
});

test("OSM: nome com filial, endereço e sem nome = fora", () => {
  const c = osm.shapeElement({ type: "node", id: 5, lat: -3.7, lon: -38.5, tags: { name: "UCI Kinoplex", branch: "Iguatemi", "addr:street": "Av. X", "addr:housenumber": "85", "addr:postcode": "60811-900", website: "https://uci.com.br" } });
  assert.equal(c.external_id, "node/5");
  assert.equal(c.name, "UCI Kinoplex — Iguatemi");
  assert.equal(c.address, "Av. X, 85");
  assert.equal(osm.shapeElement({ type: "way", id: 1, center: { lat: 1, lon: 1 }, tags: { amenity: "cinema" } }), null);
  assert.match(osm.buildQuery(2304400), /IBGE:GEOCODIGO"="2304400"/);
});

test("Wikidata: rótulos pt > mul > en, ClassInd e datas", () => {
  assert.deepEqual(wd.pickLabels("Q1|en|Joe¦Q1|pt|José¦Q2|mul|Ana", 5), ["José", "Ana"]);
  assert.equal(wd.normClassind("Livre"), "L");
  assert.equal(wd.normClassind("classificação 16 anos"), "16");
  assert.equal(wd.normClassind("PG-13"), null);
  assert.equal(wd.firstDate("2026-12-16T00:00:00Z¦2026-10-01T00:00:00Z"), "2026-10-01");
  assert.ok(wd.FREE_LICENSE.test("CC BY-SA 4.0"));
  assert.ok(wd.FREE_LICENSE.test("Public domain"));
  assert.ok(!wd.FREE_LICENSE.test("Fair use"));
  const m = wd.shapeRow({ film: { value: "http://www.wikidata.org/entity/Q42" }, titlePt: { value: "Filme" }, dur: { value: "108" }, classind: { value: "18" }, genres: { value: "Q9|pt|filme de terror" } });
  assert.equal(m.wikidata_id, "Q42");
  assert.deepEqual(m.genres, ["terror"]);
  assert.equal(m.duration_min, 108);
});
