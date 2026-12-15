// src/realtime/meuMundo.js — MEU MUNDO 3D: multiplayer do bairro e das casas (Colyseus 0.18).
//
// ═══ ONDE RODA ═══
// Dentro do processo do backend, no MESMO servidor HTTP (Railway, WebSocket
// duradouro). O transporte do Colyseus só aceita upgrades em `/mm-ws/...`;
// o socket.io continua em `/realtime`. Não existe rota HTTP de matchmaking
// exposta: a reserva de lugar é feita AQUI, chamada pelo endpoint autenticado
// `/meu-mundo/admin/*` — o navegador nunca escolhe sala nem diz quem é.
//
// ⚠️ PROCESSO ÚNICO. O matchmaker, a presença e os destinos usam memória
// local. Com mais de uma réplica do backend, dois processos poderiam abrir
// salas paralelas para o mesmo bairro ou a mesma casa. Escalar exige
// presença/driver compartilhados (Redis) — documentado no REGISTRO.md.
// O Railway não tem sticky session (sorteia a réplica a cada conexão): a
// reserva feita numa réplica não vale na outra. Enquanto for assim, o backend
// fica em 1 réplica — ver docs/auditoria-global/autoscaling.md § Colyseus.
//
// ═══ DUAS SALAS ═══
// "bairro": uma por bairro ativo (`filterBy(['neighborhoodId'])`). Moradores
//   e visitantes de outros bairros com visita ATIVA (até um por titular).
// "casa" (mm3d-09): uma por casa OCUPADA (`filterBy(['houseId'])`). Titular e
//   no máximo um convidado. O layout é do NÍVEL (meuMundoInteriors.js); a
//   presença e os assentos são desta casa. Sala vazia é descartada; a casa,
//   o nível e o titular continuam no banco.
// Uma pessoa tem um avatar ativo por vez (meuMundoPresence.js): entrar numa
// sala encerra a presença na outra.
//
// ═══ O QUE TRAFEGA ═══
// Só nome público, posição, andar, orientação, estado de movimento, assento,
// cama, ritmo, corpo e número da casa. Nada de id de usuário, e-mail, token
// ou permissão. A VIDA do hóspede (mm3d-13) não trafega aqui: a sala só
// recebe o ritmo de caminhada (`pace`), se ele está numa cama e o tipo
// físico (`body`, que desde 2026-10-21 sai da alimentação e do treino — não
// se escolhe) — o resto o dono lê em GET /meu-mundo/admin/life.
// Modelos e animações nunca passam pelo WebSocket.

const { Server, Room, ServerError, matchMaker } = require("@colyseus/core");
const { WebSocketTransport } = require("@colyseus/ws-transport");
const { schema, t } = require("@colyseus/schema");
const pool = require("../databases");
const AuthStorage = require("../storages/AuthStorage");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const MeuMundoVisitStorage = require("../storages/MeuMundoVisitStorage");
const MeuMundoVehicleStorage = require("../storages/MeuMundoVehicleStorage");
const presence = require("./meuMundoPresence");
const chatGate = require("./meuMundoChatGate");
const lastPlace = require("./meuMundoLastPlace");
const jetpack = require("./meuMundoJetpack");
const paint = require("./meuMundoPaint");
const corrida = require("./meuMundoCorrida");
const noturno = require("./meuMundoNoturno");
const gincana = require("./meuMundoGincana");
const { MobDirector } = require("./meuMundoMobs");
const { DuelHub } = require("./meuMundoDuel");
const { TestBots, testBotsOn } = require("./meuMundoTestBots");
/** Área de nascer monstro no bairro: dentro da cerca viva (HEDGE 83). */
const HEDGE_SPAN = 80;
const { interiorFor } = require("../utils/meuMundoInteriors");
const { SEAT_REACH, BED_REACH, FRIDGE_REACH } = require("../utils/meuMundoInteriorKit");
const MeuMundoLifeService = require("../services/MeuMundoLifeService");
const { stepInterior, isFreeSpot } = require("../utils/meuMundoInteriorMotion");
const {
  LIMIT,
  LAYOUT_VERSION,
  frontOfHouse,
  isSafeSpot,
  buildObstacles,
  houseBoxes,
  levelDef,
  VISIT_POINTS: BAIRRO_VISIT_POINTS,
} = require("../utils/meuMundoLayout");
const { MOTION, sanitizeIntent, step, resolveCircle, paceSpeeds, freshStamina, setStamina, staminaIntent } = require("../utils/meuMundoMotion");
const { bodyStride } = require("../utils/meuMundoHeights");
const { publicCatalog } = require("../utils/meuMundoLife");
/** Cores de quem entra (mm3d-36): lidas do banco pela conta; falha = textura original. */
/** Pose de indisposto (mm3d-28): saúde perto do hospital, pela lista de necessidades da vida. */
const isUnwell = (life) => Array.isArray(life.needs) && life.needs.some((n) => n && n.id === "unwell");
const { CAR, RIDE_KINDS, KIND_NAMES, vehicleId, kindOfId, spotFor, carBox, blocks, carFits, exitSpots } = require("../utils/meuMundoCars");
const {
  IDLE: IDLE_DRIVE,
  paramsFor,
  sanitizeDrive,
  sanitizeTuning,
  createVehicle,
} = require("../utils/meuMundoVehicle");
const { queueDrive, advanceDriven, settleDriven, expireDrive } = require("../utils/meuMundoDriveSync");
const {
  CENTER_VERSION,
  CENTER_CAPACITY,
  OBSTACLES: CENTER_OBSTACLES,
  LIMIT: CENTER_LIMIT,
  ARRIVAL: CENTER_ARRIVAL,
  ARRIVAL_SPOTS: CENTER_ARRIVAL_SPOTS,
  isSafeSpot: isCenterSafe,
  PLACES: CENTER_PLACES,
  DIMS: CENTER_DIMS,
  VISIT_POINTS: CENTER_VISIT_POINTS,
} = require("../utils/meuMundoCenter");
const { VISIT_EVERY_MS, pickVisit, visitDue } = require("../utils/meuMundoPlaces");
const NO_VISIT_POINTS = Object.freeze([]);
const MeuMundoPlaceService = require("../services/MeuMundoPlaceService");
const { createLogger } = require("../utils/logger");

const log = createLogger("meuMundo.realtime");

const WS_PREFIX = "/mm-ws/";
const ROOM_NAME = "bairro";
const HOUSE_ROOM = "casa";
const SIM_MS = 50; // 20 Hz de simulação
/** Pulo a pé (02/12): o mais rápido que a sala repassa (um pulo dura ~0,62 s no front). */
const JUMP_MIN_MS = 450;
const PATCH_MS = 100; // 10 Hz de estado para os clientes
// mm3d-27: o cliente repete a intenção a cada 1 s enquanto anda (KEEPALIVE_MS
// de net.ts). Sem notícia por mais que isto, a aba sumiu (segundo plano,
// celular travado): a pessoa para, em vez de andar sozinha até a parede.
const INTENT_STALE_MS = 2500;
const MAX_MSG_PER_SEC = 30;
const ABUSE_DROPS = 200; // mensagens descartadas em 10 s → desconecta
const MAX_VISITORS = 20; // um visitante por titular (20 casas)
const LIFE_REFRESH_MS = 60 * 1000; // ritmo e cama acompanham a vida simulada

/** Perfil de `step` a pé com o ritmo e o tamanho do corpo (null = velocidades normais). */
function paceProfile(pace, stride = 1) {
  if (!(pace < 1) && stride === 1) return null;
  const sp = paceSpeeds(pace, stride);
  return { walk: sp.walk, run: sp.run, accel: MOTION.ACCEL, radius: MOTION.RADIUS };
}

/** Traz a vida do usuário até agora; o serviço devolve o resultado à sala dele (applyLife). */
function refreshLife(userId) {
  MeuMundoLifeService.peek(userId).catch((err) => log.warn("life.refresh_fail", { message: err.message }));
}

/**
 * S13 (servidores do jogo): o tick de 1 min da sala traz a vida de TODOS os presentes em lote —
 * uma conexão e uma transação por lote (MeuMundoLifeService.refreshMany), em vez de uma por pessoa
 * ao mesmo tempo. Um tick não começa enquanto o anterior da mesma sala não terminou.
 */
function refreshRoomLife(room) {
  if (room.lifeBusy) return;
  const ids = [...room.sim.values()].map((s) => s.userId);
  if (!ids.length) return;
  room.lifeBusy = true;
  const t0 = Date.now();
  MeuMundoLifeService.refreshMany(ids)
    .then((r) => {
      if (r.failed) log.warn("life.batch_partial", { ...r, ms: Date.now() - t0 });
    })
    .catch((err) => log.warn("life.refresh_fail", { message: err.message }))
    .finally(() => {
      room.lifeBusy = false;
    });
}

// MOVED: o servidor levou a pessoa para outro ambiente (visita encerrada,
// por exemplo) — o cliente pede o destino novo ao backend.
const CLOSE = { REPLACED: 4009, FORBIDDEN: 4003, ABUSE: 4029, MOVED: 4011 };
// Saída pedida pelo cliente (room.leave(true)): não guarda vaga no centro.
const CLOSE_CONSENTED = 4000;

const Player = schema(
  {
    name: t.string(),
    house: t.uint8(),
    body: t.string(),
    // Cores (mm3d-36, mig 304): código look; "" = visual próprio.
    look: t.string(),
    // Altura de agora em cm (2026-11-02, o jovem cresce); 0 = a do modelo.
    h: t.uint16(),
    x: t.float32(),
    z: t.float32(),
    facing: t.float32(),
    move: t.uint8(),
    // Id do veículo em uso (0 = a pé; 1–20 carro, 21–40 bike, 41–60 skate,
    // 61–80 patins — mm3d-14). Em uso, x/z são os do veículo; no carro o
    // boneco não aparece, nos outros aparece montado (move 6/7/8).
    car: t.uint8(),
    // Ritmo de caminhada pelo corpo (mm3d-13): 1 normal, 0,7 cansado, 0,42
    // exausto. O cliente usa na predição (paceSpeeds) e na pose cansada.
    pace: t.float32(),
    // Fôlego de corrida (mm3d-28): % que resta (passos de 5) e sem fôlego (só anda).
    st: t.uint8(),
    wd: t.boolean(),
    // Indisposto (mm3d-28): a vida diz "unwell"; o cliente só troca a pose.
    sk: t.boolean(),
    // Poder transbordando (2026-11-18, power.ts isOverpowered): 0 = não; 1 = faísca vermelha
    // (Vampiro); 2 = verde (Raposa). Quem decide é o servidor; o cliente só solta as partículas.
    ov: t.uint8(),
  },
  "MMPlayer"
);
// Carro de uma casa (chave = número do lote). driver = sessionId de quem
// dirige ("" = estacionado). mm3d-12: sp = velocidade longitudinal (m/s, <0
// = ré), st = esterçamento das rodas (rad), hb = freio de mão puxado,
// sl = 0..1 quanto a traseira escorrega — o que os OUTROS precisam para
// animar rodas, curva e derrapagem sem rodar outra física. vx/vz (m/s) e w
// (rad/s): velocidade e giro, para o MOTORISTA reconciliar a previsão inteira
// (rumo e velocidade, não só a posição — engine/car-sync.ts).
const Car = schema(
  {
    lot: t.uint8(),
    // mm3d-14: "car" | "bike" | "skate" | "skates" (a chave do mapa é o id).
    kind: t.string(),
    x: t.float32(),
    z: t.float32(),
    facing: t.float32(),
    driver: t.string(),
    sp: t.float32(),
    st: t.float32(),
    hb: t.boolean(),
    sl: t.float32(),
    vx: t.float32(),
    vz: t.float32(),
    w: t.float32(),
    // mm3d-37e: cor da lataria do carro (id de meuMundoShop.js; "" = de fábrica).
    paint: t.string(),
  },
  "MMCar"
);
// Nível da casa: só o NÚMERO e a revisão trafegam — o modelo 3D nunca passa
// pelo WebSocket (o cliente resolve o número no catálogo que veio no payload).
const HouseLevel = schema({ level: t.uint8(), rev: t.uint32() }, "MMHouseLevel");

// mm3d-15: veículo pequeno (bike, skate, patins) guardado DENTRO da casa
// (chave = id do veículo). rider = sessionId de quem está montado ("" =
// parado); sp = velocidade (m/s) para os outros girarem as rodas.
const HouseRide = schema(
  {
    kind: t.string(),
    x: t.float32(),
    z: t.float32(),
    y: t.float32(),
    floor: t.uint8(),
    facing: t.float32(),
    rider: t.string(),
    sp: t.float32(),
  },
  "MMCasaRide"
);
// residents = titulares do bairro (permanentes); players = quem está online agora;
// houses = nível confirmado de cada casa (chave = número do lote).
const State = schema(
  { players: t.map(Player), residents: t.uint8(), houses: t.map(HouseLevel), cars: t.map(Car) },
  "MMBairro"
);

// Dentro da casa: andar, altura, assento e cama. move 3 = sentado, 4 =
// deitado, 5 = dormindo (mm3d-13).
const HousePlayer = schema(
  {
    name: t.string(),
    body: t.string(),
    // Cores (mm3d-36, mig 304): código look; "" = visual próprio.
    look: t.string(),
    // Altura de agora em cm (2026-11-02, o jovem cresce); 0 = a do modelo.
    h: t.uint16(),
    host: t.boolean(),
    x: t.float32(),
    z: t.float32(),
    y: t.float32(),
    floor: t.uint8(),
    facing: t.float32(),
    move: t.uint8(),
    seat: t.string(),
    bed: t.string(),
    pace: t.float32(),
    // mm3d-15: id do veículo em que está montado (0 = a pé; move 6/7/8).
    ride: t.uint8(),
    st: t.uint8(),
    wd: t.boolean(),
    // Indisposto (mm3d-28): a vida diz "unwell"; o cliente só troca a pose.
    sk: t.boolean(),
  },
  "MMCasaPlayer"
);
const HouseState = schema({ players: t.map(HousePlayer), level: t.uint8(), rides: t.map(HouseRide) }, "MMCasa");

/** Alcance para montar num veículo parado dentro de casa (m). */
const RIDE_REACH = 1.6;
/** Raio livre que um veículo parado precisa dentro de casa (m). */
const INTERIOR_RIDE_RADIUS = 0.3;

// Salas vivas (processo único — ver o topo do arquivo).
// S8 (servidores do jogo): gravações de veículo em andamento. A troca de servidor espera
// todas terminarem antes de responder, para o outro servidor ler o banco já atualizado.
const pendingWrites = new Set();
function trackWrite(p) {
  pendingWrites.add(p);
  const done = () => pendingWrites.delete(p);
  p.then(done, done);
  return p;
}
async function settleWrites() {
  while (pendingWrites.size) await Promise.allSettled([...pendingWrites]);
}
const roomsByNeighborhood = new Map();
const roomsByHouse = new Map();

// Voltar onde parou (mig 463): o lugar de cada pessoa vai para o banco pela fila de meuMundoLastPlace.js — ao
// entrar, a cada SNAPSHOT_MS e ao sair. Só anota quem a presença diz que está NESTA sala e sessão (quem trocou de
// sala já foi anotado pela sala nova).
const SNAPSHOT_MS = 10 * 1000;
function isHere(room, userId, sid) {
  const p = presence.get(userId);
  return !!p && p.room === room && p.sessionId === sid;
}
function notePlace(room, sid, s) {
  if (s && isHere(room, s.userId, sid)) lastPlace.note(s.userId, room.placeOf(s));
}

/** Balde de fichas por cliente (as duas salas usam). */
function takeToken(client, s) {
  if (!s) return false;
  const now = Date.now();
  s.bucket = Math.min(MAX_MSG_PER_SEC, s.bucket + ((now - s.lastRefill) / 1000) * MAX_MSG_PER_SEC);
  s.lastRefill = now;
  if (s.bucket >= 1) {
    s.bucket -= 1;
    return true;
  }
  if (now - s.dropsSince > 10000) {
    s.drops = 0;
    s.dropsSince = now;
  }
  s.drops += 1;
  if (s.drops > ABUSE_DROPS) client.leave(CLOSE.ABUSE);
  return false;
}

