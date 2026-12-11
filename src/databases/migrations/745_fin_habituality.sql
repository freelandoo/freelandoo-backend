-- 745 — Projeto B, fatia B9 (master §11): alerta de HABITUALIDADE do vendedor pessoa física.
--
-- Quem vende por R$ na plataforma como pessoa física (CPF) e passa de N vendas ou R$ X no mês
-- pode estar exercendo atividade habitual (LC 214/2025, art. 22: a plataforma responde junto
-- quando o vendedor deveria ser contribuinte). O alerta mostra isso ao admin no fechamento do
-- mês e, se ligado, avisa o vendedor de que pode precisar formalizar (MEI).
--
--   tb_fin_habituality_settings  linha única: limites N e X (provisórios até o contador) e se
--                                o vendedor recebe o aviso (nasce DESLIGADO).
--   tb_fin_habituality_alert     um por documento e competência (AAAA-MM); o aviso ao vendedor
--                                sai uma vez só (notified_at).
--   tb_notification              tipo novo 'fiscal_habituality_alert' (lista lida do banco e
--                                acrescentada, para não apagar tipo que outra migration pôs).
--
-- Fonte: tb_fin_ledger (linhas com seller_doc — os fluxos intermediados do Projeto A).

CREATE TABLE IF NOT EXISTS public.tb_fin_habituality_settings (
  id                SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  max_sales_month   INTEGER NOT NULL DEFAULT 10 CHECK (max_sales_month >= 1),
  max_amount_cents  BIGINT  NOT NULL DEFAULT 200000 CHECK (max_amount_cents >= 100),
  notify_seller     BOOLEAN NOT NULL DEFAULT false,
  needs_accountant  BOOLEAN NOT NULL DEFAULT true,
  updated_by        UUID NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO public.tb_fin_habituality_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.tb_fin_habituality_alert (
  id_alert        BIGSERIAL PRIMARY KEY,
  seller_doc      TEXT NOT NULL CHECK (seller_doc ~ '^[0-9]{11}$'),
  competence      CHAR(7) NOT NULL CHECK (competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  seller_user_id  UUID NULL,
  sales           INTEGER NOT NULL,
  gross_cents     BIGINT NOT NULL,
  reasons         TEXT[] NOT NULL,
  max_sales_month INTEGER NOT NULL,
  max_amount_cents BIGINT NOT NULL,
  notified_at     TIMESTAMPTZ NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_fin_habituality_alert UNIQUE (seller_doc, competence)
);
CREATE INDEX IF NOT EXISTS ix_fin_habituality_alert_month ON public.tb_fin_habituality_alert (competence);

-- Para agrupar o livro por documento sem varrer o mês inteiro por vendedor.
CREATE INDEX IF NOT EXISTS ix_fin_ledger_seller_doc ON public.tb_fin_ledger (occurred_at) WHERE seller_doc IS NOT NULL;

-- Tipo novo de notificação, acrescentado à lista que já está no banco.
DO $$
DECLARE def TEXT;
BEGIN
  IF to_regclass('public.tb_notification') IS NULL THEN RETURN; END IF;
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conname = 'tb_notification_type_chk' AND conrelid = 'public.tb_notification'::regclass;
  IF def IS NULL OR position('fiscal_habituality_alert' IN def) > 0 THEN RETURN; END IF;
  IF position('ARRAY[' IN def) = 0 THEN
    RAISE EXCEPTION 'tb_notification_type_chk sem ARRAY[...] (%): ajustar a mig 745', def;
  END IF;
  def := regexp_replace(def, '\s*NOT VALID\s*$', '');
  def := regexp_replace(def, 'ARRAY\[', 'ARRAY[''fiscal_habituality_alert'', ');
  ALTER TABLE public.tb_notification DROP CONSTRAINT tb_notification_type_chk;
  EXECUTE 'ALTER TABLE public.tb_notification ADD CONSTRAINT tb_notification_type_chk ' || def || ' NOT VALID';
END $$;
