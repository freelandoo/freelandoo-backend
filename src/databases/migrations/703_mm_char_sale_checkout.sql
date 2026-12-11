-- 703 — Venda de personagens do Meu Mundo por R$: checkout no trilho de custódia (Projeto A, fatia A6).
--
--  • Reserva de 30 min NO PRÓPRIO ANÚNCIO (continua status 'open'): reserved_order/reserved_by/reserved_until.
--    Ficar em 'open' mantém, sem mexer em nada, o índice único de anúncio aberto e a trava `listed` de
--    descongelar/misturar. Reserva vencida (reserved_until < agora) conta como livre; o próximo comprador
--    toma o lugar e o pedido antigo vira 'expired'.
--  • tb_mm_char_order: o PEDIDO nasce antes da rede. Pago fora do prazo (ou o anúncio já não é dele) =
--    estornado na hora ('refunded_late'). Pago dentro = entrega + garantia (tb_escrow_hold, flow 'mm_char_sale').
--  • tb_mm_character_owner ganha o motivo 'sale' (troca de dono por venda em R$; o F7 em Marcos segue 'market').
-- Aditiva e idempotente.

ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS reserved_order UUID NULL;
ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS reserved_by UUID NULL;
ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS reserved_until TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS public.tb_mm_char_order (
  id_order           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_listing         UUID NOT NULL,
  id_character       UUID NOT NULL,
  id_seller          UUID NOT NULL,
  id_buyer           UUID NOT NULL,
  price_cents        INTEGER NOT NULL,
  platform_fee_cents INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'pending',
  id_payment_intent  UUID NULL,
  asaas_payment_id   TEXT NULL,
  pix_payload        TEXT NULL,
  expires_at         TIMESTAMPTZ NOT NULL,
  paid_at            TIMESTAMPTZ NULL,
  closed_at          TIMESTAMPTZ NULL,
  last_error         TEXT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_mm_char_order_status CHECK (status IN ('pending', 'paid', 'expired', 'canceled', 'refunded_late', 'refunded')),
  CONSTRAINT chk_mm_char_order_amounts CHECK (price_cents > 0 AND platform_fee_cents >= 0 AND platform_fee_cents < price_cents)
);

CREATE INDEX IF NOT EXISTS ix_mm_char_order_buyer ON public.tb_mm_char_order (id_buyer, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_mm_char_order_seller ON public.tb_mm_char_order (id_seller, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_mm_char_order_listing ON public.tb_mm_char_order (id_listing);
CREATE UNIQUE INDEX IF NOT EXISTS ux_mm_char_order_payment ON public.tb_mm_char_order (asaas_payment_id) WHERE asaas_payment_id IS NOT NULL;

DO $$
BEGIN
  ALTER TABLE public.tb_mm_character_owner DROP CONSTRAINT IF EXISTS chk_mm_character_owner_reason;
  ALTER TABLE public.tb_mm_character_owner ADD CONSTRAINT chk_mm_character_owner_reason
    CHECK (reason IN ('origin', 'market', 'prize', 'gift', 'admin', 'sale', 'refund'));
END $$;
