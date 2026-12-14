const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../../src/utils/eventShowcase");

test("vitrine nasce desligada e ninguém de fora vê", () => {
  const st = S.settingsOf(null);
  assert.equal(st.enabled, false);
  assert.equal(S.canView(st, { logged: true, mutual: true }), false);
  assert.equal(S.canView(st, { isOwner: true }), true);
});

test("público, seguidores e amigos", () => {
  const pub = { enabled: true, audience: "public", show_stats: true };
  assert.equal(S.canView(pub, { logged: false }), true);
  const fol = { ...pub, audience: "followers" };
  assert.equal(S.canView(fol, { logged: false }), false);
  assert.equal(S.canView(fol, { logged: true, follows: true }), true);
  assert.equal(S.canView(fol, { logged: true }), false);
  const fr = { ...pub, audience: "friends" };
  assert.equal(S.canView(fr, { logged: true, follows: true }), false);
  assert.equal(S.canView(fr, { logged: true, mutual: true }), true);
});

test("bloqueio e perfil oculto escondem; dono menor = só amigos", () => {
  const pub = { enabled: true, audience: "public", show_stats: true };
  assert.equal(S.canView(pub, { logged: true, blocked: true }), false);
  assert.equal(S.canView(pub, { logged: false, ownerHidden: true }), false);
  assert.equal(S.canView(pub, { logged: false, ownerMinor: true }), false);
  assert.equal(S.canView(pub, { logged: true, follows: true, ownerMinor: true }), false);
  assert.equal(S.canView(pub, { logged: true, mutual: true, ownerMinor: true }), true);
});

test("configuração: tipos, menor preso em amigos", () => {
  assert.equal(S.applySettings(null, {}).code, "invalid");
  assert.equal(S.applySettings(null, { enabled: "sim" }).code, "invalid");
  assert.equal(S.applySettings(null, { audience: "todos" }).code, "invalid");
  assert.deepEqual(S.applySettings(null, { enabled: true }).state, { enabled: true, audience: "public", show_stats: true });
  assert.equal(S.applySettings(null, { audience: "public" }, { ownerMinor: true }).code, "minor_friends_only");
  assert.equal(S.applySettings({ audience: "public" }, { enabled: true }, { ownerMinor: true }).state.audience, "friends");
});

test("item: ocultar, destacar, remover e voltar", () => {
  assert.equal(S.applyItem({ attended: false }, { hidden: true }).code, "not_attended");
  const base = { attended: true, show_in_showcase: true, favorite: false, showcase_removed: false };
  assert.equal(S.applyItem(base, { hidden: true }).state.show_in_showcase, false);
  assert.equal(S.applyItem(base, { favorite: true }).state.favorite, true);
  const rm = S.applyItem({ ...base, favorite: true }, { removed: true }).state;
  assert.equal(rm.showcase_removed, true);
  assert.equal(rm.favorite, false);
  const back = S.applyItem({ ...base, show_in_showcase: false, showcase_removed: true }, { removed: false }).state;
  assert.equal(back.showcase_removed, false);
  assert.equal(back.show_in_showcase, true);
  assert.equal(S.applyItem(base, { nada: 1 }).code, "invalid");
});

test("item público nunca leva horário, sala ou local; resenha só de adulto", () => {
  const row = {
    id_event: "7", title: "Show", category: "music", municipio: "Fortaleza", uf: "CE",
    when_at: "2026-03-01T01:30:00Z", rating: 4, review: "bom", favorite: true,
    venue_name: "Sala 3", starts_at: "2026-03-01T01:30:00Z", show_in_showcase: false, posts_count: "2", photos: ["a", null],
  };
  const it = S.shapeItem(row);
  assert.equal(it.year, 2026);
  assert.equal(it.month, 2); // 28/02 22h30 em Brasília
  for (const k of ["venue_name", "starts_at", "when_at", "hidden"]) assert.equal(k in it, false);
  assert.deepEqual(it.photos, ["a"]);
  assert.equal(it.posts_count, 2);
  assert.equal(S.shapeItem(row, { ownerAdult: false }).review, null);
  assert.equal(S.shapeItem(row, { forOwner: true }).hidden, true);
});

test("estatísticas e ordem", () => {
  const items = [
    { id_event: 1, category: "music", year: 2025, month: 5, municipio: "A", uf: "CE", rating: 5, favorite: false },
    { id_event: 2, category: "music", year: 2026, month: 1, municipio: "A", uf: "CE", rating: 3, review: "x", favorite: true },
    { id_event: 3, category: "theater", year: 2026, month: 2, municipio: "B", uf: "PE", rating: null, favorite: false },
  ];
  const s = S.stats(items);
  assert.equal(s.total, 3);
  assert.equal(s.cities, 2);
  assert.equal(s.rating_avg, 4);
  assert.equal(s.top_category, "music");
  assert.deepEqual(s.by_year, [{ year: 2026, n: 2 }, { year: 2025, n: 1 }]);
  assert.deepEqual(S.sortItems(items).map((i) => i.id_event), [2, 3, 1]);
});
