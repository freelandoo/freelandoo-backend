const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const rateLimit = require("../middlewares/rateLimit");
const SellerOnboardingController = require("../controllers/SellerOnboardingController");
const EscrowDisputeController = require("../controllers/EscrowDisputeController");

const router = Router();

router.get("/me", authMiddleware, SellerOnboardingController.getMine);
router.post("/me", authMiddleware, rateLimit.checkout, SellerOnboardingController.start);
router.post("/me/refresh", authMiddleware, rateLimit.checkout, SellerOnboardingController.refresh);

// Garantia de 8 dias (A5). Vendas: o vendedor vê e responde contestação. Compras: o comprador vê e contesta.
router.get("/vendas", authMiddleware, EscrowDisputeController.mySales);
router.post("/vendas/:id/responder", authMiddleware, rateLimit.checkout, EscrowDisputeController.respond);
router.get("/compras", authMiddleware, EscrowDisputeController.myPurchases);
router.post("/compras/:id/contestar", authMiddleware, rateLimit.checkout, EscrowDisputeController.openDispute);

module.exports = router;
