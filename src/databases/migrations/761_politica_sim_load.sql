-- =============================================================================
-- 761 — Simulador 3D, fatia A12: carga.
--
-- ix_pol_sim_session_rank_cover: índice de cobertura na ordem EXATA do ranking
--   (nota ↓, bruto ↓ nulos por último, auditHash, id) por temporada × cargo,
--   com o município junto. A posição do jogador (`/me/city`, `/me/result`)
--   passa a ser uma contagem só no índice, sem ordenar a temporada inteira:
--   medido com 10 mil mandatos, 62 ms → 14 ms (scripts/politics-sim-load.js).
-- Aditiva: rollback = DROP INDEX public.ix_pol_sim_session_rank_cover;
-- =============================================================================

CREATE INDEX IF NOT EXISTS ix_pol_sim_session_rank_cover
  ON public.tb_pol_sim_session (season_id, role, score DESC, gross DESC NULLS LAST, audit_hash, id)
  INCLUDE (cod_municipio)
  WHERE score IS NOT NULL;
