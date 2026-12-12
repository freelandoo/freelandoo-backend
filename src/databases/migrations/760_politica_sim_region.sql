-- =============================================================================
-- 760 — Simulador 3D, fatia A11: governador e presidente.
--
-- tb_pol_sim_session.role: cargo da instância ('prefeito' | 'governador' |
--   'presidente'). Uma instância por jogador × temporada (a do cargo dele).
-- tb_pol_sim_session.cod_ente: o ente governado (código IBGE da UF, 11–53, ou
--   1 = União). NULL = prefeito (o ente é o próprio cod_municipio).
--   cod_municipio continua sendo a cidade de origem do jogador (FK).
-- tb_pol_sim_ente_fiscal: retrato fiscal OFICIAL de estados e da União, do
--   SICONFI do próprio ente (DCA/RGF), nunca a soma de municípios.
-- tb_pol_sim_ente_fetch: quando cada ente foi buscado (e a população oficial
--   do cadastro de entes do SICONFI).
-- Aditiva: rollback = DROP TABLE public.tb_pol_sim_ente_fetch,
--   public.tb_pol_sim_ente_fiscal; ALTER TABLE public.tb_pol_sim_session
--   DROP COLUMN cod_ente, DROP COLUMN role;
-- =============================================================================

ALTER TABLE public.tb_pol_sim_session ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'prefeito';
ALTER TABLE public.tb_pol_sim_session ADD COLUMN IF NOT EXISTS cod_ente INT;
DO $$ BEGIN
  ALTER TABLE public.tb_pol_sim_session ADD CONSTRAINT ck_pol_sim_session_role
    CHECK (role IN ('prefeito', 'governador', 'presidente'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.tb_pol_sim_session ADD CONSTRAINT ck_pol_sim_session_ente
    CHECK ((role = 'prefeito' AND cod_ente IS NULL) OR (role = 'governador' AND cod_ente BETWEEN 11 AND 53) OR (role = 'presidente' AND cod_ente = 1));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS ix_pol_sim_session_role_rank
  ON public.tb_pol_sim_session (season_id, role, score DESC);

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_ente_fiscal (
  cod_ente       INT          NOT NULL,
  indicator_key  TEXT         NOT NULL,
  period         INT          NOT NULL,
  value          NUMERIC      NOT NULL,
  source_ref     TEXT,
  fetched_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (cod_ente, indicator_key, period)
);

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_ente_fetch (
  cod_ente     INT          PRIMARY KEY,
  fetched_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  ok           BOOLEAN      NOT NULL,
  error        TEXT,
  populacao    BIGINT,
  pop_year     INT,
  year         INT
);
