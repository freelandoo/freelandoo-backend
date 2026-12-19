const MeuMundoService = require("../services/MeuMundoService");
const MeuMundoArcadeService = require("../services/MeuMundoArcadeService");
const MeuMundoArcadePartyService = require("../services/MeuMundoArcadePartyService");
const MeuMundoLifeService = require("../services/MeuMundoLifeService");
const MeuMundoInboxService = require("../services/MeuMundoInboxService");
const MeuMundoCharacterService = require("../services/MeuMundoCharacterService");
const { HOSPITAL_INTERIOR, bedFor } = require("../utils/meuMundoHospital");
const { CENTER_INTERIORS } = require("../utils/meuMundoCenterInteriors");
const MeuMundoShopService = require("../services/MeuMundoShopService");
const { RULES } = require("../utils/meuMundoLife");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function reply(res, out) {
  res.set("Cache-Control", "no-store");
  // F6: prédio fechado manda o nível que abre (o cliente desenha o cadeado com ele)
  // D1: Domínio fechado diz também se falta o nível ("trainer") ou a travessia ("crossing", de onde)
  if (out && out.error) return res.status(out.statusCode || 400).json({ error: out.error, code: out.code, ...(out.level ? { level: out.level } : {}), ...(out.key ? { key: out.key } : {}), ...(Number.isInteger(out.wait) ? { wait: out.wait } : {}), ...(out.need ? { need: out.need } : {}), ...(out.from ? { from: out.from } : {}), ...(out.server ? { server: out.server } : {}), ...(Array.isArray(out.errors) ? { errors: out.errors } : {}), ...(Array.isArray(out.keys) ? { keys: out.keys } : {}), ...(Number.isInteger(out.version) ? { version: out.version } : {}) });
  return res.json(out);
}

// Lore v2 F6: prédio fechado pelo nível do treinador — o SERVIDOR recusa a rota.
const building = () => require("../services/MeuMundoBuildingService");
async function gated(req, res, place, run) {
  const no = place ? await building().gate(req.user.id_user, place) : null;
  return no ? reply(res, no) : run();
}
async function gatedFeature(req, res, feature, run) {
  const no = await building().gateFeature(req.user.id_user, feature);
  return no ? reply(res, no) : run();
}

const withVisit = (fn) => async (req, res) => {
  if (!UUID.test(String(req.params.id || ""))) return reply(res, { error: "Convite não encontrado", statusCode: 404 });
  return reply(res, await fn(req.user.id_user, req.params.id));
};

// Ambiente atual do usuário (rua do bairro ou interior de uma casa) + reserva.
async function adminNeighborhood(req, res) {
  return reply(res, await MeuMundoService.enter(req.user.id_user));
}

// Classes (mm3d-58): estado, escolha (uma vez), troca pelo artefato e um
// artefato de teste (o jogo hoje é só de administradores).
async function clanGet(req, res) {
  return reply(res, await MeuMundoService.clanState(req.user.id_user));
}
async function clanChoose(req, res) {
  return reply(res, await MeuMundoService.chooseClan(req.user.id_user, req.body));
}
async function clanChange(req, res) {
  return reply(res, await MeuMundoService.changeClan(req.user.id_user, req.body));
}
async function clanTestArtifact(req, res) {
  return reply(res, await MeuMundoService.grantTestArtifact(req.user.id_user));
}

// Reconexão: revalida acesso e devolve uma reserva nova (com o ambiente).
async function adminSession(req, res) {
  return reply(res, await MeuMundoService.reconnect(req.user.id_user));
}

// Seletor de teste do nível da própria casa (01–10).
async function adminHouseLevel(req, res) {
  return reply(res, await MeuMundoService.setHouseLevel(req.user.id_user, req.body?.level));
}

async function houseEnter(req, res) {
  return reply(res, await MeuMundoService.enterHouse(req.user.id_user, req.body?.lot));
}

async function houseExit(req, res) {
  return reply(res, await MeuMundoService.exitHouse(req.user.id_user));
}

// Centro da cidade (mm3d-17): ir (da rua do bairro) e voltar para casa. O
// destino é decidido no servidor — nada do corpo da requisição é usado.
async function centerEnter(req, res) {
  return reply(res, await MeuMundoService.travelToCenter(req.user.id_user));
}

async function centerLeave(req, res) {
  return reply(res, await MeuMundoService.returnHome(req.user.id_user));
}

// Jetpack no túnel (mm3d-63): sala do centro em que a pessoa está (sozinho ou em grupo), da fase escolhida (mm3d-75).
async function jetpackJoin(req, res) {
  const closed = await building().gate(req.user.id_user, "jetpack");
  if (closed) return reply(res, closed);
  return reply(res, await MeuMundoService.joinJetpack(req.user.id_user, { solo: req.body?.solo === true, phase: req.body?.phase }));
}

