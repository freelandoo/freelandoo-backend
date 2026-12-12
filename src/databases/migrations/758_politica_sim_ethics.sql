-- =============================================================================
-- Migration 758: POLÍTICA — Simulador, patrimônio virtual e ética (fatia A9)
-- =============================================================================
-- tb_pol_sim_wallet_entry: ledger PESSOAL do jogador, isolado do tesouro da
--   cidade e da temporada (sobrevive ao reset mensal). Dinheiro fictício, sem
--   conversão real, sem transferência entre jogadores. `class` separa o
--   patrimônio legítimo (salário fictício do cargo, menos compras cosméticas e
--   multas) do benefício irregular de um dilema (congelado: não se gasta e não
--   entra em ranking). `dedup_key` único por usuário = idempotência.
-- tb_pol_sim_dilemma: dilemas éticos fictícios e abstratos oferecidos à sessão
--   (aberto → aceito | recusado | comunicado | expirado). Expirar = recusar.
-- tb_pol_sim_accountability: registro de responsabilização de cada benefício
--   aceito (em_apuracao → responsabilizado | nao_apurado). Por usuário: NUNCA
--   é apagado pelo fim da temporada.
-- Aditiva: rollback = DROP TABLE public.tb_pol_sim_accountability,
--   public.tb_pol_sim_dilemma, public.tb_pol_sim_wallet_entry;
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_wallet_entry (
  id          BIGSERIAL   PRIMARY KEY,
  id_user     UUID        NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  session_id  BIGINT      REFERENCES public.tb_pol_sim_session(id) ON DELETE SET NULL,
  season_id   TEXT,
  kind        TEXT        NOT NULL CHECK (kind IN ('salario', 'dilema', 'restituicao', 'multa', 'compra')),
  class       TEXT        NOT NULL CHECK (class IN ('legitimo', 'irregular')),
  cents       BIGINT      NOT NULL,
  dedup_key   TEXT        NOT NULL,
  month       INTEGER,
  meta        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_wallet_entry UNIQUE (id_user, dedup_key)
);
CREATE INDEX IF NOT EXISTS ix_pol_sim_wallet_user ON public.tb_pol_sim_wallet_entry (id_user, id DESC);

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_dilemma (
  id              BIGSERIAL   PRIMARY KEY,
  session_id      BIGINT      NOT NULL REFERENCES public.tb_pol_sim_session(id) ON DELETE CASCADE,
  id_user         UUID        NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  dkey            TEXT        NOT NULL,
  template        TEXT        NOT NULL,
  sector          TEXT        NOT NULL,
  building        TEXT        NOT NULL,
  month           INTEGER     NOT NULL,
  deadline_month  INTEGER     NOT NULL,
  offer           JSONB       NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'aberto'
                  CHECK (status IN ('aberto', 'aceito', 'recusado', 'comunicado', 'expirado')),
  effects         JSONB,
  client_key      TEXT,
  answered_month  INTEGER,
  answered_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_dilemma UNIQUE (session_id, dkey)
);
CREATE INDEX IF NOT EXISTS ix_pol_sim_dilemma_open ON public.tb_pol_sim_dilemma (session_id) WHERE status = 'aberto';

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_accountability (
  id              BIGSERIAL   PRIMARY KEY,
  id_user         UUID        NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  session_id      BIGINT      REFERENCES public.tb_pol_sim_session(id) ON DELETE SET NULL,
  season_id       TEXT        NOT NULL,
  dilemma_id      BIGINT      NOT NULL REFERENCES public.tb_pol_sim_dilemma(id) ON DELETE CASCADE,
  status          TEXT        NOT NULL DEFAULT 'em_apuracao'
                  CHECK (status IN ('em_apuracao', 'responsabilizado', 'nao_apurado')),
  benefit_cents   BIGINT      NOT NULL,
  public_cost_cents BIGINT    NOT NULL,
  probability     NUMERIC(4,3) NOT NULL,
  detected        BOOLEAN     NOT NULL,
  accepted_month  INTEGER     NOT NULL,
  audit_month     INTEGER     NOT NULL,
  sanctions       JSONB,
  resolved_month  INTEGER,
  resolved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_accountability UNIQUE (dilemma_id)
);
CREATE INDEX IF NOT EXISTS ix_pol_sim_accountability_user ON public.tb_pol_sim_accountability (id_user, id DESC);
CREATE INDEX IF NOT EXISTS ix_pol_sim_accountability_open ON public.tb_pol_sim_accountability (session_id) WHERE status = 'em_apuracao';