const freshBucket = () => ({ bucket: MAX_MSG_PER_SEC, lastRefill: Date.now(), drops: 0, dropsSince: Date.now() });

/**
 * Lore v2 F4 — "chegou em <place>" (visit:<lugar>). Promessa SOLTA: o laço da sala
 * nunca espera o banco; erro só vai para o log. A pessoa recebe "visited" quando o
 * lugar é novo para ela (a missão reconfere); a repetição de quem ficou parado não avisa.
 */
function recordVisit(room, sid, userId, place) {
  MeuMundoPlaceService.recordVisit(userId, place)
    .then((ok) => {
      const s = room.sim.get(sid);
      if (!ok || !s || s.visitSent === place) return;
      s.visitSent = place;
      const client = room.clients.find((k) => k.sessionId === sid);
      if (client) client.send("visited", { p: place });
    })
    .catch((err) => log.warn("visit.fail", { place, message: err.message }));
}

/** Intenção de andar sem notícia (mm3d-27): a pessoa para. */
function expireIntent(s, now) {
  const it = s.intent;
  if (!it || (!it.x && !it.z) || now - (s.intentAt || 0) <= INTENT_STALE_MS) return;
  s.intent = { x: 0, z: 0, run: false };
}

class BairroRoom extends Room {
  async onCreate(options) {
    this.neighborhoodId = String(options.neighborhoodId || "");
    // 20 titulares + até 20 visitantes de outros bairros (um por titular),
    // com folga para reservas que ainda não conectaram e para a troca de
    // sessão (a nova entra antes de a antiga sair). Quem segura o limite de
    // visitantes é o onJoin, contando PESSOAS — não conexões.
    this.maxClients = 48;
    this.patchRate = PATCH_MS;
    this.seatReservationTimeout = 20;
    this.setState(new State());
    /** sessionId → dados que NÃO vão para a rede */
    this.sim = new Map();
    // Colisão DESTA sala: depende do nível de cada casa do bairro. O join só
    // acontece depois que o onCreate termina, então ninguém anda sem ela.
    // Registrada ANTES da leitura: uma troca que chegue enquanto o banco
    // responde entra no estado, e a leitura não a sobrescreve (revisão).
    this.obstacles = buildObstacles();
    roomsByNeighborhood.set(this.neighborhoodId, this);
    // Lore v2 N3: a Cidade Baixa (bairro dos Vampiros) só tem o pedestal vazio —
    // lá não existe o ponto "estatua_aurion" (a entrega de Raposa não vale ali).
    this.nbClan = null;
    try {
      const k = await pool.query(`SELECT clan FROM tb_mm_neighborhood WHERE id_neighborhood::text = $1`, [this.neighborhoodId]);
      this.nbClan = (k.rows[0] && k.rows[0].clan) || null;
    } catch (err) {
      log.warn("nb.clan_fail", { message: err.message });
    }
    // Cor do carro de cada casa (mm3d-37e, mig 309).
    this.paints = new Map();
    for (const row of await MeuMundoStorage.listHouseLevels(pool, this.neighborhoodId)) {
      if (row.paint) this.paints.set(Number(row.number), row.paint);
      const key = String(row.number);
      const cur = this.state.houses.get(key);
      if (cur && cur.rev >= (row.rev || 0)) continue;
      this.state.houses.set(key, new HouseLevel({ level: levelDef(row.level).level, rev: row.rev || 0 }));
    }
    const levels = new Map();
    this.state.houses.forEach((h, key) => levels.set(Number(key), h.level));
    this.obstacles = buildObstacles(levels);
    // Onde cada veículo ficou (mig 299): na rua, ou guardado dentro de uma
    // casa (esse não aparece aqui até sair de lá). Sem linha = na vaga.
    this.indoors = new Set();
    this.saved = new Map();
    for (const v of await MeuMundoVehicleStorage.listByNeighborhood(pool, this.neighborhoodId)) {
      if (v.houseId) this.indoors.add(v.id);
      else if (v.layout === LAYOUT_VERSION) this.saved.set(v.id, v);
    }
    // Cada casa com titular: carro na rua; bike, skate e patins na calçada.
    for (const h of await MeuMundoStorage.listHouses(pool, this.neighborhoodId, null)) {
      if (h.ownerName) this.ensureVehicles(h.number);
    }
    this.limit = LIMIT;
    // Invasões de monstros (mm3d-57b): também nos bairros, só de noite.
    this.mobDirector = new MobDirector({
      isFree: (x, z, r) => isSafeSpot(x, z, resolveCircle, r, this.obstacles),
      collide: (x, z, r) => resolveCircle(x, z, r, this.obstacles),
      span: HEDGE_SPAN,
      test: testBotsOn(),
    });
    // Lore v2 N4: o deus solto (o bairro só recebe o deus que caça o povo dele)
    this.mobDirector.setGods(godsNow(), this.nbClan || null);
    this.startLoop();
    log.info("room.create", { roomId: this.roomId, neighborhood: this.neighborhoodId });
  }

  /** Mensagens, simulação e vida: iguais na rua do bairro e no centro (CentroRoom). */
  startLoop() {
    // Teste de carga (MM_TEST_BOTS=1, pedido do Alex em 2026-11-01): robôs com
    // todas os personagens andando na sala. Sem a variável, nada disto existe.
    if (testBotsOn()) this.testBots = new TestBots(this, { Player, step });
    this.onMessage("in", (client, msg) => this.onIntent(client, msg));
    // S10: o cliente novo avisa que entende o Global em lista ("chats", 1 por rodada de 100 ms).
    this.onMessage("chatv", (client) => chatGate.noteClient(client, { chatBatch: 1 }));
    this.onMessage("car", (client, msg) => this.onCar(client, msg));
    this.onMessage("drive", (client, msg) => this.onDrive(client, msg));
    this.onMessage("tune", (client, msg) => this.onTune(client, msg));
    // 02/12: o pulo a pé é só desenho (x/z continuam da sala); repassa aos outros
    this.onMessage("jump", (client) => this.onJump(client));
    this.mobSentAt = 0;
    this.onMessage("mfight", (client, msg) => this.onMobFight(client, msg));
    this.godSentAt = 0;
    this.onMessage("gfight", (client, msg) => this.onGodFight(client, msg));
    // Sem mensagem "body" desde 2026-10-21: o tipo físico vem da vida (applyLife).
    this.onMessage("*", (client) => this.countMessage(client));
    this.setSimulationInterval((dt) => this.tick(dt), SIM_MS);
    this.clock.setInterval(() => refreshRoomLife(this), LIFE_REFRESH_MS);
  }

  async onJoin(client, options) {
    // A reserva foi feita pelo backend autenticado; mesmo assim a identidade é
    // reconferida no banco no momento de entrar (papel, residência e visita),
    // porque entre a reserva e a conexão algo pode ter mudado.
    const userId = options.userId;
    const ok =
      options.neighborhoodId === this.neighborhoodId &&
      userId &&
      (await AuthStorage.isAdmin(pool, userId));
    const residence = ok ? await MeuMundoStorage.getActiveResidence(pool, userId) : null;
    const resident = !!residence && residence.id_neighborhood === this.neighborhoodId;
    // Visitante: só com visita ATIVA para uma casa DESTE bairro, conferida a
    // cada entrada — visita encerrada não deixa acesso para trás.
    const visit = ok && residence && !resident ? await MeuMundoVisitStorage.activeAsGuest(pool, userId) : null;
    const visitor = !!visit && visit.id_neighborhood === this.neighborhoodId;
    if (!resident && !visitor) {
      log.warn("join.denied", { roomId: this.roomId });
      throw new ServerError(CLOSE.FORBIDDEN, "acesso negado ao bairro");
    }
    if (visitor) {
      const others = new Set();
      for (const s of this.sim.values()) if (s.visitor && s.userId !== userId) others.add(s.userId);
      if (others.size >= MAX_VISITORS) throw new ServerError(CLOSE.FORBIDDEN, "bairro sem vaga de visitante");
    }

    // Uma sessão ativa por usuário: a nova substitui a antiga, com aviso.
    let start = null;
    for (const [sid, s] of this.sim) {
      if (s.userId !== userId) continue;
      start = { x: s.body.x, z: s.body.z, facing: s.body.facing };
      const old = this.clients.find((c) => c.sessionId === sid);
      this.sim.delete(sid);
      this.state.players.delete(sid);
      if (old) {
        old.send("replaced", {});
        old.leave(CLOSE.REPLACED);
      }
    }
    // Chegada indicada pelo servidor (saindo de uma casa, chegando de visita).
    const arrival = Number(options.arrivalLot);
    if (Number.isInteger(arrival) && arrival >= 1 && arrival <= 20) {
      const front = frontOfHouse(arrival);
      start = { x: front.x, z: front.z, facing: front.rotationY };
    }
    if (!start) {
      const mem = await lastPlace.get(userId);
      // Posição de outro bairro ou de outro desenho do bairro não vale neste.
      if (mem && mem.scene === "nb" && mem.nbId === this.neighborhoodId && mem.layout === LAYOUT_VERSION) {
        start = { x: mem.x, z: mem.z, facing: mem.facing };
      }
    }
    // Qualquer partida (sessão antiga, memória) precisa ser um lugar livre
    // dentro do bairro; senão a pessoa volta para a frente da casa.
    if (start && !isSafeSpot(start.x, start.z, resolveCircle, MOTION.RADIUS, this.obstacles)) {
      log.warn("join.unsafe_start", { roomId: this.roomId });
      start = null;
    }
    if (!start) {
      const home = frontOfHouse(visitor ? visit.lot_number : residence.lot_number);
      start = { x: home.x, z: home.z, facing: home.rotationY };
    }

    const body = MeuMundoStorage.BODIES.includes(options.body) ? options.body : "sergio";
    const look = "";
    const b = { x: start.x, z: start.z, vx: 0, vz: 0, facing: start.facing };
    // Posição de partida também passa pela colisão (memória antiga num lugar
    // que virou obstáculo não pode prender ninguém).
    step(b, { x: 0, z: 0, run: false }, 0, this.obstacles, LIMIT);
    this.sim.set(client.sessionId, {
      userId,
      visitor,
      body: b,
      intent: { x: 0, z: 0, run: false },
      ...freshBucket(),
      car: 0,
      // Dirigindo (mm3d-12): física do carro, entrada e ajustes do painel.
      veh: null,
      drive: IDLE_DRIVE,
      tune: null,
      lastRecoverAt: 0,
      pace: 1,
    });
    this.state.players.set(
      client.sessionId,
      new Player({
        name: String(options.name || "morador").slice(0, 24),
        house: visitor ? 0 : residence.lot_number,
        body,
        look,
        x: b.x,
        z: b.z,
        facing: b.facing,
        move: 0,
        car: 0,
        pace: 1,
      })
    );
    if (resident) this.ensureVehicles(residence.lot_number);
    // Saindo de casa montado (mm3d-15): o veículo já foi posto na frente da
    // casa (releaseRide) — a pessoa chega em cima dele.
    // Voltando do centro dirigindo (mm3d-17): o carro já foi posto na vaga da
    // casa — a pessoa chega dentro dele.
    const ride = Number(options.ride);
    if (ride) {
      const c = this.state.cars.get(String(ride));
      const pl = this.state.players.get(client.sessionId);
      const reach = c && c.kind === "car" ? 12 : 2.5;
      if (c && !c.driver && Math.hypot(c.x - b.x, c.z - b.z) < reach) {
        this.mount(client.sessionId, this.sim.get(client.sessionId), pl, ride, c);
      }
    }
    // Titulares podem ter mudado (alguém acabou de ganhar uma casa aqui).
    this.state.residents = await MeuMundoStorage.countResidents(pool, this.neighborhoodId);
    presence.claim(userId, this, client.sessionId, "nb", this.neighborhoodId);
    presence.setPlacement(userId, { scene: "nb", nbId: this.neighborhoodId });
    notePlace(this, client.sessionId, this.sim.get(client.sessionId));
    client.send("welcome", { x: b.x, z: b.z, facing: b.facing, house: residence.lot_number, visitor });
    client.send("mobs", { l: this.mobDirector.list() });
    client.send("gods", { l: this.mobDirector.listGods() });
    // lore v2 F4: chegou ao PRÓPRIO bairro (visit:bairro)
    if (!visitor) recordVisit(this, client.sessionId, userId, "bairro");
    this.loadAdv(client.sessionId, userId);
    refreshLife(userId);
    log.info("join", { roomId: this.roomId, online: this.state.players.size, visitor });
  }

  /** Vida recalculada (MeuMundoLifeService → applyLife): na rua, o ritmo, o fôlego e o tipo físico. */
  applyLife(sid, life) {
    const s = this.sim.get(sid);
    const p = this.state.players.get(sid);
    if (!s || !p) return;
    s.pace = life.pace;
    p.pace = life.pace;
    setStamina(s.stam || (s.stam = freshStamina()), life.stamina);
    p.sk = isUnwell(life);
    p.ov = life.surge === "raposa" ? 2 : life.surge === "vampiro" ? 1 : 0;
    if (MeuMundoStorage.BODIES.includes(life.body)) p.body = life.body;
    if (life.height > 0) p.h = Math.round(life.height * 100);
    // mm3d-72: a personalidade e o afeto (o psicopata puxa briga com monstro na rua)
    if (life.soul && typeof life.soul.temper === "string") s.soul = { temper: life.soul.temper, aff: Number(life.soul.affection) || 0 };
  }

  /** O lugar desta pessoa para "voltar onde parou" (mig 463). */
  placeOf(s) {
    return { scene: "nb", nbId: this.neighborhoodId, x: s.body.x, z: s.body.z, facing: s.body.facing, layout: LAYOUT_VERSION };
  }

  onLeave(client) {
    const s = this.sim.get(client.sessionId);
    if (s) {
      this.parkCar(client.sessionId, s);
      notePlace(this, client.sessionId, s);
      presence.release(s.userId, this, client.sessionId);
    }
    this.mobDirector.drop(client.sessionId);
    this.sim.delete(client.sessionId);
    this.state.players.delete(client.sessionId);
  }

  /** A presença foi para outra sala: a desta sai na hora (sem esperar o socket). */
  dropSession(sessionId) {
    this.mobDirector.drop(sessionId);
    const s = this.sim.get(sessionId);
    if (s) this.parkCar(sessionId, s);
    this.sim.delete(sessionId);
    this.state.players.delete(sessionId);
  }

  /** Posição confirmada de um usuário nesta sala (validação de proximidade). */
  positionOf(userId) {
    for (const s of this.sim.values()) if (s.userId === userId) return { x: s.body.x, z: s.body.z, driving: !!s.car, car: s.car };
    return null;
  }

  // ── Veículos (mm3d-11 carro; mm3d-14 bike, skate e patins) ───────────────
  ensureVehicles(lotNumber) {
    for (const kind of KIND_NAMES) {
      const id = vehicleId(kind, lotNumber);
      const key = String(id);
      // Guardado numa casa ou levado ao centro (mm3d-17): não aparece na rua.
      if (this.state.cars.has(key) || this.indoors.has(id) || isAway(this.neighborhoodId, id)) continue;
      // Onde ficou da última vez (mig 299), se ainda couber lá (uma casa que
      // mudou de nível pode ter ocupado o lugar); senão, a vaga.
      const v = this.saved.get(id);
      this.saved.delete(id);
      const p = v && carFits(v.x, v.z, v.facing, this.obstacles, kind) ? v : spotFor(kind, lotNumber);
      this.state.cars.set(key, new Car({ lot: lotNumber, kind, x: p.x, z: p.z, facing: p.facing, driver: "", paint: this.paintFor(kind, lotNumber) }));
    }
  }

  /** Cor da lataria (só o carro tem; o resto é "" — mm3d-37e). */
  paintFor(kind, lotNumber) {
    return kind === "car" ? (this.paints && this.paints.get(lotNumber)) || "" : "";
  }

