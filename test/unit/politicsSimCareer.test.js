// test/unit/politicsSimCareer.test.js — Simulador 3D, fatia A10 (carreira), motor puro.
const test = require("node:test");
const assert = require("node:assert");
const Career = require("../../src/politics/simulator/career");
const Rules = require("../../src/politics/simulator/rules");

const C = Rules.modelFor("2027.2").CAREER;

test("nível: curva 125 × L × (L − 1) e progresso", () => {
  assert.strictEqual(Career.levelOf(0, C).level, 1);
  assert.strictEqual(Career.levelOf(249, C).level, 1);
  assert.strictEqual(Career.levelOf(250, C).level, 2);
  assert.strictEqual(Career.levelOf(749, C).level, 2);
  assert.strictEqual(Career.levelOf(750, C).level, 3);
  assert.strictEqual(Career.levelOf(1500, C).level, 4);
  const l = Career.levelOf(500, C);
  assert.deepStrictEqual([l.level_start_xp, l.next_level_xp, l.progress], [250, 750, 0.5]);
  assert.strictEqual(Career.levelOf(1e12, C).level, C.levelMax);
  assert.strictEqual(Career.levelOf(-5, C).xp, 0);
});

test("marcos: anos, mandato, lei, entrega, alerta e projeto com chave estável", () => {
  const m = Career.stepMilestones({ season: "2047-07", from: 10, to: 25, months: 48,
    voted: [{ id: "7", code: "PL 1", result: "approved" }, { id: "8", code: "PL 2", result: "rejected" }],
    completed: [{ id: "5", code: "PL 0" }], resolved: [{ building: "hospital", id: "lotacao" }], won: [{ id: "3", label: "Fábrica" }] }, C);
  const keys = m.map((x) => x.dedup_key);
  assert.deepStrictEqual(keys, ["marco:posse:2047-07", "marco:ano:2047-07:1", "marco:ano:2047-07:2", "marco:lei:7", "marco:entrega:5",
    "marco:alerta:2047-07:hospital:lotacao:25", "marco:projeto:2047-07:3"]);
  const again = Career.stepMilestones({ season: "2047-07", from: 10, to: 25, months: 48, voted: [{ id: "7", result: "approved" }] }, C);
  assert.strictEqual(again.find((x) => x.code === "lei_aprovada").dedup_key, "marco:lei:7"); // mesmo fato = mesma chave
  const end = Career.stepMilestones({ season: "2047-07", from: 46, to: 48, months: 48 }, C);
  assert.ok(end.some((x) => x.code === "mandato_concluido"));
  assert.ok(end.some((x) => x.dedup_key === "marco:ano:2047-07:4"));
  assert.strictEqual(Career.stepMilestones({ season: "s", from: 0, to: 0, months: 48 }, C).length, 0);
});

test("teto por temporada (anti-farming)", () => {
  const items = Array.from({ length: 15 }, (_, i) => ({ code: "alerta_resolvido", dedup_key: `k${i}` }));
  assert.strictEqual(Career.capMilestones(items, {}, C).length, C.milestones.alerta_resolvido.cap);
  assert.strictEqual(Career.capMilestones(items, { alerta_resolvido: 10 }, C).length, 2);
  assert.strictEqual(Career.capMilestones([{ code: "posse" }], { posse: 1 }, C).length, 0);
});

