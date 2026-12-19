// src/routes/meuMundoArcade.routes.js
//
// MEU MUNDO 3D — ARCADE: o lado do CONVIDADO (mig 786). SEM LOGIN de propósito (pedido do
// Alex, 19/12): quem recebeu o código joga sem cadastro. O que protege:
//   - sem código de uma dupla viva não se faz nada, e cada dupla tem UM convidado;
//   - o convidado só entra na sala que o anfitrião abriu e não escolhe nada dela;
//   - nada daqui lê ou escreve o RPG; limite por IP em todas.
// Com login (token opcional), as vitórias contam para a conta.
//
// Sobe em todos os papéis: entrar e acompanhar só usam o banco; `jogar` precisa do processo
// do jogo em que o anfitrião está (a resposta leva `server`).

const { Router } = require("express");
const optionalAuth = require("../middlewares/optionalAuthMiddleware");
const asyncHandler = require("../utils/asyncHandler");
const rateLimit = require("../middlewares/rateLimit");
const Party = require("../services/MeuMundoArcadePartyService");
const Arcade = require("../services/MeuMundoArcadeService");

const router = Router();

function reply(res, out) {
  res.set("Cache-Control", "no-store");
  if (out && out.error) {
    const { statusCode, ...rest } = out;
    return res.status(statusCode || 400).json(rest);
  }
  return res.json(out);
}

router.post(
  "/entrar",
  rateLimit.arcadeEnter,
  optionalAuth,
  asyncHandler(async (req, res) => reply(res, await Party.enter(req.body || {}, req.user ? req.user.id_user : null)))
);
router.post("/estado", rateLimit.arcadeGuest, asyncHandler(async (req, res) => reply(res, await Party.guestState(req.body || {}))));
router.post("/jogar", rateLimit.arcadeGuest, asyncHandler(async (req, res) => reply(res, await Arcade.guestJoin(req.body || {}))));
router.post("/sair", rateLimit.arcadeGuest, asyncHandler(async (req, res) => reply(res, await Party.leave(req.body || {}))));

module.exports = router;
