const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const AudioTrackController = require("../controllers/AudioTrackController");
const asyncHandler = require("../utils/asyncHandler");

const router = Router();

// Público (autenticado): picker de música do composer.
router.get("/", authMiddleware, asyncHandler(AudioTrackController.listPublic));
// "Mais tocadas" (top 10 por escolhas + visualizações).
router.get("/top", authMiddleware, asyncHandler(AudioTrackController.listTop));

module.exports = router;
