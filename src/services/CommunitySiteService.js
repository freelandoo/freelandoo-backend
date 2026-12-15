// src/services/CommunitySiteService.js
// "Meu Site": o site próprio da comunidade, montado pelo líder no construtor
// visual dentro da própria página (mig 212).
//
// Duas regras separam este arquivo de um CRUD qualquer:
//
// 1. QUEM EDITA é só o LÍDER. Nem vice, nem admin da comunidade — o site é a
//    cara pública dela, e cara pública tem um dono.
// 2. QUEM VÊ segue a MESMA trava do resto do conteúdo interno (a de
//    `listBees`): condomínio pede morador, privada pede membro. Um site
//    público não pode virar a porta dos fundos que mostra o que a comunidade
//    fechada esconde — e por isso a checagem é feita aqui, não no front.
// 3. QUEM PODE TER site é só a comunidade de NEGÓCIO (`common`) — decisão do
//    Alex (2026-09-07). O predicado é `CommunitySite.kindHasSite` e vale para
//    TODAS as portas deste arquivo, inclusive a leitura pública por slug: uma
//    porta que esquecesse dele voltaria a abrir o construtor numa modalidade
//    que não vende nada. A recusa é DITA (403 com motivo), nunca um 404 mudo.
//
// Rascunho × publicado: enquanto `is_published = FALSE`, só o líder enxerga.
// É isso que deixa o autosave gravar a cada tecla sem expor obra inacabada.

const pool = require("../databases");
const CommunityStorage = require("../storages/CommunityStorage");
const CommunitySiteStorage = require("../storages/CommunitySiteStorage");
const { canViewLoadedCommunityInside } = require("./communityInsideAccess");
const CommunitySite = require("../utils/communitySite");
const SiteSlug = require("../utils/communitySiteSlug");
const ProfileServiceStorage = require("../storages/ProfileServiceStorage");
const CommunityProfessionalStorage = require("../storages/CommunityProfessionalStorage");
const ProfileServiceMediaStorage = require("../storages/ProfileServiceMediaStorage");
const ProfileProductStorage = require("../storages/ProfileProductStorage");
const ProfileProductMediaStorage = require("../storages/ProfileProductMediaStorage");
const ProductCollectionStorage = require("../storages/ProductCollectionStorage");
const StoreGovernanceService = require("./StoreGovernanceService");
const BookingAvailabilityService = require("./BookingAvailabilityService");
const PlanService = require("./PlanService");
const { BUSINESS_GATES } = require("../utils/businessPlan");
const { isManaged, managedRefusal, MANAGED_SITE_GATE, MANAGED_SITE_PLAN_SLUG } = require("../utils/managedSite");
const PlanStorage = require("../storages/PlanStorage");
const PaymentGateway = require("../integrations/payments");
const SiteTemplates = require("../utils/siteTemplates");
const ManagedSiteOfferStorage = require("../storages/ManagedSiteOfferStorage");
const ManagedSiteRequestStorage = require("../storages/ManagedSiteRequestStorage");
const AuthStorage = require("../storages/AuthStorage");
const realtime = require("../realtime/socket");

const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("CommunitySiteService");

/**
 * A modalidade desta comunidade pode ter site?
 *
 * Devolve o resultado de erro pronto (ou `null` quando pode), para que toda
 * porta recuse com a MESMA frase. 403 e não 404: a comunidade existe, o site é
 * que não é dela — e "não encontrado" mandaria o líder procurar o que nunca
 * vai achar.
 */
function siteBlockedByKind(community) {
  if (CommunitySite.kindHasSite(community?.kind)) return null;
  return {
    error: "Site é uma função da comunidade de negócio.",
    statusCode: 403,
  };
}

/**
 * Carrega a comunidade exigindo que quem pede seja o LÍDER dela.
 *
 * As portas antigas repetem este trio (existe? tem site? é o líder?) porque
 * cada uma tem a frase de recusa própria. As três portas da oferta (mig 242)
 * dividem a mesma frase, e escrever o trio três vezes seguidas é como uma delas
 * ficaria para trás no dia em que a regra mudasse.
 */
async function loadAsLeader(user, id_profile) {
  const id_user = user?.id_user;
  if (!id_user) return { error: "Usuário não autenticado", statusCode: 401 };

  const community = await CommunityStorage.getById(pool, id_profile);
  if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };

  const blockedKind = siteBlockedByKind(community);
  if (blockedKind) return blockedKind;

  if (String(community.id_leader_user) !== String(id_user)) {
    return { error: "Apenas o líder pode decidir sobre o site.", statusCode: 403 };
  }
  return { community, id_user };
}

/** Teto da varredura do próximo horário: duas semanas e cinco profissionais. */
const NEXT_SLOT_DAYS = 14;
const MAX_SCANNED_PROFESSIONALS = 5;

/** Data local -> `AAAA-MM-DD` (o backend de agenda fala nesse formato). */
function toDateOnly(d) {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/**
 * "Quem manda no site é o LÍDER" — a mesma frase escrita uma vez só. Nem vice,
 * nem admin da comunidade: o site é a cara pública dela.
 */
async function assertLeader(user, id_profile) {
  const id_user = user?.id_user;
  if (!id_user) return { error: "Usuário não autenticado", statusCode: 401 };
  const community = await CommunityStorage.getById(pool, id_profile);
  if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };
  if (String(community.id_leader_user) !== String(id_user)) {
    return { error: "Apenas o líder pode montar a equipe do site.", statusCode: 403 };
  }
  return { community };
}

/** A equipe como a tela do líder a mostra. */
async function projectRoster(id_profile, community) {
  const roster = await loadRoster(id_profile, community.id_leader_user);
  return roster.map((p) => ({
    id_user: p.id_user,
    id_profile: p.id_profile,
    username: p.username,
    name: p.profile_name || p.user_name || p.username,
    avatar_url: p.avatar_url || null,
    profession: p.taxonomy_declared_at ? p.profession || null : null,
    is_leader: String(p.id_user) === String(community.id_leader_user),
  }));
}


/** Linha do banco → contrato da API (camelCase, igual ao que o front manda). */
function toConfig(row) {
  return {
    siteName: row.site_name || "",
    tagline: row.tagline || "",
    theme: CommunitySite.normalizeTheme(row.theme),
    sections: Array.isArray(row.sections) ? row.sections : [],
    // ⚠️ Projeção campo a campo: o que não está aqui NÃO CHEGA no construtor,
    // por mais que tenha sido gravado. Foi assim que `textStyles` se perdeu —
    // ele era validado no save, não tinha coluna, e nunca voltava no GET, então
    // toda alça de tamanho voltava ao padrão no recarregamento (mig 238).
    // Campo novo do documento entra NESTA lista e na coluna correspondente.
    textStyles:
      row.text_styles && typeof row.text_styles === "object" && !Array.isArray(row.text_styles)
        ? row.text_styles
        : {},
    pages: Array.isArray(row.pages) ? row.pages : [],
  };
}

/**
 * O TEMA (mig 241), quando o site é um dos que nós desenhamos.
 *
 * Vive FORA do `config` de propósito, e não por arrumação: `config` é o
 * documento do construtor, e é ele que o autosave devolve para o backend
 * inteiro no save seguinte. Um `config.template` faria o valor completar a
 * volta pelo cliente e voltar como payload — e aí bastaria o normalizador
 * aprender a chave, um dia, para a brecha abrir sozinha.
 *
 * `null` significa "site do construtor", que é o caso de todos os que existem
 * hoje — e é o que faz a bifurcação do front cair no canvas de sempre.
 */
