const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const rateLimit = require("../middlewares/rateLimit");
const C = require("../controllers/MpConnectController");

// Conta de recebimento conectada para o Split 1:1 (Projeto B, B10, mig 746).
const router = Router();

router.post("/oauth/start", authMiddleware, rateLimit.checkout, C.start);
router.get("/oauth/callback", rateLimit.checkout, C.callback);
router.get("/conexao", authMiddleware, C.status);
router.delete("/conexao", authMiddleware, rateLimit.checkout, C.disconnect);

module.exports = router;
