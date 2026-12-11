-- 711 — Baú de doação do feed no trilho de custódia (Projeto A, fatia A14a).
--
-- Quando a rota `feed_bau` em tb_payment_route vira `asaas_escrow`, o dinheiro do baú não pode passar pela conta
-- da empresa. Por isso quem RECEBE é sorteado JÁ NA DOAÇÃO (entre quem pode receber baú e tem conta de
-- recebimento aprovada: região → estado → Brasil), e o Pix é emitido NA SUBCONTA dessa pessoa, com split da
-- taxa da doação. Pago = o baú cai no feed dela (surpresa continua: ela só vê o valor ao abrir) + garantia
-- (tb_escrow_hold) + livro SALE. Sem repasse manual (tb_feed_bau_payout) e sem taxa de saque: o saque é da
-- própria subconta. Baú do trilho novo nunca volta ao poço (o dinheiro já é de quem foi sorteado).
--
--  • tb_feed_bau_donation.payment_rail: em que trilho o baú nasceu ('legacy' | 'asaas_escrow'). Confirmar,
--    sortear, varrer, abrir e estornar leem daqui, nunca da rota.
--  • platform_fee_cents: a taxa travada na doação (vai por split). NULL no trilho antigo (calculada ao abrir).
--  • Rota: mínimo de R$ 10 (a tarifa do Pix é fixa). Só muda a linha que ainda está no trilho antigo com
--    mínimo 0 (o legado não lê o mínimo; nada muda hoje).
--
-- Aditiva e idempotente.

ALTER TABLE public.tb_feed_bau_donation
  ADD COLUMN IF NOT EXISTS payment_rail       TEXT   NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS platform_fee_cents BIGINT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_feed_bau_payment_rail') THEN
    ALTER TABLE public.tb_feed_bau_donation ADD CONSTRAINT chk_feed_bau_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
END $$;

-- Quem já tem baú reservado (Pix em aberto) não é sorteado de novo enquanto ele está aberto.
CREATE INDEX IF NOT EXISTS idx_feed_bau_receiver_pending
  ON public.tb_feed_bau_donation (id_receiver, created_at)
  WHERE status = 'pending_payment' AND id_receiver IS NOT NULL;

UPDATE public.tb_payment_route
   SET min_amount_cents = 1000, updated_at = now()
 WHERE flow_type = 'feed_bau'
   AND rail = 'legacy_mp_holdback'
   AND min_amount_cents = 0;
