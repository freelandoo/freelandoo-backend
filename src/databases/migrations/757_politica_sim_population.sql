-- =============================================================================
-- Migration 757: POLÍTICA — Simulador, população e imprensa (fatia A8)
-- =============================================================================
-- tb_pol_sim_event: eventos estruturados da cidade (reclamação, crise, elogio,
--   oportunidade), registrados pelo passo do tique a partir de fatos do motor
--   (alerta aberto/fechado, votação, entrega, projeto de empresa ganho).
--   `dedup_key` único por sessão: o mesmo episódio nunca entra (nem pesa na
--   popularidade) duas vezes. `effects` = o efeito de fato aplicado.
--   `status` aberto → resolvido (reclamação/crise de alerta) ou informativo.
-- tb_pol_sim_news: a edição diária do jornal da cidade (template, selo
--   SIMULAÇÃO), uma por sessão × dia de SP; `hash` sela o texto.
-- Aditiva: rollback = DROP TABLE public.tb_pol_sim_news, public.tb_pol_sim_event;
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_event (
  id             BIGSERIAL   PRIMARY KEY,
  session_id     BIGINT      NOT NULL REFERENCES public.tb_pol_sim_session(id) ON DELETE CASCADE,
  dedup_key      TEXT        NOT NULL,
  kind           TEXT        NOT NULL CHECK (kind IN ('reclamacao', 'crise', 'elogio', 'oportunidade')),
  sector         TEXT,
  building       TEXT,
  priority       SMALLINT    NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 3),
  title          TEXT        NOT NULL,
  cause          TEXT        NOT NULL,
  facts          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  resolve_when   JSONB,
  source         JSONB,
  effects        JSONB,
  status         TEXT        NOT NULL DEFAULT 'informativo' CHECK (status IN ('aberto', 'resolvido', 'informativo')),
  month          INTEGER     NOT NULL,
  tick_date      DATE        NOT NULL,
  resolved_month INTEGER,
  resolved_date  DATE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_event UNIQUE (session_id, dedup_key)
);
CREATE INDEX IF NOT EXISTS ix_pol_sim_event_day ON public.tb_pol_sim_event (session_id, tick_date);
CREATE INDEX IF NOT EXISTS ix_pol_sim_event_open ON public.tb_pol_sim_event (session_id) WHERE status = 'aberto';

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_news (
  id          BIGSERIAL   PRIMARY KEY,
  session_id  BIGINT      NOT NULL REFERENCES public.tb_pol_sim_session(id) ON DELETE CASCADE,
  tick_date   DATE        NOT NULL,
  month       INTEGER     NOT NULL,
  edition     JSONB       NOT NULL,
  hash        TEXT        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_news UNIQUE (session_id, tick_date)
);