// Paint (mm3d-35): lugar numa sala do centro em que a pessoa está, no modo pedido.
async function paintJoin(req, res) {
  const closed = await building().gate(req.user.id_user, "paint");
  if (closed) return reply(res, closed);
  return reply(res, await MeuMundoService.joinPaint(req.user.id_user, { mode: req.body?.mode, roomId: req.body?.roomId, map: req.body?.map }));
}

// Corrida em grupo (mm3d-39b): lugar na próxima largada do centro em que a pessoa está (com a nave da garagem, mm3d-49).
async function corridaJoin(req, res) {
  const closed = await building().gate(req.user.id_user, "corrida");
  if (closed) return reply(res, closed);
  return reply(res, await MeuMundoService.joinCorrida(req.user.id_user, { ship: req.body?.ship, track: req.body?.track }));
}

// Rolê Noturno em grupo (mm3d-42): lugar na próxima largada, com o veículo escolhido.
async function noturnoJoin(req, res) {
  const closed = await building().gate(req.user.id_user, "noturno");
  if (closed) return reply(res, closed);
  return reply(res, await MeuMundoService.joinNoturno(req.user.id_user, { ride: req.body?.ride, body: req.body?.body, phase: req.body?.phase }));
}

// Gincana em grupo (mm3d-47): lugar na próxima largada (o computador completa as 8 vagas).
async function gincanaJoin(req, res) {
  const closed = await building().gate(req.user.id_user, "gincana");
  if (closed) return reply(res, closed);
  return reply(res, await MeuMundoService.joinGincana(req.user.id_user, { body: req.body?.body, phase: req.body?.phase }));
}

// Arcade (18/12): sala de minijogo por código, fora do RPG (sem centro, porta, energia nem prêmio).
async function arcadeJoin(req, res) {
  return reply(res, await MeuMundoArcadeService.join(req.user.id_user, req.body || {}));
}

// Dupla do Arcade (mig 786): o lado do anfitrião
async function arcadePartyOpen(req, res) {
  return reply(res, await MeuMundoArcadePartyService.open(req.user.id_user, req.body || {}));
}

async function arcadePartyState(req, res) {
  return reply(res, await MeuMundoArcadePartyService.hostState(req.user.id_user));
}

async function arcadePartyCancel(req, res) {
  return reply(res, await MeuMundoArcadePartyService.cancel(req.user.id_user, req.body || {}));
}

async function visits(req, res) {
  return reply(res, await MeuMundoService.visitState(req.user.id_user));
}

async function candidates(req, res) {
  return reply(res, await MeuMundoService.inviteCandidates(req.user.id_user));
}

async function invite(req, res) {
  return reply(res, await MeuMundoService.invite(req.user.id_user, req.body?.name));
}

const accept = withVisit((u, id) => MeuMundoService.accept(u, id));
const decline = withVisit((u, id) => MeuMundoService.decline(u, id));
const cancel = withVisit((u, id) => MeuMundoService.cancel(u, id));
const endVisit = withVisit((u, id) => MeuMundoService.endVisit(u, id));

// Hospital do centro (mm3d-26): a planta por dentro, o leito do usuário e a
// régua da alta — em qualquer ambiente (internado abre direto no leito).
async function hospital(req, res) {
  const life = await MeuMundoLifeService.peek(req.user.id_user);
  if (life && life.error) return reply(res, life);
  return reply(res, { interior: HOSPITAL_INTERIOR, bed: bedFor(req.user.id_user), dischargeAt: RULES.DISCHARGE_AT, life });
}

// Interior de um prédio do centro (mm3d-37): a planta é a mesma para todos e
// não muda entre deploys sem mudar a versão — o navegador pode guardar.
async function centerInterior(req, res) {
  const id = String(req.params.id || "");
  const interior = Object.prototype.hasOwnProperty.call(CENTER_INTERIORS, id) ? CENTER_INTERIORS[id] : null;
  if (!interior) return reply(res, { error: "Local sem interior", statusCode: 404 });
  return gated(req, res, id, () => reply(res, { id, interior }));
}

// Vida do hóspede (mm3d-13). Deitar/dormir vão pela sala da casa (cama).
async function life(req, res) {
  return reply(res, await MeuMundoLifeService.get(req.user.id_user));
}

async function lifeActivity(req, res) {
  const place = typeof req.body?.place === "string" ? req.body.place : null;
  return gated(req, res, place, async () => reply(res, await MeuMundoLifeService.setActivity(req.user.id_user, req.body?.activity, req.body?.hours, req.body?.place, req.body?.station)));
}

// mm3d-59: aventura (XP, recibos) e luta conferida pelo servidor.
const adventure = () => require("../services/MeuMundoAdventureService");
async function adventureGet(req, res) {
  return reply(res, await adventure().get(req.user.id_user));
}

