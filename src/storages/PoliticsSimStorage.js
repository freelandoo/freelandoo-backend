// src/storages/PoliticsSimStorage.js
// Simulador de Governo (mig 751): temporada e sessão do jogador. Só SQL.

const SESSION_COLS = `id, season_id, id_user, level, cod_municipio, seed, model_version,
  snapshot, state, decisions, month, score::float8 AS score, audit_hash, created_at, updated_at`;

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

  async saveProgress(db, id, { state, decisions, month, score, auditHash }) {
    await db.query(
      `UPDATE public.tb_pol_sim_session
          SET state = $2, decisions = $3, month = $4, score = $5, audit_hash = $6, updated_at = NOW()
        WHERE id = $1`,
      [id, state, decisions, month, score, auditHash]
    );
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
