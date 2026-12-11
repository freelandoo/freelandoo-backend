const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const rateLimit = require("../middlewares/rateLimit");
const SellerOnboardingController = require("../controllers/SellerOnboardingController");

const router = Router();

router.get("/me", authMiddleware, SellerOnboardingController.getMine);
router.post("/me", authMiddleware, rateLimit.checkout, SellerOnboardingController.start);
router.post("/me/refresh", authMiddleware, rateLimit.checkout, SellerOnboardingController.refresh);

module.exports = router;