/** B5: inventário de monstros (Arena e rua). */
async function monstersGet(req, res) {
  return reply(res, await adventure().monsters(req.user.id_user));
}
// B8: Lâminas = Hall (cadeiras e desafios pela vaga)
const hall = () => require("../services/MeuMundoHallService");
// o Hall da Fama é a Arena das Lâminas (abre no nível dela)
async function hallBoard(req, res) {
  return gated(req, res, "laminas", async () => reply(res, await hall().board(req.user.id_user)));
}
async function hallChallenge(req, res) {
  return gated(req, res, "laminas", async () => reply(res, await hall().challenge(req.user.id_user, req.body || {})));
}

async function fightStart(req, res) {
  // luta no ringue do Boxe e na Arena das Lâminas: o prédio precisa estar aberto
  const origin = String(req.body?.origin || "");
  const place = origin === "boxe" || origin === "laminas" ? origin : null;
  // G1 (18/12): monstro da rua e luta de treino só a partir do nível 4 do treinador (a arma inicial)
  if (origin === "mob" || origin === "tutorial") return gatedFeature(req, res, "fight", async () => reply(res, await adventure().fightStart(req.user.id_user, req.body || {})));
  return gated(req, res, place, async () => reply(res, await adventure().fightStart(req.user.id_user, req.body || {})));
}
// trilha E16: preparo na tela de versus (ticket aberto)
async function fightPrep(req, res) {
  return reply(res, await adventure().fightPrep(req.user.id_user, req.body || {}));
}
async function fightFinish(req, res) {
  return reply(res, await adventure().fightFinish(req.user.id_user, req.body || {}));
}
// Sonda de queda (2026-11-07): a luta que não fechou no aparelho vai para o log, campo a campo.
const clientLog = require("../utils/logger").createLogger("meuMundo.client");
async function clientReport(req, res) {
  const b = req.body || {};
  const text = (v, n) => String(v ?? "").slice(0, n);
  clientLog.warn("fight_lost", {
    id_user: req.user.id_user,
    what: text(b.what, 40),
    step: text(b.step, 20),
    left: !!b.left,
    notes: (Array.isArray(b.notes) ? b.notes : []).slice(0, 4).map((n) => text(n, 140)),
    ageMs: Number(b.ageMs) || 0,
    memory: Number(b.memory) || null,
    heapMB: Number(b.heapMB) || null,
    limitMB: Number(b.limitMB) || null,
    screen: text(b.screen, 30),
    ua: text(b.ua, 200),
  });
  return reply(res, { ok: true });
}
// mm3d-59 slice 3: equipamento (Armeiro, mochila, forja)
// B7: aba Ranking (Poder, Nível, Freelandoo)
// N1: o placar da semana de um jogável (?week=AAAA-MM-DD, um domingo; sem = a semana de agora)
async function weeklyRanking(req, res) {
  return reply(res, await require("../services/MeuMundoPoderService").weekly(req.user.id_user, String(req.params.game || ""), req.query.week ? String(req.query.week) : null));
}

async function nectarWallet(req, res) {
  return reply(res, await require("../services/MeuMundoNectarService").wallet(req.user.id_user));
}

// N3: domingo na estátua
const Statue = () => require("../services/MeuMundoStatueService");
async function statueRace(req, res) {
  return reply(res, await Statue().race(req.user.id_user));
}
async function statueDeliver(req, res) {
  return reply(res, await Statue().deliver(req.user.id_user, req.body || {}));
}
async function statueConfigGet(req, res) {
  return reply(res, await Statue().getConfig());
}
async function statueConfigSave(req, res) {
  return reply(res, await Statue().saveConfig(req.user.id_user, req.body || {}));
}

// N4: o deus solto
const God = () => require("../services/MeuMundoGodService");
async function godState(req, res) {
  return reply(res, await God().state(req.user.id_user));
}
async function godRelease(req, res) {
  return reply(res, await God().adminRelease(req.user.id_user, req.body || {}));
}

async function ranking(req, res) {
  return reply(res, await require("../services/MeuMundoPoderService").ranking(req.user.id_user, String(req.params.tab || "")));
}

// A8: botão Compartilhar — código de afiliado + % do Meu Mundo
async function shareLink(req, res) {
  return reply(res, await require("../services/MeuMundoShareService").link(req.user.id_user));
}

