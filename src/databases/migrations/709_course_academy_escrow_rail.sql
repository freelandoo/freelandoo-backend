-- 709 — Cursos e mensalidade da Academia no trilho de custódia (Projeto A, fatia A12).
--
-- Quando a rota de `course_purchase` / `academy_fee` em tb_payment_route vira `asaas_escrow`, a compra nova é
-- cobrada por Pix NA SUBCONTA de quem vende (dono do curso / dono da academia), com split da comissão da
-- plataforma, e fica em garantia (tb_escrow_hold) até o EscrowGuard liberar. Nada de repasse com holdback
-- (tb_academy_payout, PIX manual do admin): o dinheiro não passa pela conta da empresa. A linha guarda em qual
-- trilho nasceu; confirmar e estornar leem daqui, nunca da rota.
--
--  • course_enrollments.payment_rail: em que trilho a matrícula ATUAL foi paga ('legacy' | 'asaas_escrow').
--    No trilho novo não existe linha "pendente": a intenção de pagamento é o pedido, e a matrícula nasce no
--    pagamento. A garantia é por COMPRA (source_id = id da intenção, que também fica em stripe_session_id),
--    porque a matrícula reabre na recompra depois de um estorno.
--  • tb_academy_fee_order.payment_rail / pix_payload: o pedido de mensalidade já nasce antes da rede; o Pix
--    da subconta do dono da academia usa o CPF do vínculo do aluno (tb_academy_member.cpf).
--  • Rotas: mínimo de R$ 10 (a tarifa do Pix é fixa). Só muda linha que ainda está no trilho antigo com mínimo 0
--    (o legado não lê o mínimo; nada muda hoje).
--
-- Aditiva e idempotente.

ALTER TABLE public.course_enrollments
  ADD COLUMN IF NOT EXISTS payment_rail TEXT NOT NULL DEFAULT 'legacy';

ALTER TABLE public.tb_academy_fee_order
  ADD COLUMN IF NOT EXISTS payment_rail TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS pix_payload  TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_course_enrollment_payment_rail') THEN
    ALTER TABLE public.course_enrollments ADD CONSTRAINT chk_course_enrollment_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_academy_fee_order_payment_rail') THEN
    ALTER TABLE public.tb_academy_fee_order ADD CONSTRAINT chk_academy_fee_order_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS ix_course_enrollments_session
  ON public.course_enrollments (stripe_session_id)
  WHERE stripe_session_id IS NOT NULL;

UPDATE public.tb_payment_route
   SET min_amount_cents = 1000, updated_at = now()
 WHERE flow_type IN ('course_purchase', 'academy_fee')
   AND rail = 'legacy_mp_holdback'
   AND min_amount_cents = 0;
