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
// Fila de NFS-e (B6, mig 743).
router.get("/nfse", ...admin, asyncHandler(C.nfseMonth));
router.get("/nfse/export", ...admin, asyncHandler(C.nfseExport));
router.post("/nfse/:ym/exportadas", ...admin, asyncHandler(C.nfseMarkExported));
// Painel mensal (B7): JSON e o ZIP para o contador.
router.get("/mensal", ...admin, asyncHandler(C.monthReport));
router.get("/mensal/export", ...admin, asyncHandler(C.monthExport));
// Habitualidade do vendedor PF (B9, master §11): limites, lista do mês e varredura na hora.
router.get("/habitualidade", ...admin, asyncHandler(C.habitualityMonth));
router.put("/habitualidade", ...admin, asyncHandler(C.habitualityConfig));
router.post("/habitualidade/varrer", ...admin, asyncHandler(C.habitualityScan));

module.exports = router;
