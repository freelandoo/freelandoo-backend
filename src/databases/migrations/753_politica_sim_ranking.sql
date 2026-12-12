-- =============================================================================
-- Migration 753: POLÍTICA — Simulador, ranking e resultado (fatia A2)
-- =============================================================================
-- `gross` = nota antes das penalidades (a "melhora absoluta"), 2º critério do
-- desempate: nota → gross → audit_hash menor → id. Preenchida a cada mês
-- jogado; sessões antigas ganham o valor no próximo avanço.
-- O ranking nacional ordena por temporada e nota (o índice por cidade é da 751).
-- =============================================================================

ALTER TABLE public.tb_pol_sim_session ADD COLUMN IF NOT EXISTS gross NUMERIC NULL;

CREATE INDEX IF NOT EXISTS ix_pol_sim_session_season_score
  ON public.tb_pol_sim_session (season_id, score DESC);
