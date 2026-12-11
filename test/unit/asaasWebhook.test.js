// test/unit/asaasWebhook.test.js
//
// O webhook do trilho de custódia com banco, confirmador e gateway DUBLADOS.
// Segura: entrega só em PAYMENT_RECEIVED e uma vez; estorno fecha a garantia;
// vencido não cancela pedido pago; split nunca libera; token obrigatório.
const test = require("node:test");
const assert = require("node:assert");

const svc = require("../../src/services/payments/AsaasWebhookService");
const Controller = require("../../src/controllers/AsaasWebhookController");

function harness({ intent = null, sellerKey = "v1:sealed", escrow = { id: "esc_1" }, escrowThrows = false } = {}) {
  const log = [];
  const claimed = new Map();
  const state = { intent: intent && { ...intent } };
  const deps = {
    pool: {},
    intents: {
      async getById(_c, id) {
        return state.intent && state.intent.id_payment_intent === id ? { ...state.intent } : null;
      },
      async getByProviderRef(_c, provider, ref) {
        return state.intent && state.intent.provider === provider && state.intent.provider_ref === ref ? { ...state.intent } : null;
      },
      async setStatus(_c, id, status) {
        log.push(["intent.status", id, status]);
        state.intent.status = status;
      },
      async setProviderRef(_c, id, ref) {
        log.push(["intent.ref", id, ref]);
        state.intent.provider_ref = ref;
      },
    },
    events: {
      async claim(_c, { event_id }) {
        const st = claimed.get(event_id);
        if (st === "done") return { row: null, duplicate: true };
        claimed.set(event_id, "pending");
        return { row: { event_id }, duplicate: false };
      },
      async markDone(_c, id) {
        claimed.set(id, "done");
      },
      async markFailed(_c, id) {
        claimed.set(id, "failed");
      },
    },
    vaquinhas: () => ({
      async handleAsaasPaymentEvent() {
        return { ignored: true, reason: "not_vaquinha_sponsorship" };
      },
    }),
    confirmer: () => ({
      async fulfillCheckoutSession(session) {
        log.push(["fulfill", session]);
      },
      async dispatchEvent(ev) {
        log.push(["dispatch", ev]);
      },
      async expireCheckoutSession(session, reason) {
        log.push(["expire", session.id, reason]);
      },
    }),
    rail: () => ({
      async getEscrow(paymentId, opts) {
        log.push(["getEscrow", paymentId, opts.sellerApiKeyEnc]);
        if (escrowThrows) throw Object.assign(new Error("x"), { code: "unavailable" });
        return escrow;
      },
    }),
    holds: {
      async sellerKeyForPayment() {
        return sellerKey;
      },
      async stampEscrowId(_c, pid, eid) {
        log.push(["hold.stamp", pid, eid]);
      },
      async markRefunded(_c, pid) {
        log.push(["hold.refunded", pid]);
      },
    },
  };
  return { service: svc.createAsaasWebhookService(deps), deps, log, state, claimed };
}

const INTENT = {
  id_payment_intent: "int_1",
  provider: "asaas",
  provider_ref: null,
  status: "created",
  amount_cents: 1990,
  currency: "BRL",
  payload: { type: "mm_char_sale", order: "9" },
  id_user: "u-buyer",
};
const pay = (over = {}) => ({ id: "pay_1", value: 19.9, netValue: 17.91, externalReference: "int_1", billingType: "PIX", ...over });
const ev = (event, payment = pay()) => ({ id: `evt_${event}`, event, payment });

test("PAYMENT_RECEIVED entrega pelo confirmador, com a session reidratada e o id da garantia carimbado", async () => {
  const h = harness({ intent: INTENT });
  const r = await h.service.processEvent(ev("PAYMENT_RECEIVED"));
  assert.deepStrictEqual(r, { ok: true, kind: "checkout_paid", escrow_stamped: true });
  const fulfill = h.log.find((l) => l[0] === "fulfill")[1];
  assert.strictEqual(fulfill.id, "int_1", "session.id é o da INTENÇÃO");
  assert.strictEqual(fulfill.payment_intent, "pay_1");
  assert.strictEqual(fulfill.provider, "asaas");
  assert.strictEqual(fulfill.amount_total, 1990);
  assert.deepStrictEqual(fulfill.metadata, INTENT.payload);
  assert.ok(h.log.some((l) => l[0] === "intent.ref" && l[2] === "pay_1"));
  assert.ok(h.log.some((l) => l[0] === "intent.status" && l[2] === "paid"));
  assert.ok(h.log.some((l) => l[0] === "hold.stamp" && l[1] === "pay_1" && l[2] === "esc_1"));
});

