-- 704 — Venda de personagens do Meu Mundo por R$: garantia no jogo e antifraude (Projeto A, fatia A7).
--
--  • tb_mm_char_order ganha o status 'chargeback': estorno que chega DEPOIS de a garantia ter liberado o dinheiro
--    (MED tardio). O personagem fica com o comprador, TRAVADO (`lockedDispute`), até o admin decidir.
--    O CHECK é refeito como superset do da mig 703 (mesmo nome).
--  • tb_mm_market_listing ganha a revisão manual da D13: preço acima de 3× a mediana da espécie nasce
--    `review_status = 'pending'` (não pode ser comprado) até o admin aprovar ou recusar.
--  • Índice do pedido por personagem: a trava de garantia é lida em cada descongelar/misturar/anunciar.
-- Aditiva e idempotente.

DO $$
BEGIN
  ALTER TABLE public.tb_mm_char_order DROP CONSTRAINT IF EXISTS chk_mm_char_order_status;
  ALTER TABLE public.tb_mm_char_order ADD CONSTRAINT chk_mm_char_order_status
    CHECK (status IN ('pending', 'paid', 'expired', 'canceled', 'refunded_late', 'refunded', 'chargeback'));
END $$;

CREATE INDEX IF NOT EXISTS ix_mm_char_order_character ON public.tb_mm_char_order (id_character, status);
CREATE INDEX IF NOT EXISTS ix_mm_char_order_seller_paid ON public.tb_mm_char_order (id_seller, paid_at) WHERE paid_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_mm_char_order_buyer_paid ON public.tb_mm_char_order (id_buyer, paid_at) WHERE paid_at IS NOT NULL;

ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS review_status TEXT NULL;
ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS review_median_cents INTEGER NULL;
ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS reviewed_by UUID NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_mm_market_listing_review') THEN
    ALTER TABLE public.tb_mm_market_listing ADD CONSTRAINT chk_mm_market_listing_review
      CHECK (review_status IS NULL OR review_status IN ('pending', 'approved'));
  END IF;
END $$;
