-- =============================================================================
-- Migration 768: EVENTOS — Cadastro manual + moderação (fatia E7)
-- =============================================================================
-- Plano: docs/eventos/PLANO_EVENTOS.md (Q11, Q12, Q13).
--
--   tb_event (colunas novas)  nota da moderação para o autor, suspeita de
--                             duplicado (o admin decide), série pedida por quem
--                             ainda não é verificado, quando foi enviado
--   tb_event_report           denúncia de evento (mesmo molde de tb_post_report:
--                             1 por pessoa × evento)
--   tb_event_suggestion       correção sugerida de evento importado/alheio; o
--                             admin aprova e ela vira override_* (nunca mexe no
--                             dado da fonte)
-- =============================================================================

ALTER TABLE public.tb_event
  ADD COLUMN IF NOT EXISTS moderation_note       VARCHAR(300),
  ADD COLUMN IF NOT EXISTS possible_duplicate_of BIGINT REFERENCES public.tb_event(id_event) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS pending_series_name   VARCHAR(240),
  ADD COLUMN IF NOT EXISTS submitted_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS moderated_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS moderated_by          UUID REFERENCES public.tb_user(id_user) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS ix_event_created_by ON public.tb_event (created_by, created_at DESC)
  WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_event_pending ON public.tb_event (submitted_at)
  WHERE moderation = 'pending';

CREATE TABLE IF NOT EXISTS public.tb_event_report (
  id_report         BIGSERIAL PRIMARY KEY,
  id_event          BIGINT      NOT NULL REFERENCES public.tb_event(id_event) ON DELETE CASCADE,
  reporter_user_id  UUID        NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  reason_category   VARCHAR(32) NOT NULL,
  reason            TEXT,
  status            VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dismissed', 'actioned')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at       TIMESTAMPTZ,
  resolved_by       UUID REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  UNIQUE (id_event, reporter_user_id)
);
CREATE INDEX IF NOT EXISTS ix_event_report_pending ON public.tb_event_report (id_event)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.tb_event_suggestion (
  id_suggestion  BIGSERIAL PRIMARY KEY,
  id_event       BIGINT      NOT NULL REFERENCES public.tb_event(id_event) ON DELETE CASCADE,
  id_user        UUID        NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  fields         JSONB       NOT NULL DEFAULT '{}'::jsonb,   -- {title?, description?, category?, image_url?}
  note           VARCHAR(600),
  status         VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at     TIMESTAMPTZ,
  decided_by     UUID REFERENCES public.tb_user(id_user) ON DELETE SET NULL
);
-- Uma sugestão em aberto por pessoa × evento (a nova substitui a antiga).
CREATE UNIQUE INDEX IF NOT EXISTS ux_event_suggestion_open ON public.tb_event_suggestion (id_event, id_user)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS ix_event_suggestion_pending ON public.tb_event_suggestion (created_at)
  WHERE status = 'pending';