const gear = () => require("../services/MeuMundoGearService");
async function gearGet(req, res) {
  return reply(res, await gear().get(req.user.id_user));
}
async function gearBuy(req, res) {
  // G1 (18/12): o Armeiro (prédio e aba da Loja) abre com o Arsenal, nível 6 do treinador
  return gated(req, res, "arsenal", async () => reply(res, await gear().buy(req.user.id_user, req.body || {})));
}
async function gearEquip(req, res) {
  // G1 (18/12): o 2º acessório (slot "relic"; o aparelho antigo manda "acc2") abre no nível 13 do treinador; tirar sempre pode
  const slot = String(req.body?.slot || "");
  const second = (slot === "relic" || slot === "acc2") && (req.body?.item || req.body?.instance);
  if (second) return gatedFeature(req, res, "accessory_2", async () => reply(res, await gear().equip(req.user.id_user, req.body || {})));
  return reply(res, await gear().equip(req.user.id_user, req.body || {}));
}
async function gearForge(req, res) {
  // G1 (18/12): receita rara (a que pede uma receita aprendida) abre com o Refino, nível 14 do treinador
  const rc = require("../utils/meuMundoGear").RECIPE_BY_ID.get(String(req.body?.recipe || ""));
  const run = async () => reply(res, await gear().forge(req.user.id_user, req.body || {}));
  return gated(req, res, "forja", async () => (rc && rc.recipe ? gatedFeature(req, res, "refine", run) : run()));
}
async function gearUpgrade(req, res) {
  return reply(res, await gear().upgrade(req.user.id_user, req.body || {}));
}
async function gearRefine(req, res) {
  return reply(res, await gear().refine(req.user.id_user, req.body || {}));
}
async function gearRefineResolve(req, res) {
  return reply(res, await gear().resolveRefine(req.user.id_user, req.body || {}));
}
async function gearUse(req, res) {
  return reply(res, await gear().use(req.user.id_user, req.body || {}));
}
// lore v2 F3: missões (os 10 capítulos)
const quest = () => require("../services/MeuMundoQuestService");
async function questGet(req, res) {
  return reply(res, await quest().get(req.user.id_user));
}
async function questAdvance(req, res) {
  return reply(res, await quest().advance(req.user.id_user, req.body || {}));
}
async function questMark(req, res) {
  return reply(res, await quest().mark(req.user.id_user, req.body || {}));
}

