const test = require("node:test");
const assert = require("node:assert");
const { createOpsAlert, _internals } = require("../../src/services/OpsAlertService");

function mk(env, { emailFail = false, status = 200 } = {}) {
  const calls = { email: [], wa: [] };
  const svc = createOpsAlert({
    env,
    sendEmail: async (m) => {
      if (emailFail) throw new Error("boom");
      calls.email.push(m);
    },
    fetch: async (url, opt) => {
      calls.wa.push({ url, body: JSON.parse(opt.body) });
      return { ok: status === 200, status, json: async () => ({ error: { code: 131, message: "x" } }) };
    },
  });
  return { svc, calls };
}

const FULL = {
  OPS_ALERT_EMAILS: "a@x.com, b@x.com",
  OPS_ALERT_WHATSAPP: "+55 (11) 90000-0000",
  OPS_ALERT_WA_PHONE_ID: "999",
  META_SYSTEM_USER_TOKEN: "tok",
};

test("manda e-mail e modelo do WhatsApp", async () => {
  const { svc, calls } = mk(FULL);
  const out = await svc.send({ subject: "S", summary: "linha\ncom quebra", ref: 7, lines: ["<b>1</b>"] });
  assert.deepStrictEqual(out, { email: { sent: 2 }, whatsapp: { sent: 1 } });
  assert.deepStrictEqual(calls.email[0].to, ["a@x.com", "b@x.com"]);
  assert.match(calls.email[0].html, /&lt;b&gt;1&lt;\/b&gt;/);
  const b = calls.wa[0].body;
  assert.strictEqual(calls.wa[0].url, "https://graph.facebook.com/v21.0/999/messages");
  assert.strictEqual(b.to, "5511900000000");
  assert.strictEqual(b.template.name, "alerta_garantia_admin");
  assert.deepStrictEqual(b.template.components[0].parameters.map((p) => p.text), ["linha com quebra", "7"]);
});

test("sem configuração: os dois canais ficam quietos sem erro", async () => {
  const { svc, calls } = mk({});
  const out = await svc.send({ summary: "x", ref: 1 });
  assert.deepStrictEqual(out, { email: { skipped: "sem_destinatario" }, whatsapp: { skipped: "sem_destinatario" } });
  assert.strictEqual(calls.wa.length, 0);
});

test("um canal falhar não impede o outro nem lança", async () => {
  const { svc, calls } = mk(FULL, { emailFail: true });
  const out = await svc.send({ summary: "x", ref: 1 });
  assert.deepStrictEqual(out.email, { error: true });
  assert.deepStrictEqual(out.whatsapp, { sent: 1 });
  const r2 = await mk(FULL, { status: 400 }).svc.send({ summary: "x", ref: 1 });
  assert.deepStrictEqual(r2.whatsapp, { error: true });
  assert.deepStrictEqual(r2.email, { sent: 2 });
});

test("variável do modelo nunca vazia", () => {
  assert.strictEqual(_internals.templateParam(""), "-");
  assert.deepStrictEqual(_internals.list(" a, ,b "), ["a", "b"]);
});
