-- 710 — Comunidade paga (`community_membership`) no trilho de custódia (Projeto A, fatia A13).
--
-- Quando a rota de `community_membership` em tb_payment_route vira `asaas_escrow`, a mensalidade nova é uma
-- ASSINATURA mensal por Pix emitida NA SUBCONTA do líder, com split da taxa da plataforma. Cada mês pago fica em
-- garantia (tb_escrow_hold, uma por cobrança) até o EscrowGuard liberar. Nada de saldo com holdback: o dinheiro
-- não passa pela conta da empresa. A linha guarda em qual trilho nasceu; renovar, cancelar e estornar leem daqui,
-- nunca da rota.
--
--  • tb_community_member_sub
--      payment_rail          'legacy' | 'asaas_escrow'
--      asaas_subscription_id a assinatura na subconta do líder (as cobranças do mês chegam com ela no webhook)
--      seller_user_id        de quem é a subconta (o líder de quando a assinatura nasceu; troca de líder não a move)
--      platform_fee_cents    a taxa travada na assinatura (vai no split de todo mês)
--      paid_until            até quando o último mês pago vale
--      access_until          cancelada no fim do ciclo: o acesso vale até aqui; a varredura tira o membro depois
--      access_ended_at       a varredura já tirou (ou não precisou tirar) — não repete
--      reminded_due          vencimento do mês para o qual o aviso "sua mensalidade vence" já foi mandado
--  • tb_community_member_payment
--      payment_rail / asaas_payment_id (um pagamento por cobrança; reentrega do webhook não duplica)
--  • Aviso novo: `community_membership_due` (o Pix de todo mês tem de ser pago pela pessoa: sem débito automático).
--  • Rota: mínimo de R$ 10 (a tarifa do Pix é fixa). Só muda linha que ainda está no trilho antigo com mínimo 0
--    (o legado não lê o mínimo; nada muda hoje).
--
-- Aditiva e idempotente.

ALTER TABLE public.tb_community_member_sub
  ADD COLUMN IF NOT EXISTS payment_rail          TEXT        NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS asaas_subscription_id TEXT        NULL,
  ADD COLUMN IF NOT EXISTS seller_user_id        UUID        NULL,
  ADD COLUMN IF NOT EXISTS platform_fee_cents    INT         NULL,
  ADD COLUMN IF NOT EXISTS paid_until            TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS access_until          TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS access_ended_at       TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS reminded_due          DATE        NULL;

ALTER TABLE public.tb_community_member_payment
  ADD COLUMN IF NOT EXISTS payment_rail     TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS asaas_payment_id TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_community_member_sub_payment_rail') THEN
    ALTER TABLE public.tb_community_member_sub ADD CONSTRAINT chk_community_member_sub_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_community_member_payment_payment_rail') THEN
    ALTER TABLE public.tb_community_member_payment ADD CONSTRAINT chk_community_member_payment_payment_rail
      CHECK (payment_rail IN ('legacy', 'asaas_escrow'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_community_member_sub_asaas
  ON public.tb_community_member_sub (asaas_subscription_id)
  WHERE asaas_subscription_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_community_member_payment_asaas
  ON public.tb_community_member_payment (asaas_payment_id)
  WHERE asaas_payment_id IS NOT NULL;

-- A varredura do trilho novo (fim do ciclo, inadimplência, aviso de vencimento).
CREATE INDEX IF NOT EXISTS ix_community_member_sub_escrow_sweep
  ON public.tb_community_member_sub (status, paid_until)
  WHERE payment_rail = 'asaas_escrow';

-- Tipo novo de notificação, acrescentado à lista que já está no banco.
DO $$
DECLARE def TEXT;
BEGIN
  IF to_regclass('public.tb_notification') IS NULL THEN RETURN; END IF;
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conname = 'tb_notification_type_chk' AND conrelid = 'public.tb_notification'::regclass;
  IF def IS NULL OR position('community_membership_due' IN def) > 0 THEN RETURN; END IF;
  IF position('ARRAY[' IN def) = 0 THEN
    RAISE EXCEPTION 'tb_notification_type_chk sem ARRAY[...] (%): ajustar a mig 710', def;
  END IF;
  def := regexp_replace(def, '\s*NOT VALID\s*$', '');
  def := regexp_replace(def, 'ARRAY\[', 'ARRAY[''community_membership_due'', ');
  ALTER TABLE public.tb_notification DROP CONSTRAINT tb_notification_type_chk;
  EXECUTE 'ALTER TABLE public.tb_notification ADD CONSTRAINT tb_notification_type_chk ' || def || ' NOT VALID';
END $$;

UPDATE public.tb_payment_route
   SET min_amount_cents = 1000, updated_at = now()
 WHERE flow_type = 'community_membership'
   AND rail = 'legacy_mp_holdback'
   AND min_amount_cents = 0;
