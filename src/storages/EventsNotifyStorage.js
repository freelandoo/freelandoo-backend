// Eventos E8 (mig 769) — SQL de recomendação e avisos. Regras puras em
// utils/eventRecommend.js; o serviço decide; aqui só SQL.

const ADULT_SQL = (t) =>
  `(COALESCE(${t}.is_minor, FALSE) = FALSE AND (${t}.data_nascimento IS NULL OR ${t}.data_nascimento <= (CURRENT_DATE - INTERVAL '18 years')))`;

const NO_BLOCK = (a, b) => `NOT EXISTS (
  SELECT 1 FROM public.tb_user_block ub
   WHERE (ub.blocker_user_id = ${a} AND ub.blocked_user_id = ${b})
      OR (ub.blocker_user_id = ${b} AND ub.blocked_user_id = ${a}))`;

// Amigos = seguem-se nos dois sentidos (régua da vitrine, E5), adultos, conta
// ativa e sem bloqueio. Só entra em CONTAGEM agregada, nunca em nome.
const FRIENDS_CTE = (u) => `
  fol AS (
    SELECT DISTINCT pf.id_user AS a, pt.id_user AS b
      FROM public.entity_follows f
      JOIN public.tb_profile pf ON pf.id_profile = f.follower_id
      JOIN public.tb_profile pt ON pt.id_profile = f.target_id
     WHERE f.deleted_at IS NULL AND f.follower_type = 'profile' AND f.target_type = 'profile'
       AND (pf.id_user = ${u} OR pt.id_user = ${u}) AND pf.id_user <> pt.id_user),
  friends AS (
    SELECT fu.id_user FROM (
      SELECT b AS id_user FROM fol WHERE a = ${u}
      INTERSECT
      SELECT a FROM fol WHERE b = ${u}) x
      JOIN public.tb_user fu ON fu.id_user = x.id_user
     WHERE ${ADULT_SQL("fu")} AND fu.ativo AND fu.blocked_at IS NULL AND ${NO_BLOCK(u, "fu.id_user")})`;

const CARD_COLS = `
  e.id_event, COALESCE(e.override_title, e.title) AS title, COALESCE(e.override_category, e.category) AS category,
  COALESCE(e.override_image_url, e.image_url) AS image_url, e.is_free, e.price_text, e.cod_municipio,
  e.sponsored, e.sponsor_label, m.nome AS municipio, m.uf, v.name AS venue_name`;

