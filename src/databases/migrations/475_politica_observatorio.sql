-- =============================================================================
-- Migration 475: POLÍTICA — o observatório (Status da Cidade, transparência)
-- =============================================================================
-- Spec: docs/superpowers/specs/2026-11-30-politica-design.md §2–§3.
--
-- O catálogo (fontes, áreas, indicadores, categorias de gasto) vive em
-- src/utils/politicsCatalog.js — código revisado e versionado pelo git. Aqui
-- ficam só os DADOS e as REGRAS que mudam sem deploy:
--
--   tb_pol_rule         limite de cor por indicador, VERSIONADO (nunca UPDATE
--                       no limite: versão nova + a anterior desativada).
--   tb_pol_observation  um valor oficial por (cidade, indicador, ano). Reimportar
--                       o mesmo ano ATUALIZA — indicador anual/bienal não vira
--                       uma linha por mês. `source_ref` = a consulta oficial
--                       (auditoria). Janela móvel de 5 exercícios (o worker
--                       apaga o que fica para trás).
--   tb_pol_city_status  o retrato calculado (cor geral + contagens + versão das
--                       regras): é o que a lista e o ranking leem sem recalcular
--                       5.570 cidades.
--   tb_pol_fetch        quando cada cidade foi buscada em cada fonte e o erro.
--
-- ⚠️ DADO OFICIAL SÓ. O simulador futuro tem tabelas próprias e NUNCA escreve
-- aqui (spec §4 Q17).
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_pol_rule (
  id              BIGSERIAL    PRIMARY KEY,
  indicator_key   VARCHAR(48)  NOT NULL,
  version         INT          NOT NULL,
  green           NUMERIC      NOT NULL,
  yellow          NUMERIC      NOT NULL,
  is_active       BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by      UUID         NULL REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  note            TEXT         NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pol_rule_version UNIQUE (indicator_key, version)
);
-- Uma ativa por indicador.
CREATE UNIQUE INDEX IF NOT EXISTS ux_pol_rule_active
  ON public.tb_pol_rule (indicator_key) WHERE is_active;

CREATE TABLE IF NOT EXISTS public.tb_pol_observation (
  cod_municipio   INT          NOT NULL REFERENCES public.tb_ibge_municipio(cod_municipio),
  indicator_key   VARCHAR(48)  NOT NULL,
  period          SMALLINT     NOT NULL,
  value           NUMERIC      NULL,
  source_key      VARCHAR(32)  NOT NULL,
  source_ref      TEXT         NULL,
  fetched_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (cod_municipio, indicator_key, period)
);
CREATE INDEX IF NOT EXISTS ix_pol_observation_period ON public.tb_pol_observation (period);

CREATE TABLE IF NOT EXISTS public.tb_pol_city_status (
  cod_municipio   INT          PRIMARY KEY REFERENCES public.tb_ibge_municipio(cod_municipio),
  overall_color   VARCHAR(8)   NOT NULL,
  n_green         SMALLINT     NOT NULL DEFAULT 0,
  n_yellow        SMALLINT     NOT NULL DEFAULT 0,
  n_red           SMALLINT     NOT NULL DEFAULT 0,
  n_gray          SMALLINT     NOT NULL DEFAULT 0,
  rules_signature TEXT         NOT NULL,
  computed_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_pol_city_status_color CHECK (overall_color IN ('green', 'yellow', 'red', 'gray'))
);
CREATE INDEX IF NOT EXISTS ix_pol_city_status_rank
  ON public.tb_pol_city_status (n_green DESC, n_red ASC);

CREATE TABLE IF NOT EXISTS public.tb_pol_fetch (
  cod_municipio   INT          NOT NULL,
  source_key      VARCHAR(32)  NOT NULL,
  fetched_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  ok              BOOLEAN      NOT NULL,
  error           TEXT         NULL,
  PRIMARY KEY (cod_municipio, source_key)
);
CREATE INDEX IF NOT EXISTS ix_pol_fetch_oldest ON public.tb_pol_fetch (source_key, fetched_at);
