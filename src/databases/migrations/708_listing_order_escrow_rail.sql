-- 708 — Venda da Vitrine do condomínio/bairro no trilho de custódia (Projeto A, fatia A11).
--
-- Quando a rota de `community_listing_order` em tb_payment_route vira `asaas_escrow`, a compra nova é cobrada por
-- Pix NA SUBCONTA de quem vende, com split da taxa da plataforma, e fica em garantia (tb_escrow_hold) até o
-- EscrowGuard liberar. Nada de repasse com holdback (tb_community_listing_payout): o dinheiro não passa pela conta
-- da empresa. O pedido guarda em qual trilho nasceu; confirmar, estornar e contestar leem daqui, nunca da rota.
--
--  • payment_rail: 'legacy' (como sempre) | 'asaas_escrow'.
--  • pix_payload: o "copia e cola" do Pix (a página da fatura vai no checkout_url que já existe).
--  • buyer_document: CPF/CNPJ de quem paga (o Pix da subconta exige).
--  • No trilho novo a entrega "+R$3" NÃO entra no Pix do vendedor (é dinheiro do entregador, que ainda nem existe
--    na hora da compra): o chamado de entrega abre sem pagamento e é cobrado no aceite, pelo fluxo da entrega.
--  • Rota da Vitrine: mínimo de R$ 10 (D10 — a tarifa do Pix é fixa; abaixo disso é "a combinar" entre vizinhos).
--    Só muda linha que ainda está no trilho antigo com mínimo 0 (o legado não lê o mínimo; nada muda hoje).
--
-- Aditiva e idempotente.

ALTER TABLE public.tb_community_listing_order
  ADD COLUMN IF NOT EXISTS payment_rail   TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS pix_payload    TEXT NULL,
  ADD COLUMN IF NOT EXISTS buyer_document VARCHAR(14) NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_listing_order_payment_rail') THEN
    ALTER TABLE public.tb_community_listing_order ADD CONSTRAINT chk_listing_order_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
END $$;

UPDATE public.tb_payment_route
   SET min_amount_cents = 1000, updated_at = now()
 WHERE flow_type = 'community_listing_order'
   AND rail = 'legacy_mp_holdback'
   AND min_amount_cents = 0;
