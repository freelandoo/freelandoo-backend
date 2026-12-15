// G-19 (auditoria global, P1-5): visita ao perfil — 1 por visitante, por perfil,
// por dia; gravação fora do caminho da resposta; XP só para visita logada que gravou.
const test = require("node:test");
const assert = require("node:assert");

const XpStorage = require("../../src/storages/XpStorage");
const RankingStorage = require("../../src/storages/RankingStorage");
const RankingController = require("../../src/controllers/RankingController");

const PROFILE = "32d09ca5-53a4-4647-841b-ebde6e376499";
const USER = "f8a02a5a-47af-46e6-a6c6-ff2f535c0abc";

// Banco falso: guarda as visitas gravadas e imita o INSERT ... WHERE NOT EXISTS.
function fakeDb({ owner = null, failInsert = false } = {}) {
  const visits = [];
  const log = [];
  let released = 0;
  const client = {
    async query(sql, params) {
      log.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
      if (!/INSERT INTO profile_visits/.test(sql)) return { rows: [], rowCount: 0 };
      if (failInsert) throw new Error("boom");
      const [id_profile, id_user, ip] = params;
      if (id_user && id_user === owner) return { rows: [], rowCount: 0 };
      const dup = visits.some((v) =>
        v.id_profile === id_profile && (id_user ? v.id_user === id_user : !v.id_user && v.ip === ip));
      if (dup) return { rows: [], rowCount: 0 };
      visits.push({ id_profile, id_user, ip });
      return { rows: [{ dia: "2026-12-15" }], rowCount: 1 };
    },
    release() { released++; },
  };
  return { visits, log, get released() { return released; }, async connect() { return client; } };
}

function withAward(fn) {
  const calls = [];
  const orig = XpStorage.award;
  XpStorage.award = async (db, args) => { calls.push(args); };
  return Promise.resolve(fn(calls)).finally(() => { XpStorage.award = orig; });
}

test("anônimo: 1 visita por IP por dia, sem XP", () => withAward(async (xp) => {
  const db = fakeDb();
  const a = await RankingStorage.recordVisit(db, { id_profile: PROFILE, id_user: null, visitor_ip: "1.1.1.1" });
  const b = await RankingStorage.recordVisit(db, { id_profile: PROFILE, id_user: null, visitor_ip: "1.1.1.1" });
  const c = await RankingStorage.recordVisit(db, { id_profile: PROFILE, id_user: null, visitor_ip: "2.2.2.2" });
  assert.deepStrictEqual([a.inserted, b.inserted, c.inserted], [true, false, true]);
  assert.strictEqual(db.visits.length, 2);
  assert.strictEqual(xp.length, 0);
  assert.strictEqual(db.released, 3);
}));

test("logado: 1 visita por dia mesmo trocando de IP, XP uma vez com o dia no source_id", () => withAward(async (xp) => {
  const db = fakeDb();
  await RankingStorage.recordVisit(db, { id_profile: PROFILE, id_user: USER, visitor_ip: "1.1.1.1" });
  await RankingStorage.recordVisit(db, { id_profile: PROFILE, id_user: USER, visitor_ip: "9.9.9.9" });
  assert.strictEqual(db.visits.length, 1);
  assert.strictEqual(xp.length, 1);
  assert.strictEqual(xp[0].event_type, "profile_visit");
  assert.strictEqual(xp[0].source_id, `${USER}_${PROFILE}_2026-12-15`);
  assert.ok(db.log.includes("SELECT pg_advisory_xact_lock(hashtextextended($1,"));
}));

test("dono visitando o próprio perfil não grava nem ganha XP", () => withAward(async (xp) => {
  const db = fakeDb({ owner: USER });
  const r = await RankingStorage.recordVisit(db, { id_profile: PROFILE, id_user: USER, visitor_ip: "1.1.1.1" });
  assert.strictEqual(r.inserted, false);
  assert.strictEqual(xp.length, 0);
}));

test("sem visitante identificável não toca no banco", async () => {
  const db = fakeDb();
  const r = await RankingStorage.recordVisit(db, { id_profile: PROFILE, id_user: null, visitor_ip: null });
  assert.strictEqual(r.inserted, false);
  assert.strictEqual(db.log.length, 0);
});

test("erro no INSERT faz ROLLBACK e devolve a conexão", async () => {
  const db = fakeDb({ failInsert: true });
  await assert.rejects(RankingStorage.recordVisit(db, { id_profile: PROFILE, id_user: null, visitor_ip: "1.1.1.1" }));
  assert.ok(db.log.includes("ROLLBACK"));
  assert.strictEqual(db.released, 1);
});

function fakeRes() {
  return {
    code: null, body: null, ended: false,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; this.ended = true; return this; },
    end() { this.ended = true; return this; },
  };
}

test("controller responde 204 antes de a gravação terminar", async () => {
  const orig = RankingStorage.recordVisit;
  let resolveRec;
  const calls = [];
  RankingStorage.recordVisit = (db, args) => { calls.push(args); return new Promise((r) => { resolveRec = r; }); };
  try {
    const res = fakeRes();
    await RankingController.recordVisit({ body: { id_profile: PROFILE }, user: { id_user: USER }, ip: "3.3.3.3" }, res);
    assert.strictEqual(res.code, 204);
    assert.ok(res.ended);
    assert.strictEqual(calls.length, 0, "grava só depois da resposta");
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(calls[0], { id_profile: PROFILE, id_user: USER, visitor_ip: "3.3.3.3" });
    resolveRec({ inserted: true });
  } finally {
    RankingStorage.recordVisit = orig;
  }
});

test("controller: erro da gravação não derruba nada", async () => {
  const orig = RankingStorage.recordVisit;
  RankingStorage.recordVisit = async () => { throw new Error("banco fora"); };
  try {
    const res = fakeRes();
    await RankingController.recordVisit({ body: { id_profile: PROFILE }, ip: "3.3.3.3" }, res);
    assert.strictEqual(res.code, 204);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  } finally {
    RankingStorage.recordVisit = orig;
  }
});

test("controller: id_profile ausente ou inválido = 400", async () => {
  for (const body of [{}, { id_profile: "abc" }, { id_profile: "1; drop table x" }]) {
    const res = fakeRes();
    await RankingController.recordVisit({ body, ip: "1.1.1.1" }, res);
    assert.strictEqual(res.code, 400);
  }
});
