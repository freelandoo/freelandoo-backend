// src/services/CommunityService.js
// Regras da Comunidade: criação (tetos vendáveis), leitura, tema e
// entrada/saída de membros (Slice 2). Substitui o ClanService no novo conceito.

const pool = require("../databases");
const CommunityStorage = require("../storages/CommunityStorage");
const PortfolioFeedService = require("./portfolioFeed/PortfolioFeedService");
const EmeraldStorage = require("../storages/EmeraldStorage");
const FeatureFlagService = require("./FeatureFlagService");
const CondoRules = require("../utils/condoRules");
const { sanitizeAvatarUrl } = require("../utils/avatarUrl");
const CondoStorage = require("../storages/CondoStorage");
const StoryStorage = require("../storages/StoryStorage");
const TerritorialCommunity = require("../utils/territorialCommunity");
const CommunityPolicy = require("../utils/communityPolicy");
const AuthStorage = require("../storages/AuthStorage");
const { PLATFORM_KINDS } = require("../utils/gamesScore");
const { parseSport } = require("../utils/sports");
const { parseTopic } = require("../utils/politicsTopics");
const PoliticsStorage = require("../storages/PoliticsStorage");
const EventsStorage = require("../storages/EventsStorage");
const { isCategory: isEventCategory } = require("../utils/eventCategories");

/**
 * As marcas da PLATAFORMA POLÍTICA num post/recado (mig 474): o tema escolhido
 * no composer e a cidade do PERFIL do autor NA HORA de publicar (é o
 * recorte "Minha cidade"; trocar de cidade depois não reescreve o passado).
 * Fora da Política, nada.
 */
async function politicsTagsFor(community, id_user, body) {
  if (community?.kind !== "politics") return {};
  return { topic: parseTopic(body?.topic), cod_municipio: await PoliticsStorage.cityCodeOfUser(pool, id_user) };
}

/**
 * As marcas da PLATAFORMA EVENTOS num post/recado (mig 765): o evento de que o
 * post fala (`event_id` → o espaço do evento) e a categoria (a do evento, ou a
 * escolhida no composer) — o recorte "Minhas categorias". Evento inválido vira
 * post geral; fora de Eventos, nada.
 */
async function eventsTagsFor(community, body) {
  if (community?.kind !== "events") return {};
  const id = Number(body?.event_id);
  if (Number.isSafeInteger(id) && id > 0) {
    const tag = await EventsStorage.eventTag(pool, id);
    if (tag) return { id_event: tag.id_event, event_category: tag.category };
  }
  const cat = String(body?.event_category || "");
  return { event_category: isEventCategory(cat) ? cat : null };
}

/** As marcas de plataforma de um post/recado (Política + Eventos; cada uma só na sua). */
async function platformTagsFor(community, id_user, body) {
  return { ...(await politicsTagsFor(community, id_user, body)), ...(await eventsTagsFor(community, body)) };
}
const SubjectCommunityStorage = require("../storages/SubjectCommunityStorage");
const Subject = require("../utils/subjectCommunities");
const SpaceCaps = require("../utils/spaceCaps");
const PlanService = require("./PlanService");
const { BUSINESS_GATES } = require("../utils/businessPlan");
const { createLogger, runWithLogs } = require("../utils/logger");
const { normalizeFeedKind } = require("../utils/feedKind");
const { canViewLoadedCommunityInside } = require("./communityInsideAccess");

const log = createLogger("CommunityService");

// Nome do rascunho (mig 219). Serve de rótulo enquanto o líder não escolhe o
// dele — igual a "Meu carro"/"Meus games" da mig 211. É o mesmo texto do item
// do menu de espaços, para a comunidade recém-criada aparecer lá com o nome que
// a pessoa acabou de clicar.
const DRAFT_NAME = "Minha comunidade";
const COMMUNITY_KINDS = CondoRules.COMMUNITY_KINDS;

// Temporada (meta): prêmio bancado pela plataforma, mínimos anti-abuso.
const GOAL_PRIZE_POLENS = 100;
const GOAL_MIN_DAYS = 30;
const GOAL_MIN_MEMBERS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

