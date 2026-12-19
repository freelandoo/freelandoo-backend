const authRoutes = require("./auth.routes");
const cspReportRoutes = require("./cspReport.routes");
const addressRoutes = require("./address.routes");
const socialMediaRoutes = require("./socialmedia.routes");
const usersRoutes = require("./users.routes");
const searchRoutes = require("./search.routes");
const stripeRoutes = require("./stripe.routes");
const annualFeeAdminRoutes = require("./annualFeeAdmin.routes");
const publicPricingRoutes = require("./publicPricing.routes");
const roleRoutes = require("./roles.routes");
const legalDocumentsRoutes = require("./legalDocuments.routes");
const profileRoutes = require("./profile.routes");
const categoryRoutes = require("./category.routes");
const socialMediaPublicRoutes = require("./socialmediaPublic.routes");
const portfolioRoutes = require("./portfolio.routes");
const couponRoutes = require("./coupon.routes");
const itensRoutes = require("./itens.routes");
const checkoutRoutes = require("./checkout.routes");
const orderRoutes = require("./order.routes");
const affiliateRoutes = require("./affiliate.routes");
const myNfseRoutes = require("./myNfse.routes");
const affiliateAdminRoutes = require("./affiliateAdmin.routes");
const enxameRoutes = require("./enxame.routes");
const enxameAdminRoutes = require("./enxameAdmin.routes");
const couponAdminRoutes = require("./couponAdmin.routes");
const adminUsersRoutes = require("./adminUsers.routes");
const bookingRoutes = require("./booking.routes");
const bookingPublicRoutes = require("./bookingPublic.routes");
const profilePublicRoutes = require("./profilePublic.routes");
const portfolioPublicRoutes = require("./portfolioPublic.routes");
const profileServiceRoutes = require("./profileService.routes");
const profileServicePublicRoutes = require("./profileServicePublic.routes");
const profileProductRoutes = require("./profileProduct.routes");
const profileProductPublicRoutes = require("./profileProductPublic.routes");
const profileProductOrderRoutes = require("./profileProductOrder.routes");
const productCollectionRoutes = require("./productCollection.routes");
const storeCartRoutes = require("./storeCart.routes");
const rankingRoutes = require("./ranking.routes");
const adminRankingRoutes = require("./adminRanking.routes");
const clanRoutes = require("./clan.routes");
const clanPublicRoutes = require("./clanPublic.routes");
const communityRoutes = require("./community.routes");
const vitrinesRoutes = require("./vitrines.routes");
const socialSafetyRoutes = require("./socialSafety.routes");
const communityPublicRoutes = require("./communityPublic.routes");
const prospectRoutes = require("./prospect.routes");
const prospectAdminRoutes = require("./prospectAdmin.routes");
const condoRoutes = require("./condo.routes");
const residenceRoutes = require("./residence.routes");
const neighborhoodRoutes = require("./neighborhood.routes");
const spacesRoutes = require("./spaces.routes");
const cityRoutes = require("./city.routes");
const platformAvatarRoutes = require("./platformAvatar.routes");
const gameProfileRoutes = require("./gameProfile.routes");
const financeRoutes = require("./finance.routes");
const whatsappRoutes = require("./whatsapp.routes");
const planRoutes = require("./plan.routes");
const bookingFeeAdminRoutes = require("./bookingFeeAdmin.routes");
const communityCommerceAdminRoutes = require("./communityCommerceAdmin.routes");
const academyFeeAdminRoutes = require("./academyFeeAdmin.routes");
const bookingFeePublicRoutes = require("./bookingFeePublic.routes");
const serviceRequestRoutes = require("./serviceRequest.routes");
const portfolioFeedRoutes = require("./portfolioFeed.routes");
const entityFollowRoutes = require("./entityFollow.routes");
const conversationRoutes = require("./conversation.routes");
const apiConnectionRoutes = require("./apiConnection.routes");
const dataApiConnectionRoutes = require("./dataApiConnection.routes");
const extRoutes = require("./ext.routes");
const extDataRoutes = require("./extData.routes");
const adminXpRoutes = require("./adminXp.routes");
const xpRoutes = require("./xp.routes");
const engagementRoutes = require("./engagement.routes");
const polenRoutes = require("./polen.routes");
const adminPolenRoutes = require("./adminPolen.routes");
const meuMundoAdminRoutes = require("./meuMundoAdmin.routes");
const meuMundoPublicRoutes = require("./meuMundoPublic.routes");
const meuMundoArcadeRoutes = require("./meuMundoArcade.routes");
const meuMundoServersRoutes = require("./meuMundoServers.routes");
const meuMundoServersAdminRoutes = require("./meuMundoServersAdmin.routes");
const adminWhatsappRoutes = require("./adminWhatsapp.routes");
const manifestationRoutes = require("./manifestation.routes");
const manifestationAdminRoutes = require("./manifestationAdmin.routes");
const liveAdminRoutes = require("./liveAdmin.routes");
const liveRoutes = require("./live.routes");
const liveClusterRoutes = require("./liveCluster.routes");
const liveClusterAdminRoutes = require("./liveClusterAdmin.routes");
const fraudAdminRoutes = require("./fraudAdmin.routes");
const accountingAdminRoutes = require("./accountingAdmin.routes");
const fiscalAdminRoutes = require("./fiscalAdmin.routes");
const polenProductsRoutes = require("./polenProducts.routes");
const polenProductsAdminRoutes = require("./polenProductsAdmin.routes");
const xpBoostRoutes = require("./xpBoost.routes");
const tourSettingsAdminRoutes = require("./tourSettingsAdmin.routes");
const premiumRoutes = require("./premium.routes");
const premiumAdminRoutes = require("./premiumAdmin.routes");
const coursesRoutes = require("./courses.routes");
const coursesPublicRoutes = require("./coursesPublic.routes");
const onboardingRoutes = require("./onboarding.routes");
const userAccountPortfolioRoutes = require("./userAccountPortfolio.routes");
const userAccountSocialMediaRoutes = require("./userAccountSocialMedia.routes");
const userFeaturePrefRoutes = require("./userFeaturePref.routes");
const verificationRoutes = require("./verification.routes");
const userQuickPillsRoutes = require("./userQuickPills.routes");
const userPublicRoutes = require("./userPublic.routes");
const portfolioCommentRoutes = require("./portfolioComment.routes");
const storyRoutes = require("./storyRoutes");
const storyPublicRoutes = require("./storyPublicRoutes");
const beeRoutes = require("./beeRoutes");
const compressRoutes = require("./compressRoutes");
const notificationRoutes = require("./notificationRoutes");
const chatRoutes = require("./chatRoutes");
const supervisionRoutes = require("./supervision.routes");
const sellerBalanceRoutes = require("./sellerBalance.routes");
const chatModerationAdminRoutes = require("./chatModerationAdmin.routes");
const bookingPayoutRoutes = require("./bookingPayout.routes");
const productCategoryRoutes = require("./productCategory.routes");
const productCategoryAdminRoutes = require("./productCategoryAdmin.routes");
const productRequestRoutes = require("./productRequest.routes");
const courseRequestRoutes = require("./courseRequest.routes");
const storeModerationAdminRoutes = require("./storeModerationAdmin.routes");
const storePricePreviewRoutes = require("./storePricePreview.routes");
const bookmarkRoutes = require("./bookmark.routes");
const feedInterativoRoutes = require("./feedInterativo.routes");
const pathsRoutes = require("./paths.routes");
const feedBauAdminRoutes = require("./feedBauAdmin.routes");
const impulsosRoutes = require("./impulsos.routes");
const consentRoutes = require("./consent.routes");
const siteAssetRoutes = require("./siteAsset.routes");
const siteAssetAdminRoutes = require("./siteAssetAdmin.routes");
const siteTextRoutes = require("./siteText.routes");
const siteTextAdminRoutes = require("./siteTextAdmin.routes");
const earningsRoutes = require("./earnings.routes");
const recebimentosRoutes = require("./recebimentos.routes");
const mpConnectRoutes = require("./mpConnect.routes");
const escrowAdminRoutes = require("./escrowAdmin.routes");
const meiRoutes = require("./mei.routes");
const bookingReminderRoutes = require("./bookingReminder.routes");
const postReportsRoutes = require("./postReports.routes");
const countriesRoutes = require("./countries.routes");
const regionRoutes = require("./region.routes");
const navCountsRoutes = require("./navCounts.routes");
const userTourProgressRoutes = require("./userTourProgress.routes");
const meOfferingsRoutes = require("./meOfferings.routes");
const monetizationIntentRoutes = require("./monetizationIntent.routes");
const audioLibraryRoutes = require("./audioLibrary.routes");
const audioLibraryAdminRoutes = require("./audioLibraryAdmin.routes");
const managedSiteAdminRoutes = require("./managedSiteAdmin.routes");
const casaPublicRoutes = require("./casaPublic.routes");
const casaAdminRoutes = require("./casaAdmin.routes");
const blogRoutes = require("./blog.routes");
const blogAdminRoutes = require("./blogAdmin.routes");
const architectureAdminRoutes = require("./architectureAdmin.routes");
const marketRoutes = require("./market.routes");
const marketReportRoutes = require("./marketReport.routes");
const walletFinanceRoutes = require("./walletFinance.routes");
// Bancos conectados na Carteira (mig 462).
const walletBanksRoutes = require("./walletBanks.routes");
const paymentOpsRoutes = require("./paymentOps.routes");
const featureFlagRoutes = require("./featureFlag.routes");
const featureFlagAdminRoutes = require("./featureFlagAdmin.routes");
const vaquinhaRoutes = require("./vaquinha.routes");
const vaquinhaAdminRoutes = require("./vaquinhaAdmin.routes");
const atendimentoIaRoutes = require("./atendimentoIa.routes");
const atendimentoIaAdminRoutes = require("./atendimentoIaAdmin.routes");
const aiAdminRoutes = require("./aiAdmin.routes");
const aiKnowledgeRoutes = require("./aiKnowledge.routes");
const academyRoutes = require("./academy.routes");
const partnerRoutes = require("./partner.routes");
const academyOnboardingRoutes = require("./academyOnboarding.routes");
const fitnessRoutes = require("./fitness.routes");
const politicsRoutes = require("./politics.routes");
const eventsRoutes = require("./events.routes");
const workoutRoutes = require("./workout.routes");
const functionStoreRoutes = require("./functionStore.routes");
const functionStoreAdminRoutes = require("./functionStoreAdmin.routes");
const classificacaoRoutes = require("./classificacao.routes");
const { runsSite, runsGame, runsModule, SPLIT_MODULES } = require("../utils/processRole");
const { splitOutUnavailable } = require("../middlewares/splitOutUnavailable");

