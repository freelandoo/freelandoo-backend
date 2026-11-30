-- =============================================================================
-- Migration 474: POLÍTICA — a plataforma nacional (fatia B1)
-- =============================================================================
-- Pedido do Alex (2026-11-30, "Prompt master — Freelandoo Política"). Spec:
-- docs/superpowers/specs/2026-11-30-politica-design.md.
--
-- A FORMA É A DO GAMES (232) E DO ESPORTES (276/306): UMA linha de `tb_profile`
-- para o site inteiro (índice singleton), sem líder e sem membros. Todo logado
-- lê e publica; feed/curtida/comentário/denúncia são a máquina de comunidade.
--
-- QUATRO listas fechadas aprendem a modalidade, reescritas como SUPERSET com o
-- MESMO nome de constraint (regra das migs 153/207/276):
--   1. chk_profile_community_kind
--   2. chk_profile_clan_taxonomy
--   3. chk_games_presence_kind         (espelho de PLATFORM_KINDS)
--   4. chk_user_platform_avatar_kind   (idem)
--
-- Junto:
--   • tema do post (`topic`) e cidade do autor na hora de publicar
--     (`cod_municipio`) em tb_community_feed_item — os recortes "Tema" e
--     "Minha cidade" do feed. NULL em toda outra plataforma.
--   • o MUNICÍPIO DE RESIDÊNCIA declarado (código IBGE), separado da "Minha
--     cidade" (mig 468, que é moradia e não concede nada). Nunca endereço.
--     Troca com intervalo mínimo (regra em utils/politicsResidence.js) e
--     histórico append-only — é o que impede trocar de cidade para ganhar
--     ranking no simulador futuro.
-- =============================================================================

ALTER TABLE public.tb_profile DROP CONSTRAINT IF EXISTS chk_profile_community_kind;
ALTER TABLE public.tb_profile ADD CONSTRAINT chk_profile_community_kind
  CHECK (community_kind IN
    ('common', 'academy', 'condo', 'neighborhood', 'pet', 'car', 'games', 'finance', 'fitness', 'politics'));

ALTER TABLE public.tb_profile DROP CONSTRAINT IF EXISTS chk_profile_clan_taxonomy;
ALTER TABLE public.tb_profile ADD CONSTRAINT chk_profile_clan_taxonomy CHECK (
  ( is_clan = FALSE AND is_community = FALSE AND id_category IS NOT NULL ) OR
  ( is_clan = TRUE  AND id_machine  IS NOT NULL AND id_category IS NULL ) OR
  ( is_community = TRUE AND id_machine IS NOT NULL AND id_category IS NULL ) OR
  ( is_community = TRUE
    AND community_kind IN ('condo', 'neighborhood', 'pet', 'car', 'games', 'common', 'finance', 'fitness', 'politics')
    AND id_category IS NULL )
);

ALTER TABLE public.tb_games_presence
  DROP CONSTRAINT IF EXISTS chk_games_presence_kind;
ALTER TABLE public.tb_games_presence
  ADD CONSTRAINT chk_games_presence_kind
  CHECK (kind IN ('games', 'finance', 'fitness', 'politics'));

ALTER TABLE public.tb_user_platform_avatar
  DROP CONSTRAINT IF EXISTS chk_user_platform_avatar_kind;
ALTER TABLE public.tb_user_platform_avatar
  ADD CONSTRAINT chk_user_platform_avatar_kind
  CHECK (kind IN ('games', 'finance', 'fitness', 'politics'));

-- UMA e só uma.
CREATE UNIQUE INDEX IF NOT EXISTS ux_profile_politics_singleton
  ON public.tb_profile ((TRUE))
  WHERE community_kind = 'politics' AND deleted_at IS NULL;

-- Seed. ⚠️ O texto TEM QUE BATER com PLATFORM_SEED em PlatformStorage.js.
INSERT INTO public.tb_profile (
  id_user, sub_profile_slug, display_name, bio,
  is_community, community_kind, community_privacy,
  is_clan, is_visible, is_active, id_category, id_machine
)
SELECT u.id_user,
       'politica',
       'Política',
       'A plataforma de política da Freelandoo: discussão, dados públicos e transparência. Todo mundo lê, todo mundo publica.',
       TRUE, 'politics', 'public',
       FALSE, TRUE, TRUE, NULL, NULL
  FROM public.tb_user u
 WHERE u.is_admin = TRUE
 ORDER BY u.created_at
 LIMIT 1
ON CONFLICT DO NOTHING;

COMMENT ON INDEX public.ux_profile_politics_singleton IS
  'Garante que existe NO MÁXIMO UMA plataforma Política (mig 474).';

-- ─── Tema e cidade do post ──────────────────────────────────────────────────
-- Lista de temas em src/utils/politicsTopics.js (fonte única, sem CHECK: tema
-- novo é uma linha de código, como o esporte da mig 306).
ALTER TABLE public.tb_community_feed_item
  ADD COLUMN IF NOT EXISTS topic VARCHAR(24) NULL;
ALTER TABLE public.tb_community_feed_item
  ADD COLUMN IF NOT EXISTS cod_municipio INT NULL;

CREATE INDEX IF NOT EXISTS ix_community_feed_item_topic
  ON public.tb_community_feed_item (id_community_profile, topic)
  WHERE topic IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_community_feed_item_municipio
  ON public.tb_community_feed_item (id_community_profile, cod_municipio)
  WHERE cod_municipio IS NOT NULL;

-- ─── Município de residência ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_user_municipio (
  id_user        UUID        PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  cod_municipio  INT         NOT NULL REFERENCES public.tb_ibge_municipio(cod_municipio),
  declared_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  changed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  change_count   INT         NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_user_municipio_cod ON public.tb_user_municipio (cod_municipio);

-- Append-only: cada declaração/troca vira uma linha. É a trilha de auditoria
-- que o simulador vai ler para recusar troca oportunista.
CREATE TABLE IF NOT EXISTS public.tb_user_municipio_log (
  id             BIGSERIAL   PRIMARY KEY,
  id_user        UUID        NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  cod_from       INT         NULL,
  cod_to         INT         NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_user_municipio_log_user ON public.tb_user_municipio_log (id_user, created_at DESC);

-- ─── Interruptor no Painel de Controle ──────────────────────────────────────
-- LIGADO: a plataforma nasce aberta (pedido do Alex). Desligar fecha as rotas
-- /politics/* e some com a porta no menu — os dados ficam.
INSERT INTO public.tb_feature_flag (flag_key, is_enabled, label, description)
VALUES (
  'politica', TRUE, 'Política (plataforma)',
  'Plataforma Política: feed, Status da Cidade, municípios, ranking de indicadores e área do simulador.'
)
ON CONFLICT (flag_key) DO NOTHING;