test("evento duplicado não entrega de novo", async () => {
  const h = harness({ intent: INTENT });
  await h.service.processEvent(ev("PAYMENT_RECEIVED"));
  const r2 = await h.service.processEvent(ev("PAYMENT_RECEIVED"));
  assert.deepStrictEqual(r2, { duplicate: true });
  assert.strictEqual(h.log.filter((l) => l[0] === "fulfill").length, 1);
});

test("mesma cobrança, evento diferente (RECEIVED e depois REFUNDED) não é duplicado", () => {
  assert.notStrictEqual(svc.eventKey(ev("PAYMENT_RECEIVED")), svc.eventKey(ev("PAYMENT_REFUNDED")));
  assert.strictEqual(svc.eventKey(ev("PAYMENT_RECEIVED")), "asaas:PAYMENT_RECEIVED:pay_1");
});

test("RECEIVED re-entregue com outra chave depois de pago não entrega duas vezes", async () => {
  const h = harness({ intent: { ...INTENT, status: "paid" } });
  const r = await h.service.dispatch(ev("PAYMENT_RECEIVED"));
  assert.deepStrictEqual(r, { ignored: true, reason: "already_settled" });
  assert.ok(!h.log.some((l) => l[0] === "fulfill"));
});

test("pagou menos que a intenção (ou valor ausente): não entrega", async () => {
  for (const value of [10, null, undefined]) {
    const h = harness({ intent: INTENT });
    const r = await h.service.dispatch(ev("PAYMENT_RECEIVED", pay({ value })));
    assert.deepStrictEqual(r, { ignored: true, reason: "amount_mismatch" }, `value=${value}`);
    assert.ok(!h.log.some((l) => l[0] === "fulfill"));
  }
});

test("garantia ainda não existe ou leitura falha: entrega mesmo assim (varredura completa depois)", async () => {
  for (const opt of [{ escrow: null }, { escrowThrows: true }, { sellerKey: null }]) {
    const h = harness({ intent: INTENT, ...opt });
    const r = await h.service.dispatch(ev("PAYMENT_RECEIVED"));
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.escrow_stamped, false);
    assert.ok(h.log.some((l) => l[0] === "fulfill"));
  }
});

test("PAYMENT_REFUNDED: estorno pelo confirmador, garantia fechada, intenção refunded", async () => {
  const h = harness({ intent: { ...INTENT, status: "paid", provider_ref: "pay_1" } });
  const r = await h.service.processEvent(ev("PAYMENT_REFUNDED"));
  assert.deepStrictEqual(r, { ok: true, kind: "refunded", partial: false });
  const d = h.log.find((l) => l[0] === "dispatch")[1];
  assert.strictEqual(d.type, "charge.refunded");
  assert.strictEqual(d.data.object.payment_intent, "pay_1");
  assert.strictEqual(d.data.object.amount, 1990);
  assert.strictEqual(d.data.object.amount_refunded, 1990);
  assert.ok(h.log.some((l) => l[0] === "hold.refunded" && l[1] === "pay_1"));
  assert.ok(h.log.some((l) => l[0] === "intent.status" && l[2] === "refunded"));
});

test("estorno PARCIAL não fecha garantia nem marca a intenção; valor estornado vai certo", async () => {
  const h = harness({ intent: { ...INTENT, status: "paid" } });
  const r = await h.service.dispatch(ev("PAYMENT_PARTIALLY_REFUNDED", pay({ refunds: [{ value: 5 }] })));
  assert.strictEqual(r.partial, true);
  assert.strictEqual(h.log.find((l) => l[0] === "dispatch")[1].data.object.amount_refunded, 500);
  assert.ok(!h.log.some((l) => l[0] === "hold.refunded"));
  assert.ok(!h.log.some((l) => l[0] === "intent.status"));
});

