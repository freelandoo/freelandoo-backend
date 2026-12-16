require("dotenv").config();

const app = require("./src/app");
const realtime = require("./src/realtime/socket");
const { createLogger } = require("./src/utils/logger");

const bootLog = createLogger("boot");

// Auditoria global F6a: jobs agendados só na instância líder + desligamento gracioso.
const { createScheduler } = require("./src/utils/schedulerLeader");
const gracefulShutdown = require("./src/utils/gracefulShutdown");
// Servidores do jogo S1: `PROCESS_ROLE=all|site|game` (padrão `all` = tudo, como sempre).
// Cada papel disputa a liderança com a sua chave (site e jogo não brigam pelo mesmo lock).
const processRoleUtil = require("./src/utils/processRole");
const { role: processRole, invalid: processRoleInvalid } = processRoleUtil.parseRole(process.env.PROCESS_ROLE);
const jobs = createScheduler({
  pool: require("./src/databases"),
  lockKey: processRoleUtil.leaderLockKey(processRole),
});
require("./src/utils/schedulerLeader").setProcessScheduler(jobs);
const gameServerRegistry = require("./src/realtime/gameServerRegistry");
let gameServer = null; // batimento do servidor do jogo (S2), só com GAME_SERVER_ID
// Servidores do jogo S3: ponte site ↔ jogo por LISTEN/NOTIFY (só nos papéis separados).
const gameBridge = require("./src/realtime/gameBridge");
const bridgeListeners = [];

// Migrations rodam automaticamente no boot pelo próprio `start` (run-migrations.js && node index.js;
// NÃO `prestart`: o .npmrc tem ignore-scripts=true desde a 0B e isso cala pre/post-scripts),
// antes deste processo subir. Não há endpoint HTTP de migration.