  /** A casa trocou a cor do carro (vendedor do centro, mm3d-37e). */
  applyCarPaint(lotNumber, paint) {
    if (!this.paints) this.paints = new Map();
    this.paints.set(lotNumber, paint);
    const c = this.state.cars.get(String(vehicleId("car", lotNumber)));
    if (c) c.paint = paint;
  }

  /** Grava onde o veículo parou (mig 299). Falhar aqui não trava a sala. */
  persistVehicle(id) {
    const c = this.state.cars.get(String(id));
    if (!c) return;
    trackWrite(MeuMundoVehicleStorage.save(pool, this.neighborhoodId, Number(id), {
      x: c.x,
      z: c.z,
      facing: c.facing,
      layout: LAYOUT_VERSION,
    })).catch((err) => log.error("vehicle.persist_fail", { message: err.message }));
  }

  /** Monta `sid` no veículo `id` (quem chama já conferiu dono, distância e ocupação). */
  mount(sid, s, p, id, c) {
    const kind = RIDE_KINDS[c.kind] ? c.kind : "car";
    c.driver = sid;
    s.car = id;
    s.veh = createVehicle(c.x, c.z, c.facing);
    s.drive = IDLE_DRIVE;
    Object.assign(s.body, { x: c.x, z: c.z, vx: 0, vz: 0, facing: c.facing });
    s.intent = { x: 0, z: 0, run: false };
    if (p) Object.assign(p, { car: id, x: c.x, z: c.z, facing: c.facing, move: RIDE_KINDS[kind].move });
  }

  /**
   * Entrando em casa montado (mm3d-15): a bike, o skate ou os patins saem da
   * rua junto com a pessoa (o serviço grava onde ficam dentro da casa). O
   * carro não entra. Devolve { id, kind } ou { error }.
   */
  stowRide(userId) {
    for (const [sid, s] of this.sim) {
      if (s.userId !== userId || !s.car) continue;
      const c = this.state.cars.get(String(s.car));
      if (!c || c.kind === "car" || !RIDE_KINDS[c.kind]) return { error: "car" };
      if (s.veh && Math.hypot(s.veh.vx, s.veh.vz) > CAR.EXIT_MAX_SPEED) return { error: "moving" };
      const id = s.car;
      this.state.cars.delete(String(id));
      this.indoors.add(id);
      s.car = 0;
      s.veh = null;
      s.drive = IDLE_DRIVE;
      const p = this.state.players.get(sid);
      if (p) Object.assign(p, { car: 0, move: 0 });
      return { id, kind: c.kind };
    }
    return { error: "not_riding" };
  }

  /**
   * Indo ao centro montado ou dirigindo (mm3d-17): QUALQUER veículo sai da rua
   * com a pessoa. Grava antes onde ele estava — é para lá que volta se a
   * viagem falhar ou se ela não voltar com ele. Devolve { id, kind } ou { error }.
   */
  sendAway(userId) {
    for (const [sid, s] of this.sim) {
      if (s.userId !== userId || !s.car) continue;
      const c = this.state.cars.get(String(s.car));
      if (!c || !RIDE_KINDS[c.kind]) return { error: "not_riding" };
      if (s.veh && Math.hypot(s.veh.vx, s.veh.vz) > CAR.EXIT_MAX_SPEED) return { error: "moving" };
      const id = s.car;
      const from = { x: c.x, z: c.z, facing: c.facing };
      Object.assign(c, { driver: "", sp: 0, st: 0, hb: false, sl: 0, vx: 0, vz: 0, w: 0 });
      this.persistVehicle(id);
      this.state.cars.delete(String(id));
      s.car = 0;
      s.veh = null;
      s.drive = IDLE_DRIVE;
      const p = this.state.players.get(sid);
      if (p) Object.assign(p, { car: 0, move: 0 });
      return { id, kind: c.kind, from, paint: c.paint || "" };
    }
    return { error: "not_riding" };
  }

  /** O veículo saiu de uma casa para a rua, em `at` (o serviço já gravou). */
  releaseRide(id, at) {
    this.indoors.delete(id);
    const key = String(id);
    const c = this.state.cars.get(key);
    if (c) Object.assign(c, { x: at.x, z: at.z, facing: at.facing });
    else {
      const lot = ((id - 1) % 20) + 1;
      const kind = kindOfId(id);
      this.state.cars.set(key, new Car({ lot, kind, x: at.x, z: at.z, facing: at.facing, driver: "", paint: this.paintFor(kind, lot) }));
    }
  }

  /** Caixas dos veículos que bloqueiam `sessionId` (menos o dele e os que não bloqueiam parados). */
  carBoxes(sessionId) {
    const out = [];
    this.state.cars.forEach((c) => {
      if (c.driver && c.driver === sessionId) return;
      if (!blocks(c)) return;
      out.push(carBox(c));
    });
    return out;
  }

  /** Quem dirigia sai da sala (queda, troca de sessão): o carro fica onde está. */
  parkCar(sessionId, s) {
    if (!s.car) return;
    const c = this.state.cars.get(String(s.car));
    if (c && c.driver === sessionId) {
      Object.assign(c, { driver: "", sp: 0, st: 0, hb: false, sl: 0, vx: 0, vz: 0, w: 0 });
      this.persistVehicle(s.car);
    }
    s.car = 0;
    s.veh = null;
    s.drive = IDLE_DRIVE;
  }

  /** Entrada de direção do motorista (acelerador, freio/ré, volante, freio de mão). */
  onDrive(client, msg) {
    if (!this.countMessage(client)) return;
    const s = this.sim.get(client.sessionId);
    const d = sanitizeDrive(msg);
    if (!s || !s.car || !d) return;
    // mm3d-22: com o passo do cliente (k), vale no mesmo passo aqui (meuMundoDriveSync.js).
    const k = msg && typeof msg.k === "number" ? Math.floor(msg.k) : -1;
    // mm3d-27: época do cliente (recomeça o passo ao voltar do segundo plano).
    const e = msg && typeof msg.e === "number" ? Math.floor(msg.e) : undefined;
    s.driveAt = Date.now();
    // Aba escondida (mm3d-27): o celular avisa e para de simular — freia já.
    if (msg && msg.z === 1 && s.veh && e !== undefined) {
      s.veh.de = e;
      expireDrive(s.veh, Infinity);
      return;
    }
    if (k >= 0 && s.veh) queueDrive(s.veh, d, k, e);
    else s.drive = d;
  }

  /**
   * Ajuste de dirigibilidade do painel do administrador (a sala do bairro só
   * aceita administradores). Vale para o carro DESTA sessão; fora da faixa é
   * fixado na borda. O cliente usa os mesmos números na previsão.
   */
  onTune(client, msg) {
    if (!this.countMessage(client)) return;
    const s = this.sim.get(client.sessionId);
    if (!s) return;
    const tu = msg && msg.reset ? null : sanitizeTuning(msg);
    s.tune = tu && Object.keys(tu).length ? tu : null;
    client.send("tuned", s.tune || {});
  }

  /** Pulo a pé (02/12): avisa os outros da sala; montado não pula e um pulo por vez. */
  onJump(client) {
    if (!this.countMessage(client)) return;
    const s = this.sim.get(client.sessionId);
    const p = this.state.players.get(client.sessionId);
    if (!s || !p || p.car) return;
    const now = Date.now();
    if (now - (s.jumpAt || 0) < JUMP_MIN_MS) return;
    s.jumpAt = now;
    this.broadcast("jump", { i: client.sessionId }, { except: client });
  }

  /** O carro é só do titular da casa; bike, skate e patins, de quem chegar. */
  mayUse(s, p, c, kind) {
    return !(RIDE_KINDS[kind].ownerOnly && (s.visitor || !p.house || p.house !== c.lot));
  }

  /** Para onde "Recuperar" leva o veículo: a vaga da casa dele. */
  homeSpot(kind, c) {
    return spotFor(kind, c.lot);
  }

  onCar(client, msg) {
    if (!this.countMessage(client)) return;
    const s = this.sim.get(client.sessionId);
    const p = this.state.players.get(client.sessionId);
    if (!s || !p || !msg) return;
    const deny = (reason) => client.send("car_denied", { reason });
    if (msg.a === "enter") {
      if (s.car) return;
      // "Usar" (mm3d-14): o id diz qual; sem id, o carro da própria casa.
      const id = Number(msg.id) || p.house;
      const c = id ? this.state.cars.get(String(id)) : null;
      if (!c) return deny("no_car");
      const kind = RIDE_KINDS[c.kind] ? c.kind : "car";
      if (!this.mayUse(s, p, c, kind)) return deny("not_owner");
      if (c.driver) return deny("busy");
      if (Math.hypot(c.x - s.body.x, c.z - s.body.z) > RIDE_KINDS[kind].enter) return deny("far");
      this.mount(client.sessionId, s, p, id, c);
      client.send("moved", { x: c.x, z: c.z, facing: c.facing, car: id });
      return;
    }
    if (msg.a === "recover") {
      // Carro preso (encaixado entre obstáculos): volta para a vaga da casa,
      // só parado, com espera entre um uso e outro e só se a vaga estiver livre.
      if (!s.car || !s.veh) return;
      const c = this.state.cars.get(String(s.car));
      if (!c) return;
      const now = Date.now();
      if (now - s.lastRecoverAt < CAR.RECOVER_COOLDOWN_MS) return deny("cooldown");
      if (Math.hypot(s.veh.vx, s.veh.vz) > CAR.RECOVER_MAX_SPEED) return deny("moving");
      const kind = RIDE_KINDS[c.kind] ? c.kind : "car";
      const spot = this.homeSpot(kind, c, client.sessionId);
      if (!spot || !carFits(spot.x, spot.z, spot.facing, this.obstacles.concat(this.carBoxes(client.sessionId)), kind)) return deny("spot_busy");
      s.lastRecoverAt = now;
      s.veh = createVehicle(spot.x, spot.z, spot.facing);
      Object.assign(s.body, { x: spot.x, z: spot.z, vx: 0, vz: 0, facing: spot.facing });
      Object.assign(c, { x: spot.x, z: spot.z, facing: spot.facing, sp: 0, st: 0, hb: false, sl: 0, vx: 0, vz: 0, w: 0 });
      Object.assign(p, { x: spot.x, z: spot.z, facing: spot.facing });
      client.send("moved", { x: spot.x, z: spot.z, facing: spot.facing, car: s.car });
      return;
    }
    if (msg.a === "exit") {
      if (!s.car) return;
      const c = this.state.cars.get(String(s.car));
      if (!c) return;
      // Só desce com o carro parado (ou quase) — onde o CELULAR o viu parar:
      // a sala termina as mudanças de volante que já chegaram (mm3d-24).
      if (s.veh) {
        const kind = RIDE_KINDS[c.kind] ? c.kind : "car";
        const boxes = this.obstacles.concat(this.carBoxes(client.sessionId));
        const st = settleDriven(s.veh, s.drive, boxes, this.limit, paramsFor(kind, s.tune));
        if (Math.hypot(st.vx, st.vz) > CAR.EXIT_MAX_SPEED) return deny("moving");
        Object.assign(s.body, { x: st.x, z: st.z, facing: st.yaw });
      }
      // O carro para onde está; a pessoa desce num ponto LIVRE ao lado.
      Object.assign(c, { x: s.body.x, z: s.body.z, facing: s.body.facing });
      const blockers = this.obstacles.concat(this.carBoxes(client.sessionId), [carBox(c)]);
      const spot = exitSpots(c, MOTION.RADIUS).find((e) => isSafeSpot(e.x, e.z, resolveCircle, MOTION.RADIUS, blockers));
      if (!spot) return deny("blocked");
      Object.assign(c, { driver: "", sp: 0, st: 0, hb: false, sl: 0, vx: 0, vz: 0, w: 0 });
      this.persistVehicle(s.car);
      s.car = 0;
      s.veh = null;
      s.drive = IDLE_DRIVE;
      Object.assign(s.body, { x: spot.x, z: spot.z, vx: 0, vz: 0, facing: spot.facing });
      s.intent = { x: 0, z: 0, run: false };
      Object.assign(p, { car: 0, x: spot.x, z: spot.z, facing: spot.facing, move: 0 });
      client.send("moved", { x: spot.x, z: spot.z, facing: spot.facing, car: 0 });
    }
  }

  onDispose() {
    if (roomsByNeighborhood.get(this.neighborhoodId) === this) roomsByNeighborhood.delete(this.neighborhoodId);
    for (const [sid, s] of this.sim) {
      notePlace(this, sid, s);
      presence.release(s.userId, this, sid);
    }
    log.info("room.dispose", { roomId: this.roomId });
  }

  /** Limite de frequência por cliente (balde de fichas). */
  countMessage(client) {
    return takeToken(client, this.sim.get(client.sessionId));
  }

  onIntent(client, msg) {
    if (!this.countMessage(client)) return;
    const s = this.sim.get(client.sessionId);
    const intent = sanitizeIntent(msg);
    if (s && intent) {
      s.intent = intent;
      s.intentAt = Date.now();
    }
  }

  /**
   * Nível confirmado no banco → sala. Só revisão MAIOR que a atual vale (dois
   * pedidos cruzados: vence o último confirmado). Troca as caixas daquela casa
   * e tira de dentro dela quem a casa nova passou a ocupar — só esses, para a
   * frente do lote — avisando o cliente para não ficar preso na parede.
   */
  applyHouseLevel(lotNumber, level, rev) {
    const key = String(lotNumber);
    const cur = this.state.houses.get(key);
    if (cur && rev <= cur.rev) return false;
    const lvl = levelDef(level).level;
    if (cur) {
      cur.level = lvl;
      cur.rev = rev;
    } else {
      this.state.houses.set(key, new HouseLevel({ level: lvl, rev }));
    }
    this.obstacles = this.obstacles.filter((b) => b.lot !== lotNumber).concat(houseBoxes(lotNumber, lvl));
    let moved = 0;
    for (const [sid, s] of this.sim) {
      // Quem está dirigindo está na rua (a casa nova não chega lá).
      if (s.car) continue;
      if (isSafeSpot(s.body.x, s.body.z, resolveCircle, MOTION.RADIUS, this.obstacles)) continue;
      const home = frontOfHouse(lotNumber);
      Object.assign(s.body, { x: home.x, z: home.z, vx: 0, vz: 0, facing: home.rotationY });
      step(s.body, { x: 0, z: 0, run: false }, 0, this.obstacles, LIMIT);
      s.intent = { x: 0, z: 0, run: false };
      const p = this.state.players.get(sid);
      if (p) {
        p.x = s.body.x;
        p.z = s.body.z;
        p.facing = s.body.facing;
        p.move = 0;
      }
      const c = this.clients.find((cl) => cl.sessionId === sid);
      if (c) c.send("moved", { x: s.body.x, z: s.body.z, facing: s.body.facing });
      moved += 1;
    }
    log.info("house_level", { roomId: this.roomId, lot: lotNumber, level: lvl, rev, moved });
    return true;
  }

  tick(dtMs) {
    const dt = Math.min(dtMs / 1000, 0.25);
    const hasCars = this.state.cars.size > 0;
    const now = Date.now();
    for (const [sid, s] of this.sim) {
      const boxes = hasCars ? this.obstacles.concat(this.carBoxes(sid)) : this.obstacles;
      const p = this.state.players.get(sid);
      expireIntent(s, now);
      if (s.car && s.veh) {
        // Dirigindo: a física do carro (passo fixo com acumulador).
        const v = s.veh;
        // mm3d-27: motorista sem notícia (aba escondida) — freia em vez de seguir acelerando.
        if (expireDrive(v, now - (s.driveAt || now))) s.drive = IDLE_DRIVE;
        const c = this.state.cars.get(String(s.car));
        const kind = c && RIDE_KINDS[c.kind] ? c.kind : "car";
        advanceDriven(v, s.drive, dt, boxes, this.limit, paramsFor(kind, s.tune));
        Object.assign(s.body, { x: v.x, z: v.z, vx: v.vx, vz: v.vz, facing: v.yaw });
        if (c) Object.assign(c, { x: v.x, z: v.z, facing: v.yaw, sp: v.u, st: v.steer, hb: v.hb > 0.3, sl: v.slip, vx: v.vx, vz: v.vz, w: v.w });
        if (p) Object.assign(p, { x: v.x, z: v.z, facing: v.yaw, move: RIDE_KINDS[kind].move });
        continue;
      }
      const st = s.stam || (s.stam = freshStamina());
      const move = step(s.body, staminaIntent(st, s.intent, dt), dt, boxes, this.limit, paceProfile(s.pace, bodyStride(p?.body, p?.h / 100)));
      if (!p) continue;
      p.x = s.body.x;
      p.z = s.body.z;
      p.facing = s.body.facing;
      p.move = move;
      p.st = Math.round((20 * st.left) / st.maxS) * 5;
      p.wd = st.winded;
    }
    if (this.testBots) this.testBots.tick(dt);
    this.tickMobs(now, dt);
    this.tickVisits(now);
  }

