// src/storages/PoliticsSimStorage.js
// Simulador de Governo (mig 751): temporada e sessão do jogador. Só SQL.

const XP_COLS = `id, id_user, session_id, season_id, kind, code, xp, dedup_key, month, meta, created_at`;
const PROMO_COLS = `id, season_id, for_season, category, status, id_user, session_id, position, score::float8 AS score, skipped_ineligible, rule, note, created_at`;
const SESSION_COLS = `id, season_id, id_user, level, cod_municipio, role, cod_ente, seed, model_version,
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
  /**
   * Cria a temporada na primeira vez que alguém toca nela (idempotente).
   * RPG A10: lê primeiro; só escreve quando falta (toda leitura da tela passa
   * por aqui, e a temporada existe em quase todas as chamadas).
   */
  async ensureSeason(db, season, modelVersion) {
    const sel = `SELECT id, starts_at, ends_at, model_version FROM public.tb_pol_sim_season WHERE id = $1`;
    const hit = await db.query(sel, [season.id]);
    if (hit.rows[0]) return hit.rows[0];
    await db.query(
      `INSERT INTO public.tb_pol_sim_season (id, starts_at, ends_at, model_version)
       VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
      [season.id, season.startsAt, season.endsAt, modelVersion]
    );
    return (await db.query(sel, [season.id])).rows[0];
  },

  /** Inscrição idempotente: a 2ª chamada devolve a sessão que já existe. */
  async insertSession(db, s) {
    await db.query(
      `INSERT INTO public.tb_pol_sim_session
         (season_id, id_user, level, cod_municipio, seed, model_version, snapshot, state, decisions, month, role, cod_ente)
       VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (season_id, id_user) DO NOTHING`,
      [s.seasonId, s.idUser, s.cod, s.seed, s.modelVersion, s.snapshot, s.state, s.decisions, s.month, s.role || "prefeito", s.codEnte ?? null]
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
  async ranking(db, { seasonId, uf = null, cod = null, role = "prefeito", limit = 50, offset = 0 }) {
    const r = await db.query(
      `SELECT s.id, s.month, s.score::float8 AS score, s.gross::float8 AS gross, s.audit_hash, s.model_version,
              m.cod_municipio, m.nome, m.uf, s.role, s.cod_ente, s.snapshot->>'nome' AS ente_nome, u.username, ap.display_name, ap.avatar_url
         FROM public.tb_pol_sim_session s
         JOIN public.tb_ibge_municipio m ON m.cod_municipio = s.cod_municipio
         JOIN public.tb_user u ON u.id_user = s.id_user
         LEFT JOIN LATERAL (
           SELECT p.display_name, p.avatar_url FROM public.tb_profile p
            WHERE p.id_user = s.id_user AND p.is_user_account = TRUE AND p.deleted_at IS NULL
            LIMIT 1
         ) ap ON TRUE
        WHERE s.season_id = $1 AND s.score IS NOT NULL AND s.role = $6
          AND ($2::text IS NULL OR m.uf = $2::text)
          AND ($3::int IS NULL OR s.cod_municipio = $3::int)
        ORDER BY s.score DESC, s.gross DESC NULLS LAST, s.audit_hash ASC, s.id ASC
        LIMIT $4 OFFSET $5`,
      [seasonId, uf, cod, limit + 1, offset, role]
    );
    return r.rows;
  },

  /**
   * Posição de uma sessão nos 3 recortes (mesma ordem do ranking: nota ↓,
   * bruto ↓ nulos por último, auditHash, id) e o total de cada um. A12: conta
   * quem está À FRENTE no índice de cobertura (mig 761), sem ordenar a
   * temporada inteira; `positionsByWindow` é a versão de referência (teste).
   */
  async positions(db, { seasonId, sessionId }) {
    const r = await db.query(
      `WITH me AS (
         SELECT s.id, s.role, s.cod_municipio, m.uf, s.score, s.gross, s.audit_hash
           FROM public.tb_pol_sim_session s
           JOIN public.tb_ibge_municipio m ON m.cod_municipio = s.cod_municipio
          WHERE s.id = $2 AND s.season_id = $1 AND s.score IS NOT NULL
       ), b AS (
         SELECT s.cod_municipio, m.uf,
                (s.score > me.score OR (s.score = me.score AND (
                   (s.gross IS NOT NULL AND me.gross IS NULL) OR s.gross > me.gross
                   OR (s.gross IS NOT DISTINCT FROM me.gross AND (
                        s.audit_hash < me.audit_hash OR (me.audit_hash IS NULL AND s.audit_hash IS NOT NULL)
                        OR (s.audit_hash IS NOT DISTINCT FROM me.audit_hash AND s.id < me.id)))))) AS ahead
           FROM me, public.tb_pol_sim_session s
           JOIN public.tb_ibge_municipio m ON m.cod_municipio = s.cod_municipio
          WHERE s.season_id = $1 AND s.role = me.role AND s.score IS NOT NULL
       )
       SELECT (1 + COUNT(*) FILTER (WHERE b.ahead))::int AS nacional,
              (1 + COUNT(*) FILTER (WHERE b.ahead AND b.uf = me.uf))::int AS uf,
              (1 + COUNT(*) FILTER (WHERE b.ahead AND b.cod_municipio = me.cod_municipio))::int AS cidade,
              COUNT(*)::int AS total_nacional,
              COUNT(*) FILTER (WHERE b.uf = me.uf)::int AS total_uf,
              COUNT(*) FILTER (WHERE b.cod_municipio = me.cod_municipio)::int AS total_cidade
         FROM me, b GROUP BY me.uf, me.cod_municipio`,
      [seasonId, sessionId]
    );
    return r.rows[0] || null;
  },

  /** Versão de referência (janela sobre a temporada inteira): só para o teste de equivalência. */
  async positionsByWindow(db, { seasonId, sessionId }) {
    const r = await db.query(
      `WITH b AS (
         SELECT s.id, s.cod_municipio, m.uf, s.score, s.gross, s.audit_hash
           FROM public.tb_pol_sim_session s
           JOIN public.tb_ibge_municipio m ON m.cod_municipio = s.cod_municipio
          WHERE s.season_id = $1 AND s.score IS NOT NULL
            AND s.role = (SELECT role FROM public.tb_pol_sim_session WHERE id = $2)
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
              last_error = CASE WHEN $7::boolean THEN last_error ELSE $6::text END, -- A12: soltar o lease não apaga o erro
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

  /** RPG A10: projetos abertos agora em que esta sessão não se candidatou (convites do world-events e do setor). */
  async listOpenProjectsUnbid(db, seasonId, sessionId, now) {
    const r = await db.query(
      `SELECT ${PROJECT_COLS} FROM public.tb_pol_sim_market_project p
        WHERE p.season_id = $1 AND p.status = 'open' AND p.opens_at <= $3 AND p.closes_at > $3
          AND NOT EXISTS (SELECT 1 FROM public.tb_pol_sim_market_bid b WHERE b.project_id = p.id AND b.session_id = $2)
        ORDER BY p.opens_at, p.id`,
      [seasonId, sessionId, now]
    );
    return r.rows;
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

  async listEvents(db, sessionId, { status = null, limit = 20, sinceMonth = null } = {}) {
    const r = await db.query(
      `SELECT ${EVENT_COLS} FROM public.tb_pol_sim_event
        WHERE session_id = $1 AND ($2::text IS NULL OR status = $2) AND ($4::int IS NULL OR month >= $4)
        ORDER BY id DESC LIMIT $3`,
      [sessionId, status, limit, sinceMonth]
    );
    return r.rows;
  },

  /** RPG A10: contagens do world-events numa ida só (pauta da Câmara e dilemas abertos). */
  async worldCounts(db, sessionId, { queued = null, dilemmas = false } = {}) {
    const r = await db.query(
      `SELECT CASE WHEN $2::text[] IS NULL THEN 0 ELSE
                (SELECT COUNT(*)::int FROM public.tb_pol_sim_proposal WHERE session_id = $1 AND status = ANY($2::text[])) END AS queued,
              CASE WHEN $3::boolean THEN
                (SELECT COUNT(*)::int FROM public.tb_pol_sim_dilemma WHERE session_id = $1 AND status = 'aberto') ELSE 0 END AS dilemmas`,
      [sessionId, queued, dilemmas]
    );
    return r.rows[0];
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
        WHERE id_user = $1 AND kind = 'compra' AND dedup_key LIKE 'compra:%' ORDER BY id`, // A8: roupa (roupa:<peça>) não é bem da residência
      [idUser]
    );
    return r.rows;
  },

  /** Trava as linhas da carteira do usuário (compra e multa não correm juntas). */
  // ─── A8: guarda-roupa ───
  async ownedWardrobe(db, idUser) {
    const r = await db.query(
      `SELECT substring(dedup_key FROM 7) AS item FROM public.tb_pol_sim_wallet_entry
        WHERE id_user = $1 AND kind = 'compra' AND dedup_key LIKE 'roupa:%' ORDER BY id`,
      [idUser]
    );
    return r.rows.map((x) => x.item);
  },
  async getWardrobe(db, idUser, { lock = false } = {}) {
    const r = await db.query(`SELECT equipped, appearance FROM public.tb_pol_sim_wardrobe WHERE id_user = $1${lock ? " FOR UPDATE" : ""}`, [idUser]);
    return r.rows[0] || null;
  },
  async saveWardrobe(db, idUser, { equipped, appearance }) {
    await db.query(
      `INSERT INTO public.tb_pol_sim_wardrobe (id_user, equipped, appearance) VALUES ($1,$2,$3)
       ON CONFLICT (id_user) DO UPDATE SET equipped = EXCLUDED.equipped, appearance = EXCLUDED.appearance, updated_at = NOW()`,
      [idUser, equipped, appearance]
    );
  },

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

  // ─── Carreira (mig 759, A10) ───────────────────────────────────────────────
  /** Lança XP (idempotente por usuário × chave). Repetido = null. */
  async insertXp(db, idUser, e) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_xp (id_user, session_id, season_id, kind, code, xp, dedup_key, month, meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id_user, dedup_key) DO NOTHING
       RETURNING ${XP_COLS}`,
      [idUser, e.session_id ?? null, e.season_id, e.kind, e.code, e.xp, e.dedup_key, e.month ?? null, e.meta || {}]
    );
    return r.rows[0] || null;
  },

  /** Quantos marcos de cada código o usuário já tem na temporada (para o teto). */
  async xpSeasonCounts(db, idUser, seasonId) {
    const r = await db.query(
      `SELECT code, COUNT(*)::int AS n FROM public.tb_pol_sim_xp WHERE id_user = $1 AND season_id = $2 AND kind = 'marco' GROUP BY code`,
      [idUser, seasonId]
    );
    return Object.fromEntries(r.rows.map((x) => [x.code, x.n]));
  },

  async xpTotal(db, idUser) {
    const r = await db.query(`SELECT COALESCE(SUM(xp), 0)::int AS xp FROM public.tb_pol_sim_xp WHERE id_user = $1`, [idUser]);
    return r.rows[0].xp;
  },

  async listXp(db, idUser, { limit = 30, kinds = null } = {}) {
    const r = await db.query(
      `SELECT ${XP_COLS} FROM public.tb_pol_sim_xp WHERE id_user = $1 AND ($3::text[] IS NULL OR kind = ANY($3::text[]))
        ORDER BY id DESC LIMIT $2`,
      [idUser, limit, kinds]
    );
    return r.rows;
  },

  /** Mandatos concluídos (marco mandato_concluido) do usuário. */
  async countMandatesDone(db, idUser) {
    const r = await db.query(`SELECT COUNT(*)::int AS n FROM public.tb_pol_sim_xp WHERE id_user = $1 AND code = 'mandato_concluido'`, [idUser]);
    return r.rows[0].n;
  },

  /** Dilemas respondidos/aceitos da sessão (para a conquista "mão limpa"). */
  async dilemmaCounts(db, sessionId) {
    const r = await db.query(
      `SELECT COUNT(*) FILTER (WHERE status IN ('recusado','comunicado','aceito'))::int AS answered,
              COUNT(*) FILTER (WHERE status = 'aceito')::int AS accepted
         FROM public.tb_pol_sim_dilemma WHERE session_id = $1`,
      [sessionId]
    );
    return r.rows[0];
  },

  async getCareer(db, idUser) {
    const r = await db.query(`SELECT id_user, visibility, titles, updated_at FROM public.tb_pol_sim_career WHERE id_user = $1`, [idUser]);
    return r.rows[0] || null;
  },

  async setCareerVisibility(db, idUser, visibility) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_career (id_user, visibility) VALUES ($1, $2)
       ON CONFLICT (id_user) DO UPDATE SET visibility = EXCLUDED.visibility, updated_at = NOW()
       RETURNING id_user, visibility, titles, updated_at`,
      [idUser, visibility]
    );
    return r.rows[0];
  },

  /** Acrescenta um título histórico (idempotente pela chave `key`). */
  async addTitle(db, idUser, title) {
    await db.query(
      `INSERT INTO public.tb_pol_sim_career (id_user, titles) VALUES ($1, jsonb_build_array($2::jsonb))
       ON CONFLICT (id_user) DO UPDATE SET
         titles = CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(tb_pol_sim_career.titles) t WHERE t->>'key' = $2::jsonb->>'key')
                       THEN tb_pol_sim_career.titles ELSE tb_pol_sim_career.titles || jsonb_build_array($2::jsonb) END,
         updated_at = NOW()`,
      [idUser, JSON.stringify(title)]
    );
  },

  async userById(db, idUser) {
    const r = await db.query(
      `SELECT u.id_user, u.username, ap.display_name, ap.avatar_url
         FROM public.tb_user u
         LEFT JOIN LATERAL (
           SELECT p.display_name, p.avatar_url FROM public.tb_profile p
            WHERE p.id_user = u.id_user AND p.is_user_account = TRUE AND p.deleted_at IS NULL LIMIT 1
         ) ap ON TRUE
        WHERE u.id_user = $1`,
      [idUser]
    );
    return r.rows[0] || null;
  },

  async userByUsername(db, username) {
    const r = await db.query(
      `SELECT u.id_user, u.username, ap.display_name, ap.avatar_url
         FROM public.tb_user u
         LEFT JOIN LATERAL (
           SELECT p.display_name, p.avatar_url FROM public.tb_profile p
            WHERE p.id_user = u.id_user AND p.is_user_account = TRUE AND p.deleted_at IS NULL LIMIT 1
         ) ap ON TRUE
        WHERE LOWER(u.username) = LOWER($1) LIMIT 1`,
      [username]
    );
    return r.rows[0] || null;
  },

  /** Temporadas que já acabaram e cuja carreira ainda não fechou (mais antigas primeiro). */
  async seasonsToClose(db, now) {
    const r = await db.query(
      `SELECT id, starts_at, ends_at, model_version FROM public.tb_pol_sim_season
        WHERE ends_at <= $1 AND closed_at IS NULL ORDER BY id`,
      [now]
    );
    return r.rows;
  },

  async countUnfinished(db, seasonId, months) {
    const r = await db.query(`SELECT COUNT(*)::int AS n FROM public.tb_pol_sim_session WHERE season_id = $1 AND month < $2`, [seasonId, months]);
    return r.rows[0].n;
  },

  /** Trava o fecho de uma temporada (uma instância por vez). false = ocupada ou já fechada. */
  async lockSeasonClose(db, seasonId) {
    const r = await db.query(`SELECT id, closed_at FROM public.tb_pol_sim_season WHERE id = $1 FOR UPDATE SKIP LOCKED`, [seasonId]);
    return !!(r.rows[0] && !r.rows[0].closed_at);
  },

  async markSeasonClosed(db, seasonId) {
    await db.query(`UPDATE public.tb_pol_sim_season SET closed_at = NOW() WHERE id = $1 AND closed_at IS NULL`, [seasonId]);
  },

  /** As sessões da temporada na ordem do ranking (A2), com o que o snapshot precisa. */
  async rankingRows(db, seasonId, role = "prefeito") {
    const r = await db.query(
      `SELECT s.id AS session_id, s.id_user, s.month, s.score::float8 AS score, s.gross::float8 AS gross, s.audit_hash,
              s.model_version, s.cod_municipio, m.uf, s.role, s.cod_ente
         FROM public.tb_pol_sim_session s
         JOIN public.tb_ibge_municipio m ON m.cod_municipio = s.cod_municipio
        WHERE s.season_id = $1 AND s.score IS NOT NULL AND s.role = $2
        ORDER BY s.score DESC, s.gross DESC NULLS LAST, s.audit_hash ASC, s.id ASC`,
      [seasonId, role]
    );
    return r.rows;
  },

  /** Registros de responsabilização de vários usuários (para a elegibilidade). */
  async accountabilityOfUsers(db, idUsers) {
    if (!idUsers.length) return [];
    const r = await db.query(
      `SELECT id, id_user, season_id, status, sanctions FROM public.tb_pol_sim_accountability
        WHERE id_user = ANY($1::uuid[]) AND status = 'responsabilizado'`,
      [idUsers]
    );
    return r.rows;
  },

  async insertSnapshotRow(db, row) {
    await db.query(
      `INSERT INTO public.tb_pol_sim_ranking_snapshot
         (season_id, session_id, id_user, category, position, total, score, gross, audit_hash, cod_municipio, uf, model_version, month, final, eligible, ineligible)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (season_id, session_id) DO NOTHING`,
      [row.season_id, row.session_id, row.id_user, row.category || "prefeito", row.position, row.total, row.score, row.gross, row.audit_hash,
        row.cod_municipio, row.uf, row.model_version, row.month, row.final, row.eligible, row.ineligible || null]
    );
  },

  /** A12: o ranking congelado em lote (blocos de 1000), mesma semântica de `insertSnapshotRow`. */
  async insertSnapshotRows(db, rows, { chunk = 1000 } = {}) {
    for (let i = 0; i < rows.length; i += chunk) {
      const part = rows.slice(i, i + chunk).map((row) => ({
        season_id: row.season_id, session_id: row.session_id, id_user: row.id_user, category: row.category || "prefeito",
        position: row.position, total: row.total, score: row.score, gross: row.gross, audit_hash: row.audit_hash,
        cod_municipio: row.cod_municipio, uf: row.uf, model_version: row.model_version, month: row.month,
        final: row.final, eligible: row.eligible, ineligible: row.ineligible || null,
      }));
      await db.query(
        `INSERT INTO public.tb_pol_sim_ranking_snapshot
           (season_id, session_id, id_user, category, position, total, score, gross, audit_hash, cod_municipio, uf, model_version, month, final, eligible, ineligible)
         SELECT season_id, session_id, id_user, category, position, total, score, gross, audit_hash, cod_municipio, uf, model_version, month, final, eligible, ineligible
           FROM jsonb_to_recordset($1::jsonb) AS x(season_id text, session_id bigint, id_user uuid, category text, position int, total int,
                score numeric, gross numeric, audit_hash text, cod_municipio int, uf text, model_version text, month int, final boolean,
                eligible boolean, ineligible jsonb)
         ON CONFLICT (season_id, session_id) DO NOTHING`,
        [JSON.stringify(part)]
      );
    }
  },

  async snapshotRows(db, seasonId, { limit = 200 } = {}) {
    const r = await db.query(
      `SELECT season_id, session_id, id_user, category, position, total, score::float8 AS score, gross::float8 AS gross, audit_hash,
              cod_municipio, uf, model_version, month, final, eligible, ineligible
         FROM public.tb_pol_sim_ranking_snapshot WHERE season_id = $1 ORDER BY position LIMIT $2`,
      [seasonId, limit]
    );
    return r.rows;
  },

  async snapshotOfSession(db, sessionId) {
    const r = await db.query(
      `SELECT season_id, position, total, score::float8 AS score, eligible, ineligible FROM public.tb_pol_sim_ranking_snapshot WHERE session_id = $1`,
      [sessionId]
    );
    return r.rows[0] || null;
  },

  /** Grava a promoção (única por temporada × categoria). Repetida = null. */
  async insertPromotion(db, p) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_promotion (season_id, for_season, category, status, id_user, session_id, position, score, skipped_ineligible, rule, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (season_id, category) DO NOTHING RETURNING ${PROMO_COLS}`,
      [p.season, p.for_season, p.category, p.status, p.id_user, p.session_id, p.position, p.score, p.skipped_ineligible || 0, p.rule || {}, p.note || null]
    );
    return r.rows[0] || null;
  },

  async promotionsFor(db, { forSeason = null, idUser = null, seasonId = null }) {
    const r = await db.query(
      `SELECT ${PROMO_COLS} FROM public.tb_pol_sim_promotion
        WHERE ($1::text IS NULL OR for_season = $1) AND ($2::uuid IS NULL OR id_user = $2) AND ($3::text IS NULL OR season_id = $3)
        ORDER BY season_id DESC, category`,
      [forSeason, idUser, seasonId]
    );
    return r.rows;
  },

  /** Mandatos do usuário (todas as temporadas), mais novos primeiro. */
  async sessionsOfUser(db, idUser, { limit = 24 } = {}) {
    const r = await db.query(
      `SELECT s.id, s.season_id, s.cod_municipio, s.role, s.cod_ente, s.model_version, s.month, s.score::float8 AS score, s.gross::float8 AS gross,
              s.audit_hash, s.snapshot, s.state->'penalties' AS penalties, s.state->'cashCents' AS cash_cents,
              se.starts_at, se.ends_at
         FROM public.tb_pol_sim_session s JOIN public.tb_pol_sim_season se ON se.id = s.season_id
        WHERE s.id_user = $1 ORDER BY s.season_id DESC LIMIT $2`,
      [idUser, limit]
    );
    return r.rows;
  },

  /** Propostas aprovadas/executadas de várias sessões (as "decisões principais"). */
  async mainDecisions(db, sessionIds, perSession = 5) {
    if (!sessionIds.length) return [];
    const r = await db.query(
      `SELECT session_id, id, code, kind, sector, status, executed_month FROM (
         SELECT p.*, ROW_NUMBER() OVER (PARTITION BY p.session_id ORDER BY p.id) AS rn
           FROM public.tb_pol_sim_proposal p
          WHERE p.session_id = ANY($1::bigint[]) AND p.status IN ('executing','completed','approved','accepted')
       ) x WHERE rn <= $2 ORDER BY session_id, id`,
      [sessionIds, perSession]
    );
    return r.rows;
  },

  async getShareCard(db, token) {
    const r = await db.query(`SELECT token, id_user, kind, ref, payload, created_at FROM public.tb_pol_sim_share_card WHERE token = $1`, [token]);
    return r.rows[0] || null;
  },

  async insertShareCard(db, c) {
    const r = await db.query(
      `INSERT INTO public.tb_pol_sim_share_card (token, id_user, kind, ref, payload) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id_user, kind, ref) DO NOTHING RETURNING token, id_user, kind, ref, payload, created_at`,
      [c.token, c.id_user, c.kind, c.ref, c.payload]
    );
    return r.rows[0] || null;
  },

  // ─── A11: retrato fiscal de estados e da União (SICONFI do próprio ente) ───
  async enteFiscal(db, cod) {
    const r = await db.query(
      `SELECT indicator_key AS key, period AS year, value::float8 AS value, source_ref, fetched_at
         FROM public.tb_pol_sim_ente_fiscal WHERE cod_ente = $1`,
      [cod]
    );
    return r.rows;
  },

  async enteFetch(db, cod) {
    const r = await db.query(`SELECT cod_ente, fetched_at, ok, error, populacao::float8 AS populacao, pop_year, year FROM public.tb_pol_sim_ente_fetch WHERE cod_ente = $1`, [cod]);
    return r.rows[0] || null;
  },

  async enteFetches(db) {
    const r = await db.query(`SELECT cod_ente, fetched_at, ok, error, populacao::float8 AS populacao, pop_year, year FROM public.tb_pol_sim_ente_fetch`);
    return r.rows;
  },

  /** A observação mais recente de cada chave pedida, em todos os entes já buscados (seletor de UF). */
  async enteFiscalMany(db, keys) {
    const r = await db.query(
      `SELECT DISTINCT ON (cod_ente, indicator_key) cod_ente, indicator_key AS key, period AS year, value::float8 AS value
         FROM public.tb_pol_sim_ente_fiscal WHERE indicator_key = ANY($1::text[])
        ORDER BY cod_ente, indicator_key, period DESC`,
      [keys]
    );
    return r.rows;
  },

  async saveEnte(db, cod, { observations = [], ok, error = null, populacao = null, popYear = null, year = null }) {
    for (const o of observations) {
      await db.query(
        `INSERT INTO public.tb_pol_sim_ente_fiscal (cod_ente, indicator_key, period, value, source_ref, fetched_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (cod_ente, indicator_key, period) DO UPDATE SET value = EXCLUDED.value, source_ref = EXCLUDED.source_ref, fetched_at = NOW()`,
        [cod, o.key, o.year, o.value, o.source_ref || null]
      );
    }
    await db.query(
      `INSERT INTO public.tb_pol_sim_ente_fetch (cod_ente, fetched_at, ok, error, populacao, pop_year, year)
       VALUES ($1, NOW(), $2, $3, $4, $5, $6)
       ON CONFLICT (cod_ente) DO UPDATE SET fetched_at = NOW(), ok = EXCLUDED.ok, error = EXCLUDED.error,
         populacao = COALESCE(EXCLUDED.populacao, tb_pol_sim_ente_fetch.populacao), pop_year = COALESCE(EXCLUDED.pop_year, tb_pol_sim_ente_fetch.pop_year),
         year = COALESCE(EXCLUDED.year, tb_pol_sim_ente_fetch.year)`,
      [cod, ok, error, populacao, popYear, year]
    );
  },

  async saveDecisions(db, id, decisions) {
    await db.query(
      `UPDATE public.tb_pol_sim_session SET decisions = $2, updated_at = NOW() WHERE id = $1`,
      [id, decisions]
    );
  },
};
