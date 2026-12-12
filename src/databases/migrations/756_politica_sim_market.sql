-- =============================================================================
-- Migration 756: POLÍTICA — Simulador, mercado de empresas (fatia A7)
-- =============================================================================
-- tb_pol_sim_market_project: os projetos de uma temporada (24, um por tipo),
--   gerados pelo motor (empresas fictícias, semente da temporada). Únicos por
--   temporada × chave. `spec` congela o projeto (capex, empregos, demandas,
--   critérios e pesos). `status` open → resolved (na meia-noite do fecho da
--   janela, com o projeto travado: lock por projeto).
-- tb_pol_sim_market_bid: candidatura de uma sessão a um projeto (uma por
--   sessão × projeto). `evaluation` = nota da empresa congelada no protocolo.
--   Índices únicos PARCIAIS garantem no banco: uma instalação por vaga e um
--   município por projeto (contas múltiplas na mesma cidade não levam mais
--   vagas). `applied_month` = mês em que a sessão incorporou o projeto ganho.
-- Aditiva: rollback = DROP TABLE public.tb_pol_sim_market_bid, public.tb_pol_sim_market_project;
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_market_project (
  id           BIGSERIAL   PRIMARY KEY,
  season_id    VARCHAR(7)  NOT NULL REFERENCES public.tb_pol_sim_season(id) ON DELETE CASCADE,
  key          TEXT        NOT NULL,
  company_id   TEXT        NOT NULL,
  sector       TEXT        NOT NULL,
  type         TEXT        NOT NULL,
  slots        INTEGER     NOT NULL CHECK (slots BETWEEN 1 AND 10),
  opens_at     TIMESTAMPTZ NOT NULL,
  closes_at    TIMESTAMPTZ NOT NULL,
  seed         BIGINT      NOT NULL,
  spec         JSONB       NOT NULL,
  status       TEXT        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution   JSONB,
  resolved_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_market_project UNIQUE (season_id, key)
);
CREATE INDEX IF NOT EXISTS ix_pol_sim_market_project_due
  ON public.tb_pol_sim_market_project (closes_at) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_market_bid (
  id            BIGSERIAL   PRIMARY KEY,
  project_id    BIGINT      NOT NULL REFERENCES public.tb_pol_sim_market_project(id) ON DELETE CASCADE,
  session_id    BIGINT      NOT NULL REFERENCES public.tb_pol_sim_session(id) ON DELETE CASCADE,
  cod_municipio INT         NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'submitted'
                CHECK (status IN ('submitted', 'withdrawn', 'won', 'lost', 'frustrated')),
  offer         JSONB       NOT NULL,
  evaluation    JSONB       NOT NULL,
  feedback      JSONB,
  invited       BOOLEAN     NOT NULL DEFAULT FALSE,
  requires_law  BOOLEAN     NOT NULL DEFAULT FALSE,
  revision      INTEGER     NOT NULL DEFAULT 1,
  client_key    TEXT,
  slot          INTEGER,
  reason        TEXT,
  applied_month INTEGER,
  submitted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_market_bid UNIQUE (project_id, session_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pol_sim_market_bid_slot
  ON public.tb_pol_sim_market_bid (project_id, slot) WHERE status = 'won';
CREATE UNIQUE INDEX IF NOT EXISTS uq_pol_sim_market_bid_city
  ON public.tb_pol_sim_market_bid (project_id, cod_municipio) WHERE status = 'won';
CREATE UNIQUE INDEX IF NOT EXISTS uq_pol_sim_market_bid_key
  ON public.tb_pol_sim_market_bid (session_id, client_key) WHERE client_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_pol_sim_market_bid_apply
  ON public.tb_pol_sim_market_bid (session_id) WHERE status = 'won' AND applied_month IS NULL;