  /** Pontos de visita desta sala (o centro troca pelos dele). */
  visitPoints() {
    return this.nbClan === "vampiro" ? NO_VISIT_POINTS : BAIRRO_VISIT_POINTS;
  }

  /**
   * Lore v2 F4: a cada VISIT_EVERY_MS, em que ponto nomeado cada pessoa está.
   * Só conta e decide aqui; a gravação sai do laço (recordVisit).
   */
  tickVisits(now) {
    if (now - (this.visitCheckAt || 0) < VISIT_EVERY_MS) return;
    this.visitCheckAt = now;
    const points = this.visitPoints();
    for (const [sid, s] of this.sim) {
      if (!s.userId || s.jailed) continue;
      const place = visitDue(s, pickVisit(points, s.body.x, s.body.z), now);
      if (place) recordVisit(this, sid, s.userId, place);
    }
  }

  // ── Invasões (mm3d-48b/57b) ───────────────────────────────────────────────
  // Lista inteira a cada 0,5 s enquanto houver monstro (são no máximo 2) e na
  // hora em que muda; o cliente desenha e interpola. Quem o monstro alcança
  // recebe "mcatch" e a luta abre sozinha no aparelho.
  tickMobs(now, dt) {
    const players = [];
    // 21/11: `busy` = menu/minijogo/tela por cima (o aparelho avisa), sentado ou deitado — o monstro não vê
    for (const [sid, s] of this.sim) if (!s.car && !s.jailed) players.push({ sid, x: s.body.x, z: s.body.z, lv: s.adv || 0, soul: s.soul || null, clan: s.clan || null, busy: !!(s.mobBusy || s.seat || s.bed) });
    this.tickGods(now, players, dt);
    const { changed, caught, chased } = this.mobDirector.tick(now, players, dt);
    for (const c of caught) {
      const client = this.clients.find((k) => k.sessionId === c.sid);
      if (client) client.send("mcatch", { id: c.id, kind: c.kind, ...(c.psycho ? { psycho: true } : {}) });
    }
    // 21/11: "te viu e está vindo" (o aparelho avisa; alcançou = "mcatch")
    for (const c of chased) {
      const client = this.clients.find((k) => k.sessionId === c.sid);
      if (client) client.send("mchase", { id: c.id, kind: c.kind });
    }
    if (changed || (this.mobDirector.mobs.size && now - this.mobSentAt >= 500)) {
      this.mobSentAt = now;
      this.broadcast("mobs", { l: this.mobDirector.list() });
    }
  }

  // ── N4: o deus solto ─────────────────────────────────────────────────────
  // Lista a cada 0,5 s enquanto houver deus na sala; quem ele alcança recebe
  // "gcatch" e a luta (origem "god") abre no aparelho.
  tickGods(now, players, dt) {
    const { changed, caught } = this.mobDirector.tickGods(now, players, dt);
    for (const c of caught) {
      const client = this.clients.find((k) => k.sessionId === c.sid);
      if (client) client.send("gcatch", { god: c.god });
    }
    if (changed || (this.mobDirector.gods.size && now - this.godSentAt >= 500)) {
      this.godSentAt = now;
      this.broadcast("gods", { l: this.mobDirector.listGods() });
    }
  }

  /** Deuses soltos mudaram (GodService): a sala troca a lista e avisa já. */
  applyGods(hunts) {
    this.mobDirector.setGods(hunts, this.nbClan || null);
    this.godSentAt = Date.now();
    this.broadcast("gods", { l: this.mobDirector.listGods() });
  }

  /** Luta do deus: só a desistência/ocupado (`r` 0, `b` 1) vem do aparelho; a vitória é do servidor. */
  onGodFight(client, msg) {
    const s = this.sim.get(client.sessionId);
    if (!s || !msg || typeof msg !== "object" || typeof msg.g !== "string") return;
    const now = Date.now();
    if (now - (s.godAt || 0) < 3000) return;
    s.godAt = now;
    if (msg.r !== 1) this.mobDirector.releaseGod(msg.g, client.sessionId, now, msg.b === 1);
  }

  /** N4: a luta conferida contra o deus acabou (vitória = ele sai desta sala na hora; o resto vem do GodService). */
  godVerdict(userId, god, win) {
    const sid = this.sidOf(userId);
    if (!sid) return false;
    const now = Date.now();
    if (!win) return this.mobDirector.releaseGod(god, sid, now, false);
    this.mobDirector.removeGod(god);
    this.godSentAt = now;
    this.broadcast("gods", { l: this.mobDirector.listGods() });
    return true;
  }

  /**
   * Luta do monstro: `s` 1 = começou pelo "Lutar" (ele para e espera);
   * fim = `r` 1 venceu (sai da cidade para todos) ou 0 perdeu/ocupado (`b` 1).
   */
  onMobFight(client, msg) {
    const s = this.sim.get(client.sessionId);
    if (!s || !msg || typeof msg !== "object") return;
    const now = Date.now();
    // 21/11: `q` 1/0 = o aparelho ficou ocupado/livre (menu, minijogo, tela por cima): ocupado não é perseguido
    if (msg.q === 0 || msg.q === 1) {
      s.mobBusy = msg.q === 1;
      return;
    }
    if (msg.s === 1) {
      this.mobDirector.engage(Number(msg.id), client.sessionId, s.body.x, s.body.z, now);
      return;
    }
    if (now - (s.mobAt || 0) < 3000) return;
    s.mobAt = now;
    // mm3d-59: a VITÓRIA não vem mais do aparelho — quem decide é o servidor,
    // re-simulando a luta (MeuMundoAdventureService.fightFinish → mobVerdict).
    // Aqui só a desistência/ocupado (r 0) solta o monstro; o "venci" (r 1) só marca o
    // fim — sem veredito em MOBS.VERDICT_MS o monstro solta a pessoa (24/11).
    if (msg.r !== 1) this.mobDirector.release(Number(msg.id), client.sessionId, now, msg.b === 1);
    else this.mobDirector.ended(Number(msg.id), client.sessionId, now);
  }

  /** mm3d-60o: nível de aventura de quem está na sala (o monstro nasce em volta dele). */
  loadAdv(sid, userId) {
    const AdvStore = require("../storages/MeuMundoAdventureStorage");
    const { levelOf } = require("../utils/meuMundoAdventure");
    AdvStore.getAdventure(pool, userId)
      .then((a) => {
        const s = this.sim.get(sid);
        if (s) s.adv = levelOf(Number(a.xp)).level;
      })
      .catch(() => {});
    // N4: o povo da conta (o deus solto caça a raça oposta à dele)
    MeuMundoStorage.getClan(pool, userId)
      .then((k) => {
        const s = this.sim.get(sid);
        if (s) s.clan = (k && k.clan) || null;
      })
      .catch(() => {});
  }

  /** Sessão (nesta sala) do usuário, ou null. */
  sidOf(userId) {
    for (const [sid, s] of this.sim) if (s.userId === userId) return sid;
    return null;
  }

  /** mm3d-59: a luta que o servidor conferiu acabou (vitória tira o monstro da cidade). */
  mobVerdict(userId, mobId, win) {
    const sid = this.sidOf(userId);
    if (!sid) return false;
    const s = this.sim.get(sid);
    const now = Date.now();
    // a luta pode ter subido o nível de aventura
    this.loadAdv(sid, userId);
    if (!win) return this.mobDirector.release(Number(mobId), sid, now, false);
    const m = this.mobDirector.claim(Number(mobId), s.body.x, s.body.z, sid);
    if (!m) return false;
    const p = this.state.players.get(sid);
    this.broadcast("mobwin", { id: m.id, kind: m.kind, name: p ? p.name : "" });
    this.mobSentAt = now;
    this.broadcast("mobs", { l: this.mobDirector.list() });
    log.info("mob_win", { roomId: this.roomId, kind: m.kind });
    return true;
  }
}

// ═══ SALA DA CASA (mm3d-09) ═══════════════════════════════════════════════
class CasaRoom extends Room {
  async onCreate(options) {
    this.houseId = String(options.houseId || "");
    const house = await MeuMundoStorage.getHouse(pool, this.houseId);
    // O interior é o do nível CONFIRMADO no banco; trocar o nível com alguém
    // dentro é recusado (MeuMundoService.setHouseLevel), então o layout desta
    // sala vale até ela esvaziar.
    this.level = house ? levelDef(house.level).level : 1;
    this.def = interiorFor(this.level);
    this.maxClients = 4; // titular + um convidado, com folga para troca de sessão
    this.patchRate = PATCH_MS;
    this.seatReservationTimeout = 20;
    this.setState(new HouseState());
    this.state.level = this.level;
    this.sim = new Map();
    this.nbId = house ? house.id_neighborhood : "";
    roomsByHouse.set(this.houseId, this);
    // Bike, skate e patins guardados aqui dentro (mig 299). Posição que não
    // vale neste layout (o nível mudou depois) vai para a entrada.
    if (this.def) for (const v of await MeuMundoVehicleStorage.listInHouse(pool, this.houseId)) this.addRide(v.id, v);
    this.onMessage("in", (client, msg) => this.onIntent(client, msg));
    // S10: o cliente novo avisa que entende o Global em lista ("chats", 1 por rodada de 100 ms).
    this.onMessage("chatv", (client) => chatGate.noteClient(client, { chatBatch: 1 }));
    this.onMessage("sit", (client, msg) => this.onSit(client, msg));
    this.onMessage("stand", (client) => this.onStand(client));
    this.onMessage("bed", (client, msg) => this.onBed(client, msg));
    this.onMessage("ride", (client, msg) => this.onRide(client, msg));
    this.onMessage("fridge", (client, msg) => this.onFridge(client, msg));
    this.onMessage("*", (client) => this.countMessage(client));
    this.setSimulationInterval((dt) => this.tick(dt), SIM_MS);
    this.clock.setInterval(() => refreshRoomLife(this), LIFE_REFRESH_MS);
    log.info("house_room.create", { roomId: this.roomId, level: this.level });
  }

  async onJoin(client, options) {
    const userId = options.userId;
    const ok = options.houseId === this.houseId && userId && (await AuthStorage.isAdmin(pool, userId));
    const house = ok ? await MeuMundoStorage.getHouse(pool, this.houseId) : null;
    if (!house || !this.def) throw new ServerError(CLOSE.FORBIDDEN, "acesso negado à casa");
    // O nível mudou entre a reserva e a entrada (a sala estava vazia): esta
    // sala tem o layout antigo — o cliente pede de novo.
    if (levelDef(house.level).level !== this.level) throw new ServerError(CLOSE.MOVED, "o nível da casa mudou");
    const isOwner = house.owner_id === userId;
    let isGuest = false;
    if (!isOwner) {
      const visit = await MeuMundoVisitStorage.activeAsGuest(pool, userId);
      isGuest = !!visit && visit.id_house === this.houseId && visit.id_host === house.owner_id;
    }
    if (!isOwner && !isGuest) {
      log.warn("house_join.denied", { roomId: this.roomId });
      throw new ServerError(CLOSE.FORBIDDEN, "esta casa precisa de convite");
    }
    // Titular + UM convidado (pessoas, não conexões).
    for (const s of this.sim.values()) {
      if (s.userId === userId) continue;
      if (isGuest && !s.host) throw new ServerError(CLOSE.FORBIDDEN, "a casa já tem um convidado");
    }
    for (const [sid, s] of this.sim) {
      if (s.userId !== userId) continue;
      const old = this.clients.find((c) => c.sessionId === sid);
      this.sim.delete(sid);
      this.state.players.delete(sid);
      if (old) {
        old.send("replaced", {});
        old.leave(CLOSE.REPLACED);
      }
    }
    const e = this.def.entry;
    const body = MeuMundoStorage.BODIES.includes(options.body) ? options.body : "sergio";
    const look = "";
    // Voltando ao jogo (mig 463): onde estava aqui dentro, se ainda for um lugar livre deste nível.
    const at = options.at;
    const back =
      at && Number(at.layout) === this.level && Number.isInteger(at.floor) && isFreeSpot(this.def, at.floor, Number(at.x), Number(at.z)) ? at : null;
    const b = back
      ? { x: Number(back.x), z: Number(back.z), vx: 0, vz: 0, facing: Number(back.facing) || 0, floor: back.floor, y: 0 }
      : { x: e.x, z: e.z, vx: 0, vz: 0, facing: e.facing, floor: e.floor, y: 0 };
    stepInterior(b, { x: 0, z: 0, run: false }, 0, this.def);
    this.sim.set(client.sessionId, {
      userId,
      host: isOwner,
      body: b,
      seat: null,
      bed: null,
      restKind: null,
      bedPending: false,
      ride: 0,
      pace: 1,
      intent: { x: 0, z: 0, run: false },
      ...freshBucket(),
    });
    this.state.players.set(
      client.sessionId,
      new HousePlayer({
        name: String(options.name || "morador").slice(0, 24),
        body,
        look,
        host: isOwner,
        x: b.x,
        z: b.z,
        y: b.y,
        floor: b.floor,
        facing: b.facing,
        move: 0,
        seat: "",
        bed: "",
        pace: 1,
        ride: 0,
      })
    );
    // Entrou montado (mm3d-15): o veículo já foi guardado aqui (addRide).
    const ride = Number(options.ride);
    const r = ride ? this.state.rides.get(String(ride)) : null;
    if (r && !r.rider) {
      Object.assign(r, { x: b.x, z: b.z, y: b.y, floor: b.floor, facing: b.facing });
      this.mountRide(client.sessionId, this.sim.get(client.sessionId), ride, r);
    }
    presence.claim(userId, this, client.sessionId, "house", this.houseId);
    presence.setPlacement(userId, { scene: "house", houseId: this.houseId, nbId: house.id_neighborhood, lot: house.lot_number });
    notePlace(this, client.sessionId, this.sim.get(client.sessionId));
    client.send("welcome", { x: b.x, z: b.z, facing: b.facing, floor: b.floor, host: isOwner });
    // lore v2 F4: entrou na PRÓPRIA casa (visit:casa)
    if (isOwner) recordVisit(this, client.sessionId, userId, "casa");
    // Quem saiu do jogo deitado/dormindo numa cama desta casa volta para ela
    // quando a vida chegar (applyLife).
    refreshLife(userId);
    log.info("house_join", { roomId: this.roomId, online: this.state.players.size, host: isOwner });
  }

  placeOf(s) {
    return { scene: "house", houseId: this.houseId, x: s.body.x, z: s.body.z, facing: s.body.facing, floor: s.body.floor || 0, layout: this.level };
  }

  onLeave(client) {
    const s = this.sim.get(client.sessionId);
    if (s) {
      notePlace(this, client.sessionId, s);
      presence.release(s.userId, this, client.sessionId);
    }
    if (s && s.ride) this.dismount(client.sessionId, s, true);
    // Sair (ou cair) libera o assento: ele é só o campo `seat` do jogador.
    this.sim.delete(client.sessionId);
    this.state.players.delete(client.sessionId);
  }

  dropSession(sessionId) {
    const s = this.sim.get(sessionId);
    if (s && s.ride) this.dismount(sessionId, s, true);
    this.sim.delete(sessionId);
    this.state.players.delete(sessionId);
  }

