-- 741 — Corrige a 740: id de usuário na plataforma é UUID (tb_user.id_user), não BIGINT.
--
-- Colunas afetadas: tb_fin_ledger.buyer_user_id, tb_payment_route.updated_by,
-- tb_tax_profile.created_by, tb_tax_month.updated_by. Quando esta migration
-- roda, nada grava nelas ainda (o gancho do livro é a B2 e o painel é a B3):
-- a trava abaixo recusa se houver valor, em vez de jogar dado fora.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.tb_fin_ledger WHERE buyer_user_id IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.tb_payment_route WHERE updated_by IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.tb_tax_profile WHERE created_by IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.tb_tax_month WHERE updated_by IS NOT NULL) THEN
    RAISE EXCEPTION 'mig 741: há ids BIGINT gravados; converter à mão antes';
  END IF;
END $$;

-- ALTER TYPE reescreve a tabela sem disparar as triggers de linha do livro.
ALTER TABLE public.tb_fin_ledger    ALTER COLUMN buyer_user_id TYPE UUID USING NULL::uuid;
ALTER TABLE public.tb_payment_route ALTER COLUMN updated_by    TYPE UUID USING NULL::uuid;
ALTER TABLE public.tb_tax_profile   ALTER COLUMN created_by    TYPE UUID USING NULL::uuid;
ALTER TABLE public.tb_tax_month     ALTER COLUMN updated_by    TYPE UUID USING NULL::uuid;
