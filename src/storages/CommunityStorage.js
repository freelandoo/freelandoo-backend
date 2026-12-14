// src/storages/CommunityStorage.js
// SQL puro da Comunidade (tipo is_community em tb_profile). Membros são USERS.
// Espelha o estilo de ClanStorage: métodos estáticos recebendo `conn`.

const ProfileStorage = require("./ProfileStorage");

const { normalizeFeedKind, feedKindMatchSql } = require("../utils/feedKind");

class CommunityStorage {
  // ─── Entitlement (tetos por user) ───────────────────────────────────────────
  // Garante a linha default (1/1) e devolve os tetos atuais.
  static async getEntitlement(conn, id_user) {
    await conn.query(
      `INSERT INTO public.tb_community_entitlement (id_user)
         VALUES ($1)
       ON CONFLICT (id_user) DO NOTHING`,
      [id_user]
    );
    const r = await conn.query(
      `SELECT id_user, create_cap, member_cap, updated_at
         FROM public.tb_community_entitlement
        WHERE id_user = $1
        LIMIT 1`,
      [id_user]
    );
    return r.rows[0];
  }

  // Condomínio NÃO consome teto: é modalidade utilitária (mig 196), não
  // comunidade de enxame/ranking. Morar num prédio não pode custar o ingresso
  // de participação nem impedir o síndico de ter a comunidade dele.
  static async countOwned(conn, id_user) {
    const r = await conn.query(
      `SELECT COUNT(*)::int AS n
         FROM public.tb_profile
        WHERE id_leader_user = $1
          AND is_community = TRUE
          -- Territoriais ficam FORA do teto vendável (§5.2): condomínio e
          -- bairro são utilidade do lugar onde a pessoa mora, não um produto.
          -- Ninguém pode ficar sem a comunidade do próprio prédio porque já
          -- participa de comunidades temáticas demais.
          --
          -- Pet, carro e games (mig 210) entram pela MESMA razão: a comunidade
          -- do próprio cachorro é utilidade pessoal. Cobrar ingresso por ela
          -- transformaria o teto vendável da comunidade temática em pedágio de
          -- tudo o que a pessoa é.
          AND community_kind NOT IN
              ('condo', 'neighborhood', 'pet', 'car', 'games')
          AND deleted_at IS NULL`,
      [id_user]
    );
    return r.rows[0].n;
  }

  static async countMemberships(conn, id_user) {
    const r = await conn.query(
      `SELECT COUNT(*)::int AS n
         FROM public.tb_community_member m
         JOIN public.tb_profile p ON p.id_profile = m.id_community_profile
        WHERE m.id_user = $1
          AND p.community_kind NOT IN
              ('condo', 'neighborhood', 'pet', 'car', 'games')
          AND p.deleted_at IS NULL`,
      [id_user]
    );
    return r.rows[0].n;
  }

  // Nível/XP do user = perfil (não-clã, não-comunidade) de maior XP.
  // has_subprofile = se o user tem ao menos 1 perfil ativo.
  static async getHighestSubprofile(conn, id_user) {
    const r = await conn.query(
      `SELECT COALESCE(MAX(xp_level), 0)::int       AS lvl,
              COALESCE(MAX(xp_total), 0)::numeric    AS xp,
              COUNT(*)::int                          AS subprofiles
         FROM public.tb_profile
        WHERE id_user = $1
          AND is_clan = FALSE
          AND is_community = FALSE
          AND deleted_at IS NULL`,
      [id_user]
    );
    const row = r.rows[0];
    return {
      lvl: Number(row.lvl) || 0,
      xp: Number(row.xp) || 0,
      has_subprofile: Number(row.subprofiles) > 0,
    };
  }

  // ─── Criação ────────────────────────────────────────────────────────────────
  static async createCommunity(
    conn,
    { id_user, id_machine, display_name, bio, avatar_url, theme, kind, address }
  ) {
    // tb_profile.sub_profile_slug é NOT NULL — gera um slug único por user
    // (mesma convenção dos perfis: slugify(display_name) + sufixo anti-colisão).
    const sub_profile_slug = await ProfileStorage.resolveUniqueSubProfileSlug(
      conn,
      { id_user, display_name }
    );

    // Região da comunidade = a do perfil de maior XP do criador (que tenha
    // região). Permite filtrar comunidades por região no ranking e na vitrine.
    // Condomínio (mig 196) é a exceção: cidade/UF vêm do ENDEREÇO informado —
    // o prédio tem lugar próprio, que não é o do síndico. Quando o endereço
    // traz UF+cidade, eles vencem o perfil (COALESCE abaixo).
    const addr = address || {};
    const r = await conn.query(
      `INSERT INTO public.tb_profile
         (id_user, id_category, id_machine, is_community, id_leader_user,
          community_theme, display_name, bio, avatar_url, sub_profile_slug,
          community_kind, condo_street, condo_number, condo_complement,
          condo_neighborhood, condo_cep,
          id_region, estado, municipio)
       VALUES
         ($1, NULL, $2, TRUE, $1, $3, $4, $5, $6, $7,
          $8, $9, $10, $11, $12, $13,
          COALESCE(
            (SELECT rc.id_region FROM public.tb_region_city rc
              WHERE $14::text IS NOT NULL AND $15::text IS NOT NULL
                AND rc.uf = $14::text AND rc.municipio_norm = fl_norm_city($15::text)),
            (SELECT p.id_region FROM public.tb_profile p
               WHERE p.id_user = $1 AND p.is_clan = FALSE AND p.is_community = FALSE
                 AND p.deleted_at IS NULL AND p.id_region IS NOT NULL
               ORDER BY p.xp_total DESC LIMIT 1)),
          COALESCE($14::text,
            (SELECT p.estado FROM public.tb_profile p
               WHERE p.id_user = $1 AND p.is_clan = FALSE AND p.is_community = FALSE
                 AND p.deleted_at IS NULL AND p.id_region IS NOT NULL
               ORDER BY p.xp_total DESC LIMIT 1)),
          COALESCE($15::text,
            (SELECT p.municipio FROM public.tb_profile p
               WHERE p.id_user = $1 AND p.is_clan = FALSE AND p.is_community = FALSE
                 AND p.deleted_at IS NULL AND p.id_region IS NOT NULL
               ORDER BY p.xp_total DESC LIMIT 1)))
       RETURNING id_profile, id_user, id_machine, is_community, id_leader_user,
                 community_theme, display_name, bio, avatar_url, sub_profile_slug,
                 community_kind, estado, municipio,
                 is_active, is_visible, xp_total, xp_level, created_at, updated_at`,
      [
        id_user,
        id_machine,
        theme ? JSON.stringify(theme) : null,
        display_name,
        bio ?? null,
        avatar_url ?? null,
        sub_profile_slug,
        kind || "common",
        addr.street ?? null,
        addr.number ?? null,
        addr.complement ?? null,
        addr.neighborhood ?? null,
        addr.cep ?? null,
        addr.estado ?? null,
        addr.municipio ?? null,
      ]
    );
    return r.rows[0];
  }

