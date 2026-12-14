// Eventos E8 — regras puras de recomendação e avisos.
const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../../src/utils/eventRecommend");

const NOW = new Date("2026-12-14T15:00:00Z"); // 12h em Brasília
const inDays = (d) => new Date(NOW.getTime() + d * 86_400_000).toISOString();

test("prefsOf: sem linha = padrão (só alterações ligadas, teto 3)", () => {
  assert.deepEqual(R.prefsOf(null), {
    personalize: true, notify_changes: true, notify_reminders: false,
    notify_friends_going: false, notify_recommended: false, daily_cap: 3,
  });
  assert.equal(R.prefsOf({ daily_cap: 99, notify_reminders: true }).daily_cap, 3);
  assert.equal(R.prefsOf({ daily_cap: 99, notify_reminders: true }).notify_reminders, true);
});

test("validatePrefs: só boolean e teto 1..10", () => {
  assert.ok(R.validatePrefs({ notify_reminders: "sim" }).error);
  assert.ok(R.validatePrefs({ daily_cap: 0 }).error);
  assert.ok(R.validatePrefs({ daily_cap: 11 }).error);
  assert.ok(R.validatePrefs({}).error);
  assert.deepEqual(R.validatePrefs({ daily_cap: 5, personalize: false }).value, { daily_cap: 5, personalize: false });
});

test("scoreEvent: categoria favorita vence histórico; amigos só a partir de 2", () => {
  const ctx = { favorites: ["musica"], history: ["teatro"], personalize: true, now: NOW };
  const fav = R.scoreEvent({ category: "musica", next_at: inDays(10), same_city: true, friends: 1 }, ctx);
  const hist = R.scoreEvent({ category: "teatro", next_at: inDays(10), same_city: true, friends: 0 }, ctx);
  assert.ok(fav.score > hist.score);
  assert.ok(fav.reasons.includes("category"));
  assert.ok(!fav.reasons.some((r) => r.startsWith("friends")), "1 amigo não aparece");
  const two = R.scoreEvent({ category: "danca", next_at: inDays(10), same_city: true, friends: 2 }, ctx);
  assert.ok(two.reasons.includes("friends:2"));
});

test("scoreEvent: personalize=false ignora categorias e amigos", () => {
  const ctx = { favorites: ["musica"], history: [], personalize: false, now: NOW };
  const s = R.scoreEvent({ category: "musica", next_at: inDays(1), same_city: true, friends: 5 }, ctx);
  assert.deepEqual(s.reasons, ["soon"]);
});

test("rank: determinístico (empate = mais cedo, depois id)", () => {
  const ctx = { favorites: null, history: [], personalize: true, now: NOW };
  const a = { id_event: 2, category: "x", next_at: inDays(20), same_city: true };
  const b = { id_event: 1, category: "x", next_at: inDays(20), same_city: true };
  const c = { id_event: 3, category: "x", next_at: inDays(1), same_city: false, distance_km: 10 };
  const out = R.rank([a, b, c], ctx).map((e) => e.id_event);
  assert.deepEqual(out, [3, 1, 2]);
  assert.deepEqual(R.rank([c, b, a], ctx).map((e) => e.id_event), out);
});

test("horário de Brasília, silêncio 21h–9h e teto", () => {
  assert.equal(R.brasiliaHour(NOW), 12);
  assert.equal(R.inQuietHours(NOW), false);
  assert.equal(R.inQuietHours(new Date("2026-12-15T01:00:00Z")), true); // 22h
  assert.equal(R.inQuietHours(new Date("2026-12-14T11:30:00Z")), true); // 8h30
  assert.equal(R.brasiliaDate(new Date("2026-12-15T02:00:00Z")), "2026-12-14"); // 23h do dia 14
  assert.equal(R.capLeft(null, 2), 1);
  assert.equal(R.capLeft({ daily_cap: 3 }, 5), 0);
});

test("changeKind: status e nova data", () => {
  const t = "2026-12-20T20:00:00Z";
  assert.equal(R.changeKind({ status: "scheduled", starts_at: t }, { status: "cancelled", starts_at: t }), "cancelled");
  assert.equal(R.changeKind({ status: "postponed", starts_at: t }, { status: "scheduled", starts_at: t }), "scheduled");
  assert.equal(R.changeKind({ status: "scheduled", starts_at: t }, { status: "scheduled", starts_at: "2026-12-21T20:00:00Z" }), "rescheduled");
  assert.equal(R.changeKind({ status: "scheduled", starts_at: t }, { status: "scheduled", starts_at: new Date(t) }), null);
});
