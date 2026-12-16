// Separação de Política e Fitness, PF1: papéis `politica`/`fitness` e SPLIT_OUT.
const test = require("node:test");
const assert = require("node:assert");

const {
  ROLES,
  parseRole,
  getProcessRole,
  runsSite,
  runsGame,
  runsModule,
  parseSplitOut,
  getSplitOut,
  leaderLockKey,
} = require("../../src/utils/processRole");

test("PROCESS_ROLE aceita politica e fitness", () => {
  assert.deepStrictEqual(parseRole("politica"), { role: "politica", invalid: false });
  assert.deepStrictEqual(parseRole(" FITNESS "), { role: "fitness", invalid: false });
  assert.deepStrictEqual(parseRole("política"), { role: "all", invalid: true });
  assert.strictEqual(getProcessRole({ PROCESS_ROLE: "politica" }), "politica");
  assert.deepStrictEqual(ROLES, ["all", "site", "game", "politica", "fitness"]);
});

test("papéis de módulo não sobem site nem jogo", () => {
  for (const r of ["politica", "fitness"]) {
    assert.strictEqual(runsSite(r), false);
    assert.strictEqual(runsGame(r), false);
  }
});

test("chaves de líder: politica=3, fitness=4; as antigas não mudam", () => {
  assert.strictEqual(leaderLockKey("all"), 1);
  assert.strictEqual(leaderLockKey("site"), 1);
  assert.strictEqual(leaderLockKey("game"), 2);
  assert.strictEqual(leaderLockKey("politica"), 3);
  assert.strictEqual(leaderLockKey("fitness"), 4);
});

test("SPLIT_OUT: vazio = nada sai; lista; caixa/espaços; desconhecido ignorado com aviso", () => {
  assert.deepStrictEqual(parseSplitOut(undefined), { modules: [], unknown: [] });
  assert.deepStrictEqual(parseSplitOut(""), { modules: [], unknown: [] });
  assert.deepStrictEqual(parseSplitOut("politica"), { modules: ["politica"], unknown: [] });
  assert.deepStrictEqual(parseSplitOut(" Fitness , POLITICA,fitness"), {
    modules: ["politica", "fitness"],
    unknown: [],
  });
  assert.deepStrictEqual(parseSplitOut("politica,jogo, game"), {
    modules: ["politica"],
    unknown: ["jogo", "game"],
  });
  assert.deepStrictEqual(getSplitOut({}), []);
  assert.deepStrictEqual(getSplitOut({ SPLIT_OUT: "fitness politica" }), ["politica", "fitness"]);
});

test("runsModule: all/site sem SPLIT_OUT = idêntico a hoje (tudo no processo)", () => {
  for (const r of ["all", "site"]) {
    assert.strictEqual(runsModule(r, "politica", {}), true);
    assert.strictEqual(runsModule(r, "fitness", {}), true);
    assert.strictEqual(runsModule(r, "politica", { SPLIT_OUT: "" }), true);
  }
});

test("runsModule: SPLIT_OUT tira só o módulo listado do site", () => {
  const env = { SPLIT_OUT: "politica" };
  assert.strictEqual(runsModule("site", "politica", env), false);
  assert.strictEqual(runsModule("site", "fitness", env), true);
  assert.strictEqual(runsModule("all", "politica", env), false);
  const ambos = { SPLIT_OUT: "politica,fitness" };
  assert.strictEqual(runsModule("site", "politica", ambos), false);
  assert.strictEqual(runsModule("site", "fitness", ambos), false);
});

test("runsModule: papel do módulo serve só o seu; game nunca", () => {
  const env = { SPLIT_OUT: "politica,fitness" };
  assert.strictEqual(runsModule("politica", "politica", env), true);
  assert.strictEqual(runsModule("politica", "fitness", env), false);
  assert.strictEqual(runsModule("fitness", "fitness", {}), true);
  assert.strictEqual(runsModule("fitness", "politica", {}), false);
  assert.strictEqual(runsModule("game", "politica", {}), false);
  assert.strictEqual(runsModule("game", "fitness", {}), false);
});

test("runsModule: módulo desconhecido é erro de programação", () => {
  assert.throws(() => runsModule("all", "esportes", {}), /módulo desconhecido/);
});
