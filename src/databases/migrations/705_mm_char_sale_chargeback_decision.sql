-- 705 — Venda de personagens do Meu Mundo por R$: decisão do admin sobre o estorno tardio (Projeto A, fatia A8).
--
--  • Pedido em 'chargeback' (estorno depois de a garantia liberar o dinheiro) sai da trava por decisão do admin:
--      'chargeback_returned' = o personagem volta ao vendedor (troca 'admin' no registro, nada apagado);
--      'chargeback_kept'     = o personagem fica com o comprador e destrava.
--    O CHECK é refeito como superset do da mig 704 (mesmo nome).
--  • Quem decidiu e quando ficam no pedido.
-- Aditiva e idempotente.

DO $$
BEGIN
  ALTER TABLE public.tb_mm_char_order DROP CONSTRAINT IF EXISTS chk_mm_char_order_status;
  ALTER TABLE public.tb_mm_char_order ADD CONSTRAINT chk_mm_char_order_status
    CHECK (status IN ('pending', 'paid', 'expired', 'canceled', 'refunded_late', 'refunded', 'chargeback',
                      'chargeback_returned', 'chargeback_kept'));
END $$;

ALTER TABLE public.tb_mm_char_order ADD COLUMN IF NOT EXISTS decided_by UUID NULL;
ALTER TABLE public.tb_mm_char_order ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS ix_mm_char_order_buyer ON public.tb_mm_char_order (id_buyer, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_mm_char_order_seller ON public.tb_mm_char_order (id_seller, created_at DESC);