function toTemplate(row) {
  if (!row || !row.template) return null;
  const data =
    row.template_data && typeof row.template_data === "object" && !Array.isArray(row.template_data)
      ? row.template_data
      : {};
  return { slug: row.template, data };
}

/**
 * Quem atende: o líder na frente, depois a equipe promovida (mig 221).
 *
 * Vive separada da vitrine porque o cartão de "próximo horário" precisa da
 * lista sem pagar a consulta dos serviços de cada um.
 */
async function loadRoster(id_community, id_leader_user) {
  if (!id_leader_user) return [];
  const leader = await CommunityProfessionalStorage.getPersonByUser(pool, id_leader_user);
  if (!leader) return [];

  const promoted = await CommunityProfessionalStorage.list(pool, id_community);

  // O líder primeiro, e sem repetir: se algum dia uma linha de equipe apontar
  // para ele (liderança que mudou de mãos, por exemplo), ele não pode aparecer
  // duas vezes na tela de escolher com quem agendar.
  const roster = [leader];
  for (const p of promoted) {
    if (String(p.id_user) !== String(id_leader_user)) roster.push(p);
  }
  return roster;
}

/**
 * A EQUIPE do site: quem atende, e com quais serviços (mig 221).
 *
 * ═══ DE QUEM SÃO OS SERVIÇOS ═══
 *
 * De cada PROFISSIONAL — do perfil-conta dele, que é onde a aba "Serviços" do
 * /account grava e onde mora a agenda (mig 190). O líder está sempre na lista,
 * em primeiro: ele é profissional por construção, e é dele que a vitrine já
 * vinha desde 2026-09-04. Comunidade sem ninguém promovido devolve exatamente o
 * que devolvia antes — a equipe é um SUPERSET, não uma troca de fonte.
 *
 * ⚠️ A consequência a conhecer segue a mesma: o catálogo acompanha as PESSOAS.
 * Trocou a liderança ou saiu um profissional da equipe, o site passa a anunciar
 * outra coisa. É o comportamento escolhido, não um efeito colateral esquecido.
 *
 * ═══ POR QUE A PROJEÇÃO É ENXUTA ═══
 *
 * A linha de `tb_profile_service` carrega o que é do negócio de quem vende:
 * `affiliates_allowed`, `affiliate_percent`, `created_by_user`. Esta porta é
 * ANÔNIMA e cacheada por 10 minutos na borda — devolver a linha inteira
 * publicaria a régua de comissão em HTML público. Por isso os campos são
 * escolhidos um a um, e campo novo na tabela NÃO passa a vazar sozinho. Vale
 * igual para a pessoa: sai nome, foto e profissão; não sai e-mail nem CPF.
 *
 * Só serviço ATIVO entra: desativar um serviço é a forma que o profissional já
 * tem de tirá-lo da vitrine, e ela precisa valer aqui também.
 */
async function loadShowcase(id_community, id_leader_user) {
  const empty = { services: [], products: [], professionals: [], provider_profile_id: null };
  if (!id_leader_user) return empty;

  const roster = await loadRoster(id_community, id_leader_user);
  if (roster.length === 0) return empty;
  const leader = roster[0];

  const services = [];
  const professionals = [];

  // Uma consulta para a equipe inteira (G-18): antes eram 2 por profissional,
  // em série. A 1ª foto de cada serviço vem junto, pela mesma ordem de antes.
  const byProfile = await ProfileServiceStorage.listShowcaseByProfiles(
    pool,
    roster.map((p) => p.id_profile)
  );

  for (const person of roster) {
    const rows = byProfile.get(String(person.id_profile)) || [];

    professionals.push({
      // O alvo do agendamento: é a agenda DESTE perfil que a página consulta.
      id_profile: person.id_profile,
      name: person.profile_name || person.user_name || person.username,
      username: person.username,
      avatar_url: person.avatar_url || null,
      // A profissão declarada no onboarding (mig 200). A categoria fantasma do
      // perfil-conta que nunca declarou taxonomia NÃO sai daqui: publicá-la
      // anunciaria como profissão a primeira linha da tabela de categorias.
      profession: person.taxonomy_declared_at ? person.profession || null : null,
      is_leader: String(person.id_user) === String(id_leader_user),
      service_count: rows.length,
    });

    for (const r of rows) {
      services.push({
        id_profile_service: Number(r.id_profile_service),
        name: r.name,
        description: r.description || "",
        // Centavos, e não texto pronto: quem formata é o front, que conhece o
        // idioma de quem está lendo. O site é traduzido em 3 idiomas.
        //
        // ⚠️ Sob orçamento (mig 239) sai como NULL, e não como zero: o card
        // desenha o preço quando ele existe, e zero viraria "R$ 0,00" — a
        // vitrine anunciando de graça o que ainda vai ser orçado.
        price_amount: r.price_on_request ? null : r.price_amount,
        price_on_request: r.price_on_request === true,
        duration_minutes: r.duration_minutes,
        image_url: r.image_url || null,
        // De quem é o serviço. Sem isto a tela de agendamento não sabe qual
        // agenda abrir depois da escolha — serviço pertence a UM perfil.
        provider_profile_id: person.id_profile,
      });
    }
  }

  const products = await loadStore(leader.id_profile);
  return { services, products, professionals, provider_profile_id: leader.id_profile };
}

/**
 * A LOJA DO PERFIL no site (mig 263) — os produtos da loja do LÍDER.
 *
 * Só do líder, e não da equipe: a loja é do perfil que vende, e o site é a
 * vitrine do negócio dele. Mesma disciplina da vitrine de serviços acima:
 * projeção ENXUTA, campo a campo (a linha carrega régua de comissão e dados de
 * frete), e só produto ATIVO e aprovado pela moderação.
 *
 * O preço é o que o COMPRADOR paga (`display_price_cents`), e não o do
 * vendedor: é o número que ele vai ver no checkout, e anunciar outro seria a
 * vitrine prometendo um valor que a Loja não cobra.
 */
async function loadStore(id_profile) {
  if (!id_profile) return [];
  const rows = await ProfileProductStorage.list(pool, id_profile, { only_active: true });
  if (rows.length === 0) return [];
  const ids = rows.map((r) => Number(r.id_profile_product));
  const mediaMap = await ProfileProductMediaStorage.listByProducts(pool, ids);
  const out = [];
  for (const r of rows.slice(0, 24)) {
    const media = mediaMap.get(String(r.id_profile_product)) || [];
    // Mig 479: só `sale` leva as taxas da Loja; contato e link mostram o
    // preço do cadastro, que é o que a pessoa vai pagar ao vendedor/na loja.
    let display = Number(r.price_amount) || 0;
    if (r.listing_kind === "sale") {
      try {
        const pricing = await StoreGovernanceService.computeFeesFor(r.price_amount, {
          affiliatesAllowed: r.affiliates_allowed === true,
          affiliatePercent: r.affiliate_percent,
        });
        if (Number(pricing?.display_price_cents) > 0) display = Number(pricing.display_price_cents);
      } catch {
        /* sem régua de taxa, mostra o preço cadastrado */
      }
    }
    out.push({
      id_profile_product: Number(r.id_profile_product),
      name: r.name,
      description: r.description || "",
      price_cents: display,
      in_stock: r.listing_kind === "link" || Number(r.stock_quantity) > 0,
      image_url: media[0]?.media_url || null,
      provider_profile_id: id_profile,
      // Mig 479: o card decide o botão — `link` abre a outra loja (o link do
      // vendedor), `own` leva à página do produto, onde está "Tenho interesse".
      listing_kind: r.listing_kind || "own",
      external_url: r.listing_kind === "link" ? r.external_url || null : null,
      external_store: r.listing_kind === "link" ? r.external_store || null : null,
    });
  }
  return out;
}

