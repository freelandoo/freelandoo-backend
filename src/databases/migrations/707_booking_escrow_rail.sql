-- 707 — Sinal do agendamento no trilho de custódia (Projeto A, fatia A10).
--
-- Quando a rota de `booking_deposit` em tb_payment_route vira `asaas_escrow`, o sinal novo é cobrado por Pix NA
-- SUBCONTA do profissional, com split da taxa da plataforma (+ afiliado), e fica em garantia (tb_escrow_hold) até o
-- EscrowGuard liberar. Nada de repasse com holdback (tb_booking_payout): o dinheiro não passa pela conta da empresa.
-- A reserva guarda em qual trilho nasceu; confirmar, estornar e repassar leem daqui, nunca da rota de agora.
--
--  • payment_rail: 'legacy' (como sempre) | 'asaas_escrow'.
--  • pay_url / pix_payload: a página e o "copia e cola" do Pix, para mostrar de novo sem ir ao gateway.
--  • client_document: CPF/CNPJ de quem paga (o Pix da subconta exige; convidado informa na hora).
--  • Rota do sinal: mínimo de R$ 10 (D10 — a tarifa do Pix é fixa). Só muda linha que ainda está no trilho antigo
--    com mínimo 0 (o legado não lê o mínimo; nada muda para quem agenda hoje).
--
-- Aditiva e idempotente.

ALTER TABLE public.tb_profile_bookings
  ADD COLUMN IF NOT EXISTS payment_rail    TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS pay_url         TEXT NULL,
  ADD COLUMN IF NOT EXISTS pix_payload     TEXT NULL,
  ADD COLUMN IF NOT EXISTS client_document VARCHAR(14) NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_profile_bookings_payment_rail') THEN
    ALTER TABLE public.tb_profile_bookings ADD CONSTRAINT chk_profile_bookings_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
END $$;

UPDATE public.tb_payment_route
   SET min_amount_cents = 1000, updated_at = now()
 WHERE flow_type = 'booking_deposit'
   AND rail = 'legacy_mp_holdback'
   AND min_amount_cents = 0;