// Lore v2 F5: o Arquivo (textos destravados) e os vídeos de capítulo/personagem
const archive = () => require("../services/MeuMundoArchiveService");
async function archiveGet(req, res) {
  return reply(res, await archive().get(req.user.id_user));
}
async function archiveRead(req, res) {
  return reply(res, await archive().read(req.user.id_user, req.body || {}));
}
async function videosList(req, res) {
  return reply(res, await archive().listVideos());
}
async function videosUpload(req, res) {
  return reply(res, await archive().upload(req.user.id_user, String(req.params.kind || ""), String(req.params.ref || ""), req.files || {}));
}
async function videosClear(req, res) {
  return reply(res, await archive().clear(String(req.params.kind || ""), String(req.params.ref || ""), req.body || {}));
}
async function gearSalvage(req, res) {
  return gated(req, res, "forja", async () => reply(res, await gear().salvage(req.user.id_user, req.body || {})));
}
async function gearTransmute(req, res) {
  return gated(req, res, "forja", async () => reply(res, await gear().transmute(req.user.id_user, req.body || {})));
}
async function gearLock(req, res) {
  return reply(res, await gear().lock(req.user.id_user, req.body || {}));
}
async function gearGrade(req, res) {
  return gated(req, res, "forja", async () => reply(res, await gear().grade(req.user.id_user, req.body || {})));
}
async function gearFragmentConvert(req, res) {
  return gated(req, res, "forja", async () => reply(res, await gear().convertFragments(req.user.id_user, req.body || {})));
}
async function gearRecycle(req, res) {
  return reply(res, await gear().recycle(req.user.id_user, req.body || {}));
}
// Trilha E, fase 4 (E13…): ação da bancada da Forja, gateada pelo prédio (o mesmo das outras da forja)
const forgeAction = (method) => async (req, res) => gated(req, res, "forja", async () => reply(res, await gear()[method](req.user.id_user, req.body || {})));
// E13: runas
const gearSocket = forgeAction("socket");
const gearUnsocket = forgeAction("unsocket");
const gearRuneFuse = forgeAction("fuseRunes");
// E14: Ascensão e Despertar
const gearAscend = forgeAction("ascend");
const gearAwaken = forgeAction("awaken");
// E15: encanto (sortear e escolher)
const gearEnchant = forgeAction("enchant");
const gearEnchantResolve = forgeAction("enchantResolve");
// weapon-v1 (24/11/2026): refinar com pó (bancada, como o aprimoramento: sem prédio) e, na Forja,
// subir estrela e montar arma por fragmento de classe
// gacha-v1 (24/11/2026): Convocações — três banners de fragmentos, pagos com Faísca de Éter
const gacha = () => require("../services/MeuMundoGachaService");
// gacha-v1 (24/11/2026): convites do jogo com o cupom da conta (registro próprio, fora das comissões)
const mmInvite = () => require("../services/MeuMundoInviteService");
async function inviteClaim(req, res) {
  return reply(res, await mmInvite().claim(req.user.id_user, req.body || {}));
}
async function inviteGet(req, res) {
  return reply(res, await mmInvite().get(req.user.id_user));
}
async function inviteReward(req, res) {
  return reply(res, await mmInvite().reward(req.user.id_user, req.body || {}));
}
// 02/12/2026: a loja de fragmentos do Laboratório (portão "lab_full", nível 10 do treinador)
async function characterFragmentsBuy(req, res) {
  return gatedFeature(req, res, "lab_full", async () => reply(res, await require("../services/MeuMundoCharacterService").buyFragments(req.user.id_user, req.body || {})));
}
// 02/12/2026: "Usar fragmentos" no Laboratório (o personagem desperta e sai andando)
async function characterSummon(req, res) {
  return reply(res, await require("../services/MeuMundoCharacterService").summon(req.user.id_user, req.body || {}));
}
async function gachaGet(req, res) {
  return reply(res, await gacha().get(req.user.id_user));
}
async function gachaPull(req, res) {
  // G1 (18/12): Convocações abrem no nível 7 do treinador
  return gatedFeature(req, res, "gacha", async () => reply(res, await gacha().pull(req.user.id_user, req.body || {})));
}
async function gachaRecover(req, res) {
  return reply(res, await gacha().recover(req.user.id_user, req.params.key));
}
// 03/12/2026: o Doutor vendia Tickets de Faísca por Gold; D0 (10/12/2026): saiu (410, sem sorteio pago)
async function gachaTickets(req, res) {
  return gatedFeature(req, res, "gacha", async () => reply(res, await gacha().buyTickets(req.user.id_user, req.body || {})));
}
async function gachaCollection(req, res) {
  return reply(res, await gacha().collection(req.user.id_user));
}
// Runas v2 F7: Mercado de personagens (parte do Laboratório: char_market, nível do treinador)
const market = () => require("../services/MeuMundoMarketService");
const marketBrowse = (req, res) => gatedFeature(req, res, "char_market", async () => reply(res, await market().browse(req.user.id_user, req.query || {})));
const marketMine = (req, res) => gatedFeature(req, res, "char_market", async () => reply(res, await market().mine(req.user.id_user)));
const marketDetail = (req, res) => gatedFeature(req, res, "char_market", async () => reply(res, await market().detail(req.user.id_user, req.params.id)));
const marketList = (req, res) => gatedFeature(req, res, "char_market", async () => reply(res, await market().list(req.user.id_user, req.body || {})));
const marketCancel = (req, res) => gatedFeature(req, res, "char_market", async () => reply(res, await market().cancel(req.user.id_user, req.params.id, req.body || {})));
const marketBuy = (req, res) => gatedFeature(req, res, "char_market", async () => reply(res, await market().buy(req.user.id_user, req.params.id, req.body || {})));
// Venda de personagens por R$ (10/12/2026, V0): aba da plataforma games; flag MM_CHAR_SALE_ENABLED (sem ela, 503)
const charSale = () => require("../services/MeuMundoCharSaleService");
const charSaleMine = async (req, res) => reply(res, await charSale().mine(req.user.id_user));
const charSaleList = async (req, res) => reply(res, await charSale().list(req.user.id_user, req.body || {}));
const charSalePrice = async (req, res) => reply(res, await charSale().price(req.user.id_user, req.params.id, req.body || {}));
const charSaleCancel = async (req, res) => reply(res, await charSale().cancel(req.user.id_user, req.params.id, req.body || {}));
const charSaleCheckout = () => require("../services/MeuMundoCharSaleCheckoutService");
const charSaleBuy = async (req, res) => reply(res, await charSaleCheckout().buy(req.user.id_user, req.params.id));
const charSaleReviewQueue = async (req, res) => reply(res, await charSale().reviewQueue());
const charSaleReviewDecide = async (req, res) => reply(res, await charSale().reviewDecide(req.user.id_user, req.params.id, req.body || {}));
const charSaleOrder = async (req, res) => reply(res, await charSaleCheckout().getOrder(req.user.id_user, req.params.id));
// A8 — vitrine do comprador, minhas compras e vendas, painel do admin e decisão do estorno tardio
const charSaleMarket = () => require("../services/MeuMundoCharSaleMarketService");
const charSaleOpen = async (req, res) => reply(res, await charSaleMarket().open(req.user.id_user));
const charSaleOrders = async (req, res) => reply(res, await charSaleMarket().orders(req.user.id_user));
const charSaleAdmin = async (req, res) => reply(res, await charSaleMarket().adminOverview());
const charSaleChargeback = async (req, res) => reply(res, await charSaleMarket().chargebackDecide(req.user.id_user, req.params.id, req.body || {}));
async function gachaHistory(req, res) {
  return reply(res, await gacha().history(req.user.id_user, req.query || {}));
}
async function gearWeaponRefine(req, res) {
  // G1 (18/12): refino abre no nível 14 do treinador
  return gatedFeature(req, res, "refine", async () => reply(res, await gear().refineWeapon(req.user.id_user, req.body || {})));
}
// weapon-v2: aceitar/recusar o resultado do refino (também na bancada, sem prédio)
async function gearWeaponDecide(req, res) {
  return reply(res, await gear().decideWeapon(req.user.id_user, req.body || {}));
}
const gearWeaponStars = forgeAction("starWeapon");
// F5 (runas v2): manutenção no Ferreiro da Forja OU no Arsenal (trava do prédio pedido)
async function gearCare(req, res) {
  const at = (req.body && req.body.at) === "arsenal" ? "arsenal" : "forja";
  return gated(req, res, at, async () => reply(res, await gear().maintain(req.user.id_user, req.body || {})));
}
// STATUS PREMIUM S4 (10/12/2026): comer o fruto ancestral (o personagem ativo, uma vez por fruto)
async function gearEatFruit(req, res) {
  return reply(res, await gear().eatFruit(req.user.id_user, req.body || {}));
}
// runas v2 (09/12/2026): runas-entidade (MeuMundoRuneService); as rotas v1 seguem 410
const runes = () => require("../services/MeuMundoRuneService");
async function runesGet(req, res) {
  return reply(res, await runes().get(req.user.id_user));
}
async function runeHistory(req, res) {
  return reply(res, await runes().history(req.user.id_user, req.params.id));
}
const runeAction = (m) => async (req, res) => reply(res, await runes()[m](req.user.id_user, req.body || {}));
const runePreview = runeAction("preview");
const runeSocket = runeAction("socket");
const runeUnsocket = runeAction("unsocket");
const runeAutofill = runeAction("autofill");
const runeLevel = runeAction("level");
const runeRefine = (req, res) => gatedFeature(req, res, "refine", () => runeAction("refine")(req, res));
const runeAwaken = runeAction("awaken");
const runeDissolve = runeAction("dissolve");
const runeFuse = runeAction("fuse");
const runeLock = runeAction("lock");
const runeAdminGrant = runeAction("adminGrant");
const gearWeaponAssemble = forgeAction("assembleWeapon");
// E17: loja de troca (dentro da Loja; não depende da Forja)
async function gearExchange(req, res) {
  return reply(res, await gear().exchange(req.user.id_user, req.body || {}));
}
// E19: eventos (admin liga e desliga)
async function eventConfigGet(req, res) {
  return reply(res, await require("../services/MeuMundoEventService").config());
}
async function eventConfigSave(req, res) {
  return reply(res, await require("../services/MeuMundoEventService").save(req.user.id_user, req.body || {}));
}
// E18: coleção e baús
async function gearCollection(req, res) {
  return reply(res, await gear().collection(req.user.id_user));
}
async function gearChestOpen(req, res) {
  return reply(res, await gear().openChest(req.user.id_user, req.body || {}));
}