test("PAYMENT_OVERDUE expira o pedido não pago", async () => {
  const h = harness({ intent: INTENT });
  const r = await h.service.processEvent(ev("PAYMENT_OVERDUE"));
  assert.deepStrictEqual(r, { ok: true, kind: "checkout_expired" });
  assert.ok(h.log.some((l) => l[0] === "expire" && l[1] === "int_1" && l[2] === "asaas.payment_overdue"));
  assert.ok(h.log.some((l) => l[0] === "intent.status" && l[2] === "expired"));
});

test("vencido chegando DEPOIS de pago não cancela pedido entregue", async () => {
  const h = harness({ intent: { ...INTENT, status: "paid" } });
  const r = await h.service.dispatch(ev("PAYMENT_OVERDUE"));
  assert.deepStrictEqual(r, { ignored: true, reason: "already_settled" });
  assert.ok(!h.log.some((l) => l[0] === "expire"));
});

test("pago depois de expirado: nada entregue, motivo próprio", async () => {
  const h = harness({ intent: { ...INTENT, status: "expired", payload: { type: "polen_purchase", order: "9" } } });
  const { lines } = await quiet(() => h.service.dispatch(ev("PAYMENT_RECEIVED")));
  assert.deepStrictEqual(lines.result, { ignored: true, reason: "paid_after_settled" });
  assert.ok(!h.log.some((l) => l[0] === "fulfill"));
});

test("venda de personagem paga depois de expirada: o fluxo decide (entrega ou estorna)", async () => {
  const h = harness({ intent: { ...INTENT, status: "expired" } });
  const { lines } = await quiet(() => h.service.dispatch(ev("PAYMENT_RECEIVED")));
  assert.strictEqual(lines.result.late, true);
  assert.ok(h.log.some((l) => l[0] === "fulfill"));
});

test("Loja, carrinho e sinal do agendamento pagos depois de expirados: o fluxo decide (entrega com estoque ou devolve)", async () => {
  for (const type of ["profile_product_order", "store_cart", "booking_deposit", "course_purchase", "academy_fee"]) {
    const h = harness({ intent: { ...INTENT, status: "expired", payload: { type, order: "9", payment_rail: "asaas_escrow" } } });
    const { lines } = await quiet(() => h.service.dispatch(ev("PAYMENT_RECEIVED")));
    assert.strictEqual(lines.result.late, true, type);
    assert.ok(h.log.some((l) => l[0] === "fulfill"), type);
  }
});

test("Curso e mensalidade do trilho antigo pagos depois de expirados NÃO vão ao confirmador", async () => {
  for (const type of ["course_purchase", "academy_fee"]) {
    const h = harness({ intent: { ...INTENT, status: "expired", payload: { type, order: "9" } } });
    const { lines } = await quiet(() => h.service.dispatch(ev("PAYMENT_RECEIVED")));
    assert.strictEqual(lines.result.reason, "paid_after_settled", type);
    assert.ok(!h.log.some((l) => l[0] === "fulfill"), type);
  }
});

test("split nunca libera nada; CONFIRMED e eventos sem leitura são ignorados", async () => {
  for (const name of ["PAYMENT_SPLIT_DONE", "PAYMENT_SPLIT_CANCELLED", "PAYMENT_CONFIRMED", "PAYMENT_CREATED"]) {
    const h = harness({ intent: INTENT });
    const r = await h.service.dispatch(ev(name));
    assert.strictEqual(r.ignored, true, name);
    assert.strictEqual(h.log.length, 0, `${name} mexeu em algo`);
  }
});