class CommunityService {
  // ─── Criação ────────────────────────────────────────────────────────────────
  static async create(user, payload) {
    return runWithLogs(
      log,
      "create",
      () => ({ id_user: user?.id_user, id_machine: payload?.id_machine }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };

        const { display_name, id_machine, bio, avatar_url, theme, address } =
          payload || {};

        // Modalidade primeiro: ela decide o que é obrigatório. Antes a
        // validação vinha antes do `kind` e cobrava enxame de todo mundo.
        const kind = COMMUNITY_KINDS.includes(payload?.kind)
          ? payload.kind
          : "common";

        // RASCUNHO (mig 219): pedido sem nome E sem enxame é "cria vazia e abre",
        // a mesma porta de pet/carro/games desde a mig 211 — quem escolhe nome e
        // enxame é a própria página, no modo de edição em que o líder já cai.
        //
        // Exigir as DUAS ausências é de propósito: assim um formulário que
        // esqueceu o enxame continua levando o erro de sempre em vez de criar
        // silenciosamente uma comunidade sem enxame com o nome que a pessoa
        // digitou. Rascunho é só o pedido deliberadamente vazio.
        const isDraft =
          kind === "common" &&
          !String(display_name || "").trim() &&
          !id_machine;

        if (!isDraft) {
          if (!display_name || !String(display_name).trim()) {
            return { error: "O nome da comunidade é obrigatório." };
          }
          if (!id_machine) return { error: "O enxame é obrigatório." };
        }
        const bioStr = bio ? String(bio).trim() : null;
        if (bioStr && bioStr.length > 200) {
          return { error: "A bio deve ter no máximo 200 caracteres." };
        }

        // Modalidade (mig 196). 'academy' fica reservado: academia é a feature
        // própria (/academias, mig 176) — o seletor do front manda pra lá em
        // vez de criar uma comunidade vazia com esse rótulo.
        if (kind === "academy") {
          return {
            error:
              "Academia tem cadastro próprio: crie pela página de Academias.",
            statusCode: 400,
          };
        }
        if (kind === "condo") {
          const enabled = await FeatureFlagService.isEnabled("condominio");
          if (!enabled) {
            return { error: "Recurso indisponível no momento.", statusCode: 403 };
          }
          const addrErr = CondoRules.validateAddress(address);
          if (addrErr) return { error: addrErr, statusCode: 400 };
        }

        const client = await pool.connect();
        try {
          await client.query("BEGIN");

          // ⚠️ UM CONDOMÍNIO POR PESSOA (decisão do Alex, 2026-09-17). O teto
          // mora em `utils/spaceCaps` porque esta é UMA das três portas do
          // condomínio — as outras são o menu da foto de perfil e a PLANTA, e
          // um limite escrito só aqui deixaria as outras duas abertas.
          // No-op para as modalidades sem teto (comum, academia).
          const cap = await SpaceCaps.assertSingleSpace(client, { id_user, kind });
          if (cap) {
            await client.query("ROLLBACK");
            return cap;
          }

          // Condomínio não passa pelo gate de nível nem pelos tetos: não é
          // comunidade de enxame (não pontua XP nem ranking) — é utilidade do
          // prédio. Quem mora não pode ficar sem por já participar de outra.
          if (kind !== "condo") {
            // 1. Requisito: ter ao menos um perfil (mesmo guard do `join`).
            //
            // NÃO existe mais gate de nível (decisão do Alex, 2026-09-06):
            // criar comunidade deixou de ser prêmio de maturidade. O que ainda
            // limita é INGRESSO VENDIDO (os tetos abaixo), não XP.
            const sub = await CommunityStorage.getHighestSubprofile(
              client,
              id_user
            );
            if (!sub.has_subprofile) {
              await client.query("ROLLBACK");
              return {
                error: "Você precisa de pelo menos um perfil para criar uma comunidade.",
              };
            }

            // 2. Tetos de criação e participação
            const ent = await CommunityStorage.getEntitlement(client, id_user);
            const owned = await CommunityStorage.countOwned(client, id_user);
            if (owned >= ent.create_cap) {
              await client.query("ROLLBACK");
              return {
                error:
                  "Limite de comunidades criadas atingido. Compre um ingresso para criar mais.",
                create_cap: ent.create_cap,
                owned,
              };
            }
            const memberships = await CommunityStorage.countMemberships(
              client,
              id_user
            );
            if (memberships >= ent.member_cap) {
              await client.query("ROLLBACK");
              return {
                error:
                  "Limite de participação atingido. Compre um ingresso para entrar em mais comunidades.",
                member_cap: ent.member_cap,
                memberships,
              };
            }
          }

          // 3. Cria perfil-comunidade (líder) + adiciona o user como líder
          const community = await CommunityStorage.createCommunity(client, {
            id_user,
            id_machine: isDraft ? null : id_machine,
            display_name: isDraft ? DRAFT_NAME : String(display_name).trim(),
            bio: bioStr,
            avatar_url: sanitizeAvatarUrl(avatar_url),
            theme: theme ?? null,
            kind,
            address: kind === "condo" ? CondoRules.normalizeAddress(address) : null,
          });
          await CommunityStorage.addMember(
            client,
            community.id_profile,
            id_user,
            "leader"
          );

          await client.query("COMMIT");
          return community;
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch {
            /* conexão pode estar inutilizável */
          }
          log.error("create.fail", { id_user, error: err.message });
          return { error: "Não foi possível criar a comunidade." };
        } finally {
          client.release();
        }
      }
    );
  }

  // ─── Leitura ─────────────────────────────────────────────────────────────────
  // viewer (opcional) resolve membership/assinatura — a página precisa saber se
  // mostra o feed ou a trava de comunidade privada.
  static async getById(params, viewer) {
    return runWithLogs(
      log,
      "getById",
      () => ({ id_profile: params?.id_profile }),
      async () => {
        const community = await CommunityStorage.getById(
          pool,
          params.id_profile
        );
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };

        let membership = null;
        let viewer_sub_status = null;
        let viewer_sub = null;
        if (viewer?.id_user) {
          membership = await CommunityStorage.getMembership(pool, params.id_profile, viewer.id_user);
          const sub = await CommunityStorage.getLiveMemberSub(pool, params.id_profile, viewer.id_user);
          viewer_sub_status = sub ? sub.status : null;
          // A13: no trilho de custódia a tela mostra "pago até" / "vale até" e o botão de pagar o mês.
          const esc = await CommunityStorage.getViewerEscrowMemberSub(pool, params.id_profile, viewer.id_user);
          if (esc) {
            viewer_sub = {
              rail: "asaas_escrow",
              status: esc.status,
              paid_until: esc.paid_until,
              access_until: esc.status === "canceled" ? esc.access_until : null,
            };
          }
        }
        // A13: a porta paga está aberta pela plataforma? (só o sim/não e o porquê; nada do líder)
        let membership_checkout = null;
        if (community.privacy === "private" && Number(community.monthly_cents) > 0 && !membership) {
          membership_checkout = await require("./payments/StoreEscrowService")
            .publicCheckout({
              flow: "community_membership",
              sellerUserId: community.id_leader_user,
              amountCents: Number(community.monthly_cents),
            })
            .catch(() => null);
        }
        const viewer_membership = membership ? membership.role : null;
        const isAdmin = viewer_membership === "leader" || viewer_membership === "vice";

        // Os campos viewer_* são acrescentados DEPOIS da projeção de propósito:
        // eles descrevem o próprio viewer, não a comunidade — não são dado
        // alheio e não podem ser recortados.

        // Condomínio: endereço de rua e situação de moradia só para quem tem
        // direito. Visitante enxerga bairro/cidade/UF (é assim que ele acha o
        // prédio na busca) e nada mais.
        if (community.kind === "condo") {
          const resident = await this._resolveResident(community, viewer);
          const tier = CommunityPolicy.resolveTier({
            viewer,
            membership,
            isResident: !!resident?.confirmed,
          });
          const canSeeAddress = isAdmin || !!resident?.confirmed;
          const base = CondoRules.stripAddressColumns(community);
          return {
            community: {
              ...CommunityPolicy.projectCommunity(base, tier),
              address: canSeeAddress
                ? CondoRules.fullAddress(community)
                : CondoRules.publicAddress(community),
              address_is_full: canSeeAddress,
              viewer_is_member: !!viewer_membership,
              viewer_role: viewer_membership,
              viewer_sub_status,
              ...(viewer_sub ? { viewer_sub } : {}),
              ...(membership_checkout ? { membership_checkout } : {}),
              viewer_is_admin: isAdmin,
              viewer_is_resident: !!resident?.confirmed,
              viewer_has_pending_claim: !!resident?.pending,
              viewer_units: resident?.units || [],
              viewer_parking: resident?.parking || [],
            },
          };
        }

        // Bairro: o visitante vê bairro/cidade/UF (é como ele acha o lugar onde
        // acabou de se mudar) e a POSIÇÃO DELE — se já declarou residência e se
        // os vizinhos já reconheceram. Sem isso a tela não sabe se mostra
        // "entrar", "aguardando reconhecimento" ou "declarar residência".
        const resident = await this._resolveResident(community, viewer);
        const tier = CommunityPolicy.resolveTier({
          viewer,
          membership,
          isResident: !!resident.confirmed,
        });

        // Pet, carro e games (mig 210): o assunto é o que dá identidade à
        // página — sem ele o cabeçalho de "Rex" não diz que Rex é um vira-lata,
        // e o do "Honda Civic" não diz de que marca ele é. É leitura pública:
        // a comunidade existe para ser encontrada por esse rótulo.
        const subject = Subject.isSubjectKind(community.kind)
          ? await SubjectCommunityStorage.getSubject(pool, community.id_profile, community.kind)
          : null;

        // O NEGÓCIO (mig 234): as três portas do Plano Negócio, lidas do LÍDER
        // e não de quem olha — é o plano dele que decide se o negócio aceita
        // membro e se o site pode ser publicado. Leitura pública de propósito:
        // o visitante precisa saber que "Entrar" não existe aqui ANTES de
        // apertar, e o líder precisa ver a porta trancada para saber o que
        // comprar.
        const business_plan =
          community.kind === "common"
            ? await PlanService.businessGates(community.id_leader_user)
            : null;

        return {
          community: {
            ...CommunityPolicy.projectCommunity(community, tier),
            ...(subject ? { subject } : {}),
            ...(business_plan ? { business_plan } : {}),
            viewer_is_member: !!viewer_membership,
            viewer_role: viewer_membership,
            viewer_sub_status,
            ...(viewer_sub ? { viewer_sub } : {}),
            ...(membership_checkout ? { membership_checkout } : {}),
            ...(community.kind === "neighborhood"
              ? {
                  viewer_is_resident: !!resident.confirmed,
                  viewer_residence_status: resident.status || null,
                }
              : {}),
          },
        };
      }
    );
  }

  // ─── Privacidade (comunidade privada com mensalidade) ────────────────────────
  static async updatePrivacy(user, params, body) {
    return runWithLogs(
      log,
      "updatePrivacy",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile, privacy: body?.privacy }),
      async () => {
        const guard = await this._assertCommunityAdmin(user?.id_user, params?.id_profile);
        if (guard.error) return guard;

        const privacy = body?.privacy === "private" ? "private" : body?.privacy === "public" ? "public" : null;
        if (!privacy) return { error: "Privacidade inválida (public|private).", statusCode: 400 };

        if (privacy === "private") {
          const settings = await CommunityStorage.getSettings(pool);
          const monthly = Math.round(Number(body?.monthly_cents));
          if (!Number.isFinite(monthly) || monthly < Number(settings.min_monthly_cents)) {
            return {
              error: `A mensalidade mínima é R$ ${(Number(settings.min_monthly_cents) / 100).toFixed(2)}.`,
              statusCode: 400,
              min_monthly_cents: Number(settings.min_monthly_cents),
            };
          }
          const updated = await CommunityStorage.setPrivacy(pool, params.id_profile, {
            privacy: "private",
            monthly_cents: monthly,
          });
          return { ok: true, ...updated };
        }

        // private → public: membros atuais ficam (viraram gratuitos); as
        // assinaturas param de cobrar no fim do ciclo já pago.
        const updated = await CommunityStorage.setPrivacy(pool, params.id_profile, {
          privacy: "public",
          monthly_cents: null,
        });
        const CommunityMembershipService = require("./CommunityMembershipService");
        CommunityMembershipService.releaseAllSubscriptions(params.id_profile).catch((err) =>
          log.error("updatePrivacy.release_fail", { id_profile: params.id_profile, error: err.message })
        );
        return { ok: true, ...updated };
      }
    );
  }

  // Feed/mural interno: quem lê é decidido pela política da modalidade.
  // Temática pública é aberta; privada exige membro; territorial (condomínio,
  // e bairro quando chegar) é interna SEMPRE, com ou sem mensalidade.
  static async _assertCanViewPrivateContent(id_community, viewer) {
    const community = await CommunityStorage.getById(pool, id_community);
    if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };
    if (!CommunityPolicy.policyFor(community).feedRequiresMembership) return { community };
    if (!viewer?.id_user) return { locked: true, community };
    const membership = await CommunityStorage.getMembership(pool, id_community, viewer.id_user);
    if (!membership) return { locked: true, community };
    if (!(await this._condoInsider(community, membership, viewer.id_user))) {
      return { locked: true, community };
    }
    return { community };
  }

  // Segurança A1-15 (decidido 2026-11-12, pela recomendação): no condomínio,
  // a membresia NÃO basta para ver o lado de dentro. Reivindicar apartamento
  // já ocupado põe a pessoa como membro PENDENTE, e qualquer conta podia fazer
  // isso em qualquer prédio — o mural e os avisos ficavam a um clique. Dentro
  // é morador reconhecido ou a administração (síndico/vice), a mesma régua do
  // mural de bees (`communityInsideAccess`). Fora do condomínio, devolve true:
  // o resto das modalidades segue a membresia de sempre.
  static async _condoInsider(community, membership, id_user) {
    if (community?.kind !== "condo") return true;
    if (membership?.role === "leader" || membership?.role === "vice") return true;
    const resident = await this._resolveResident(community, { id_user });
    return !!resident?.confirmed;
  }

  // A listagem é pública, mas o RECORTE depende do viewer: contadores de
  // comunidade privada e de condomínio só saem para quem já é de dentro.
  // Uma consulta só resolve o vínculo do viewer com TODAS as comunidades dele
  // (listForUser) — não há N+1 aqui.
  static async listPublic(query, viewer) {
    return runWithLogs(
      log,
      "listPublic",
      () => ({ q: query?.q, viewer: viewer?.id_user ? "auth" : "anon" }),
      async () => {
        const communities = await CommunityStorage.listPublic(pool, {
          q: query?.q,
          id_machine: query?.id_machine,
          id_region: query?.id_region,
          kind: COMMUNITY_KINDS.includes(query?.kind) ? query.kind : null,
          limit: query?.limit,
          offset: query?.offset,
        });

        const roleByCommunity = new Map();
        if (viewer?.id_user) {
          const mine = await CommunityStorage.listForUser(pool, viewer.id_user);
          for (const row of mine) {
            roleByCommunity.set(String(row.id_profile), row.role);
          }
        }

        // Morador não é resolvido aqui: na listagem o único recurso em jogo é
        // `counters`, cujo mínimo é `member` — resolver residência por linha
        // custaria duas queries por card sem mudar nenhuma decisão.
        const projected = communities.map((row) => {
          const role = roleByCommunity.get(String(row.id_profile)) || null;
          const tier = CommunityPolicy.resolveTier({
            viewer,
            membership: role ? { role } : null,
          });
          return CommunityPolicy.projectCommunity(row, tier);
        });

        return { communities: projected };
      }
    );
  }

  // Saber QUEM está dentro é o dado mais sensível da comunidade. O tier mínimo
  // vem da política: temática pública libera; temática privada exige membro;
  // territorial exige morador confirmado (ou a administração).
  static async getMembers(params, viewer) {
    return runWithLogs(
      log,
      "getMembers",
      () => ({ id_profile: params?.id_profile, viewer: viewer?.id_user ? "auth" : "anon" }),
      async () => {
        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };

        const membership = viewer?.id_user
          ? await CommunityStorage.getMembership(pool, params.id_profile, viewer.id_user)
          : null;
        const isAdmin = membership?.role === "leader" || membership?.role === "vice";

        const resident = await this._resolveResident(community, viewer);

        const policy = CommunityPolicy.policyFor(community);
        const tier = CommunityPolicy.resolveTier({
          viewer,
          membership,
          isResident: !!resident?.confirmed,
        });

        if (!CommunityPolicy.can(policy, "memberList", tier)) {
          return {
            error:
              community.kind === "condo"
                ? "Somente moradores do condomínio veem esta lista."
                : "Somente membros da comunidade veem esta lista.",
            statusCode: 403,
          };
        }

        if (community.kind === "condo") {
          // Morador vê os vizinhos; a unidade de cada um só aparece para o
          // administrador (o morador comum vê nome, não onde a pessoa mora).
          const members = await CondoStorage.listResidents(pool, params.id_profile, {
            with_units: isAdmin,
          });
          return { members };
        }

        const members = await CommunityStorage.listMembers(
          pool,
          params.id_profile
        );
        return { members };
      }
    );
  }

  static async listMine(user) {
    return runWithLogs(
      log,
      "listMine",
      () => ({ id_user: user?.id_user }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        const communities = await CommunityStorage.listForUser(pool, id_user);
        return { communities };
      }
    );
  }

  static async getFeed(params, query, viewer) {
    return runWithLogs(
      log,
      "getFeed",
      () => ({ id_profile: params?.id_profile, kind: query?.kind }),
      async () => {
        const gate = await this._assertCanViewPrivateContent(params.id_profile, viewer);
        if (gate.error) return gate;
        if (gate.locked) return { items: [], locked: true };
        const kindRaw = query?.kind;
        const kind = normalizeFeedKind(kindRaw);
        const items = await CommunityStorage.listItems(
          pool,
          params.id_profile,
          kind,
          query?.limit,
          query?.offset
        );
        return { items };
      }
    );
  }

  static async getCreationEligibility(user) {
    return runWithLogs(
      log,
      "getCreationEligibility",
      () => ({ id_user: user?.id_user }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        const client = await pool.connect();
        try {
          const sub = await CommunityStorage.getHighestSubprofile(
            client,
            id_user
          );
          const ent = await CommunityStorage.getEntitlement(client, id_user);
          const owned = await CommunityStorage.countOwned(client, id_user);
          const memberships = await CommunityStorage.countMemberships(
            client,
            id_user
          );
          return {
            eligible:
              sub.has_subprofile &&
              owned < ent.create_cap &&
              memberships < ent.member_cap,
            // Sem gate de nível: `required_level` fica em 0 (e não some) para
            // o front antigo, que compara `current_level >= required_level`,
            // continuar liberando o botão enquanto o deploy dele não sai.
            required_level: 0,
            current_level: sub.lvl,
            create_cap: ent.create_cap,
            member_cap: ent.member_cap,
            owned,
            memberships,
          };
        } finally {
          client.release();
        }
      }
    );
  }

  // ─── Edição da comunidade ─────────────────────────────────────────────────────
  /**
   * Guard reutilizável de TODA escrita de administração: perfil, tema, foto,
   * banner, privacidade, temporada e avisos passam por aqui.
   *
   * ⚠️ E ELE TEM DOIS REGIMES, porque existem dois tipos de espaço nesta tela.
   * Numa COMUNIDADE (comum, condomínio, bairro, pet, carro) quem manda é o
   * LÍDER — ela é dele. Numa PLATAFORMA (games e Financeiro, migs 229/232)
   * não existe líder: `id_leader_user` é NULL de propósito, ninguém entra e
   * ninguém é promovido, e quem edita nome, foto e CORES é o ADMIN DA
   * PLATAFORMA (pedido do Alex, 2026-09-09: "só o admin da plataforma pode
   * alterar (...) e as cores só o admin pode alterar").
   *
   * ⚠️ O REGIME É ESCOLHIDO NUM LUGAR SÓ. Espalhado por cada escrita, a que
   * esquecesse deixaria uma porta da plataforma aberta para quem abrisse a
   * tela primeiro — e, como o líder é NULL, nem o admin conseguiria usar as
   * outras.
   */
  static async _assertCommunityAdmin(id_user, id_profile) {
    if (!id_user) return { error: "Usuário não autenticado" };
    const community = await CommunityStorage.getById(pool, id_profile);
    if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };

    if (PLATFORM_KINDS.includes(community.kind)) {
      const isPlatformAdmin = await AuthStorage.isAdmin(pool, id_user);
      if (!isPlatformAdmin) {
        return { error: "Só o administrador da plataforma pode editar.", statusCode: 403 };
      }
      return { community };
    }

    if (String(community.id_leader_user) !== String(id_user)) {
      return { error: "Apenas o líder pode editar a comunidade." };
    }
    return { community };
  }

  static async updateProfile(user, params, body) {
    return runWithLogs(
      log,
      "updateProfile",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const guard = await this._assertCommunityAdmin(user?.id_user, params?.id_profile);
        if (guard.error) return guard;

        const patch = {};
        if (body?.display_name !== undefined) {
          const name = String(body.display_name || "").trim();
          if (!name) return { error: "O nome da comunidade é obrigatório." };
          if (name.length > 80) {
            return { error: "O nome deve ter no máximo 80 caracteres." };
          }
          patch.display_name = name;
        }
        if (body?.bio !== undefined) {
          const bio = body.bio ? String(body.bio).trim() : null;
          if (bio && bio.length > 200) {
            return { error: "A bio deve ter no máximo 200 caracteres." };
          }
          patch.bio = bio;
        }
        // Enxame (mig 219): a comunidade comum nasce sem ele e o líder escolhe
        // aqui, na mesma tela e no mesmo Salvar de nome e bio.
        //
        // SÓ a modalidade 'common' tem enxame. Condomínio, bairro, pet, carro e
        // games são isentos por decisão de taxonomia (migs 204/210): "Golden
        // Retriever" não é categoria profissional. Sem esta trava, um PATCH
        // grudaria um enxame na comunidade do prédio e ela apareceria na vitrine
        // de um enxame que ninguém escolheu — a categoria fantasma de novo.
        if (body?.id_machine !== undefined) {
          if ((guard.community.kind || "common") !== "common") {
            return { error: "Esta modalidade de comunidade não tem enxame." };
          }
          const raw = body.id_machine;
          const idm =
            raw === null || raw === "" ? null : Number.parseInt(raw, 10);
          if (idm !== null && !Number.isInteger(idm)) {
            return { error: "Enxame inválido." };
          }
          if (idm !== null && !(await CommunityStorage.machineExists(pool, idm))) {
            return { error: "Enxame inválido." };
          }
          patch.id_machine = idm;
        }
        if (Object.keys(patch).length === 0) {
          return { error: "Nada para atualizar." };
        }
        const updated = await CommunityStorage.updateProfile(
          pool,
          params.id_profile,
          patch
        );
        return updated || { error: "Comunidade não encontrada", statusCode: 404 };
      }
    );
  }

  // Persiste a URL já enviada ao R2 (o controller faz o upload).
  static async setAvatar(user, params, avatar_url) {
    return runWithLogs(
      log,
      "setAvatar",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const guard = await this._assertCommunityAdmin(user?.id_user, params?.id_profile);
        if (guard.error) return guard;
        const updated = await CommunityStorage.setAvatar(
          pool,
          params.id_profile,
          avatar_url
        );
        return updated || { error: "Comunidade não encontrada", statusCode: 404 };
      }
    );
  }

  static async setBanner(user, params, banner_url) {
    return runWithLogs(
      log,
      "setBanner",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const guard = await this._assertCommunityAdmin(user?.id_user, params?.id_profile);
        if (guard.error) return guard;
        const updated = await CommunityStorage.setBanner(
          pool,
          params.id_profile,
          banner_url
        );
        return updated || { error: "Comunidade não encontrada", statusCode: 404 };
      }
    );
  }

  // ─── Feed estilo grupo (posts dos membros + recados só-texto) ───────────────
  // Feed unificado (posts + bees + recados), cronológico, no shape FeedPost do
  // /feed. Posts e recados saem de fontes distintas e são mesclados em JS por uma
  // chave de ordenação comum (ts, key textual): post → uuid; recado → 'r<id>'.
  static _isoTs(ts) {
    return ts instanceof Date ? ts.toISOString() : String(ts);
  }

  static async getFeedPosts(params, query, viewer) {
    return runWithLogs(
      log,
      "getFeedPosts",
      () => ({ id_profile: params?.id_profile, cursor: query?.cursor || null }),
      async () => {
        const gate = await this._assertCanViewPrivateContent(params.id_profile, viewer);
        if (gate.error) return gate;
        if (gate.locked) return { items: [], next_cursor: null, has_more: false, locked: true };
        let before_ts = null;
        let before_key = null;
        if (query?.cursor) {
          try {
            const decoded = Buffer.from(String(query.cursor), "base64").toString("utf8");
            const sep = decoded.lastIndexOf("|");
            if (sep > 0) {
              before_ts = decoded.slice(0, sep);
              before_key = decoded.slice(sep + 1);
            }
          } catch {
            /* cursor inválido — começa do início */
          }
        }
        const limit = Math.min(Math.max(Number(query?.limit) || 12, 1), 24);

        // +1 em cada fonte garante que o top-`limit` da mescla está completo.
        //
        // ⚠️ `author` É O RECORTE DA VITRINE DE POSTS, E ELE TEM DOIS REGIMES.
        //
        // `me` sai do TOKEN e vale em QUALQUER comunidade — é a pessoa pedindo
        // os próprios posts, e ela já pode vê-los.
        //
        // Um ID explícito ("os posts do @fulano dentro da plataforma") só é
        // aceito quando a comunidade é PLATAFORMA, e essa condição é a regra
        // inteira: numa plataforma ninguém entra, o feed é público e
        // comunitário, então filtrar por autor não revela nada que rolar o
        // mural já não revelasse. Numa comunidade FECHADA seria o oposto —
        // daria a qualquer um uma listagem por autor de dentro de um lugar em
        // que ele não entrou. Fora da plataforma o id é IGNORADO (cai no mural
        // inteiro, que é o que ele já podia ver), nunca recusado: a porta é a
        // mesma para as sete modalidades, e um 400 aqui quebraria o mural de
        // quem só passou o parâmetro à toa.
        const isPlatform = PLATFORM_KINDS.includes(gate.community?.kind);
        // UUID conferido antes de virar parâmetro: id torto não é injeção (o
        // valor vai bindado), mas estoura 22P02 no cast e derrubaria a leitura
        // inteira do mural com erro de servidor.
        const asked = String(query?.author || "");
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(asked);
        const author_id_user =
          asked === "me"
            ? viewer?.id_user || null
            : isPlatform && isUuid
              ? asked
              : null;

        // ─── O FEED DAS PLATAFORMAS DE ASSUNTO (migs 259 e 262) ───────────
        // Carro e pet são UMA comunidade por carro/bicho do dono, e o que junta
        // os donos é ESTE feed: a página de qualquer carro mostra os posts de
        // TODOS os carros do site ("all"), ou só os dos donos do mesmo modelo
        // ("same_model"); o pet, o mesmo com a raça ("same_breed"). Mesma
        // consulta do mural, com uma LISTA de comunidades no lugar de uma só.
        //
        // Games é UMA linha para o site inteiro (mig 232): ali o recorte não é
        // de comunidades, é de AUTORES — quem declarou o mesmo jogo atual.
        //
        // A resposta devolve o escopo valendo (`car_scope`/`pet_scope`/
        // `game_scope`) e, quando o "meu" não existe, o motivo (`needs_*`) —
        // para a tela dizer o que fazer em vez de parecer vazia.
        let feedScope = params.id_profile;
        let author_game_key = null;
        let sport = null;
        let topic = null;
        let cod_municipio = null;
        let id_event = null;
        let event_categories = null;
        const scopeInfo = {};
        const empty = (extra) => ({ items: [], next_cursor: null, has_more: false, ...scopeInfo, ...extra });
        const kind = gate.community?.kind;
        const SUBJECT_SCOPE = {
          car: { key: "car_scope", same: "same_model", needs: "needs_car_model", list: "listCarCommunityIds", arg: "sameModelAsUser" },
          pet: { key: "pet_scope", same: "same_breed", needs: "needs_pet_breed", list: "listPetCommunityIds", arg: "sameBreedAsUser" },
        };
        const subj = SUBJECT_SCOPE[kind];
        if (subj) {
          const scope = query?.scope === subj.same ? subj.same : "all";
          scopeInfo[subj.key] = scope;
          const mineOf = scope === subj.same ? viewer?.id_user || null : null;
          // "O mesmo que o meu" sem sessão não tem "meu".
          if (scope === subj.same && !mineOf) return empty({ [subj.needs]: true });
          const ids = await SubjectCommunityStorage[subj.list](pool, { [subj.arg]: mineOf });
          if (scope === "all" && !ids.includes(params.id_profile)) {
            // A comunidade da página entra sempre no "todos" — inclusive
            // quando ela é privada e quem olha já passou pela trava acima.
            ids.push(params.id_profile);
          }
          // Vazio no recorte = nenhum dos meus tem modelo/raça escolhido: o
          // próprio pet/carro de quem olha casaria consigo mesmo se tivesse.
          if (!ids.length) return empty({ [subj.needs]: true });
          feedScope = ids;
        } else if (kind === "games") {
          const scope = query?.scope === "same_game" ? "same_game" : "all";
          scopeInfo.game_scope = scope;
          if (scope === "same_game") {
            author_game_key = await SubjectCommunityStorage.getCurrentGameKey(pool, viewer?.id_user || null);
            if (!author_game_key) return empty({ needs_current_game: true });
          }
        } else if (kind === "fitness") {
          // ESPORTES (mig 306): "Meu esporte" é o recorte por POST — o esporte
          // que o autor escolheu ao publicar —, e não por autor como no Games:
          // quem joga futebol e treina na academia posta nos dois.
          const scope = query?.scope === "my_sport" ? "my_sport" : "all";
          scopeInfo.sport_scope = scope;
          if (scope === "my_sport") {
            if (!viewer?.id_user) return empty({ needs_sport: true });
            const r = await pool.query(`SELECT sport FROM public.tb_user_sport WHERE id_user = $1`, [viewer.id_user]);
            sport = parseSport(r.rows[0]?.sport);
            if (!sport) return empty({ needs_sport: true });
            scopeInfo.sport = sport;
          }
        } else if (kind === "politics") {
          // POLÍTICA (mig 474): dois recortes que se somam — o TEMA do post
          // (`?topic=`) e "Minha cidade" (`?scope=my_city`: posts publicados por
          // quem morava na mesma cidade de quem olha). Tema inválido = todos.
          topic = parseTopic(query?.topic);
          scopeInfo.topic = topic;
          const scope = query?.scope === "my_city" ? "my_city" : "all";
          scopeInfo.city_scope = scope;
          if (scope === "my_city") {
            if (!viewer?.id_user) return empty({ needs_municipio: true });
            // A cidade do PERFIL de quem olha (Estado + Município do Editar perfil).
            cod_municipio = await PoliticsStorage.cityCodeOfUser(pool, viewer.id_user);
            if (!cod_municipio) return empty({ needs_municipio: true });
            scopeInfo.cod_municipio = cod_municipio;
          }
        } else if (kind === "events") {
          // EVENTOS (mig 765): o ESPAÇO DO EVENTO é este feed recortado pelo
          // evento do post (`?event_id=`) — não existe comunidade por evento.
          // "Minhas categorias" (`?scope=my_categories`) = categoria do post
          // entre as favoritas de quem olha (escolha feita como a do esporte).
          const ev = Number(query?.event_id);
          if (Number.isSafeInteger(ev) && ev > 0) {
            id_event = ev;
            scopeInfo.event_id = ev;
          }
          const scope = query?.scope === "my_categories" ? "my_categories" : "all";
          scopeInfo.category_scope = scope;
          if (scope === "my_categories") {
            if (!viewer?.id_user) return empty({ needs_categories: true });
            const favs = await EventsStorage.favoriteCategories(pool, viewer.id_user);
            if (!favs || !favs.length) return empty({ needs_categories: true });
            event_categories = favs;
            scopeInfo.categories = favs;
          }
        }

        const [postRows, recadoRows] = await Promise.all([
          CommunityStorage.listCommunityFeedPosts(pool, feedScope, {
            viewer_id_user: viewer?.id_user || null,
            limit: limit + 1,
            before_ts,
            before_key,
            author_id_user,
            author_game_key,
            sport,
            topic,
            cod_municipio,
            id_event,
            event_categories,
          }),
          CommunityStorage.listCommunityRecados(pool, feedScope, {
            limit: limit + 1,
            before_ts,
            before_key,
            author_id_user,
            author_game_key,
            sport,
            topic,
            cod_municipio,
            id_event,
            event_categories,
          }),
        ]);

        const shape = (row, isRecado) => {
          const item = PortfolioFeedService.shapeRow(row);
          if (isRecado) {
            item.is_recado = true;
            item.recado_id = Number(row.recado_id);
            item.author_user_id = row.id_author_user || null;
          }
          return {
            item,
            _ts: new Date(this._isoTs(row.published_at)).getTime() || 0,
            _iso: this._isoTs(row.published_at),
            _key: String(row.post_id),
          };
        };

        // ⚠️ DEDUPE POR POST: no feed de carros o mesmo post pode estar ligado
        // a dois carros do mesmo dono, e viria duas vezes. No mural de uma
        // comunidade só isso nunca acontece, e o filtro não custa nada.
        const seen = new Set();
        const merged = [
          ...postRows.map((r) => shape(r, false)),
          ...recadoRows.map((r) => shape(r, true)),
        ]
          .filter((x) => (seen.has(x._key) ? false : (seen.add(x._key), true)))
          .sort((a, b) => {
            if (a._ts !== b._ts) return b._ts - a._ts;
            return a._key < b._key ? 1 : a._key > b._key ? -1 : 0;
          });

        const hasMore = merged.length > limit;
        const page = hasMore ? merged.slice(0, limit) : merged;
        const items = page.map((x) => x.item);
        if (kind === "events" && items.length) {
          // O cartão diz de qual evento o post fala (link para o espaço dele).
          const refs = await EventsStorage.feedRefs(pool, params.id_profile, items.map((it) => String(it.post_id)));
          for (const it of items) {
            const ref = refs.get(String(it.post_id));
            it.event_ref = ref?.id_event ? { id_event: Number(ref.id_event), title: ref.title } : null;
            it.event_category = ref?.event_category || null;
          }
        }
        let next_cursor = null;
        if (hasMore && page.length) {
          const last = page[page.length - 1];
          next_cursor = Buffer.from(`${last._iso}|${last._key}`, "utf8").toString("base64");
        }
        return { items, next_cursor, has_more: hasMore, ...scopeInfo };
      }
    );
  }

  // Cria um recado (nota só-texto) no feed da comunidade. Só membros publicam.
  /**
   * Resolve "esta pessoa é MORADORA desta comunidade?" para qualquer
   * modalidade. Um lugar só: o predicado do §4.2 é o mesmo nas duas, muda o
   * ESCOPO — condomínio resolve pelo endereço, bairro pelo território.
   *
   * Existe para que `kind === 'condo'` não continue espalhado pelos guards.
   * Era assim que os vazamentos nasciam: alguém escrevia um guard novo e
   * esquecia metade das modalidades. Modalidade não-territorial devolve
   * `confirmed: false` sem tocar o banco — lá "morador" não quer dizer nada.
   */
  /**
   * "Esta pessoa mora aqui?" — DELEGADO, nunca reescrito.
   *
   * ⚠️ Este método já foi a cópia canônica da regra, e virou a segunda quando a
   * vitrine e o delivery precisaram da mesma resposta. Agora ele só repassa
   * para `utils/territorialCommunity.resolveResident`, que é a fonte única das
   * DUAS formas de chegar no vínculo (condomínio pelo endereço, bairro pelo
   * território). Escrever a regra aqui de novo faria a página dizer que a
   * pessoa mora enquanto a vitrine diz que não — sem erro nenhum aparecer.
   */
  static async _resolveResident(community, viewer) {
    return TerritorialCommunity.resolveResident(pool, community, viewer?.id_user);
  }

  static async createRecado(user, params, body) {
    return runWithLogs(
      log,
      "createRecado",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        const text = String(body?.body || "").trim();
        if (!text) return { error: "Escreva o recado." };
        if (text.length > 2000) {
          return { error: "O recado deve ter no máximo 2000 caracteres." };
        }
        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };
        // Plataforma (games, financeiro, esportes) não tem membros — a MESMA
        // isenção do linkFeedItem. Sem ela, o Recado do menu "+" das
        // plataformas respondia "você precisa ser membro" a todo mundo.
        if (!PLATFORM_KINDS.includes(community.kind)) {
          const membership = await CommunityStorage.getMembership(pool, params.id_profile, id_user);
          if (!membership) {
            return { error: "Você precisa ser membro para publicar na comunidade." };
          }
          // A1-13: no condomínio, pendente não publica (só morador ou síndico).
          if (!(await this._condoInsider(community, membership, id_user))) {
            return {
              error: "Confirme sua unidade para publicar no condomínio.",
              statusCode: 403,
              needs_claim: true,
            };
          }
        }
        const id = await CommunityStorage.createRecado(pool, params.id_profile, {
          body: text,
          id_author_user: id_user,
          sport: community.kind === "fitness" ? parseSport(body?.sport) : null,
          ...(await platformTagsFor(community, id_user, body)),
        });
        return { ok: true, id };
      }
    );
  }

  // Remove um recado: o próprio autor OU o líder da comunidade.
  static async deleteRecado(user, params) {
    return runWithLogs(
      log,
      "deleteRecado",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile, id: params?.id_feed_item }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };
        const item = await CommunityStorage.getFeedItem(pool, params.id_feed_item);
        if (!item || item.kind !== "recado" || String(item.id_community_profile) !== String(params.id_profile)) {
          return { error: "Recado não encontrado", statusCode: 404 };
        }
        const isLeader = String(community.id_leader_user) === String(id_user);
        const isAuthor = String(item.id_author_user) === String(id_user);
        if (!isLeader && !isAuthor) return { error: "Sem permissão para remover." };
        const ok = await CommunityStorage.deleteRecado(pool, params.id_profile, params.id_feed_item);
        return { ok };
      }
    );
  }

  // Registra o retorno de um link de share (público; chamado pela rota /cs).
  /**
   * Visita pelo link de share. A marca do visitante (dedupe) é HMAC do IP real
   * + navegador com chave do servidor — quem compartilhou não consegue
   * fabricá-la (A1-12). Ids que não são UUID nem chegam ao banco.
   */
  static async logShareVisit(params, { ip, userAgent }) {
    return runWithLogs(
      log,
      "logShareVisit",
      () => ({ id_profile: params?.id_profile, member: params?.id_member_user }),
      async () => {
        const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const id_member_user = String(params?.id_member_user || "");
        const id_portfolio_item = String(params?.id_portfolio_item || "");
        if (!UUID.test(String(params?.id_profile || "")) || !UUID.test(id_member_user) || !UUID.test(id_portfolio_item)) {
          return { ok: false };
        }
        const visitor_hash = require("crypto")
          .createHmac("sha256", String(process.env.JWT_SECRET || "freelandoo"))
          .update(`share-visitor|${ip || ""}|${String(userAgent || "").slice(0, 300)}`)
          .digest("hex")
          .slice(0, 40);
        const counted = await CommunityStorage.logShareReturn(pool, {
          id_community: params.id_profile,
          id_member_user,
          id_portfolio_item,
          visitor_hash,
        });
        return { ok: true, counted };
      }
    );
  }

  // Liga um post/bee do membro ao feed da comunidade (chamado pelo composer).
  static async linkFeedItem(user, params, body) {
    return runWithLogs(
      log,
      "linkFeedItem",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        const id_portfolio_item = body?.id_portfolio_item;
        if (!id_portfolio_item) return { error: "Post não informado." };

        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };

        // Precisa ser membro da comunidade — MENOS numa PLATAFORMA (o
        // Financeiro da mig 229 e o games da mig 232), que é do site inteiro e
        // onde ninguém entra: exigir membresia ali seria cobrar uma porta que
        // não existe, e o composer devolveria "você precisa ser membro" a todo
        // usuário logado.
        //
        // ⚠️ FOI ISTO QUE FEZ O FEED DE GAMES NÃO SER COMUNITÁRIO até a mig
        // 232: sem membros e sem a isenção, só o dono do espaço publicava nele.
        // "O feed é da plataforma" (Alex, 2026-09-09) mora nesta linha.
        if (!PLATFORM_KINDS.includes(community.kind)) {
          const membership = await CommunityStorage.getMembership(pool, params.id_profile, id_user);
          if (!membership) {
            return { error: "Você precisa ser membro para publicar na comunidade." };
          }
          // A1-13: no condomínio, pendente não publica (só morador ou síndico).
          if (!(await this._condoInsider(community, membership, id_user))) {
            return {
              error: "Confirme sua unidade para publicar no condomínio.",
              statusCode: 403,
              needs_claim: true,
            };
          }
        }
        // E o post tem que ser dele (anti-spoof). Vale para o Financeiro
        // também: sem membresia, ESTE é o único guard que impede alguém de
        // pendurar o post de um desconhecido no mural de todo mundo.
        const owns = await CommunityStorage.itemBelongsToUser(pool, id_portfolio_item, id_user);
        if (!owns) return { error: "Este post não é seu." };

        // Post exclusivo de OUTRA comunidade privada não pode ser republicado.
        const exclusiveOf = await CommunityStorage.getItemExclusiveCommunity(pool, id_portfolio_item);
        if (exclusiveOf && String(exclusiveOf) !== String(params.id_profile)) {
          return { error: "Este post é exclusivo de outra comunidade privada." };
        }

        // Comunidade privada: o post vira EXCLUSIVO dela (some do /feed, bees e
        // perfil público — "fica só lá dentro"). Só se não estiver ligado a
        // nenhuma outra comunidade.
        // CONDOMÍNIO é sempre exclusivo, pago ou não: o que se posta no mural
        // do prédio não pode vazar pro feed global nem pro perfil público do
        // morador (mig 196).
        //
        // ONDE A POLÍTICA NÃO OBRIGA, QUEM ESCOLHE É O AUTOR: o composer manda
        // `exclusive: true` quando ele troca o destino para "só nesta
        // comunidade". O padrão é publicar nos DOIS (comunidade + feed geral),
        // e é por isso que a escolha entra como um opt-in e não como um campo
        // obrigatório — cliente que não conhece o campo continua publicando
        // como sempre publicou.
        //
        // ⚠️ A ordem do `||` é a regra: a política vem PRIMEIRO e não é
        // negociável. `exclusive: false` num condomínio ou numa comunidade
        // privada não solta o post para o feed global — seria a porta dos
        // fundos que a mig 173 e a 196 existem para fechar.
        const policyExclusive = CommunityPolicy.policyFor(community).contentIsExclusive;
        const isExclusive = policyExclusive || body?.exclusive === true;
        if (isExclusive) {
          const elsewhere = await CommunityStorage.itemLinkedElsewhere(pool, id_portfolio_item, params.id_profile);
          if (elsewhere) {
            return { error: "Este post já está publicado em outra comunidade e não pode virar exclusivo." };
          }
        }

        // Esportes (mig 306): o esporte escolhido no composer. Inválido ou
        // ausente vira NULL — o post publica do mesmo jeito, só não entra em
        // nenhum "Meu esporte".
        const linked = await CommunityStorage.linkFeedItem(
          pool,
          params.id_profile,
          id_portfolio_item,
          id_user,
          community.kind === "fitness" ? parseSport(body?.sport) : null,
          await platformTagsFor(community, id_user, body)
        );
        if (isExclusive) {
          await CommunityStorage.setItemExclusiveCommunity(pool, id_portfolio_item, params.id_profile);
        }
        return { ok: true, linked };
      }
    );
  }

  // Remove um post do feed da comunidade: o próprio autor OU o líder.
  static async unlinkFeedItem(user, params) {
    return runWithLogs(
      log,
      "unlinkFeedItem",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile, item: params?.id_portfolio_item }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };
        const isLeader = String(community.id_leader_user) === String(id_user);
        const owns = await CommunityStorage.itemBelongsToUser(pool, params.id_portfolio_item, id_user);
        if (!isLeader && !owns) return { error: "Sem permissão para remover." };
        const ok = await CommunityStorage.unlinkFeedItem(pool, params.id_profile, params.id_portfolio_item);
        // Se o post era exclusivo DESTA comunidade, volta a ser público.
        const exclusiveOf = await CommunityStorage.getItemExclusiveCommunity(pool, params.id_portfolio_item);
        if (exclusiveOf && String(exclusiveOf) === String(params.id_profile)) {
          await CommunityStorage.setItemExclusiveCommunity(pool, params.id_portfolio_item, null);
        }
        return { ok };
      }
    );
  }

  // Guard de leitura por política. Devolve { community } quando liberado, ou
  // { error, statusCode } quando não. Usado por /goal e /benchmark, que até o
  // desenho macro respondiam sem nenhuma autenticação (C2).
  static async _assertCanRead(id_community, viewer, resource) {
    const community = await CommunityStorage.getById(pool, id_community);
    if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };

    const membership = viewer?.id_user
      ? await CommunityStorage.getMembership(pool, id_community, viewer.id_user)
      : null;
    const resident = await this._resolveResident(community, viewer);

    const policy = CommunityPolicy.policyFor(community);
    const tier = CommunityPolicy.resolveTier({
      viewer,
      membership,
      isResident: !!resident?.confirmed,
    });
    if (!CommunityPolicy.can(policy, resource, tier)) {
      return { error: "Conteúdo restrito aos membros desta comunidade.", statusCode: 403 };
    }
    return { community };
  }

  // ─── Benchmark ────────────────────────────────────────────────────────────────
  static async getBenchmark(params, viewer) {
    return runWithLogs(
      log,
      "getBenchmark",
      () => ({ id_profile: params?.id_profile }),
      async () => {
        const gate = await this._assertCanRead(params.id_profile, viewer, "benchmark");
        if (gate.error) return gate;

        const benchmark = await CommunityStorage.getBenchmark(pool, params.id_profile);
        if (!benchmark) return { error: "Comunidade não encontrada", statusCode: 404 };
        const percentile =
          benchmark.total > 0
            ? Math.max(1, Math.round((benchmark.position / benchmark.total) * 100))
            : null;
        return { benchmark: { ...benchmark, percentile } };
      }
    );
  }

  // ─── Metas coletivas ─────────────────────────────────────────────────────────
  // Monta o objeto da temporada (campos + ranking + progresso agregado).
  static _assembleGoal(goal, ranking) {
    const totalScore = ranking.reduce((s, r) => s + (Number(r.score) || 0), 0);
    const target = goal.target_value != null ? Number(goal.target_value) : null;
    const winner = goal.winner_user_id
      ? ranking.find((r) => String(r.id_user) === String(goal.winner_user_id)) || null
      : null;
    return {
      id: goal.id,
      title: goal.title,
      metric: goal.metric,
      target_value: target,
      prize_polens: Number(goal.prize_polens) || 0,
      status: goal.status,
      starts_at: goal.starts_at,
      ends_at: goal.ends_at,
      closed_at: goal.closed_at,
      progress: totalScore,
      percent: target && target > 0 ? Math.min(100, Math.round((totalScore / target) * 100)) : null,
      winner_user_id: goal.winner_user_id || null,
      winner: winner
        ? { id_user: winner.id_user, name: winner.display_name || winner.user_name, avatar_url: winner.avatar_url, score: winner.score }
        : null,
      ranking: ranking.slice(0, 20).map((r) => ({
        id_user: r.id_user,
        name: r.display_name || r.user_name,
        username: r.username || null,
        avatar_url: r.avatar_url || null,
        xp_level: r.xp_level ?? null,
        score: Number(r.score) || 0,
        posts: r.posts != null ? Number(r.posts) : undefined,
        eng: r.eng != null ? Number(r.eng) : undefined,
      })),
    };
  }

  // Encerra a temporada vencida e credita o prêmio ao #1 (idempotente).
  static async _closeAndPay(goal, ranking) {
    const top = ranking[0];
    const winnerUserId = top && top.score > 0 ? top.id_user : null;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const closed = await CommunityStorage.closeGoal(client, goal.id, winnerUserId);
      if (closed && winnerUserId && Number(goal.prize_polens) > 0) {
        // A7: prêmio grátis paga ESMERALDA (mesmo número).
        const wallet = await EmeraldStorage.getOrCreateWallet(client, winnerUserId);
        await EmeraldStorage.credit(client, {
          user_id: winnerUserId,
          wallet_id: wallet.id,
          amount: Number(goal.prize_polens),
          type: "earn_community_goal",
          source: "community_goal",
          source_id: String(goal.id),
          metadata: { id_goal: goal.id, id_community: goal.id_community_profile, metric: goal.metric },
        });
        await CommunityStorage.markPrizePaid(client, goal.id);
      }
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { /* noop */ }
      log.error("closeAndPay.fail", { id_goal: goal.id, error: err.message });
    } finally {
      client.release();
    }
  }

  static async getGoal(params, viewer) {
    return runWithLogs(
      log,
      "getGoal",
      () => ({ id_profile: params?.id_profile }),
      async () => {
        const gate = await this._assertCanRead(params.id_profile, viewer, "goal");
        if (gate.error) return gate;

        const goal = await CommunityStorage.getActiveGoalRow(pool, params.id_profile);
        if (!goal) return { goal: null };

        const now = Date.now();
        const endsTs = goal.ends_at ? new Date(goal.ends_at).getTime() : null;
        const due = goal.status === "active" && endsTs && endsTs < now;
        // Mede até agora (temporada viva) ou até o fim (encerrada).
        const asOf = endsTs && endsTs < now ? goal.ends_at : new Date().toISOString();
        const ranking = await CommunityStorage.getGoalRanking(pool, goal, asOf);

        if (due) {
          await this._closeAndPay(goal, ranking);
          const refreshed = await CommunityStorage.getActiveGoalRow(pool, params.id_profile);
          return { goal: this._assembleGoal(refreshed || goal, ranking) };
        }
        return { goal: this._assembleGoal(goal, ranking) };
      }
    );
  }

  static async setGoal(user, params, body) {
    return runWithLogs(
      log,
      "setGoal",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const guard = await this._assertCommunityAdmin(user?.id_user, params?.id_profile);
        if (guard.error) return guard;

        const title = String(body?.title || "").trim();
        if (!title) return { error: "Dê um nome para a temporada." };
        if (title.length > 120) return { error: "O título deve ter no máximo 120 caracteres." };

        const metric = CommunityStorage.GOAL_METRICS.includes(body?.metric) ? body.metric : "xp";

        // Prazo obrigatório, mínimo 30 dias.
        const endsTs = body?.ends_at ? new Date(body.ends_at).getTime() : NaN;
        if (!Number.isFinite(endsTs)) return { error: "Defina o prazo da temporada." };
        if (endsTs < Date.now() + GOAL_MIN_DAYS * DAY_MS) {
          return { error: `O prazo deve ser de pelo menos ${GOAL_MIN_DAYS} dias.`, min_days: GOAL_MIN_DAYS };
        }

        // Gate anti-abuso: comunidade precisa de >= 5 membros pra valer prêmio.
        const community = guard.community;
        const memberCount = Number(community?.member_count) || 0;
        if (memberCount < GOAL_MIN_MEMBERS) {
          return { error: `A comunidade precisa de pelo menos ${GOAL_MIN_MEMBERS} membros para ativar uma temporada.`, min_members: GOAL_MIN_MEMBERS, member_count: memberCount };
        }

        // Alvo é opcional (só a barra agregada); a temporada vale pelo ranking.
        let target = null;
        if (body?.target_value != null && body.target_value !== "") {
          const tv = Number(body.target_value);
          if (Number.isFinite(tv) && tv > 0) target = tv;
        }

        await CommunityStorage.setGoal(pool, params.id_profile, {
          title,
          metric,
          target_value: target,
          ends_at: new Date(endsTs).toISOString(),
          prize_polens: GOAL_PRIZE_POLENS,
          created_by_user: user.id_user,
        });
        return this.getGoal(params);
      }
    );
  }

  static async clearGoal(user, params) {
    return runWithLogs(
      log,
      "clearGoal",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const guard = await this._assertCommunityAdmin(user?.id_user, params?.id_profile);
        if (guard.error) return guard;
        return CommunityStorage.clearGoal(pool, params.id_profile);
      }
    );
  }

  // ─── Mural do líder ───────────────────────────────────────────────────────────
  // Mural é privado: só membros (líder incluso) leem os recados.
  static async listAnnouncements(params, viewer) {
    return runWithLogs(
      log,
      "listAnnouncements",
      () => ({ id_profile: params?.id_profile, viewer: viewer?.id_user ? "auth" : "anon" }),
      async () => {
        if (!viewer?.id_user) return { announcements: [] };
        const membership = await CommunityStorage.getMembership(pool, params.id_profile, viewer.id_user);
        if (!membership) return { announcements: [] };
        const community = await CommunityStorage.getById(pool, params.id_profile);
        // A1-15: pendente do condomínio não lê os avisos.
        if (!(await this._condoInsider(community, membership, viewer.id_user))) {
          return { announcements: [] };
        }
        const announcements = await CommunityStorage.listAnnouncements(pool, params.id_profile);
        return { announcements };
      }
    );
  }

  static async createAnnouncement(user, params, body) {
    return runWithLogs(
      log,
      "createAnnouncement",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const guard = await this._assertCommunityAdmin(user?.id_user, params?.id_profile);
        if (guard.error) return guard;
        const text = String(body?.body || "").trim();
        if (!text) return { error: "Escreva o recado." };
        if (text.length > 1000) return { error: "O recado deve ter no máximo 1000 caracteres." };
        const announcement = await CommunityStorage.createAnnouncement(pool, params.id_profile, {
          body: text,
          is_pinned: !!body?.is_pinned,
          created_by_user: user.id_user,
        });
        return { announcement };
      }
    );
  }

  static async deleteAnnouncement(user, params) {
    return runWithLogs(
      log,
      "deleteAnnouncement",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile, id: params?.id_announcement }),
      async () => {
        const guard = await this._assertCommunityAdmin(user?.id_user, params?.id_profile);
        if (guard.error) return guard;
        const ok = await CommunityStorage.deleteAnnouncement(pool, params.id_profile, params.id_announcement);
        return { ok };
      }
    );
  }

  // ─── Tema (só líder) ──────────────────────────────────────────────────────────
  static async updateTheme(user, params, body) {
    return runWithLogs(
      log,
      "updateTheme",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        // ⚠️ PASSA PELO MESMO GUARD DAS OUTRAS ESCRITAS. Aqui havia uma cópia
        // da checagem de líder, e era ela que deixaria as CORES de fora do
        // regime de plataforma — justamente o que o pedido do Alex nomeia.
        const guard = await this._assertCommunityAdmin(id_user, params.id_profile);
        if (guard.error) return guard;
        const updated = await CommunityStorage.updateTheme(
          pool,
          params.id_profile,
          body?.theme ?? null
        );
        return updated;
      }
    );
  }

  // ─── Membros (Slice 2) ─────────────────────────────────────────────────────────
  /**
   * A faixa de bees do mural (mig 208). Bee é conteúdo INTERNO da comunidade:
   * a mesma trava do feed vale aqui — comunidade privada e condomínio não
   * mostram nada para quem está de fora. E no condomínio "de dentro" quer dizer
   * MORADOR, não membro.
   */
  static async listBees(user, params) {
    return runWithLogs(
      log,
      "listBees",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado", statusCode: 401 };

        const community = await CommunityStorage.getById(pool, params.id_profile);
        if (!community) return { error: "Comunidade não encontrada", statusCode: 404 };

        // Mesma régua das portas por id (A1-05): exclusividade vem da
        // política, não de um `privacy === 'private'` solto — que deixava o
        // mural do BAIRRO (territorial = exclusivo) aberto a quem é de fora
        // (segurança A1-09).
        if (!(await canViewLoadedCommunityInside(community, id_user))) {
          return { bees: [], locked: true };
        }

        const bees = await StoryStorage.listActiveByCommunity(pool, {
          id_community: params.id_profile,
        });
        return { bees };
      }
    );
  }

  static async join(user, params) {
    return runWithLogs(
      log,
      "join",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };

        const client = await pool.connect();
        try {
          await client.query("BEGIN");

          const community = await CommunityStorage.getById(
            client,
            params.id_profile
          );
          if (!community) {
            await client.query("ROLLBACK");
            return { error: "Comunidade não encontrada", statusCode: 404 };
          }

          const existing = await CommunityStorage.getMembership(
            client,
            params.id_profile,
            id_user
          );
          if (existing) {
            await client.query("COMMIT");
            return { ok: true, role: existing.role };
          }

          // O NEGÓCIO só aceita membro se o LÍDER assina o Plano Negócio
          // (mig 234). O gate é do lado de quem RECEBE, não de quem entra: o
          // negócio é de graça para existir, e o que se paga é ter gente
          // dentro. Vem ANTES da mensalidade da comunidade privada — sem plano,
          // nem a entrada paga abre (senão a cobrança do membro entraria num
          // negócio que não pode tê-lo).
          if (community.kind === "common") {
            const gates = await PlanService.businessGates(community.id_leader_user);
            if (!gates.members_enabled) {
              await client.query("ROLLBACK");
              return await PlanService.planRefusal(
                BUSINESS_GATES.members,
                "Este negócio ainda não aceita membros."
              );
            }
          }

          // Comunidade privada: a entrada é paga (assinatura mensal). O front
          // recebe requires_payment e chama /membership/checkout.
          if (community.privacy === "private" && Number(community.monthly_cents) > 0) {
            await client.query("ROLLBACK");
            return {
              ok: false,
              requires_payment: true,
              monthly_cents: Number(community.monthly_cents),
            };
          }

          // Condomínio NÃO tem visitante (decisão do Alex, 2026-08-29). Entrar
          // no prédio é dizer onde você mora: a entrada acontece em
          // `CondoResidenceService.claimUnit`, que escolhe o apartamento na
          // planta e cria a associação junto com o vínculo de morador.
          //
          // Recusar aqui é o que dá sentido ao resto: enquanto este caminho
          // existisse, qualquer pessoa entraria pelo botão genérico de
          // "Entrar" e apareceria na lista de membros do condomínio sem nunca
          // ter dito em que apartamento mora.
          if (community.kind === "condo") {
            await client.query("ROLLBACK");
            return {
              error:
                "Para entrar no condomínio, escolha seu apartamento na planta.",
              statusCode: 409,
              needs_claim: true,
            };
          }

          // BAIRRO: só morador reconhecido entra (segurança A1-11). A porta
          // própria (`NeighborhoodService.join`) confere a residência; este
          // botão genérico não conferia, e qualquer conta logada virava
          // "membro" do bairro alheio — e com isso lia o mural, que a política
          // territorial guarda para quem é de dentro. Delegar (em vez de
          // copiar o guard) mantém UMA régua de entrada: o morador que aperta
          // "Entrar" na página da comunidade continua entrando.
          if (community.kind === "neighborhood") {
            await client.query("ROLLBACK");
            const NeighborhoodService = require("./NeighborhoodService");
            const res = await NeighborhoodService.join(user, { id_profile: params.id_profile });
            if (res?.error) return res;
            return { ok: true, role: "member" };
          }

          // PLATAFORMA NÃO TEM MEMBRO (decisão do Alex, 2026-09-25). Pet,
          // carro, games e Financeiro têm um feed público de todo mundo e uma
          // aba "mesmo X"; ninguém entra, porque não há o que entrar. O dono do
          // pet/carro tem a linha de líder desde a criação — ela é o marcador
          // de POSSE (listMySpaces, spaceCaps), e quem já a tem saiu acima,
          // pela membresia existente. Recusar aqui fecha o botão genérico de
          // "Entrar", que era a porta pela qual um visitante viraria "membro"
          // do cachorro de outra pessoa.
          if (CommunityPolicy.SUBJECT_KINDS.has(community.kind)) {
            await client.query("ROLLBACK");
            return {
              error: "Isto é uma plataforma: o feed é de todos e não tem membros.",
              statusCode: 409,
              is_platform: true,
            };
          }

          // ⚠️ MODALIDADES DE UM SÓ (utils/spaceCaps): carro e bairro passam
          // por aqui. Este é o botão GENÉRICO de entrar — sem o teto nele, o
          // limite valeria só nas portas próprias de cada modalidade e a pessoa
          // juntaria um segundo bairro pelo caminho de trás, que é justamente o
          // que o menu da foto de perfil mostraria. Re-entrar no que já é seu
          // saiu acima, pela membresia existente.
          const cap = await SpaceCaps.assertSingleSpace(client, {
            id_user,
            kind: community.kind,
          });
          if (cap) {
            await client.query("ROLLBACK");
            return cap;
          }

          const sub = await CommunityStorage.getHighestSubprofile(
            client,
            id_user
          );
          if (!sub.has_subprofile) {
            await client.query("ROLLBACK");
            return {
              error: "Você precisa de pelo menos um perfil para entrar.",
            };
          }

          const ent = await CommunityStorage.getEntitlement(client, id_user);
          const memberships = await CommunityStorage.countMemberships(
            client,
            id_user
          );
          if (memberships >= ent.member_cap) {
            await client.query("ROLLBACK");
            return {
              error:
                "Limite de participação atingido. Compre um ingresso para entrar em mais comunidades.",
              member_cap: ent.member_cap,
              memberships,
            };
          }

          await CommunityStorage.addMember(
            client,
            params.id_profile,
            id_user,
            "member"
          );
          await client.query("COMMIT");
          return { ok: true, role: "member" };
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch {
            /* noop */
          }
          log.error("join.fail", { id_user, error: err.message });
          return { error: "Não foi possível entrar na comunidade." };
        } finally {
          client.release();
        }
      }
    );
  }

  static async leave(user, params) {
    return runWithLogs(
      log,
      "leave",
      () => ({ id_user: user?.id_user, id_profile: params?.id_profile }),
      async () => {
        const id_user = user?.id_user;
        if (!id_user) return { error: "Usuário não autenticado" };
        const m = await CommunityStorage.getMembership(
          pool,
          params.id_profile,
          id_user
        );
        if (!m) return { ok: true };
        if (m.role === "leader") {
          return {
            error:
              "O líder não pode sair; transfira a liderança ou exclua a comunidade.",
          };
        }
        // Membro pagante saindo → cancela a assinatura Stripe (imediato).
        const CommunityMembershipService = require("./CommunityMembershipService");
        await CommunityMembershipService.cancelForUser(params.id_profile, id_user);
        await CommunityStorage.removeMember(pool, params.id_profile, id_user);
        return { ok: true };
      }
    );
  }
}

module.exports = CommunityService;