/**
 * O CATÁLOGO COMPLETO da Loja do dono, para os temas que vendem (mig 271).
 *
 * Diferente de `loadStore` (24 produtos, uma foto, para a seção de vitrine do
 * construtor): aqui vêm TODOS os produtos ativos, TODAS as fotos, a coleção
 * de cada um, o destaque e o estoque — é o que a página de produto, o
 * carrinho e as coleções precisam.
 *
 * Mesma disciplina de projeção ENXUTA: a linha carrega régua de comissão e
 * dados de frete, e esta porta é anônima e cacheada. O preço é o do
 * COMPRADOR (`display_price_cents`) — o mesmo que o carrinho recalcula e
 * cobra. Anunciar outro seria o site prometendo um valor que a Loja não cobra.
 *
 * ⚠️ SEM NENHUM PRODUTO ATIVO, VÊM OS RASCUNHOS, marcados `draft: true`
 * (2026-10-01, pedido do Alex): a dona troca foto, nome e preço na Loja e
 * quer ver no site antes de ligar o produto. O tema desenha os rascunhos como
 * PRÉVIA (faixa, sem checkout, JSON-LD sem preço) — rascunho nunca é
 * comprável, porque o carrinho só aceita produto ativo. Com o primeiro
 * produto ligado, os rascunhos saem e fica só o que está à venda.
 */
async function loadCatalog(id_profile) {
  const empty = { store_profile_id: id_profile || null, collections: [], products: [] };
  if (!id_profile) return empty;
  const [active, cols] = await Promise.all([
    ProfileProductStorage.list(pool, id_profile, { only_active: true }),
    ProductCollectionStorage.listByProfile(pool, id_profile),
  ]);
  const draft = active.length === 0;
  const rows = draft ? await ProfileProductStorage.list(pool, id_profile) : active;
  const ids = rows.map((r) => Number(r.id_profile_product));
  const mediaMap = await ProfileProductMediaStorage.listByProducts(pool, ids);
  const products = [];
  for (const r of rows.slice(0, 200)) {
    const media = (mediaMap.get(String(r.id_profile_product)) || []).filter(
      (m) => m.media_type === "image" && m.media_url
    );
    // Mig 479: só `sale` leva as taxas da Loja; contato e link mostram o
    // preço do cadastro, que é o que a pessoa vai pagar ao vendedor/na loja.
    let display = Number(r.price_amount) || 0;
    if (r.listing_kind === "sale") {
      try {
        const pricing = await StoreGovernanceService.computeFeesFor(r.price_amount, {
          affiliatesAllowed: r.affiliates_allowed === true,
          affiliatePercent: r.affiliate_percent,
        });
        if (Number(pricing?.display_price_cents) > 0) display = Number(pricing.display_price_cents);
      } catch {
        /* sem régua de taxa, mostra o preço cadastrado */
      }
    }
    products.push({
      id_profile_product: Number(r.id_profile_product),
      id_collection: r.id_collection == null ? null : Number(r.id_collection),
      name: r.name,
      description: r.description || "",
      price_cents: display,
      stock: Math.max(0, Number(r.stock_quantity) || 0),
      is_featured: r.is_featured === true,
      listing_kind: r.listing_kind || "own",
      external_url: r.listing_kind === "link" ? r.external_url || null : null,
      images: media.map((m) => m.media_url),
      created_at: r.created_at,
    });
  }
  return {
    store_profile_id: id_profile,
    draft,
    collections: cols.map((c) => ({
      id_collection: Number(c.id_collection),
      name: c.name,
      slug: c.slug,
      kicker: c.kicker || "",
      description: c.description || "",
      cover_url: c.cover_url || null,
      sort_order: Number(c.sort_order) || 0,
    })),
    products,
  };
}

/**
 * O tema, com a Loja ao vivo quando ele pede (`liveCatalog` no registro).
 * Para os outros temas é exatamente `toTemplate`.
 */
async function liveTemplate(row, showcase) {
  const t = toTemplate(row);
  if (!t || !SiteTemplates.wantsLiveCatalog(t.slug)) return t;
  try {
    const catalog = await loadCatalog(showcase?.provider_profile_id || null);
    return { ...t, data: { ...t.data, catalog } };
  } catch (err) {
    // Sem catálogo o tema cai na prévia dele — melhor que derrubar o site.
    log.warn("live_catalog.fail", { template: t.slug, message: err?.message });
    return t;
  }
}

/**
 * O viewer pode LER o que é interno desta comunidade?
 * É a MESMA pergunta do mural de bees e das portas por id — por isso delega a
 * `communityInsideAccess` (régua da política, `contentIsExclusive`), em vez de
 * repetir um `privacy === 'private'` que esquecia o bairro (segurança A1-09).
 */
async function canViewInside(community, id_user) {
  return canViewLoadedCommunityInside(community, id_user);
}

/**
 * Garante que a comunidade tenha um endereço próprio, gerando um a partir do
 * nome dela quando ainda não há.
 *
 * Roda na PUBLICAÇÃO, não na criação: endereço é recurso escasso e disputado
 * (só existe um /c/padaria no site inteiro). Reservá-lo para toda comunidade
 * que apenas abriu o construtor deixaria os bons nomes presos a rascunhos que
 * talvez nunca sejam publicados. Quem publica, reserva.
 *
 * O desempate por sufixo é feito CONTRA O BANCO, em laço: um SELECT prévio não
 * resolveria a corrida entre duas publicações simultâneas do mesmo nome — quem
 * decide é o índice único, e um 23505 aqui significa "tente o próximo", não
 * "deu erro".
 */
async function ensureSlug(id_profile, displayName) {
  const existing = await CommunitySiteStorage.getSlug(pool, id_profile);
  if (existing) return existing;

  let base = SiteSlug.normalizeSlug(displayName);
  if (!base || base.length < SiteSlug.MIN_LENGTH || SiteSlug.isReserved(base)) {
    // Nome que não vira slug (só emoji, nome curto demais, palavra reservada)
    // não pode impedir a publicação — cai num endereço derivado do id, feio
    // porém válido, e o líder renomeia depois.
    base = `c-${String(id_profile).replace(/-/g, "").slice(0, 10)}`;
  }
  if (base.length > SiteSlug.MAX_LENGTH - 6) {
    base = base.slice(0, SiteSlug.MAX_LENGTH - 6).replace(/-+$/g, "");
  }

  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const claimed = await CommunitySiteStorage.claimSlug(pool, id_profile, candidate);
    if (claimed && !claimed.taken) return claimed.slug;
  }
  return null;
}

class CommunitySiteService {
  /**
   * Reserva o endereço público (`/c/<slug>`) se ainda não houver.
   *
   * Exposto porque a porta de admin do site gerenciado (mig 241) publica por
   * fora desta classe e precisa do MESMO endereço: uma segunda derivação de
   * slug daria dois endereços possíveis para o mesmo site, e o que está no
   * Google é um só.
   */
  static async ensureSlug(id_profile, displayName) {
    return ensureSlug(id_profile, displayName);
  }

