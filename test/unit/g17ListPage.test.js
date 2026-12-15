// G-17 (auditoria global, P1-6): listas que crescem com o uso ganham `cursor`/`limit`
// opcionais e um teto de segurança. O contrato antigo (sem parâmetros) continua valendo.
const test = require("node:test");
const assert = require("node:assert");

const { parseListPage, finishListPage, LIST_SAFETY_CAP } = require("../../src/utils/listPage");
const ServiceRequestStorage = require("../../src/storages/ServiceRequestStorage");
const CourseRequestStorage = require("../../src/storages/CourseRequestStorage");
const ProductRequestResponseStorage = require("../../src/storages/ProductRequestResponseStorage");
const ProductRequestStorage = require("../../src/storages/ProductRequestStorage");
const UserFollowStorage = require("../../src/storages/UserFollowStorage");
const PortfolioStorage = require("../../src/storages/PortfolioStorage");
const ProfileStorage = require("../../src/storages/ProfileStorage");
const ServiceRequestService = require("../../src/services/ServiceRequestService");
const CourseRequestService = require("../../src/services/CourseRequestService");
const ProductRequestResponseService = require("../../src/services/ProductRequestResponseService");
const EntityFollowService = require("../../src/services/EntityFollowService");
const PortfolioService = require("../../src/services/PortfolioService");

const RESP = "11111111-1111-4111-8111-111111111111";
const CUR = "22222222-2222-4222-8222-222222222222";
const USER = { id_user: "33333333-3333-4333-8333-333333333333" };
const PROFILE = "44444444-4444-4444-8444-444444444444";

// Troca métodos estáticos durante um teste e devolve tudo no fim.
async function withStubs(stubs, fn) {
  const orig = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  for (const [obj, key, impl] of stubs) obj[key] = impl;
  try { return await fn(); } finally { for (const [obj, key, o] of orig) obj[key] = o; }
}

// Banco falso que devolve `n` linhas (respeitando o LIMIT pedido) e guarda os parâmetros.
function fakeConn(makeRows) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      const rows = makeRows(sql, params);
      return { rows, rowCount: rows.length };
    },
  };
}
const msgs = (n) => Array.from({ length: n }, (_, i) => ({ id_message: `m${i}`, sender: "USER", content: String(i) }));

// ---------- helper ----------
test("parseListPage: sem nada = teto de segurança, sem cursor", () => {
  assert.deepStrictEqual(parseListPage({}), { limit: LIST_SAFETY_CAP, cursor: null });
  assert.deepStrictEqual(parseListPage(undefined), { limit: 200, cursor: null });
});

test("parseListPage: limit é cortado no máximo e lixo vira o teto", () => {
  assert.strictEqual(parseListPage({ limit: "20" }).limit, 20);
  assert.strictEqual(parseListPage({ limit: 5000 }).limit, 200);
  assert.strictEqual(parseListPage({ limit: "0" }).limit, 200);
  assert.strictEqual(parseListPage({ limit: "abc" }).limit, 200);
  assert.strictEqual(parseListPage({ limit: -3 }).limit, 200);
});

test("parseListPage: cursor precisa ser UUID", () => {
  assert.strictEqual(parseListPage({ cursor: CUR }).cursor, CUR);
  assert.deepStrictEqual(parseListPage({ cursor: "1 OR 1=1" }), { error: "cursor inválido" });
  assert.strictEqual(parseListPage({ cursor: "" }).cursor, null);
});

test("finishListPage: linha a mais vira has_more/next_cursor (do fim e do começo)", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepStrictEqual(finishListPage(rows, 2, "id"), { items: rows.slice(0, 2), next_cursor: "b", has_more: true });
  assert.deepStrictEqual(finishListPage(rows, 3, "id"), { items: rows, next_cursor: null, has_more: false });
  assert.deepStrictEqual(finishListPage(rows, 2, "id", { fromEnd: true }), { items: rows.slice(1), next_cursor: "b", has_more: true });
});