test("ACCOUNT_STATUS_* vai ao cadastro da conta de recebimento, sem tocar em cobrança", async () => {
  const h = harness({ intent: INTENT });
  const seen = [];
  const service = svc.createAsaasWebhookService({
    ...h.deps,
    onboarding: () => ({
      async applyAccountStatusEvent(body) {
        seen.push(body.event);
        return { ok: true, status: "APPROVED" };
      },
    }),
  });
  const body = { id: "evt_acc", event: "ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", accountStatus: { id: "acc_1", general: "APPROVED" } };
  assert.deepStrictEqual(await service.dispatch(body), { ok: true, status: "APPROVED" });
  assert.deepStrictEqual(seen, ["ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED"]);
  assert.strictEqual(svc.eventKey(body), "asaas:ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED:evt:evt_acc");
  assert.strictEqual(h.log.length, 0);
});

test("cobrança que não é nossa / de outro provedor: ignorada, 2xx", async () => {
  let h = harness({ intent: null });
  assert.deepStrictEqual(await h.service.dispatch(ev("PAYMENT_RECEIVED")), { ignored: true, reason: "intent_not_found" });
  h = harness({ intent: { ...INTENT, provider: "mercadopago" } });
  const { lines } = await quiet(() => h.service.dispatch(ev("PAYMENT_RECEIVED")));
  assert.deepStrictEqual(lines.result, { ignored: true, reason: "intent_other_provider" });
});

test("falha no confirmador marca o evento como failed e sobe (para re-entrega)", async () => {
  const boom = harnessWithConfirmer(() => {
    throw new Error("banco fora");
  });
  await assert.rejects(boom.service.processEvent(ev("PAYMENT_RECEIVED")), /banco fora/);
  assert.strictEqual(boom.claimed.get("asaas:PAYMENT_RECEIVED:pay_1"), "failed");
});

function harnessWithConfirmer(fulfill) {
  const claimed = new Map();
  const service = svc.createAsaasWebhookService({
    pool: {},
    intents: { getById: async () => ({ ...INTENT }), getByProviderRef: async () => null, setStatus: async () => {}, setProviderRef: async () => {} },
    events: {
      claim: async (_c, { event_id }) => (claimed.set(event_id, "pending"), { duplicate: false }),
      markDone: async (_c, id) => claimed.set(id, "done"),
      markFailed: async (_c, id) => claimed.set(id, "failed"),
    },
    confirmer: () => ({ fulfillCheckoutSession: fulfill }),
    rail: () => ({ getEscrow: async () => null }),
    holds: { sellerKeyForPayment: async () => null },
  });
  return { service, claimed };
}

/** Roda silenciando o console (o serviço loga erro alto em alguns casos). */
async function quiet(fn) {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(" "));
  try {
    lines.result = await fn();
    return { lines };
  } finally {
    Object.assign(console, orig);
  }
}

// ───────────────────────────── Controller (token) ───────────────────────────

