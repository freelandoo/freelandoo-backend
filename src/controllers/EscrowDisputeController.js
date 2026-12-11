// src/controllers/EscrowDisputeController.js
// Garantia de 8 dias (trilho de custódia, A5): compras e vendas em garantia, contestação e a fila do admin.
const DisputeService = require("../services/payments/DisputeService");
const { createLogger } = require("../utils/logger");

const log = createLogger("EscrowDisputeController");

function fail(res, err) {
  const st = Number(err && err.statusCode);
  if (err && err.name === "DisputeError" && st >= 400 && st < 600) {
    return res.status(st).json({ error: err.message, code: err.code || null });
  }
  log.error("unexpected", { message: err && err.message });
  return res.status(500).json({ error: "Não foi possível concluir agora. Tente de novo.", code: "internal" });
}

const userIdOf = (req) => (req.user && (req.user.id_user || req.user.id)) || null;

const wrap = (fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return fail(res, err);
  }
};

module.exports = {
  // comprador
  myPurchases: wrap(async (req, res) => res.json({ items: await DisputeService.listMine(userIdOf(req), "buyer") })),
  openDispute: wrap(async (req, res) =>
    res.status(201).json(await DisputeService.openDispute(userIdOf(req), req.params.id, req.body || {}))
  ),
  // vendedor
  mySales: wrap(async (req, res) => res.json({ items: await DisputeService.listMine(userIdOf(req), "seller") })),
  respond: wrap(async (req, res) => res.json(await DisputeService.respond(userIdOf(req), req.params.id, req.body || {}))),
  // admin
  adminQueue: wrap(async (req, res) => res.json({ items: await DisputeService.adminQueue() })),
  adminDecide: wrap(async (req, res) => res.json(await DisputeService.decide(userIdOf(req), req.params.id, req.body || {}))),
};
