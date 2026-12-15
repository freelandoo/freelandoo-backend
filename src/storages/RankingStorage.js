// src/storages/RankingStorage.js
const pool = require("../databases");
const XpStorage = require("./XpStorage");
const ReachStorage = require("./ReachStorage");
const { verifiedUserSql } = require("../utils/verifiedBadge");
const { notPendingAcademyUserSql } = require("../utils/academyOnboarding");

const RANKING_RECALCULATE_LOCK_KEY = 57289154;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

module.exports = {
  // ──────────────────────────────────────────────────────────────────────────
  // CONFIG
  // ──────────────────────────────────────────────────────────────────────────
  async getConfig(db) {
    const r = await db.query("SELECT * FROM ranking_config WHERE id = 1");
    const cfg = r.rows[0] ?? null;
    if (!cfg) return null;
    const periodDays = cfg.period_days ?? 90;
    const seasonEndsAt = cfg.season_started_at
      ? new Date(new Date(cfg.season_started_at).getTime() + periodDays * 86400000).toISOString()
      : null;
    return {
      ...cfg,
      recalculation_interval_hours: 2,
      next_recalculation_at: cfg.last_recalculated_at
        ? new Date(new Date(cfg.last_recalculated_at).getTime() + TWO_HOURS_MS).toISOString()
        : null,
      // Temporada: o ranking zera quando NOW() passa de season_ends_at.
      season_ends_at: seasonEndsAt,
    };
  },

  // ranking_config guarda só estado da temporada + agendamento.
  // Os pesos de pontuação ficam todos em xp_settings (mig 099).
  async updateConfig(db, { is_enabled, period_days }) {
    const r = await db.query(
      `UPDATE ranking_config SET
        is_enabled  = COALESCE($1, is_enabled),
        period_days = COALESCE($2, period_days),
        updated_at  = NOW()
       WHERE id = 1
       RETURNING *`,
      [is_enabled, period_days]
    );
    return r.rows[0];
  },

  // ──────────────────────────────────────────────────────────────────────────
  // VISITAS
  // ──────────────────────────────────────────────────────────────────────────
  // Uma visita por visitante, por perfil, por dia (dia de São Paulo). Visitante
  // = a pessoa logada, ou o IP quando anônima. O lock consultivo da transação
  // serializa pedidos simultâneos do mesmo par, então o "já visitou hoje?" e o
  // INSERT não correm entre si. Não grava auto-visita do dono, nem perfil
  // apagado/inexistente. XP só para visita logada e só quando gravou.
  // Retorna { inserted, dia }.
  async recordVisit(db, { id_profile, id_user, visitor_ip }) {
    const visitorKey = id_user ? `u:${id_user}` : visitor_ip ? `ip:${visitor_ip}` : null;
    if (!id_profile || !visitorKey) return { inserted: false, dia: null };

    const client = await db.connect();
    let dia = null;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `profile_visit:${id_profile}:${visitorKey}`,
      ]);
      const r = await client.query(
        `WITH dia AS (SELECT (NOW() AT TIME ZONE 'America/Sao_Paulo')::date AS d)
         INSERT INTO profile_visits (id_profile, id_user, visitor_ip)
         SELECT p.id_profile, $2::uuid, $3::varchar
           FROM tb_profile p, dia
          WHERE p.id_profile = $1::uuid
            AND p.deleted_at IS NULL
            AND ($2::uuid IS NULL OR p.id_user IS DISTINCT FROM $2::uuid)
            AND NOT EXISTS (
              SELECT 1 FROM profile_visits v
               WHERE v.id_profile = $1::uuid
                 AND CASE WHEN $2::uuid IS NOT NULL THEN v.id_user = $2::uuid
                          ELSE v.id_user IS NULL AND v.visitor_ip = $3::varchar END
                 AND v.visited_at >= (dia.d::timestamp AT TIME ZONE 'America/Sao_Paulo')
                 AND v.visited_at <  ((dia.d + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')
            )
         RETURNING (SELECT d FROM dia)::text AS dia`,
        [id_profile, id_user || null, visitor_ip || null]
      );
      await client.query("COMMIT");
      dia = r.rows[0]?.dia ?? null;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (dia && id_user) {
      // XP por visita ao perfil (autenticado; source_id também dedupa por dia)
      await XpStorage.award(db, {
        id_profile,
        event_type: "profile_visit",
        source_type: "user_visit",
        source_id: `${id_user}_${id_profile}_${dia}`,
      });
    }
    return { inserted: !!dia, dia };
  },

  // ──────────────────────────────────────────────────────────────────────────
  // LIKES
  // ──────────────────────────────────────────────────────────────────────────
  async toggleLike(pool, { id_portfolio_item, id_profile, id_user }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const existing = await client.query(
        `SELECT id FROM portfolio_likes
          WHERE id_portfolio_item = $1 AND id_user = $2`,
        [id_portfolio_item, id_user]
      );

      let delta;
      let liked;
      if (existing.rows.length > 0) {
        await client.query(
          `DELETE FROM portfolio_likes
            WHERE id_portfolio_item = $1 AND id_user = $2`,
          [id_portfolio_item, id_user]
        );
        delta = -1;
        liked = false;
      } else {
        await client.query(
          `INSERT INTO portfolio_likes (id_portfolio_item, id_profile, id_user)
           VALUES ($1, $2, $3)`,
          [id_portfolio_item, id_profile, id_user]
        );
        delta = 1;
        liked = true;
      }

      // Mantém likes_count e engagement_score em sync com o feed (slice 2A).
      // GREATEST evita underflow se houver drift entre tb_profile_portfolio_item
      // e portfolio_likes.
      const upd = await client.query(
        `UPDATE tb_profile_portfolio_item
            SET likes_count = GREATEST(likes_count + $2, 0),
                engagement_score =
                    GREATEST(likes_count + $2, 0) * 1
                  + shares_count          * 3
                  + profile_clicks_count  * 4
                  + whatsapp_clicks_count * 6
                  + social_clicks_count   * 2
          WHERE id_portfolio_item = $1
          RETURNING likes_count`,
        [id_portfolio_item, delta]
      );

      // Alcance (mig 328): curtida ±5; curtir tira o "não gostei" (exclusivos).
      await ReachStorage.addWeighted(client, "post", id_portfolio_item, "like", delta, { actor: id_user });
      if (liked) await ReachStorage.removeDislike(client, "post", id_portfolio_item, id_user);

      await client.query("COMMIT");

      // XP por like recebido — fire-and-forget após commit
      // source_id garante: mesmo usuário só gera XP uma vez por post (sem limite diário)
      if (liked) {
        XpStorage.award(pool, {
          id_profile,
          event_type: "like_received",
          source_type: "portfolio_like",
          source_id: `${id_portfolio_item}_${id_user}`,
        }).catch(() => {});
      }

      return {
        liked,
        likes_count: upd.rows[0]?.likes_count ?? null,
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },

  async getLikedItems(db, { id_profile, id_user }) {
    const r = await db.query(
      `SELECT id_portfolio_item FROM portfolio_likes WHERE id_profile = $1 AND id_user = $2`,
      [id_profile, id_user]
    );
    return r.rows.map((row) => row.id_portfolio_item);
  },

  // ──────────────────────────────────────────────────────────────────────────
  // AVALIAÇÕES
  // ──────────────────────────────────────────────────────────────────────────
  async upsertRating(db, { id_profile, id_user, rating, comment }) {
    const r = await db.query(
      `INSERT INTO profile_ratings (id_profile, id_user, rating, comment)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id_profile, id_user) DO UPDATE
         SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, rated_at = NOW()
       RETURNING *`,
      [id_profile, id_user, rating, comment ?? null]
    );
    return r.rows[0];
  },

  async getRatings(db, { id_profile, profile_ids }) {
    const ids = profile_ids && profile_ids.length ? profile_ids : [id_profile];
    const r = await db.query(
      `SELECT pr.id, pr.id_profile, pr.rating, pr.comment, pr.rated_at,
              tu.nome AS user_nome, tu.avatar AS user_avatar,
              target.display_name AS target_display_name,
              target_user.username AS target_username
         FROM profile_ratings pr
         JOIN tb_user tu ON tu.id_user = pr.id_user
         JOIN tb_profile target ON target.id_profile = pr.id_profile
         JOIN tb_user target_user ON target_user.id_user = target.id_user
        WHERE pr.id_profile = ANY($1::uuid[])
        ORDER BY pr.rated_at DESC`,
      [ids]
    );
    return r.rows;
  },

  // Permite avaliação apenas se o usuário tem booking PAGO com este perfil.
  // Correlação por email — booking não armazena id_user do cliente.
  async userHasPaidBookingForProfile(db, { id_user, id_profile }) {
    const r = await db.query(
      `SELECT 1
         FROM tb_profile_bookings b
         JOIN tb_user u ON LOWER(u.email) = LOWER(b.client_email)
        WHERE b.id_profile = $1
          AND u.id_user = $2
          AND b.payment_status = 'paid'
        LIMIT 1`,
      [id_profile, id_user]
    );
    return r.rows.length > 0;
  },

  // ──────────────────────────────────────────────────────────────────────────
  // TEMPO ONLINE (heartbeat — incrementa 1 min por chamada, máx configurável)
  // ──────────────────────────────────────────────────────────────────────────
  // Soma `minutes` (delta desde o último heartbeat) ao tempo online do dia,
  // respeitando o teto. Retorna { minutes_online, applied } — applied é quanto
  // foi efetivamente somado (0 se o teto já estava batido), usado pra conceder
  // o XP de tempo online na proporção certa.
  async heartbeat(db, { id_user, max_online_minutes, minutes }) {
    const max = Number(max_online_minutes ?? 120);
    // Clamp anti-abuso: cliente nunca soma mais que 10 min por chamada.
    const delta = Math.min(Math.max(1, Math.round(Number(minutes) || 1)), 10);
    // A batida também carimba `tb_user.last_seen_at` (mig 228) — é ela que o
    // painel do admin lê como "última vez online". Vai na MESMA instrução, como
    // CTE que modifica dados: esta é a chamada mais frequente do site (todo
    // usuário logado, 12×/h) e uma segunda ida ao banco só para gravar uma data
    // dobraria o custo dela. CTE de escrita roda mesmo sem ninguém a
    // referenciar no SELECT final — é por isso que `seen` não aparece embaixo.
    const r = await db.query(
      `WITH prev AS (
         SELECT minutes_online AS old
           FROM user_online_time
          WHERE id_user = $1 AND date = CURRENT_DATE
       ),
       seen AS (
         UPDATE tb_user SET last_seen_at = NOW() WHERE id_user = $1
       ),
       upd AS (
         INSERT INTO user_online_time (id_user, date, minutes_online)
         VALUES ($1, CURRENT_DATE, LEAST($3::int, $2::int))
         ON CONFLICT (id_user, date) DO UPDATE
           SET minutes_online = LEAST(user_online_time.minutes_online + $3::int, $2::int)
         RETURNING minutes_online AS new
       )
       SELECT upd.new, COALESCE(prev.old, 0) AS old
         FROM upd LEFT JOIN prev ON TRUE`,
      [id_user, max, delta]
    );
    const row = r.rows[0] ?? { new: 0, old: 0 };
    const minutesOnline = Number(row.new);
    return {
      minutes_online: minutesOnline,
      applied: Math.max(0, minutesOnline - Number(row.old)),
    };
  },

  // ──────────────────────────────────────────────────────────────────────────
  // RECALCULA RANKING
  // ──────────────────────────────────────────────────────────────────────────
  async recalculate(db) {
    const client = await db.connect();
    let locked = false;
    try {
      const lock = await client.query(
        "SELECT pg_try_advisory_lock($1) AS locked",
        [RANKING_RECALCULATE_LOCK_KEY]
      );
      locked = Boolean(lock.rows[0]?.locked);
      if (!locked) {
        return {
          success: false,
          skipped: true,
          reason: "already-running",
          message: "Ranking recalculation already running",
        };
      }
      return await this.recalculateUnlocked(client);
    } finally {
      if (locked) {
        await client.query("SELECT pg_advisory_unlock($1)", [RANKING_RECALCULATE_LOCK_KEY]).catch(() => {});
      }
      client.release();
    }
  },

  async recalculateUnlocked(db) {
    const cfg = await this.getConfig(db);
    if (!cfg || !cfg.is_enabled) {
      return { success: false, skipped: true, reason: "disabled", updated: 0 };
    }

    // Encerra temporada(s) vencida(s): arquiva o Hall da Fama e zera o placar.
    const rolled = await this.rollSeasonsIfDue(db, cfg);
    const freshCfg = rolled > 0 ? await this.getConfig(db) : cfg;

    // Recalcula a pontuação da temporada corrente.
    await this.runRecalcPasses(db, freshCfg);

    await db.query(`UPDATE ranking_config SET last_recalculated_at = NOW() WHERE id = 1`);

    // Fecha votações de liderança vencidas (janela de 7 dias) a cada heartbeat —
    // independente do rollover de temporada. Require lazy + try isolado.
    try {
      const CommunityLeadershipService = require("../services/CommunityLeadershipService");
      await CommunityLeadershipService.resolveDueVotes(db);
    } catch {
      /* votação de liderança indisponível — não afeta o ranking */
    }

    const count = await db.query(`SELECT COUNT(*) FROM profile_ranking`);
    return {
      success: true,
      updated: parseInt(count.rows[0].count, 10),
      entities_processed: parseInt(count.rows[0].count, 10),
      seasons_rolled: rolled,
      season_number: freshCfg.season_number,
      recalculated_at: new Date().toISOString(),
      next_recalculation: new Date(Date.now() + TWO_HOURS_MS).toISOString(),
    };
  },

  // Enquanto a temporada corrente já passou de (season_started_at + period_days),
  // arquiva o placar final no Hall da Fama, abre a próxima temporada e zera o
  // placar. Retorna quantas temporadas foram encerradas (normalmente 0 ou 1).
  async rollSeasonsIfDue(db, cfg) {
    let current = cfg;
    let rolled = 0;
    let guard = 0;
    while (guard++ < 60) {
      const due = await db.query(
        `SELECT (NOW() >= $1::timestamptz + ($2 || ' days')::interval) AS due`,
        [current.season_started_at, current.period_days]
      );
      if (!due.rows[0]?.due) break;

      // 1. Recalcula a temporada que está encerrando (garante placar final).
      await this.runRecalcPasses(db, current);

      // 2. Arquiva o Hall da Fama — só quem pontuou na temporada.
      await db.query(
        `INSERT INTO ranking_season_archive
           (season_number, id_profile, display_name, avatar_url, username, is_clan,
            total_points, position_general, position_machine, position_city,
            position_profession, season_started_at, season_ended_at)
         SELECT $1, pr.id_profile, pro.display_name, pro.avatar_url, u.username,
                pro.is_clan, pr.total_points, pr.position_general, pr.position_machine,
                pr.position_city, pr.position_profession, $2::timestamptz, NOW()
           FROM profile_ranking pr
           JOIN tb_profile pro ON pro.id_profile = pr.id_profile
           JOIN tb_user u ON u.id_user = pro.id_user
          WHERE pro.deleted_at IS NULL
            AND pr.total_points > 0
         ON CONFLICT (season_number, id_profile) DO NOTHING`,
        [current.season_number, current.season_started_at]
      );

      // 3. Avança para a próxima temporada.
      await db.query(
        `UPDATE ranking_config
            SET season_started_at = season_started_at + ($1 || ' days')::interval,
                season_number = season_number + 1
          WHERE id = 1`,
        [current.period_days]
      );

      // 4. Zera o placar para a nova temporada começar do zero.
      await db.query(`DELETE FROM profile_ranking`);

      // 5. Ciclo das comunidades para a temporada que ENCERROU: aplica
      //    acumulador (+1/membro), recalcula XP e tira snapshot. Require lazy +
      //    try/catch para nunca derrubar o rollover de temporada dos perfis.
      //    Os serviços logam internamente. A abertura das votações (Slice 5) é
      //    isolada num try próprio porque o serviço pode ainda não existir.
      const endedSeason = current.season_number;
      try {
        const CommunityRankingService = require("../services/CommunityRankingService");
        await CommunityRankingService.runCycle(db, endedSeason);
      } catch {
        /* ciclo de comunidade indisponível — não derruba o rollover */
      }
      try {
        const CommunityLeadershipService = require("../services/CommunityLeadershipService");
        await CommunityLeadershipService.openEligibleVotes(db, endedSeason);
      } catch {
        /* votação de liderança ainda não disponível (Slice 5) */
      }

      rolled += 1;
      current = await this.getConfig(db);
    }
    return rolled;
  },

  // Recalcula profile_ranking para a temporada descrita por `cfg`.
  // total_points = soma dos subprofile_xp_events com created_at >= season_started_at.
  async runRecalcPasses(db, cfg) {
    // O teto de tempo online vive em xp_settings (página única de pesos).
    const xpSettings = await XpStorage.getSettings(db);
    const maxOnline = Number(xpSettings?.max_online_minutes ?? 120);
    const seasonStart = cfg.season_started_at;

    // Upsert pontuação bruta para cada perfil publicado (temporada corrente)
    await db.query(
      `INSERT INTO profile_ranking
         (id_profile, total_points, visits_count, likes_count, ratings_count, avg_rating, online_minutes, content_retention_seconds, updated_at)
       SELECT
         pro.id_profile,
         -- fórmula
         COALESCE(xp.points, 0) AS total_points,
         COALESCE(v.cnt, 0) AS visits_count,
         COALESCE(l.cnt,   0) AS likes_count,
         COALESCE(rat.cnt, 0) AS ratings_count,
         COALESCE(rat.avg_r, 0) AS avg_rating,
         LEAST(COALESCE(o.mins, 0), $1) AS online_minutes,
         COALESCE(ret.seconds_watched, 0) AS content_retention_seconds,
         NOW()
       FROM tb_profile pro
       JOIN tb_user tu ON tu.id_user = pro.id_user

       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(xpe.xp_amount), 0)::numeric AS points
           FROM subprofile_xp_events xpe
          WHERE xpe.id_profile = pro.id_profile
            AND xpe.created_at >= $2::timestamptz
       ) xp ON TRUE

       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS cnt
           FROM profile_visits pv
          WHERE pv.id_profile = pro.id_profile
            AND pv.visited_at >= $2::timestamptz
       ) v ON TRUE

       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS cnt
           FROM portfolio_likes pl
          WHERE pl.id_profile = pro.id_profile
            AND pl.liked_at >= $2::timestamptz
       ) l ON TRUE

       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS cnt, COALESCE(AVG(rating), 0)::numeric(4,2) AS avg_r
           FROM profile_ratings pr
          WHERE pr.id_profile = pro.id_profile
            AND pr.rated_at >= $2::timestamptz
       ) rat ON TRUE

       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(uot.minutes_online), 0)::int AS mins
           FROM user_online_time uot
          WHERE uot.id_user = pro.id_user
            AND uot.date >= $2::date
       ) o ON TRUE

       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(pcr.seconds_watched), 0)::int AS seconds_watched
           FROM portfolio_content_retention pcr
          WHERE pcr.id_profile = pro.id_profile
            AND pcr.updated_at >= $2::timestamptz
       ) ret ON TRUE

       WHERE (pro.is_visible = TRUE OR pro.is_user_account = TRUE)
         AND pro.deleted_at IS NULL AND tu.ativo = TRUE
         -- Conta vinda de academia aguardando aceite não entra (mig 296).
         AND ${notPendingAcademyUserSql("tu")}
         AND pro.is_clan = FALSE
         AND pro.ranking_visible = TRUE
         -- Perfil-conta entra no ranking (paridade user≡perfil, 2026-07-19);
         -- perfil segue exigindo assinatura ativa (o JOIN antigo virou EXISTS).
         AND (
           pro.is_user_account = TRUE
           OR EXISTS (
             SELECT 1 FROM tb_profile_subscription psub
             WHERE psub.id_profile = pro.id_profile
               AND psub.status = 'active'
           )
         )

       ON CONFLICT (id_profile) DO UPDATE SET
         total_points    = EXCLUDED.total_points,
         visits_count    = EXCLUDED.visits_count,
         likes_count     = EXCLUDED.likes_count,
         ratings_count   = EXCLUDED.ratings_count,
         avg_rating      = EXCLUDED.avg_rating,
         online_minutes  = EXCLUDED.online_minutes,
         content_retention_seconds = EXCLUDED.content_retention_seconds,
         updated_at      = NOW()`,
      [maxOnline, seasonStart]
    );

    // Pass 2 — pontuação do clan = média simples dos total_points dos membros
    // (SUM(member.total_points) / COUNT(membros do clan)). Métricas auxiliares
    // (visits/likes/ratings_count/online_minutes) seguem somadas como info; a
    // avg_rating é média ponderada pelo número de avaliações de cada membro.
    await db.query(
      `INSERT INTO profile_ranking
         (id_profile, total_points, visits_count, likes_count, ratings_count, avg_rating, online_minutes, content_retention_seconds, updated_at)
       SELECT
         clan.id_profile,
         CASE
           WHEN COUNT(cm.id_member_profile) > 0
             THEN (COALESCE(SUM(mr.total_points), 0)::numeric / COUNT(cm.id_member_profile))
           ELSE 0
         END AS total_points,
         COALESCE(SUM(mr.visits_count), 0)::int   AS visits_count,
         COALESCE(SUM(mr.likes_count), 0)::int    AS likes_count,
         COALESCE(SUM(mr.ratings_count), 0)::int  AS ratings_count,
         CASE
           WHEN COALESCE(SUM(mr.ratings_count), 0) > 0
             THEN (SUM(mr.avg_rating * mr.ratings_count)::numeric / SUM(mr.ratings_count))::numeric(4,2)
           ELSE 0
         END AS avg_rating,
         COALESCE(SUM(mr.online_minutes), 0)::int AS online_minutes,
         COALESCE(SUM(mr.content_retention_seconds), 0)::int AS content_retention_seconds,
         NOW()
       FROM tb_profile clan
       LEFT JOIN tb_clan_member cm ON cm.id_clan_profile = clan.id_profile
       LEFT JOIN profile_ranking mr ON mr.id_profile = cm.id_member_profile
       WHERE clan.is_clan = TRUE
         AND clan.deleted_at IS NULL
         AND clan.is_visible = TRUE
       GROUP BY clan.id_profile
       ON CONFLICT (id_profile) DO UPDATE SET
         total_points    = EXCLUDED.total_points,
         visits_count    = EXCLUDED.visits_count,
         likes_count     = EXCLUDED.likes_count,
         ratings_count   = EXCLUDED.ratings_count,
         avg_rating      = EXCLUDED.avg_rating,
         online_minutes  = EXCLUDED.online_minutes,
         content_retention_seconds = EXCLUDED.content_retention_seconds,
         updated_at      = NOW()`
    );

    // Ranking geral
    await db.query(`
      UPDATE profile_ranking pr
         SET position_general = sub.pos
        FROM (
          SELECT id_profile, ROW_NUMBER() OVER (ORDER BY total_points DESC) AS pos
            FROM profile_ranking
        ) sub
       WHERE pr.id_profile = sub.id_profile
    `);

    // Ranking por máquina (clans têm id_machine direto; perfis comuns via category)
    await db.query(`
      UPDATE profile_ranking pr
         SET position_machine = sub.pos
        FROM (
          SELECT pro.id_profile,
                 ROW_NUMBER() OVER (
                   PARTITION BY COALESCE(ca.id_machine, pro.id_machine)
                   ORDER BY pr2.total_points DESC
                 ) AS pos
            FROM profile_ranking pr2
            JOIN tb_profile pro ON pro.id_profile = pr2.id_profile
            LEFT JOIN tb_category ca ON ca.id_category = pro.id_category
        ) sub
       WHERE pr.id_profile = sub.id_profile
    `);

    // Ranking por cidade
    await db.query(`
      UPDATE profile_ranking pr
         SET position_city = sub.pos
        FROM (
          SELECT pro.id_profile,
                 ROW_NUMBER() OVER (PARTITION BY pro.municipio ORDER BY pr2.total_points DESC) AS pos
            FROM profile_ranking pr2
            JOIN tb_profile pro ON pro.id_profile = pr2.id_profile
        ) sub
       WHERE pr.id_profile = sub.id_profile
    `);

    // Ranking por profissão (categoria)
    await db.query(`
      UPDATE profile_ranking pr
         SET position_profession = sub.pos
        FROM (
          SELECT pro.id_profile,
                 ROW_NUMBER() OVER (PARTITION BY pro.id_category ORDER BY pr2.total_points DESC) AS pos
            FROM profile_ranking pr2
            JOIN tb_profile pro ON pro.id_profile = pr2.id_profile
        ) sub
       WHERE pr.id_profile = sub.id_profile
    `);
  },

  // Recálculo automático: roda a cada 2 horas, sem recalcular em page load.
  async runScheduledRecalculate(db) {
    const cfg = await this.getConfig(db);
    if (!cfg || !cfg.is_enabled) return { skipped: true, reason: "disabled" };

    if (cfg.last_recalculated_at) {
      const r = await db.query(
        `SELECT (NOW() - $1::timestamptz) >= INTERVAL '2 hours' AS due`,
        [cfg.last_recalculated_at]
      );
      if (!r.rows[0]?.due) return { skipped: true, reason: "not-due" };
    }

    return await this.recalculate(db);
  },

  async attachXpSummaries(db, rows) {
    if (!Array.isArray(rows) || rows.length === 0) return rows;
    const summaries = await XpStorage.getXpSummaries(
      db,
      rows.map((row) => row.id_profile)
    );
    const updated = await db.query(
      `SELECT MAX(updated_at) AS last_recalculated_at
         FROM profile_ranking
        WHERE id_profile = ANY($1::uuid[])`,
      [rows.map((row) => row.id_profile).filter(Boolean)]
    );
    const lastRecalculatedAt = updated.rows[0]?.last_recalculated_at ?? null;
    return rows.map((row) => {
      const xp = summaries.get(String(row.id_profile)) || {
        xp_total: 0,
        xp_level: 0,
        level: 0,
        xp_current_level: 0,
        xp_next_level: 0,
        xp_missing: 0,
        xp_progress_percent: 0,
      };
      return {
        ...row,
        entity_type: row.is_clan ? "clan" : "profile",
        entity_id: row.id_profile,
        ranking_score: row.total_points,
        ranking_updated_at: row.updated_at ?? lastRecalculatedAt,
        last_recalculated_at: lastRecalculatedAt,
        rank_position:
          row.position_general ??
          row.position_machine ??
          row.position_city ??
          row.position_profession ??
          null,
        ...xp,
      };
    });
  },

  // ──────────────────────────────────────────────────────────────────────────
  // ENGAJAMENTO DO PERFIL (para o dono)
  // ──────────────────────────────────────────────────────────────────────────
  async getEngagement(db, { id_profile }) {
    // Sempre retorna 1 linha — com defaults zerados se o perfil ainda não
    // foi ranqueado. Inclui info da temporada e os pesos relevantes do
    // tempo online pro painel poder mostrar "Pontuação — Temporada N" e
    // calcular o XP por hora certo (em vez do hardcoded "2 pts/min").
    const r = await db.query(
      `SELECT
         COALESCE(pr.total_points, 0)              AS total_points,
         COALESCE(pr.visits_count, 0)              AS visits_count,
         COALESCE(pr.likes_count, 0)               AS likes_count,
         COALESCE(pr.ratings_count, 0)             AS ratings_count,
         COALESCE(pr.avg_rating, 0)                AS avg_rating,
         COALESCE(pr.online_minutes, 0)            AS online_minutes,
         COALESCE(pr.content_retention_seconds, 0) AS content_retention_seconds,
         pr.position_general,
         pr.position_machine,
         pr.position_city,
         pr.position_profession,
         pr.updated_at,
         rc.season_number,
         rc.season_started_at,
         rc.period_days,
         xs.online_minute_xp,
         xs.max_online_minutes
       FROM ranking_config rc
       CROSS JOIN xp_settings xs
       LEFT JOIN profile_ranking pr ON pr.id_profile = $1
       WHERE rc.id = 1 AND xs.id = 1`,
      [id_profile]
    );
    return r.rows[0] ?? null;
  },

  // ──────────────────────────────────────────────────────────────────────────
  // RANKINGS PÚBLICOS (home e admin)
  // ──────────────────────────────────────────────────────────────────────────
  // Posição pública de um perfil (pra botão "Ranking" no card).
  // Para clans, máquina vem direto de pro.id_machine, e profession/specialty
  // vêm da categoria do perfil OWNER (clan não tem categoria própria, mas
  // o dono determina a "profissão de referência" pra navegação no modal).
  async getPublicProfilePosition(db, { id_profile }) {
    const r = await db.query(
      `SELECT
         pr.position_general,
         pr.position_machine,
         pr.position_city,
         pr.position_profession,
         pr.total_points,
         pr.avg_rating,
         pr.ratings_count,
         pr.visits_count,
         pr.likes_count,
         pro.municipio,
         pro.estado,
         pro.is_clan,
         COALESCE(ca.id_machine, pro.id_machine) AS id_machine,
         COALESCE(mc.name, mp.name) AS machine_name,
         COALESCE(mc.slug, mp.slug) AS machine_slug,
         COALESCE(ca.id_category, oca.id_category) AS id_category,
         COALESCE(ca.profession_slug, oca.profession_slug) AS profession_slug,
         COALESCE(ca.desc_category, oca.desc_category) AS specialty
       FROM tb_profile pro
       LEFT JOIN profile_ranking pr ON pr.id_profile = pro.id_profile
       LEFT JOIN tb_category ca ON ca.id_category = pro.id_category
       LEFT JOIN tb_machine mc ON mc.id_machine = ca.id_machine
       LEFT JOIN tb_machine mp ON mp.id_machine = pro.id_machine
       -- Owner do clan (se for clan): pega categoria/profissão do perfil dono.
       LEFT JOIN tb_clan_member ocm
         ON pro.is_clan = TRUE AND ocm.id_clan_profile = pro.id_profile AND ocm.role = 'owner'
       LEFT JOIN tb_profile op ON op.id_profile = ocm.id_member_profile
       LEFT JOIN tb_category oca ON oca.id_category = op.id_category
       WHERE pro.id_profile = $1 AND pro.deleted_at IS NULL`,
      [id_profile]
    );
    return r.rows[0] ?? null;
  },

  /**
   * Top N por (municipio, estado). Considera só perfis vivos com ranking calc.
   */
  async getTopByCity(db, { municipio, estado, limit = 10 }) {
    // Inclui perfis cuja municipio/estado bate, e clans cujo qualquer membro
    // tem essa cidade. Position é computada on-the-fly (ranking por cidade
    // não pode ser pré-calculado para clans, que aparecem em N cidades).
    const r = await db.query(
      `WITH base AS (
         SELECT
           pro.id_profile,
           pro.display_name,
           pro.avatar_url,
           pro.municipio,
           pro.estado,
           u.username,
           pro.sub_profile_slug,
           ca.desc_category AS specialty,
           ca.profession_slug,
           m.slug AS machine_slug,
           m.name AS machine_name,
           pr.total_points,
           pr.avg_rating,
           pr.ratings_count,
           pr.visits_count,
           pr.likes_count,
           FALSE AS is_clan,
           ${verifiedUserSql("u.id_user")} AS is_verified,
           NULL::int AS members_count
         FROM profile_ranking pr
         JOIN tb_profile pro ON pro.id_profile = pr.id_profile
         JOIN tb_user u ON u.id_user = pro.id_user
         JOIN tb_category ca ON ca.id_category = pro.id_category
         LEFT JOIN tb_machine m ON m.id_machine = ca.id_machine
         WHERE pro.deleted_at IS NULL
           AND pro.is_clan = FALSE
           -- Escopo taxonômico: perfil-conta só entra depois de DECLARAR
           -- enxame/profissão no onboarding (mig 200).
           AND (pro.is_user_account = FALSE OR pro.taxonomy_declared_at IS NOT NULL)
           AND pro.ranking_visible = TRUE
           AND u.is_minor = FALSE
           AND lower(pro.municipio) = lower($1)
           AND lower(pro.estado) = lower($2)
         UNION ALL
         SELECT
           clan.id_profile,
           clan.display_name,
           clan.avatar_url,
           clan.municipio,
           clan.estado,
           ou.username,
           NULL AS sub_profile_slug,
           NULL AS specialty,
           NULL AS profession_slug,
           mc.slug AS machine_slug,
           mc.name AS machine_name,
           pr.total_points,
           pr.avg_rating,
           pr.ratings_count,
           pr.visits_count,
           pr.likes_count,
           TRUE AS is_clan,
           FALSE AS is_verified,
           (SELECT COUNT(*)::int FROM tb_clan_member cm2 WHERE cm2.id_clan_profile = clan.id_profile) AS members_count
         FROM profile_ranking pr
         JOIN tb_profile clan ON clan.id_profile = pr.id_profile
         LEFT JOIN tb_machine mc ON mc.id_machine = clan.id_machine
         JOIN tb_clan_member ocm
           ON ocm.id_clan_profile = clan.id_profile AND ocm.role = 'owner'
         JOIN tb_profile op ON op.id_profile = ocm.id_member_profile
         JOIN tb_user ou ON ou.id_user = op.id_user
         WHERE clan.is_clan = TRUE
           AND clan.deleted_at IS NULL
           AND clan.is_visible = TRUE
           AND ou.is_minor = FALSE
           AND (
             (lower(clan.municipio) = lower($1) AND lower(clan.estado) = lower($2))
             OR EXISTS (
               SELECT 1 FROM tb_clan_member cmf
               JOIN tb_profile mpf ON mpf.id_profile = cmf.id_member_profile
               WHERE cmf.id_clan_profile = clan.id_profile
                 AND lower(mpf.municipio) = lower($1)
                 AND lower(mpf.estado)    = lower($2)
             )
           )
       )
       SELECT *,
              ROW_NUMBER() OVER (ORDER BY total_points DESC NULLS LAST, display_name) AS position_city
         FROM base
        ORDER BY position_city
        LIMIT $3`,
      [municipio, estado, limit]
    );
    return this.attachXpSummaries(db, r.rows);
  },

  async getTopByRegion(db, { id_region, limit = 10 }) {
    // Espelha getTopByCity, mas filtra por REGIÃO agregada (tb_profile.id_region,
    // mig 121). Perfis: id_region casa. Clans: id_region do clan casa OU qualquer
    // membro tem id_region nessa região. Position computada on-the-fly.
    const r = await db.query(
      `WITH base AS (
         SELECT
           pro.id_profile,
           pro.display_name,
           pro.avatar_url,
           pro.municipio,
           pro.estado,
           u.username,
           pro.sub_profile_slug,
           ca.desc_category AS specialty,
           ca.profession_slug,
           m.slug AS machine_slug,
           m.name AS machine_name,
           pr.total_points,
           pr.avg_rating,
           pr.ratings_count,
           pr.visits_count,
           pr.likes_count,
           FALSE AS is_clan,
           ${verifiedUserSql("u.id_user")} AS is_verified,
           NULL::int AS members_count
         FROM profile_ranking pr
         JOIN tb_profile pro ON pro.id_profile = pr.id_profile
         JOIN tb_user u ON u.id_user = pro.id_user
         JOIN tb_category ca ON ca.id_category = pro.id_category
         LEFT JOIN tb_machine m ON m.id_machine = ca.id_machine
         WHERE pro.deleted_at IS NULL
           AND pro.is_clan = FALSE
           -- Escopo taxonômico: perfil-conta só entra depois de DECLARAR
           -- enxame/profissão no onboarding (mig 200).
           AND (pro.is_user_account = FALSE OR pro.taxonomy_declared_at IS NOT NULL)
           AND pro.ranking_visible = TRUE
           AND u.is_minor = FALSE
           AND pro.id_region = $1
         UNION ALL
         SELECT
           clan.id_profile,
           clan.display_name,
           clan.avatar_url,
           clan.municipio,
           clan.estado,
           ou.username,
           NULL AS sub_profile_slug,
           NULL AS specialty,
           NULL AS profession_slug,
           mc.slug AS machine_slug,
           mc.name AS machine_name,
           pr.total_points,
           pr.avg_rating,
           pr.ratings_count,
           pr.visits_count,
           pr.likes_count,
           TRUE AS is_clan,
           FALSE AS is_verified,
           (SELECT COUNT(*)::int FROM tb_clan_member cm2 WHERE cm2.id_clan_profile = clan.id_profile) AS members_count
         FROM profile_ranking pr
         JOIN tb_profile clan ON clan.id_profile = pr.id_profile
         LEFT JOIN tb_machine mc ON mc.id_machine = clan.id_machine
         JOIN tb_clan_member ocm
           ON ocm.id_clan_profile = clan.id_profile AND ocm.role = 'owner'
         JOIN tb_profile op ON op.id_profile = ocm.id_member_profile
         JOIN tb_user ou ON ou.id_user = op.id_user
         WHERE clan.is_clan = TRUE
           AND clan.deleted_at IS NULL
           AND clan.is_visible = TRUE
           AND ou.is_minor = FALSE
           AND (
             clan.id_region = $1
             OR EXISTS (
               SELECT 1 FROM tb_clan_member cmf
               JOIN tb_profile mpf ON mpf.id_profile = cmf.id_member_profile
               WHERE cmf.id_clan_profile = clan.id_profile
                 AND mpf.id_region = $1
             )
           )
       )
       SELECT *,
              ROW_NUMBER() OVER (ORDER BY total_points DESC NULLS LAST, display_name) AS position_region
         FROM base
        ORDER BY position_region
        LIMIT $2`,
      [id_region, limit]
    );
    return this.attachXpSummaries(db, r.rows);
  },

  /**
   * Top N por profession_slug (categoria/profissão).
   */
  async getTopByProfession(db, { profession_slug, limit = 10 }) {
    const r = await db.query(
      `WITH base AS (
         SELECT
           pro.id_profile,
           pro.display_name,
           pro.avatar_url,
           pro.municipio,
           pro.estado,
           u.username,
           pro.sub_profile_slug,
           ca.desc_category AS specialty,
           ca.profession_slug,
           m.slug AS machine_slug,
           m.name AS machine_name,
           pr.total_points,
           pr.avg_rating,
           pr.ratings_count,
           pr.visits_count,
           pr.likes_count,
           FALSE AS is_clan,
           ${verifiedUserSql("u.id_user")} AS is_verified,
           NULL::int AS members_count
         FROM profile_ranking pr
         JOIN tb_profile pro ON pro.id_profile = pr.id_profile
         JOIN tb_user u ON u.id_user = pro.id_user
         JOIN tb_category ca ON ca.id_category = pro.id_category
         LEFT JOIN tb_machine m ON m.id_machine = ca.id_machine
         WHERE pro.deleted_at IS NULL
           AND pro.is_clan = FALSE
           -- Escopo taxonômico: perfil-conta só entra depois de DECLARAR
           -- enxame/profissão no onboarding (mig 200).
           AND (pro.is_user_account = FALSE OR pro.taxonomy_declared_at IS NOT NULL)
           AND pro.ranking_visible = TRUE
           AND u.is_minor = FALSE
           AND lower(ca.profession_slug) = lower($1)
         UNION ALL
         SELECT
           clan.id_profile,
           clan.display_name,
           clan.avatar_url,
           clan.municipio,
           clan.estado,
           ou.username,
           NULL AS sub_profile_slug,
           NULL AS specialty,
           $1::text AS profession_slug,
           mc.slug AS machine_slug,
           mc.name AS machine_name,
           pr.total_points,
           pr.avg_rating,
           pr.ratings_count,
           pr.visits_count,
           pr.likes_count,
           TRUE AS is_clan,
           FALSE AS is_verified,
           (SELECT COUNT(*)::int FROM tb_clan_member cm2 WHERE cm2.id_clan_profile = clan.id_profile) AS members_count
         FROM profile_ranking pr
         JOIN tb_profile clan ON clan.id_profile = pr.id_profile
         LEFT JOIN tb_machine mc ON mc.id_machine = clan.id_machine
         JOIN tb_clan_member ocm
           ON ocm.id_clan_profile = clan.id_profile AND ocm.role = 'owner'
         JOIN tb_profile op ON op.id_profile = ocm.id_member_profile
         JOIN tb_user ou ON ou.id_user = op.id_user
         WHERE clan.is_clan = TRUE
           AND clan.deleted_at IS NULL
           AND clan.is_visible = TRUE
           AND ou.is_minor = FALSE
           AND EXISTS (
             SELECT 1 FROM tb_clan_member cmf
             JOIN tb_profile mpf ON mpf.id_profile = cmf.id_member_profile
             JOIN tb_category caf ON caf.id_category = mpf.id_category
             WHERE cmf.id_clan_profile = clan.id_profile
               AND lower(caf.profession_slug) = lower($1)
           )
           -- (Clan não tem profession própria — só via membros.)
       )
       SELECT *,
              ROW_NUMBER() OVER (ORDER BY total_points DESC NULLS LAST, display_name) AS position_profession
         FROM base
        ORDER BY position_profession
        LIMIT $2`,
      [profession_slug, limit]
    );
    return this.attachXpSummaries(db, r.rows);
  },

  async getTopByMachine(db, { id_machine, machine_slug, limit = 5 }) {
    const r = await db.query(
      `WITH base AS (
         SELECT
           pro.id_profile,
           pro.display_name,
           pro.avatar_url,
           pro.municipio,
           pro.estado,
           u.username,
           pro.sub_profile_slug,
           ca.desc_category AS specialty,
           ca.profession_slug,
           m.slug AS machine_slug,
           m.name AS machine_name,
           pr.total_points,
           pr.avg_rating,
           pr.ratings_count,
           pr.visits_count,
           pr.likes_count,
           FALSE AS is_clan,
           ${verifiedUserSql("u.id_user")} AS is_verified,
           NULL::int AS members_count
         FROM profile_ranking pr
         JOIN tb_profile pro ON pro.id_profile = pr.id_profile
         JOIN tb_user u ON u.id_user = pro.id_user
         JOIN tb_category ca ON ca.id_category = pro.id_category
         JOIN tb_machine m ON m.id_machine = ca.id_machine
         WHERE pro.deleted_at IS NULL
           AND pro.is_clan = FALSE
           -- Escopo taxonômico: perfil-conta só entra depois de DECLARAR
           -- enxame/profissão no onboarding (mig 200).
           AND (pro.is_user_account = FALSE OR pro.taxonomy_declared_at IS NOT NULL)
           AND pro.ranking_visible = TRUE
           AND u.is_minor = FALSE
           AND ($1::int IS NULL OR ca.id_machine = $1)
           AND ($3::text IS NULL OR m.slug = $3)
         UNION ALL
         SELECT
           clan.id_profile,
           clan.display_name,
           clan.avatar_url,
           clan.municipio,
           clan.estado,
           ou.username,
           NULL AS sub_profile_slug,
           NULL AS specialty,
           NULL AS profession_slug,
           mc.slug AS machine_slug,
           mc.name AS machine_name,
           pr.total_points,
           pr.avg_rating,
           pr.ratings_count,
           pr.visits_count,
           pr.likes_count,
           TRUE AS is_clan,
           FALSE AS is_verified,
           (SELECT COUNT(*)::int FROM tb_clan_member cm2 WHERE cm2.id_clan_profile = clan.id_profile) AS members_count
         FROM profile_ranking pr
         JOIN tb_profile clan ON clan.id_profile = pr.id_profile
         LEFT JOIN tb_machine mc ON mc.id_machine = clan.id_machine
         JOIN tb_clan_member ocm
           ON ocm.id_clan_profile = clan.id_profile AND ocm.role = 'owner'
         JOIN tb_profile op ON op.id_profile = ocm.id_member_profile
         JOIN tb_user ou ON ou.id_user = op.id_user
         WHERE clan.is_clan = TRUE
           AND clan.deleted_at IS NULL
           AND clan.is_visible = TRUE
           AND ou.is_minor = FALSE
           AND (
             -- Clan bate pela própria máquina OU pela máquina de qualquer membro.
             (
               ($1::int  IS NULL OR clan.id_machine = $1)
               AND ($3::text IS NULL OR mc.slug = $3)
             )
             OR EXISTS (
               SELECT 1 FROM tb_clan_member cmf
               JOIN tb_profile mpf ON mpf.id_profile = cmf.id_member_profile
               JOIN tb_category caf ON caf.id_category = mpf.id_category
               JOIN tb_machine  mf  ON mf.id_machine  = caf.id_machine
               WHERE cmf.id_clan_profile = clan.id_profile
                 AND ($1::int  IS NULL OR caf.id_machine = $1)
                 AND ($3::text IS NULL OR mf.slug = $3)
             )
           )
       )
       SELECT *,
              ROW_NUMBER() OVER (ORDER BY total_points DESC NULLS LAST, display_name) AS position_machine
         FROM base
        ORDER BY position_machine
        LIMIT $2`,
      [id_machine ? parseInt(id_machine, 10) : null, limit, machine_slug || null]
    );
    return this.attachXpSummaries(db, r.rows);
  },

  async getTopGeneral(db, { limit = 10 }) {
    const r = await db.query(
      `SELECT
         pro.id_profile,
         pro.display_name,
         pro.avatar_url,
         pro.municipio,
         pro.estado,
         u.username,
         pro.sub_profile_slug,
         pro.is_user_account,
         -- Perfil-conta tem categoria "fantasma" (AuthStorage) até declarar a
         -- própria no onboarding (mig 200) — não expor a fantasma.
         CASE WHEN pro.is_user_account AND pro.taxonomy_declared_at IS NULL THEN NULL ELSE ca.desc_category END  AS specialty,
         CASE WHEN pro.is_user_account AND pro.taxonomy_declared_at IS NULL THEN NULL ELSE ca.profession_slug END AS profession_slug,
         CASE WHEN pro.is_user_account AND pro.taxonomy_declared_at IS NULL THEN NULL ELSE m.name END AS machine_name,
         CASE WHEN pro.is_user_account AND pro.taxonomy_declared_at IS NULL THEN NULL ELSE m.slug END AS machine_slug,
         pr.total_points,
         pr.avg_rating,
         pr.ratings_count,
         pr.visits_count,
         pr.likes_count,
         pro.is_clan,
         -- Selo verificado (mig 268) é da PESSOA; clan não carrega.
         (NOT pro.is_clan AND ${verifiedUserSql("u.id_user")}) AS is_verified,
         (SELECT COUNT(*)::int FROM tb_clan_member cm WHERE cm.id_clan_profile = pro.id_profile) AS members_count,
         pr.position_general
       FROM profile_ranking pr
       JOIN tb_profile pro ON pro.id_profile = pr.id_profile
       JOIN tb_user u ON u.id_user = pro.id_user
       LEFT JOIN tb_category ca ON ca.id_category = pro.id_category
       LEFT JOIN tb_machine m ON m.id_machine = COALESCE(ca.id_machine, pro.id_machine)
       WHERE pro.deleted_at IS NULL
         AND u.is_minor = FALSE
         AND ${notPendingAcademyUserSql("u")}
         AND (
           pro.is_clan = FALSE
           OR NOT EXISTS (
             SELECT 1 FROM tb_clan_member ocm2
             JOIN tb_profile op2 ON op2.id_profile = ocm2.id_member_profile
             JOIN tb_user ou2 ON ou2.id_user = op2.id_user
             WHERE ocm2.id_clan_profile = pro.id_profile
               AND ocm2.role = 'owner'
               AND ou2.is_minor = TRUE
           )
         )
       ORDER BY pr.position_general ASC NULLS LAST
       LIMIT $1`,
      [limit]
    );
    return this.attachXpSummaries(db, r.rows);
  },

  /**
   * Top clans (filtra is_clan = TRUE; usa pro.id_machine direto). Equivalente
   * ao getTopByMachine mas só clans.
   */
  async getTopClansByMachine(db, { id_machine, machine_slug, limit = 10 }) {
    const r = await db.query(
      `SELECT
         pro.id_profile,
         pro.display_name,
         pro.avatar_url,
         pro.municipio,
         pro.estado,
         m.name AS machine_name,
         m.slug AS machine_slug,
         pr.total_points,
         pr.avg_rating,
         pr.visits_count,
         pr.likes_count,
         pr.position_machine,
         (SELECT COUNT(*)::int FROM tb_clan_member cm WHERE cm.id_clan_profile = pro.id_profile) AS members_count
       FROM profile_ranking pr
       JOIN tb_profile pro ON pro.id_profile = pr.id_profile
       LEFT JOIN tb_machine m ON m.id_machine = pro.id_machine
       WHERE pro.is_clan = TRUE
         AND pro.deleted_at IS NULL
         AND pro.is_visible = TRUE
         AND NOT EXISTS (
           SELECT 1 FROM tb_clan_member ocm3
           JOIN tb_profile op3 ON op3.id_profile = ocm3.id_member_profile
           JOIN tb_user ou3 ON ou3.id_user = op3.id_user
           WHERE ocm3.id_clan_profile = pro.id_profile
             AND ocm3.role = 'owner'
             AND ou3.is_minor = TRUE
         )
         AND ($1::int  IS NULL OR pro.id_machine = $1)
         AND ($3::text IS NULL OR m.slug = $3)
       ORDER BY pr.position_machine ASC NULLS LAST, pr.total_points DESC
       LIMIT $2`,
      [id_machine ? parseInt(id_machine, 10) : null, limit, machine_slug || null]
    );
    return this.attachXpSummaries(db, r.rows);
  },

  async getTopClansGeneral(db, { limit = 20, municipio } = {}) {
    const r = await db.query(
      `SELECT
         pro.id_profile,
         pro.display_name,
         pro.avatar_url,
         pro.municipio,
         pro.estado,
         m.name AS machine_name,
         m.slug AS machine_slug,
         pr.total_points,
         pr.avg_rating,
         pr.visits_count,
         pr.likes_count,
         pr.position_general,
         (SELECT COUNT(*)::int FROM tb_clan_member cm WHERE cm.id_clan_profile = pro.id_profile) AS members_count
       FROM profile_ranking pr
       JOIN tb_profile pro ON pro.id_profile = pr.id_profile
       LEFT JOIN tb_machine m ON m.id_machine = pro.id_machine
       WHERE pro.is_clan = TRUE
         AND pro.deleted_at IS NULL
         AND pro.is_visible = TRUE
         AND NOT EXISTS (
           SELECT 1 FROM tb_clan_member ocm3
           JOIN tb_profile op3 ON op3.id_profile = ocm3.id_member_profile
           JOIN tb_user ou3 ON ou3.id_user = op3.id_user
           WHERE ocm3.id_clan_profile = pro.id_profile
             AND ocm3.role = 'owner'
             AND ou3.is_minor = TRUE
         )
         AND ($2::text IS NULL OR pro.municipio ILIKE $2)
       ORDER BY pr.total_points DESC NULLS LAST
       LIMIT $1`,
      [limit, municipio ? `%${municipio}%` : null]
    );
    return this.attachXpSummaries(db, r.rows);
  },

  async getAdminRankings(db, { machine_slug, municipio, id_category, limit = 50, offset = 0 }) {
    const r = await db.query(
      `SELECT
         pro.id_profile,
         pro.display_name,
         pro.avatar_url,
         pro.municipio,
         pro.estado,
         ca.desc_category AS specialty,
         m.name AS machine_name,
         m.slug AS machine_slug,
         pro.is_clan,
         (SELECT COUNT(*)::int FROM tb_clan_member cm WHERE cm.id_clan_profile = pro.id_profile) AS members_count,
         pr.total_points,
         pr.visits_count,
         pr.likes_count,
         pr.ratings_count,
         pr.avg_rating,
         pr.online_minutes,
         pr.content_retention_seconds,
         pr.position_general,
         pr.position_machine,
         pr.position_city,
         pr.position_profession,
         pr.updated_at
       FROM profile_ranking pr
       JOIN tb_profile pro ON pro.id_profile = pr.id_profile
       JOIN tb_user u ON u.id_user = pro.id_user
       LEFT JOIN tb_category ca ON ca.id_category = pro.id_category
       LEFT JOIN tb_machine m ON m.id_machine = COALESCE(ca.id_machine, pro.id_machine)
       WHERE ($1::text IS NULL OR m.slug = $1)
         AND ($2::text IS NULL OR pro.municipio ILIKE $2)
         AND ($3::int  IS NULL OR ca.id_category = $3)
       ORDER BY pr.position_general ASC NULLS LAST
       LIMIT $4 OFFSET $5`,
      [machine_slug || null, municipio || null, id_category ? parseInt(id_category) : null, limit, offset]
    );
    return this.attachXpSummaries(db, r.rows);
  },

  // ──────────────────────────────────────────────────────────────────────────
  // HALL DA FAMA — temporadas encerradas
  // ──────────────────────────────────────────────────────────────────────────
  async listSeasons(db) {
    const r = await db.query(
      `SELECT season_number,
              MIN(season_started_at) AS season_started_at,
              MAX(season_ended_at)   AS season_ended_at,
              COUNT(*)::int          AS entries,
              MAX(total_points)      AS top_points
         FROM ranking_season_archive
        GROUP BY season_number
        ORDER BY season_number DESC`
    );
    return r.rows;
  },

  async getSeasonArchive(db, { season_number, limit = 100 }) {
    const r = await db.query(
      `SELECT season_number, id_profile, display_name, avatar_url, username, is_clan,
              total_points, position_general, position_machine, position_city,
              position_profession, season_started_at, season_ended_at
         FROM ranking_season_archive
        WHERE season_number = $1
        ORDER BY position_general ASC NULLS LAST, total_points DESC
        LIMIT $2`,
      [season_number, Math.min(limit, 200)]
    );
    return r.rows;
  },
};