// porta vinda do .env ou fallback
const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  bootLog.info("server.listen", { port: PORT, node: process.version, role: processRole });
  if (processRoleInvalid) {
    bootLog.warn("process_role.invalid", { value: String(process.env.PROCESS_ROLE), using: processRole });
  }
  // Separação de Política e Fitness (PF2): `SPLIT_OUT` tira módulos do site;
  // valor desconhecido é ignorado, mas avisado (erro de digitação no painel).
  {
    const split = processRoleUtil.parseSplitOut(process.env.SPLIT_OUT);
    if (split.unknown.length) bootLog.warn("split_out.unknown", { values: split.unknown, using: split.modules });
    if (split.modules.length && processRoleUtil.runsSite(processRole)) {
      bootLog.info("split_out.active", { modules: split.modules });
    }
  }
  jobs.startElection();

  // Todo socket de upgrade (WebSocket) ganha um ouvinte de erro ANTES de qualquer
  // outro: um upgrade num caminho que ninguém atende (nem /mm-ws/ nem o socket.io)
  // ficava sem ouvinte, e um ECONNRESET do cliente derrubava o processo inteiro.
  server.on("upgrade", (req, socket) => {
    if (socket.listenerCount("error") === 0) socket.on("error", () => {});
  });

  if (processRoleUtil.runsSite(processRole)) {
    // Realtime (socket.io) — autenticado por JWT, attach no mesmo HTTP server.
    // Endpoint: /realtime. Eventos: conversation:message, notification:new,
    // nav-counts:changed. Frontend conecta via wss://<railway-host>/realtime.
    realtime.init(server);
    // S3: no papel `site`, os avisos do jogo (deus solto, estátua) chegam por `mm_site`.
    // PF5: com `SPLIT_OUT`, também os da Política/Fitness (notificação, academia),
    // inclusive no papel `all`. Sem `SPLIT_OUT` o `all` fica como sempre (sem ouvinte).
    if (processRole === "site" || processRoleUtil.getSplitOut().length) {
      bridgeListeners.push(gameBridge.startSiteListener({ pool: require("./src/databases") }));
    }
  }

  if (processRoleUtil.runsGame(processRole)) {
    // Meu Mundo 3D (mm3d-02): multiplayer do bairro (Colyseus) no MESMO servidor
    // HTTP, só em /mm-ws/. Processo único (ver src/realtime/meuMundo.js).
    require("./src/realtime/meuMundo").init(server);
    // Servidores do jogo S2: com GAME_SERVER_ID, batimento a cada 5 s em mm_game_server
    // (+ quem está aqui em mm_player_server). Sem a variável (produção hoje), nada roda.
    const gsConfig = gameServerRegistry.readConfig();
    if (gsConfig && gsConfig.invalid) {
      bootLog.warn("game_server.invalid_id", { value: gsConfig.value });
    } else if (gsConfig) {
      // S7: limite de entrada e vaga de convite. Dentro = quem está numa sala deste
      // processo (rua, casa, centro ou minijogo); as vagas vêm de mm_game_server.
      const admission = require("./src/realtime/meuMundoAdmission");
      const insideUsers = () => {
        const ids = new Set(require("./src/realtime/meuMundoPresence").onlineUsers());
        for (const m of ["Jetpack", "Paint", "Corrida", "Noturno", "Gincana"]) {
          for (const u of require(`./src/realtime/meuMundo${m}`).playingUsers()) ids.add(u);
        }
        return [...ids];
      };
      admission.configure({ serverId: gsConfig.id, nome: gsConfig.nome, insideFn: insideUsers });
      gameServer = gameServerRegistry.start({
        pool: require("./src/databases"),
        config: gsConfig,
        listUsers: insideUsers,
        onRow: (row) => admission.setLimits({ vagaPublica: row.vaga_publica, vagaConvite: row.vaga_convite, status: row.status }),
      });
      // S3: no papel `game`, o que o site (ou outro servidor) manda a quem joga aqui
      // chega por `mm_bridge` com este id de destino.
      if (processRole === "game") {
        bridgeListeners.push(gameBridge.startGameListener({ pool: require("./src/databases"), serverId: gsConfig.id }));
      }
    } else if (processRole === "game") {
      bootLog.warn("game_bridge.no_server_id", { hint: "sem GAME_SERVER_ID este servidor não recebe avisos do site" });
    }
    // mm3d-09: convites pendentes expiram e visitas com alguém fora além da
    // tolerância terminam (parâmetros em src/utils/meuMundoVisits.js).
    require("./src/services/MeuMundoService").startSweeper();
    // lore v2 N2: depois do sábado 23:59 (Brasília) fecha a semana e credita o néctar (com trava)
    require("./src/services/MeuMundoNectarService").startSweeper();
    // lore v2 N4: estátua cheia → o deus solto (relê a cada 30 s, avisa por socket, leva às salas)
    require("./src/services/MeuMundoGodService").start();
    // Meu Mundo (T3, mig 334): poder dos hóspedes que ainda não têm (power NULL).
    // Só as linhas NULL: depois da primeira passada não faz nada. Nunca derruba o boot.
    setTimeout(() => {
      require("./src/services/MeuMundoPowerService")
        .backfill()
        .then((n) => n && console.log(`[mm-power] backfill: ${n} hóspedes`))
        .catch((err) => console.warn("[mm-power] backfill falhou:", err.message));
    }, 15000).unref();
  }
  // Runas v2 F8: aplica a versão da config central de design e confere a cada minuto.
  // No site e no jogo: é cache de configuração (não é job) e as regras dos itens a leem.
  // Os processos de módulo (politica/fitness) não tocam em item do Meu Mundo.
  if (processRoleUtil.runsSite(processRole) || processRoleUtil.runsGame(processRole)) {
    require("./src/services/MeuMundoDesignConfigService").start();
  }

  // Política (PF2): só no processo que serve o módulo — `all`/`site` sem
  // `SPLIT_OUT=politica`, ou o papel `politica`. Os dois têm trava própria no banco.
  if (processRoleUtil.runsModule(processRole, "politica")) {
    // Política (mig 475): importa os dados oficiais (SIDRA em lote, SICONFI
    // cidade a cidade), recalcula retratos e aplica a janela de 5 anos. Sem
    // esta linha a página do município ainda busca sob demanda, mas o ranking
    // fica parado. POLITICS_SWEEPER=off desliga. PF5b: 1×/semana por padrão
    // (`POLITICS_SWEEPER_EVERY_MS`); o relógio do simulador, 1×/dia (00:05 SP).
    require("./src/services/PoliticsService").startSweeper();
    // Relógio do Simulador de Governo (mig 751): avança as sessões e fecha a
    // temporada que acabou. POLITICS_SIM_CLOCK=off desliga.
    require("./src/services/PoliticsSimulatorService").startClock();
  }

  // Fitness (PF3): só no processo que serve o módulo — `all`/`site` sem
  // `SPLIT_OUT=fitness`, ou o papel `fitness`. O webhook de pagamento que confirma
  // `academy_fee` continua no site (é código + banco, não depende daqui).
  if (processRoleUtil.runsModule(processRole, "fitness")) {
    // Sync pull das Gym Provider APIs (catraca+pagamentos, ~10min, cursores em
    // tb_academy). Idempotente por external_id; erro marca sync_status da
    // academia e nunca derruba o boot.
    // PF5b: PADRÃO = só manual (botão do ADM `/admin/academy-payouts/sync/:id` ou
    // do dono); `ACADEMY_SYNC_AUTO=on` liga o varredor automático de novo.
    const moduleSchedule = require("./src/utils/moduleSchedule");
    if (moduleSchedule.academySyncAuto()) require("./src/services/AcademySyncService").startSweeper();
    else bootLog.info("academy_sync.manual_only", {});

    // Catálogo de alimentos (TACO curada): seed idempotente fill-if-absent.
    // Falha não derruba o boot (fitness fica sem catálogo até o próximo deploy).
    const { seedTacoFoods } = require("./scripts/seed-taco");
    seedTacoFoods(require("./src/databases")).catch((err) => console.error("seed TACO falhou:", err.message));

    // Mensalidade de academia pela Freelandoo (mig 310): libera repasses com o
    // holdback vencido e REPETE a baixa/reabertura na API da academia que não
    // respondeu na hora. PF5b: 1×/semana por padrão (`ACADEMY_FEES_EVERY_MS`;
    // `ACADEMY_FEES_SWEEP=off` desliga). A baixa na hora do pagamento continua
    // no webhook; aqui só a repetição de quem falhou e a liberação de repasses.
    const AcademyFeeService = require("./src/services/AcademyFeeService");
    const tickAcademyFees = async () => {
      try {
        const r = await AcademyFeeService.sweep();
        if (r?.released || r?.academy_pending) bootLog.info("academy_fee.sweep", r);
      } catch (err) {
        bootLog.error("academy_fee.scheduler_error", { message: err.message });
      }
    };
    if (moduleSchedule.academyFeesEnabled()) {
      const everyMs = moduleSchedule.envMs("ACADEMY_FEES_EVERY_MS", moduleSchedule.WEEK_MS);
      jobs.every("academy_fees", tickAcademyFees, { firstMs: 11 * 60 * 1000, everyMs });
      bootLog.info("academy_fee.schedule", { every_ms: everyMs });
    }
  }

  // Daqui para baixo, só o site: o processo só do jogo não roda nenhum job do site.
  if (!processRoleUtil.runsSite(processRole)) return;

  // Servidores do jogo S11: o vigia (liga, drena e desliga servidores do jogo pela
  // ocupação). PADRÃO DESLIGADO (MM_VIGIA=off, teto 0): só roda com MM_VIGIA=on|dry,
  // no líder do site. Configuração em src/realtime/gameServerVigia.js.
  {
    const vigiaMod = require("./src/realtime/gameServerVigia");
    const vcfg = vigiaMod.readConfig();
    if (vcfg.invalidMode) bootLog.warn("vigia.modo_invalido", { value: String(process.env.MM_VIGIA), using: "off" });
    if (vcfg.mode !== "off") {
      try {
        // S12: o mesmo adaptador do painel admin (um por processo)
        const adapter = require("./src/realtime/gameServerVigiaAdapters").sharedAdapter(vcfg);
        if (!adapter) throw new Error(`adaptador desconhecido: ${vcfg.adapter}`);
        const NotificationService = require("./src/services/NotificationService");
        const vigia = vigiaMod.createVigia({
          pool: require("./src/databases"),
          adapter,
          cfg: vcfg,
          notify: (a) => NotificationService.notifyMmVigiaAlert({ payload: vigiaMod.alertPayload(a) }),
        });
        jobs.every("mm_vigia", vigia.tick, { firstMs: vcfg.intervalMs, everyMs: vcfg.intervalMs });
        bootLog.info("vigia.ligado", { modo: vcfg.mode, adapter: adapter.name, max: vcfg.max, intervalo_s: vcfg.intervalMs / 1000 });
      } catch (err) {
        bootLog.error("vigia.config_invalida", { message: err && err.message });
      }
    }
  }

  // F4.S1 — worker de mídia (fork): todo ffmpeg/sharp pesado roda fora deste
  // processo, com fila (concorrência 1) + status em media_jobs. Se o worker
  // cair, re-forka com backoff e os uploads caem pro processamento inline.
  const { startMediaWorker } = require("./src/utils/mediaJobs");
  startMediaWorker();

  // Webhook da API de Atendimento: retry de entregas pendentes (backoff
  // 1min→6h, 5 tentativas). Entrega imediata acontece no send; isto é a
  // rede de segurança.
  const WebhookDispatchService = require("./src/services/WebhookDispatchService");
  WebhookDispatchService.startSweeper();

  // Atendimento IA: retry do provisionamento do bot (backoff 1min→6h, 8
  // tentativas). O push imediato acontece no webhook; isto é a rede de
  // segurança pra quando o bot estiver fora do ar.
  const AtendimentoIaProvisionService = require("./src/services/AtendimentoIaProvisionService");
  AtendimentoIaProvisionService.startSweeper();

  // Atendimento com IA (mig 253): a fila de respostas. A mensagem que chega
  // só ENFILEIRA um trabalho — é este worker, à parte, que pergunta ao
  // provedor e responde pelo canal certo.
  //
  // ⚠️ É AQUI QUE O ATENDENTE GANHA VIDA. Sem esta linha nada quebra e nenhum
  // teste fica vermelho: os trabalhos se acumulam em `pending` e os clientes
  // simplesmente nunca são respondidos — a falha mais silenciosa possível
  // deste subsistema, porque a tela do dono continua dizendo que está ligado.
  const AiReplyWorker = require("./src/services/AiReplyWorker");
  AiReplyWorker.start();

  // Feed Interativo F4: a cápsula do tempo. Sem esta linha a cápsula fica
  // 'scheduled' para sempre e ninguém vê erro (mesma lição do AiReplyWorker).
  require("./src/services/FeedInterativoService").startCapsuleWorker();
  // Baú de doação (mig 460): baú parado volta ao sorteio; repasse vencido é liberado.
  require("./src/services/FeedBauService").startSweeper();
  // Freelandoo Ads (mig 461): meta batida / prazo / post fora da régua → fim com crédito.
  require("./src/services/AdsService").startSweeper();

  // WhatsApp oficial de academia (mig 307): re-tenta o repasse ao sistema da
  // academia que falhou na hora. Sem isto, mensagem que pegou o sistema dela
  // fora do ar nunca chega lá — e ninguém vê erro.
  const WhatsappForwardDispatcher = require("./src/services/WhatsappForwardDispatcher");
  WhatsappForwardDispatcher.startSweeper();

  // Prospecção (mig 254): a fila de descoberta e enriquecimento de empresas.
  // A busca da tela lê SEMPRE a base local; quem fala com o OpenStreetMap, com
  // a API de CNPJ e com o site do lead é este worker, à parte.
  //
  // ⚠️ SEM ESTA LINHA NADA QUEBRA E NENHUM TESTE FICA VERMELHO: os trabalhos
  // se acumulam em `pending`, nenhuma empresa é descoberta e a tela fica
  // eternamente dizendo "procurando". Mesma falha silenciosa que o
  // `AiReplyWorker` acima documenta.
  const CompanyWorker = require("./src/services/CompanyWorker");
  CompanyWorker.start();

  // (Política: sweeper e relógio do simulador sobem mais acima, no processo que
  // serve o módulo — PF2.)
  // Eventos (mig 763): puxa as fontes abertas (Mapas Culturais) no intervalo
  // de cada uma. EVENTS_SWEEPER=off desliga.
  require("./src/services/EventsService").startSweeper();

  // (Fitness: sync das academias, seed TACO e repasses sobem mais acima, no
  // processo que serve o módulo — PF3.)

  // Residência (mig 203), degrau 2 do reconhecimento: reivindicação pendente há
  // mais de 7 dias vira "morador não reconhecido" — que NÃO é recusa (a pessoa
  // lê o feed e qualquer co-morador ainda pode reconhecê-la depois). Sem este
  // sweeper, o silêncio dos vizinhos deixaria a pessoa presa em "pendente"
  // para sempre.
  const ResidenceService = require("./src/services/ResidenceService");
  ResidenceService.startSweeper();

  // "Cancelar no fim do ciclo" (mig 251) — a capacidade que só o Stripe tem
  // nativamente. Fora dele, cancelar é IMEDIATO, então a data do ciclo pago é
  // agendada e executada aqui.
  //
  // ⚠️ SEM ESTE SWEEPER A FILA NUNCA ESVAZIA, e o sintoma é o pior possível:
  // a pessoa cancelou, a plataforma disse que cancelou, e o cartão dela segue
  // sendo debitado todo mês — porque quem ia mandar o "pare" era isto.
  const SubscriptionEndService = require("./src/services/SubscriptionEndService");
  SubscriptionEndService.startSweeper();

  // Garantia de 8 dias do trilho de custódia (A5): libera no dia certo, executa a decisão das contestações e
  // avisa quando uma contestação chega ao D-1 sem decisão. Sem esta varredura o dinheiro do vendedor fica travado.
  require("./src/services/payments/EscrowGuard").startSweeper();

  // Comunidade paga no trilho de custódia (A13): tira quem cancelou quando o mês pago acaba, encerra quem não pagou
  // o mês depois da carência e avisa quem tem Pix vencendo. O Asaas não tem "fim do ciclo": sem isto, quem cancelou
  // ficaria para sempre e quem não paga nunca sairia.
  require("./src/services/CommunityMembershipService").startEscrowSweeper();

  // Habitualidade do vendedor pessoa física (Projeto B, B9): de hora em hora grava quem passou do limite do
  // mês e, se o aviso estiver ligado no painel fiscal, avisa o vendedor uma vez.
  require("./src/services/finance/HabitualityService").startSweeper();

  // Emissão automática de NFS-e pelo Emissor Nacional (Projeto B, B11): a cada 5 min emite as notas pendentes e
  // cancela as estornadas. Não faz nada com a chave `nfse_emissao_automatica` desligada (nasce assim), sem
  // certificado/prestador completos ou fora de NFSE_AMBIENTE=producao.
  require("./src/services/finance/nfse/NfseEmissionService").startSweeper();

  // Painel de Arquitetura: carrega o manifesto (scan carimbado com git) para
  // dentro de arch_functions. Idempotente, preserva curadoria do admin e nunca
  // derruba o boot. No-op se o manifesto ainda não existe.
  const ArchitectureService = require("./src/services/ArchitectureService");
  setTimeout(() => ArchitectureService.syncOnBoot(), 5 * 1000);

  // Retenção dos logs de rota (arch_route_logs): purga > 30 dias. Roda 6 min
  // após o boot e a cada 24h, pra tabela não crescer indefinidamente.
  const ARCH_LOG_RETENTION_DAYS = Number(process.env.ARCH_LOG_RETENTION_DAYS) || 30;
  const tickArchLogRetention = async () => {
    try {
      const result = await ArchitectureService.purgeLogs(ARCH_LOG_RETENTION_DAYS);
      if (result?.purged) bootLog.info("arch_logs.purged", result);
    } catch (err) {
      bootLog.error("arch_logs.retention_error", { message: err.message });
    }
  };
  jobs.every("arch_log_retention", tickArchLogRetention, { firstMs: 6 * 60 * 1000, everyMs: 24 * 60 * 60 * 1000 });

  // Scheduler do ranking: checa e recalcula a cada 2 horas.
  const pool = require("./src/databases");
  const RankingStorage = require("./src/storages/RankingStorage");
  const SellerBalanceStorage = require("./src/storages/SellerBalanceStorage");
  const TWO_HOURS = 2 * 60 * 60 * 1000;
  const tickRanking = async () => {
    try {
      const result = await RankingStorage.runScheduledRecalculate(pool);
      if (!result.skipped) bootLog.info("ranking.auto_recalculated", result);
    } catch (err) {
      bootLog.error("ranking.scheduler_error", { message: err.message });
    }
  };
  // Primeira checagem 2 min após o boot, depois a cada 2 horas.
  jobs.every("ranking", tickRanking, { firstMs: 2 * 60 * 1000, everyMs: TWO_HOURS });

  // Job CDC: libera saldos do vendedor cujo holdback de 8 dias venceu.
  const tickSellerBalances = async () => {
    try {
      const rows = await SellerBalanceStorage.releaseDue(pool);
      if (rows.length) bootLog.info("seller_balance.released", { count: rows.length });
    } catch (err) {
      bootLog.error("seller_balance.scheduler_error", { message: err.message });
    }
  };
  jobs.every("seller_balances", tickSellerBalances, { firstMs: 3 * 60 * 1000, everyMs: TWO_HOURS });

  // Job CDC: libera payouts de booking (agendamentos) E os splits de clan
  // (serviço/curso) após o holdback de 8 dias. O releaseDue de clan existia mas
  // nunca era agendado — o Saldo dos membros ficava preso em "aguardando"
  // (projeto PayDebug, D2).
  const BookingPayoutStorage = require("./src/storages/BookingPayoutStorage");
  const ClanPayoutStorage = require("./src/storages/ClanPayoutStorage");
  const BookingPayoutService = require("./src/services/BookingPayoutService");
  const tickBookingPayouts = async () => {
    try {
      const rows = await BookingPayoutStorage.releaseDue(pool);
      if (rows.length) bootLog.info("booking_payouts.released", { count: rows.length });
    } catch (err) {
      bootLog.error("booking_payouts.scheduler_error", { message: err.message });
    }
    try {
      const clanRows = await ClanPayoutStorage.releaseDue(pool);
      if (clanRows.length) bootLog.info("clan_payouts.released", { count: clanRows.length });
    } catch (err) {
      bootLog.error("clan_payouts.scheduler_error", { message: err.message });
    }
    try {
      const recon = await BookingPayoutService.reconcileMissing();
      if (recon?.created) bootLog.info("booking_payouts.reconciled", recon);
    } catch (err) {
      bootLog.error("booking_payouts.reconcile_error", { message: err.message });
    }
  };
  jobs.every("booking_payouts", tickBookingPayouts, { firstMs: 5 * 60 * 1000, everyMs: TWO_HOURS });

  // Job: expira bookings pending_payment abandonados (checkout nunca pago) para
  // liberar o horário da agenda. Janela generosa (env, default 24h) por causa
  // do Pix — o sinal preciso é o checkout.session.expired no webhook; este é a
  // rede de segurança. Roda 6 min após boot e a cada 2h (projeto PayDebug, D2).
  const BookingStorage = require("./src/storages/BookingStorage");
  const BOOKING_EXPIRE_MIN = Number(process.env.BOOKING_PENDING_EXPIRE_MIN) || 1440;
  const tickExpireBookings = async () => {
    try {
      const rows = await BookingStorage.expireStaleBookings(pool, BOOKING_EXPIRE_MIN);
      if (rows.length) bootLog.info("bookings.expired", { count: rows.length });
    } catch (err) {
      bootLog.error("bookings.expire_scheduler_error", { message: err.message });
    }
  };
  jobs.every("expire_bookings", tickExpireBookings, { firstMs: 6 * 60 * 1000, everyMs: TWO_HOURS });

  // Job: lembrete de horário (anti-no-show). Varre bookings confirmados dentro
  // da janela de antecedência do subperfil (reminder_hours_before, default 24h)
  // ainda sem lembrete e dispara e-mail ao cliente com link de confirmação.
  // Roda 8 min após boot e a cada 30 min.
  const BookingReminderService = require("./src/services/BookingReminderService");
  const tickBookingReminders = async () => {
    try {
      const result = await BookingReminderService.runDue();
      if (result?.sent || result?.skipped) bootLog.info("booking_reminders.run", result);
    } catch (err) {
      bootLog.error("booking_reminders.scheduler_error", { message: err.message });
    }
  };
  jobs.every("booking_reminders", tickBookingReminders, { firstMs: 8 * 60 * 1000, everyMs: 30 * 60 * 1000 });

  // Job: DELIVERY entre vizinhos (mig 248). Dois varredores no mesmo tique,
  // porque eles guardam as duas pontas do tempo da corrida:
  //
  //  (1) chamado ABERTO que ninguém pegou morre sozinho (2h na comida, 24h no
  //      resto). ⚠️ E morre SEM COBRAR NINGUÉM — a cobrança só nasce no aceite.
  //  (2) chamado ENTREGUE e não confirmado dentro do prazo conclui sozinho e
  //      vira saldo. ⚠️ É ele que fecha a fraude de quem recebe a encomenda e
  //      nunca confirma para não pagar: sem prazo, o repasse dependeria da boa
  //      vontade de quem já ficou com a coisa.
  //
  // A cada 10 min, e não a cada 2h: a comida expira em 2h, e varrer de duas em
  // duas horas deixaria um chamado morto de pé por até o dobro do tempo de
  // vida dele.
  const CommunityDeliveryService = require("./src/services/CommunityDeliveryService");
  const TEN_MIN = 10 * 60 * 1000;
  const tickDelivery = async () => {
    try {
      const a = await CommunityDeliveryService.sweepExpired();
      const b = await CommunityDeliveryService.sweepConfirmations();
      if (a?.expired || b?.completed) {
        bootLog.info("delivery.sweep", { expired: a?.expired || 0, completed: b?.completed || 0 });
      }
    } catch (err) {
      bootLog.error("delivery.scheduler_error", { message: err.message });
    }
  };
  jobs.every("delivery", tickDelivery, { firstMs: 4 * 60 * 1000, everyMs: TEN_MIN });

  // Job: VENDA NA VITRINE (mig 249). Também dois varredores no mesmo tique:
  //
  //  (1) entregue e não confirmado no prazo → conclui sozinho. Sem ele, o
  //      repasse dependeria da boa vontade de quem já ficou com a mercadoria.
  //  (2) HOLDBACK vencido → o repasse do vendedor vira saldo sacável.
  //      ⚠️ Ele PULA o que está em DISPUTA: liberar o dinheiro de uma briga
  //      aberta porque o prazo bateu seria decidir a favor do vendedor por
  //      decurso, e a disputa viraria um formulário que não segura nada.
  //
  // De hora em hora basta: aqui os prazos são de DIAS (7 para confirmar, 8 de
  // holdback), ao contrário do delivery, onde a comida expira em 2h.
  const CommunityListingOrderService = require("./src/services/CommunityListingOrderService");
  const ONE_HOUR = 60 * 60 * 1000;
  const tickListingOrders = async () => {
    try {
      const r = await CommunityListingOrderService.sweep();
      if (r?.completed || r?.released) bootLog.info("listing_order.sweep", r);
    } catch (err) {
      bootLog.error("listing_order.scheduler_error", { message: err.message });
    }
  };
  jobs.every("listing_orders", tickListingOrders, { firstMs: 9 * 60 * 1000, everyMs: ONE_HOUR });


  // Job: bancos conectados na Carteira (mig 462). Pausa o auto-sync de quem
  // perdeu o acesso ou não abre a Carteira há 30 dias (a Malvo cobra por item
  // atualizado no mês), desconecta quem passou da carência e relê quem ficou
  // sem sincronizar (webhook perdido). 9 min após o boot e a cada 6 h.
  const BankConnectionService = require("./src/services/BankConnectionService");
  const tickBankSweep = async () => {
    try {
      const r = await BankConnectionService.sweep();
      if (r && (r.paused || r.removed || r.resynced)) bootLog.info("banks.sweep", r);
    } catch (err) {
      bootLog.error("banks.sweep_error", { message: err.message });
    }
  };
  jobs.every("bank_sweep", tickBankSweep, { firstMs: 9 * 60 * 1000, everyMs: 6 * 60 * 60 * 1000 });

  // Job: reconciliação de pagamentos — para webhooks perdidos, cruza pendentes
  // antigos com o estado real da session no Stripe e re-entrega os que já foram
  // pagos. Roda 7 min após boot e a cada 2h (projeto PayDebug, D6).
  const PaymentReconciliationService = require("./src/services/PaymentReconciliationService");
  const tickPaymentReconcile = async () => {
    try {
      const result = await PaymentReconciliationService.run();
      if (result?.recovered) bootLog.info("payments.reconciled", result);
    } catch (err) {
      bootLog.error("payments.reconcile_scheduler_error", { message: err.message });
    }
  };
  jobs.every("payment_reconcile", tickPaymentReconcile, { firstMs: 7 * 60 * 1000, everyMs: TWO_HOURS });

  // Job: compra etiqueta no Melhor Envio para pedidos pagos cuja compra
  // inicial (no webhook) falhou. Roda 4 min após boot e a cada 30 min.
  const ProfileProductOrderService = require("./src/services/ProfileProductOrderService");
  const HALF_HOUR = 30 * 60 * 1000;
  const tickLabels = async () => {
    try {
      const result = await ProfileProductOrderService.processPendingLabels();
      if (result.processed) bootLog.info("labels.retry", result);
    } catch (err) {
      bootLog.error("labels.scheduler_error", { message: err.message });
    }
  };
  jobs.every("labels", tickLabels, { firstMs: 4 * 60 * 1000, everyMs: HALF_HOUR });

  // Snapshot de mercado (Wallet): puxa ações/cotações de fontes externas
  // (brapi.dev + CoinGecko) e guarda em tb_market_snapshot. Roda NO BACKEND
  // pra que o Vercel só leia o cache — nunca chame API externa por request.
  // 1 min após boot, depois a cada 15 min.
  const MarketService = require("./src/services/MarketService");
  const FIFTEEN_MIN = 15 * 60 * 1000;
  const tickMarket = async () => {
    try {
      const result = await MarketService.refresh();
      if (result?.updated) bootLog.info("market.refreshed", result);
    } catch (err) {
      bootLog.error("market.scheduler_error", { message: err.message });
    }
  };
  jobs.every("market", tickMarket, { firstMs: 20 * 1000, everyMs: FIFTEEN_MIN });

  // Manchetes de economia/política (Wallet): RSS público (InfoMoney/G1), sem
  // chave. Roda 2 min após boot, depois a cada 30 min. Purga > 7 dias.
  const NewsService = require("./src/services/NewsService");
  const tickNews = async () => {
    try {
      const result = await NewsService.refresh();
      if (result?.upserted) bootLog.info("market_news.refreshed", result);
    } catch (err) {
      bootLog.error("market_news.scheduler_error", { message: err.message });
    }
  };
  jobs.every("news", tickNews, { firstMs: 25 * 1000, everyMs: HALF_HOUR });

  // Job diário: reseta histórico do Chat ao Vivo (Global + Máquinas) toda
  // meia-noite de São Paulo. Apaga tb_chat_message, tb_chat_report,
  // tb_chat_moderation_result e tb_chat_presence. Mantém salas, settings
  // e reputação por usuário. Não há objetos em R2 — chat ao vivo é texto-only.
  // Job: retenção da ferramenta /comprimir. Apaga objetos de temp-compress/ no
  // R2 com mais de 3h — rede de segurança caso o lifecycle do bucket não esteja
  // configurado ou só expire por dia. Roda 10 min após boot e a cada 1h.
  const presignCompress = require("./src/integrations/r2/presignCompressUpload");
  const CompressJobStorage = require("./src/storages/CompressJobStorage");
  const tickCompressSweep = async () => {
    try {
      const result = await presignCompress.sweepExpired();
      if (result?.deleted) bootLog.info("compress.swept", result);
    } catch (err) {
      bootLog.error("compress.sweep_error", { message: err.message });
    }
    try {
      const purge = await CompressJobStorage.purgeOld();
      if (purge?.purged) bootLog.info("compress.jobs_purged", purge);
    } catch (err) {
      bootLog.error("compress.jobs_purge_error", { message: err.message });
    }
  };
  jobs.every("compress_sweep", tickCompressSweep, { firstMs: 10 * 60 * 1000, everyMs: 60 * 60 * 1000 });

  // Job: avisos de expiração no sino (assinatura/premium/manifestação a vencer
  // em até 3 dias). Roda no backend (não é polling do front) 9 min após boot e
  // a cada 12h. Dedupe por índice (mig 152) evita reenvio do mesmo aviso.
  const NotificationService = require("./src/services/NotificationService");
  const tickExpiringSweep = async () => {
    try {
      const result = await NotificationService.sweepExpiring(3);
      if (result?.sent) bootLog.info("notifications.expiring_sent", result);
    } catch (err) {
      bootLog.error("notifications.expiring_error", { message: err.message });
    }
  };
  jobs.every("expiring_sweep", tickExpiringSweep, { firstMs: 9 * 60 * 1000, everyMs: 12 * 60 * 60 * 1000 });

  const ChatStorage = require("./src/storages/ChatStorage");
  const SP_TZ = "America/Sao_Paulo";
  const msUntilNextMidnightSP = () => {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: SP_TZ,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(new Date());
    const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
    const secSinceMidnight = get("hour") * 3600 + get("minute") * 60 + get("second");
    let ms = (86400 - secSinceMidnight) * 1000;
    // Buffer mínimo de 30s pra evitar laço apertado se relógio bater 00:00 exato
    if (ms < 30_000) ms += 86_400_000;
    return ms;
  };
  const tickChatDailyReset = async () => {
    try {
      const counts = await ChatStorage.dailyReset(pool);
      bootLog.info("chat.daily_reset", counts);
    } catch (err) {
      bootLog.error("chat.daily_reset_error", { message: err.message });
    }
  };
  // Reagenda sempre (mesmo com erro ou fora da líder): tenta de novo amanhã.
  const scheduleChatReset = () =>
    jobs.later("chat_daily_reset", tickChatDailyReset, msUntilNextMidnightSP(), scheduleChatReset);
  scheduleChatReset();
  bootLog.info("chat.daily_reset_scheduled", {
    next_run_ms: msUntilNextMidnightSP(),
    tz: SP_TZ,
  });
});

