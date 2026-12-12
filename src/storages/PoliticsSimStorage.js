// src/storages/PoliticsSimStorage.js
// Simulador de Governo (mig 751): temporada e sessão do jogador. Só SQL.

const SESSION_COLS = `id, season_id, id_user, level, cod_municipio, seed, model_version,
  snapshot, state, decisions, month, score::float8 AS score, gross::float8 AS gross, audit_hash,
  last_tick_date::text AS last_tick_date, last_tick, created_at, updated_at`;

const PROPOSAL_COLS = `id::text AS id, session_id::text AS session_id, kind, sector, number, code, status, changes, revisions,
  amendment, opinion, trail, cost_initial_cents::text AS cost_initial_cents, cost_monthly_cents::text AS cost_monthly_cents,
  magnitude::float8 AS magnitude, duration_months, client_key, created_month, executed_month, submitted_at, voted_at,
  created_at, updated_at`;

const PROJECT_COLS = `id::text AS id, season_id, key, company_id, sector, type, slots, opens_at, closes_at, seed::text AS seed,
  spec, status, resolution, resolved_at`;
const BID_COLS = `id::text AS id, project_id::text AS project_id, session_id::text AS session_id, cod_municipio, status, offer,
  evaluation, feedback, invited, requires_law, revision, client_key, slot, reason, applied_month, submitted_at, resolved_at,
  created_at, updated_at`;

const WALLET_COLS = `id::text AS id, session_id::text AS session_id, season_id, kind, class, cents::text AS cents, dedup_key, month, meta, created_at`;
const DILEMMA_COLS = `id::text AS id, session_id::text AS session_id, dkey, template, sector, building, month, deadline_month, offer, status,
  effects, client_key, answered_month, answered_at, created_at`;
const ACC_COLS = `id::text AS id, session_id::text AS session_id, season_id, dilemma_id::text AS dilemma_id, status,
  benefit_cents::text AS benefit_cents, public_cost_cents::text AS public_cost_cents, probability::float8 AS probability,
  accepted_month, audit_month, sanctions, resolved_month, resolved_at, created_at`;