// ---------- storages ----------
for (const [name, Storage] of [
  ["ServiceRequestStorage", ServiceRequestStorage],
  ["CourseRequestStorage", CourseRequestStorage],
  ["ProductRequestResponseStorage", ProductRequestResponseStorage],
]) {
  test(`${name}.listMessages: contrato antigo devolve array, no máximo as 200 mais recentes`, async () => {
    const conn = fakeConn((sql, p) => msgs(Math.min(250, p[2])));
    const out = await Storage.listMessages(conn, RESP);
    assert.ok(Array.isArray(out));
    assert.strictEqual(out.length, 200);
    // pediu 201 (teto + 1), sem cursor; a linha a mais (a mais antiga) sai do começo
    assert.deepStrictEqual(conn.calls[0].params, [RESP, null, 201]);
    assert.strictEqual(out[0].id_message, "m1");
    assert.match(conn.calls[0].sql, /ORDER BY m\.created_at DESC, m\.id_message DESC/);
    assert.match(conn.calls[0].sql, /ORDER BY t\.created_at ASC, t\.id_message ASC/);
  });

  test(`${name}.listMessagesPage: cursor e limit vão para a consulta`, async () => {
    const conn = fakeConn((sql, p) => msgs(Math.min(3, p[2])));
    const page = await Storage.listMessagesPage(conn, RESP, { limit: 10, cursor: CUR });
    assert.deepStrictEqual(conn.calls[0].params, [RESP, CUR, 11]);
    assert.deepStrictEqual(page, { items: msgs(3), next_cursor: null, has_more: false });
  });
}

test("UserFollowStorage.listFollowedProfiles: contrato antigo = array com teto; página traz id_follow", async () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ id_follow: `f${i}`, id_profile: `p${i}` }));
  const conn = fakeConn((sql, p) => rows(Math.min(300, p[2])));
  const out = await UserFollowStorage.listFollowedProfiles(conn, USER.id_user);
  assert.strictEqual(out.length, 200);
  assert.deepStrictEqual(conn.calls[0].params, [USER.id_user, null, 201]);
  assert.match(conn.calls[0].sql, /uf\.id_follow,/);
  const page = await UserFollowStorage.listFollowedProfilesPage(conn, USER.id_user, { limit: 2, cursor: CUR });
  assert.deepStrictEqual(conn.calls[1].params, [USER.id_user, CUR, 3]);
  assert.deepStrictEqual(page.next_cursor, "f1");
});

test("PortfolioStorage: perfil e clã com teto, desempate por id e cursor", async () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ id_portfolio_item: `i${i}` }));
  const conn = fakeConn((sql, p) => rows(Math.min(500, p[p.length - 1])));
  const out = await PortfolioStorage.listItemsWithMediaPublic(conn, PROFILE, null, null);
  assert.strictEqual(out.length, 200);
  assert.deepStrictEqual(conn.calls[0].params.slice(3), [null, 201]);
  assert.match(conn.calls[0].sql, /i\.created_at DESC,\s+i\.id_portfolio_item DESC\s+LIMIT \$5/);
  const clan = await PortfolioStorage.listAggregatedItemsForClanPublicPage(conn, PROFILE, [], null, null, { limit: 5, cursor: CUR });
  assert.deepStrictEqual(conn.calls[1].params.slice(4), [CUR, 6]);
  assert.strictEqual(clan.next_cursor, "i4");
  assert.strictEqual(clan.items.length, 5);
});

// ---------- services (contrato da resposta) ----------
test("ServiceRequestService.listMessages: campos antigos + next_cursor/has_more; cursor inválido = erro", async () => {
  let seen;
  await withStubs([
    [ServiceRequestService, "_loadResponseContext", async () => ({ side: "USER", response: { id_response: RESP } })],
    [ServiceRequestStorage, "listMessagesPage", async (_c, _id, page) => { seen = page; return { items: msgs(2), next_cursor: "m0", has_more: true }; }],
    [ServiceRequestStorage, "markRead", async () => {}],
  ], async () => {
    const old = await ServiceRequestService.listMessages(USER, RESP);
    assert.deepStrictEqual(seen, { limit: 200, cursor: null });
    assert.deepStrictEqual(Object.keys(old).sort(), ["has_more", "messages", "next_cursor", "response", "side"]);
    assert.strictEqual(old.messages.length, 2);
    assert.strictEqual(old.messages[0].sent_via, "app");
    await ServiceRequestService.listMessages(USER, RESP, { limit: "30", cursor: CUR });
    assert.deepStrictEqual(seen, { limit: 30, cursor: CUR });
    assert.deepStrictEqual(await ServiceRequestService.listMessages(USER, RESP, { cursor: "x" }), { error: "cursor inválido" });
  });
});

