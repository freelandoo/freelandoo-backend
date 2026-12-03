const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const ProfileProductController = require("../controllers/ProfileProductController");
const uploadPortfolioMedia = require("../middlewares/uploadPortfolioMedia");
const requireFeature = require("../middlewares/requireFeature");
const asyncHandler = require("../utils/asyncHandler");
const { productLink: productLinkLimiter } = require("../middlewares/rateLimit");

const router = Router({ mergeParams: true });

// Loja/Produtos desligada no Painel de Controle → bloqueia todo o CRUD de produtos.
router.use(requireFeature("store"));

router.get("/", authMiddleware, asyncHandler(ProfileProductController.list));
router.post("/", authMiddleware, asyncHandler(ProfileProductController.create));
// Antes de "/:id_profile_product" — senão "link-preview" vira id de produto.
router.post("/link-preview", authMiddleware, productLinkLimiter, asyncHandler(ProfileProductController.linkPreview));
router.patch("/:id_profile_product", authMiddleware, asyncHandler(ProfileProductController.update));
router.delete("/:id_profile_product", authMiddleware, asyncHandler(ProfileProductController.remove));

// ─── Mídias do produto ────────────────────────────────────────────────
router.get("/:id_profile_product/media", authMiddleware, asyncHandler(ProfileProductController.listMedia));
router.post("/:id_profile_product/media", authMiddleware, uploadPortfolioMedia.single("file"), asyncHandler(ProfileProductController.uploadMedia));
router.post("/:id_profile_product/media/from-url", authMiddleware, productLinkLimiter, asyncHandler(ProfileProductController.importMediaFromUrl));
router.patch("/:id_profile_product/media/reorder", authMiddleware, asyncHandler(ProfileProductController.reorderMedia));
router.delete("/:id_profile_product/media/:id_product_media", authMiddleware, asyncHandler(ProfileProductController.deleteMedia));

module.exports = router;