  // ── Veículos guardados em casa (mm3d-15) ────────────────────────────────
  /** Põe um veículo aqui dentro (do banco, ou chegando da rua). */
  addRide(id, at) {
    const kind = kindOfId(id);
    if (!kind || kind === "car") return;
    const ok = at && at.floor < this.def.floors.length && isFreeSpot(this.def, at.floor, at.x, at.z, INTERIOR_RIDE_RADIUS);
    const e = this.def.entry;
    const p = ok ? at : { x: e.x, z: e.z, floor: e.floor, facing: e.facing };
    const key = String(id);
    const cur = this.state.rides.get(key);
    const fields = { kind, x: p.x, z: p.z, y: this.def.floors[p.floor].y, floor: p.floor, facing: p.facing, sp: 0 };
    if (cur) Object.assign(cur, fields);
    else this.state.rides.set(key, new HouseRide({ ...fields, rider: "" }));
  }

  mountRide(sid, s, id, r) {
    r.rider = sid;
    s.ride = id;
    s.intent = { x: 0, z: 0, run: false };
    Object.assign(s.body, { x: r.x, z: r.z, vx: 0, vz: 0, facing: r.facing, floor: r.floor });
    stepInterior(s.body, { x: 0, z: 0, run: false }, 0, this.def);
    const p = this.state.players.get(sid);
    if (p) Object.assign(p, { ride: id, x: s.body.x, z: s.body.z, y: s.body.y, floor: s.body.floor, facing: s.body.facing, move: RIDE_KINDS[r.kind].move });
  }

  /** Desce: o veículo fica onde está (gravado). `force` = saída da sala (até na escada). */
  dismount(sid, s, force = false) {
    const r = this.state.rides.get(String(s.ride));
    const id = s.ride;
    s.ride = 0;
    const p = this.state.players.get(sid);
    if (p) Object.assign(p, { ride: 0, move: 0 });
    if (!r) return;
    // Na escada não fica parado: vai para o andar do degrau mais perto.
    const floorY = this.def.floors[s.body.floor].y;
    const onStairs = Math.abs(s.body.y - floorY) > 0.05;
    Object.assign(r, { rider: "", sp: 0, x: s.body.x, z: s.body.z, y: floorY, floor: s.body.floor, facing: s.body.facing });
    if (onStairs || force) this.addRide(id, r);
    trackWrite(MeuMundoVehicleStorage.save(pool, this.nbId, id, {
      x: r.x,
      z: r.z,
      facing: r.facing,
      houseId: this.houseId,
      floor: r.floor,
      layout: LAYOUT_VERSION,
    })).catch((err) => log.error("vehicle.persist_fail", { message: err.message }));
  }

  /** Sair pela porta montado: o veículo sai da casa com a pessoa. Devolve o id (0 = a pé). */
  takeRideOut(userId) {
    for (const [sid, s] of this.sim) {
      if (s.userId !== userId || !s.ride) continue;
      const id = s.ride;
      this.state.rides.delete(String(id));
      s.ride = 0;
      const p = this.state.players.get(sid);
      if (p) Object.assign(p, { ride: 0, move: 0 });
      return id;
    }
    return 0;
  }

  /** "Usar" e "Descer" dentro de casa: `{ a: "on", id }` | `{ a: "off" }`. */
  onRide(client, msg) {
    if (!this.countMessage(client)) return;
    const sid = client.sessionId;
    const s = this.sim.get(sid);
    if (!s || !msg) return;
    const deny = (reason) => client.send("ride", { ok: false, reason });
    if (msg.a === "off") {
      if (!s.ride) return deny("not_riding");
      // Na escada não se desce (o veículo ficaria flutuando entre andares).
      if (Math.abs(s.body.y - this.def.floors[s.body.floor].y) > 0.05) return deny("stairs");
      const id = s.ride;
      this.dismount(sid, s);
      return client.send("ride", { ok: true, id: 0, was: id });
    }
    if (msg.a !== "on") return;
    if (s.ride) return deny("riding");
    if (s.seat || s.bed || s.bedPending) return deny("busy");
    const id = Number(msg.id);
    const r = this.state.rides.get(String(id));
    if (!r) return deny("no_ride");
    if (r.rider) return deny("busy");
    if (r.floor !== s.body.floor || Math.hypot(r.x - s.body.x, r.z - s.body.z) > RIDE_REACH) return deny("far");
    this.mountRide(sid, s, id, r);
    client.send("ride", { ok: true, id, x: s.body.x, z: s.body.z, floor: s.body.floor, facing: s.body.facing });
  }

  onDispose() {
    if (roomsByHouse.get(this.houseId) === this) roomsByHouse.delete(this.houseId);
    for (const [sid, s] of this.sim) presence.release(s.userId, this, sid);
    log.info("house_room.dispose", { roomId: this.roomId });
  }

  countMessage(client) {
    return takeToken(client, this.sim.get(client.sessionId));
  }

  /** Posição confirmada (validação da saída). */
  positionOf(userId) {
    for (const s of this.sim.values()) if (s.userId === userId) return { x: s.body.x, z: s.body.z, floor: s.body.floor, ride: s.ride };
    return null;
  }

  /** Pessoas dentro (troca de nível bloqueada enquanto houver alguém). */
  occupants() {
    return new Set([...this.sim.values()].map((s) => s.userId)).size;
  }

  onIntent(client, msg) {
    if (!this.countMessage(client)) return;
    const s = this.sim.get(client.sessionId);
    const intent = sanitizeIntent(msg);
    if (s && intent) {
      s.intent = intent;
      s.intentAt = Date.now();
    }
  }

  /**
   * Sentar: o assento existe neste layout, está no mesmo andar, perto, e
   * ninguém o ocupa. Duas pessoas pedindo o mesmo assento: a primeira
   * mensagem processada ganha (o laço de mensagens é único) e a outra recebe
   * a recusa.
   */
  onSit(client, msg) {
    if (!this.countMessage(client)) return;
    const s = this.sim.get(client.sessionId);
    const id = msg && typeof msg.seat === "string" ? msg.seat : "";
    const seat = this.def.seats.find((x) => x.id === id);
    const deny = (reason) => client.send("seat", { ok: false, seat: id, reason });
    if (!s || !seat) return deny("seat");
    if (s.ride) return deny("riding");
    if (s.seat) return deny("seated");
    if (s.bed || s.bedPending) return deny("in_bed");
    if (seat.floor !== s.body.floor || Math.hypot(seat.x - s.body.x, seat.z - s.body.z) > SEAT_REACH) return deny("far");
    for (const o of this.sim.values()) if (o.seat === seat.id) return deny("taken");
    s.seat = seat.id;
    s.intent = { x: 0, z: 0, run: false };
    Object.assign(s.body, { x: seat.x, z: seat.z, vx: 0, vz: 0, facing: seat.facing });
    const p = this.state.players.get(client.sessionId);
    if (p) {
      p.seat = seat.id;
      p.x = seat.x;
      p.z = seat.z;
      p.facing = seat.facing;
      p.move = 3;
    }
    client.send("seat", { ok: true, seat: seat.id });
  }

  onStand(client) {
    if (!this.countMessage(client)) return;
    const s = this.sim.get(client.sessionId);
    if (!s) return;
    if (s.bed) {
      if (s.bedPending) return;
      this.leaveBed(client.sessionId, s);
      MeuMundoLifeService.getUp(s.userId).catch((err) => log.warn("life.getup_fail", { message: err.message }));
      return;
    }
    if (!s.seat) return;
    this.standUp(client.sessionId, s);
  }

  /**
   * Deitar ou dormir (mm3d-13): `{ bed, a: "lie" | "sleep", hours }`. Fora
   * da cama: a cama existe neste layout, está no mesmo andar, perto e livre.
   * Já deitado: troca deitado ↔ dormindo na mesma cama. A cama é RESERVADA
   * antes de gravar a vida (duas pessoas pedindo a mesma: a primeira mensagem
   * ganha); se a vida recusar (estimulante, internado…), quem acabou de
   * deitar levanta e quem já estava deitado continua.
   */
  async onBed(client, msg) {
    if (!this.countMessage(client)) return;
    const sid = client.sessionId;
    const s = this.sim.get(sid);
    const kind = msg && msg.a === "sleep" ? "sleeping" : "lying";
    const want = s && s.bed ? s.bed : msg && typeof msg.bed === "string" ? msg.bed : "";
    const bed = this.def.beds.find((x) => x.id === want);
    const deny = (reason) => client.send("bed", { ok: false, bed: want, reason });
    if (!s || !bed) return deny("bed");
    if (s.ride) return deny("riding");
    if (s.bedPending) return deny("busy");
    if (s.seat) return deny("seated");
    const wasIn = !!s.bed;
    if (!wasIn) {
      if (bed.floor !== s.body.floor || Math.hypot(bed.x - s.body.x, bed.z - s.body.z) > BED_REACH) return deny("far");
      for (const o of this.sim.values()) if (o.bed === bed.id) return deny("taken");
      this.putInBed(sid, s, bed, "lying");
    }
    const hours = kind === "sleeping" ? Number(msg && msg.hours) || 8 : null;
    s.bedPending = true;
    let out;
    try {
      out = await MeuMundoLifeService.rest(s.userId, kind, hours, { houseId: this.houseId, bedId: bed.id });
    } catch (err) {
      log.error("life.rest_fail", { message: err.message });
      out = { error: "falha", code: "error" };
    }
    s.bedPending = false;
    if (!this.sim.has(sid)) return;
    if (out && out.error) {
      if (!wasIn && s.bed === bed.id) this.leaveBed(sid, s);
      return deny(out.code || "life");
    }
    if (s.bed === bed.id) this.putInBed(sid, s, bed, kind);
    client.send("bed", { ok: true, bed: bed.id, a: kind === "sleeping" ? "sleep" : "lie" });
  }

  /**
   * Geladeira (mm3d-28). `{ a: "open", fridge }`: confere que é o titular, no
   * mesmo andar e perto do ponto em frente à porta, e devolve o estoque, a vida
   * e o catálogo. `{ a: "eat", fridge, item, key }`: confere de novo e come UMA
   * unidade (MeuMundoLifeService.eatFromFridge — idempotente pela chave).
   * A interface é só de quem abriu: nada disso entra no estado da sala.
   */
  async onFridge(client, msg) {
    if (!this.countMessage(client)) return;
    const sid = client.sessionId;
    const s = this.sim.get(sid);
    const a = msg && (msg.a === "open" || msg.a === "eat") ? msg.a : "";
    const want = msg && typeof msg.fridge === "string" ? msg.fridge : "";
    const key = msg && typeof msg.key === "string" ? msg.key.slice(0, 64) : "";
    const fr = (this.def.fridges || []).find((f) => f.id === want);
    const deny = (reason) => client.send("fridge", { ok: false, a, fridge: want, key, reason });
    if (!s || !fr || !a) return deny("fridge");
    if (!s.host) return deny("not_owner");
    if (s.ride) return deny("riding");
    if (s.seat || s.bed || s.bedPending || s.fridgePending) return deny("busy");
    if (fr.floor !== s.body.floor || Math.hypot(fr.x - s.body.x, fr.z - s.body.z) > FRIDGE_REACH) return deny("far");
    s.fridgePending = true;
    let out;
    try {
      out = a === "open" ? await MeuMundoLifeService.peek(s.userId) : await MeuMundoLifeService.eatFromFridge(s.userId, msg.item, key);
    } catch (err) {
      log.error("life.fridge_fail", { message: err.message });
      out = { error: "falha", code: "error" };
    }
    s.fridgePending = false;
    if (!this.sim.has(sid)) return;
    if (!out || out.error) return deny((out && out.code) || "life");
    client.send("fridge", {
      ok: true,
      a,
      fridge: fr.id,
      key,
      stock: out.fridge || {},
      character: out.character,
      wallet: out.wallet,
      ate: out.ate || null,
      replay: !!out.replay,
      ...(a === "open" ? { catalog: publicCatalog() } : {}),
    });
  }

  putInBed(sid, s, bed, kind) {
    s.bed = bed.id;
    s.restKind = kind;
    s.intent = { x: 0, z: 0, run: false };
    Object.assign(s.body, { x: bed.x, z: bed.z, vx: 0, vz: 0, facing: bed.facing, floor: bed.floor });
    const p = this.state.players.get(sid);
    if (p) Object.assign(p, { bed: bed.id, x: bed.x, z: bed.z, facing: bed.facing, floor: bed.floor, move: kind === "sleeping" ? 5 : 4 });
  }

  leaveBed(sid, s) {
    const bed = this.def.beds.find((x) => x.id === s.bed);
    s.bed = null;
    s.restKind = null;
    // Uma leitura da vida que chegue antes de "levantou" ser gravado não o
    // devolve à cama.
    s.leftBedAt = Date.now();
    if (bed) {
      Object.assign(s.body, { x: bed.stand.x, z: bed.stand.z, vx: 0, vz: 0, floor: bed.floor });
      stepInterior(s.body, { x: 0, z: 0, run: false }, 0, this.def);
    }
    const p = this.state.players.get(sid);
    if (p) Object.assign(p, { bed: "", move: 0, x: s.body.x, z: s.body.z, y: s.body.y, floor: s.body.floor });
    const c = this.clients.find((cl) => cl.sessionId === sid);
    if (c) c.send("stood", { x: s.body.x, z: s.body.z, floor: s.body.floor, facing: s.body.facing });
  }

  /**
   * Vida recalculada (MeuMundoLifeService → applyLife): ritmo; volta para a
   * cama desta casa quem está deitado/dormindo nela; levanta quem a vida
   * tirou da cama (o sono acabou, internação, morte).
   */
  applyLife(sid, life) {
    const s = this.sim.get(sid);
    const p = this.state.players.get(sid);
    if (!s || !p) return;
    s.pace = life.pace;
    p.pace = life.pace;
    setStamina(s.stam || (s.stam = freshStamina()), life.stamina);
    p.sk = isUnwell(life);
    if (MeuMundoStorage.BODIES.includes(life.body)) p.body = life.body;
    if (life.height > 0) p.h = Math.round(life.height * 100);
    if (s.bedPending) return;
    const resting = life.status === "alive" && (life.activity === "lying" || life.activity === "sleeping");
    const here = resting && life.bed && life.bed.houseId === this.houseId ? this.def.beds.find((b) => b.id === life.bed.bedId) : null;
    if (s.bed && (!here || here.id !== s.bed)) return this.leaveBed(sid, s);
    if (!here) return;
    if (s.bed) {
      if (s.restKind !== life.activity) this.putInBed(sid, s, here, life.activity);
      return;
    }
    if (s.seat || Date.now() - (s.leftBedAt || 0) < 5000) return;
    for (const [osid, o] of this.sim) if (osid !== sid && o.bed === here.id) return;
    this.putInBed(sid, s, here, life.activity);
    const c = this.clients.find((cl) => cl.sessionId === sid);
    if (c) c.send("bed", { ok: true, bed: here.id, a: life.activity === "sleeping" ? "sleep" : "lie", restored: true });
  }

  standUp(sid, s) {
    const seat = this.def.seats.find((x) => x.id === s.seat);
    s.seat = null;
    if (seat) {
      // O ponto de levantar foi escolhido livre e alcançável na montagem da
      // planta; se outra pessoa estiver em cima dele, levanta mesmo assim
      // (pessoas não colidem entre si).
      Object.assign(s.body, { x: seat.stand.x, z: seat.stand.z, vx: 0, vz: 0, floor: seat.floor });
      stepInterior(s.body, { x: 0, z: 0, run: false }, 0, this.def);
    }
    const p = this.state.players.get(sid);
    if (p) {
      p.seat = "";
      p.move = 0;
      p.x = s.body.x;
      p.z = s.body.z;
      p.y = s.body.y;
      p.floor = s.body.floor;
    }
    const c = this.clients.find((cl) => cl.sessionId === sid);
    if (c) c.send("stood", { x: s.body.x, z: s.body.z, floor: s.body.floor, facing: s.body.facing });
  }

