-- 749 — Entrega da NFS-e ao cliente (Projeto B, fatia B12).
--
-- Quando a emissão automática (B11) deixa a nota ISSUED, o tomador recebe o aviso por dois canais: o chat da
-- Freelandoo (ou, sem conta oficial configurada, as notificações do sistema) e o e-mail cadastrado. Quando a nota
-- vira CANCELED pelo estorno, sai um aviso igual dizendo que foi cancelada.
--
-- Uma linha por (nota, evento, canal): o que já saiu NUNCA sai de novo, e o canal que falhou tenta outra vez na
-- varredura de 5 minutos sem duplicar o outro. Entrega não derruba a emissão: a falha fica aqui, a nota segue ISSUED.

CREATE TABLE IF NOT EXISTS public.tb_fin_nfse_delivery (
  id_nfse           BIGINT NOT NULL REFERENCES public.tb_fin_nfse_queue(id_nfse),
  event             TEXT NOT NULL CHECK (event IN ('ISSUED','CANCELED')),
  channel           TEXT NOT NULL CHECK (channel IN ('chat','email')),
  status            TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED','SKIPPED')),
  via               TEXT CHECK (via IS NULL OR via IN ('inbox','notification','email')),
  recipient_user_id UUID,
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_attempt_at   TIMESTAMPTZ,
  next_attempt_at   TIMESTAMPTZ,
  sent_at           TIMESTAMPTZ,
  error             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id_nfse, event, channel)
);

CREATE INDEX IF NOT EXISTS ix_fin_nfse_delivery_pending
  ON public.tb_fin_nfse_delivery (next_attempt_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS ix_fin_nfse_delivery_recipient
  ON public.tb_fin_nfse_delivery (recipient_user_id);

-- Tipos novos de notificação. Mesma técnica da mig 745: lê a lista atual e acrescenta, mantendo todos os tipos que
-- outras migrations já puseram (fiscal_habituality_alert, community_membership_due, ...).
DO $$
DECLARE def TEXT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conname = 'tb_notification_type_chk' AND conrelid = 'public.tb_notification'::regclass;
  IF def IS NULL OR position('nfse_issued' IN def) > 0 THEN RETURN; END IF;
  IF position('ARRAY[' IN def) = 0 THEN
    RAISE EXCEPTION 'tb_notification_type_chk sem ARRAY[...] (%): ajustar a mig 749', def;
  END IF;
  def := regexp_replace(def, '\s*NOT VALID\s*$', '');
  def := regexp_replace(def, 'ARRAY\[', 'ARRAY[''nfse_issued'', ''nfse_canceled'', ');
  ALTER TABLE public.tb_notification DROP CONSTRAINT tb_notification_type_chk;
  EXECUTE 'ALTER TABLE public.tb_notification ADD CONSTRAINT tb_notification_type_chk ' || def || ' NOT VALID';
END $$;
