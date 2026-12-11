-- 712 — Vaquinha (doação avulsa) e Bolsa patrocínio (mensal) no trilho de custódia (Projeto A, fatia A14b).
--
-- Com a rota no trilho `asaas_escrow`, o dinheiro vai direto para a SUBCONTA de quem criou a vaquinha/bolsa, com
-- split da taxa da plataforma (vaquinha_settings.platform_fee_percent, travada na doação/no patrocínio), e fica em
-- garantia (tb_escrow_hold) até o EscrowGuard liberar. Nada de repasse com holdback (tb_vaquinha_payout): o
-- dinheiro não passa pela conta da empresa. A linha guarda em qual trilho nasceu; confirmar e estornar leem daqui.
--
--  • Doação avulsa: rota NOVA `vaquinha_donation` (até aqui a doação avulsa não tinha rota própria; o patrocínio
--    mensal é `vaquinha_sponsorship`). Nasce no trilho antigo com mínimo R$ 10 — nada muda hoje.
--  • Patrocínio mensal: assinatura Pix na subconta do dono (como a comunidade paga, mig 710). Cada mês pago vira
--    uma doação paga (id do pagamento do gateway em stripe_invoice_id, que já é único) com garantia própria.
--    asaas_subscription_id único; seller_user_id = o dono quando nasceu; platform_fee_cents = o split travado.
--  • Rota `vaquinha_sponsorship`: mínimo R$ 10 só se ainda 0 e no trilho antigo.
--
-- ⚠️ Aviso ao B: tb_payment_route ganha a linha `vaquinha_donation` (INTERMEDIATION, trilho antigo).
-- Aditiva e idempotente.

ALTER TABLE public.tb_vaquinha_donation
  ADD COLUMN IF NOT EXISTS payment_rail TEXT NOT NULL DEFAULT 'legacy';

ALTER TABLE public.tb_vaquinha_sponsorship
  ADD COLUMN IF NOT EXISTS payment_rail          TEXT   NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS asaas_subscription_id TEXT   NULL,
  ADD COLUMN IF NOT EXISTS seller_user_id        UUID   NULL,
  ADD COLUMN IF NOT EXISTS platform_fee_cents    BIGINT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_vaquinha_donation_payment_rail') THEN
    ALTER TABLE public.tb_vaquinha_donation ADD CONSTRAINT chk_vaquinha_donation_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_vaquinha_sponsorship_payment_rail') THEN
    ALTER TABLE public.tb_vaquinha_sponsorship ADD CONSTRAINT chk_vaquinha_sponsorship_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_vaquinha_sponsorship_asaas_sub
  ON public.tb_vaquinha_sponsorship (asaas_subscription_id)
  WHERE asaas_subscription_id IS NOT NULL;

INSERT INTO public.tb_payment_route (flow_type, rail, revenue_stream, platform_fee_percent, min_amount_cents, max_amount_cents)
VALUES ('vaquinha_donation', 'legacy_mp_holdback', 'INTERMEDIATION', 0, 1000, NULL)
ON CONFLICT (flow_type) DO NOTHING;

UPDATE public.tb_payment_route
   SET min_amount_cents = 1000, updated_at = now()
 WHERE flow_type = 'vaquinha_sponsorship'
   AND rail = 'legacy_mp_holdback'
   AND min_amount_cents = 0;
