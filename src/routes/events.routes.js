// Eventos (mig 763). Flag `eventos` fecha tudo (404) — o varredor roda
// independente dela para o catálogo já estar cheio quando ligar.
const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const optionalAuthMiddleware = require("../middlewares/optionalAuthMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const requireFeature = require("../middlewares/requireFeature");
const rateLimit = require("../middlewares/rateLimit");
const asyncHandler = require("../utils/asyncHandler");
const { sendServiceResult } = require("../utils/sendServiceResult");
const EventsService = require("../services/EventsService");

const router = Router();
const admin = [authMiddleware, roleMiddleware("Administrator")];
const send = (fn) => asyncHandler(async (req, res) => sendServiceResult(res, await fn(req)));

// Admin antes da flag: dá para encher e conferir o catálogo com ela desligada.
router.post("/admin/sources/:id/sync", ...admin, send((req) => EventsService.adminSync(req.params.id)));

router.use(requireFeature("eventos"));

router.get("/platform", authMiddleware, send(() => EventsService.getPlatform()));
router.get("/categories", send(() => EventsService.categories()));
router.get("/sources", send(() => EventsService.sources()));
router.get("/cities", rateLimit.events, send((req) => EventsService.searchCities(req.query.q)));
router.get("/active-cities", rateLimit.events, send(() => EventsService.activeCities()));
router.get("/", rateLimit.events, optionalAuthMiddleware, send((req) => EventsService.list(req.query, req.user)));
router.get("/:id", rateLimit.events, send((req) => EventsService.get(req.params.id)));

module.exports = router;