test("CourseRequestService.listMessages: contrato antigo e novo", async () => {
  let seen;
  await withStubs([
    [CourseRequestStorage, "getResponseById", async () => ({ id_response: RESP, id_course_request: "r", status: "OPEN", id_profile: PROFILE })],
    [CourseRequestStorage, "getRequestById", async () => ({ id_buyer_user: USER.id_user })],
    [CourseRequestStorage, "listMessagesPage", async (_c, _id, page) => { seen = page; return { items: msgs(1), next_cursor: null, has_more: false }; }],
    [CourseRequestStorage, "markReadByUser", async () => {}],
  ], async () => {
    const r = await CourseRequestService.listMessages(USER, RESP);
    assert.deepStrictEqual(seen, { limit: 200, cursor: null });
    assert.strictEqual(r.side, "USER");
    assert.deepStrictEqual(r.messages, msgs(1));
    assert.strictEqual(r.next_cursor, null);
    assert.strictEqual(r.has_more, false);
    await CourseRequestService.listMessages(USER, RESP, { limit: 15, cursor: CUR });
    assert.deepStrictEqual(seen, { limit: 15, cursor: CUR });
  });
});

test("ProductRequestResponseService.listMessages: contrato antigo e novo", async () => {
  let seen;
  await withStubs([
    [ProductRequestResponseStorage, "getById", async () => ({ id_response: RESP, id_product_request: "r", status: "OPEN", id_profile: PROFILE })],
    [ProductRequestStorage, "getById", async () => ({ id_buyer_user: USER.id_user })],
    [ProductRequestResponseStorage, "listMessagesPage", async (_c, _id, page) => { seen = page; return { items: msgs(4), next_cursor: "m0", has_more: true }; }],
    [ProductRequestResponseStorage, "markReadByBuyer", async () => {}],
  ], async () => {
    const r = await ProductRequestResponseService.listMessages(USER, RESP);
    assert.deepStrictEqual(seen, { limit: 200, cursor: null });
    assert.deepStrictEqual(r.response, { id_response: RESP, status: "OPEN" });
    assert.strictEqual(r.messages.length, 4);
    assert.strictEqual(r.next_cursor, "m0");
    assert.deepStrictEqual(await ProductRequestResponseService.listMessages(USER, RESP, { cursor: "nope" }), { error: "cursor inválido" });
  });
});

test("EntityFollowService.myFollowing: count é o total mesmo com a lista cortada", async () => {
  let counted = 0;
  await withStubs([
    [UserFollowStorage, "listFollowedProfilesPage", async (_c, _u, page) =>
      page.cursor ? { items: [{ id_follow: "f9" }], next_cursor: null, has_more: false }
        : page.limit === 200 ? { items: [{ id_follow: "f0" }, { id_follow: "f1" }], next_cursor: null, has_more: false }
          : { items: [{ id_follow: "f0" }], next_cursor: "f0", has_more: true }],
    [UserFollowStorage, "countFollowedProfiles", async () => { counted++; return 450; }],
  ], async () => {
    const old = await EntityFollowService.myFollowing(USER);
    assert.deepStrictEqual(old, { items: [{ id_follow: "f0" }, { id_follow: "f1" }], count: 2, next_cursor: null, has_more: false });
    assert.strictEqual(counted, 0);
    const p1 = await EntityFollowService.myFollowing(USER, { limit: 1 });
    assert.strictEqual(p1.count, 450);
    assert.strictEqual(p1.next_cursor, "f0");
    const p2 = await EntityFollowService.myFollowing(USER, { limit: 1, cursor: CUR });
    assert.strictEqual(p2.count, 450);
    assert.deepStrictEqual(await EntityFollowService.myFollowing(USER, { cursor: "?" }), { error: "cursor inválido" });
  });
});

test("PortfolioService.listPublic: { items } de antes + paginação, perfil e clã", async () => {
  const seen = [];
  await withStubs([
    [ProfileStorage, "getProfileById", async () => ({ is_clan: false })],
    [PortfolioStorage, "listItemsWithMediaPublicPage", async (_c, _p, _v, _k, page) => { seen.push(page); return { items: [{ id_portfolio_item: "i0" }], next_cursor: null, has_more: false }; }],
  ], async () => {
    const r = await PortfolioService.listPublic({ id_profile: PROFILE });
    assert.deepStrictEqual(r, { items: [{ id_portfolio_item: "i0" }], next_cursor: null, has_more: false });
    await PortfolioService.listPublic({ id_profile: PROFILE, limit: "12", cursor: CUR });
    assert.deepStrictEqual(seen, [{ limit: 200, cursor: null }, { limit: 12, cursor: CUR }]);
    assert.deepStrictEqual(await PortfolioService.listPublic({ id_profile: PROFILE, cursor: "x" }), { error: "cursor inválido" });
  });
});
