const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const C = require("../controllers/EscrowDisputeController");

// Fila do admin da garantia de 8 dias (A5): contestações e garantias que não liberaram.
const router = Router();
const admin = [authMiddleware, roleMiddleware("Administrator")];

router.get("/", ...admin, C.adminQueue);
router.post("/:id/decidir", ...admin, C.adminDecide);

module.exports = router;
