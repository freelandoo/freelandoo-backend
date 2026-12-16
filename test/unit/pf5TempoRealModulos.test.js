"use strict";
// PF5 (separação de Política e Fitness): nos papéis `politica`/`fitness` o socket.io
// não sobe; `realtime.emitToUser` vai ao site pela ponte `mm_site` e o site entrega
// só aos sockets dele. Nos outros papéis sem `io` nada muda.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const bridge = require("../../src/realtime/gameBridge");
const socket = require("../../src/realtime/socket");

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function withRole(role, fn) {
  const old = process.env.PROCESS_ROLE;
  if (role === undefined) delete process.env.PROCESS_ROLE;
  else process.env.PROCESS_ROLE = role;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (old === undefined) delete process.env.PROCESS_ROLE;
      else process.env.PROCESS_ROLE = old;
      bridge._reset();
    });
}

function fakePool(sent) {
  return { query: async (sql, args) => sent.push({ sql, args }) };
}

for (const role of ["fitness", "politica"]) {
  test(`papel ${role}: emitToUser sem io sai por mm_site para aquela pessoa`, () =>
    withRole(role, async () => {
      const sent = [];
      bridge._reset();
      bridge.configure({ role, pool: fakePool(sent) });
      socket.emitToUser(uid(3), "fitness:proposal", { id_proposal: "p1" });
      socket.emitToUser(uid(4), "academy-fee:changed", { status: "paid" });
      await bridge.flush();
      assert.strictEqual(sent.length, 1);
      assert.match(sent[0].sql, /pg_notify/);
      assert.strictEqual(sent[0].args[0], bridge.CHANNEL_SITE);
      const body = JSON.parse(sent[0].args[1]);
      assert.deepStrictEqual(body.e, [
        { ev: "fitness:proposal", u: uid(3), p: { id_proposal: "p1" } },
        { ev: "academy-fee:changed", u: uid(4), p: { status: "paid" } },
      ]);
    }));
}

for (const role of [undefined, "all", "site", "game"]) {
  test(`papel ${role || "(sem env)"}: emitToUser sem io não manda nada (igual a antes)`, () =>
    withRole(role, async () => {
      const sent = [];
      bridge._reset();
      bridge.configure({ role: role || "all", pool: fakePool(sent) });
      socket.emitToUser(uid(5), "fitness:proposal", {});
      await bridge.flush();
      assert.strictEqual(sent.length, 0);
    }));
}

test("site: o que chega por mm_site vai aos sockets DESTE processo (sem eco pelo adapter)", () => {
  const calls = [];
  const orig = { u: socket.emitToUserLocal, a: socket.emitToAllLocal, gu: socket.emitToUser, ga: socket.emitToAll };
  socket.emitToUserLocal = (u, ev, p) => calls.push(["local-user", u, ev, p]);
  socket.emitToAllLocal = (ev, p) => calls.push(["local-all", ev, p]);
  socket.emitToUser = () => calls.push(["global"]);
  socket.emitToAll = () => calls.push(["global"]);
  try {
    const n = bridge.handleSiteNotify(
      JSON.stringify({ e: [{ ev: "training-queue:remind", u: uid(6), p: { id_academy: "a" } }, { ev: "mm:god", p: 1 }] }),
    );
    assert.strictEqual(n, 2);
    assert.deepStrictEqual(calls, [
      ["local-user", uid(6), "training-queue:remind", { id_academy: "a" }],
      ["local-all", "mm:god", 1],
    ]);
  } finally {
    socket.emitToUserLocal = orig.u;
    socket.emitToAllLocal = orig.a;
    socket.emitToUser = orig.gu;
    socket.emitToAll = orig.ga;
  }
});

test("emit local sem io não quebra", () => {
  socket.emitToUserLocal(uid(1), "x", {});
  socket.emitToAllLocal("x", {});
});

test("index.js: ouvinte mm_site no site também com SPLIT_OUT (all sem env = como antes)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "..", "index.js"), "utf8");
  assert.match(src, /processRole === "site" \|\| processRoleUtil\.getSplitOut\(\)\.length/);
});