  /**
   * Lê o site. Para o líder sem linha ainda, devolve o TEMPLATE montado a
   * partir da própria comunidade (nome, bio, capa) com `exists: false` — não
   * grava nada: o site só vira linha quando ele salva. Tela em branco não
   * ensina o que dá para fazer ali; um site pré-montado e editável ensina.
   */
  static async get(user, params) {
    return runWithLogs(
      log,
      "get",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user || null;

        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) {
          return { error: "Comunidade não encontrada", statusCode: 404 };
        }
        const blockedKind = siteBlockedByKind(community);
        if (blockedKind) return blockedKind;

        const isLeader =
          !!id_user && String(community.id_leader_user) === String(id_user);
        const row = await CommunitySiteStorage.getByProfile(pool, params.id_profile);

        const slug = await CommunitySiteStorage.getSlug(pool, params.id_profile);

        // Os serviços da vitrine acompanham TODA leitura que devolve config.
        // O construtor mostra exatamente o que o site publicado mostra — é a
        // mesma regra que faz o canvas ser um só: se o líder editasse contra
        // uma amostra diferente, publicaria algo que não viu.
        const showcase = await loadShowcase(params.id_profile, community.id_leader_user);

        if (isLeader) {
          return {
            exists: !!row,
            is_leader: true,
            is_published: !!row?.is_published,
            published_at: row?.published_at || null,
            updated_at: row?.updated_at || null,
            slug,
            // O líder precisa saber que o site é gerenciado ANTES de ver o
            // construtor: é com isto que o front esconde as três portas de
            // edição (a aba, o item do menu "+" e o globo do dock) e põe no
            // lugar o painel de quem tem site feito por nós.
            managed: isManaged(row),
            template: await liveTemplate(row, showcase),
            grace_until: row?.grace_until || null,
            // ⚠️ TEM UM SITE PRONTO ESPERANDO (mig 242)? É por este booleano que
            // o botão "Site pronto" acende a bolinha — sem ele, a oferta ficaria
            // esperando atrás de um botão que não muda de aparência, e o líder
            // só a encontraria se resolvesse abrir o painel por conta própria.
            // Site reservado que ninguém vê é o mesmo que site não reservado.
            //
            // Vem de carona na leitura que o construtor já faz a cada visita, e
            // é um EXISTS: uma requisição a mais por abertura de construtor para
            // desenhar um ponto seria caro no lugar mais visitado desta tela.
            has_offer: await ManagedSiteOfferStorage.hasPending(pool, params.id_profile),
            config: row ? toConfig(row) : CommunitySite.buildDefaultConfig(community),
            ...showcase,
          };

        }

        // Visitante: rascunho não existe para ele, e site de comunidade fechada
        // obedece à trava da comunidade mesmo depois de publicado.
        if (!row || !row.is_published) {
          return { exists: false, is_leader: false, is_published: false, config: null };
        }
        if (!(await canViewInside(community, id_user))) {
          return {
            exists: true,
            is_leader: false,
            is_published: true,
            locked: true,
            config: null,
          };
        }
        return {
          exists: true,
          is_leader: false,
          is_published: true,
          published_at: row.published_at,
          updated_at: row.updated_at,
          slug,
          managed: isManaged(row),
          template: await liveTemplate(row, showcase),
          config: toConfig(row),
          ...showcase,
        };
      }
    );
  }

  /**
   * Salva o site inteiro (autosave e botão Salvar usam esta MESMA porta — dois
   * caminhos de escrita para o mesmo documento acabariam divergindo).
   *
   * O payload é substituído por inteiro, não mesclado: o construtor é dono da
   * árvore completa e um merge parcial tornaria impossível REMOVER uma seção.
   */
  static async save(user, params, body) {
    return runWithLogs(
      log,
      "save",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado", statusCode: 401 };

        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) {
          return { error: "Comunidade não encontrada", statusCode: 404 };
        }
        const blockedKind = siteBlockedByKind(community);
        if (blockedKind) return blockedKind;
        if (String(community.id_leader_user) !== String(id_user)) {
          return { error: "Apenas o líder pode editar o site." };
        }

        // ⚠️ SITE FEITO POR NÓS NÃO ACEITA ESCRITA DO CLIENTE (mig 241), e a
        // recusa é do documento INTEIRO, não de parte dele: o site de tema tem
        // `sections` vazio, então um save que passasse gravaria esse vazio por
        // cima e o cliente veria a própria página ficar em branco — sem erro,
        // e sem ter pedido nada disso.
        //
        // Esta é a SEGUNDA das três travas. A primeira é `template` não ser
        // campo do documento; a terceira é o `upsert` não mencionar as colunas.
        // Ver `src/utils/managedSite.js`.
        const existing = await CommunitySiteStorage.getByProfile(pool, params.id_profile);
        if (isManaged(existing)) return managedRefusal();

        const config = CommunitySite.normalizeConfig(body?.config ?? body);
        const row = await CommunitySiteStorage.upsert(pool, params.id_profile, config);

        return {
          exists: true,
          is_leader: true,
          is_published: !!row.is_published,
          published_at: row.published_at,
          updated_at: row.updated_at,
          slug: await CommunitySiteStorage.getSlug(pool, params.id_profile),
          // Devolvemos o config NORMALIZADO, não o que chegou: o front precisa
          // ver o que de fato ficou gravado (ids gerados, valores recusados),
          // senão a tela mostra um site que o banco não tem.
          config: toConfig(row),
        };
      }
    );
  }

  /** Publica / despublica. Só o líder, e só depois de existir o que publicar. */
  static async setPublished(user, params, body) {
    return runWithLogs(
      log,
      "setPublished",
      () => ({
        id_user: user?.id_user,
        id_profile: params?.id_profile,
        published: body?.published,
      }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado", statusCode: 401 };

        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) {
          return { error: "Comunidade não encontrada", statusCode: 404 };
        }
        const blockedKind = siteBlockedByKind(community);
        if (blockedKind) return blockedKind;
        if (String(community.id_leader_user) !== String(id_user)) {
          return { error: "Apenas o líder pode publicar o site." };
        }

        const published = body?.published !== false;

        // PUBLICAR passa pelo Plano Negócio (mig 234): montar o site é de todo
        // mundo, e é a publicação que o torna compartilhável — é ela que se
        // paga. DESPUBLICAR fica fora do gate: porta de saída trancada é a
        // única que não pode existir (regra das migs 220/223).
        if (published) {
          // ⚠️ O SITE GERENCIADO TAMBÉM É PUBLICADO PELO CLIENTE (decisão do
          // Alex, 2026-09-12) — antes esta porta recusava, e quem colocava no
          // ar éramos só nós. O que mudou é o desenho do produto: o cliente
          // aceita o site, publica quando quiser e cunha o endereço dele.
          //
          // ⚠️ E O QUE SUBSTITUIU A TRAVA É O GATE DE PLANO, logo abaixo. A
          // razão da recusa antiga era real: republicar sozinho o que a
          // plataforma tirou do ar desfaria a decisão de quem mantém o site — e
          // o caso que importa é o FIM DA CARÊNCIA (mig 241), quando o site sai
          // do ar por falta de pagamento. Esse caso continua fechado, porque o
          // plano que carrega `managed_site` é o mesmo que carrega `site_share`
          // (as chaves do Negócio foram copiadas para ele): plano vencido =
          // sem a chave = não republica. A regra do dinheiro não depende de
          // ninguém lembrar de conferir.
          //
          // PUBLICAR paga; DESPUBLICAR fica fora do gate — porta de saída
          // trancada é a única que não pode existir (regra das migs 220/223).
          // ⚠️ A CHAVE DEPENDE DA NATUREZA DO SITE, e não é detalhe: as duas
          // são carregadas pelo plano do site, mas `site_share` é carregada
          // TAMBÉM pelo Negócio. Gateando o site gerenciado por `site_share`,
          // a recusa diria "assine o Plano Negócio" — e quem assinasse
          // recuperaria o botão de publicar e MESMO ASSIM veria o site sair do
          // ar, porque quem para o relógio da carência (mig 241) é a chave
          // `managed_site`, que só o plano do site tem. A pessoa pagaria o
          // plano errado para resolver um problema que ele não resolve.
          const existing = await CommunitySiteStorage.getByProfile(pool, params.id_profile);
          const gate = isManaged(existing) ? MANAGED_SITE_GATE : BUSINESS_GATES.siteShare;

          const has = await PlanService.hasFeature(id_user, gate);
          if (!has) {
            // `planRefusal` completa a frase com o nome do plano que vende a
            // chave e devolve o slug dele em `needs_plan` — é o que leva a
            // pessoa ao lugar certo em vez de a um "indisponível".
            return await PlanService.planRefusal(
              gate,
              isManaged(existing)
                ? "Para publicar o seu site é preciso ter o plano do site ativo."
                : "Publicar e compartilhar o site exige o Plano Negócio."
            );
          }
        }
        // ⚠️ DESPUBLICAR CONTINUA VALENDO, inclusive no site gerenciado, e de
        // propósito: é a única saída imediata de quem precisa tirar do ar hoje
        // (endereço errado, promoção que acabou, problema legal). Cancelar o
        // plano também tira, mas só depois da carência de 30 dias.

        const row = await CommunitySiteStorage.setPublished(
          pool,
          params.id_profile,
          published
        );
        if (!row) {
          return { error: "Salve o site antes de publicar.", statusCode: 404 };
        }

        // O endereço nasce AQUI (mig 213), não na criação: quem publica reserva.
        // Despublicar NÃO devolve o endereço — o líder que tira o site do ar por
        // um tempo não pode voltar e encontrar o /c/dele com outra comunidade.
        let slug = await CommunitySiteStorage.getSlug(pool, params.id_profile);
        if (published && !slug) {
          slug = await ensureSlug(params.id_profile, community.display_name);
        }

        return {
          exists: true,
          is_leader: true,
          is_published: row.is_published,
          published_at: row.published_at,
          updated_at: row.updated_at,
          slug,
          config: toConfig(row),
        };
      }
    );
  }

  /**
   * Troca o endereço próprio, escolhido à mão pelo líder.
   *
   * O endereço ANTIGO é liberado para quem quiser — não guardamos redirecionamento.
   * É uma escolha consciente: manter todo endereço já usado apontando para
   * sempre transformaria a lista de reservados numa lixeira que só cresce, e
   * quem troca de endereço está justamente dizendo que o antigo não serve mais.
   * O preço é que link antigo quebra, e o painel avisa isso antes de trocar.
   */
  static async renameSlug(user, params, body) {
    return runWithLogs(
      log,
      "renameSlug",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado", statusCode: 401 };

        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) {
          return { error: "Comunidade não encontrada", statusCode: 404 };
        }
        const blockedKind = siteBlockedByKind(community);
        if (blockedKind) return blockedKind;
        if (String(community.id_leader_user) !== String(id_user)) {
          return { error: "Apenas o líder pode mudar o endereço do site." };
        }

        const verdict = SiteSlug.validateSlug(body?.slug);
        if (!verdict.ok) {
          const REASON = {
            empty: "Escolha um endereço.",
            too_short: `O endereço precisa de pelo menos ${SiteSlug.MIN_LENGTH} caracteres.`,
            too_long: `O endereço passa de ${SiteSlug.MAX_LENGTH} caracteres.`,
            format: "Use apenas letras, números e hífen.",
            reserved: "Este endereço é reservado pela plataforma.",
            numeric_only: "O endereço não pode ser só números.",
            punycode_like: "Este endereço tem um formato reservado pelo DNS.",
          };
          return { error: REASON[verdict.reason] || "Endereço inválido." };
        }

        const claimed = await CommunitySiteStorage.claimSlug(
          pool,
          params.id_profile,
          verdict.slug
        );
        if (!claimed) return { error: "Comunidade não encontrada", statusCode: 404 };
        if (claimed.taken) {
          return { error: "Este endereço já é de outra comunidade.", statusCode: 409 };
        }
        return { slug: claimed.slug };
      }
    );
  }

  /**
   * Lê o site pelo ENDEREÇO PÚBLICO (`/c/<slug>`), sem sessão.
   *
   * Esta é a porta que o mundo usa: buscador, link no WhatsApp, domínio
   * próprio. Por isso ela é deliberadamente cega ao viewer — e é justamente
   * essa cegueira que exige a trava aqui:
   *
   *   • site não publicado NÃO EXISTE por esta porta (nem para o líder — ele vê
   *     o rascunho dentro da comunidade, que é onde faz sentido editá-lo);
   *   • comunidade privada ou condomínio devolve `locked` sem o conteúdo.
   *
   * Sem isso, o endereço público seria um jeito de ler por fora o que a
   * comunidade fechada esconde por dentro — exatamente o vazamento que a
   * política de comunidades existe para impedir.
   */
  /**
   * O CLIENTE PEDE O SITE (mig 243).
   *
   * O começo da conversa: até aqui o painel dizia "fale com a gente pelo
   * suporte", que é mandar a pessoa sair da tela em que ela está decidindo para
   * procurar um canal que ela não sabe qual é. Pedido que depende de
   * iniciativa fora do produto é pedido que não acontece.
   *
   * ⚠️ NÃO CHECA PLANO NEM FLAG, e as duas ausências são deliberadas:
   *
   *   • plano — pedir orçamento é o começo da venda. Cobrar assinatura para
   *     poder PEDIR é cobrar antes de mostrar o produto. Quem decide se atende
   *     somos nós, olhando a fila;
   *   • `comunidade_site` — aquela flag é o kill-switch do CONSTRUTOR.
   *     Desligá-la para segurar um problema lá não pode fechar o caixa.
   *
   * ⚠️ FUNCIONA SEM SITE NENHUM, e é justamente o caso que mais importa:
   * comunidade que nunca abriu o construtor não tem linha em
   * `tb_community_site` — e é para quem nunca montou nada que o site pronto
   * mais vale. Por isso o guard é `loadAsLeader` (a comunidade existe e é
   * minha?), nunca "o site existe?".
   */
  static async requestSite(user, params, body) {
    return runWithLogs(
      log,
      "requestSite",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const loaded = await loadAsLeader(user, params.id_profile);
        if (loaded.error) return loaded;

        // Já é nosso? Então não há o que pedir — e um pedido aberto aqui cairia
        // na fila para alguém descobrir, ao abrir, que o negócio já tem site.
        const row = await CommunitySiteStorage.getByProfile(pool, params.id_profile);
        if (isManaged(row)) {
          return { error: "O seu site já é feito pela Freelandoo.", statusCode: 409 };
        }

        const note = String(body?.note || "").trim().slice(0, 2000);

        // ─── O PEDIDO É PAGO (mig 263) ─────────────────────────────────────
        //
        // Decisão do Alex (2026-09-27): o site autoral custa R$299 de criação,
        // e é AQUI que eles são cobrados — o trabalho dos agentes começa com o
        // pedido, e cobrar só no aceite deixaria o site feito sem pagamento
        // garantido. O valor sai do plano (`setup_fee_cents`), nunca de uma
        // constante: o admin muda o preço sem deploy.
        //
        // Já existindo um pedido PAGO na fila, o segundo clique devolve ele —
        // cobrar de novo quem já pagou seria o pior erro possível desta porta.
        const pendingPaid = await ManagedSiteRequestStorage.getPending(pool, params.id_profile);
        const plan = await PlanStorage.getPlanBySlug(pool, MANAGED_SITE_PLAN_SLUG);
        const setupCents = Number(plan?.setup_fee_cents) || 0;
        if (!pendingPaid && setupCents > 0) {
          const awaiting = await ManagedSiteRequestStorage.openAwaitingPayment(pool, {
            id_profile: params.id_profile,
            requestedBy: loaded.id_user,
            note,
            setup_cents: setupCents,
          });
          if (!awaiting) return { error: "Não foi possível abrir o pedido. Tente de novo.", statusCode: 409 };

          const frontend = String(process.env.FRONTEND_URL || "https://freelandoo.com").replace(/\/$/, "");
          const back = `${frontend}/comunidades/${params.id_profile}/site`;
          const session = await PaymentGateway.createCheckout({
            amount_cents: setupCents,
            productName: "Site Autoral — criação",
            customerEmail: user?.email || undefined,
            clientReferenceId: String(loaded.id_user),
            successUrl: `${back}?pedido=sucesso`,
            cancelUrl: `${back}?pedido=cancelado`,
            metadata: {
              type: "managed_site_setup",
              id_request: String(awaiting.id_request),
              id_profile: String(params.id_profile),
              user_id: String(loaded.id_user),
            },
          });
          await ManagedSiteRequestStorage.setSession(pool, awaiting.id_request, session.id);
          return { checkout_url: session.url, setup_cents: setupCents, created: false, request: null };
        }

        const { request, created } = await ManagedSiteRequestStorage.open(pool, {
          id_profile: params.id_profile,
          requestedBy: loaded.id_user,
          note,
        });

        // ⚠️ O AVISO É FIRE-AND-FORGET. O pedido já está gravado quando isto
        // roda; falha de socket não pode transformar "pedi o site" em erro na
        // tela de quem pediu — a fila continua de pé e é ela que manda.
        //
        // Só no pedido NOVO: o segundo clique não acorda a nossa tela de novo.
        if (created) {
          void (async () => {
            try {
              const admins = await AuthStorage.listAdminUserIds(pool);
              for (const id_admin of admins) {
                realtime.emitToUser(id_admin, "managed_site:request", {
                  id_profile: params.id_profile,
                  community_name: loaded.community.display_name,
                });
              }
            } catch (e) {
              log.warn("requestSite: aviso aos admins falhou", { erro: e.message });
            }
          })();
        }

        return {
          request: request
            ? { id_request: request.id_request, created_at: request.created_at }
            : null,
          created,
        };
      }
    );
  }

  /**
   * WEBHOOK — os R$299 da criação caíram (mig 263): o pedido entra na fila.
   *
   * Idempotente pelo session id: `markPaid` só move quem ainda está
   * `awaiting_payment`, então a re-entrega do webhook não faz nada e não acorda
   * a nossa tela de novo.
   */
  static async confirmSetupSession(session) {
    const meta = session?.metadata || {};
    if (meta.type !== "managed_site_setup") return { ignored: true };
    const row = await ManagedSiteRequestStorage.getBySession(pool, session.id);
    if (!row) return { error: "Pedido de site não encontrado" };
    if (row.status !== "awaiting_payment") return { already: true };

    const paymentRef =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || null;

    let paid;
    try {
      paid = await ManagedSiteRequestStorage.markPaid(pool, row.id_request, paymentRef);
    } catch (e) {
      // Já existe outro pedido PAGO desta comunidade (duas abas pagaram). O
      // dinheiro entrou e não pode sumir: o pedido fica marcado e sai no painel
      // de pendentes para estorno manual, em vez de derrubar o webhook.
      log.error("confirmSetupSession: pedido duplicado", { id_request: row.id_request, erro: e.message });
      return { error: "Pedido de site duplicado — estornar manualmente" };
    }
    if (!paid) return { already: true };

    void (async () => {
      try {
        const community = await CommunityStorage.getById(pool, row.id_profile);
        const admins = await AuthStorage.listAdminUserIds(pool);
        for (const id_admin of admins) {
          realtime.emitToUser(id_admin, "managed_site:request", {
            id_profile: row.id_profile,
            community_name: community?.display_name || null,
          });
        }
      } catch (e) {
        log.warn("confirmSetupSession: aviso aos admins falhou", { erro: e.message });
      }
    })();
    return { ok: true, id_request: row.id_request };
  }

  /** Estorno TOTAL da criação: o pedido sai da fila. Parcial é tratado à mão. */
  static async handleSetupRefunded(charge) {
    const ref =
      typeof charge?.payment_intent === "string"
        ? charge.payment_intent
        : charge?.payment_intent?.id || null;
    if (!ref) return { ignored: true };
    const row = await ManagedSiteRequestStorage.getByPaymentRef(pool, ref);
    if (!row) return { ignored: true };
    const { isFullRefund } = require("../utils/refunds");
    if (!isFullRefund(charge)) return { handled: false, partial: true };
    if (row.refunded_at) return { handled: true, duplicate: true };
    await ManagedSiteRequestStorage.markRefunded(pool, row.id_request);
    return { handled: true };
  }

  /**
   * TEM UM SITE PRONTO ESPERANDO POR MIM? (mig 242)
   *
   * É a pergunta que o painel "Site pronto" faz ao abrir, do lado do cliente, e
   * ela responde as duas metades: o que está valendo hoje (o site é gerenciado?
   * em que tema?) e o que está reservado para ele.
   *
   * ⚠️ O QUE SAI É UM RESUMO, NUNCA O DOCUMENTO. Quem ainda não aceitou não
   * precisa do conteúdo — precisa saber o que vai ganhar (quantas páginas,
   * quais endereços, que negócio) para decidir. O documento tem teto de 512 KB,
   * e esta porta abre a cada clique no botão: mandá-lo inteiro publicaria o
   * texto de um site que talvez nunca seja aceito, para transferir quatro
   * números.
   */
  static async getOffer(user, params) {
    return runWithLogs(
      log,
      "getOffer",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const loaded = await loadAsLeader(user, params.id_profile);
        if (loaded.error) return loaded;

        const [row, pending, request] = await Promise.all([
          CommunitySiteStorage.getByProfile(pool, params.id_profile),
          ManagedSiteOfferStorage.getPending(pool, params.id_profile),
          // O pedido (mig 243) vem na MESMA leitura: é ele que decide se o
          // painel desenha o botão "Pedir site" ou o aviso de que o pedido já
          // chegou. Numa segunda chamada, as duas metades da tela apareceriam
          // em momentos diferentes e o botão piscaria antes de virar aviso.
          ManagedSiteRequestStorage.getPending(pool, params.id_profile),
        ]);

        return {
          managed: isManaged(row),
          template: row?.template || null,
          is_published: !!row?.is_published,
          slug: await CommunitySiteStorage.getSlug(pool, params.id_profile),
          // O que está no ar hoje, resumido — é com isto que a tela escreve "o
          // seu site hoje" ao lado de "o que entra no lugar".
          current: row?.template
            ? SiteTemplates.summarizeTemplateData(row.template, row.template_data)
            : null,
          request: request
            ? { id_request: request.id_request, created_at: request.created_at }
            : null,
          // O preço do site autoral (mig 263), para o botão dizer quanto custa
          // ANTES do clique. Sai do plano, a mesma fonte que o pedido cobra.
          pricing: await (async () => {
            const p = await PlanStorage.getPlanBySlug(pool, MANAGED_SITE_PLAN_SLUG);
            return p && p.is_active
              ? { setup_cents: Number(p.setup_fee_cents) || 0, monthly_cents: Number(p.price_cents) || 0 }
              : null;
          })(),
          offer: pending
            ? {
                id_offer: pending.id_offer,
                template: pending.template,
                note: pending.note || "",
                created_at: pending.created_at,
                summary: SiteTemplates.summarizeTemplateData(
                  pending.template,
                  pending.template_data
                ),
              }
            : null,
        };
      }
    );
  }

  /**
   * O CLIENTE ACEITA A TROCA (mig 242).
   *
   * ⚠️ ESTA PORTA NÃO RECEBE CONTEÚDO, e é esse o desenho inteiro. O corpo
   * carrega só o id da oferta — o texto, as páginas e os links vêm da linha que
   * NÓS gravamos pela porta de admin. Aceitasse "data", esta seria exatamente a
   * brecha que a mig 241 trancou: qualquer líder apontaria o próprio site para
   * um tema nosso, com o conteúdo que quisesse. Ver utils/managedSite.js.
   *
   * ⚠️ E O ID NÃO É BUROCRACIA: ele pina a decisão na oferta que o cliente
   * ESTAVA VENDO. Sem ele, uma revisão nossa entre abrir o modal e apertar o
   * botão faria a pessoa confirmar um site que nunca leu — é o mesmo raciocínio
   * do if_version, e é por isso que revisar cria linha nova em vez de editar a
   * que está esperando.
   */
  static async acceptOffer(user, params, body) {
    return runWithLogs(
      log,
      "acceptOffer",
      () => ({
        id_user: user?.id_user,
        id_profile: params?.id_profile,
        id_offer: body?.id_offer,
      }),
      async () => {
        const loaded = await loadAsLeader(user, params.id_profile);
        if (loaded.error) return loaded;

        const id_offer = String(body?.id_offer || "");
        if (!id_offer) return { error: "Oferta não informada.", statusCode: 400 };

        const offer = await ManagedSiteOfferStorage.getPendingById(
          pool,
          params.id_profile,
          id_offer
        );
        if (!offer) {
          // Uma frase só para os três casos (id errado, oferta de outra
          // comunidade, oferta já decidida): distinguir entregaria a quem
          // adivinhasse um UUID a informação de quais comunidades têm oferta.
          return {
            error: "Esta oferta não está mais disponível. Abra o painel de novo.",
            statusCode: 409,
          };
        }

        // ⚠️ RE-NORMALIZA ANTES DE GRAVAR. O documento já passou pela porta de
        // admin, mas o que chega a tb_community_site passa pelo normalizador da
        // VEZ — e entre a oferta e o aceite pode ter havido deploy. Tema que
        // saiu do registro recusa aqui, em voz alta, em vez de aplicar um tema
        // que o front não sabe desenhar (lá o sintoma é 404 no site do cliente,
        // e ninguém relaciona à causa).
        const normalized = SiteTemplates.normalizeTemplateData(
          offer.template,
          offer.template_data
        );
        if (normalized.error) {
          return {
            error: "Este site pronto precisa de um ajuste nosso antes de entrar no ar.",
            statusCode: 409,
          };
        }

        // Gravar o site e decidir a oferta são um gesto só: separados, uma
        // falha no meio deixaria o site trocado com a oferta ainda "esperando"
        // — e o cliente aceitaria de novo o que já está valendo.
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const row = await CommunitySiteStorage.setManaged(client, params.id_profile, {
            template: offer.template,
            templateData: normalized.data,
            managed: true,
          });
          const decided = await ManagedSiteOfferStorage.decide(
            client,
            offer.id_offer,
            "accepted"
          );
          // O UPDATE só pega linha pendente. Não pegando, alguém decidiu esta
          // oferta entre a leitura e agora (duplo clique, duas abas) — e o
          // ROLLBACK é o que impede a segunda passagem de gravar de novo.
          if (!decided) {
            await client.query("ROLLBACK");
            return {
              error: "Esta oferta não está mais disponível. Abra o painel de novo.",
              statusCode: 409,
            };
          }
          await client.query("COMMIT");

          return {
            managed: true,
            template: row.template,
            is_published: !!row.is_published,
            slug: await CommunitySiteStorage.getSlug(pool, params.id_profile),
            current: SiteTemplates.summarizeTemplateData(row.template, row.template_data),
            offer: null,
          };
        } catch (e) {
          await client.query("ROLLBACK");
          throw e;
        } finally {
          client.release();
        }
      }
    );
  }

  /**
   * O CLIENTE NÃO DEVOLVE MAIS O SITE (2026-09-12) — o aceite é DEFINITIVO.
   *
   * ⚠️ ISTO INVERTE A PORTA DE SAÍDA DA MIG 242, e a inversão é deliberada.
   * O site pronto é um PRODUTO que nós escrevemos, entregamos e mantemos.
   * Enquanto devolver era um botão do cliente, construtor e site gerenciado
   * eram dois estados que a mesma comunidade alternava — e cada ida e volta
   * custava um aceite novo, um tema reapontado e mais uma chance de a pessoa
   * ficar olhando um site que não é o dela. Quem quiser voltar a montar o
   * próprio site abre OUTRO perfil; este aqui já foi entregue.
   *
   * ⚠️⚠️ QUEM AINDA DEVOLVE É O ADMIN (`ManagedSiteService.release`), e essa
   * metade NÃO pode ser fechada junto — é ela que conserta o NOSSO erro (tema
   * errado apontado, entrega na comunidade trocada). Fechando as duas, um
   * engano nosso viraria algo sem conserto fora de um UPDATE na mão em
   * produção, que é precisamente o que esta mudança existe para evitar.
   *
   * ⚠️ A ROTA CONTINUA MONTADA, e responde 410 em vez de 404: quem chega aqui
   * é um front antigo em cache ainda desenhando o botão que saiu, e "esta
   * porta não existe mais" é a única resposta que explica a tela. 404 diria
   * "nunca existiu" e mandaria procurar defeito onde não há.
   */
  static async releaseManaged(user, params) {
    return runWithLogs(
      log,
      "releaseManaged",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        // ⚠️ O GUARD DE POSSE VEM ANTES DA RECUSA. Recusando de cara, esta
        // porta responderia a mesma frase para qualquer logado — e viraria um
        // jeito de descobrir quais comunidades têm site gerenciado.
        const loaded = await loadAsLeader(user, params.id_profile);
        if (loaded.error) return loaded;

        return {
          error:
            "O seu site é mantido pela Freelandoo e não volta para o construtor. Fale com o suporte para mudar qualquer coisa nele.",
          statusCode: 410,
        };
      }
    );
  }

  static async getPublicBySlug(params) {
    return runWithLogs(
      log,
      "getPublicBySlug",
      () => ({ slug: params?.slug }),
      async () => {
        const slug = SiteSlug.normalizeSlug(params?.slug);
        if (!slug) return { error: "Site não encontrado", statusCode: 404 };

        const row = await CommunitySiteStorage.getPublicBySlug(pool, slug);
        if (!row || !row.is_published) {
          return { error: "Site não encontrado", statusCode: 404 };
        }
        // O MESMO predicado das portas de edição, também aqui. Sem esta linha,
        // um site publicado antes da regra continuaria no ar por um endereço
        // que nenhuma tela sabe mais editar — e um site que ninguém consegue
        // corrigir é pior do que um site que não existe. Aqui a resposta é 404
        // mesmo (esta porta é anônima e não tem a quem explicar).
        if (!CommunitySite.kindHasSite(row.kind)) {
          return { error: "Site não encontrado", statusCode: 404 };
        }

        // Anônimo por definição: esta porta não tem sessão.
        const open =
          row.kind !== "condo" && row.privacy !== "private";
        if (!open) {
          return {
            locked: true,
            slug: row.slug,
            id_profile: row.id_profile,
            community: { display_name: row.display_name, avatar_url: row.avatar_url },
            config: null,
          };
        }

        // Só depois da trava: o ramo `locked` acima devolve zero conteúdo, e a
        // vitrine de serviços é conteúdo. Buscá-la antes vazaria o catálogo do
        // líder de uma comunidade fechada para qualquer anônimo com o link.
        const showcase = await loadShowcase(row.id_profile, row.id_leader_user);

        return {
          locked: false,
          slug: row.slug,
          id_profile: row.id_profile,
          published_at: row.published_at,
          updated_at: row.updated_at,
          community: {
            display_name: row.display_name,
            avatar_url: row.avatar_url,
            bio: row.bio,
          },
          // ⚠️ É por aqui que o site gerenciado chega ao mundo. Sem `template`
          // nesta projeção a página abriria pelo canvas de seções — que num
          // site de tema está vazio —, e o resultado seria uma página em
          // branco no domínio do cliente, sem um único erro em lugar nenhum.
          template: await liveTemplate(row, showcase),
          config: toConfig(row),
          ...showcase,
        };
      }
    );
  }

  /**
   * Registra a imagem já enviada ao R2 pelo controller. O service não toca em
   * arquivo — recebe a URL pronta, como `CommunityService.setBanner` faz.
   *
   * A imagem NÃO é costurada na seção aqui: o construtor recebe a URL e a
   * coloca onde o usuário clicou, e o autosave grava a árvore inteira. Fazer o
   * backend adivinhar o destino criaria uma segunda escrita concorrente com o
   * autosave, sobre o mesmo documento.
   */
  static async assertCanUpload(user, params) {
    return runWithLogs(
      log,
      "assertCanUpload",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado", statusCode: 401 };

        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) {
          return { error: "Comunidade não encontrada", statusCode: 404 };
        }
        const blockedKind = siteBlockedByKind(community);
        if (blockedKind) return blockedKind;
        if (String(community.id_leader_user) !== String(id_user)) {
          return { error: "Apenas o líder pode enviar imagens do site." };
        }
        return { ok: true };
      }
    );
  }
  /**
   * O PRÓXIMO HORÁRIO LIVRE da equipe — a agenda viva do cartão de chamada.
   *
   * ═══ POR QUE ISTO NÃO VIAJA JUNTO DO SITE ═══
   *
   * A página pública é servida com ISR de 10 minutos. Um horário embutido nela
   * seria servido por até 10 minutos depois de a vaga ter sido tomada, e o
   * visitante clicaria em "Agendar agora" para descobrir que o horário não
   * existe mais. Por isso é porta própria, consultada pelo navegador a cada
   * visita, fora do cache da página.
   *
   * ═══ COMO A VARREDURA É BARATA ═══
   *
   * Dia a dia, TODOS os profissionais no mesmo dia antes de passar para o
   * seguinte: assim o primeiro horário encontrado é o mais cedo de verdade, e
   * a busca para no primeiro dia com vaga — que na prática é hoje ou amanhã.
   * O teto de 14 dias existe para agenda vazia não virar varredura infinita.
   *
   * Quem responde "tem vaga?" é o BookingAvailabilityService, o mesmo que a
   * tela de agendar usa: uma segunda conta de disponibilidade aqui divergiria
   * da que cobra, e o site anunciaria horário que o calendário recusa.
   */
  static async getNextSlot(user, params) {
    return runWithLogs(
      log,
      "getNextSlot",
      () => ({ id_profile: params?.id_profile }),
      async () => {
        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };

        // Mesma trava do resto do conteúdo interno: comunidade fechada não
        // conta pelo site o que esconde por dentro — nem a agenda de quem
        // atende nela.
        if (!(await canViewInside(community, user?.id_user || null))) {
          return { slot: null };
        }

        const roster = await loadRoster(params.id_profile, community.id_leader_user);
        if (roster.length === 0) return { slot: null };

        const team = roster.slice(0, MAX_SCANNED_PROFESSIONALS);
        const today = new Date();

        for (let day = 0; day < NEXT_SLOT_DAYS; day += 1) {
          const cursor = new Date(today);
          cursor.setDate(today.getDate() + day);
          const dateStr = toDateOnly(cursor);

          let best = null;
          for (const person of team) {
            const r = await BookingAvailabilityService.getAvailableSlots(
              person.id_profile,
              dateStr
            );
            const first = Array.isArray(r?.slots) ? r.slots[0] : null;
            if (!first?.start) continue;
            const start = String(first.start).slice(0, 5);
            if (!best || start < best.start) best = { start, person };
          }

          if (best) {
            return {
              slot: {
                date: dateStr,
                start: best.start,
                is_today: day === 0,
                professional: {
                  id_profile: best.person.id_profile,
                  name:
                    best.person.profile_name ||
                    best.person.user_name ||
                    best.person.username,
                  profession: best.person.taxonomy_declared_at
                    ? best.person.profession || null
                    : null,
                  avatar_url: best.person.avatar_url || null,
                },
              },
            };
          }
        }

        // Agenda sem nenhuma vaga nas próximas duas semanas: `null`, e nada de
        // inventar. O cartão esconde a linha em vez de prometer um horário.
        return { slot: null };
      }
    );
  }

  /** A equipe, para o construtor. Só o líder enxerga e mexe. */
  static async listProfessionals(user, params) {
    return runWithLogs(
      log,
      "professionals.list",
      () => ({ id_profile: params?.id_profile }),
      async () => {
        const guard = await assertLeader(user, params.id_profile);
        if (guard.error) return guard;
        return { professionals: await projectRoster(params.id_profile, guard.community) };
      }
    );
  }

  /**
   * Promove um membro a profissional do site.
   *
   * ⚠️ Isto NÃO é um papel na comunidade: não modera, não edita o site, não vê
   * o que membro não vê. É só "aparece no site como quem atende". Papel
   * continua sendo `tb_community_member.role`.
   *
   * Precisa ser MEMBRO — como a academia exige vínculo antes de promover a
   * professor. Publicar no site alguém que sequer entrou na comunidade daria ao
   * líder o poder de anunciar o trabalho de terceiros sem que eles soubessem.
   */
  static async addProfessional(user, params, body) {
    return runWithLogs(
      log,
      "professionals.add",
      () => ({ id_profile: params?.id_profile, username: body?.username }),
      async () => {
        const guard = await assertLeader(user, params.id_profile);
        if (guard.error) return guard;

        const target = await CommunityProfessionalStorage.findUserByUsername(
          pool,
          body?.username
        );
        if (!target) return { error: "Usuário não encontrado", statusCode: 404 };

        if (String(target.id_user) === String(guard.community.id_leader_user)) {
          return { error: "O líder já atende pelo site." };
        }

        const membership = await CommunityStorage.getMembership(
          pool,
          params.id_profile,
          target.id_user
        );
        if (!membership) {
          return {
            error: "A pessoa precisa ser membro da comunidade antes de entrar na equipe.",
          };
        }

        // Sem perfil-conta não há agenda nem serviços — o card nasceria morto.
        const person = await CommunityProfessionalStorage.getPersonByUser(pool, target.id_user);
        if (!person) return { error: "Esta conta ainda não tem perfil." };

        await CommunityProfessionalStorage.add(
          pool,
          params.id_profile,
          target.id_user,
          user.id_user
        );
        return { professionals: await projectRoster(params.id_profile, guard.community) };
      }
    );
  }

  static async removeProfessional(user, params) {
    return runWithLogs(
      log,
      "professionals.remove",
      () => ({ id_profile: params?.id_profile, target: params?.id_user }),
      async () => {
        const guard = await assertLeader(user, params.id_profile);
        if (guard.error) return guard;
        await CommunityProfessionalStorage.remove(pool, params.id_profile, params.id_user);
        return { professionals: await projectRoster(params.id_profile, guard.community) };
      }
    );
  }
}

// Só para teste (G-18): a vitrine não é exportada pela API pública do serviço.
CommunitySiteService.__test = { loadShowcase };

module.exports = CommunitySiteService;