// Rotas do jogo (Meu Mundo): sobem no processo de jogo (`PROCESS_ROLE=game`) e no
// processo único (`all`); o processo só do site (`site`) não as monta.
function mountGameRoutes(app) {
  app.use("/meu-mundo/admin", meuMundoAdminRoutes);
  app.use("/meu-mundo/public", meuMundoPublicRoutes);
}

// Política (PF2): no processo que serve o módulo, as rotas de verdade; no site com
// `SPLIT_OUT=politica`, um 503 explicado (nunca 404 silencioso). Com a URL do
// serviço setada, o `splitOutProxy` (PF4, em app.js) encaminha antes de chegar aqui.
const POLITICS_PATHS = Object.freeze(["/politics"]);
function mountPolitics(app, role, env) {
  app.use(POLITICS_PATHS[0], runsModule(role, "politica", env) ? politicsRoutes : splitOutUnavailable("politica"));
}

// Fitness (PF3): mesmas três posições de montagem de hoje, para a ordem não mudar
// (o academyRoutes, em "/", intercepta com `requireFeature("fitness_academias")`
// tudo o que chega até ele). No site com `SPLIT_OUT=fitness`, cada posição vira um
// 503 explicado SÓ nos caminhos do Fitness — nada de "/" engolindo o resto.
// Com `FITNESS_SERVICE_URL`, o `splitOutProxy` (PF4) encaminha antes daqui.
const FITNESS_ROOT_PATHS = Object.freeze([
  "/academies",
  "/me/academies",
  "/me/academy-memberships",
  "/me/training-queue",
]);
const FITNESS_PATHS = Object.freeze([
  "/partner/v1",
  "/academy-onboarding",
  "/admin/academy-payouts",
  ...FITNESS_ROOT_PATHS,
  "/fitness",
  "/workouts",
]);