  // ─── Condomínio: endereço (edição pelo administrador) ───────────────────────
  static async updateCondoAddress(conn, id_condo, address = {}) {
    const r = await conn.query(
      `UPDATE public.tb_profile
          SET condo_street       = COALESCE($2, condo_street),
              condo_number       = COALESCE($3, condo_number),
              condo_complement   = COALESCE($4, condo_complement),
              condo_neighborhood = COALESCE($5, condo_neighborhood),
              condo_cep          = COALESCE($6, condo_cep),
              estado             = COALESCE($7::text, estado),
              municipio          = COALESCE($8::text, municipio),
              id_region          = COALESCE(
                (SELECT rc.id_region FROM public.tb_region_city rc
                  WHERE $7::text IS NOT NULL AND $8::text IS NOT NULL
                    AND rc.uf = $7::text AND rc.municipio_norm = fl_norm_city($8::text)),
                id_region),
              updated_at         = NOW()
        WHERE id_profile = $1 AND community_kind = 'condo' AND deleted_at IS NULL
        RETURNING id_profile, condo_street, condo_number, condo_complement,
                  condo_neighborhood, condo_cep, estado, municipio, id_region`,
      [
        id_condo,
        address.street ?? null,
        address.number ?? null,
        address.complement ?? null,
        address.neighborhood ?? null,
        address.cep ?? null,
        address.estado ?? null,
        address.municipio ?? null,
      ]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // ─── Edição de perfil (só líder; guard no service) ──────────────────────────
  // Enxame existe e está ativo? Escolher o enxame virou edição de página
  // (mig 219), então a validação que antes vivia só no formulário de criação
  // precisa existir aqui — senão um id inventado entraria por PATCH.
  static async machineExists(conn, id_machine) {
    const r = await conn.query(
      `SELECT 1 FROM public.tb_machine
        WHERE id_machine = $1 AND is_active = TRUE
        LIMIT 1`,
      [id_machine]
    );
    return r.rowCount > 0;
  }

  static async updateProfile(conn, id_community, { display_name, bio, id_machine }) {
    const sets = ["updated_at = NOW()"];
    const vals = [id_community];
    let idx = 2;
    if (display_name !== undefined) {
      sets.push(`display_name = $${idx++}`);
      vals.push(display_name);
    }
    if (bio !== undefined) {
      sets.push(`bio = $${idx++}`);
      vals.push(bio);
    }
    if (id_machine !== undefined) {
      sets.push(`id_machine = $${idx++}`);
      vals.push(id_machine);
    }
    const r = await conn.query(
      `UPDATE public.tb_profile SET ${sets.join(", ")}
        WHERE id_profile = $1 AND is_community = TRUE AND deleted_at IS NULL
        RETURNING id_profile, display_name, bio, id_machine`,
      vals
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async setAvatar(conn, id_community, avatar_url) {
    const r = await conn.query(
      `UPDATE public.tb_profile SET avatar_url = $2, updated_at = NOW()
        WHERE id_profile = $1 AND is_community = TRUE AND deleted_at IS NULL
        RETURNING id_profile, avatar_url`,
      [id_community, avatar_url]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async setBanner(conn, id_community, banner_url) {
    const r = await conn.query(
      `UPDATE public.tb_profile SET community_banner_url = $2, updated_at = NOW()
        WHERE id_profile = $1 AND is_community = TRUE AND deleted_at IS NULL
        RETURNING id_profile, community_banner_url AS banner_url`,
      [id_community, banner_url]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // ─── Leitura ─────────────────────────────────────────────────────────────────
  static async getById(conn, id_community) {
    const r = await conn.query(
      `SELECT p.id_profile, p.id_machine, p.is_community, p.id_leader_user,
              p.community_theme, p.display_name, p.bio, p.avatar_url,
              p.community_banner_url AS banner_url,
              p.community_privacy AS privacy,
              p.community_monthly_cents AS monthly_cents,
              p.community_kind AS kind,
              p.id_territory,
              p.condo_street, p.condo_number, p.condo_complement,
              p.condo_neighborhood, p.condo_cep,
              p.estado, p.municipio, p.id_region,
              p.xp_total, p.xp_level, p.created_at, p.updated_at,
              m.name AS enxame_name,
              -- O ROSTO DO DONO (decisão do Alex, 2026-09-25): toda comunidade
              -- herda a foto de perfil de quem a lidera — a mesma do /account
              -- (tb_user.avatar, fonte única da mig 215). NULL na plataforma de
              -- games, que não tem líder.
              -- ⚠️ E p.avatar_url VIROU OVERRIDE (2026-09-27): quando o dono
              -- troca a foto SÓ daquela comunidade, é ela que vale; NULL = herda
              -- esta. Quem decide a precedência é a tela.
              (SELECT u.avatar FROM public.tb_user u
                WHERE u.id_user = p.id_leader_user) AS leader_avatar,
              -- A LOJA DO DONO (2026-09-27): a aba Produtos da comunidade de
              -- negócio mostra os produtos do PERFIL-CONTA do líder — o mesmo
              -- catálogo que o site da comunidade já usa (loadStore). Um
              -- segundo cadastro de produto "da comunidade" seria outra
              -- verdade sobre estoque e preço.
              (SELECT ap.id_profile FROM public.tb_profile ap
                WHERE ap.id_user = p.id_leader_user
                  AND ap.is_user_account = TRUE
                  AND ap.deleted_at IS NULL
                ORDER BY ap.created_at
                LIMIT 1) AS leader_store_profile_id,
              (SELECT COUNT(*)::int FROM public.tb_community_member cm
                WHERE cm.id_community_profile = p.id_profile) AS member_count,
              -- "Meu Site" (mig 212): só a EXISTÊNCIA de um site publicado, para
              -- a página decidir se mostra a aba Site sem uma segunda requisição.
              -- Rascunho fica de fora — quem o enxerga é o líder, e para ele a
              -- aba aparece de qualquer jeito.
              -- ⚠️ E só na comunidade de NEGÓCIO (decisão do Alex, 2026-09-07):
              -- site e funcao da 'common'. Sem este AND, uma linha antiga de
              -- outra modalidade acenderia a aba para uma porta que o service
              -- agora recusa — e porta pintada é pior que porta nenhuma. O
              -- predicado e o kindHasSite de utils/communitySite.js.
              (p.community_kind = 'common' AND EXISTS (
                 SELECT 1 FROM public.tb_community_site cs
                  WHERE cs.id_profile = p.id_profile
                    AND cs.is_published = TRUE)) AS has_site
         FROM public.tb_profile p
         LEFT JOIN public.tb_machine m ON m.id_machine = p.id_machine
        WHERE p.id_profile = $1
          AND p.is_community = TRUE
          AND p.deleted_at IS NULL
        LIMIT 1`,
      [id_community]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // kind: 'common' | 'condo' | 'neighborhood' | 'pet' | 'car' | 'games' | null
  // (todas). Condomínio é
  // pesquisável por NOME, BAIRRO ou CIDADE — nunca por rua (C4). A lista
  // pública também não devolve rua/número/CEP: isso só sai no getById para
  // membro confirmado/administrador.
  static async listPublic(conn, { q, id_machine, id_region, kind, limit = 30, offset = 0 } = {}) {
    const params = [];
    const where = ["p.is_community = TRUE", "p.deleted_at IS NULL"];
    if (q) {
      params.push(`%${q}%`);
      // Condomínio é achável por NOME, BAIRRO e CIDADE — nunca por RUA.
      // Buscar por logradouro permitia enumerar endereços (C4 do desenho macro):
      // bastava digitar uma rua para descobrir o que existe nela.
      where.push(
        `(p.display_name ILIKE $${params.length}
          OR (p.community_kind = 'condo' AND (
                p.condo_neighborhood ILIKE $${params.length}
             OR p.municipio          ILIKE $${params.length})))`
      );
    }
    if (kind) {
      params.push(kind);
      where.push(`p.community_kind = $${params.length}`);
    }
    if (id_machine) {
      params.push(id_machine);
      where.push(`p.id_machine = $${params.length}`);
    }
    if (id_region) {
      params.push(id_region);
      where.push(`p.id_region = $${params.length}`);
    }
    params.push(Math.min(Number(limit) || 30, 60));
    params.push(Number(offset) || 0);
    const r = await conn.query(
      `SELECT p.id_profile, p.id_machine, p.display_name, p.avatar_url,
              p.community_banner_url AS banner_url,
              p.community_theme, p.xp_total, p.xp_level,
              p.estado, p.municipio, p.id_region,
              p.community_privacy AS privacy,
              p.community_monthly_cents AS monthly_cents,
              p.community_kind AS kind,
              p.condo_neighborhood,
              m.name AS enxame_name,
              -- Rótulo do assunto das modalidades da mig 210. É o que o card da
              -- vitrine mostra no lugar do enxame: pet e carro não têm enxame,
              -- e um card sem nada embaixo do nome pareceria quebrado.
              COALESCE(pet.breed_label, car.model_label, gm.game_title)
                AS subject_label,
              (SELECT COUNT(*)::int FROM public.tb_community_member cm
                WHERE cm.id_community_profile = p.id_profile) AS member_count
         FROM public.tb_profile p
         LEFT JOIN public.tb_machine m ON m.id_machine = p.id_machine
         LEFT JOIN public.tb_community_pet  pet ON pet.id_profile = p.id_profile
         LEFT JOIN public.tb_community_game gm  ON gm.id_profile  = p.id_profile
         LEFT JOIN public.tb_car_model      car ON car.id_car_model = p.id_car_model
        WHERE ${where.join(" AND ")}
        ORDER BY p.xp_total DESC, p.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return r.rows;
  }

  // Comunidades em que o user participa (qualquer papel), com seu papel.
  static async listForUser(conn, id_user) {
    const r = await conn.query(
      `SELECT p.id_profile, p.id_machine, p.display_name, p.avatar_url,
              p.community_banner_url AS banner_url,
              p.community_theme, p.xp_total, p.xp_level,
              p.community_kind AS kind,
              m.role,
              mac.name AS enxame_name,
              (SELECT COUNT(*)::int FROM public.tb_community_member cm
                WHERE cm.id_community_profile = p.id_profile) AS member_count
         FROM public.tb_community_member m
         JOIN public.tb_profile p ON p.id_profile = m.id_community_profile
         LEFT JOIN public.tb_machine mac ON mac.id_machine = p.id_machine
        WHERE m.id_user = $1
          AND p.is_community = TRUE
          AND p.deleted_at IS NULL
        ORDER BY CASE m.role WHEN 'leader' THEN 0 WHEN 'vice' THEN 1 ELSE 2 END,
                 m.joined_at ASC`,
      [id_user]
    );
    return r.rows;
  }

  static async updateTheme(conn, id_community, theme) {
    const r = await conn.query(
      `UPDATE public.tb_profile
          SET community_theme = $2, updated_at = NOW()
        WHERE id_profile = $1 AND is_community = TRUE AND deleted_at IS NULL
        RETURNING id_profile, community_theme`,
      [id_community, theme ? JSON.stringify(theme) : null]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // ─── Membros (user-level) ─────────────────────────────────────────────────────
  static async addMember(conn, id_community, id_user, role = "member") {
    const r = await conn.query(
      `INSERT INTO public.tb_community_member (id_community_profile, id_user, role)
         VALUES ($1, $2, $3)
       ON CONFLICT (id_community_profile, id_user) DO NOTHING
       RETURNING id_community_profile, id_user, role, joined_at`,
      [id_community, id_user, role]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async removeMember(conn, id_community, id_user) {
    const r = await conn.query(
      `DELETE FROM public.tb_community_member
        WHERE id_community_profile = $1 AND id_user = $2`,
      [id_community, id_user]
    );
    return r.rowCount > 0;
  }

  static async getMembership(conn, id_community, id_user) {
    const r = await conn.query(
      `SELECT id_community_profile, id_user, role, joined_at
         FROM public.tb_community_member
        WHERE id_community_profile = $1 AND id_user = $2
        LIMIT 1`,
      [id_community, id_user]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async listMembers(conn, id_community) {
    const r = await conn.query(
      `SELECT m.id_user, m.role, m.joined_at,
              u.nome AS user_name,
              u.username AS user_username,
              hp.id_profile AS top_profile_id,
              hp.display_name AS top_profile_name,
              hp.avatar_url AS top_profile_avatar,
              hp.xp_level AS top_profile_level,
              COALESCE(hp.xp_total, 0) AS top_profile_xp
         FROM public.tb_community_member m
         JOIN public.tb_user u ON u.id_user = m.id_user
         LEFT JOIN LATERAL (
           SELECT id_profile, display_name, avatar_url, xp_level, xp_total
             FROM public.tb_profile
            WHERE id_user = m.id_user
              AND is_clan = FALSE
              AND is_community = FALSE
              AND deleted_at IS NULL
            ORDER BY xp_total DESC
            LIMIT 1
         ) hp ON TRUE
        WHERE m.id_community_profile = $1
        ORDER BY CASE m.role WHEN 'leader' THEN 0 WHEN 'vice' THEN 1 ELSE 2 END,
                 m.joined_at ASC`,
      [id_community]
    );
    return r.rows;
  }

  // ─── Benchmark: posição da comunidade entre as do mesmo enxame ───────────────
  static async getBenchmark(conn, id_community) {
    const r = await conn.query(
      `WITH ranked AS (
         SELECT id_profile, id_machine, xp_total, xp_level,
                ROW_NUMBER() OVER (PARTITION BY id_machine ORDER BY xp_total DESC, created_at ASC) AS pos,
                COUNT(*)     OVER (PARTITION BY id_machine) AS total
           FROM public.tb_profile
          WHERE is_community = TRUE AND deleted_at IS NULL
       )
       SELECT r.pos::int AS position, r.total::int AS total,
              r.xp_total, r.xp_level, m.name AS enxame_name
         FROM ranked r
         LEFT JOIN public.tb_machine m ON m.id_machine = r.id_machine
        WHERE r.id_profile = $1
        LIMIT 1`,
      [id_community]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // ─── Meta = Temporada (ranking por métrica + prêmio ao #1) ───────────────────
  static GOAL_METRICS = ["xp", "posts", "shares"];

  static async getActiveGoalRow(conn, id_community) {
    const r = await conn.query(
      `SELECT id, id_community_profile, title, metric, target_value, prize_polens,
              status, winner_user_id, prize_paid, starts_at, ends_at, closed_at, created_at
         FROM public.tb_community_goal
        WHERE id_community_profile = $1 AND is_active = TRUE
        LIMIT 1`,
      [id_community]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // Ranking dos membros por métrica, dentro de [starts_at, asOf]. Identidade via
  // perfil de maior XP. Retorna ordenado desc (já com score normalizado).
  static async getGoalRanking(conn, goal, asOf) {
    const ident = `
      LEFT JOIN LATERAL (
        SELECT display_name, avatar_url, xp_level, xp_total
          FROM public.tb_profile
         WHERE id_user = m.id_user AND is_clan = FALSE AND is_community = FALSE AND deleted_at IS NULL
         ORDER BY xp_total DESC LIMIT 1
      ) hp ON TRUE`;
    const idc = goal.id_community_profile;

    if (goal.metric === "posts") {
      const r = await conn.query(
        `SELECT m.id_user, u.nome AS user_name, u.username,
                hp.display_name, hp.avatar_url, hp.xp_level,
                COUNT(cfi.id)::int AS posts,
                COALESCE(SUM(COALESCE(ppi.likes_count,0) + COALESCE(ppi.comments_count,0)),0)::int AS eng
           FROM public.tb_community_member m
           JOIN public.tb_user u ON u.id_user = m.id_user
           ${ident}
           LEFT JOIN public.tb_community_feed_item cfi
             ON cfi.id_community_profile = $1 AND cfi.id_author_user = m.id_user
            AND cfi.created_at >= $2 AND cfi.created_at <= $3
           LEFT JOIN public.tb_profile_portfolio_item ppi
             ON ppi.id_portfolio_item = cfi.id_portfolio_item
          WHERE m.id_community_profile = $1
          GROUP BY m.id_user, u.nome, u.username, hp.display_name, hp.avatar_url, hp.xp_level
          ORDER BY eng DESC, posts DESC`,
        [idc, goal.starts_at, asOf]
      );
      return r.rows.map((x) => ({ ...x, posts: Number(x.posts), eng: Number(x.eng), score: Number(x.eng) }));
    }

    if (goal.metric === "shares") {
      const r = await conn.query(
        `SELECT m.id_user, u.nome AS user_name, u.username,
                hp.display_name, hp.avatar_url, hp.xp_level,
                COUNT(sr.id)::int AS score
           FROM public.tb_community_member m
           JOIN public.tb_user u ON u.id_user = m.id_user
           ${ident}
           LEFT JOIN public.tb_community_share_return sr
             ON sr.id_community_profile = $1 AND sr.id_member_user = m.id_user
            AND sr.created_at >= $2 AND sr.created_at <= $3
          WHERE m.id_community_profile = $1
          GROUP BY m.id_user, u.nome, u.username, hp.display_name, hp.avatar_url, hp.xp_level
          ORDER BY score DESC`,
        [idc, goal.starts_at, asOf]
      );
      return r.rows.map((x) => ({ ...x, score: Number(x.score) }));
    }

    // xp (default): delta = XP atual − baseline capturado no início.
    const r = await conn.query(
      `SELECT m.id_user, u.nome AS user_name, u.username,
              hp.display_name, hp.avatar_url, hp.xp_level,
              GREATEST(0, COALESCE(hp.xp_total,0) - COALESCE(b.baseline_xp, COALESCE(hp.xp_total,0)))::int AS score
         FROM public.tb_community_member m
         JOIN public.tb_user u ON u.id_user = m.id_user
         ${ident}
         LEFT JOIN public.tb_community_goal_member b ON b.id_goal = $2 AND b.id_user = m.id_user
        WHERE m.id_community_profile = $1
        ORDER BY score DESC`,
      [idc, goal.id]
    );
    return r.rows.map((x) => ({ ...x, score: Number(x.score) }));
  }

  // Snapshot do XP de cada membro no início (não sobrescreve — late joiners
  // entram com baseline = XP do momento, delta 0).
  static async seedGoalBaselines(conn, id_goal, id_community) {
    await conn.query(
      `INSERT INTO public.tb_community_goal_member (id_goal, id_user, baseline_xp)
       SELECT $1, m.id_user, COALESCE((
                SELECT p.xp_total FROM public.tb_profile p
                 WHERE p.id_user = m.id_user AND p.is_clan = FALSE
                   AND p.is_community = FALSE AND p.deleted_at IS NULL
                 ORDER BY p.xp_total DESC LIMIT 1
              ), 0)
         FROM public.tb_community_member m
        WHERE m.id_community_profile = $2
       ON CONFLICT (id_goal, id_user) DO NOTHING`,
      [id_goal, id_community]
    );
  }

  // Cria/substitui a temporada ativa (desativa a anterior, paga ou não).
  static async setGoal(conn, id_community, { title, metric, target_value, ends_at, prize_polens, created_by_user }) {
    const m = this.GOAL_METRICS.includes(metric) ? metric : "xp";
    await conn.query(
      `UPDATE public.tb_community_goal SET is_active = FALSE, updated_at = NOW()
        WHERE id_community_profile = $1 AND is_active = TRUE`,
      [id_community]
    );
    const r = await conn.query(
      `INSERT INTO public.tb_community_goal
         (id_community_profile, title, metric, target_value, baseline_value,
          ends_at, prize_polens, status, starts_at, created_by_user)
       VALUES ($1, $2, $3, $4, 0, $5, $6, 'active', NOW(), $7)
       RETURNING id`,
      [id_community, title, m, target_value ?? null, ends_at, prize_polens, created_by_user || null]
    );
    const id_goal = r.rows[0].id;
    await this.seedGoalBaselines(conn, id_goal, id_community);
    return id_goal;
  }

  // Encerra a temporada (uma vez só, via guard status='active').
  static async closeGoal(conn, id_goal, winner_user_id) {
    const r = await conn.query(
      `UPDATE public.tb_community_goal
          SET status = 'closed', closed_at = NOW(), winner_user_id = $2
        WHERE id = $1 AND status = 'active'
        RETURNING id`,
      [id_goal, winner_user_id || null]
    );
    return r.rowCount > 0;
  }

  static async markPrizePaid(conn, id_goal) {
    await conn.query(`UPDATE public.tb_community_goal SET prize_paid = TRUE WHERE id = $1`, [id_goal]);
  }

  static async clearGoal(conn, id_community) {
    await conn.query(
      `UPDATE public.tb_community_goal SET is_active = FALSE, updated_at = NOW()
        WHERE id_community_profile = $1 AND is_active = TRUE`,
      [id_community]
    );
    return { ok: true };
  }

  // ─── Feed estilo grupo (posts dos membros) ──────────────────────────────────
  // Liga um post/bee (portfolio-item de um membro) ao feed da comunidade.
  static async linkFeedItem(conn, id_community, id_portfolio_item, id_author_user, sport = null, { topic = null, cod_municipio = null, id_event = null, event_category = null } = {}) {
    const r = await conn.query(
      // kind herda o DEFAULT 'post' (mig 162). O índice único virou PARCIAL na
      // mig 162 (WHERE id_portfolio_item IS NOT NULL), então o ON CONFLICT
      // PRECISA repetir o predicado — senão o Postgres não infere o índice e
      // estoura 42P10 ("no unique or exclusion constraint matching"), quebrando
      // todo link de post no feed da comunidade.
      // `sport` (mig 306): só a plataforma Esportes manda; nas outras é NULL.
      // `topic`/`cod_municipio` (mig 474): só a plataforma Política manda.
      // `id_event`/`event_category` (mig 765): só a plataforma Eventos manda.
      `INSERT INTO public.tb_community_feed_item
         (id_community_profile, id_portfolio_item, id_author_user, sport, topic, cod_municipio, id_event, event_category)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id_community_profile, id_portfolio_item)
         WHERE id_portfolio_item IS NOT NULL DO NOTHING
       RETURNING id`,
      [id_community, id_portfolio_item, id_author_user || null, sport || null, topic || null, cod_municipio || null, id_event || null, event_category || null]
    );
    return r.rowCount > 0;
  }

  static async unlinkFeedItem(conn, id_community, id_portfolio_item) {
    const r = await conn.query(
      `DELETE FROM public.tb_community_feed_item
        WHERE id_community_profile = $1 AND id_portfolio_item = $2`,
      [id_community, id_portfolio_item]
    );
    return r.rowCount > 0;
  }

  // Confirma que o portfolio-item pertence a um perfil do usuário (anti-spoof).
  static async itemBelongsToUser(conn, id_portfolio_item, id_user) {
    const r = await conn.query(
      `SELECT 1
         FROM public.tb_profile_portfolio_item ppi
         JOIN public.tb_profile p ON p.id_profile = ppi.id_profile
        WHERE ppi.id_portfolio_item = $1 AND p.id_user = $2
        LIMIT 1`,
      [id_portfolio_item, id_user]
    );
    return r.rowCount > 0;
  }

  // Registra um "retorno" via link de share (1 ponto). Só conta se o atribuído
  // é membro; dedupe por (comunidade, membro, post, visitante).
  static async logShareReturn(conn, { id_community, id_member_user, id_portfolio_item, visitor_hash }) {
    const r = await conn.query(
      `INSERT INTO public.tb_community_share_return
         (id_community_profile, id_member_user, id_portfolio_item, visitor_hash)
       SELECT $1, $2, $3, $4
        WHERE EXISTS (
          SELECT 1 FROM public.tb_community_member m
           WHERE m.id_community_profile = $1 AND m.id_user = $2
        )
       ON CONFLICT (id_community_profile, id_member_user, id_portfolio_item, visitor_hash) DO NOTHING
       RETURNING id`,
      [id_community, id_member_user, id_portfolio_item, visitor_hash]
    );
    return r.rowCount > 0;
  }

  // Feed unificado (posts + bees, cronológico) na MESMA projeção do /feed.
  // Sem o gate de assinatura da vitrine: o que vale é ser membro + post válido.
  /**
   * ⚠️ `author_id_user` É O RECORTE DA VITRINE, e não um filtro qualquer.
   * Dentro de uma PLATAFORMA (games, mig 232) o feed é de todo mundo, mas a
   * página "Posts" é do PERFIL DE QUEM OLHA — "o feed é da plataforma; a
   * estante, o jogo atual e os posts são do perfil do usuário" (Alex,
   * 2026-09-09). Passando NULL, nada muda: é a MESMA consulta do mural.
   * Uma segunda consulta "só dos meus" daria dois lugares decidindo o que é
   * post daquele espaço.
   *
   * `id_community` aceita UM id ou uma LISTA (mig 259): o feed de carros junta
   * os posts de todas as comunidades de carro — ou só as do mesmo modelo — na
   * MESMA consulta do mural, em vez de uma segunda que divergiria dela.
   */
  static async listCommunityFeedPosts(conn, id_community, { viewer_id_user, limit, before_ts, before_key, author_id_user, author_game_key = null, sport = null, topic = null, cod_municipio = null, id_event = null, event_categories = null }) {
    const lim = Math.min(Math.max(Number(limit) || 12, 1), 24);
    const r = await conn.query(
      `SELECT
         ppi.id_portfolio_item                                AS post_id,
         ppi.title, ppi.description, ppi.project_url,
         CASE WHEN cfp.course_id IS NOT NULL THEN 'course' ELSE 'portfolio' END AS source_type,
         cfp.course_id                                        AS source_course_id,
         ppi.published_at, ppi.likes_count, ppi.shares_count,
         ppi.impressions_count, ppi.profile_clicks_count,
         ppi.whatsapp_clicks_count, ppi.social_clicks_count,
         ppi.comments_count, ppi.engagement_score, ppi.feed_kind,
         ppi.audio_track_id, ppi.audio_start_ms, ppi.audio_clip_ms,
         aud.title AS audio_title, aud.artist AS audio_artist,
         aud.storage_key AS audio_storage_key, aud.cover_key AS audio_cover_key,
         aud.duration_ms AS audio_duration_ms,
         pro.id_profile, pro.display_name, pro.avatar_url, pro.estado, pro.municipio,
         pro.is_clan, pro.sub_profile_slug, pro.xp_level,
         tu.username,
         COALESCE(ca.id_machine, pro.id_machine)              AS id_machine,
         m.slug AS machine_slug, m.name AS machine_name,
         m.color_from, m.color_to, m.color_glow, m.color_ring, m.color_accent, m.color_text,
         ca.id_category, ca.desc_category AS profession_name, ca.profession_slug,
         COALESCE(media.media_json, '[]'::jsonb)              AS media,
         COALESCE(social.links_json, '[]'::jsonb)             AS social_links,
         wa.phone_number_normalized                           AS whatsapp_phone,
         CASE WHEN $2::uuid IS NOT NULL AND EXISTS (
           SELECT 1 FROM portfolio_likes pl
           WHERE pl.id_portfolio_item = ppi.id_portfolio_item AND pl.id_user = $2::uuid
         ) THEN TRUE ELSE FALSE END                           AS viewer_has_liked,
         CASE WHEN $2::uuid IS NOT NULL AND EXISTS (
           SELECT 1 FROM user_bookmark_item ubi
           WHERE ubi.id_portfolio_item = ppi.id_portfolio_item AND ubi.id_user = $2::uuid
         ) THEN TRUE ELSE FALSE END                           AS viewer_has_bookmarked
       -- ⚠️ DISTINCT ANTES DO LIMIT: com uma LISTA de comunidades (o feed de
       -- carros), o mesmo post pode estar ligado a duas delas. Sem o DISTINCT
       -- aqui ele viria duas vezes e gastaria duas vagas da página.
       FROM (
         SELECT DISTINCT id_portfolio_item
           FROM public.tb_community_feed_item
          WHERE id_community_profile = ANY($1::uuid[])
            AND id_portfolio_item IS NOT NULL
            -- "Meu esporte" (mig 306): o esporte escolhido ao publicar.
            AND ($8::text IS NULL OR sport = $8::text)
            -- Política (mig 474): tema do post e cidade do autor ao publicar.
            AND ($9::text IS NULL OR topic = $9::text)
            AND ($10::int IS NULL OR cod_municipio = $10::int)
            -- Eventos (mig 765): o espaço do evento e "Minhas categorias".
            AND ($11::bigint IS NULL OR id_event = $11::bigint)
            AND ($12::text[] IS NULL OR event_category = ANY($12::text[]))
       ) cfi
       JOIN public.tb_profile_portfolio_item ppi ON ppi.id_portfolio_item = cfi.id_portfolio_item
       JOIN public.tb_profile pro ON pro.id_profile = ppi.id_profile
       JOIN public.tb_user tu     ON tu.id_user = pro.id_user
       LEFT JOIN public.tb_category ca ON ca.id_category = pro.id_category
       LEFT JOIN public.tb_machine  m  ON m.id_machine = COALESCE(ca.id_machine, pro.id_machine)
       LEFT JOIN public.course_feed_publications cfp ON cfp.portfolio_item_id = ppi.id_portfolio_item
       LEFT JOIN public.tb_audio_track aud ON aud.id_audio_track = ppi.audio_track_id AND aud.is_active = TRUE
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object(
           'url', ppm.media_url, 'type', ppm.media_type, 'thumbnail_url', ppm.thumbnail_url,
           -- orientacao real da midia (4:5, 1:1 ou 16:9) — ver PortfolioFeedStorage
           'width', ppm.width, 'height', ppm.height
         ) ORDER BY ppm.sort_order, ppm.created_at) AS media_json
         FROM public.tb_profile_portfolio_media ppm
         WHERE ppm.id_portfolio_item = ppi.id_portfolio_item AND ppm.is_active = TRUE
       ) media ON TRUE
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object(
           'social_id', psm.id_profile_social_media, 'type', soty.desc_social_media_type, 'url', psm.url
         ) ORDER BY psm.id_profile_social_media) AS links_json
         FROM public.tb_profile_social_media psm
         JOIN public.tb_social_media_type soty ON soty.id_social_media_type = psm.id_social_media_type
         WHERE psm.id_profile = pro.id_profile AND psm.is_active = TRUE
           AND soty.desc_social_media_type <> 'WhatsApp'
       ) social ON TRUE
       LEFT JOIN LATERAL (
         SELECT psm.phone_number_normalized
         FROM public.tb_profile_social_media psm
         JOIN public.tb_social_media_type soty ON soty.id_social_media_type = psm.id_social_media_type
         WHERE psm.id_profile = pro.id_profile AND psm.is_active = TRUE
           AND soty.desc_social_media_type = 'WhatsApp'
           AND psm.phone_number_normalized IS NOT NULL
         LIMIT 1
       ) wa ON TRUE
       WHERE ppi.status = 'published'
         AND ppi.is_active = TRUE
         AND ppi.is_banned = FALSE
         AND pro.deleted_at IS NULL
         -- Mural é visual, mas RECADO (mig 209) é só-texto por definição.
         AND (
           ppi.feed_kind = 'recado'
           OR EXISTS (
             SELECT 1 FROM public.tb_profile_portfolio_media ppm2
             WHERE ppm2.id_portfolio_item = ppi.id_portfolio_item AND ppm2.is_active = TRUE
           )
         )
         AND ($4::timestamptz IS NULL OR (ppi.published_at, ppi.id_portfolio_item::text) < ($4::timestamptz, $5::text))
         AND ($6::uuid IS NULL OR pro.id_user = $6::uuid)
         -- "Jogando o mesmo que eu" (mig 262): autor com o MESMO jogo atual.
         AND ($7::text IS NULL OR EXISTS (
           SELECT 1 FROM public.tb_user_current_game ucg
            WHERE ucg.id_user = pro.id_user AND ucg.game_key = $7::text
         ))
       ORDER BY ppi.published_at DESC, ppi.id_portfolio_item DESC
       LIMIT $3`,
      [
        Array.isArray(id_community) ? id_community : [id_community],
        viewer_id_user || null,
        lim,
        before_ts || null,
        before_key || null,
        author_id_user || null,
        author_game_key || null,
        sport || null,
        topic || null,
        cod_municipio || null,
        id_event || null,
        event_categories || null,
      ]
    );
    return r.rows;
  }

  // ─── Recados (posts só-texto, exclusivos do feed da comunidade) ──────────────
  // Cria um recado. Aliases das colunas seguem o shape que PortfolioFeedService
  // .shapeRow espera (post_id 'r<id>', description=body, contadores zerados etc.),
  // para reusar o mesmo cartão FeedPost do /feed sem código de shape duplicado.
  static async createRecado(conn, id_community, { body, id_author_user, sport = null, topic = null, cod_municipio = null, id_event = null, event_category = null }) {
    const r = await conn.query(
      `INSERT INTO public.tb_community_feed_item
         (id_community_profile, id_portfolio_item, id_author_user, kind, body, sport, topic, cod_municipio, id_event, event_category)
       VALUES ($1, NULL, $2, 'recado', $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [id_community, id_author_user, body, sport || null, topic || null, cod_municipio || null, id_event || null, event_category || null]
    );
    return r.rows[0].id;
  }

  static async getFeedItem(conn, id_feed_item) {
    const r = await conn.query(
      `SELECT id, id_community_profile, id_author_user, kind
         FROM public.tb_community_feed_item
        WHERE id = $1
        LIMIT 1`,
      [id_feed_item]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async deleteRecado(conn, id_community, id_feed_item) {
    const r = await conn.query(
      `DELETE FROM public.tb_community_feed_item
        WHERE id = $1 AND id_community_profile = $2 AND kind = 'recado'`,
      [id_feed_item, id_community]
    );
    return r.rowCount > 0;
  }

  // Lista recados (texto) já no shape FeedPost (via shapeRow). Identidade do autor
  // = perfil de maior XP (mesmo critério do ranking de temporada). Paginação
  // unificada com os posts via chave textual ('r' || id) na MESMA stream.
  // O mesmo recorte por autor do `listCommunityFeedPosts` — sem ele, a vitrine
  // "meus posts" traria os recados de todo mundo no meio dos posts do dono.
  static async listCommunityRecados(conn, id_community, { limit, before_ts, before_key, author_id_user, author_game_key = null, sport = null, topic = null, cod_municipio = null, id_event = null, event_categories = null }) {
    const lim = Math.min(Math.max(Number(limit) || 12, 1), 25);
    const r = await conn.query(
      `SELECT
         ('r' || cfi.id::text)                               AS post_id,
         cfi.id                                              AS recado_id,
         cfi.id_author_user,
         NULL::text                                          AS title,
         cfi.body                                            AS description,
         NULL::text                                          AS project_url,
         'portfolio'::text                                   AS source_type,
         NULL::uuid                                          AS source_course_id,
         cfi.created_at                                      AS published_at,
         0 AS likes_count, 0 AS shares_count, 0 AS impressions_count,
         0 AS profile_clicks_count, 0 AS whatsapp_clicks_count,
         0 AS social_clicks_count, 0 AS comments_count, 0 AS engagement_score,
         'feed'::text                                        AS feed_kind,
         NULL::uuid AS audio_track_id, NULL::int AS audio_start_ms, NULL::int AS audio_clip_ms,
         hp.id_profile, hp.display_name, hp.avatar_url, hp.estado, hp.municipio,
         hp.is_clan, hp.sub_profile_slug, hp.xp_level,
         u.username,
         COALESCE(ca.id_machine, hp.id_machine)              AS id_machine,
         m.slug AS machine_slug, m.name AS machine_name,
         m.color_from, m.color_to, m.color_glow, m.color_ring, m.color_accent, m.color_text,
         ca.id_category, ca.desc_category AS profession_name, ca.profession_slug
       FROM public.tb_community_feed_item cfi
       JOIN public.tb_user u ON u.id_user = cfi.id_author_user
       LEFT JOIN LATERAL (
         SELECT p.id_profile, p.display_name, p.avatar_url, p.estado, p.municipio,
                p.is_clan, p.sub_profile_slug, p.xp_level, p.id_machine, p.id_category
           FROM public.tb_profile p
          WHERE p.id_user = cfi.id_author_user
            AND p.is_clan = FALSE AND p.is_community = FALSE AND p.deleted_at IS NULL
          ORDER BY p.xp_total DESC LIMIT 1
       ) hp ON TRUE
       LEFT JOIN public.tb_category ca ON ca.id_category = hp.id_category
       LEFT JOIN public.tb_machine  m  ON m.id_machine = COALESCE(ca.id_machine, hp.id_machine)
      WHERE cfi.id_community_profile = ANY($1::uuid[])
        AND cfi.kind = 'recado'
        AND ($2::timestamptz IS NULL OR (cfi.created_at, ('r' || cfi.id::text)) < ($2::timestamptz, $3::text))
        AND ($5::uuid IS NULL OR cfi.id_author_user = $5::uuid)
        AND ($6::text IS NULL OR EXISTS (
          SELECT 1 FROM public.tb_user_current_game ucg
           WHERE ucg.id_user = cfi.id_author_user AND ucg.game_key = $6::text
        ))
        AND ($7::text IS NULL OR cfi.sport = $7::text)
        AND ($8::text IS NULL OR cfi.topic = $8::text)
        AND ($9::int IS NULL OR cfi.cod_municipio = $9::int)
        AND ($10::bigint IS NULL OR cfi.id_event = $10::bigint)
        AND ($11::text[] IS NULL OR cfi.event_category = ANY($11::text[]))
      ORDER BY cfi.created_at DESC, cfi.id DESC
      LIMIT $4`,
      [
        Array.isArray(id_community) ? id_community : [id_community],
        before_ts || null,
        before_key || null,
        lim,
        author_id_user || null,
        author_game_key || null,
        sport || null,
        topic || null,
        cod_municipio || null,
        id_event || null,
        event_categories || null,
      ]
    );
    return r.rows;
  }

  // ─── Mural do líder (recados) ────────────────────────────────────────────────
  static async listAnnouncements(conn, id_community, limit = 20) {
    const r = await conn.query(
      `SELECT a.id, a.body, a.is_pinned, a.created_at,
              u.username AS author_username, u.nome AS author_name
         FROM public.tb_community_announcement a
         LEFT JOIN public.tb_user u ON u.id_user = a.created_by_user
        WHERE a.id_community_profile = $1
        ORDER BY a.is_pinned DESC, a.created_at DESC
        LIMIT $2`,
      [id_community, Math.min(Number(limit) || 20, 50)]
    );
    return r.rows;
  }

  static async createAnnouncement(conn, id_community, { body, is_pinned, created_by_user }) {
    const r = await conn.query(
      `INSERT INTO public.tb_community_announcement
         (id_community_profile, body, is_pinned, created_by_user)
       VALUES ($1, $2, $3, $4)
       RETURNING id, body, is_pinned, created_at`,
      [id_community, body, !!is_pinned, created_by_user || null]
    );
    return r.rows[0];
  }

  static async deleteAnnouncement(conn, id_community, id_announcement) {
    const r = await conn.query(
      `DELETE FROM public.tb_community_announcement
        WHERE id = $1 AND id_community_profile = $2`,
      [id_announcement, id_community]
    );
    return r.rowCount > 0;
  }

  // ─── Feed/Bees da comunidade (itens de portfólio do perfil-comunidade) ──────
  // feed_kind: 'feed' (posts) | 'bees' (vídeos 9:16) | null (todos).
  static async listItems(conn, id_community, feed_kind, limit = 24, offset = 0) {
    const r = await conn.query(
      `SELECT i.id_portfolio_item, i.title, i.description, i.feed_kind,
              i.created_at,
              COALESCE(mq.media, '[]'::jsonb) AS media
         FROM public.tb_profile_portfolio_item i
         LEFT JOIN LATERAL (
           SELECT jsonb_agg(
             jsonb_build_object(
               'id_portfolio_media', m.id_portfolio_media,
               'media_url', m.media_url,
               'media_type', m.media_type,
               'thumbnail_url', m.thumbnail_url,
               'sort_order', m.sort_order,
               'width', m.width,
               'height', m.height
             ) ORDER BY m.sort_order, m.created_at
           ) AS media
           FROM public.tb_profile_portfolio_media m
           WHERE m.id_portfolio_item = i.id_portfolio_item AND m.is_active = true
         ) mq ON TRUE
        WHERE i.id_profile = $1
          AND i.is_active = true
          AND i.is_banned = false
          AND ${feedKindMatchSql("i.feed_kind", "$2")}
        ORDER BY i.created_at DESC
        LIMIT $3 OFFSET $4`,
      [id_community, normalizeFeedKind(feed_kind), Math.min(Number(limit) || 24, 60), Number(offset) || 0]
    );
    return r.rows;
  }

  // ─── Bundle R$100 (slot purchase + entitlement) ─────────────────────────────
  static async createSlotPurchase(conn, { id_user_payer, amount_cents = 10000 }) {
    const r = await conn.query(
      `INSERT INTO public.tb_community_slot_purchase (id_user_payer, amount_cents)
         VALUES ($1, $2)
       RETURNING id_purchase, id_user_payer, amount_cents, status, created_at`,
      [id_user_payer, amount_cents]
    );
    return r.rows[0];
  }

  static async setSlotPurchaseSession(conn, id_purchase, session_id) {
    await conn.query(
      `UPDATE public.tb_community_slot_purchase
          SET stripe_session_id = $2
        WHERE id_purchase = $1`,
      [id_purchase, session_id]
    );
  }

  static async getSlotPurchaseBySession(conn, session_id) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_slot_purchase
        WHERE stripe_session_id = $1
        LIMIT 1`,
      [session_id]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // Marca a compra como aplicada (idempotente: só se applied_at IS NULL).
  // Retorna o id_user se aplicou AGORA; null se já estava aplicada / inexistente.
  static async markSlotPurchaseApplied(conn, session_id, payment_intent_id) {
    const r = await conn.query(
      `UPDATE public.tb_community_slot_purchase
          SET status = 'paid', paid_at = NOW(), applied_at = NOW(),
              stripe_payment_intent_id = COALESCE($2, stripe_payment_intent_id)
        WHERE stripe_session_id = $1 AND applied_at IS NULL
        RETURNING id_user_payer`,
      [session_id, payment_intent_id]
    );
    return r.rowCount ? r.rows[0].id_user_payer : null;
  }

  // +1/+1 (capado em 3). Cria a linha em 2/2 se ainda não existir.
  static async incrementEntitlement(conn, id_user) {
    await conn.query(
      `INSERT INTO public.tb_community_entitlement (id_user, create_cap, member_cap)
         VALUES ($1, 2, 2)
       ON CONFLICT (id_user) DO UPDATE
         SET create_cap = LEAST(3, public.tb_community_entitlement.create_cap + 1),
             member_cap = LEAST(3, public.tb_community_entitlement.member_cap + 1),
             updated_at = NOW()`,
      [id_user]
    );
  }

  static async getAppliedPurchaseByPaymentIntent(conn, payment_intent_id) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_slot_purchase
        WHERE stripe_payment_intent_id = $1
          AND applied_at IS NOT NULL
          AND status = 'paid'
        LIMIT 1`,
      [payment_intent_id]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async markSlotPurchaseRefunded(conn, id_purchase) {
    await conn.query(
      `UPDATE public.tb_community_slot_purchase
          SET status = 'refunded'
        WHERE id_purchase = $1`,
      [id_purchase]
    );
  }

  // -1/-1 no reembolso, sem ir abaixo de 1 nem abaixo do que o user já usa
  // (não dá pra "des-criar" comunidades / des-participar à força).
  static async decrementEntitlement(conn, id_user) {
    await conn.query(
      `UPDATE public.tb_community_entitlement e
          SET create_cap = GREATEST(
                1,
                (SELECT COUNT(*) FROM public.tb_profile p
                  WHERE p.id_leader_user = $1 AND p.is_community = TRUE AND p.deleted_at IS NULL),
                e.create_cap - 1),
              member_cap = GREATEST(
                1,
                (SELECT COUNT(*) FROM public.tb_community_member m
                   JOIN public.tb_profile p ON p.id_profile = m.id_community_profile
                  WHERE m.id_user = $1 AND p.deleted_at IS NULL),
                e.member_cap - 1),
              updated_at = NOW()
        WHERE e.id_user = $1`,
      [id_user]
    );
  }

  static async markSlotPurchaseExpiredBySession(conn, session_id) {
    const r = await conn.query(
      `UPDATE public.tb_community_slot_purchase
          SET status = 'canceled'
        WHERE stripe_session_id = $1 AND status = 'pending'
        RETURNING id_purchase`,
      [session_id]
    );
    return r.rowCount > 0;
  }

  // ─── Privacidade (mig 173) ───────────────────────────────────────────────────
  static async setPrivacy(conn, id_community, { privacy, monthly_cents }) {
    const r = await conn.query(
      `UPDATE public.tb_profile
          SET community_privacy = $2,
              community_monthly_cents = $3,
              updated_at = NOW()
        WHERE id_profile = $1 AND is_community = TRUE AND deleted_at IS NULL
        RETURNING id_profile, community_privacy AS privacy,
                  community_monthly_cents AS monthly_cents`,
      [id_community, privacy, monthly_cents ?? null]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // Configuração global (taxa da plataforma + mensalidade mínima) — singleton.
  static async getSettings(conn) {
    const r = await conn.query(`SELECT * FROM public.community_settings WHERE id = 1 LIMIT 1`);
    return r.rows[0] || { id: 1, platform_fee_percent: 10, min_monthly_cents: 500 };
  }

  // ─── Post exclusivo de comunidade privada ────────────────────────────────────
  static async setItemExclusiveCommunity(conn, id_portfolio_item, id_community_or_null) {
    await conn.query(
      `UPDATE public.tb_profile_portfolio_item
          SET id_exclusive_community = $2
        WHERE id_portfolio_item = $1`,
      [id_portfolio_item, id_community_or_null]
    );
  }

  static async getItemExclusiveCommunity(conn, id_portfolio_item) {
    const r = await conn.query(
      `SELECT id_exclusive_community FROM public.tb_profile_portfolio_item
        WHERE id_portfolio_item = $1 LIMIT 1`,
      [id_portfolio_item]
    );
    return r.rowCount ? r.rows[0].id_exclusive_community : null;
  }

  // O item já está ligado ao feed de OUTRA comunidade? (bloqueia exclusividade)
  static async itemLinkedElsewhere(conn, id_portfolio_item, id_community) {
    const r = await conn.query(
      `SELECT 1 FROM public.tb_community_feed_item
        WHERE id_portfolio_item = $1 AND id_community_profile <> $2
        LIMIT 1`,
      [id_portfolio_item, id_community]
    );
    return r.rowCount > 0;
  }

  // ─── Assinatura de membro (tb_community_member_sub) ──────────────────────────
  static async createPendingMemberSub(conn, { id_community_profile, id_user, monthly_cents }) {
    const r = await conn.query(
      `INSERT INTO public.tb_community_member_sub
         (id_community_profile, id_user, monthly_cents)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [id_community_profile, id_user, monthly_cents]
    );
    return r.rows[0];
  }

  static async setMemberSubSession(conn, id_sub, session_id) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET stripe_session_id = $2, updated_at = NOW()
        WHERE id_sub = $1`,
      [id_sub, session_id]
    );
  }

  static async getMemberSubById(conn, id_sub) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_sub WHERE id_sub = $1 LIMIT 1`,
      [id_sub]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async getMemberSubBySession(conn, session_id) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_sub WHERE stripe_session_id = $1 LIMIT 1`,
      [session_id]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async getMemberSubBySubscriptionId(conn, subscription_id) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_sub WHERE stripe_subscription_id = $1 LIMIT 1`,
      [subscription_id]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // Assinatura "viva" (pending/active/past_due) do user nesta comunidade.
  static async getLiveMemberSub(conn, id_community, id_user) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_sub
        WHERE id_community_profile = $1 AND id_user = $2
          AND status IN ('pending','active','past_due')
        LIMIT 1`,
      [id_community, id_user]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async listLiveMemberSubs(conn, id_community) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_sub
        WHERE id_community_profile = $1
          AND status IN ('pending','active','past_due')`,
      [id_community]
    );
    return r.rows;
  }

  static async activateMemberSub(conn, id_sub, { stripe_subscription_id, stripe_customer_id }) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET status = 'active',
              activated_at = COALESCE(activated_at, NOW()),
              stripe_subscription_id = COALESCE($2, stripe_subscription_id),
              stripe_customer_id = COALESCE($3, stripe_customer_id),
              updated_at = NOW()
        WHERE id_sub = $1`,
      [id_sub, stripe_subscription_id || null, stripe_customer_id || null]
    );
  }

  static async markMemberSubStatusBySubscriptionId(conn, subscription_id, status) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET status = $2, updated_at = NOW()
        WHERE stripe_subscription_id = $1
          AND status IN ('pending','active','past_due')`,
      [subscription_id, status]
    );
  }

  static async markMemberSubCanceled(conn, id_sub) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET status = 'canceled', canceled_at = COALESCE(canceled_at, NOW()), updated_at = NOW()
        WHERE id_sub = $1 AND status <> 'canceled'`,
      [id_sub]
    );
  }

  static async markMemberSubExpiredBySession(conn, session_id) {
    const r = await conn.query(
      `UPDATE public.tb_community_member_sub
          SET status = 'expired', updated_at = NOW()
        WHERE stripe_session_id = $1 AND status = 'pending'
        RETURNING id_sub`,
      [session_id]
    );
    return r.rowCount > 0;
  }

  // ─── Pagamento mensal (tb_community_member_payment) ──────────────────────────
  // Idempotente por stripe_invoice_id. Retorna a linha se inseriu AGORA.
  static async insertMemberPayment(conn, p) {
    const r = await conn.query(
      `INSERT INTO public.tb_community_member_payment
         (id_sub, id_community_profile, id_owner_user, gross_cents, platform_fee_cents,
          net_cents, stripe_invoice_id, stripe_payment_intent_id, stripe_charge_id, available_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (stripe_invoice_id) DO NOTHING
       RETURNING *`,
      [p.id_sub, p.id_community_profile, p.id_owner_user, p.gross_cents, p.platform_fee_cents,
       p.net_cents, p.stripe_invoice_id, p.stripe_payment_intent_id || null,
       p.stripe_charge_id || null, p.available_at]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async getMemberPaymentByCharge(conn, { chargeId, paymentIntentId }) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_payment
        WHERE status <> 'revertido' AND (
          ($1::text IS NOT NULL AND stripe_charge_id = $1) OR
          ($2::text IS NOT NULL AND stripe_payment_intent_id = $2)
        ) LIMIT 1`,
      [chargeId || null, paymentIntentId || null]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async revertMemberPayment(conn, id_payment) {
    const r = await conn.query(
      `UPDATE public.tb_community_member_payment
          SET status = 'revertido', reverted_at = NOW(), updated_at = NOW()
        WHERE id_payment = $1 AND status <> 'revertido'
        RETURNING *`,
      [id_payment]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // ─── Trilho de custódia (mig 710, A13): assinatura na subconta do líder ─────
  static async setMemberSubEscrow(conn, id_sub, { asaas_subscription_id, seller_user_id, platform_fee_cents, monthly_cents }) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET payment_rail = 'asaas_escrow',
              asaas_subscription_id = $2,
              seller_user_id = $3,
              platform_fee_cents = $4,
              monthly_cents = $5,
              updated_at = NOW()
        WHERE id_sub = $1`,
      [id_sub, asaas_subscription_id, seller_user_id, platform_fee_cents, monthly_cents]
    );
  }

  // Linha pendente do trilho novo reaproveitada pelo antigo (a rota voltou): esquece a assinatura de lá.
  static async resetMemberSubToLegacy(conn, id_sub) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET payment_rail = 'legacy', asaas_subscription_id = NULL, seller_user_id = NULL,
              platform_fee_cents = NULL, updated_at = NOW()
        WHERE id_sub = $1 AND status = 'pending'`,
      [id_sub]
    );
  }

  static async getMemberSubByAsaasSubscription(conn, asaas_subscription_id) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_sub WHERE asaas_subscription_id = $1 LIMIT 1`,
      [asaas_subscription_id]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // Mês pago: ativa e estende o "pago até" (nunca encurta: reentrega fora de ordem não volta o relógio).
  static async activateEscrowMemberSub(conn, id_sub, paid_until) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET status = 'active',
              activated_at = COALESCE(activated_at, NOW()),
              paid_until = GREATEST(COALESCE(paid_until, $2), $2),
              updated_at = NOW()
        WHERE id_sub = $1`,
      [id_sub, paid_until]
    );
  }

  static async setMemberSubStatus(conn, id_sub, status, fromStatuses) {
    const r = await conn.query(
      `UPDATE public.tb_community_member_sub
          SET status = $2, updated_at = NOW()
        WHERE id_sub = $1 AND status = ANY($3::text[])
        RETURNING id_sub`,
      [id_sub, status, fromStatuses]
    );
    return r.rowCount > 0;
  }

  // Encerra no trilho novo. access_until = até quando o acesso já pago vale (NULL = acabou agora);
  // ended = a varredura não precisa tirar ninguém depois.
  static async endEscrowMemberSub(conn, id_sub, { status = "canceled", access_until = null, ended = false } = {}) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET status = $2,
              canceled_at = COALESCE(canceled_at, NOW()),
              access_until = $3,
              access_ended_at = CASE WHEN $4 THEN COALESCE(access_ended_at, NOW()) ELSE access_ended_at END,
              updated_at = NOW()
        WHERE id_sub = $1`,
      [id_sub, status, access_until, !!ended]
    );
  }

  static async markMemberSubAccessEnded(conn, id_sub) {
    await conn.query(
      `UPDATE public.tb_community_member_sub
          SET access_ended_at = COALESCE(access_ended_at, NOW()), updated_at = NOW()
        WHERE id_sub = $1`,
      [id_sub]
    );
  }

  static async setMemberSubReminded(conn, id_sub, due) {
    await conn.query(
      `UPDATE public.tb_community_member_sub SET reminded_due = $2::date, updated_at = NOW() WHERE id_sub = $1`,
      [id_sub, due]
    );
  }

  // Idempotente por cobrança do Asaas. Retorna a linha se inseriu AGORA.
  static async insertEscrowMemberPayment(conn, p) {
    const r = await conn.query(
      `INSERT INTO public.tb_community_member_payment
         (id_sub, id_community_profile, id_owner_user, gross_cents, platform_fee_cents, net_cents,
          stripe_invoice_id, asaas_payment_id, payment_rail, available_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'asaas_escrow',$8)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [p.id_sub, p.id_community_profile, p.id_owner_user, p.gross_cents, p.platform_fee_cents,
       p.net_cents, p.asaas_payment_id, p.available_at]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  static async getMemberPaymentByAsaasId(conn, asaas_payment_id) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_payment WHERE asaas_payment_id = $1 LIMIT 1`,
      [asaas_payment_id]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // Assinatura do trilho novo de quem olha (a viva, ou a cancelada cujo mês pago ainda vale).
  static async getViewerEscrowMemberSub(conn, id_community, id_user) {
    const r = await conn.query(
      `SELECT id_sub, status, paid_until, access_until
         FROM public.tb_community_member_sub
        WHERE id_community_profile = $1 AND id_user = $2 AND payment_rail = 'asaas_escrow'
          AND (status IN ('pending','active','past_due')
               OR (status = 'canceled' AND access_until > NOW() AND access_ended_at IS NULL))
        ORDER BY created_at DESC
        LIMIT 1`,
      [id_community, id_user]
    );
    return r.rowCount ? r.rows[0] : null;
  }

  // Varredura: canceladas no fim do ciclo cujo acesso venceu.
  static async listEscrowAccessEnded(conn, now, limit = 100) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_sub
        WHERE payment_rail = 'asaas_escrow' AND status = 'canceled'
          AND access_until IS NOT NULL AND access_until <= $1 AND access_ended_at IS NULL
        ORDER BY access_until
        LIMIT $2`,
      [now, limit]
    );
    return r.rows;
  }

  // Varredura: mês vencido e não pago depois da carência.
  static async listEscrowLapsed(conn, cutoff, limit = 100) {
    const r = await conn.query(
      `SELECT * FROM public.tb_community_member_sub
        WHERE payment_rail = 'asaas_escrow' AND status IN ('active','past_due')
          AND paid_until IS NOT NULL AND paid_until < $1
        ORDER BY paid_until
        LIMIT $2`,
      [cutoff, limit]
    );
    return r.rows;
  }

  // Varredura: vencimento chegando e o aviso deste mês ainda não foi.
  static async listEscrowDueSoon(conn, now, until, limit = 200) {
    const r = await conn.query(
      `SELECT s.*, to_char(s.paid_until AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS due_date
         FROM public.tb_community_member_sub s
        WHERE s.payment_rail = 'asaas_escrow' AND s.status IN ('active','past_due')
          AND s.paid_until IS NOT NULL AND s.paid_until > $1 AND s.paid_until <= $2
          AND s.reminded_due IS DISTINCT FROM (s.paid_until AT TIME ZONE 'America/Sao_Paulo')::date
        ORDER BY s.paid_until
        LIMIT $3`,
      [now, until, limit]
    );
    return r.rows;
  }

  // Resumo pro líder: assinantes ativos + acumulados por status de repasse.
  static async getMembershipSummary(conn, id_community) {
    const subs = await conn.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'active')::int   AS active_subs,
              COUNT(*) FILTER (WHERE status = 'past_due')::int AS past_due_subs
         FROM public.tb_community_member_sub
        WHERE id_community_profile = $1`,
      [id_community]
    );
    const pays = await conn.query(
      // Trilho de custódia (mig 710): o estado vem da garantia (HELD/DISPUTED = em liberação; RELEASED = liberado
      // NA SUBCONTA do líder, que é onde o dinheiro já está). O legado segue pelo status do repasse.
      `SELECT COALESCE(SUM(p.net_cents) FILTER (WHERE p.status <> 'revertido' AND (
                (p.payment_rail = 'legacy' AND p.status = 'aguardando') OR
                (p.payment_rail = 'asaas_escrow' AND COALESCE(h.status, 'HELD') IN ('HELD','DISPUTED')))), 0)::bigint AS waiting_cents,
              COALESCE(SUM(p.net_cents) FILTER (WHERE p.status <> 'revertido' AND (
                (p.payment_rail = 'legacy' AND p.status = 'aprovado') OR
                (p.payment_rail = 'asaas_escrow' AND h.status = 'RELEASED'))), 0)::bigint AS available_cents,
              COALESCE(SUM(p.net_cents) FILTER (WHERE p.payment_rail = 'legacy' AND p.status = 'pago'), 0)::bigint AS paid_cents,
              COALESCE(SUM(p.net_cents) FILTER (WHERE p.status <> 'revertido'), 0)::bigint AS total_net_cents,
              COUNT(*)::int AS payments_count
         FROM public.tb_community_member_payment p
         LEFT JOIN public.tb_escrow_hold h
           ON p.payment_rail = 'asaas_escrow'
          AND h.flow_type = 'community_membership' AND h.source_id = p.asaas_payment_id
        WHERE p.id_community_profile = $1`,
      [id_community]
    );
    return { ...subs.rows[0], ...pays.rows[0] };
  }
}

module.exports = CommunityStorage;
