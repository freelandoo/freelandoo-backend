// src/routes/meuMundoAdmin.routes.js
//
// MEU MUNDO 3D — área administrativa (em desenvolvimento).
//
// Só Administrator. O cliente do jogo só é carregado DEPOIS que esta rota
// responde, então quem não é admin não recebe nem o bairro nem o motor 3D,
// mesmo entrando pela URL. Sem requireFeature: não há flag do Meu Mundo
// (a antiga saiu com o jogo anterior), e o acesso público segue fechado.
//
// mm3d-02: o bairro é PERSISTENTE (mig 291) e a resposta traz a reserva da
// sala multiplayer. mm3d-09: o ambiente pode ser a RUA ou o INTERIOR de uma
// casa; entrar, sair e visitar passam por aqui (o servidor confere posição,
// propriedade e convite — o navegador nunca escolhe a sala).

const { Router } = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const asyncHandler = require("../utils/asyncHandler");
const rateLimit = require("../middlewares/rateLimit");
const MeuMundoController = require("../controllers/MeuMundoController");
const uploadMeuMundoVideo = require("../middlewares/uploadMeuMundoVideo");

// Lore v2 F5: erro do multer (formato, tamanho) vira 400 com o texto, não 500.
const videoUpload = (req, res, next) =>
  uploadMeuMundoVideo(req, res, (err) => {
    if (!err) return next();
    const error = err.code === "LIMIT_FILE_SIZE" ? "Arquivo grande demais (máximo 100 MB)" : err.message || "Envio recusado";
    return res.status(400).json({ error });
  });

const router = Router();
// Porta do JOGADOR (jogo fechado = só admin joga): sem trilha de admin (A1 lote 7), senão cada passo
// do jogo viraria linha em tb_admin_audit_log. As FERRAMENTAS abaixo mantêm a trilha.
const admin = [authMiddleware, roleMiddleware("Administrator", { audit: false })];
// Segurança A1 lote 8 (2026-11-14): as FERRAMENTAS de administração do jogo (soltar o deus, metas da
// estátua, eventos, personagem de teste, nível da casa, status do servidor) têm trava PRÓPRIA. Hoje a
// trava do jogador (`admin`) e a das ferramentas são o mesmo papel porque o jogo é fechado; no dia em
// que o jogo abrir, troca-se só o `admin` — as ferramentas continuam só do Administrator.
// test/authz-meu-mundo.e2e.js confere que estas rotas usam `ferramenta`.
const ferramenta = [authMiddleware, Object.defineProperty(roleMiddleware("Administrator"), "name", { value: "mmFerramenta" })];

