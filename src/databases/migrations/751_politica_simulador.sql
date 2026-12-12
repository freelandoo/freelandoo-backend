-- =============================================================================
-- Migration 751: POLÍTICA — Simulador de Governo (temporada e sessão)
-- =============================================================================
-- Motor puro em src/politics/simulator/engine.js (modelo versionado em
-- model.js). Aqui só se guarda o que o jogador faz:
--
--   tb_pol_sim_season   uma temporada por mês do calendário (id "AAAA-MM",
--                       horário de Brasília) e a versão do modelo dela.
--   tb_pol_sim_session  uma cópia independente da cidade por jogador e
--                       temporada: o RETRATO (cópia do status oficial na
--                       inscrição, nunca muda), a semente (cidade × temporada),
--                       o ESTADO do motor depois do último mês jogado e as
--                       decisões que valem a partir do próximo mês.
--
-- ⚠️ Nada aqui escreve em tb_pol_* do observatório. A cidade é a do perfil
-- na hora da inscrição e fica congelada na temporada.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_season (
  id              VARCHAR(7)   PRIMARY KEY,
  starts_at       TIMESTAMPTZ  NOT NULL,
  ends_at         TIMESTAMPTZ  NOT NULL,
  model_version   VARCHAR(16)  NOT NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_session (
  id              BIGSERIAL    PRIMARY KEY,
  season_id       VARCHAR(7)   NOT NULL REFERENCES public.tb_pol_sim_season(id),
  id_user         UUID         NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  level           SMALLINT     NOT NULL DEFAULT 1,
  cod_municipio   INT          NOT NULL REFERENCES public.tb_ibge_municipio(cod_municipio),
  seed            BIGINT       NOT NULL,
  model_version   VARCHAR(16)  NOT NULL,
  snapshot        JSONB        NOT NULL,
  state           JSONB        NOT NULL,
  decisions       JSONB        NOT NULL,
  month           SMALLINT     NOT NULL DEFAULT 0,
  score           NUMERIC      NULL,
  audit_hash      VARCHAR(64)  NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_session UNIQUE (season_id, id_user)
);
-- Ranking por cidade/UF da temporada (fatia 5) e tique do relógio (fatia 3).
CREATE INDEX IF NOT EXISTS ix_pol_sim_session_rank
  ON public.tb_pol_sim_session (season_id, cod_municipio, score DESC);
CREATE INDEX IF NOT EXISTS ix_pol_sim_session_month
  ON public.tb_pol_sim_session (season_id, month);
