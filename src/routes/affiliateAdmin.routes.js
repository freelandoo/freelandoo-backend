const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const AffiliateAdminController = require("../controllers/AffiliateAdminController");
const asyncHandler = require("../utils/asyncHandler");

const router = Router();
const admin = [authMiddleware, roleMiddleware("Administrator")];

// Affiliates
router.get("/", ...admin, asyncHandler(AffiliateAdminController.list));
router.post("/", ...admin, asyncHandler(AffiliateAdminController.upsert));
router.patch("/:id/status", ...admin, asyncHandler(AffiliateAdminController.updateStatus));

// Settings (versionado)
router.get("/settings", ...admin, asyncHandler(AffiliateAdminController.listSettings));
router.post("/settings", ...admin, asyncHandler(AffiliateAdminController.createSettings));

// Programa: regras por tipo de compra + trilhos globais (mig 192).
router.get("/rules", ...admin, asyncHandler(AffiliateAdminController.listRules));
router.patch("/rules/:source_context", ...admin, asyncHandler(AffiliateAdminController.updateRule));
router.post("/program", ...admin, asyncHandler(AffiliateAdminController.createProgramSettings));

// Vínculos (mig 193)
router.delete("/referrals/:id", ...admin, asyncHandler(AffiliateAdminController.releaseReferral));

// Coupon override
router.put("/coupons/:id_coupon/override", ...admin, asyncHandler(AffiliateAdminController.upsertOverride));
router.delete("/coupons/:id_coupon/override", ...admin, asyncHandler(AffiliateAdminController.deleteOverride));

// Conversions
router.get("/conversions", ...admin, asyncHandler(AffiliateAdminController.listConversions));

// Governance
router.get("/overview", ...admin, asyncHandler(AffiliateAdminController.overview));
router.get("/audit", ...admin, asyncHandler(AffiliateAdminController.listAudit));
router.post("/conversions/:id_conversion/resolve-dispute", ...admin, asyncHandler(AffiliateAdminController.resolveDispute));

// Payouts
router.get("/payouts/summary", ...admin, asyncHandler(AffiliateAdminController.payoutsSummary));
router.get("/payouts/eligible", ...admin, asyncHandler(AffiliateAdminController.listEligible));
router.get("/payouts", ...admin, asyncHandler(AffiliateAdminController.listBatches));
router.post("/payouts", ...admin, asyncHandler(AffiliateAdminController.createBatch));
router.get("/payouts/:id_batch", ...admin, asyncHandler(AffiliateAdminController.getBatch));
router.patch("/payouts/:id_batch/status", ...admin, asyncHandler(AffiliateAdminController.updateBatchStatus));

// Painel admin afiliados — detalhes + atalho 1-clique
router.get("/:id_affiliate/conversions", ...admin, asyncHandler(AffiliateAdminController.listAffiliateConversions));
router.post("/:id_affiliate/pay-now", ...admin, asyncHandler(AffiliateAdminController.payConversionsNow));
// B8: comissão em Gold para afiliado sem CNPJ (regra fiscal ligada).
router.post("/:id_affiliate/pay-gold", ...admin, asyncHandler(AffiliateAdminController.payConversionsInGold));

module.exports = router;
