-- 706 — Loja e carrinho no trilho de custódia (Projeto A, fatia A9).
--
-- Quando a rota de `profile_product_order` / `store_cart` em tb_payment_route vira `asaas_escrow`, o pedido novo
-- é cobrado por Pix NA SUBCONTA do vendedor, com split da comissão, e fica em garantia (tb_escrow_hold) até o
-- EscrowGuard liberar. O pedido guarda em qual trilho nasceu: o confirmador, o estorno e o expirar leem daqui,
-- nunca da rota de agora (a rota pode mudar com pedido em voo; o legado termina os pedidos antigos — D2).
--
--  • payment_rail: 'legacy' (Mercado Pago + saldo com holdback, como sempre) | 'asaas_escrow'.
--  • pay_url / pix_payload: a página e o "copia e cola" do Pix, para mostrar de novo sem ir ao gateway.
--  • tb_store_cart.buyer_document: o carrinho aceita convidado; no trilho novo o Pix exige CPF/CNPJ de quem paga.
--  • tb_escrow_hold.buyer_user_id passa a aceitar NULL: comprador convidado do carrinho (sem conta). Ele não abre
--    contestação pelo app; a garantia segue valendo e o admin decide pela fila.
--  • Rotas da Loja: mínimo de R$ 10 (D10 — a tarifa do Pix é fixa). Só muda linha que ainda está no trilho antigo
--    com mínimo 0 (o legado não lê o mínimo; nada muda para quem compra hoje).
--
-- Aditiva e idempotente.

ALTER TABLE public.tb_profile_product_order
  ADD COLUMN IF NOT EXISTS payment_rail TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS pay_url      TEXT NULL,
  ADD COLUMN IF NOT EXISTS pix_payload  TEXT NULL;

ALTER TABLE public.tb_store_cart
  ADD COLUMN IF NOT EXISTS payment_rail   TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS buyer_document VARCHAR(14) NULL,
  ADD COLUMN IF NOT EXISTS pix_payload    TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_profile_product_order_payment_rail') THEN
    ALTER TABLE public.tb_profile_product_order ADD CONSTRAINT chk_profile_product_order_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_store_cart_payment_rail') THEN
    ALTER TABLE public.tb_store_cart ADD CONSTRAINT chk_store_cart_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_profile_product_order_escrow_pi
  ON public.tb_profile_product_order (stripe_payment_intent_id)
  WHERE payment_rail = 'asaas_escrow';

ALTER TABLE public.tb_escrow_hold ALTER COLUMN buyer_user_id DROP NOT NULL;

UPDATE public.tb_payment_route
   SET min_amount_cents = 1000, updated_at = now()
 WHERE flow_type IN ('profile_product_order', 'store_cart')
   AND rail = 'legacy_mp_holdback'
   AND min_amount_cents = 0;