function fakeRes() {
  return {
    code: 200,
    body: null,
    status(c) {
      this.code = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
}

test("sem ASAAS_WEBHOOK_TOKEN: 503, nada processado", async () => {
  const prev = process.env.ASAAS_WEBHOOK_TOKEN;
  delete process.env.ASAAS_WEBHOOK_TOKEN;
  try {
    const res = fakeRes();
    await quiet(() => Controller.handleWebhook({ headers: { "asaas-access-token": "x" }, body: ev("PAYMENT_RECEIVED") }, res));
    assert.strictEqual(res.code, 503);
  } finally {
    if (prev !== undefined) process.env.ASAAS_WEBHOOK_TOKEN = prev;
  }
});

test("token errado ou ausente: 401", async () => {
  process.env.ASAAS_WEBHOOK_TOKEN = "tok-certo-123";
  try {
    for (const headers of [{}, { "asaas-access-token": "tok-errado-12" }, { "asaas-access-token": "tok" }]) {
      const res = fakeRes();
      await quiet(() => Controller.handleWebhook({ headers, body: ev("PAYMENT_RECEIVED") }, res));
      assert.strictEqual(res.code, 401, JSON.stringify(headers));
    }
  } finally {
    delete process.env.ASAAS_WEBHOOK_TOKEN;
  }
});

test("comparação de token: igual passa, resto não", () => {
  assert.strictEqual(Controller._sameToken("abc", "abc"), true);
  assert.strictEqual(Controller._sameToken("abd", "abc"), false);
  assert.strictEqual(Controller._sameToken("", ""), false);
  assert.strictEqual(Controller._sameToken(undefined, "abc"), false);
});

// ─────────────── A13: cobrança de assinatura (comunidade paga) ───────────────

test("cobrança de assinatura de comunidade: vai para a comunidade, carimba a garantia no pago, sem intenção", async () => {
  const h = harness({ intent: null });
  const seen = [];
  h.deps.memberships = () => ({
    async handleAsaasPaymentEvent(name, payment) {
      seen.push([name, payment.id]);
      return name === "PAYMENT_RECEIVED" ? { ok: true, renewal: true } : { ok: true, refunded: true };
    },
  });
  const service = svc.createAsaasWebhookService(h.deps);
  const out = await service.dispatch(ev("PAYMENT_RECEIVED", pay({ id: "pay_s1", subscription: "sub_1", externalReference: "cms_5" })));
  assert.strictEqual(out.subscription, true);
  assert.strictEqual(out.renewal, true);
  assert.deepStrictEqual(seen, [["PAYMENT_RECEIVED", "pay_s1"]]);
  assert.ok(h.log.some((l) => l[0] === "hold.stamp" && l[1] === "pay_s1"));
  assert.ok(!h.log.some((l) => l[0] === "fulfill"), "não passa pelo confirmador");
  const r = await service.dispatch(ev("PAYMENT_REFUNDED", pay({ id: "pay_s1", subscription: "sub_1" })));
  assert.strictEqual(r.refunded, true);
  assert.ok(!h.log.some((l) => l[0] === "dispatch"));
});

test("Pix de assinatura encerrada devolvido na hora: não carimba garantia", async () => {
  const h = harness({ intent: null });
  h.deps.memberships = () => ({ async handleAsaasPaymentEvent() { return { ok: true, refunded_late: true }; } });
  const out = await svc.createAsaasWebhookService(h.deps).dispatch(ev("PAYMENT_RECEIVED", pay({ subscription: "sub_x" })));
  assert.strictEqual(out.refunded_late, true);
  assert.ok(!h.log.some((l) => l[0] === "getEscrow"));
});

test("assinatura que não é de comunidade segue o caminho de sempre (intenção)", async () => {
  const h = harness({ intent: { ...INTENT } });
  h.deps.memberships = () => ({ async handleAsaasPaymentEvent() { return { ignored: true, reason: "not_community_membership" }; } });
  const out = await svc.createAsaasWebhookService(h.deps).dispatch(ev("PAYMENT_RECEIVED", pay({ subscription: "sub_outro" })));
  assert.strictEqual(out.ok, true);
  assert.ok(h.log.some((l) => l[0] === "fulfill"));
});

// ─────────────── A14b: cobrança de assinatura (patrocínio de bolsa) ───────────────

test("assinatura que não é de comunidade mas é de bolsa: vai para a vaquinha e carimba a garantia", async () => {
  const h = harness({ intent: null });
  const seen = [];
  h.deps.memberships = () => ({ async handleAsaasPaymentEvent() { return { ignored: true, reason: "not_community_membership" }; } });
  h.deps.vaquinhas = () => ({
    async handleAsaasPaymentEvent(name, payment) {
      seen.push([name, payment.id]);
      return { ok: true, renewal: false };
    },
  });
  const out = await svc.createAsaasWebhookService(h.deps).dispatch(ev("PAYMENT_RECEIVED", pay({ id: "pay_v1", subscription: "sub_v", externalReference: "vqs_x" })));
  assert.strictEqual(out.subscription, true);
  assert.deepStrictEqual(seen, [["PAYMENT_RECEIVED", "pay_v1"]]);
  assert.ok(h.log.some((l) => l[0] === "hold.stamp" && l[1] === "pay_v1"));
  assert.ok(!h.log.some((l) => l[0] === "fulfill"));
});

test("doação de vaquinha paga depois de vencer: só no trilho novo", () => {
  assert.strictEqual(svc.isLatePaidFlow({ type: "donation", payment_rail: "asaas_escrow" }), true);
  assert.strictEqual(svc.isLatePaidFlow({ type: "donation" }), false);
});
