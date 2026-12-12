// src/routes/politics.routes.js
// Plataforma POLÍTICA (migs 474/475). Montado em /politics.
//
// Leitura do observatório é PÚBLICA (qualquer pessoa consulta qualquer
// município) e passa pelo limitador `politics`, porque abrir uma cidade pode
// disparar busca no SICONFI/SIDRA. "Minha cidade" (a do perfil) e o simulador são da
// pessoa (login). Regras e importação são do admin.

const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const optionalAuthMiddleware = require("../middlewares/optionalAuthMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const requireFeature = require("../middlewares/requireFeature");
const rateLimit = require("../middlewares/rateLimit");
const asyncHandler = require("../utils/asyncHandler");
const { sendServiceResult } = require("../utils/sendServiceResult");
const PoliticsService = require("../services/PoliticsService");
const PoliticsSimulatorService = require("../services/PoliticsSimulatorService");

const router = Router();
const admin = [authMiddleware, roleMiddleware("Administrator")];
const send = (fn) => asyncHandler(async (req, res) => sendServiceResult(res, await fn(req)));

router.use(requireFeature("politica"));

router.get("/platform", authMiddleware, send(() => PoliticsService.getPlatform()));
router.get("/topics", send(() => PoliticsService.topics()));

router.get("/me/municipio", authMiddleware, send((req) => PoliticsService.getResidence(req.user)));

router.get("/municipios", rateLimit.politics, send((req) => PoliticsService.searchMunicipios(req.query)));
router.get("/municipios/:ibge", rateLimit.politics, send((req) => PoliticsService.getMunicipio(req.params.ibge)));
router.get("/ranking", rateLimit.politics, send((req) => PoliticsService.ranking(req.query)));
router.get("/sources", send(() => PoliticsService.sources()));
router.get("/simulator", optionalAuthMiddleware, send((req) => PoliticsService.simulator(req.user)));
router.get("/simulator/preview/:ibge", rateLimit.politics, send((req) => PoliticsService.simulatorPreview(req.params.ibge)));
router.get("/simulator/model", send(() => PoliticsSimulatorService.model()));
router.post("/simulator/enroll", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.enroll(req.user, { role: (req.body || {}).role ?? null })));
router.get("/simulator/me/region", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.region(req.user, req.query || {})));
router.get("/simulator/me", authMiddleware, send((req) => PoliticsSimulatorService.me(req.user)));
router.put("/simulator/me/decisions", authMiddleware, send((req) => PoliticsSimulatorService.decide(req.user, req.body || {})));
router.get("/simulator/tick", send(() => PoliticsSimulatorService.tickStatus()));
router.get("/simulator/ranking", rateLimit.politics, send((req) => PoliticsSimulatorService.ranking(req.query || {})));
router.get("/simulator/me/result", authMiddleware, send((req) => PoliticsSimulatorService.result(req.user, req.query || {})));
router.get("/simulator/me/city", authMiddleware, send((req) => PoliticsSimulatorService.city(req.user)));
router.get("/simulator/me/world-events", authMiddleware, send((req) => PoliticsSimulatorService.worldEvents(req.user)));
router.get("/simulator/me/attributes", authMiddleware, send((req) => PoliticsSimulatorService.attributes(req.user)));
router.get("/simulator/me/sector/:sector", authMiddleware, send((req) => PoliticsSimulatorService.sector(req.user, String(req.params.sector))));
router.post("/simulator/me/preview", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.preview(req.user, req.body || {})));
router.get("/simulator/me/proposals", authMiddleware, send((req) => PoliticsSimulatorService.proposals(req.user, req.query || {})));
router.post("/simulator/me/proposals", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.propose(req.user, req.body || {})));
router.post("/simulator/me/proposals/:id/:action", authMiddleware, rateLimit.politics,
  send((req) => PoliticsSimulatorService.proposalAction(req.user, String(req.params.id), String(req.params.action))));
router.get("/simulator/me/news", authMiddleware, send((req) => PoliticsSimulatorService.news(req.user, req.query || {})));
// A9: patrimônio virtual (fictício), dilemas éticos e fiscalização.
router.get("/simulator/me/wallet", authMiddleware, send((req) => PoliticsSimulatorService.wallet(req.user)));
router.post("/simulator/me/wallet/purchases", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.purchase(req.user, req.body || {})));
// A8 (RPG): guarda-roupa do personagem (só aparência; compra com o patrimônio legítimo).
router.get("/simulator/me/wardrobe", authMiddleware, send((req) => PoliticsSimulatorService.wardrobe(req.user)));
router.post("/simulator/me/wardrobe/purchases", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.wardrobePurchase(req.user, req.body || {})));
router.put("/simulator/me/wardrobe/equipped", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.wardrobeEquip(req.user, req.body || {})));
router.put("/simulator/me/appearance", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.setAppearance(req.user, req.body || {})));
router.get("/simulator/me/dilemmas", authMiddleware, send((req) => PoliticsSimulatorService.dilemmas(req.user, req.query || {})));
router.get("/simulator/me/dilemmas/:id", authMiddleware, send((req) => PoliticsSimulatorService.dilemma(req.user, String(req.params.id))));
router.post("/simulator/me/dilemmas/:id", authMiddleware, rateLimit.politics,
  send((req) => PoliticsSimulatorService.answerDilemma(req.user, String(req.params.id), req.body || {})));
router.get("/simulator/me/accountability", authMiddleware, send((req) => PoliticsSimulatorService.accountability(req.user)));
router.get("/simulator/me/career", authMiddleware, send((req) => PoliticsSimulatorService.career(req.user)));
router.put("/simulator/me/career", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.setCareer(req.user, req.body || {})));
router.post("/simulator/me/career/share", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.share(req.user, req.body || {})));
router.get("/simulator/career/cards/:token", rateLimit.politics, send((req) => PoliticsSimulatorService.card(String(req.params.token))));
router.get("/simulator/career/u/:username", optionalAuthMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.publicCareer(String(req.params.username), req.user || null)));
router.get("/simulator/offices", rateLimit.politics, send((req) => PoliticsSimulatorService.offices(req.query || {})));
router.get("/simulator/me/market", authMiddleware, send((req) => PoliticsSimulatorService.market(req.user)));
router.post("/simulator/me/market/bids", authMiddleware, rateLimit.politics, send((req) => PoliticsSimulatorService.bid(req.user, req.body || {})));
router.post("/simulator/me/market/bids/:id/withdraw", authMiddleware, rateLimit.politics,
  send((req) => PoliticsSimulatorService.withdrawBid(req.user, String(req.params.id))));

router.get("/admin/rules", ...admin, send(() => PoliticsService.listRules()));
router.put("/admin/rules/:key", ...admin, send((req) => PoliticsService.setRule(req.user, req.params.key, req.body || {})));
router.post("/admin/import", ...admin, send((req) => PoliticsService.adminImport(req.body || {})));

module.exports = router;