  tick(dtMs) {
    const dt = Math.min(dtMs / 1000, 0.25);
    const now = Date.now();
    for (const [sid, s] of this.sim) {
      if (s.seat || s.bed) continue;
      expireIntent(s, now);
      const st = s.stam || (s.stam = freshStamina());
      const p = this.state.players.get(sid);
      const move = stepInterior(s.body, staminaIntent(st, s.intent, dt), dt, this.def, paceSpeeds(s.pace, bodyStride(p?.body, p?.h / 100)));
      if (!p) continue;
      p.st = Math.round((20 * st.left) / st.maxS) * 5;
      p.wd = st.winded;
      p.x = s.body.x;
      p.z = s.body.z;
      p.y = s.body.y;
      p.floor = s.body.floor;
      p.facing = s.body.facing;
      p.move = move;
      // Montado (mm3d-15): mesma regra de andar (a casa é pequena); a pose é
      // a da modalidade e o veículo acompanha.
      const r = s.ride ? this.state.rides.get(String(s.ride)) : null;
      if (r) {
        p.move = RIDE_KINDS[r.kind].move;
        Object.assign(r, { x: s.body.x, z: s.body.z, y: s.body.y, floor: s.body.floor, facing: s.body.facing, sp: Math.hypot(s.body.vx, s.body.vz) });
      }
    }
  }
}

// ═══ SALA DO CENTRO (mm3d-17) ════════════════════════════════════════════
// Uma planta só (meuMundoCenter.js) e quantas salas forem precisas, cada uma
// com até 20 pessoas de QUALQUER bairro. Quem escolhe a sala é o matchmaker
// (`filterBy mapVersion` + a mais cheia com vaga primeiro): a conferência da
// vaga e a reserva acontecem no mesmo passo síncrono do Colyseus, então duas
// entradas ao mesmo tempo não pegam a mesma última vaga e a sala nunca passa
// de 20 (conectados + reservas + vagas guardadas).
//
// Quem cai sem sair (aba fechada, rede) tem a vaga GUARDADA por HOLD_MS: a
// capacidade aberta para os outros encolhe (maxClients = 20 − guardadas) e a
// volta dele entra por `reserveHeldSeat`, que devolve a vaga e reserva no
// mesmo passo. Depois do prazo a vaga se solta e os veículos dele voltam
// para o bairro de onde vieram.
//
// Veículos chegam com o dono (não existem carros do centro). Cada um ganha um
// id LOCAL da sala (deslocamento da modalidade + vaga da pessoa, 1–80): ids
// de bairros diferentes não colidem, e só o dono usa (mayUse).
const CENTER_ROOM = "centro";
const timing = { holdMs: Number(process.env.MM_CENTER_HOLD_MS) || 20000, emptyMs: Number(process.env.MM_CENTER_EMPTY_MS) || 60000 };
const centerRooms = new Map(); // roomId → CentroRoom

class CentroRoom extends BairroRoom {
  async onCreate(options) {
    this.mapVersion = Number(options.mapVersion) || CENTER_VERSION;
    this.cap = CENTER_CAPACITY;
    this.maxClients = this.cap;
    this.patchRate = PATCH_MS;
    this.seatReservationTimeout = 20;
    // Sala vazia espera emptyMs antes de fechar (reconexão, quem está chegando).
    this.autoDispose = false;
    this.setState(new State());
    this.sim = new Map();
    this.obstacles = CENTER_OBSTACLES.map((b) => ({ ...b }));
    this.limit = CENTER_LIMIT;
    this.indoors = new Set();
    this.saved = new Map();
    /** userId → { slot, x, z, facing, until } — vaga guardada de quem caiu. */
    this.holds = new Map();
    /** userId → hold devolvido por reserveHeldSeat, consumido no onJoin. */
    this.returning = new Map();
    /** id local do veículo → { nbId, id, userId } (de onde ele veio). */
    this.origin = new Map();
    this.emptyTimer = null;
    // Invasões de monstros (mm3d-48b): a sala sorteia, o portal leva à Arena das Lâminas.
    this.mobDirector = new MobDirector({
      isFree: (x, z, r) => isCenterSafe(x, z, resolveCircle, r, this.obstacles),
      collide: (x, z, r) => resolveCircle(x, z, r, this.obstacles),
      test: testBotsOn(),
    });
    // Lore v2 N4: o centro recebe os dois deuses soltos
    this.mobDirector.setGods(godsNow(), null);
    centerRooms.set(this.roomId, this);
    this.startLoop();
    this.startDuels();
    this.armEmpty();
    log.info("center.create", { roomId: this.roomId, version: this.mapVersion });
  }

  async onJoin(client, options) {
    const userId = options.userId;
    const ok = Number(options.mapVersion) === this.mapVersion && userId && (await AuthStorage.isAdmin(pool, userId));
    // Só entra quem o serviço mandou para o centro (o destino autorizado é gravado antes de reservar).
    const pl = ok ? presence.getPlacement(userId) : null;
    if (!ok || !pl || pl.scene !== "center") {
      log.warn("center.join_denied", { roomId: this.roomId });
      throw new ServerError(CLOSE.FORBIDDEN, "acesso negado ao centro");
    }
    this.cancelEmpty();
    // Uma sessão por usuário: a nova substitui a antiga (mesma vaga).
    let slot = 0;
    let start = null;
    for (const [sid, s] of this.sim) {
      if (s.userId !== userId) continue;
      slot = s.slot;
      start = { x: s.body.x, z: s.body.z, facing: s.body.facing };
      const old = this.clients.find((c) => c.sessionId === sid);
      this.sim.delete(sid);
      this.state.players.delete(sid);
      if (old) {
        old.send("replaced", {});
        old.leave(CLOSE.REPLACED);
      }
    }
    // Voltando dentro do prazo: a mesma vaga, onde estava.
    const back = this.returning.get(userId) || this.holds.get(userId);
    this.returning.delete(userId);
    if (this.holds.delete(userId)) this.updateCapacity();
    if (back) {
      slot = back.slot;
      start = { x: back.x, z: back.z, facing: back.facing };
    }
    if (!slot) slot = this.freeSlot();
    // Voltando ao jogo depois do prazo da vaga (mig 463): onde estava, nesta planta.
    const at = options.at;
    if (!start && at && Number(at.layout) === this.mapVersion && Number.isFinite(Number(at.x)) && Number.isFinite(Number(at.z))) {
      start = { x: Number(at.x), z: Number(at.z), facing: Number(at.facing) || 0 };
    }
    if (start && !isCenterSafe(start.x, start.z, resolveCircle, MOTION.RADIUS, this.obstacles)) start = null;
    if (!start) start = { ...CENTER_ARRIVAL };

    const body = MeuMundoStorage.BODIES.includes(options.body) ? options.body : "sergio";
    const look = "";
    const b = { x: start.x, z: start.z, vx: 0, vz: 0, facing: start.facing };
    step(b, { x: 0, z: 0, run: false }, 0, this.obstacles, this.limit);
    this.sim.set(client.sessionId, {
      userId,
      visitor: false,
      slot,
      body: b,
      intent: { x: 0, z: 0, run: false },
      ...freshBucket(),
      car: 0,
      veh: null,
      drive: IDLE_DRIVE,
      tune: null,
      lastRecoverAt: 0,
      pace: 1,
    });
    // `house` = vaga da pessoa NESTA sala (é o que diz de quem é cada veículo).
    this.state.players.set(
      client.sessionId,
      new Player({ name: String(options.name || "morador").slice(0, 24), house: slot, body, look, x: b.x, z: b.z, facing: b.facing, move: 0, car: 0, pace: 1 })
    );
    // Chegou montado ou dirigindo: o veículo que saiu do bairro com ela.
    const v = options.vehicle;
    if (v && v.nbId && v.id && claimAway(v.nbId, Number(v.id), userId, this.roomId)) this.arriveWith(client.sessionId, slot, v);
    presence.claim(userId, this, client.sessionId, "center", this.roomId);
    presence.setPlacement(userId, { scene: "center", roomId: this.roomId, from: pl.from || null });
    notePlace(this, client.sessionId, this.sim.get(client.sessionId));
    client.send("welcome", { x: b.x, z: b.z, facing: b.facing, house: slot, visitor: false });
    client.send("mobs", { l: this.mobDirector.list() });
    client.send("gods", { l: this.mobDirector.listGods() });
    this.loadAdv(client.sessionId, userId);
    refreshLife(userId);
    this.syncLockSoon();
    log.info("center.join", { roomId: this.roomId, online: this.state.players.size, slot, held: !!back });
  }

  /** Menor vaga (1–20) sem ninguém e sem guarda. */
  freeSlot() {
    const used = new Set();
    for (const s of this.sim.values()) used.add(s.slot);
    for (const h of this.holds.values()) used.add(h.slot);
    for (const h of this.returning.values()) used.add(h.slot);
    for (let i = 1; i <= this.cap; i++) if (!used.has(i)) return i;
    return this.cap; // inalcançável: maxClients segura antes
  }

  // ── Crimes (mm3d-37f) ─────────────────────────────────────────────────────
  // Dirigir na praça (o carro inteiro dentro da borda) e atropelar quem está a
  // pé (carro a mais de HIT_SPEED encostando). A sala vê; a pena é da vida
  // (multa ou prisão); preso, a sala tira do carro e leva à porta da delegacia.
  tick(dtMs) {
    super.tick(dtMs);
    const now = Date.now();
    this.checkCrimes(now);
  }

  /** Lore v2 F4: praça, Morkhan, portal e a porta de cada prédio. */
  visitPoints() {
    return CENTER_VISIT_POINTS;
  }

  checkCrimes(now) {
    const inside = CENTER_DIMS.plaza - 1;
    for (const [sid, s] of this.sim) {
      if (!s.car || !s.veh || s.crimeBusy) continue;
      const c = this.state.cars.get(String(s.car));
      if (!c || c.kind !== "car") continue;
      const inPlaza = Math.abs(c.x) < inside && Math.abs(c.z) < inside;
      if (inPlaza && !s.inPlaza) this.crime(sid, s, "praca");
      s.inPlaza = inPlaza;
      if (s.crimeBusy || Math.hypot(s.veh.vx, s.veh.vz) < CRIME_HIT_SPEED || now - (s.lastHitAt || 0) < CRIME_HIT_COOLDOWN_MS) continue;
      const box = carBox(c);
      for (const [osid, o] of this.sim) {
        if (osid === sid || o.car) continue;
        const r = resolveCircle(o.body.x, o.body.z, MOTION.RADIUS, [box]);
        if (Math.hypot(r.x - o.body.x, r.z - o.body.z) < 1e-3) continue;
        s.lastHitAt = now;
        this.crime(sid, s, "atropelamento");
        break;
      }
    }
  }

  crime(sid, s, kind) {
    s.crimeBusy = true;
    const Life = require("../services/MeuMundoLifeService");
    Life.crime(s.userId, kind)
      .then((r) => {
        const cr = r && r.crime;
        const client = this.clients.find((x) => x.sessionId === sid);
        if (cr && client) client.send("crime", { kind, fine: cr.fine, jailed: cr.jailed, minutes: cr.minutes });
        if (cr && cr.jailed) this.arrest(sid);
      })
      .catch((err) => log.error("crime.fail", { message: err.message }))
      .finally(() => {
        const cur = this.sim.get(sid);
        if (cur) cur.crimeBusy = false;
      });
  }

  /** Preso: o carro para onde está e a pessoa vai para a porta da delegacia, sem andar. */
  arrest(sid) {
    const s = this.sim.get(sid);
    const p = this.state.players.get(sid);
    if (!s) return;
    this.parkCar(sid, s);
    const d = CENTER_PLACE_BY_ID.get("delegacia");
    const at = d.return;
    Object.assign(s.body, { x: at.x, z: at.z, vx: 0, vz: 0, facing: at.facing });
    s.intent = { x: 0, z: 0, run: false };
    s.jailed = true;
    if (p) Object.assign(p, { car: 0, x: at.x, z: at.z, facing: at.facing, move: 0 });
    const client = this.clients.find((x) => x.sessionId === sid);
    if (client) client.send("moved", { x: at.x, z: at.z, facing: at.facing, car: 0 });
  }

  /** Preso não anda nem pega veículo (a vida diz quando acaba). */
  applyLife(sid, life) {
    super.applyLife(sid, life);
    const s = this.sim.get(sid);
    if (!s) return;
    const act = typeof life.activity === "string" ? life.activity : life.activity && life.activity.kind;
    s.jailed = act === "jail";
  }

  onIntent(client, msg) {
    const s = this.sim.get(client.sessionId);
    if (s && s.jailed) return void this.countMessage(client);
    super.onIntent(client, msg);
  }

  onCar(client, msg) {
    const s = this.sim.get(client.sessionId);
    if (s && s.jailed && msg && msg.a === "enter") {
      this.countMessage(client);
      return client.send("car_denied", { reason: "jailed" });
    }
    super.onCar(client, msg);
  }

  /** Põe o veículo que veio do bairro numa vaga de chegada livre, com a pessoa nele. */
  arriveWith(sid, slot, v) {
    const kind = RIDE_KINDS[v.kind] ? v.kind : kindOfId(Number(v.id));
    const id = RIDE_KINDS[kind].offset + slot;
    const blockers = this.obstacles.concat(this.carBoxes(sid));
    const spot = CENTER_ARRIVAL_SPOTS.find((p) => carFits(p.x, p.z, p.facing, blockers, kind)) || CENTER_ARRIVAL_SPOTS[0];
    // A cor vem do registro do servidor (o veículo saiu do bairro), não do cliente.
    const paint = (away.get(awayKey(v.nbId, Number(v.id))) || {}).paint || "";
    const c = new Car({ lot: slot, kind, x: spot.x, z: spot.z, facing: spot.facing, driver: "", paint });
    this.state.cars.set(String(id), c);
    this.origin.set(id, { nbId: v.nbId, id: Number(v.id), userId: this.sim.get(sid).userId });
    this.mount(sid, this.sim.get(sid), this.state.players.get(sid), id, c);
  }

  /** No centro, todo veículo é só de quem trouxe (a vaga da pessoa). */
  mayUse(s, p, c) {
    return !!p.house && p.house === c.lot;
  }

  /** "Recuperar" no centro: a primeira vaga de chegada livre. */
  homeSpot(kind, c, sid) {
    const blockers = this.obstacles.concat(this.carBoxes(sid));
    return CENTER_ARRIVAL_SPOTS.find((p) => carFits(p.x, p.z, p.facing, blockers, kind)) || null;
  }

  /** Posição dos veículos do centro não vai ao banco (o do bairro guarda a de lá). */
  persistVehicle() {}

  updateCapacity() {
    this.maxClients = Math.max(0, this.cap - this.holds.size);
    this.syncLockSoon();
  }

  /**
   * A trava que o matchmaker enxerga precisa acompanhar a capacidade: o
   * Colyseus destrava sozinho quando um cliente sai (sem conferir as vagas
   * guardadas), e a sala cheia por guarda ficava listada como aberta — quem
   * chegava insistia nela. Reavaliado DEPOIS da contabilidade dele. (O limite
   * de 20 não depende disto: a reserva confere a vaga de qualquer jeito.)
   */
  syncLockSoon() {
    setTimeout(() => {
      if (this.closed) return;
      if (this.hasReachedMaxClients()) {
        this._listing.locked = true;
        void this.lock();
      } else if (this._lockedExplicitly) void this.unlock();
    }, 0);
  }

  /** Veículos que vieram com `userId` voltam ao bairro de origem, na posição gravada na saída. */
  sendVehiclesHome(userId) {
    for (const [id, o] of [...this.origin]) {
      if (o.userId !== userId) continue;
      this.state.cars.delete(String(id));
      this.origin.delete(id);
      returnAway(o.nbId, o.id, null);
    }
  }

  /**
   * Tira o veículo em que `userId` está (voltando para casa com ele). Devolve
   * { nbId, id, kind } de origem ou { error }.
   */
  takeDriven(userId) {
    for (const [sid, s] of this.sim) {
      if (s.userId !== userId || !s.car) continue;
      const o = this.origin.get(s.car);
      const c = this.state.cars.get(String(s.car));
      if (!o || !c) return { error: "not_riding" };
      if (s.veh && Math.hypot(s.veh.vx, s.veh.vz) > CAR.EXIT_MAX_SPEED) return { error: "moving" };
      this.state.cars.delete(String(s.car));
      this.origin.delete(s.car);
      s.car = 0;
      s.veh = null;
      s.drive = IDLE_DRIVE;
      return { nbId: o.nbId, id: o.id, kind: c.kind };
    }
    return { error: "not_riding" };
  }