// Portas que não dependem da flag fitness_academias: montadas CEDO (antes de
// qualquer roteador em "/" que intercepte).
function mountFitnessEarly(app, role, env) {
  if (runsModule(role, "fitness", env)) {
    app.use("/partner/v1", partnerRoutes);
    app.use("/academy-onboarding", academyOnboardingRoutes);
  } else {
    app.use(["/partner/v1", "/academy-onboarding"], splitOutUnavailable("fitness"));
  }
}

// Repasses das mensalidades de academia pagas pela Freelandoo (mig 310).
function mountFitnessAdmin(app, role, env) {
  app.use("/admin/academy-payouts", runsModule(role, "fitness", env) ? academyFeeAdminRoutes : splitOutUnavailable("fitness"));
}

// Fitness & Academias (paths absolutos no próprio router: /academies + /me/*).
function mountFitnessMain(app, role, env) {
  if (runsModule(role, "fitness", env)) {
    app.use("/", academyRoutes);
    app.use("/fitness", fitnessRoutes);
    app.use("/workouts", workoutRoutes);
  } else {
    app.use([...FITNESS_ROOT_PATHS, "/fitness", "/workouts"], splitOutUnavailable("fitness"));
  }
}

const mountRoutes = (app, { role = "all", env = process.env } = {}) => {
  app.get("/health", (req, res) => {
    res.json({ status: "ok" });
  });
  // Prontidão (auditoria global F6a): 503 enquanto o processo desliga, para o
  // balanceador parar de mandar tráfego. `/health` segue dizendo só "vivo".
  app.get("/ready", (req, res) => {
    if (require("../utils/gracefulShutdown").isDraining()) {
      return res.status(503).json({ status: "draining" });
    }
    return res.json({ status: "ready" });
  });

  // Processo de um módulo separado (PF2): `/health`, `/ready` e as rotas daquele
  // módulo, nada mais (o login continua no site; aqui o JWT é o mesmo).
  if (SPLIT_MODULES.includes(role)) {
    if (role === "politica") mountPolitics(app, role, env);
    if (role === "fitness") {
      mountFitnessEarly(app, role, env);
      mountFitnessAdmin(app, role, env);
      mountFitnessMain(app, role, env);
    }
    return;
  }

  // Lista de servidores do jogo (S5): em todos os papéis — a tela vem antes de o
  // jogador escolher um servidor, então o site também responde.
  app.use("/meu-mundo/servers", meuMundoServersRoutes);
  // Convidado do Arcade (mig 786): também em todos — ele chega só com o código, sem servidor.
  app.use("/meu-mundo/arcade", meuMundoArcadeRoutes);

  // Processo só do jogo: `/health`, `/ready` e as rotas do Meu Mundo; nada do site.
  if (!runsSite(role)) {
    mountGameRoutes(app);
    return;
  }

  // A4 (CSP): relatórios de violação da CSP do front (agregados) e a leitura do admin
  app.use("/csp-report", cspReportRoutes.report);
  app.use("/admin/csp-reports", cspReportRoutes.admin);
  // Servidores do jogo S12: painel admin (lista, ligar, drenar, desligar, vagas)
  app.use("/admin/meu-mundo/servers", meuMundoServersAdminRoutes);
  app.use("/auth", authRoutes);
  app.use("/address", addressRoutes);
  // Antes de /users: rota mais específica (redes do perfil-conta do user)
  app.use("/users/me/social-media", userAccountSocialMediaRoutes);
  app.use("/users/me/features", userFeaturePrefRoutes);
  app.use("/users/me/quick-pills", userQuickPillsRoutes);
  app.use("/users", usersRoutes);
  // Bloqueio entre usuários + revisão de denúncia de DM (mig 283). CEDO de
  // propósito: roteadores montados em "/" mais abaixo (ex.: academias) fazem
  // `router.use(requireFeature(...))`, que intercepta QUALQUER caminho que
  // chegue até eles — com a flag deles desligada, estas rotas dariam 403.
  app.use("/me/blocks", socialSafetyRoutes.blocks);
  // API de parceiro de academia + modal de aceite da conta vinda de academia
  // (mig 296). CEDO pelo mesmo motivo das rotas acima: o academyRoutes, em
  // "/", intercepta tudo com a flag fitness_academias — e estas duas portas
  // não dependem dela (ver middlewares/partnerAuth.js).
  // Plataforma Política (migs 474/475). CEDO pelo mesmo motivo: o academyRoutes
  // em "/" interceptaria /politics com a flag fitness_academias desligada.
  // O feed é a máquina de comunidade; aqui moram residência, observatório,
  // ranking de indicadores e o simulador.
  mountPolitics(app, role, env);
  // Eventos (mig 763): cedo pelo mesmo motivo da Política.
  app.use("/events", eventsRoutes);
  mountFitnessEarly(app, role, env);
  app.use("/admin/message-reports", socialSafetyRoutes.adminReports);
  app.use("/stripe", stripeRoutes);
  app.use("/admin/annual-fee", annualFeeAdminRoutes);
  app.use("/public", publicPricingRoutes);
  app.use("/search", searchRoutes);
  app.use("/role", roleRoutes);
  app.use("/legalDocuments", legalDocumentsRoutes);
  app.use("/profile", profileRoutes);
  app.use("/profile/:id_profile/social-media", socialMediaRoutes);
  app.use("/profile/:id_profile/portfolio", portfolioRoutes);
  app.use("/categories", categoryRoutes);
  app.use("/social-media", socialMediaPublicRoutes);
  app.use("/coupon", couponRoutes);
  app.use("/itens", itensRoutes);
  app.use("/checkout", checkoutRoutes);
  app.use("/order", orderRoutes);
  app.use("/me/affiliate", affiliateRoutes);
  // "Minhas notas fiscais" (Projeto B, B12). Antes do app.use("/me", ...) genérico.
  app.use("/me/nfse", myNfseRoutes);
  // Relatório de mercado local (mig 269). Base própria: ver o cabeçalho da rota.
  app.use("/local-market", marketReportRoutes);
  // Selo verificado (mig 268). Antes do app.use("/me", ...) genérico.
  app.use("/me/verification", verificationRoutes.me);
  app.use("/admin/verification", verificationRoutes.admin);
  app.use("/admin/affiliate", affiliateAdminRoutes);
  app.use("/enxames", enxameRoutes);
  app.use("/admin", enxameAdminRoutes);
  app.use("/admin/coupons", couponAdminRoutes);
  app.use("/admin", adminUsersRoutes);
  app.use("/profile", bookingRoutes);
  app.use("/profile/:id_profile/services", profileServiceRoutes);
  app.use("/profile/:id_profile/products", profileProductRoutes);
  // Coleções da Loja + carrinho de convidado (mig 271).
  app.use("/profile/:id_profile/product-collections", productCollectionRoutes);
  app.use("/store-carts", storeCartRoutes);
  app.use("/me", profileProductOrderRoutes);
  app.use("/public/profile", bookingPublicRoutes);
  app.use("/public/profile", profileServicePublicRoutes);
  app.use("/public/profile", profileProductPublicRoutes);
  app.use("/public/creator", profilePublicRoutes);
  app.use("/public", portfolioPublicRoutes);
  app.use("/ranking", rankingRoutes);
  app.use("/admin", adminRankingRoutes);
  app.use("/clans", clanRoutes);
  app.use("/public/clans", clanPublicRoutes);
  // Comunidades: auth ANTES da pública no mesmo base — /eligibility (auth GET)
  // não pode ser engolido por GET /:id_profile da pública.
  // A2/A4 (mig 338): /me/needs, /debts, /admin/debts e as abas Empregos e
  // Dívidas (/communities/:id/jobs|debts). ANTES das comunidades para não
  // depender da contagem de segmentos de outro arquivo.
  app.use("/", vitrinesRoutes);
  app.use("/communities", communityRoutes);
  // Prospecção (mig 254): `/communities/:id_profile/leads/*`. Montada ANTES da
  // pública porque `GET /:id_profile` de lá é o catch de um segmento — as
  // rotas daqui têm três ou mais, mas ordem explícita custa menos que confiar
  // na contagem de segmentos de outro arquivo.
  app.use("/communities", prospectRoutes);
  app.use("/communities", communityPublicRoutes);
  // Condomínio (modalidade de comunidade, migs 196-199): área interna —
  // estrutura, reivindicações, avisos, anúncios e enquetes. Base própria para
  // não disputar rota com /communities/:id_profile.
  app.use("/condos", condoRoutes);
  // Residência (mig 203): o vínculo morador↔unidade que sustenta as duas
  // modalidades territoriais. Base própria porque a residência é da PESSOA,
  // não de uma comunidade — o bairro e o condomínio a consultam, não a contêm.
  app.use("/residences", residenceRoutes);
  // Bairro (mig 204): criação, entrada por residência reconhecida e descoberta
  // por (cidade, bairro). Base própria pela mesma razão do condomínio — não
  // disputar rota com /communities/:id_profile, que serve as três modalidades.
  app.use("/neighborhoods", neighborhoodRoutes);
  // Pet, carro e games (mig 210): modalidades de comunidade cujo assunto é uma
  // coisa. Montadas na raiz porque `/me/spaces` — o que alimenta o menu da foto
  // de perfil — atravessa TODAS as modalidades, inclusive a academia, e não
  // caberia sob nenhuma base de modalidade.
  app.use("/", spacesRoutes);
  // Minha cidade (mig 468): a preferência de moradia + os vínculos de bairro e
  // condomínio numa leitura só. Raiz pela mesma razão do `/me/spaces`.
  app.use("/", cityRoutes);
  // Perfil gamer (mig 220): conta de plataforma conectada, estante e
  // comparação. Base `/gamer` e NÃO `/games` — `/games` é da comunidade de
  // games, e o que mora aqui é a biblioteca da PESSOA (ver o cabeçalho do
  // arquivo de rotas).
  app.use("/", gameProfileRoutes);
  // A foto de alguém DENTRO de uma plataforma (mig 233). Montada na raiz
  // porque ela é `/me/...`: a foto é da PESSOA em cada ambiente, e não do
  // ambiente — e por isso não cabe sob `/games` nem sob `/finance`.
  app.use("/", platformAvatarRoutes);
  // A plataforma Financeiro (mig 229). Base própria e curta porque ela responde
  // UMA pergunta — "qual é o espaço financeiro" —; o feed e a publicação dela
  // continuam em /communities/:id_profile, que é o que ela É.
  app.use("/finance", financeRoutes);
  app.use("/admin/booking-fees", bookingFeeAdminRoutes);
  // Comércio entre vizinhos (migs 248/249): preços do delivery, régua da venda
  // e a fila de disputas.
  app.use("/admin/community-commerce", communityCommerceAdminRoutes);
  // Repasses das mensalidades de academia pagas pela Freelandoo (mig 310).
  mountFitnessAdmin(app, role, env);
  app.use("/public/booking-fees", bookingFeePublicRoutes);
  app.use("/service-requests", serviceRequestRoutes);
  app.use("/feed", portfolioFeedRoutes);
  app.use("/entity-follows", entityFollowRoutes);
  app.use("/conversations", conversationRoutes);
  // WhatsApp do usuário (mig 223): conectar o próprio número por QR e atender
  // dentro da aba Solicitações. O WEBHOOK dele NÃO entra aqui — ele é público
  // e mora em /webhooks/whatsapp, montado antes do express.json no app.js.
  app.use("/whatsapp", whatsappRoutes);
  app.use("/me/api-connections", apiConnectionRoutes);
  app.use("/me/data-connections", dataApiConnectionRoutes);
  // /ext/v1/data ANTES de /ext/v1 para não ser engolido pelo gate de atendimento.
  app.use("/ext/v1/data", extDataRoutes);
  app.use("/ext/v1", extRoutes);
  app.use("/admin", adminXpRoutes);
  app.use("/subprofiles", xpRoutes);
  app.use("/polens", polenRoutes);
  app.use("/admin/polens", adminPolenRoutes);
  if (runsGame(role)) mountGameRoutes(app);
  app.use("/admin/whatsapp", adminWhatsappRoutes);
  app.use("/manifestations", manifestationRoutes);
  app.use("/admin/manifestations", manifestationAdminRoutes);
  app.use("/admin/lives", liveAdminRoutes);
  app.use("/lives", liveRoutes);
  app.use("/admin/live-clusters", liveClusterAdminRoutes);
  app.use("/admin/fraud", fraudAdminRoutes);
  app.use("/admin/accounting", accountingAdminRoutes);
  // Painel fiscal — configuração (Projeto B, B3): categorias, perfil, folha e rotas.
  app.use("/admin/fiscal", fiscalAdminRoutes);
  app.use("/live-clusters", liveClusterRoutes);
  app.use("/polens", polenProductsRoutes);
  app.use("/admin/polens", polenProductsAdminRoutes);
  app.use("/xp-boost", xpBoostRoutes);
  app.use("/plans", planRoutes);
  app.use("/function-store", functionStoreRoutes);
  app.use("/admin/function-store", functionStoreAdminRoutes);
  app.use("/admin/tour", tourSettingsAdminRoutes);
  app.use("/premium", premiumRoutes);
  app.use("/admin/premium", premiumAdminRoutes);
  app.use("/me/courses", coursesRoutes);
  app.use("/courses", coursesPublicRoutes);
  app.use("/me/portfolio", userAccountPortfolioRoutes);
  app.use("/public/users", userPublicRoutes);
  app.use("/portfolio", portfolioCommentRoutes);
  app.use("/me/stories", storyRoutes);
  app.use("/stories", storyPublicRoutes);
  app.use("/bees", beeRoutes);
  app.use("/me/compress", compressRoutes);
  app.use("/me/notifications", notificationRoutes);
  app.use("/me/engagement", engagementRoutes);
  app.use("/chat", chatRoutes);
  app.use("/supervision", supervisionRoutes);
  app.use("/me/onboarding", onboardingRoutes);
  app.use("/", sellerBalanceRoutes);
  app.use("/admin", chatModerationAdminRoutes);
  app.use("/", bookingPayoutRoutes);
  app.use("/product-categories", productCategoryRoutes);
  app.use("/admin/store/product-categories", productCategoryAdminRoutes);
  app.use("/product-requests", productRequestRoutes);
  app.use("/course-requests", courseRequestRoutes);
  app.use("/admin/store", storeModerationAdminRoutes);
  app.use("/store", storePricePreviewRoutes);
  app.use("/me/bookmarks", bookmarkRoutes);
  app.use("/feed-interativo", feedInterativoRoutes);
  app.use("/paths", pathsRoutes);
  app.use("/admin/feed-bau", feedBauAdminRoutes);
  app.use("/impulsos", impulsosRoutes);
  app.use("/me/consents", consentRoutes);
  app.use("/site-assets", siteAssetRoutes);
  app.use("/admin/site-assets", siteAssetAdminRoutes);
  app.use("/site-texts", siteTextRoutes);
  app.use("/admin/site-texts", siteTextAdminRoutes);
  app.use("/", earningsRoutes);
  app.use("/recebimentos", recebimentosRoutes);
  app.use("/payments/mp", mpConnectRoutes);
  app.use("/admin/garantias", escrowAdminRoutes);
  app.use("/", meiRoutes);
  app.use("/", bookingReminderRoutes);
  app.use("/", postReportsRoutes);
  app.use("/countries", countriesRoutes);
  app.use("/regions", regionRoutes);
  app.use("/me", navCountsRoutes);
  app.use("/tours", userTourProgressRoutes);
  app.use("/me", meOfferingsRoutes);
  app.use("/onboarding/intent", monetizationIntentRoutes);
  app.use("/audio-library", audioLibraryRoutes);
  app.use("/admin/audio-library", audioLibraryAdminRoutes);
  // Site feito pela Freelandoo (mig 241). Sob `/admin` de propósito: é o
  // prefixo que o audit log estruturado do app.js já cobre inteiro.
  app.use("/admin/managed-sites", managedSiteAdminRoutes);
  app.use("/casa", casaPublicRoutes);
  app.use("/admin/casa", casaAdminRoutes);
  app.use("/blog", blogRoutes);
  app.use("/", marketRoutes);
  app.use("/", walletBanksRoutes);
  app.use("/", walletFinanceRoutes);
  app.use("/admin/blog", blogAdminRoutes);
  app.use("/admin/architecture", architectureAdminRoutes);
  app.use("/", paymentOpsRoutes);
  app.use("/feature-flags", featureFlagRoutes);
  app.use("/admin/feature-flags", featureFlagAdminRoutes);
  app.use("/admin/prospeccao", prospectAdminRoutes);
  app.use("/", vaquinhaRoutes);
  app.use("/admin/vaquinha", vaquinhaAdminRoutes);
  app.use("/me/atendimento-ia", atendimentoIaRoutes);
  app.use("/admin/atendimento-ia", atendimentoIaAdminRoutes);
  app.use("/admin/ai", aiAdminRoutes);
  app.use("/me/atendimento-ai", aiKnowledgeRoutes);
  // Fitness & Academias (PF3: atrás do papel; ver mountFitnessMain)
  mountFitnessMain(app, role, env);
  // A6 Classificação (migs 395/396): prova com nota 0–100 e perfil de personalidade.
  app.use("/classificacao", classificacaoRoutes);
  app.use("/public/classificacao", classificacaoRoutes.publicRouter);
};

module.exports = mountRoutes;
module.exports.FITNESS_PATHS = FITNESS_PATHS;
module.exports.POLITICS_PATHS = POLITICS_PATHS;
