-- =============================================================================
-- Migration 755: POLÍTICA — Simulador, tique da meia-noite (fatia A5)
-- =============================================================================
-- Uma linha por temporada × dia civil de São Paulo (chave única): o lote do
-- dia. Fases: sessoes (por sessão: congelar → votar → executar → economia →
-- alertas, uma transação cada) → ranking → publicado. `lease_owner` /
-- `lease_until` = só uma instância processa por vez; lease vencido é retomado
-- por outra (o passo de cada sessão é idempotente pelo próprio estado).
-- Na sessão: `last_tick_date` (chave do tique que já a processou) e
-- `last_tick` (resumo do dia: meses, votações, implantações, alertas).
-- Aditiva: rollback = DROP TABLE public.tb_pol_sim_tick_run;
--   ALTER TABLE public.tb_pol_sim_session DROP COLUMN last_tick, DROP COLUMN last_tick_date.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_tick_run (
  id            BIGSERIAL   PRIMARY KEY,
  season_id     VARCHAR(7)  NOT NULL REFERENCES public.tb_pol_sim_season(id) ON DELETE CASCADE,
  tick_date     DATE        NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done')),
  phase         TEXT        NOT NULL DEFAULT 'sessoes' CHECK (phase IN ('sessoes', 'ranking', 'publicado')),
  lease_owner   TEXT,
  lease_until   TIMESTAMPTZ,
  attempts      INTEGER     NOT NULL DEFAULT 0,
  counts        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  last_error    TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at   TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_tick_run UNIQUE (season_id, tick_date)
);

ALTER TABLE public.tb_pol_sim_session
  ADD COLUMN IF NOT EXISTS last_tick_date DATE,
  ADD COLUMN IF NOT EXISTS last_tick JSONB;