// mm3d-72: o apelido da pessoa e o do hóspede
async function lifeNickname(req, res) {
  return reply(res, await MeuMundoLifeService.setNickname(req.user.id_user, req.body?.nickname));
}
async function lifePetName(req, res) {
  return reply(res, await MeuMundoLifeService.setPetName(req.user.id_user, req.body?.name));
}

async function lifeConsume(req, res) {
  return reply(res, await MeuMundoLifeService.consume(req.user.id_user, req.body?.item));
}

// Geladeira (mig 301): o Mercado compra para a geladeira; comer é na casa (sala).
// Vendedor do centro (mm3d-37e): o catálogo, a casa e a cor do carro.
async function shopCatalog(req, res) {
  return reply(res, await MeuMundoShopService.catalog(req.user.id_user));
}
async function shopHouse(req, res) {
  return reply(res, await MeuMundoShopService.buyHouse(req.user.id_user, req.body?.level));
}
async function shopPaint(req, res) {
  return reply(res, await MeuMundoShopService.paintCar(req.user.id_user, req.body?.paint));
}

// Pedido no balcão do restaurante (mm3d-37c): come na hora.
async function lifeOrder(req, res) {
  return reply(res, await MeuMundoLifeService.order(req.user.id_user, req.body?.place, req.body?.item));
}

async function lifeBuy(req, res) {
  return reply(res, await MeuMundoLifeService.buy(req.user.id_user, req.body?.item, req.body?.qty ?? 1, req.body?.key));
}

