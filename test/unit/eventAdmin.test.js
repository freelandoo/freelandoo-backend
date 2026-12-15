// Eventos E9 — regras puras do painel admin.
const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../../src/utils/eventAdmin");

test("sourcePatch: liga/desliga, intervalo 15..43200, janela 1..365", () => {
  assert.deepEqual(A.sourcePatch({ is_enabled: false }).cols, { is_enabled: false });
  assert.ok(A.sourcePatch({ is_enabled: "não" }).error);
  assert.ok(A.sourcePatch({ interval_min: 10 }).error);
  assert.ok(A.sourcePatch({ interval_min: 50000 }).error);
  assert.ok(A.sourcePatch({ window_days: 0 }).error);
  assert.ok(A.sourcePatch({}).error);
  assert.deepEqual(A.sourcePatch({ interval_min: "120", window_days: 30 }).cols, { interval_min: 120, window_days: 30 });
});

test("fetchErrorText: mostra a causa escondida do fetch failed", () => {
  const e = new TypeError("fetch failed");
  e.cause = Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:443"), { code: "ECONNREFUSED" });
  assert.equal(A.fetchErrorText(e, "mapacultural.pe.gov.br"),
    "fetch failed em mapacultural.pe.gov.br: ECONNREFUSED — connect ECONNREFUSED 1.2.3.4:443");
  const ab = Object.assign(new Error("aborted"), { name: "AbortError" });
  assert.equal(A.fetchErrorText(ab, "x.gov.br"), "tempo esgotado em x.gov.br");
  assert.equal(A.fetchErrorText(new Error("HTTP 502 em x.gov.br"), "x.gov.br"), "HTTP 502 em x.gov.br");
});

test("pickMain: manual > mais horários > id menor", () => {
  assert.equal(A.pickMain([{ id_event: 5, origin: "import", n_occ: 1 }, { id_event: 9, origin: "manual", n_occ: 0 }]), 9);
  assert.equal(A.pickMain([{ id_event: 5, origin: "import", n_occ: 1 }, { id_event: 9, origin: "import", n_occ: 3 }]), 9);
  assert.equal(A.pickMain([{ id_event: 7, origin: "import", n_occ: 2 }, { id_event: 3, origin: "import", n_occ: 2 }]), 3);
  assert.equal(A.pickMain([]), null);
});

test("groupDuplicates: só grupos 2+, mesmo local primeiro", () => {
  const rows = [
    { id_event: 1, title: "Furacão da T40", title_norm: "furacao da t40", cod_municipio: 2304400, id_venue: 10, n_occ: 1, origin: "import" },
    { id_event: 2, title: "Furacão da T40", title_norm: "furacao da t40", cod_municipio: 2304400, id_venue: 10, n_occ: 2, origin: "import" },
    { id_event: 3, title: "Show A", title_norm: "show a", cod_municipio: 2304400, id_venue: 1, n_occ: 1, origin: "import" },
    { id_event: 4, title: "Show A", title_norm: "show a", cod_municipio: 2304400, id_venue: 2, n_occ: 1, origin: "import" },
    { id_event: 5, title: "Show A", title_norm: "show a", cod_municipio: 2304400, id_venue: 3, n_occ: 1, origin: "import" },
    { id_event: 6, title: "Sozinho", title_norm: "sozinho", cod_municipio: 2304400, id_venue: 1, n_occ: 1, origin: "import" },
  ];
  const g = A.groupDuplicates(rows);
  assert.equal(g.length, 2);
  assert.equal(g[0].title, "Furacão da T40");
  assert.equal(g[0].same_venue, true);
  assert.equal(g[0].main, 2);
  assert.equal(g[1].members.length, 3);
});

test("mergeIds: tira o principal, repetidos e lixo", () => {
  assert.deepEqual(A.mergeIds(2, [1, 2, "1", "x", -3, 4]), { main: 2, ids: [1, 4] });
  assert.equal(A.mergeIds(2, [2]), null);
  assert.equal(A.mergeIds("x", [1]), null);
});

test("sponsorPatch (E10): desmarcar limpa; link só http(s)", () => {
  assert.deepEqual(A.sponsorPatch({ sponsored: false, sponsor_label: "x" }).value, { sponsored: false, sponsor_label: null, affiliate_url: null });
  assert.ok(A.sponsorPatch({}).error);
  assert.ok(A.sponsorPatch({ sponsored: true, affiliate_url: "javascript:alert(1)" }).error);
  assert.equal(A.sponsorPatch({ sponsored: true, sponsor_label: "  Banco X ", affiliate_url: "https://a.b/c" }).value.sponsor_label, "Banco X");
});

test("adaptadores desligados (E10): sem credencial devolvem inactive", async () => {
  const P = require("../../src/integrations/events");
  const keep = { tm: process.env.TICKETMASTER_API_KEY, tmdb: process.env.TMDB_COMMERCIAL_OK };
  delete process.env.TICKETMASTER_API_KEY;
  delete process.env.TMDB_COMMERCIAL_OK;
  for (const k of ["ticketmaster", "sympla", "tmdb", "ingresso_partner"]) {
    const r = await P.providerFor(k).pull({}, { from: new Date(), to: new Date(), helpers: {} });
    assert.ok(r.inactive, k);
  }
  if (keep.tm) process.env.TICKETMASTER_API_KEY = keep.tm;
  if (keep.tmdb) process.env.TMDB_COMMERCIAL_OK = keep.tmdb;
});

test("ticketmaster.normalize: evento com local e status", () => {
  const T = require("../../src/integrations/events/ticketmaster");
  const C = require("../../src/utils/eventCategories");
  const ev = T.normalize({
    id: "Z1", name: "Show", url: "https://www.ticketmaster.com.br/x",
    dates: { start: { dateTime: "2027-01-10T23:00:00Z" }, status: { code: "cancelled" } },
    classifications: [{ segment: { name: "Music" }, genre: { name: "Rock" } }],
    priceRanges: [{ currency: "BRL", min: 80, max: 200 }],
    _embedded: { venues: [{ id: "V1", name: "Arena", city: { name: "São Paulo" }, state: { stateCode: "SP" }, location: { latitude: "-23.5", longitude: "-46.6" } }] },
  }, { categoryFromTerms: C.categoryFromTerms });
  assert.equal(ev.venue.uf, "SP");
  assert.equal(ev.price_min_cents, 8000);
  assert.equal(ev.status_hint, "cancelled");
  assert.equal(ev.occurrences.length, 1);
  assert.equal(T.normalize({ id: "x", dates: {} }, { categoryFromTerms: C.categoryFromTerms }), null);
});
