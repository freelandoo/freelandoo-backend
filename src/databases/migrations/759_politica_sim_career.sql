-- =============================================================================
-- Migration 759: POLÍTICA — Simulador, carreira (fatia A10)
-- =============================================================================
-- tb_pol_sim_xp: ledger de XP do USUÁRIO (passa de uma temporada para a
--   outra). Só o servidor lança, por marco validado no tique ou conquista.
--   `dedup_key` único por usuário = o mesmo fato nunca conta duas vezes
--   (anti-farming); o teto por temporada fica na regra do modelo.
-- tb_pol_sim_career: preferências da carreira (visibilidade do perfil
--   público do simulador e títulos históricos).
-- tb_pol_sim_ranking_snapshot: ranking CONGELADO de cada temporada fechada
--   (reproduzível; a promoção sai dele).
-- tb_pol_sim_promotion: uma linha por temporada × categoria (promovido |
--   sem_elegiveis | anulado). Único = só um promovido por categoria.
-- tb_pol_sim_share_card: card de compartilhar, criado só por ação do jogador
--   (rotulado "simulação"); token público.
-- tb_pol_sim_season.closed_at: quando a carreira da temporada fechou.
-- Aditiva: rollback = DROP TABLE public.tb_pol_sim_share_card,
--   public.tb_pol_sim_promotion, public.tb_pol_sim_ranking_snapshot,
--   public.tb_pol_sim_career, public.tb_pol_sim_xp;
--   ALTER TABLE public.tb_pol_sim_season DROP COLUMN closed_at;
-- =============================================================================

ALTER TABLE public.tb_pol_sim_season ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_xp (
  id          BIGSERIAL   PRIMARY KEY,
  id_user     UUID        NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  session_id  BIGINT      REFERENCES public.tb_pol_sim_session(id) ON DELETE SET NULL,
  season_id   VARCHAR(7)  NOT NULL,
  kind        TEXT        NOT NULL CHECK (kind IN ('marco', 'conquista', 'trofeu')),
  code        TEXT        NOT NULL,
  xp          INTEGER     NOT NULL CHECK (xp >= 0),
  dedup_key   TEXT        NOT NULL,
  month       INTEGER,
  meta        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_xp UNIQUE (id_user, dedup_key)
);
CREATE INDEX IF NOT EXISTS ix_pol_sim_xp_user ON public.tb_pol_sim_xp (id_user, id DESC);
CREATE INDEX IF NOT EXISTS ix_pol_sim_xp_season ON public.tb_pol_sim_xp (id_user, season_id, code);

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_career (
  id_user     UUID        PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  visibility  TEXT        NOT NULL DEFAULT 'publico' CHECK (visibility IN ('publico', 'privado')),
  titles      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_ranking_snapshot (
  season_id     VARCHAR(7)  NOT NULL REFERENCES public.tb_pol_sim_season(id) ON DELETE CASCADE,
  session_id    BIGINT      NOT NULL REFERENCES public.tb_pol_sim_session(id) ON DELETE CASCADE,
  id_user       UUID        NOT NULL,
  category      TEXT        NOT NULL DEFAULT 'prefeito',
  position      INTEGER     NOT NULL,
  total         INTEGER     NOT NULL,
  score         NUMERIC     NOT NULL,
  gross         NUMERIC,
  audit_hash    TEXT,
  cod_municipio INT         NOT NULL,
  uf            TEXT,
  model_version VARCHAR(16) NOT NULL,
  month         INTEGER     NOT NULL,
  final         BOOLEAN     NOT NULL,
  eligible      BOOLEAN     NOT NULL,
  ineligible    JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (season_id, session_id)
);
CREATE INDEX IF NOT EXISTS ix_pol_sim_rank_snap_pos ON public.tb_pol_sim_ranking_snapshot (season_id, category, position);
CREATE INDEX IF NOT EXISTS ix_pol_sim_rank_snap_user ON public.tb_pol_sim_ranking_snapshot (id_user);

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_promotion (
  id                 BIGSERIAL   PRIMARY KEY,
  season_id          VARCHAR(7)  NOT NULL REFERENCES public.tb_pol_sim_season(id) ON DELETE CASCADE,
  for_season         VARCHAR(7)  NOT NULL,
  category           TEXT        NOT NULL CHECK (category IN ('governador', 'presidente')),
  status             TEXT        NOT NULL CHECK (status IN ('promovido', 'sem_elegiveis', 'anulado')),
  id_user            UUID        REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  session_id         BIGINT      REFERENCES public.tb_pol_sim_session(id) ON DELETE SET NULL,
  position           INTEGER,
  score              NUMERIC,
  skipped_ineligible INTEGER     NOT NULL DEFAULT 0,
  rule               JSONB       NOT NULL DEFAULT '{}'::jsonb,
  note               TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_promotion UNIQUE (season_id, category)
);
CREATE INDEX IF NOT EXISTS ix_pol_sim_promotion_user ON public.tb_pol_sim_promotion (id_user);

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_share_card (
  id          BIGSERIAL   PRIMARY KEY,
  token       TEXT        NOT NULL UNIQUE,
  id_user     UUID        NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  kind        TEXT        NOT NULL CHECK (kind IN ('temporada', 'conquista', 'carreira')),
  ref         TEXT        NOT NULL,
  payload     JSONB       NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_sim_share_card UNIQUE (id_user, kind, ref)
);