test("conquistas do passo e de colocação", () => {
  const a = Career.stepAchievements({ season: "2047-07", to: 48, closedNow: true, approvedLaw: true, wonProject: false, mandatesDone: 3,
    cashCents: 10, fiscalPenalties: 0, score: 71, dilemmas: { answered: 2, accepted: 0 } }, C);
  const codes = a.map((x) => x.code).sort();
  assert.deepStrictEqual(codes, ["contas_em_dia", "gestao_exemplar", "mao_limpa", "primeira_lei", "primeiro_mandato", "veterano"]);
  assert.strictEqual(a.find((x) => x.code === "primeira_lei").dedup_key, "conquista:primeira_lei");
  assert.strictEqual(a.find((x) => x.code === "mao_limpa").dedup_key, "conquista:mao_limpa:2047-07");
  const b = Career.stepAchievements({ season: "x", to: 48, closedNow: true, mandatesDone: 1, cashCents: -1, fiscalPenalties: 0, score: 50, dilemmas: { answered: 1, accepted: 1 } }, C);
  assert.deepStrictEqual(b.map((x) => x.code), ["primeiro_mandato"]);
  assert.deepStrictEqual(Career.placementAchievements({ season: "s", position: 1, total: 3, months: 48 }, C).map((x) => x.code), ["entre_os_melhores", "campeao_nacional"]);
  assert.deepStrictEqual(Career.placementAchievements({ season: "s", position: 2, total: 3, months: 48 }, C), []);
  assert.deepStrictEqual(Career.placementAchievements({ season: "s", position: 10, total: 100, months: 48 }, C).map((x) => x.code), ["entre_os_melhores"]);
  assert.strictEqual(Career.placementAchievements({ season: "s", position: 1, total: 1, months: 48 }, C).find((x) => x.kind === "trofeu").code, "campeao_nacional");
});

test("elegibilidade: responsabilizado fica fora pela janela", () => {
  const rec = [{ id: 9, season_id: "2047-07", status: "responsabilizado", sanctions: { ineligible_seasons: 1 } }];
  assert.strictEqual(Career.eligibility(rec, "2047-07").eligible, false);
  assert.strictEqual(Career.eligibility(rec, "2047-07").until_season, "2047-07");
  assert.strictEqual(Career.eligibility(rec, "2047-08").eligible, true);
  assert.strictEqual(Career.eligibility(rec, "2047-06").eligible, true);
  const two = [{ id: 1, season_id: "2047-12", status: "responsabilizado", sanctions: { ineligible_seasons: 2 } }];
  assert.strictEqual(Career.eligibility(two, "2048-01").eligible, false);
  assert.strictEqual(Career.eligibility(two, "2048-02").eligible, true);
  assert.strictEqual(Career.eligibility([{ season_id: "2047-07", status: "nao_apurado" }], "2047-07").eligible, true);
});

test("promoção: top 1 elegível, pula inelegível, sem elegível = ninguém", () => {
  const rows = [
    { session_id: 1, id_user: "a", position: 1, score: 80, eligible: false, final: true },
    { session_id: 2, id_user: "b", position: 2, score: 75, eligible: true, final: true },
    { session_id: 3, id_user: "c", position: 3, score: 70, eligible: true, final: true },
  ];
  const p = Career.promote(rows, { category: "governador", season: "2047-12" });
  assert.deepStrictEqual([p.status, p.id_user, p.position, p.for_season, p.skipped_ineligible], ["promovido", "b", 2, "2048-01", 1]);
  const none = Career.promote([rows[0]], { category: "governador", season: "2047-07" });
  assert.deepStrictEqual([none.status, none.id_user], ["sem_elegiveis", null]);
  assert.strictEqual(Career.promote([], { category: "presidente", season: "2047-07" }).status, "sem_elegiveis");
});

test("temporadas, NPC, card e token", () => {
  assert.strictEqual(Career.seasonAdd("2047-12", 1), "2048-01");
  assert.strictEqual(Career.seasonAdd("2048-01", -1), "2047-12");
  assert.strictEqual(Career.npcHolder("governador", "2027-01").npc, true);
  const card = Career.shareCard({ kind: "temporada", profile: { level: 3, xp: 900 }, season: "2047-07",
    mandate: { municipio: { nome: "X", uf: "SP" }, score: 61.2, position: 2, total: 9 } });
  assert.strictEqual(card.selo, "SIMULAÇÃO");
  assert.ok(card.lines.includes("Posição nacional: 2º de 9"));
  assert.strictEqual(Career.tokenFor("u", "temporada", "2047-07"), Career.tokenFor("u", "temporada", "2047-07"));
  assert.match(Career.tokenFor("u", "k", "r"), /^[0-9a-f]{24}$/);
  const r = Career.rules(C);
  assert.ok(r.not_counted.includes("login"));
});
