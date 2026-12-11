-- 702 — Pagamentos, trilho de custódia (Projeto A, fatia A5, 11/12/2026): LIBERAÇÃO no dia 8 e CONTESTAÇÃO.
--
--  • tb_escrow_hold ganha o que a contestação e a varredura precisam:
--      - resposta do vendedor (prazo de 48 h a partir da abertura; quem decide é o admin);
--      - decisão do admin (RELEASE = liberar ao vendedor, REFUND = devolver ao comprador) gravada ANTES da ordem ao
--        gateway: se o gateway falhar, a decisão fica e a varredura do EscrowGuard executa de novo;
--      - tentativas da ordem ao gateway (quantas, quando, último erro) — garantia vencida que não libera aparece na
--        fila do admin em vez de sumir num log;
--      - carimbos dos alertas (D-1 sem decisão; perto do vencimento da garantia no gateway), para avisar uma vez só.
--  • tb_notification: três tipos novos (superset da lista da mig 338, mesmo nome de constraint, NOT VALID como lá).
--
-- Aditiva e idempotente.

ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS seller_response_due_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS seller_response TEXT NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS seller_responded_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS decision TEXT NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS decision_note TEXT NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS last_error TEXT NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS alert_d1_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_escrow_hold ADD COLUMN IF NOT EXISTS alert_expiry_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_escrow_hold_decision') THEN
    ALTER TABLE public.tb_escrow_hold ADD CONSTRAINT chk_escrow_hold_decision CHECK (
      (decision IS NULL AND decided_at IS NULL)
      OR (decision IN ('RELEASE','REFUND') AND decided_at IS NOT NULL AND resolved_by IS NOT NULL)
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_escrow_hold_response') THEN
    ALTER TABLE public.tb_escrow_hold ADD CONSTRAINT chk_escrow_hold_response CHECK (
      (seller_response IS NULL) = (seller_responded_at IS NULL)
    );
  END IF;
END $$;

-- A fila do admin: contestações abertas e garantias que não andaram.
CREATE INDEX IF NOT EXISTS ix_escrow_hold_queue ON public.tb_escrow_hold (status, release_at)
  WHERE status = 'DISPUTED' OR attempts > 0;

ALTER TABLE public.tb_notification
  DROP CONSTRAINT IF EXISTS tb_notification_type_chk;

ALTER TABLE public.tb_notification
  ADD CONSTRAINT tb_notification_type_chk
  CHECK (type IN (
    'like_received',
    'comment_received',
    'follow_received',
    'message_received',
    'supervised_message_received',
    'parental_permission_request',
    'product_request_new',
    'product_response_new',
    'product_sale',
    'course_sale',
    'booking_received',
    'service_response_received',
    'chamado_match',
    'affiliate_commission_released',
    'subscription_expiring',
    'premium_expiring',
    'manifestation_expiring',
    'live_started',
    'clan_invite',
    'clan_member_joined',
    'live_gift_received',
    'condo_claim_pending',
    'condo_claim_resolved',
    'condo_notice_received',
    'condo_poll_opened',
    'residence_claim_pending',
    'residence_recognized',
    'residence_contested',
    'residence_proof_requested',
    'residence_ended',
    'condo_family_request',
    'condo_dispute_opened',
    'condo_dispute_decided',
    'condo_proof_submitted',
    'whatsapp_quality_alert',
    'delivery_opened',
    'delivery_accepted',
    'delivery_delivered',
    'delivery_confirmed',
    'delivery_canceled',
    'listing_order_new',
    'listing_order_paid',
    'listing_order_confirmed',
    'listing_order_disputed',
    'listing_order_resolved',
    -- atendente de IA: a cota acabou (263)
    'ai_quota_reached',
    -- delivery por peso: chegou uma contraproposta (266)
    'delivery_proposal',
    -- mensalidade da academia paga pela Freelandoo (310)
    'academy_fee_paid',
    -- feed de boletos (338)
    'debt_bill_claimed',
    'debt_bill_confirmed',
    'debt_bill_reviewed',
    'debt_proof_rejected',
    -- garantia de 8 dias: contestação aberta, respondida, decidida (702)
    'escrow_dispute_opened',
    'escrow_dispute_answered',
    'escrow_dispute_decided'
  )) NOT VALID;
