// src/storages/PoliticsSimStorage.js
// Simulador de Governo (mig 751): temporada e sessão do jogador. Só SQL.

const SESSION_COLS = `id, season_id, id_user, level, cod_municipio, seed, model_version,
  snapshot, state, decisions, month, score::float8 AS score, gross::float8 AS gross, audit_hash, created_at, updated_at`;

module.exports = {
  /** Cria a temporada na primeira vez que alguém toca nela (idempotente). */
  async ensureSeason(db, season, modelVersion) {
    await db.query(
      `INSERT INTO public.tb_pol_sim_season (id, starts_at, ends_at, model_version)
       VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
      [season.id, season.startsAt, season.endsAt, modelVersion]
    );
    const r = await db.query(
      `SELECT id, starts_at, ends_at, model_version FROM public.tb_pol_sim_season WHERE id = $1`,
      [season.id]
    );
    return r.rows[0];
  },

  /** Inscrição idempotente: a 2ª chamada devolve a sessão que já existe. */
  async insertSession(db, s) {
    await db.query(
      `INSERT INTO public.tb_pol_sim_session
         (season_id, id_user, level, cod_municipio, seed, model_version, snapshot, state, decisions, month)
       VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (season_id, id_user) DO NOTHING`,
      [s.seasonId, s.idUser, s.cod, s.seed, s.modelVersion, s.snapshot, s.state, s.decisions, s.month]
    );
    return this.getSession(db, s.seasonId, s.idUser);
  },

  async getSession(db, seasonId, idUser, { forUpdate = false } = {}) {
    const r = await db.query(
      `SELECT ${SESSION_COLS} FROM public.tb_pol_sim_session
        WHERE season_id = $1 AND id_user = $2 ${forUpdate ? "FOR UPDATE" : ""}`,
      [seasonId, idUser]
    );
    return r.rows[0] || null;
  },

  async saveProgress(db, id, { state, decisions, month, score, gross = null, auditHash }) {
    await db.query(
      `UPDATE public.tb_pol_sim_session
          SET state = $2, decisions = $3, month = $4, score = $5, gross = COALESCE($7, gross), audit_hash = $6, updated_at = NOW()
        WHERE id = $1`,
      [id, state, decisions, month, score, auditHash, gross]
    );
  },

  /**
   * Ranking da temporada (fatia A2). A nota já é a evolução vs. o retrato da
   * própria partida (normalizada pela condição inicial). Desempate fixo e
   * público: nota → gross (nota antes das penalidades) → audit_hash menor → id.
   * Só dado público: nome/avatar do perfil-conta e a cidade.
   */
  async ranking(db, { seasonId, uf = null, cod = null, limit = 50, offset = 0 }) {
    const r = await db.query(
      `SELECT s.id, s.month, s.score::float8 AS score, s.gross::float8 AS gross, s.audit_hash, s.model_version,
              m.cod_municipio, m.nome, m.uf, u.username, ap.display_name, ap.avatar_url
         FROM public.tb_pol_sim_session s
         JOIN public.tb_ibge_municipio m ON m.cod_municipio = s.cod_municipio
         JOIN public.tb_user u ON u.id_user = s.id_user
         LEFT JOIN LATERAL (
           SELECT p.display_name, p.avatar_url FROM public.tb_profile p
            WHERE p.id_user = s.id_user AND p.is_user_account = TRUE AND p.deleted_at IS NULL
            LIMIT 1
         ) ap ON TRUE
        WHERE s.season_id = $1 AND s.score IS NOT NULL
          AND ($2::text IS NULL OR m.uf = $2::text)
          AND ($3::int IS NULL OR s.cod_municipio = $3::int)
        ORDER BY s.score DESC, s.gross DESC NULLS LAST, s.audit_hash ASC, s.id ASC
        LIMIT $4 OFFSET $5`,
      [seasonId, uf, cod, limit + 1, offset]
    );
    return r.rows;
  },

  /** Posição de uma sessão nos 3 recortes (mesma ordem do ranking) e o total de cada um. */
  async positions(db, { seasonId, sessionId }) {
    const r = await db.query(
      `WITH b AS (
         SELECT s.id, s.cod_municipio, m.uf, s.score, s.gross, s.audit_hash
           FROM public.tb_pol_sim_session s
           JOIN public.tb_ibge_municipio m ON m.cod_municipio = s.cod_municipio
          WHERE s.season_id = $1 AND s.score IS NOT NULL
       ), me AS (SELECT * FROM b WHERE id = $2),
       ranked AS (
         SELECT b.id,
                ROW_NUMBER() OVER (ORDER BY b.score DESC, b.gross DESC NULLS LAST, b.audit_hash, b.id) AS nacional,
                ROW_NUMBER() OVER (PARTITION BY b.uf ORDER BY b.score DESC, b.gross DESC NULLS LAST, b.audit_hash, b.id) AS uf,
                ROW_NUMBER() OVER (PARTITION BY b.cod_municipio ORDER BY b.score DESC, b.gross DESC NULLS LAST, b.audit_hash, b.id) AS cidade
           FROM b
       )
       SELECT r.nacional::int, r.uf::int, r.cidade::int,
              (SELECT COUNT(*) FROM b)::int AS total_nacional,
              (SELECT COUNT(*) FROM b WHERE b.uf = (SELECT uf FROM me))::int AS total_uf,
              (SELECT COUNT(*) FROM b WHERE b.cod_municipio = (SELECT cod_municipio FROM me))::int AS total_cidade
         FROM ranked r WHERE r.id = $2`,
      [seasonId, sessionId]
    );
    return r.rows[0] || null;
  },

  async getSeason(db, id) {
    const r = await db.query(`SELECT id, starts_at, ends_at, model_version FROM public.tb_pol_sim_season WHERE id = $1`, [id]);
    return r.rows[0] || null;
  },

  /**
   * Sessões que o relógio precisa empurrar: da temporada atual atrás do
   * mês-alvo, ou de temporada já encerrada que não chegou aos 48 meses.
   */
  async dueSessionIds(db, { seasonId, target, months, limit }) {
    const r = await db.query(
      `SELECT id FROM public.tb_pol_sim_session
        WHERE (season_id = $1 AND month < $2) OR (season_id < $1 AND month < $3)
        ORDER BY season_id, month, id
        LIMIT $4`,
      [seasonId, target, months, limit]
    );
    return r.rows.map((x) => x.id);
  },

  /** Trava UMA sessão; ocupada por outra requisição = null (fica para o próximo tique). */
  async lockSessionById(db, id) {
    const r = await db.query(
      `SELECT ${SESSION_COLS} FROM public.tb_pol_sim_session WHERE id = $1 FOR UPDATE SKIP LOCKED`,
      [id]
    );
    return r.rows[0] || null;
  },

  async saveDecisions(db, id, decisions) {
    await db.query(
      `UPDATE public.tb_pol_sim_session SET decisions = $2, updated_at = NOW() WHERE id = $1`,
      [id, decisions]
    );
  },
};