// Slice 7 (vídeo de curso): uploads até 100MB podem demorar minutos em
// conexões lentas. Padrão do Node é 0 (sem timeout) em versões recentes
// mas Express historicamente coloca 120s. Subimos explicitamente para
// 15 min e desativamos requestTimeout para o body parse não cortar no meio.
// Railway tem proxy próprio (~5min) — quando virar gargalo, migrar para
// worker queue / upload direto R2 (presigned).
// Auditoria global G-03: 0 (sem limite) deixava uma conexão que manda o corpo a conta-gotas
// presa para sempre. 16 min cobre o upload lento de 100 MB e ainda passa do corte do proxy
// do Railway (~5 min); WebSocket já atualizado não é afetado por este limite.
server.requestTimeout = 16 * 60 * 1000;
server.headersTimeout = 16 * 60 * 1000;
server.keepAliveTimeout = 15 * 60 * 1000;
server.timeout = 15 * 60 * 1000;

gracefulShutdown.install({
  server,
  steps: [
    { name: "jobs", run: () => jobs.stop() },
    { name: "game_server", run: () => (gameServer ? gameServer.stop() : undefined) },
    {
      name: "game_bridge",
      run: async () => {
        await gameBridge.flush().catch(() => {});
        await Promise.all(bridgeListeners.map((l) => l.stop()));
      },
    },
    {
      name: "socket.io",
      run: () => new Promise((resolve) => {
        const io = realtime.getIo && realtime.getIo();
        if (!io) return resolve();
        io.close(() => resolve());
      }),
    },
  ],
  afterClose: [{ name: "db_pool", run: () => require("./src/databases").end() }],
});
