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
const MeuMundoServerInviteService = require("../services/MeuMundoServerInviteService");
const MeuMundoServerFriendService = require("../services/MeuMundoServerFriendService");
const MeuMundoServerSwitchService = require("../services/MeuMundoServerSwitchService");
const MeuMundoSlotSwapService = require("../services/MeuMundoSlotSwapService");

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

// S7: convite para ESTE servidor do jogo (emitir por quem está dentro; aceitar = vaga
// reservada por 60 s). Num processo sem GAME_SERVER_ID respondem 409 `no_game_server`.
function reply(res, out) {
  res.set("Cache-Control", "no-store");
  if (out && out.error) {
    const { statusCode, ...rest } = out;
    return res.status(statusCode || 400).json(rest);
  }
  return res.json(out);
}

router.post(
  "/convite",
  ...jogador,
  asyncHandler(async (req, res) => reply(res, await MeuMundoServerInviteService.emitir(req.user.id_user, req.body || {}))),
);

router.post(
  "/convite/aceitar",
  ...jogador,
  asyncHandler(async (req, res) => reply(res, await MeuMundoServerInviteService.aceitar(req.user.id_user, req.body || {}))),
);

// S8: em que servidor um AMIGO está (seguimento mútuo; quem não é amigo = 404) e o que
// o front precisa para ir até lá.
router.get(
  "/amigo/:id",
  ...jogador,
  asyncHandler(async (req, res) => reply(res, await MeuMundoServerFriendService.ondeEsta(req.user.id_user, req.params.id))),
);

// S8: sair deste servidor para entrar noutro. Responde só depois de gravar no banco o
// que a sala guardava na memória (lugar, veículo, vida). Sem GAME_SERVER_ID = 409.
router.post(
  "/sair",
  ...jogador,
  asyncHandler(async (req, res) => reply(res, await MeuMundoServerSwitchService.sair(req.user.id_user))),
);

// S9: troca de vaga. Pedido e aceite vão ao processo do servidor CHEIO (a memória e a
// contagem dele decidem). Sem GAME_SERVER_ID = 409 `no_game_server`.
router.post(
  "/troca",
  ...jogador,
  asyncHandler(async (req, res) => reply(res, await MeuMundoSlotSwapService.pedir(req.user.id_user, req.body || {}))),
);

router.post(
  "/troca/:id/aceitar",
  ...jogador,
  asyncHandler(async (req, res) => reply(res, await MeuMundoSlotSwapService.aceitar(req.user.id_user, req.params.id))),
);

router.post(
  "/troca/:id/cancelar",
  ...jogador,
  asyncHandler(async (req, res) => reply(res, await MeuMundoSlotSwapService.cancelar(req.user.id_user, req.params.id))),
);

// S9: títulos cosméticos do jogo (a recompensa da troca). Só leitura do banco: todos os papéis.
router.get(
  "/titulos",
  ...jogador,
  asyncHandler(async (req, res) => reply(res, await MeuMundoSlotSwapService.titulos(req.user.id_user))),
);

module.exports = router;
