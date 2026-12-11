// src/controllers/SellerOnboardingController.js
// /recebimentos — a conta de recebimento de quem vende (trilho de custódia, A4).
const SellerOnboardingService = require("../services/payments/SellerOnboardingService");
const { createLogger } = require("../utils/logger");

const log = createLogger("SellerOnboardingController");

/** Erro do serviço/gateway → HTTP com mensagem curta e código; o resto é 500 genérico. */
function fail(res, err) {
  const st = Number(err && err.statusCode);
  if (st >= 400 && st < 600 && (err.name === "OnboardingError" || err.name === "AsaasError")) {
    return res.status(st).json({ error: err.message, code: err.code || null });
  }
  log.error("unexpected", { message: err && err.message });
  return res.status(500).json({ error: "Não foi possível carregar seus recebimentos.", code: "internal" });
}

const userIdOf = (req) => (req.user && (req.user.id_user || req.user.id)) || null;

class SellerOnboardingController {
  static async getMine(req, res) {
    try {
      return res.json(await SellerOnboardingService.getMine(userIdOf(req)));
    } catch (err) {
      return fail(res, err);
    }
  }

  static async start(req, res) {
    try {
      return res.status(201).json(await SellerOnboardingService.start(userIdOf(req), req.body || {}));
    } catch (err) {
      return fail(res, err);
    }
  }

  static async refresh(req, res) {
    try {
      return res.json(await SellerOnboardingService.refresh(userIdOf(req)));
    } catch (err) {
      return fail(res, err);
    }
  }
}

module.exports = SellerOnboardingController;
