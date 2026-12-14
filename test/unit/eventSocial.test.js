// Eventos E3 — regras puras do social do evento (autodeclarado).
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../../src/utils/eventSocial");

const NOW = Date.parse("2026-12-14T15:00:00Z");
const H = 3_600_000;
const before = { started: false, ended: false, cancelled: false, adult: true };
const during = { started: true, ended: false, cancelled: false, adult: true };
const after = { started: true, ended: true, cancelled: false, adult: true };

test("timing: futuro, em andamento, acabou", () => {
  const iso = (ms) => new Date(ms).toISOString();
  assert.deepEqual(S.eventTiming({ starts_at: iso(NOW + 24 * H), first_at: iso(NOW + 24 * H), has_future: true }, NOW), {
    started: false,
    ended: false,
  });
  assert.deepEqual(S.eventTiming({ starts_at: iso(NOW - H), ends_at: iso(NOW + H), first_at: iso(NOW - H), has_future: true }, NOW), {
    started: true,
    ended: false,
  });
  assert.deepEqual(S.eventTiming({ starts_at: iso(NOW - 10 * H), ends_at: iso(NOW - 8 * H), first_at: iso(NOW - 10 * H), has_future: false }, NOW), {
    started: true,
    ended: true,
  });
  // Sem fim na fonte: começo + 6 h.
  assert.equal(S.eventTiming({ starts_at: iso(NOW - 5 * H), has_future: true }, NOW).ended, false);
  assert.equal(S.eventTiming({ starts_at: iso(NOW - 7 * H), has_future: false }, NOW).ended, true);
  // Recorrente com data futura nunca "acabou".
  assert.equal(S.eventTiming({ starts_at: iso(NOW - 50 * H), ends_at: iso(NOW - 48 * H), has_future: true }, NOW).ended, false);
});

test("interesse e vou são uma escolha só; salvar é independente", () => {
  let r = S.applyInteraction(null, { interest: true, saved: true }, before);
  assert.equal(r.state.interest, true);
  r = S.applyInteraction(r.state, { going: true }, before);
  assert.equal(r.state.going, true);
  assert.equal(r.state.interest, false);
  assert.equal(r.state.saved, true);
});

test("fui só depois de começar; interesse/vou só antes do fim", () => {
  assert.equal(S.applyInteraction(null, { attended: true }, before).code, "not_started");
  assert.equal(S.applyInteraction(null, { attended: true }, during).state.attended, true);
  assert.equal(S.applyInteraction(null, { going: true }, after).code, "event_ended");
  assert.equal(S.applyInteraction(null, { going: true }, { ...before, cancelled: true }).code, "event_cancelled");
  // Desmarcar sempre pode.
  assert.equal(S.applyInteraction({ going: true }, { going: false }, after).state.going, false);
  assert.equal(S.applyInteraction(null, {}, before).code, "bad_request");
  assert.equal(S.applyInteraction(null, { going: "sim" }, before).code, "bad_request");
});

test("lista de quem foi: só adulto, só quem disse que foi", () => {
  assert.equal(S.applyInteraction(null, { show_in_attendees: true }, after).code, "not_attended");
  assert.equal(S.applyInteraction({ attended: true }, { show_in_attendees: true }, { ...after, adult: false }).code, "adults_only");
  const ok = S.applyInteraction({ attended: true }, { show_in_attendees: true }, after);
  assert.equal(ok.state.show_in_attendees, true);
  // Desdizer "fui" tira nota, resenha e a lista.
  const off = S.applyInteraction({ attended: true, show_in_attendees: true, rating: 5, review: "ótimo" }, { attended: false }, after);
  assert.deepEqual([off.state.show_in_attendees, off.state.rating, off.state.review], [false, null, null]);
});

test("nota e resenha só depois do fim; resenha escrita só de adulto", () => {
  assert.equal(S.applyReview(null, { rating: 5 }, during).code, "not_ended");
  assert.equal(S.applyReview(null, { rating: 6 }, after).code, "bad_rating");
  assert.equal(S.applyReview(null, { rating: 4, review: "x".repeat(S.REVIEW_MAX + 1) }, after).code, "too_long");
  const kid = { ...after, adult: false };
  assert.equal(S.applyReview(null, { rating: 4, review: "legal" }, kid).code, "adults_only");
  assert.equal(S.applyReview(null, { rating: 4 }, kid).state.rating, 4);
  const r = S.applyReview({ going: true }, { rating: 5, review: "  Muito bom \r\n" }, after);
  assert.deepEqual([r.state.attended, r.state.going, r.state.rating, r.state.review], [true, false, 5, "Muito bom"]);
});

test("publicMe nunca vaza campos internos", () => {
  assert.deepEqual(Object.keys(S.publicMe({ updated_at: "x", id_user: "u" })).sort(), [
    "attended",
    "going",
    "interest",
    "rating",
    "review",
    "saved",
    "show_in_attendees",
  ]);
});