  placeOf(s) {
    return { scene: "center", x: s.body.x, z: s.body.z, facing: s.body.facing, layout: this.mapVersion };
  }

  onLeave(client, code) {
    const s = this.sim.get(client.sessionId);
    this.mobDirector.drop(client.sessionId);
    this.duelGone(client.sessionId);
    this.sim.delete(client.sessionId);
    this.state.players.delete(client.sessionId);
    if (s) {
      this.parkCar(client.sessionId, s);
      notePlace(this, client.sessionId, s);
      presence.release(s.userId, this, client.sessionId);
      // Saiu do jogo pelo menu: os veículos voltam para casa, mas a próxima entrada é AQUI no centro, onde estava
      // (mig 463 — antes voltava para casa).
      if (code === CLOSE_CONSENTED) this.sendVehiclesHome(s.userId);
      else this.hold(s);
    }
    this.syncLockSoon();
    this.armEmpty();
  }

  /** Caiu sem sair: guarda a vaga (e o que ele trouxe) por holdMs. */
  hold(s) {
    const until = Date.now() + timing.holdMs;
    this.holds.set(s.userId, { slot: s.slot, x: s.body.x, z: s.body.z, facing: s.body.facing, until });
    this.updateCapacity();
    this.clock.setTimeout(() => {
      const h = this.holds.get(s.userId);
      if (!h || h.until !== until) return;
      this.holds.delete(s.userId);
      this.updateCapacity();
      this.sendVehiclesHome(s.userId);
      log.info("center.hold_expired", { roomId: this.roomId });
      this.armEmpty();
    }, timing.holdMs);
  }

  /** A presença foi para outra sala (voltou para casa, outra aba): sai sem guardar vaga. */
  dropSession(sessionId) {
    this.mobDirector.drop(sessionId);
    this.duelGone(sessionId);
    const s = this.sim.get(sessionId);
    this.sim.delete(sessionId);
    this.state.players.delete(sessionId);
    if (s) {
      this.parkCar(sessionId, s);
      this.sendVehiclesHome(s.userId);
    }
    this.syncLockSoon();
    this.armEmpty();
  }

  // ── Coliseu (2026-11-24): luta direta entre duas pessoas na porta (meuMundoDuel.js) ──
  startDuels() {
    this.duels = new DuelHub();
    const place = CENTER_PLACES.find((p) => p.id === "boxe");
    this.coliseuDoor = place ? { x: place.door.x, z: place.door.z } : null;
    this.onMessage("duel", (client, msg) => this.onDuel(client, msg));
    this.onMessage("dready", (client, msg) => {
      if (this.duels.ready(client.sessionId, msg && msg.m)) {
        const d = this.duels.of(client.sessionId);
        if (d) for (const sid of d.sids) this.sendTo(sid, "dlive", this.duelHp(d, sid));
      }
    });
    this.onMessage("dst", (client, msg) => {
      const r = this.duels.state(client.sessionId, msg);
      if (r) this.sendTo(r.to, "dst", r.msg);
    });
    this.onMessage("dhit", (client, msg) => {
      const d = this.duels.of(client.sessionId);
      const r = this.duels.hit(client.sessionId, msg);
      if (!r || !d) return;
      this.sendTo(r.victim, "dhurt", { d: r.dmg, h: r.heavy ? 1 : 0 });
      for (const sid of d.sids) this.sendTo(sid, "dhp", { me: r.hp[this.duels.side(d, sid)], meMax: d.max[this.duels.side(d, sid)], foe: r.hp[1 - this.duels.side(d, sid)], foeMax: d.max[1 - this.duels.side(d, sid)] });
      if (r.end) this.duelEnd(r.end);
    });
    this.onMessage("dquit", (client) => {
      const end = this.duels.quit(client.sessionId);
      if (end) this.duelEnd(end);
    });
    this.clock.setInterval(() => {
      for (const end of this.duels.expire()) this.duelEnd(end);
    }, 1000);
  }

  sendTo(sid, type, msg) {
    const c = this.clients.find((x) => x.sessionId === sid);
    if (c) c.send(type, msg);
  }

  /** Vida dos dois do ponto de vista de `sid`. */
  duelHp(d, sid) {
    const k = this.duels.side(d, sid);
    return { me: d.hp[k], meMax: d.max[k], foe: d.hp[1 - k], foeMax: d.max[1 - k] };
  }

  /** "Lutar" apertado em cima de outra pessoa na porta do Coliseu: os dois entram sem aceite. */
  onDuel(client, msg) {
    const a = client.sessionId;
    const s = this.sim.get(a);
    if (!s || !msg || typeof msg !== "object" || !this.coliseuDoor) return;
    const now = Date.now();
    if (now - (s.duelAt || 0) < 1500) return;
    s.duelAt = now;
    const b = String(msg.to || "");
    const who = (sid) => {
      const p = this.sim.get(sid);
      if (!p) return null;
      // robô de teste (MM_TEST_BOTS) não tem aparelho: não luta
      return { x: p.body.x, z: p.body.z, car: !!p.car, busy: !!(p.mobBusy || p.seat || p.bed || p.jailed), bot: !p.userId || !this.clients.some((c) => c.sessionId === sid) };
    };
    const r = this.duels.challenge(a, b, who, this.coliseuDoor, now);
    if (r.error) {
      client.send("dno", { e: r.error });
      return;
    }
    const d = r.duel;
    d.sids.forEach((sid, k) => {
      const foeSid = d.sids[1 - k];
      const foe = this.state.players.get(foeSid);
      const me = this.sim.get(sid);
      // ocupado já: o monstro da rua não persegue quem está no Coliseu (o aparelho confirma com `q`)
      if (me) me.mobBusy = true;
      this.sendTo(sid, "dgo", { id: d.id, side: k, foe: { sid: foeSid, name: foe ? foe.name : "", body: foe ? foe.body : "", look: foe ? foe.look : "" } });
    });
    log.info("duel.start", { roomId: this.roomId, id: d.id });
  }

  duelEnd(end) {
    for (const sid of end.sids) this.sendTo(sid, "dend", { id: end.id, win: end.winner === sid ? 1 : 0, r: end.reason });
    log.info("duel.end", { roomId: this.roomId, id: end.id, reason: end.reason });
  }

  /** Saiu da sala no meio: o outro vence (antes de começar, desfeita). */
  duelGone(sid) {
    if (!this.duels) return;
    const end = this.duels.drop(sid);
    if (end) this.duelEnd(end);
  }

  cancelEmpty() {
    if (this.emptyTimer) this.emptyTimer.clear();
    this.emptyTimer = null;
  }

  /** Vazia (sem ninguém, sem reserva, sem vaga guardada) por emptyMs: fecha. */
  armEmpty() {
    const idle = () => this.clients.length === 0 && this.sim.size === 0 && this.holds.size === 0 && Object.keys(this._reservedSeats || {}).length === 0;
    if (!idle() || this.emptyTimer) return;
    this.emptyTimer = this.clock.setTimeout(() => {
      this.emptyTimer = null;
      if (idle()) this.disconnect();
      else this.armEmpty();
    }, timing.emptyMs);
  }

  onDispose() {
    this.closed = true;
    if (centerRooms.get(this.roomId) === this) centerRooms.delete(this.roomId);
    for (const [sid, s] of this.sim) presence.release(s.userId, this, sid);
    for (const o of this.origin.values()) returnAway(o.nbId, o.id, null);
    this.origin.clear();
    log.info("center.dispose", { roomId: this.roomId });
  }

  positionOf(userId) {
    for (const s of this.sim.values()) if (s.userId === userId) return { x: s.body.x, z: s.body.z, driving: !!s.car, car: s.car };
    return null;
  }

  applyHouseLevel() {
    return false;
  }
}

// ── Veículos fora do bairro (no centro, ou a caminho dele) ──────────────────
// Processo único: a marca vive em memória. Reiniciar o servidor zera as salas
// do centro e a marca juntas — o veículo fica onde o banco diz (a posição de
// saída, gravada no sendAway).
const away = new Map(); // `${nbId}|${id}` → { userId, from, at, roomId|null }
const awayKey = (nbId, id) => `${nbId}|${id}`;
function isAway(nbId, id) {
  return away.has(awayKey(nbId, id));
}

/** Tira da rua do bairro o veículo em que `userId` está e o marca como fora. */
function sendVehicleAway(neighborhoodId, userId) {
  const room = roomsByNeighborhood.get(neighborhoodId);
  if (!room) return { error: "not_riding" };
  const r = room.sendAway(userId);
  if (r.error) return r;
  away.set(awayKey(neighborhoodId, r.id), { userId, kind: r.kind, from: r.from, at: Date.now(), roomId: null, paint: r.paint || "" });
  return r;
}

/** A sala do centro assume o veículo (só o dono, só se ainda estiver a caminho). */
function claimAway(nbId, id, userId, roomId) {
  const a = away.get(awayKey(nbId, id));
  if (!a || a.userId !== userId || a.roomId) return false;
  a.roomId = roomId;
  return true;
}

/**
 * O veículo volta para o bairro: em `at` (já gravado pelo serviço) ou, sem
 * `at`, onde estava quando saiu. Se a rua estiver aberta, aparece na hora.
 */
function returnAway(nbId, id, at) {
  const key = awayKey(nbId, id);
  const a = away.get(key);
  away.delete(key);
  const room = roomsByNeighborhood.get(nbId);
  const where = at || (a && a.from);
  if (room && where) room.releaseRide(id, where);
}

/** Veículo que saiu e nunca chegou (a reserva do centro venceu): volta. */
function sweepAway(maxMs = 45000) {
  const now = Date.now();
  for (const [key, a] of [...away]) {
    if (a.roomId || now - a.at < maxMs) continue;
    const [nbId, id] = key.split("|");
    returnAway(nbId, Number(id), null);
    log.info("vehicle.away_returned", {});
  }
}

let ready = null;
let transport = null;

function init(httpServer) {
  if (ready) return ready;
  // Socket de upgrade sem ouvinte de erro derruba o PROCESSO num ECONNRESET
  // (o navegador fecha a conexão no meio da troca de ambiente). O ouvinte
  // entra ANTES do transporte, para valer desde o primeiro byte.
  // Processo só do jogo (S1) não tem socket.io: upgrade fora de /mm-ws/ ficaria
  // pendurado sem ouvinte e o primeiro ECONNRESET derrubaria o servidor. Fecha na hora.
  const onlyGame = !require("../utils/processRole").runsSite(require("../utils/processRole").getProcessRole());
  httpServer.on("upgrade", (req, socket) => {
    if (typeof req.url === "string" && req.url.startsWith(WS_PREFIX)) {
      socket.on("error", (err) => log.warn("ws.socket_error", { code: err && err.code }));
    } else if (onlyGame) {
      socket.on("error", () => {});
      socket.destroy();
    }
  });
  transport = new WebSocketTransport({ noServer: true, pingInterval: 5000, pingMaxRetries: 3 });
  const gameServer = new Server({ transport, greet: false, gracefullyShutdown: false });
  gameServer.define(ROOM_NAME, BairroRoom).filterBy(["neighborhoodId"]);
  // Voltar onde parou (mig 463): fotografa onde cada um está (o deploy derruba o processo sem fechar as salas).
  const snap = setInterval(() => {
    for (const rooms of [roomsByNeighborhood, roomsByHouse, centerRooms])
      for (const room of rooms.values()) for (const [sid, s] of room.sim || []) notePlace(room, sid, s);
  }, SNAPSHOT_MS);
  if (snap.unref) snap.unref();
  gameServer.define(HOUSE_ROOM, CasaRoom).filterBy(["houseId"]);
  // Centro: salas da MESMA versão da planta; a mais cheia com vaga primeiro (encontros).
  gameServer.define(CENTER_ROOM, CentroRoom).filterBy(["mapVersion"]).sortBy({ clients: -1 });
  // Jetpack em grupo (mm3d-21): até 4 do mesmo centro.
  jetpack.define(gameServer);
  // Paint (mm3d-35): treino, 1×1, 2×2 e 3×3 do mesmo centro.
  paint.define(gameServer);
  // Corrida antigravidade em grupo (mm3d-39b): até 6 do mesmo centro, o resto é computador.
  corrida.define(gameServer);
  // Rolê Noturno em grupo (mm3d-42): até 6 do mesmo centro na mesma rua.
  noturno.define(gameServer);
  // Gincana em grupo (mm3d-47): até 8 do mesmo centro, o resto é computador.
  gincana.define(gameServer);
  transport.attachToServer(httpServer, {
    filter: (req) => typeof req.url === "string" && req.url.startsWith(WS_PREFIX),
  });
  ready = matchMaker
    .accept()
    .then(() => log.info("ready", { prefix: WS_PREFIX }))
    .catch((err) => {
      log.error("init_fail", { message: err.message });
      throw err;
    });
  return ready;
}

/**
 * Reserva o lugar do usuário na sala do bairro indicado. Quem chama já
 * validou a sessão, o papel e o direito de estar ali (morador ou visita).
 */
async function reserveSeat({ neighborhoodId, userId, name, body, arrivalLot = null, ride = 0 }) {
  if (!ready) throw Object.assign(new Error("multiplayer indisponível"), { statusCode: 503 });
  await ready;
  return matchMaker.joinOrCreate(ROOM_NAME, { neighborhoodId, userId, name, body, arrivalLot, ride });
}

/** Reserva o lugar na sala de uma casa (titular ou convidado já conferidos). `ride` = entra montado. */
async function reserveHouseSeat({ houseId, userId, name, body, ride = 0, at = null }) {
  if (!ready) throw Object.assign(new Error("multiplayer indisponível"), { statusCode: 503 });
  await ready;
  return matchMaker.joinOrCreate(HOUSE_ROOM, { houseId, userId, name, body, ride, at });
}

/**
 * Reserva o lugar no centro (mm3d-17). Quem chama já gravou o destino
 * autorizado (placement "center") e conferiu origem e papel. `roomId` = a
 * pessoa estava numa sala do centro há pouco: tenta a MESMA (vaga guardada,
 * ou a sala em que ela ainda está conectada); sem vaga lá, qualquer outra.
 */
async function reserveCenterSeat({ userId, name, body, vehicle = null, roomId = null, at = null }) {
  if (!ready) throw Object.assign(new Error("multiplayer indisponível"), { statusCode: 503 });
  await ready;
  const options = { mapVersion: CENTER_VERSION, userId, name, body, vehicle, at };
  if (roomId) {
    const held = await reserveHeldSeat(roomId, userId, options);
    if (held) return held;
  }
  // A sala escolhida pode encher entre a busca e a reserva: o matchmaker tenta
  // de novo (5×) e, sem vaga, cria outra. Mais algumas voltas para rajadas.
  let last = null;
  for (let i = 0; i < 4; i++) {
    try {
      return await matchMaker.joinOrCreate(CENTER_ROOM, options);
    } catch (err) {
      last = err;
      if (!/full|SeatReservation/i.test(String(err && (err.name + err.message)))) throw err;
    }
  }
  throw last;
}

/**
 * Volta para a mesma sala: devolve a vaga guardada e reserva NO MESMO PASSO
 * síncrono (ninguém pega a vaga no meio). Sem guarda, só se a pessoa ainda
 * estiver conectada lá (troca de aba) e houver vaga. null = usar outra sala.
 */
function reserveHeldSeat(roomId, userId, options) {
  const room = centerRooms.get(roomId);
  if (!room) return null;
  const hold = room.holds.get(userId);
  const there = [...room.sim.values()].some((s) => s.userId === userId);
  if (!hold && !there) return null;
  if (hold) {
    room.holds.delete(userId);
    room.returning.set(userId, hold);
    room.updateCapacity();
    // Reserva que não for usada: a vaga se solta e os veículos voltam.
    room.clock.setTimeout(() => {
      if (room.returning.get(userId) !== hold) return;
      room.returning.delete(userId);
      if (![...room.sim.values()].some((s) => s.userId === userId)) room.sendVehiclesHome(userId);
      room.armEmpty();
    }, (room.seatReservationTimeout + 5) * 1000);
  } else if (room.hasReachedMaxClients()) return null;
  return matchMaker.reserveSeatFor(room._listing, options).catch(() => null);
}