// Sino, correio, presentes, itens e saldos (mig 302, mm3d-30).
async function notices(req, res) {
  return reply(res, await MeuMundoInboxService.notices(req.user.id_user, req.query || {}));
}
async function noticesSummary(req, res) {
  return reply(res, await MeuMundoInboxService.summary(req.user.id_user));
}
async function noticesRead(req, res) {
  return reply(res, await MeuMundoInboxService.readNotices(req.user.id_user, req.body || {}));
}
async function mail(req, res) {
  return reply(res, await MeuMundoInboxService.mail(req.user.id_user, req.query || {}));
}
async function mailOpen(req, res) {
  return reply(res, await MeuMundoInboxService.openMail(req.user.id_user, req.params.id));
}
async function mailReadAll(req, res) {
  return reply(res, await MeuMundoInboxService.readAllMail(req.user.id_user));
}
async function mailClaim(req, res) {
  return reply(res, await MeuMundoLifeService.claimGift(req.user.id_user, req.params.id));
}
async function mailPrefs(req, res) {
  return reply(res, await MeuMundoInboxService.prefs(req.user.id_user));
}
async function mailPrefsSet(req, res) {
  return reply(res, await MeuMundoInboxService.setPrefs(req.user.id_user, req.body || {}));
}
async function mailSend(req, res) {
  return reply(res, await MeuMundoInboxService.send(req.user.id_user, req.body || {}));
}
async function inventory(req, res) {
  return reply(res, await MeuMundoLifeService.inventory(req.user.id_user));
}
async function wallets(req, res) {
  return reply(res, await MeuMundoLifeService.wallets(req.user.id_user));
}
// Card de perfil de outro jogador na mesma sala (mm3d-31).
async function playerProfile(req, res) {
  return reply(res, await require("../services/MeuMundoPlayerService").profile(req.user.id_user, req.params.session));
}
// Hall da Fama (2026-11-08): o card de perfil de quem está no top 10 da Arena.
async function hallPlayerProfile(req, res) {
  return reply(res, await require("../services/MeuMundoPlayerService").hallProfile(req.user.id_user, req.params.id));
}
// Chat do jogo (mm3d-32): Global (sala meu_mundo) e abrir a conversa 1:1.
const chat = () => require("../services/MeuMundoChatService");
async function chatHistory(req, res) {
  return reply(res, await chat().history(req.user.id_user, req.query || {}));
}
async function chatSend(req, res) {
  return reply(res, await chat().send(req.user.id_user, req.body || {}));
}
async function chatReport(req, res) {
  return reply(res, await chat().report(req.user.id_user, req.params.id, req.body || {}));
}
async function chatDirect(req, res) {
  return reply(res, await chat().openDirect(req.user.id_user, req.body || {}));
}
async function polensPurchase(req, res) {
  return reply(res, await MeuMundoInboxService.polensPurchase(req.user.id_user, req.params.session));
}

async function lifeNewcomer(req, res) {
  return reply(res, await MeuMundoLifeService.newcomer(req.user.id_user));
}

// B3 (mig 340): personagens — o ativo e a cápsula, trocar, fundir, certificado.
async function characters(req, res) {
  return reply(res, await MeuMundoCharacterService.list(req.user.id_user));
}

async function characterUse(req, res) {
  return reply(res, await MeuMundoCharacterService.use(req.user.id_user, req.params.id));
}

async function characterFuse(req, res) {
  return reply(res, await MeuMundoCharacterService.fuse(req.user.id_user, req.body || {}));
}

// Lore v2 F6: o nível, a tabela dos prédios e as missões de prédio
async function buildingsGet(req, res) {
  return reply(res, await building().state(req.user.id_user));
}
async function buildingsMission(req, res) {
  return reply(res, await building().deliver(req.user.id_user, req.body || {}));
}

// G2: progresso das lições do guia (Lição travada) e famílias de drop já recebidas.
const lessons = () => require("../services/MeuMundoLessonService");
async function lessonsGet(req, res) {
  return reply(res, await lessons().state(req.user.id_user));
}
async function lessonsMark(req, res) {
  return reply(res, await lessons().mark(req.user.id_user, req.body || {}));
}

// Lore v2 D1: os Domínios (portal da praça). A luta do setor é o POST /fight/start com origin "domain".
const domains = () => require("../services/MeuMundoDomainService");
async function domainsGet(req, res) {
  return reply(res, await domains().state(req.user.id_user));
}
async function domainsEnter(req, res) {
  return reply(res, await domains().enter(req.user.id_user, req.body || {}));
}
// lore v2 C5: chegou a um lugar da cena do Domínio (Pedraverde, o Golem)
async function domainsPlace(req, res) {
  return reply(res, await domains().place(req.user.id_user, req.body || {}));
}

// 09/12 (só admin): zera o PRÓPRIO progresso do Meu Mundo para testar do zero (pede { confirm: "ZERAR" }).
async function resetMyProgress(req, res) {
  return reply(res, await require("../services/MeuMundoResetService").resetMine(req.user.id_user, req.body || {}));
}

// TESTE (hoje só admin joga): ganha um personagem da espécie na cápsula.
async function characterTestGrant(req, res) {
  return reply(res, await MeuMundoCharacterService.testGrant(req.user.id_user, req.body || {}));
}

