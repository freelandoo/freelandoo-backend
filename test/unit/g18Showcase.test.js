// G-18 (auditoria global, P1-7): a vitrine do site da comunidade busca os serviços
// da equipe inteira numa consulta só (antes: 2 por profissional, em série).
// A resposta continua igual campo a campo.
const test = require("node:test");
const assert = require("node:assert");

const pool = require("../../src/databases");
const ProfileServiceStorage = require("../../src/storages/ProfileServiceStorage");
const CommunityProfessionalStorage = require("../../src/storages/CommunityProfessionalStorage");
const ProfileProductStorage = require("../../src/storages/ProfileProductStorage");
const CommunitySiteService = require("../../src/services/CommunitySiteService");

const { loadShowcase } = CommunitySiteService.__test;

const LEADER_U = "11111111-1111-4111-8111-111111111111";
const LEADER_P = "22222222-2222-4222-8222-222222222222";
const PRO_U = "33333333-3333-4333-8333-333333333333";
const PRO_P = "44444444-4444-4444-8444-444444444444";
const COMM = "55555555-5555-4555-8555-555555555555";

async function withStubs(stubs, fn) {
  const orig = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  for (const [obj, key, impl] of stubs) obj[key] = impl;
  try { return await fn(); } finally { for (const [obj, key, o] of orig) obj[key] = o; }
}

function fakeConn(rows) {
  const calls = [];
  return { calls, async query(sql, params) { calls.push({ sql, params }); return { rows, rowCount: rows.length }; } };
}

test("listShowcaseByProfiles: lista vazia não consulta o banco", async () => {
  const conn = fakeConn([]);
  const map = await ProfileServiceStorage.listShowcaseByProfiles(conn, []);
  assert.strictEqual(map.size, 0);
  assert.strictEqual(conn.calls.length, 0);
});

test("listShowcaseByProfiles: uma consulta, ids sem repetição, agrupa por perfil na ordem do banco", async () => {
  const rows = [
    { id_profile: LEADER_P, id_profile_service: "1", name: "a" },
    { id_profile: LEADER_P, id_profile_service: "3", name: "c" },
    { id_profile: PRO_P, id_profile_service: "2", name: "b" },
  ];
  const conn = fakeConn(rows);
  const map = await ProfileServiceStorage.listShowcaseByProfiles(conn, [LEADER_P, PRO_P, LEADER_P, null]);
  assert.strictEqual(conn.calls.length, 1);
  assert.deepStrictEqual(conn.calls[0].params, [[LEADER_P, PRO_P]]);
  const sql = conn.calls[0].sql;
  assert.match(sql, /is_active = TRUE/);
  assert.match(sql, /deleted_at IS NULL/);
  assert.match(sql, /ORDER BY sort_order ASC, created_at ASC\s+LIMIT 1/);
  // Projeção enxuta: a régua de comissão não sai nesta porta anônima.
  assert.doesNotMatch(sql, /SELECT \*|affiliate/);
  assert.deepStrictEqual(map.get(LEADER_P).map((r) => r.name), ["a", "c"]);
  assert.deepStrictEqual(map.get(PRO_P).map((r) => r.name), ["b"]);
});

test("loadShowcase: uma consulta de serviços para a equipe toda e o mesmo formato de antes", async () => {
  let serviceCalls = 0;
  const leader = { id_user: LEADER_U, id_profile: LEADER_P, profile_name: "Líder", username: "lider", avatar_url: null, profession: "Barbeiro", taxonomy_declared_at: "2026-01-01" };
  const pro = { id_user: PRO_U, id_profile: PRO_P, profile_name: null, user_name: "Pro", username: "pro", avatar_url: "a.jpg", profession: "Fantasma", taxonomy_declared_at: null };
  const result = await withStubs([
    [CommunityProfessionalStorage, "getPersonByUser", async () => leader],
    [CommunityProfessionalStorage, "list", async () => [pro]],
    [ProfileServiceStorage, "list", async () => { throw new Error("N+1 voltou"); }],
    [ProfileServiceStorage, "listShowcaseByProfiles", async (_c, ids) => {
      serviceCalls += 1;
      assert.deepStrictEqual(ids, [LEADER_P, PRO_P]);
      return new Map([
        [LEADER_P, [
          { id_profile: LEADER_P, id_profile_service: "7", name: "Corte", description: null, price_amount: 5000, price_on_request: false, duration_minutes: 30, image_url: "f.jpg" },
          { id_profile: LEADER_P, id_profile_service: "8", name: "Orçamento", description: "x", price_amount: 0, price_on_request: true, duration_minutes: null, image_url: null },
        ]],
      ]);
    }],
    [ProfileProductStorage, "list", async () => []],
  ], () => loadShowcase(COMM, LEADER_U));

  assert.strictEqual(serviceCalls, 1);
  assert.deepStrictEqual(result, {
    services: [
      { id_profile_service: 7, name: "Corte", description: "", price_amount: 5000, price_on_request: false, duration_minutes: 30, image_url: "f.jpg", provider_profile_id: LEADER_P },
      { id_profile_service: 8, name: "Orçamento", description: "x", price_amount: null, price_on_request: true, duration_minutes: null, image_url: null, provider_profile_id: LEADER_P },
    ],
    products: [],
    professionals: [
      { id_profile: LEADER_P, name: "Líder", username: "lider", avatar_url: null, profession: "Barbeiro", is_leader: true, service_count: 2 },
      { id_profile: PRO_P, name: "Pro", username: "pro", avatar_url: "a.jpg", profession: null, is_leader: false, service_count: 0 },
    ],
    provider_profile_id: LEADER_P,
  });
});

test.after(() => pool.end && pool.end().catch(() => {}));
