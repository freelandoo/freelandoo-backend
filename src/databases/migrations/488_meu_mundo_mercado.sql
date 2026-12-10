-- 488 — Meu Mundo: Runas v2 F7 (09/12/2026) — MERCADO DE PERSONAGENS CONGELADOS (virtual).
--
--  • tb_mm_market_listing: o anúncio de um personagem da cápsula (vendedor, preço em Marcos do Mercado, status
--    open/sold/canceled, version). Um anúncio ABERTO por personagem (índice único parcial). Anunciado = travado:
--    descongelar e misturar recusam (MeuMundoCharacterService confere o anúncio aberto).
--  • A compra fecha o dono em tb_mm_character_owner (until) e abre o novo com reason 'market' (já no CHECK da 340).
--    A certidão não muda: só ganha o evento 'market_sold' em tb_mm_character_event.
-- Aditiva e idempotente (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS public.tb_mm_market_listing (
  id_listing UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_character UUID NOT NULL REFERENCES public.tb_mm_character(id_character) ON DELETE CASCADE,
  id_seller UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  id_buyer UUID NULL REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  price INTEGER NOT NULL,
  fee INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  version INTEGER NOT NULL DEFAULT 1,
  -- o que o comprador vê (espécie/sexo/série no momento do anúncio): a vitrine não precisa ler a vida
  species TEXT NOT NULL,
  sex TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ NULL,
  CONSTRAINT chk_mm_market_listing_status CHECK (status IN ('open', 'sold', 'canceled')),
  CONSTRAINT chk_mm_market_listing_price CHECK (price > 0 AND fee >= 0 AND fee < price)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_mm_market_listing_open
  ON public.tb_mm_market_listing (id_character) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS ix_mm_market_listing_browse
  ON public.tb_mm_market_listing (species, price) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS ix_mm_market_listing_seller
  ON public.tb_mm_market_listing (id_seller, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_mm_market_listing_buyer
  ON public.tb_mm_market_listing (id_buyer, closed_at DESC) WHERE id_buyer IS NOT NULL;