router.get("/neighborhood", ...admin, asyncHandler(MeuMundoController.adminNeighborhood));
router.post("/session", ...admin, asyncHandler(MeuMundoController.adminSession));
// Classes (mm3d-58): sem classe o GET /neighborhood responde 409 needs_clan.
router.get("/clan", ...admin, asyncHandler(MeuMundoController.clanGet));
router.post("/clan", ...admin, asyncHandler(MeuMundoController.clanChoose));
router.post("/clan/change", ...admin, asyncHandler(MeuMundoController.clanChange));
router.post("/clan/artifact", ...ferramenta, asyncHandler(MeuMundoController.clanTestArtifact));
// Troca o nível da PRÓPRIA casa (teste). Dono = residência ativa do token.
router.post("/house/level", ...ferramenta, asyncHandler(MeuMundoController.adminHouseLevel));
// Entrar (lote no bairro em que você está) e sair pela porta.
router.post("/house/enter", ...admin, asyncHandler(MeuMundoController.houseEnter));
router.post("/house/exit", ...admin, asyncHandler(MeuMundoController.houseExit));
// Centro da cidade (mm3d-17): ir e voltar para casa (o bairro de casa é o da residência do token).
router.post("/center/enter", ...admin, asyncHandler(MeuMundoController.centerEnter));
router.post("/center/leave", ...admin, asyncHandler(MeuMundoController.centerLeave));
// Jetpack no túnel (mm3d-63): sala do centro em que você está, perto da porta (sozinho ou grupo).
router.post("/center/jetpack", ...admin, asyncHandler(MeuMundoController.jetpackJoin));
// Paint (mm3d-35): treino, 1×1, 2×2 ou 3×3, perto da porta.
router.post("/center/paint", ...admin, asyncHandler(MeuMundoController.paintJoin));
// Corrida em grupo (mm3d-39b): espera até 1 minuto e completa 6 naves com o computador.
router.post("/center/corrida", ...admin, asyncHandler(MeuMundoController.corridaJoin));
// Rolê Noturno em grupo (mm3d-42): espera até 1 minuto, todos na mesma rua.
router.post("/center/noturno", ...admin, asyncHandler(MeuMundoController.noturnoJoin));
// Gincana em grupo (mm3d-47): espera até 1 minuto; o computador completa as 8 vagas.
router.post("/center/gincana", ...admin, asyncHandler(MeuMundoController.gincanaJoin));
// Interior de um prédio do centro (mm3d-37): a planta, buscada ao entrar.
// Arcade (18/12): minijogo com amigos por código de sala, fora do RPG.
router.post("/arcade/join", ...admin, asyncHandler(MeuMundoController.arcadeJoin));
// Dupla (mig 786): o anfitrião abre, acompanha e cancela. O convidado usa /meu-mundo/arcade (sem conta).
router.post("/arcade/party", ...admin, asyncHandler(MeuMundoController.arcadePartyOpen));
router.get("/arcade/party", ...admin, asyncHandler(MeuMundoController.arcadePartyState));
router.post("/arcade/party/cancel", ...admin, asyncHandler(MeuMundoController.arcadePartyCancel));
router.get("/center/interiors/:id", ...admin, asyncHandler(MeuMundoController.centerInterior));
// Convites e visitas (mig 293).
router.get("/visits", ...admin, asyncHandler(MeuMundoController.visits));
router.get("/visits/candidates", ...admin, asyncHandler(MeuMundoController.candidates));
router.post("/visits", ...admin, asyncHandler(MeuMundoController.invite));
router.post("/visits/:id/accept", ...admin, asyncHandler(MeuMundoController.accept));
router.post("/visits/:id/decline", ...admin, asyncHandler(MeuMundoController.decline));
router.post("/visits/:id/cancel", ...admin, asyncHandler(MeuMundoController.cancel));
router.post("/visits/:id/end", ...admin, asyncHandler(MeuMundoController.endVisit));
// Vida do hóspede (mig 295): estado, atividade com horas, comer/tomar, novo hóspede.
router.get("/life", ...admin, asyncHandler(MeuMundoController.life));
// Hospital do centro (mm3d-26): planta por dentro + leito + régua da alta.
router.get("/hospital", ...admin, asyncHandler(MeuMundoController.hospital));
router.post("/life/activity", ...admin, asyncHandler(MeuMundoController.lifeActivity));
router.post("/life/consume", ...admin, asyncHandler(MeuMundoController.lifeConsume));
// mm3d-72: apelidos (o da pessoa e o do hóspede)
router.post("/life/nickname", ...admin, asyncHandler(MeuMundoController.lifeNickname));
router.post("/life/pet-name", ...admin, asyncHandler(MeuMundoController.lifePetName));
// mm3d-59: aventura e luta conferida (o servidor sorteia a semente e re-simula a gravação).
router.get("/adventure", ...admin, asyncHandler(MeuMundoController.adventureGet));
router.get("/monsters", ...admin, asyncHandler(MeuMundoController.monstersGet));
router.get("/hall/board", ...admin, asyncHandler(MeuMundoController.hallBoard));
router.post("/hall/challenge", ...admin, asyncHandler(MeuMundoController.hallChallenge));
router.post("/fight/start", ...admin, asyncHandler(MeuMundoController.fightStart));
router.post("/fight/finish", ...admin, asyncHandler(MeuMundoController.fightFinish));
// trilha E16: consumível de preparo na tela de versus
router.post("/fight/prep", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.fightPrep));
router.post("/client-report", ...admin, asyncHandler(MeuMundoController.clientReport));
// mm3d-59: equipamento — compras/forja com chave do pedido (recibo idempotente).
router.get("/gear", ...admin, asyncHandler(MeuMundoController.gearGet));
// B7: ranking do jogo (poder | nivel | freelandoo) — top 100 do Brasil + a minha posição
// N1: placar semanal por jogável (antes da rota de abas)
router.get("/ranking/semana/:game", ...admin, asyncHandler(MeuMundoController.weeklyRanking));
// N2: carteira de néctar (para entregar) + quanto vale cada posição
router.get("/nectar", ...admin, asyncHandler(MeuMundoController.nectarWallet));
// N3: domingo na estátua — corrida Raposas × Vampiros, entrega (recibo pela chave) e a meta no admin
router.get("/estatua", ...admin, asyncHandler(MeuMundoController.statueRace));
router.post("/estatua/entregar", ...admin, asyncHandler(MeuMundoController.statueDeliver));
router.get("/estatua/config", ...ferramenta, asyncHandler(MeuMundoController.statueConfigGet));
router.post("/estatua/config", ...ferramenta, asyncHandler(MeuMundoController.statueConfigSave));
// N4: o deus solto — quem está solto, os próximos e as quedas; o admin solta para conferir
router.get("/deus", ...admin, asyncHandler(MeuMundoController.godState));
router.post("/deus/soltar", ...ferramenta, asyncHandler(MeuMundoController.godRelease));
router.get("/ranking/:tab", ...admin, asyncHandler(MeuMundoController.ranking));
// A8: link de afiliado do Meu Mundo (10% do que o convidado gastar em dinheiro)
router.get("/share", ...admin, asyncHandler(MeuMundoController.shareLink));
router.post("/gear/buy", ...admin, asyncHandler(MeuMundoController.gearBuy));
router.post("/gear/equip", ...admin, asyncHandler(MeuMundoController.gearEquip));
router.post("/gear/forge", ...admin, asyncHandler(MeuMundoController.gearForge));
router.post("/gear/upgrade", ...admin, asyncHandler(MeuMundoController.gearUpgrade));
router.post("/gear/refine", ...admin, rateLimit.checkout, asyncHandler(MeuMundoController.gearRefine));
router.post("/gear/refine/resolve", ...admin, rateLimit.checkout, asyncHandler(MeuMundoController.gearRefineResolve));
// weapon-v1: armas por nível (pó), estrelas (cópia idêntica) e forja por fragmento de classe
router.post("/gear/weapon/refine", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearWeaponRefine));
router.post("/gear/weapon/refine/decide", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearWeaponDecide));
router.post("/gear/weapon/stars", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearWeaponStars));
// F5 (runas v2): afiar/calibrar/ajustar tensão/recarga mágica/reparar/purificar
router.post("/gear/care", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearCare));
// STATUS PREMIUM S4: comer o fruto ancestral dos Domínios
router.post("/gear/eat-fruit", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearEatFruit));
router.post("/gear/weapon/assemble", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearWeaponAssemble));
router.post("/gear/use", ...admin, asyncHandler(MeuMundoController.gearUse));
// runas v2 (09/12/2026): runas-entidade com engaste por afinidade, nível, refino, despertar, dissolver e fundir
router.get("/gear/runes", ...admin, asyncHandler(MeuMundoController.runesGet));
router.get("/gear/runes/:id/history", ...admin, asyncHandler(MeuMundoController.runeHistory));
router.post("/gear/runes/preview", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runePreview));
router.post("/gear/runes/socket", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeSocket));
router.post("/gear/runes/unsocket", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeUnsocket));
router.post("/gear/runes/autofill", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeAutofill));
router.post("/gear/runes/level", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeLevel));
router.post("/gear/runes/refine", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeRefine));
router.post("/gear/runes/awaken", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeAwaken));
router.post("/gear/runes/dissolve", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeDissolve));
router.post("/gear/runes/fuse", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeFuse));
router.post("/gear/runes/lock", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.runeLock));
router.post("/gear/runes/admin-grant", ...ferramenta, rateLimit.mmItems, asyncHandler(MeuMundoController.runeAdminGrant));
// gacha-v1 (24/11/2026): Convocações (só admin, como o resto do jogo até o Alex abrir)
router.get("/gacha", ...admin, asyncHandler(MeuMundoController.gachaGet));
router.post("/gacha/pull", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gachaPull));
router.get("/gacha/pull/:key", ...admin, asyncHandler(MeuMundoController.gachaRecover));
router.get("/gacha/history", ...admin, asyncHandler(MeuMundoController.gachaHistory));
// Runas v2 F6: a coleção (progresso por personagem + rota de obtenção gerada do catálogo)
router.get("/gacha/collection", ...admin, asyncHandler(MeuMundoController.gachaCollection));
// 03/12/2026: Tickets de Faísca (o giro comprado com Gold); D0 (10/12/2026): a venda saiu, a rota responde 410
router.post("/gacha/tickets", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gachaTickets));
// Runas v2 F7 (09/12/2026): Mercado de personagens congelados (virtual; Marcos do Mercado)
router.get("/market", ...admin, asyncHandler(MeuMundoController.marketBrowse));
router.get("/market/mine", ...admin, asyncHandler(MeuMundoController.marketMine));
router.get("/market/:id", ...admin, asyncHandler(MeuMundoController.marketDetail));
router.post("/market/list", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.marketList));
router.post("/market/:id/cancel", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.marketCancel));
router.post("/market/:id/buy", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.marketBuy));
// Venda de personagens por R$ (10/12/2026): aba "Meus personagens à venda" da plataforma games (só admin, flag)
router.get("/char-sale/mine", ...admin, asyncHandler(MeuMundoController.charSaleMine));
router.post("/char-sale/list", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.charSaleList));
router.post("/char-sale/:id/price", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.charSalePrice));
router.post("/char-sale/:id/cancel", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.charSaleCancel));
router.post("/char-sale/:id/buy", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.charSaleBuy));
router.get("/char-sale/open", ...admin, asyncHandler(MeuMundoController.charSaleOpen));
router.get("/char-sale/orders", ...admin, asyncHandler(MeuMundoController.charSaleOrders));
router.get("/char-sale/orders/:id", ...admin, asyncHandler(MeuMundoController.charSaleOrder));
router.get("/char-sale/admin", ...ferramenta, asyncHandler(MeuMundoController.charSaleAdmin));
router.post("/char-sale/orders/:id/chargeback", ...ferramenta, rateLimit.mmItems, asyncHandler(MeuMundoController.charSaleChargeback));
// A7 (D13): fila de revisão de preço fora da curva (a tela é da A8)
router.get("/char-sale/review", ...ferramenta, asyncHandler(MeuMundoController.charSaleReviewQueue));
router.post("/char-sale/:id/review", ...ferramenta, rateLimit.mmItems, asyncHandler(MeuMundoController.charSaleReviewDecide));
// gacha-v1: convites (o convidado registra o cupom na 1ª entrada; quem convidou escolhe o prêmio)
router.post("/invite/claim", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.inviteClaim));
router.get("/invite", ...admin, asyncHandler(MeuMundoController.inviteGet));
router.post("/invite/reward", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.inviteReward));
router.post("/gear/recycle", ...admin, asyncHandler(MeuMundoController.gearRecycle));
router.post("/gear/fragment/convert", ...admin, asyncHandler(MeuMundoController.gearFragmentConvert));
router.post("/gear/grade", ...admin, asyncHandler(MeuMundoController.gearGrade));
router.post("/gear/salvage", ...admin, asyncHandler(MeuMundoController.gearSalvage));
router.post("/gear/transmute", ...admin, asyncHandler(MeuMundoController.gearTransmute));
router.post("/gear/lock", ...admin, asyncHandler(MeuMundoController.gearLock));
// trilha E13: runas (engastar, tirar, fundir)
router.post("/gear/socket", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearSocket));
router.post("/gear/unsocket", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearUnsocket));
router.post("/gear/rune/fuse", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearRuneFuse));
// trilha E14: Ascensão e Despertar
router.post("/gear/ascend", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearAscend));
router.post("/gear/awaken", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearAwaken));
// trilha E15: encanto (sortear e escolher)
router.post("/gear/enchant", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearEnchant));
router.post("/gear/enchant/resolve", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearEnchantResolve));
// trilha E17: loja de troca (fichas → itens)
router.post("/gear/exchange", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearExchange));
// trilha E18: coleção (descobertos e não) e baús (um por conta, no lugar deles)
router.get("/gear/collection", ...admin, asyncHandler(MeuMundoController.gearCollection));
router.post("/gear/chest/open", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.gearChestOpen));
// trilha E19: eventos (o admin liga a ficha e a loja de evento)
router.get("/evento/config", ...ferramenta, asyncHandler(MeuMundoController.eventConfigGet));
router.post("/evento/config", ...ferramenta, rateLimit.mmItems, asyncHandler(MeuMundoController.eventConfigSave));
// mm3d-59: missões — o servidor confere cada objetivo; recompensa por recibo único.
router.get("/quest", ...admin, asyncHandler(MeuMundoController.questGet));
router.post("/quest/advance", ...admin, asyncHandler(MeuMundoController.questAdvance));
router.post("/quest/mark", ...admin, asyncHandler(MeuMundoController.questMark));
// Lore v2 F5: Arquivo e vídeos. O ENVIO de vídeo é só de Administrator mesmo
// quando o jogo abrir ao público (hoje todo o jogo já é só de admin).
router.get("/archive", ...admin, asyncHandler(MeuMundoController.archiveGet));
// Lore v2 F6: prédios por nível do treinador (a trava em si mora em cada rota de prédio)
router.get("/buildings", ...admin, asyncHandler(MeuMundoController.buildingsGet));
router.post("/buildings/mission", ...admin, asyncHandler(MeuMundoController.buildingsMission));
// G2: progresso das lições do guia no servidor (a ação de cada lição é conferida na rota dela)
router.get("/lessons", ...admin, asyncHandler(MeuMundoController.lessonsGet));
router.post("/lessons", ...admin, asyncHandler(MeuMundoController.lessonsMark));
// Lore v2 D1: Domínios — a tela do portal e a entrada na cena (travas: treinador + travessia)
router.get("/domains", ...admin, asyncHandler(MeuMundoController.domainsGet));
router.post("/domains/enter", ...admin, asyncHandler(MeuMundoController.domainsEnter));
router.post("/domains/place", ...admin, asyncHandler(MeuMundoController.domainsPlace));
router.post("/archive/read", ...admin, asyncHandler(MeuMundoController.archiveRead));
const videoAdmin = ferramenta; // vídeos e capas do Arquivo (F5): ferramenta do admin
router.get("/videos", ...videoAdmin, asyncHandler(MeuMundoController.videosList));
router.post("/videos/:kind/:ref", ...videoAdmin, videoUpload, asyncHandler(MeuMundoController.videosUpload));
router.post("/videos/:kind/:ref/clear", ...videoAdmin, asyncHandler(MeuMundoController.videosClear));
// Mercado → geladeira (mig 301). Comer da geladeira é pela sala da casa (mensagem "fridge").
router.post("/life/buy", ...admin, asyncHandler(MeuMundoController.lifeBuy));
// Pedido no balcão da pizzaria/hamburgueria (mm3d-37c): come na hora, lá dentro.
router.post("/life/order", ...admin, asyncHandler(MeuMundoController.lifeOrder));
// Vendedor do centro (mm3d-37e): casas e cores do carro, com a pessoa na sala dele.
router.get("/shop", ...admin, asyncHandler(MeuMundoController.shopCatalog));
router.post("/shop/house", ...admin, asyncHandler(MeuMundoController.shopHouse));
router.post("/shop/paint", ...admin, asyncHandler(MeuMundoController.shopPaint));
router.post("/life/newcomer", ...admin, asyncHandler(MeuMundoController.lifeNewcomer));
// B3 (mig 340): personagens no lugar dos personagens — o ativo + a cápsula, trocar e fundir.
router.get("/characters", ...admin, asyncHandler(MeuMundoController.characters));
router.post("/characters/fuse", ...admin, asyncHandler(MeuMundoController.characterFuse));
router.post("/characters/test-grant", ...ferramenta, asyncHandler(MeuMundoController.characterTestGrant));
// 09/12: o admin zera o PRÓPRIO progresso do jogo (só a conta do token, numa transação).
router.post("/progress/reset", ...ferramenta, rateLimit.checkout, asyncHandler(MeuMundoController.resetMyProgress));
// 07/12: o admin põe o personagem ativo jovem ou adulto (testar os corpos); o serviço também confere o papel.
router.post("/characters/admin-stage", ...ferramenta, asyncHandler(MeuMundoController.characterAdminStage));
router.post("/characters/:id/use", ...admin, asyncHandler(MeuMundoController.characterUse));
// B12 (mig 410): Laboratório de Criogenia.
// 02/12/2026: Laboratório refeito — "Usar fragmentos" (desperta o personagem) e a loja de fragmentos.
// Embrião, genética, acelerador e Cápsula saíram do jogo.
router.post("/characters/summon", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.characterSummon));
router.post("/characters/fragments", ...admin, rateLimit.mmItems, asyncHandler(MeuMundoController.characterFragmentsBuy));
// Sino e correio interno (mig 302, mm3d-30): histórico, leitura, presentes.
router.get("/notices", ...admin, asyncHandler(MeuMundoController.notices));
router.get("/notices/summary", ...admin, asyncHandler(MeuMundoController.noticesSummary));
router.post("/notices/read", ...admin, asyncHandler(MeuMundoController.noticesRead));
router.get("/mail", ...admin, asyncHandler(MeuMundoController.mail));
router.post("/mail/read-all", ...admin, asyncHandler(MeuMundoController.mailReadAll));
router.get("/mail/prefs", ...admin, asyncHandler(MeuMundoController.mailPrefs));
router.post("/mail/prefs", ...admin, asyncHandler(MeuMundoController.mailPrefsSet));
// Comunicado / promoção / presente da plataforma. Fica no Administrator mesmo
// quando o jogo abrir ao público (esta é a única rota do correio que envia).
router.post("/mail/send", ...admin, asyncHandler(MeuMundoController.mailSend));
router.get("/mail/:id", ...admin, asyncHandler(MeuMundoController.mailOpen));
router.post("/mail/:id/claim", ...admin, asyncHandler(MeuMundoController.mailClaim));
// Aba Itens (inventário real) e os dois saldos (moedas do jogo + Poléns da Freelandoo).
router.get("/inventory", ...admin, asyncHandler(MeuMundoController.inventory));
router.get("/wallets", ...admin, asyncHandler(MeuMundoController.wallets));
// Situação de uma compra de Poléns iniciada no jogo (o crédito é do webhook).
router.get("/polens/purchase/:session", ...admin, asyncHandler(MeuMundoController.polensPurchase));
// Card de perfil (mm3d-31): o jogador tocado, só se estiver na sua sala agora.
router.get("/players/:session", ...admin, asyncHandler(MeuMundoController.playerProfile));
router.get("/hall/player/:id", ...admin, asyncHandler(MeuMundoController.hallPlayerProfile));
// Chat (mm3d-32): Global do jogo e abrir a conversa 1:1 (histórico na Freelandoo).
router.get("/chat/global", ...admin, asyncHandler(MeuMundoController.chatHistory));
router.post("/chat/global", ...admin, rateLimit.chat, asyncHandler(MeuMundoController.chatSend));
router.post("/chat/global/:id/report", ...admin, rateLimit.chat, asyncHandler(MeuMundoController.chatReport));
router.post("/chat/direct", ...admin, asyncHandler(MeuMundoController.chatDirect));
router.get("/status", ...ferramenta, asyncHandler(MeuMundoController.adminStatus));
// Runas v2 F8: config central de design (números de runas, desgaste, saque, mercado) e economia real.
router.get("/design-config", ...ferramenta, asyncHandler(MeuMundoController.designConfigGet));
router.post("/design-config", ...ferramenta, rateLimit.mmItems, asyncHandler(MeuMundoController.designConfigSave));
router.get("/economia", ...ferramenta, asyncHandler(MeuMundoController.economyOverview));

module.exports = router;
