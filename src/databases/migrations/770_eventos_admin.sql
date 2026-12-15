-- =============================================================================
-- Migration 770: EVENTOS — Admin (fatia E9)
-- =============================================================================
-- Plano: docs/eventos/PLANO_EVENTOS.md (E9: fontes, corridas, erros, cobertura,
-- duplicados, cancelados, moderação, cinemas).
--
--   tb_event.status_by_admin   o admin mudou a situação (cancelado/adiado) de um
--                              evento importado; o importador não volta atrás.
--   tb_event_admin_log         o que o admin fez no painel (fonte, junção de
--                              duplicados, situação) — trilha simples.
--   índices                    família de duplicados (duplicate_of), fila de
--                              possíveis duplicados e contagem dos avisos por dia.
-- =============================================================================

ALTER TABLE public.tb_event
  ADD COLUMN IF NOT EXISTS status_by_admin BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS ix_event_duplicate_of ON public.tb_event (duplicate_of)
  WHERE duplicate_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_event_possible_dup ON public.tb_event (possible_duplicate_of)
  WHERE possible_duplicate_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_event_notify_log_created ON public.tb_event_notify_log (created_at DESC);

CREATE TABLE IF NOT EXISTS public.tb_event_admin_log (
  id_log     BIGSERIAL PRIMARY KEY,
  id_admin   UUID REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  action     VARCHAR(40) NOT NULL,   -- source_update | source_run | merge | unmerge | possible_dup | status | cinema_resync | notify_run
  target     VARCHAR(80),
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_event_admin_log_time ON public.tb_event_admin_log (created_at DESC);
