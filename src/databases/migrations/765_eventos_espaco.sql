-- =============================================================================
-- Migration 765: EVENTOS — o espaço do evento e a plataforma (fatia E4)
-- =============================================================================
-- Plano: docs/eventos/PLANO_EVENTOS.md (Q2/Q3/Q14).
--
-- O "espaço do evento" NÃO é uma comunidade por evento: é o RECORTE do feed da
-- plataforma `events` pelo evento do post. O post carrega:
--   • id_event        — o evento de que o post fala (NULL = post geral);
--   • event_category  — a categoria do post (a do evento, ou a escolhida no
--                       composer); é o recorte "Minhas categorias" do feed.
-- NULL em toda outra plataforma, como `sport` (306) e `topic` (474).
--
-- E as CATEGORIAS FAVORITAS da pessoa (a escolha é como a do esporte da mig
-- 306, só que várias): `tb_user_event_category`, uma linha por pessoa.
-- =============================================================================

ALTER TABLE public.tb_community_feed_item
  ADD COLUMN IF NOT EXISTS id_event BIGINT NULL
    REFERENCES public.tb_event(id_event) ON DELETE SET NULL;
ALTER TABLE public.tb_community_feed_item
  ADD COLUMN IF NOT EXISTS event_category VARCHAR(32) NULL;

CREATE INDEX IF NOT EXISTS ix_community_feed_item_event
  ON public.tb_community_feed_item (id_event)
  WHERE id_event IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_community_feed_item_event_category
  ON public.tb_community_feed_item (id_community_profile, event_category)
  WHERE event_category IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.tb_user_event_category (
  id_user     UUID PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  categories  TEXT[]      NOT NULL DEFAULT '{}',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_user_event_category_max CHECK (cardinality(categories) <= 18)
);

COMMENT ON TABLE public.tb_user_event_category IS
  'Categorias de evento favoritas da pessoa (mig 765): recorte "Minhas categorias" do feed de /eventos e base da recomendação (E8).';
