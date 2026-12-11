const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const asyncHandler = require("../utils/asyncHandler");
const C = require("../controllers/FiscalAdminController");

// Painel admin fiscal — configuração (Projeto B, B3; migs 740/741).
const router = Router();
const admin = [authMiddleware, roleMiddleware("Administrator")];

router.get("/", ...admin, asyncHandler(C.overview));
router.put("/streams/:revenue_stream", ...admin, asyncHandler(C.updateStream));
router.post("/profiles", ...admin, asyncHandler(C.openProfile));
router.put("/months/:ym", ...admin, asyncHandler(C.upsertMonth));
router.put("/routes/:flow_type", ...admin, asyncHandler(C.updateRoute));

module.exports = router;
