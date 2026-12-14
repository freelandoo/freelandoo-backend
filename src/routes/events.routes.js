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
const CinemaService = require("../services/CinemaService");

const router = Router();
const admin = [authMiddleware, roleMiddleware("Administrator")];
const send = (fn) => asyncHandler(async (req, res) => sendServiceResult(res, await fn(req)));

// Admin antes da flag: dá para encher e conferir o catálogo com ela desligada.
router.post("/admin/sources/:id/sync", ...admin, send((req) => EventsService.adminSync(req.params.id)));
// Cinema (E6): fila de cinemas/sessões cadastrados à mão (a tela é da E9).
router.get("/admin/cinema/pending", ...admin, send(() => CinemaService.adminPending()));
router.post("/admin/cinema/moderate", ...admin, send((req) => CinemaService.adminModerate(req.body)));

router.use(requireFeature("eventos"));

router.get("/platform", authMiddleware, send(() => EventsService.getPlatform()));
router.get("/categories", send(() => EventsService.categories()));
router.get("/sources", send(() => EventsService.sources()));
router.get("/cities", rateLimit.events, send((req) => EventsService.searchCities(req.query.q)));
router.get("/active-cities", rateLimit.events, send(() => EventsService.activeCities()));
router.get("/", rateLimit.events, optionalAuthMiddleware, send((req) => EventsService.list(req.query, req.user)));
router.get("/mine", rateLimit.events, authMiddleware, send((req) => EventsService.mine(req.user, req.query)));
// Plataforma (E4): categorias favoritas ("Minhas categorias" do feed) e séries.
router.get("/my-categories", authMiddleware, send((req) => EventsService.myCategories(req.user)));
router.put("/my-categories", rateLimit.eventsWrite, authMiddleware,
  send((req) => EventsService.setMyCategories(req.user, req.body)));
// Vitrine "Experiências" no perfil (E5) — antes de "/:id".
router.get("/showcase/me", rateLimit.events, authMiddleware, send((req) => EventsService.myShowcase(req.user)));
router.put("/showcase/settings", rateLimit.eventsWrite, authMiddleware,
  send((req) => EventsService.setShowcaseSettings(req.user, req.body)));
router.patch("/showcase/items/:id", rateLimit.eventsWrite, authMiddleware,
  send((req) => EventsService.setShowcaseItem(req.params.id, req.user, req.body)));
router.get("/showcase/u/:username", rateLimit.events, optionalAuthMiddleware,
  send((req) => EventsService.showcase(req.params.username, req.user)));
// Cinema (E6) — antes de "/:id". Sessões só cadastradas à mão; nada simulado.
router.get("/cinema", rateLimit.events, optionalAuthMiddleware, send((req) => CinemaService.overview(req.query, req.user)));
router.get("/cinema/sessions", rateLimit.events, optionalAuthMiddleware,
  send((req) => CinemaService.sessions(req.query, req.user)));
router.post("/cinema/venues", rateLimit.eventsWrite, authMiddleware, send((req) => CinemaService.createCinema(req.user, req.body)));
router.post("/cinema/showtimes", rateLimit.eventsWrite, authMiddleware,
  send((req) => CinemaService.createShowtime(req.user, req.body)));
router.delete("/cinema/showtimes/:id", rateLimit.eventsWrite, authMiddleware,
  send((req) => CinemaService.deleteShowtime(req.params.id, req.user)));
router.get("/movies/search", rateLimit.events, optionalAuthMiddleware, send((req) => CinemaService.search(req.query, req.user)));
router.get("/movies/mine", rateLimit.events, authMiddleware, send((req) => CinemaService.mine(req.user, req.query)));
router.get("/movies/:id", rateLimit.events, optionalAuthMiddleware,
  send((req) => CinemaService.movie(req.params.id, req.query, req.user)));
router.get("/movies/:id/reviews", rateLimit.events, optionalAuthMiddleware,
  send((req) => CinemaService.reviews(req.params.id, req.user, req.query)));
router.post("/movies/:id/interaction", rateLimit.eventsWrite, authMiddleware,
  send((req) => CinemaService.setInteraction(req.params.id, req.user, req.body)));
router.put("/movies/:id/review", rateLimit.eventsWrite, authMiddleware,
  send((req) => CinemaService.setReview(req.params.id, req.user, req.body)));
router.delete("/movies/:id/review", rateLimit.eventsWrite, authMiddleware,
  send((req) => CinemaService.deleteReview(req.params.id, req.user)));
router.get("/series/:key", rateLimit.events, send((req) => EventsService.series(req.params.key)));
router.get("/:id", rateLimit.events, optionalAuthMiddleware, send((req) => EventsService.get(req.params.id, req.user)));

// Social (E3) — autodeclarado; nota/resenha e lista de quem foi só depois do fim.
router.post("/:id/interaction", rateLimit.eventsWrite, authMiddleware,
  send((req) => EventsService.setInteraction(req.params.id, req.user, req.body)));
router.put("/:id/review", rateLimit.eventsWrite, authMiddleware,
  send((req) => EventsService.setReview(req.params.id, req.user, req.body)));
router.delete("/:id/review", rateLimit.eventsWrite, authMiddleware,
  send((req) => EventsService.deleteReview(req.params.id, req.user)));
router.get("/:id/attendees", rateLimit.events, authMiddleware,
  send((req) => EventsService.attendees(req.params.id, req.user, req.query)));
router.get("/:id/reviews", rateLimit.events, optionalAuthMiddleware,
  send((req) => EventsService.reviews(req.params.id, req.user, req.query)));

module.exports = router;