// 07/12 (só admin): o personagem ativo fica jovem ou adulto na hora, para testar os corpos.
async function characterAdminStage(req, res) {
  return reply(res, await MeuMundoCharacterService.adminStage(req.user.id_user, req.body || {}));
}

// Público (sem login): certificado do personagem pelo código da página.
async function certificate(req, res) {
  const out = await MeuMundoCharacterService.certificate(req.params.code);
  if (out && out.error) return reply(res, out);
  res.set("Cache-Control", "public, max-age=60");
  return res.json(out);
}

// Runas v2 F8: config central de design (versão + auditoria) e painel de economia (só números do banco)
async function designConfigGet(_req, res) {
  return reply(res, await require("../services/MeuMundoDesignConfigService").get());
}
async function designConfigSave(req, res) {
  return reply(res, await require("../services/MeuMundoDesignConfigService").save(req.user.id_user, req.body || {}));
}
async function economyOverview(_req, res) {
  return reply(res, await require("../services/MeuMundoEconomyService").overview());
}
async function adminStatus(_req, res) {
  return reply(res, await MeuMundoService.status());
}

module.exports = {
  resetMyProgress,
  marketBrowse, marketMine, marketDetail, marketList, marketCancel, marketBuy,
  charSaleMine, charSaleList, charSalePrice, charSaleCancel, charSaleBuy, charSaleOrder, charSaleReviewQueue, charSaleReviewDecide,
  charSaleOpen, charSaleOrders, charSaleAdmin, charSaleChargeback,
  gachaGet, gachaPull, gachaRecover, gachaHistory, gachaCollection, gachaTickets, characterSummon, characterFragmentsBuy, inviteClaim, inviteGet, inviteReward,
  clanGet,
  clanChoose,
  clanChange,
  clanTestArtifact,
  centerInterior,
  adminNeighborhood,
  adminSession,
  adminStatus,
  designConfigGet,
  designConfigSave,
  economyOverview,
  adminHouseLevel,
  houseEnter,
  houseExit,
  centerEnter,
  centerLeave,
  jetpackJoin,
  paintJoin,
  corridaJoin,
  noturnoJoin,
  gincanaJoin,
  arcadeJoin,
  arcadePartyOpen,
  arcadePartyState,
  arcadePartyCancel,
  visits,
  candidates,
  invite,
  accept,
  decline,
  cancel,
  endVisit,
  life,
  hospital,
  lifeActivity,
  lifeConsume,
  lifeNickname,
  lifePetName,
  adventureGet,
  monstersGet,
  fightStart,
  hallBoard,
  hallChallenge,
  fightFinish,
  clientReport,
  gearGet,
  ranking,
  weeklyRanking,
  nectarWallet,
  statueRace,
  statueDeliver,
  statueConfigGet,
  statueConfigSave,
  godState,
  godRelease,
  shareLink,
  gearBuy,
  gearEquip,
  gearForge,
  gearUpgrade,
  gearRefine,
  gearRefineResolve,
  gearWeaponRefine,
  gearWeaponDecide,
  gearWeaponStars,
  gearCare,
  gearEatFruit,
  runesGet, runeHistory, runePreview, runeSocket, runeUnsocket, runeAutofill, runeLevel, runeRefine, runeAwaken, runeDissolve, runeFuse, runeLock, runeAdminGrant,
  gearWeaponAssemble,
  gearUse,
  gearRecycle,
  gearFragmentConvert,
  gearGrade,
  gearSalvage,
  gearTransmute,
  gearLock,
  fightPrep,
  gearSocket,
  gearUnsocket,
  gearRuneFuse,
  gearAscend,
  gearAwaken,
  gearEnchant,
  gearEnchantResolve,
  gearExchange,
  gearCollection,
  gearChestOpen,
  eventConfigGet,
  eventConfigSave,
  questGet,
  questAdvance,
  questMark,
  archiveGet,
  buildingsGet,
  buildingsMission,
  lessonsGet,
  lessonsMark,
  domainsGet,
  domainsEnter,
  domainsPlace,
  archiveRead,
  videosList,
  videosUpload,
  videosClear,
  lifeBuy,
  lifeOrder,
  shopCatalog,
  shopHouse,
  shopPaint,
  notices,
  noticesSummary,
  noticesRead,
  mail,
  mailOpen,
  mailReadAll,
  mailClaim,
  mailPrefs,
  mailPrefsSet,
  mailSend,
  inventory,
  wallets,
  polensPurchase,
  playerProfile,
  hallPlayerProfile,
  chatHistory,
  chatSend,
  chatReport,
  chatDirect,
  lifeNewcomer,
  characters,
  characterUse,
  characterFuse,
  characterTestGrant,
  characterAdminStage,
  certificate,
};