const EventsNotifyStorage = {
  async prefs(db, id_user) {
    const r = await db.query(`SELECT * FROM public.tb_user_event_notify_pref WHERE id_user = $1`, [id_user]);
    return r.rows[0] || null;
  },

  /** Grava a preferência INTEIRA já decidida pelo serviço. */
  async savePrefs(db, id_user, p) {
    const r = await db.query(
      `INSERT INTO public.tb_user_event_notify_pref
              (id_user, personalize, notify_changes, notify_reminders, notify_friends_going, notify_recommended, daily_cap)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id_user) DO UPDATE SET
              personalize = EXCLUDED.personalize, notify_changes = EXCLUDED.notify_changes,
              notify_reminders = EXCLUDED.notify_reminders, notify_friends_going = EXCLUDED.notify_friends_going,
              notify_recommended = EXCLUDED.notify_recommended, daily_cap = EXCLUDED.daily_cap, updated_at = NOW()
       RETURNING *`,
      [id_user, p.personalize, p.notify_changes, p.notify_reminders, p.notify_friends_going, p.notify_recommended, p.daily_cap]
    );
    return r.rows[0];
  },

  /** Categorias dos eventos que a pessoa marcou no último ano (as 3 mais frequentes). */
  async historyCategories(db, id_user) {
    const r = await db.query(
      `SELECT COALESCE(e.override_category, e.category) AS category, COUNT(*)::int AS n
         FROM public.tb_event_interaction i
         JOIN public.tb_event e ON e.id_event = i.id_event
        WHERE i.id_user = $1 AND (i.interest OR i.going OR i.attended OR i.saved)
          AND i.updated_at > NOW() - INTERVAL '365 days'
        GROUP BY 1 ORDER BY n DESC, 1 LIMIT 3`,
      [id_user]
    );
    return r.rows.map((x) => x.category);
  },

  /**
   * Candidatos: no ar, agendados, sem duplicado, com sessão na janela, nas
   * cidades do raio. Com `id_user`: tira o que a pessoa já marcou e conta os
   * amigos que disseram "vou" ou "tenho interesse" (agregado).
   */
  async candidates(db, { cods, from, to, id_user = null, limit = 200 }) {
    const withUser = !!id_user;
    const params = [cods, from, to, limit];
    if (withUser) params.push(id_user);
    const r = await db.query(
      `WITH ${withUser ? FRIENDS_CTE("$5::uuid") : "friends AS (SELECT NULL::uuid AS id_user WHERE FALSE)"}
       SELECT ${CARD_COLS}, e.title_norm, nx.next_at,
              (SELECT COUNT(*)::int FROM public.tb_event_interaction ii
                WHERE ii.id_event = e.id_event AND ii.interest) AS interested,
              (SELECT COUNT(*)::int FROM public.tb_event_interaction fi JOIN friends fr ON fr.id_user = fi.id_user
                WHERE fi.id_event = e.id_event AND (fi.going OR fi.interest)) AS friends
         FROM public.tb_event e
         JOIN LATERAL (
           SELECT MIN(o.starts_at) AS next_at FROM public.tb_event_occurrence o
            WHERE o.id_event = e.id_event AND o.starts_at >= $2 AND o.starts_at < $3
         ) nx ON nx.next_at IS NOT NULL
         LEFT JOIN public.tb_ibge_municipio m ON m.cod_municipio = e.cod_municipio
         LEFT JOIN public.tb_event_venue v ON v.id_venue = e.id_venue
        WHERE e.cod_municipio = ANY($1::int[]) AND e.moderation = 'approved' AND e.duplicate_of IS NULL
          AND e.status = 'scheduled'
          ${withUser ? `AND NOT EXISTS (SELECT 1 FROM public.tb_event_interaction mi
                         WHERE mi.id_event = e.id_event AND mi.id_user = $5::uuid)` : ""}
        ORDER BY nx.next_at, e.id_event
        LIMIT $4`,
      params
    );
    return r.rows;
  },

  /** Quem salvou/vai/tem interesse e não desligou o aviso de alteração. */
  async changeRecipients(db, id_event, exceptUser = null, limit = 5000) {
    const r = await db.query(
      `SELECT i.id_user
         FROM public.tb_event_interaction i
         JOIN public.tb_user u ON u.id_user = i.id_user AND u.ativo AND u.blocked_at IS NULL
         LEFT JOIN public.tb_user_event_notify_pref p ON p.id_user = i.id_user
        WHERE i.id_event = $1 AND (i.saved OR i.going OR i.interest)
          AND COALESCE(p.notify_changes, TRUE)
          AND ($2::uuid IS NULL OR i.id_user <> $2::uuid)
        LIMIT $3`,
      [id_event, exceptUser, limit]
    );
    return r.rows.map((x) => x.id_user);
  },

  /** Marca como avisado; false = já tinha sido (não repete). */
  async logSent(db, id_user, id_event, kind, countsCap) {
    const r = await db.query(
      `INSERT INTO public.tb_event_notify_log (id_user, id_event, kind, counts_cap)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING 1`,
      [id_user, id_event, kind, !!countsCap]
    );
    return r.rowCount > 0;
  },

  async unlog(db, id_user, id_event, kind) {
    await db.query(`DELETE FROM public.tb_event_notify_log WHERE id_user = $1 AND id_event = $2 AND kind = $3`,
      [id_user, id_event, kind]);
  },

  /** Avisos que contam no teto desde `since` (meia-noite de Brasília). */
  async sentSince(db, id_user, since) {
    const r = await db.query(
      `SELECT COUNT(*)::int AS n FROM public.tb_event_notify_log
        WHERE id_user = $1 AND counts_cap AND created_at >= $2`,
      [id_user, since]
    );
    return r.rows[0].n;
  },

  async lastSentOfKind(db, id_user, kind) {
    const r = await db.query(
      `SELECT MAX(created_at) AS at FROM public.tb_event_notify_log WHERE id_user = $1 AND kind = $2`,
      [id_user, kind]
    );
    return r.rows[0].at;
  },

  /** Quem ligou algum aviso opcional (o varredor anda em lotes, por id). */
  async optInUsers(db, afterId, limit = 200) {
    const r = await db.query(
      `SELECT p.* FROM public.tb_user_event_notify_pref p
         JOIN public.tb_user u ON u.id_user = p.id_user AND u.ativo AND u.blocked_at IS NULL
        WHERE (p.notify_reminders OR p.notify_friends_going OR p.notify_recommended)
          AND ($1::uuid IS NULL OR p.id_user > $1::uuid)
        ORDER BY p.id_user LIMIT $2`,
      [afterId, limit]
    );
    return r.rows;
  },

  /** Eventos salvos/"vou" com sessão no intervalo (lembrete da véspera). */
  async reminderEvents(db, id_user, from, to) {
    const r = await db.query(
      `SELECT e.id_event, COALESCE(e.override_title, e.title) AS title, MIN(o.starts_at) AS starts_at
         FROM public.tb_event_interaction i
         JOIN public.tb_event e ON e.id_event = i.id_event
         JOIN public.tb_event_occurrence o ON o.id_event = e.id_event AND o.starts_at >= $2 AND o.starts_at < $3
        WHERE i.id_user = $1 AND (i.saved OR i.going)
          AND e.moderation = 'approved' AND e.duplicate_of IS NULL AND e.status = 'scheduled'
        GROUP BY e.id_event ORDER BY starts_at LIMIT 10`,
      [id_user, from, to]
    );
    return r.rows;
  },
};

module.exports = EventsNotifyStorage;
