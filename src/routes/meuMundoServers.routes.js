// src/routes/meuMundoServers.routes.js
//
// Servidores do jogo, fatia S5: `GET /meu-mundo/servers` — a lista da tela de
// servidores (situação, recomendado, novo, amigos aqui, último servidor).
//
// Sobe em TODOS os papéis (site, game e all): a tela aparece antes de o jogador
// escolher um servidor, então o processo do site também precisa responder.
// Mesma porta do jogador das demais rotas do jogo (jogo fechado = só admin, sem
// trilha de admin); no dia em que o jogo abrir, troca-se junto com a dele.

const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const asyncHandler = require("../utils/asyncHandler");
const MeuMundoServerListService = require("../services/MeuMundoServerListService");

const router = Router();
const jogador = [authMiddleware, roleMiddleware("Administrator", { audit: false })];

router.get(
  "/",
  ...jogador,
  asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await MeuMundoServerListService.listar(req.user.id_user));
  }),
);

module.exports = router;