const EVENT_COLS = `id::text AS id, session_id::text AS session_id, dedup_key, kind, sector, building, priority, title, cause, facts,
  resolve_when, source, effects, status, month, to_char(tick_date, 'YYYY-MM-DD') AS tick_date, resolved_month,
  to_char(resolved_date, 'YYYY-MM-DD') AS resolved_date, created_at`;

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
  async dueSessionIds(db, { seasonId, target, months, limit, queued, cutoff, skip = [] }) {
    // Devida = mês atrás do alvo (temporada atual) ou do fim (temporadas
    // encerradas: fecha antes da nova), ou proposta protocolada antes da
    // meia-noite de hoje esperando voto. As encerradas vêm primeiro.
    const r = await db.query(
      `SELECT s.id FROM public.tb_pol_sim_session s
        WHERE ((s.season_id = $1 AND s.month < $2) OR (s.season_id < $1 AND s.month < $3)
               OR EXISTS (SELECT 1 FROM public.tb_pol_sim_proposal p
                           WHERE p.session_id = s.id AND p.status = ANY($5::text[]) AND p.submitted_at < $6)
               OR EXISTS (SELECT 1 FROM public.tb_pol_sim_market_bid b
                           WHERE b.session_id = s.id AND b.status = 'won' AND b.applied_month IS NULL))
          AND NOT (s.id = ANY($7::bigint[]))
        ORDER BY s.season_id, s.id
        LIMIT $4`,
      [seasonId, target, months, limit, queued, cutoff, skip]
    );
    return r.rows.map((x) => x.id);
  },

  async countDueProposals(db, sessionId, { queued, cutoff }) {
    const r = await db.query(
      `SELECT COUNT(*)::int AS n FROM public.tb_pol_sim_proposal
        WHERE session_id = $1 AND status = ANY($2::text[]) AND submitted_at < $3`,
      [sessionId, queued, cutoff]
    );
    return r.rows[0].n;
  },

  async saveTick(db, id, tickDate, summary) {
    await db.query(
      `UPDATE public.tb_pol_sim_session SET last_tick_date = $2, last_tick = $3, updated_at = NOW() WHERE id = $1`,
      [id, tickDate, summary]
    );
  },

  // ─── Tique da meia-noite (mig 755) ────────────────────────────────────────
  /** Cria o lote do dia (idempotente) e tenta pegar o lease. Ocupado = null. */
  async acquireTickRun(db, { seasonId, tickDate, owner, leaseSeconds }) {
    await db.query(
      `INSERT INTO public.tb_pol_sim_tick_run (season_id, tick_date) VALUES ($1, $2)
       ON CONFLICT (season_id, tick_date) DO NOTHING`,
      [seasonId, tickDate]
    );
    const r = await db.query(
      `UPDATE public.tb_pol_sim_tick_run
          SET lease_owner = $3, lease_until = NOW() + make_interval(secs => $4::int), attempts = attempts + 1, updated_at = NOW()
        WHERE season_id = $1 AND tick_date = $2
          AND (lease_until IS NULL OR lease_until < NOW() OR lease_owner = $3)
        RETURNING id, season_id, tick_date::text AS tick_date, status, phase, counts, attempts`,
      [seasonId, tickDate, owner, leaseSeconds]
    );
    return r.rows[0] || null;
  },

  /** Renova o lease e grava o progresso; perdeu o lease = false. */
  async touchTickRun(db, id, owner, { leaseSeconds, phase, status, counts, error = null, release = false }) {
    const r = await db.query(
      `UPDATE public.tb_pol_sim_tick_run
          SET phase = COALESCE($3::text, phase), status = COALESCE($4::text, status), counts = COALESCE($5::jsonb, counts),
              last_error = $6::text,
              lease_until = CASE WHEN $7::boolean THEN NULL ELSE NOW() + make_interval(secs => $8::int) END,
              lease_owner = CASE WHEN $7::boolean THEN NULL ELSE lease_owner END,
              finished_at = CASE WHEN $4::text = 'done' AND finished_at IS NULL THEN NOW() ELSE finished_at END,
              updated_at = NOW()
        WHERE id = $1 AND lease_owner = $2
        RETURNING id`,
      [id, owner, phase || null, status || null, counts || null, error, release, leaseSeconds]
    );
    return r.rowCount > 0;
  },

  async getTickRun(db, seasonId, tickDate) {
    const r = await db.query(
      `SELECT season_id, tick_date::text AS tick_date, status, phase, counts, attempts, last_error IS NOT NULL AS had_error,
              started_at, finished_at FROM public.tb_pol_sim_tick_run WHERE season_id = $1 AND tick_date = $2`,
      [seasonId, tickDate]
    );
    return r.rows[0] || null;
  },

  /** Trava UMA sessão; ocupada por outra requisição = null (fica para o próximo tique). */
  async lockSessionById(db, id) {
    const r = await db.query(
      `SELECT ${SESSION_COLS} FROM public.tb_pol_sim_session WHERE id = $1 FOR UPDATE SKIP LOCKED`,
      [id]
    );
    return r.rows[0] || null;
  },

  // ─── Legislativo (mig 754) ────────────────────────────────────────────────
  async listProposals(db, sessionId, { status = null, limit = 200 } = {}) {
    const r = await db.query(
      `SELECT ${PROPOSAL_COLS} FROM public.tb_pol_sim_proposal
        WHERE session_id = $1 AND ($2::text[] IS NULL OR status = ANY($2::text[]))
        ORDER BY id DESC LIMIT $3`,
      [sessionId, status, limit]
    );
    return r.rows;
  },

  async getProposal(db, sessionId, id) {
    const r = await db.query(
      `SELECT ${PROPOSAL_COLS} FROM public.tb_pol_sim_proposal WHERE session_id = $1 AND id = $2`,
      [sessionId, id]
    );
    return r.rows[0] || null;
  },

  async proposalByClientKey(db, sessionId, key) {
    const r = await db.query(
      `SELECT ${PROPOSAL_COLS} FROM public.tb_pol_sim_proposal WHERE session_id = $1 AND client_key = $2`,
      [sessionId, key]
    );
    return r.rows[0] || null;
  },

  /** Próximo número do tipo na sessão (chamar com a sessão travada). */
  async nextProposalNumber(db, sessionId, kind) {
    const r = await db.query(
      `SELECT COALESCE(MAX(number), 0) + 1 AS n FROM public.tb_pol_sim_proposal WHERE session_id = $1 AND kind = $2`,
      [sessionId, kind]
    );
    return Number(r.rows[0].n);
  },

  async insertProposal(db, p) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_proposal
         (session_id, kind, sector, number, code, status, changes, revisions, opinion, trail, cost_initial_cents,
          cost_monthly_cents, magnitude, duration_months, client_key, created_month, executed_month)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING ${PROPOSAL_COLS}`,
      [p.sessionId, p.kind, p.sector, p.number, p.code, p.status, JSON.stringify(p.changes), JSON.stringify(p.revisions),
        p.opinion ? JSON.stringify(p.opinion) : null, JSON.stringify(p.trail), p.costInitial, p.costMonthly, p.magnitude,
        p.duration, p.clientKey || null, p.createdMonth, p.executedMonth ?? null]
    );
    return r.rows[0];
  },

  /** Grava o novo estado de uma proposta (só os campos que mudam no ciclo). */
  async updateProposal(db, p) {
    await db.query(
      `UPDATE public.tb_pol_sim_proposal
          SET status = $2, changes = $3, revisions = $4, amendment = $5, opinion = $6, trail = $7,
              cost_initial_cents = $8, cost_monthly_cents = $9, magnitude = $10, duration_months = $11,
              executed_month = $12, submitted_at = $13, voted_at = $14, updated_at = NOW()
        WHERE id = $1`,
      [p.id, p.status, JSON.stringify(p.changes), JSON.stringify(p.revisions), p.amendment ? JSON.stringify(p.amendment) : null,
        p.opinion ? JSON.stringify(p.opinion) : null, JSON.stringify(p.trail), p.cost_initial_cents, p.cost_monthly_cents,
        p.magnitude, p.duration_months, p.executed_month, p.submitted_at, p.voted_at]
    );
  },

  // ─── Mercado de empresas (mig 756) ────────────────────────────────────────
  /** Grava os projetos da temporada (idempotente: a 2ª chamada não muda nada). */
  async ensureMarket(db, seasonId, projects) {
    for (const p of projects) {
      await db.query(
        `INSERT INTO public.tb_pol_sim_market_project (season_id, key, company_id, sector, type, slots, opens_at, closes_at, seed, spec)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (season_id, key) DO NOTHING`,
        [seasonId, p.key, p.company_id, p.sector, p.type, p.slots, p.opens_at, p.closes_at, p.seed, JSON.stringify(p.spec)]
      );
    }
  },

  async countMarket(db, seasonId) {
    const r = await db.query(`SELECT COUNT(*)::int AS n FROM public.tb_pol_sim_market_project WHERE season_id = $1`, [seasonId]);
    return r.rows[0].n;
  },

  async listProjects(db, seasonId) {
    const r = await db.query(
      `SELECT ${PROJECT_COLS},
              (SELECT COUNT(*)::int FROM public.tb_pol_sim_market_bid b WHERE b.project_id = p.id AND b.status <> 'withdrawn') AS bids_count
         FROM public.tb_pol_sim_market_project p WHERE season_id = $1 ORDER BY opens_at, id`,
      [seasonId]
    );
    return r.rows;
  },

  async getProject(db, id, { forUpdate = false } = {}) {
    const r = await db.query(
      `SELECT ${PROJECT_COLS} FROM public.tb_pol_sim_market_project WHERE id = $1 ${forUpdate ? "FOR UPDATE" : ""}`,
      [id]
    );
    return r.rows[0] || null;
  },

  /** Projetos com a janela fechada e ainda sem resolução (qualquer temporada). */
  async dueProjectIds(db, now, limit = 50) {
    const r = await db.query(
      `SELECT id::text AS id FROM public.tb_pol_sim_market_project WHERE status = 'open' AND closes_at <= $1 ORDER BY closes_at, id LIMIT $2`,
      [now, limit]
    );
    return r.rows.map((x) => x.id);
  },

  /** Trava o projeto para resolver; ocupado por outra instância = null. */
  async lockProject(db, id) {
    const r = await db.query(
      `SELECT ${PROJECT_COLS} FROM public.tb_pol_sim_market_project WHERE id = $1 AND status = 'open' FOR UPDATE SKIP LOCKED`,
      [id]
    );
    return r.rows[0] || null;
  },

  async resolveProject(db, id, resolution) {
    await db.query(
      `UPDATE public.tb_pol_sim_market_project SET status = 'resolved', resolution = $2, resolved_at = NOW() WHERE id = $1`,
      [id, JSON.stringify(resolution)]
    );
  },

  async listBids(db, { projectId = null, sessionId = null, status = null }) {
    const r = await db.query(
      `SELECT ${BID_COLS} FROM public.tb_pol_sim_market_bid
        WHERE ($1::bigint IS NULL OR project_id = $1) AND ($2::bigint IS NULL OR session_id = $2)
          AND ($3::text[] IS NULL OR status = ANY($3::text[]))
        ORDER BY id`,
      [projectId, sessionId, status]
    );
    return r.rows;
  },

  async getBid(db, sessionId, id) {
    const r = await db.query(`SELECT ${BID_COLS} FROM public.tb_pol_sim_market_bid WHERE session_id = $1 AND id = $2`, [sessionId, id]);
    return r.rows[0] || null;
  },

  async bidByClientKey(db, sessionId, key) {
    const r = await db.query(`SELECT ${BID_COLS} FROM public.tb_pol_sim_market_bid WHERE session_id = $1 AND client_key = $2`, [sessionId, key]);
    return r.rows[0] || null;
  },

  async bidOf(db, sessionId, projectId) {
    const r = await db.query(`SELECT ${BID_COLS} FROM public.tb_pol_sim_market_bid WHERE session_id = $1 AND project_id = $2`, [sessionId, projectId]);
    return r.rows[0] || null;
  },

  /** Candidaturas em disputa (projeto ainda aberto) da sessão. */
  async countOpenBids(db, sessionId) {
    const r = await db.query(
      `SELECT COUNT(*)::int AS n FROM public.tb_pol_sim_market_bid b JOIN public.tb_pol_sim_market_project p ON p.id = b.project_id
        WHERE b.session_id = $1 AND b.status = 'submitted' AND p.status = 'open'`,
      [sessionId]
    );
    return r.rows[0].n;
  },

  async insertBid(db, b) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_market_bid
         (project_id, session_id, cod_municipio, offer, evaluation, feedback, invited, requires_law, client_key, submitted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${BID_COLS}`,
      [b.projectId, b.sessionId, b.cod, JSON.stringify(b.offer), JSON.stringify(b.evaluation), JSON.stringify(b.feedback),
        b.invited, b.requiresLaw, b.clientKey || null, b.at]
    );
    return r.rows[0];
  },

  /** Revisão da oferta (janela aberta) ou retirada. */
  async updateBid(db, id, b) {
    const r = await db.query(
      `UPDATE public.tb_pol_sim_market_bid
          SET status = $2, offer = $3, evaluation = $4, feedback = $5, invited = $6, requires_law = $7, revision = $8,
              submitted_at = $9, updated_at = NOW()
        WHERE id = $1 RETURNING ${BID_COLS}`,
      [id, b.status, JSON.stringify(b.offer), JSON.stringify(b.evaluation), JSON.stringify(b.feedback), b.invited, b.requires_law,
        b.revision, b.submitted_at]
    );
    return r.rows[0];
  },

  /** Resultado de uma candidatura na resolução (com o projeto travado). */
  async settleBid(db, id, { status, slot = null, reason = null }) {
    await db.query(
      `UPDATE public.tb_pol_sim_market_bid SET status = $2, slot = $3, reason = $4, resolved_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [id, status, slot, reason]
    );
  },

  /** Ganhos ainda não incorporados pela sessão, com o projeto. */
  async unappliedWins(db, sessionId) {
    const r = await db.query(
      `SELECT ${BID_COLS.split(",").map((c) => `b.${c.trim()}`).join(", ")}, p.key AS project_key, p.spec AS project_spec, p.seed::text AS project_seed
         FROM public.tb_pol_sim_market_bid b JOIN public.tb_pol_sim_market_project p ON p.id = b.project_id
        WHERE b.session_id = $1 AND b.status = 'won' AND b.applied_month IS NULL ORDER BY b.resolved_at, b.id`,
      [sessionId]
    );
    return r.rows;
  },

  async markApplied(db, id, month) {
    await db.query(`UPDATE public.tb_pol_sim_market_bid SET applied_month = $2, updated_at = NOW() WHERE id = $1`, [id, month]);
  },

  async countUnappliedWins(db, sessionId) {
    const r = await db.query(
      `SELECT COUNT(*)::int AS n FROM public.tb_pol_sim_market_bid WHERE session_id = $1 AND status = 'won' AND applied_month IS NULL`,
      [sessionId]
    );
    return r.rows[0].n;
  },

  /** Sessão para os portões da resolução (só leitura) e o que ela já ganhou nesta passada. */
  async sessionById(db, id) {
    const r = await db.query(`SELECT ${SESSION_COLS} FROM public.tb_pol_sim_session WHERE id = $1`, [id]);
    return r.rows[0] || null;
  },

  // ─── População e imprensa (mig 757) ───────────────────────────────────────
  /** Insere o evento se a chave ainda não existe. Devolve a linha nova ou null (já existia = não pesa de novo). */
  async insertEvent(db, sessionId, e, { month, tickDate }) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_event
         (session_id, dedup_key, kind, sector, building, priority, title, cause, facts, resolve_when, source, status, month, tick_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (session_id, dedup_key) DO NOTHING
       RETURNING ${EVENT_COLS}`,
      [sessionId, e.dedup_key, e.kind, e.sector, e.building, e.priority, e.title, e.cause, e.facts || {},
        e.resolve_when || null, e.source || null, e.status, month, tickDate]
    );
    return r.rows[0] || null;
  },

  async setEventEffects(db, id, effects) {
    await db.query(`UPDATE public.tb_pol_sim_event SET effects = $2 WHERE id = $1`, [id, effects]);
  },

  /** Reclamações/crises de alerta ainda abertas. */
  async openAlertEvents(db, sessionId) {
    const r = await db.query(
      `SELECT ${EVENT_COLS} FROM public.tb_pol_sim_event WHERE session_id = $1 AND status = 'aberto' ORDER BY id`,
      [sessionId]
    );
    return r.rows;
  },

  async resolveEvents(db, sessionId, keys, { month, tickDate }) {
    if (!keys.length) return 0;
    const r = await db.query(
      `UPDATE public.tb_pol_sim_event SET status = 'resolvido', resolved_month = $3, resolved_date = $4
        WHERE session_id = $1 AND dedup_key = ANY($2::text[]) AND status = 'aberto'`,
      [sessionId, keys, month, tickDate]
    );
    return r.rowCount;
  },

  async eventsOfDay(db, sessionId, tickDate) {
    const r = await db.query(
      `SELECT ${EVENT_COLS} FROM public.tb_pol_sim_event WHERE session_id = $1 AND tick_date = $2 ORDER BY id`,
      [sessionId, tickDate]
    );
    return r.rows;
  },

  async listEvents(db, sessionId, { status = null, limit = 20 } = {}) {
    const r = await db.query(
      `SELECT ${EVENT_COLS} FROM public.tb_pol_sim_event
        WHERE session_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id DESC LIMIT $3`,
      [sessionId, status, limit]
    );
    return r.rows;
  },

  async upsertNews(db, sessionId, { tickDate, month, edition, hash }) {
    await db.query(
      `INSERT INTO public.tb_pol_sim_news (session_id, tick_date, month, edition, hash) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (session_id, tick_date) DO UPDATE SET month = EXCLUDED.month, edition = EXCLUDED.edition, hash = EXCLUDED.hash, updated_at = NOW()`,
      [sessionId, tickDate, month, edition, hash]
    );
  },

  async listNews(db, sessionId, { date = null, limit = 7 } = {}) {
    const r = await db.query(
      `SELECT to_char(tick_date, 'YYYY-MM-DD') AS date, month, edition, hash FROM public.tb_pol_sim_news
        WHERE session_id = $1 AND ($2::date IS NULL OR tick_date <= $2::date) ORDER BY tick_date DESC LIMIT $3`,
      [sessionId, date, limit]
    );
    return r.rows;
  },

  // ─── Patrimônio virtual e ética (mig 758, A9) ──────────────────────────────
  /** Lança na carteira pessoal (idempotente por usuário × chave). Repetida = null. */
  async insertWalletEntry(db, idUser, e) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_wallet_entry (id_user, session_id, season_id, kind, class, cents, dedup_key, month, meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id_user, dedup_key) DO NOTHING
       RETURNING ${WALLET_COLS}`,
      [idUser, e.session_id ?? null, e.season_id ?? null, e.kind, e.class, String(e.cents), e.dedup_key, e.month ?? null, e.meta || {}]
    );
    return r.rows[0] || null;
  },

  /** Saldos (legítimo e irregular), em centavos (texto → Number no serviço). */
  async walletBalances(db, idUser) {
    const r = await db.query(
      `SELECT class, COALESCE(SUM(cents), 0)::text AS cents FROM public.tb_pol_sim_wallet_entry WHERE id_user = $1 GROUP BY class`,
      [idUser]
    );
    return r.rows;
  },

  async listWalletEntries(db, idUser, { limit = 30 } = {}) {
    const r = await db.query(
      `SELECT ${WALLET_COLS} FROM public.tb_pol_sim_wallet_entry WHERE id_user = $1 ORDER BY id DESC LIMIT $2`,
      [idUser, limit]
    );
    return r.rows;
  },

  async ownedCosmetics(db, idUser) {
    const r = await db.query(
      `SELECT meta->>'item' AS item, created_at FROM public.tb_pol_sim_wallet_entry
        WHERE id_user = $1 AND kind = 'compra' ORDER BY id`,
      [idUser]
    );
    return r.rows;
  },

  /** Trava as linhas da carteira do usuário (compra e multa não correm juntas). */
  async lockWallet(db, idUser) {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('pol_sim_wallet:' || $1::text))`, [idUser]);
  },

  async insertDilemma(db, d) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_dilemma (session_id, id_user, dkey, template, sector, building, month, deadline_month, offer)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (session_id, dkey) DO NOTHING
       RETURNING ${DILEMMA_COLS}`,
      [d.session_id, d.id_user, d.dkey, d.template, d.sector, d.building, d.month, d.deadline_month, d.offer]
    );
    return r.rows[0] || null;
  },

  async getDilemma(db, sessionId, id, { forUpdate = false } = {}) {
    if (!/^\d{1,18}$/.test(String(id))) return null;
    const r = await db.query(
      `SELECT ${DILEMMA_COLS} FROM public.tb_pol_sim_dilemma WHERE session_id = $1 AND id = $2 ${forUpdate ? "FOR UPDATE" : ""}`,
      [sessionId, String(id)]
    );
    return r.rows[0] || null;
  },

  async listDilemmas(db, sessionId, { statuses = null } = {}) {
    const r = await db.query(
      `SELECT ${DILEMMA_COLS} FROM public.tb_pol_sim_dilemma
        WHERE session_id = $1 AND ($2::text[] IS NULL OR status = ANY($2)) ORDER BY id DESC`,
      [sessionId, statuses]
    );
    return r.rows;
  },

  async answerDilemma(db, id, { status, effects, clientKey, month }) {
    const r = await db.query(
      `UPDATE public.tb_pol_sim_dilemma SET status = $2, effects = $3, client_key = $4, answered_month = $5, answered_at = NOW()
        WHERE id = $1 RETURNING ${DILEMMA_COLS}`,
      [id, status, effects, clientKey, month]
    );
    return r.rows[0];
  },

  /** Expira (sem resposta = recusa) os abertos com prazo vencido (ou todos, no fecho). */
  async expireDilemmas(db, sessionId, { month, all = false }) {
    const r = await db.query(
      `UPDATE public.tb_pol_sim_dilemma SET status = 'expirado', answered_month = $2, answered_at = NOW(),
              effects = '{"choice":"expirado","summary":"Prazo vencido: vale como recusa. A verba da cidade fica preservada."}'::jsonb
        WHERE session_id = $1 AND status = 'aberto' AND ($3 OR deadline_month <= $2)
        RETURNING id::text AS id`,
      [sessionId, month, all]
    );
    return r.rows.map((x) => x.id);
  },

  /** Quantos benefícios o usuário já aceitou (todas as temporadas). */
  async priorAccepts(db, idUser) {
    const r = await db.query(`SELECT COUNT(*)::int AS n FROM public.tb_pol_sim_accountability WHERE id_user = $1`, [idUser]);
    return r.rows[0].n;
  },

  async insertAccountability(db, a) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_accountability
         (id_user, session_id, season_id, dilemma_id, benefit_cents, public_cost_cents, probability, detected, accepted_month, audit_month)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (dilemma_id) DO NOTHING RETURNING ${ACC_COLS}`,
      [a.id_user, a.session_id, a.season_id, a.dilemma_id, String(a.benefit_cents), String(a.public_cost_cents), a.probability, a.detected, a.accepted_month, a.audit_month]
    );
    return r.rows[0] || null;
  },

  /** Apurações vencidas da sessão (todas, no fecho). Trava a linha. */
  async dueAudits(db, sessionId, { month, all = false }) {
    const r = await db.query(
      `SELECT ${ACC_COLS}, detected FROM public.tb_pol_sim_accountability
        WHERE session_id = $1 AND status = 'em_apuracao' AND ($3 OR audit_month <= $2) ORDER BY id FOR UPDATE`,
      [sessionId, month, all]
    );
    return r.rows;
  },

  async resolveAccountability(db, id, { status, sanctions, month }) {
    await db.query(
      `UPDATE public.tb_pol_sim_accountability SET status = $2, sanctions = $3, resolved_month = $4, resolved_at = NOW() WHERE id = $1`,
      [id, status, sanctions, month]
    );
  },

  /** Registros do usuário (todas as temporadas): nunca some com o reset. Sem o sorteio. */
  async listAccountability(db, idUser, { limit = 50 } = {}) {
    const r = await db.query(
      `SELECT ${ACC_COLS} FROM public.tb_pol_sim_accountability WHERE id_user = $1 ORDER BY id DESC LIMIT $2`,
      [idUser, limit]
    );
    return r.rows;
  },

  async saveDecisions(db, id, decisions) {
    await db.query(
      `UPDATE public.tb_pol_sim_session SET decisions = $2, updated_at = NOW() WHERE id = $1`,
      [id, decisions]
    );
  },
};