/** A sala do centro ainda guarda a vaga desta pessoa (caiu há pouco)? */
function hasCenterHold(roomId, userId) {
  const room = centerRooms.get(roomId);
  return !!room && (room.holds.has(userId) || room.returning.has(userId));
}

/** A pessoa saiu do centro por uma transição (voltar para casa): sai sem guardar vaga. */
function leaveCenter(roomId, userId) {
  const room = centerRooms.get(roomId);
  if (!room) return;
  for (const [sid, s] of [...room.sim]) if (s.userId === userId) room.dropSession(sid);
  // Tinha caído (vaga guardada) e voltou para casa: a vaga se solta agora, não
  // no fim do prazo — senão a sala fica cheia por uma guarda que ninguém vai
  // usar e quem chega cai em outra sala (mm3d-19).
  const held = room.holds.delete(userId);
  const back = room.returning.delete(userId);
  if (held || back) {
    room.updateCapacity();
    room.sendVehiclesHome(userId);
    room.armEmpty();
  }
}

/** Tira do centro o veículo em que `userId` está (voltando para casa com ele). */
function takeDrivenFromCenter(roomId, userId) {
  const room = centerRooms.get(roomId);
  return room ? room.takeDriven(userId) : { error: "not_riding" };
}

// ── Veículos entre a rua e as casas (mm3d-15; o serviço grava no banco) ─────
/** Tira da rua a bike/skate/patins em que `userId` está (entrando em casa). */
function stowRide(neighborhoodId, userId) {
  const room = roomsByNeighborhood.get(neighborhoodId);
  return room ? room.stowRide(userId) : { error: "not_riding" };
}

/** Põe o veículo na sala viva da casa (se houver alguém lá dentro). */
function addRideToHouse(houseId, id, at) {
  const room = roomsByHouse.get(houseId);
  if (room) room.addRide(id, at);
}

/** Tira da casa o veículo em que `userId` está montado (saindo pela porta). */
function takeRideOut(houseId, userId) {
  const room = roomsByHouse.get(houseId);
  return room ? room.takeRideOut(userId) : 0;
}

/** Devolve o veículo à rua viva do bairro, em `at`. */
function releaseRide(neighborhoodId, id, at) {
  const room = roomsByNeighborhood.get(neighborhoodId);
  if (room) room.releaseRide(id, at);
}

/**
 * Leva a cor nova do carro (mm3d-37e) à sala viva do bairro e, se o carro
 * estiver no centro com o dono, à sala do centro também.
 */
function applyCarPaint(neighborhoodId, lotNumber, paint) {
  const room = roomsByNeighborhood.get(neighborhoodId);
  if (room) room.applyCarPaint(lotNumber, paint);
  const carId = vehicleId("car", lotNumber);
  const a = away.get(awayKey(neighborhoodId, carId));
  if (a) a.paint = paint;
  for (const cr of centerRooms.values()) {
    for (const [cid, o] of cr.origin || []) {
      if (o.nbId !== neighborhoodId || o.id !== carId) continue;
      const c = cr.state.cars.get(String(cid));
      if (c) c.paint = paint;
    }
  }
}

/**
 * Lore v2 N3: a corrida das estátuas mudou (alguém entregou néctar) → todas as
 * salas vivas do bairro e do centro recebem "statue" (a cena acende o estágio).
 */
function broadcastStatue(payload) {
  for (const room of new Set([...roomsByNeighborhood.values(), ...centerRooms.values()])) {
    try {
      room.broadcast("statue", payload);
    } catch (err) {
      log.warn("statue.broadcast_fail", { message: err.message });
    }
  }
}

/** Leva a troca de nível à sala viva do bairro (se houver alguém online). */
function applyHouseLevel(neighborhoodId, lotNumber, level, rev) {
  const room = roomsByNeighborhood.get(neighborhoodId);
  return room ? room.applyHouseLevel(lotNumber, level, rev) : false;
}

/** Quantas pessoas estão dentro da casa agora. */
function houseOccupants(houseId) {
  const room = roomsByHouse.get(houseId);
  return room ? room.occupants() : 0;
}

/**
 * Quem saiu pela porta deixa de contar como ocupante NA HORA: o socket da
 * casa só fecha depois que o cliente entra na rua (~1 s), e nesse intervalo
 * "trocar nível" responderia "peça para todos saírem" a quem acabou de sair.
 */
function dropFromHouse(houseId, userId) {
  const room = roomsByHouse.get(houseId);
  if (!room) return;
  for (const [sid, s] of [...room.sim]) if (s.userId === userId) room.dropSession(sid);
  // Vazia, ela não pode ser reaproveitada: o nível pode mudar antes de o
  // socket fechar, e a próxima entrada cairia no layout antigo. Trancada e
  // fora do mapa, quem entrar ganha uma sala nova; esta some ao esvaziar.
  if (room.sim.size === 0) {
    roomsByHouse.delete(houseId);
    Promise.resolve(room.lock()).catch(() => {});
  }
}

/**
 * S8 (servidores do jogo): sair deste servidor para entrar noutro. Tudo o que a sala
 * guarda só na memória vai ao banco ANTES de responder: o lugar ("voltar onde parou"),
 * o veículo que a pessoa dirigia/montava (estaciona onde está; o que foi levado ao
 * centro volta para o bairro) e a vida trazida até agora. A conexão é fechada com
 * MOVED (o cliente não tenta reconectar aqui) e a pessoa sai da presença na hora.
 * Minijogo não troca (a partida é deste processo). Devolve `{ left, scene }` ou `{ error }`.
 */
async function leaveForSwitch(userId) {
  const u = String(userId || "");
  for (const m of ["Jetpack", "Paint", "Corrida", "Noturno", "Gincana"]) {
    if (require(`./meuMundo${m}`).playingUsers().includes(u)) return { error: "in_minigame" };
  }
  const p = presence.get(u);
  let scene = null;
  if (p) {
    const { room, sessionId } = p;
    scene = p.scene;
    const s = room.sim && room.sim.get(sessionId);
    if (s && room.placeOf) lastPlace.note(u, room.placeOf(s));
    presence.kick(u, { code: CLOSE.MOVED, message: { type: "server_switch", payload: {} } });
    // Sai já (sem esperar o socket fechar): estaciona/devolve o veículo e libera a vaga.
    if (room.dropSession) room.dropSession(sessionId);
    presence.release(u, room, sessionId);
  }
  await settleWrites();
  await lastPlace.flush();
  await MeuMundoLifeService.peek(u);
  return { left: !!p, scene };
}

/**
 * S9 (troca de vaga): quem pode receber o pedido de troca e em que ordem. Nunca quem
 * está em minijogo, em duelo ou perseguido/lutando com monstro ou deus. `first` =
 * parado (sem comando de andar e quase sem velocidade, a pé ou no carro) ou sozinho
 * na sala (casa vazia, rua sem mais ninguém): esses recebem o aviso antes.
 */
const SWAP_STILL_SPEED = 0.3;
function swapCandidates(exclude = []) {
  const skip = new Set(exclude.map(String));
  for (const m of ["Jetpack", "Paint", "Corrida", "Noturno", "Gincana"]) {
    for (const u of require(`./meuMundo${m}`).playingUsers()) skip.add(String(u));
  }
  const out = [];
  for (const u of presence.onlineUsers()) {
    if (skip.has(String(u))) continue;
    const p = presence.get(u);
    const room = p && p.room;
    const sid = p && p.sessionId;
    const s = room && room.sim && room.sim.get(sid);
    if (!s) continue;
    if (room.duels && room.duels.busy(sid)) continue;
    if (room.mobDirector && (room.mobDirector.isEngaged(sid) || room.mobDirector.godTarget(sid))) continue;
    const it = s.intent || {};
    const b = s.veh || s.body || {};
    const still = !it.x && !it.z && Math.hypot(b.vx || 0, b.vz || 0) < SWAP_STILL_SPEED;
    const alone = room.sim.size === 1;
    out.push({ userId: String(u), first: still || alone, still, alone });
  }
  return out;
}

/** S9: envia uma mensagem pela sala em que a pessoa está (false = não está aqui). */
function sendToPlayer(userId, type, payload) {
  return presence.send(String(userId), type, payload);
}

/** A vida do usuário mudou (MeuMundoLifeService): leva à sala em que ele está e avisa o cliente. */
function applyLife(userId, life) {
  const p = presence.get(userId);
  if (!p || !p.room.applyLife) return false;
  p.room.applyLife(p.sessionId, life);
  // Avisos (needs) vão junto: o cliente fala com o retrato sem pedir nada (mm3d-28).
  presence.send(userId, "life", { pace: life.pace, status: life.status, activity: life.activity, until: life.until ?? null, body: life.body, look: life.look ?? "", height: life.height || 0, needs: life.needs || [], stamina: life.stamina || null, vitals: life.vitals || null, soul: life.soul || null, power: life.power ?? null });
  return true;
}

/**
 * Notificação nova do sino (mm3d-30, MeuMundoInboxService): vai pela sala em
 * que a pessoa está, como o "life". Fora do jogo, fica só no histórico.
 */
function pushNotice(userId, notice) {
  return presence.send(userId, "notice", notice);
}

// Chat do jogo (mm3d-32): entrega pela sala, em módulo próprio (testável sem Colyseus).
const { pushChat, sessionOf, sayInRoom, directInGame } = require("./meuMundoChatRelay");

/**
 * Card de perfil (mm3d-31): a conta por trás de um boneco que `viewerId`
 * tocou. Só vale se a sessão está na MESMA sala em que ele está agora.
 */
function playerInMyRoom(viewerId, sessionId) {
  const p = presence.get(viewerId);
  if (!p || !p.room || !p.room.sim) return null;
  const s = p.room.sim.get(sessionId);
  if (!s || !s.userId) return null;
  const st = p.room.state && p.room.state.players && p.room.state.players.get(sessionId);
  return { userId: s.userId, name: (st && st.name) || null };
}

/** Posição do usuário segundo a sala em que ele está (null = não está). */
// Crimes (mm3d-37f): velocidade mínima do atropelamento e o intervalo entre dois.
const CRIME_HIT_SPEED = 3;
const CRIME_HIT_COOLDOWN_MS = 10000;

// Quem entra num prédio fica parado na porta (o centro só para de desenhar)
// e segue na sala: estar perto da porta é estar lá dentro (mm3d-37b).
const PLACE_REACH = 7;
const CENTER_PLACE_BY_ID = new Map(CENTER_PLACES.map((p) => [p.id, p]));

/** A pessoa está num prédio do centro (a pé, perto da porta dele)? */
function atCenterPlace(userId, placeId) {
  const place = CENTER_PLACE_BY_ID.get(placeId);
  if (!place) return false;
  for (const room of centerRooms.values()) {
    const p = room.positionOf(userId);
    if (p && !p.driving && Math.hypot(p.x - place.door.x, p.z - place.door.z) <= PLACE_REACH) return true;
  }
  return false;
}

/** mm3d-59: salas com monstros (bairros e centros). */
function* mobRooms() {
  for (const r of roomsByNeighborhood.values()) yield r;
  for (const r of centerRooms.values()) yield r;
}

/** O monstro `mobId` está em luta com este usuário (ele foi alcançado ou apertou "Lutar")? Devolve { kind } ou null. */
function mobEngaged(userId, mobId) {
  for (const room of mobRooms()) {
    if (!room.mobDirector) continue;
    const sid = room.sidOf(userId);
    if (!sid) continue;
    const m = room.mobDirector.get(Number(mobId));
    // mm3d-60m: o nível é sorteado uma vez por monstro (quem abre a luta grava)
    if (m && m.mode === "fight" && m.target === sid)
      return {
        kind: m.kind,
        level: m.level || null,
        setLevel: (l) => {
          m.level = l;
        },
      };
  }
  return null;
}

/** N4: o que o GodService tem em memória (sem banco; require tardio, o serviço usa esta sala). */
function godsNow() {
  try {
    return require("../services/MeuMundoGodService").current();
  } catch {
    return [];
  }
}

/** N4: deuses soltos mudaram — todas as salas de rua trocam a lista. */
function setGods(hunts) {
  for (const room of new Set(mobRooms())) {
    try {
      if (room.mobDirector) room.applyGods(hunts);
    } catch (err) {
      log.warn("gods.apply_fail", { message: err.message });
    }
  }
}

/** N4: o deus `god` alcançou este usuário e espera a luta (em alguma sala de rua)? */
function godEngaged(userId, god) {
  for (const room of mobRooms()) {
    if (!room.mobDirector) continue;
    const sid = room.sidOf(userId);
    if (!sid) continue;
    const g = room.mobDirector.getGod(god);
    if (g && g.mode === "fight" && g.target === sid) return true;
  }
  return false;
}

/** N4: o veredito da luta contra o deus chega à sala onde a pessoa está. */
function godVerdict(userId, god, win) {
  for (const room of mobRooms()) {
    if (room.mobDirector && room.sidOf(userId)) return room.godVerdict(userId, god, win);
  }
  return false;
}

/** mm3d-59: o veredito da luta conferida chega à sala onde a pessoa está. */
function mobVerdict(userId, mobId, win) {
  for (const room of mobRooms()) {
    if (room.mobDirector && room.sidOf(userId)) return room.mobVerdict(userId, mobId, win);
  }
  return false;
}

function positionIn(scene, id, userId) {
  const room = scene === "nb" ? roomsByNeighborhood.get(id) : scene === "center" ? centerRooms.get(id) : roomsByHouse.get(id);
  return room ? room.positionOf(userId) : null;
}

async function status() {
  if (!ready) return { available: false };
  await ready;
  const rooms = await matchMaker.query({ name: ROOM_NAME });
  const houses = await matchMaker.query({ name: HOUSE_ROOM });
  const centers = await matchMaker.query({ name: CENTER_ROOM });
  return {
    available: true,
    process: "single",
    rooms: rooms.length,
    clients: rooms.reduce((n, r) => n + (r.clients || 0), 0),
    houseRooms: houses.length,
    houseClients: houses.reduce((n, r) => n + (r.clients || 0), 0),
    centerRooms: centers.length,
    centerClients: centers.reduce((n, r) => n + (r.clients || 0), 0),
    ...(await jetpack.jetpackStatus()),
    ...(await paint.paintStatus()),
    ...(await corrida.corridaStatus()),
    ...(await noturno.noturnoStatus()),
    ...(await gincana.gincanaStatus()),
  };
}

// Só para a suíte e2e (test/meu-mundo.e2e.js): alcança as salas vivas.
const _roomFor = (neighborhoodId) => roomsByNeighborhood.get(neighborhoodId) || null;
const _houseRoomFor = (houseId) => roomsByHouse.get(houseId) || null;
const _centerRooms = () => [...centerRooms.values()];
const _centerTiming = timing;

module.exports = {
  init,
  leaveForSwitch,
  swapCandidates,
  sendToPlayer,
  settleWrites,
  broadcastStatue,
  reserveSeat,
  reserveHouseSeat,
  reserveCenterSeat,
  hasCenterHold,
  leaveCenter,
  takeDrivenFromCenter,
  sendVehicleAway,
  returnAway,
  sweepAway,
  isAway,
  status,
  applyHouseLevel,
  houseOccupants,
  dropFromHouse,
  positionIn,
  atCenterPlace,
  mobEngaged,
  mobVerdict,
  setGods,
  godEngaged,
  godVerdict,
  applyCarPaint,
  applyLife,
  pushNotice,
  pushChat,
  sessionOf,
  sayInRoom,
  directInGame,
  playerInMyRoom,
  stowRide,
  addRideToHouse,
  takeRideOut,
  releaseRide,
  isFreeSpot,
  WS_PREFIX,
  BairroRoom,
  CasaRoom,
  CentroRoom,
  CLOSE,
  _roomFor,
  _houseRoomFor,
  _centerRooms,
  _centerTiming,
};
