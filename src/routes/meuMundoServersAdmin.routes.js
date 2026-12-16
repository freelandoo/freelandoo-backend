// src/routes/meuMundoServersAdmin.routes.js
//
// Servidores do jogo, fatia S12: painel admin `/admin/meu-mundo/servers` (lista com
// jogadores, CPU e eco; ligar, drenar, desligar e mudar vagas). Só no papel do site
// (o painel lê e muda o registro no banco; o servidor do jogo não precisa saber).
// Regras das ações em MeuMundoServerAdminService (as mesmas do vigia).

const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const asyncHandler = require("../utils/asyncHandler");
const MeuMundoServerAdminService = require("../services/MeuMundoServerAdminService");

const router = Router();
const admin = [authMiddleware, roleMiddleware("Administrator")];

function reply(res, out) {
  res.set("Cache-Control", "no-store");
  const { statusCode, ...rest } = out || {};
  if (rest.error) return res.status(statusCode || 400).json(rest);
  return res.status(statusCode || 200).json(rest);
}

router.get(
  "/",
  ...admin,
  asyncHandler(async (req, res) => reply(res, await MeuMundoServerAdminService.listar())),
);

for (const acao of ["ligar", "drenar", "desligar"]) {
  router.post(
    `/:id/${acao}`,
    ...admin,
    asyncHandler(async (req, res) => reply(res, await MeuMundoServerAdminService[acao](req.params.id, req.user.id_user))),
  );
}

router.patch(
  "/:id/vagas",
  ...admin,
  asyncHandler(async (req, res) => reply(res, await MeuMundoServerAdminService.vagas(req.params.id, req.body || {}, req.user.id_user))),
);

module.exports = router;
