-- 744 — B8 (Projeto B): afiliados pela regra fiscal (master §12).
--
-- Comissão de afiliado é DESPESA nossa, não intermediação. Pagar pessoa física sem
-- nota obriga a RPA com retenção de INSS/IRRF; por isso a regra é:
--   * comissão em R$ (Pix) só para afiliado com CNPJ (MEI ou empresa) que emite a
--     própria NFS-e — o número da nota fica gravado no lote;
--   * afiliado sem CNPJ recebe a comissão em Gold (1 Gold = R$ 1, arredondado para
--     cima), que não sai em dinheiro.
-- Tudo atrás da chave `afiliados_regra_fiscal`, que nasce DESLIGADA até o contador
-- confirmar. Desligada, o pagamento segue como hoje (Pix manual para qualquer um) e
-- o lote fica marcado `fiscal_rule = 'legacy'`.

-- 1) Lote de pagamento: como foi pago e com que nota.
ALTER TABLE public.tb_affiliate_payout_batch
  ADD COLUMN IF NOT EXISTS payout_method         TEXT NOT NULL DEFAULT 'pix',
  ADD COLUMN IF NOT EXISTS fiscal_rule           TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS payee_doc_kind        TEXT,
  ADD COLUMN IF NOT EXISTS payee_tax_id_snapshot VARCHAR(32),
  ADD COLUMN IF NOT EXISTS gold_amount           INTEGER,
  ADD COLUMN IF NOT EXISTS nfse_number           TEXT,
  ADD COLUMN IF NOT EXISTS nfse_issued_at        DATE,
  ADD COLUMN IF NOT EXISTS nfse_access_key       TEXT,
  ADD COLUMN IF NOT EXISTS nfse_url              TEXT;

ALTER TABLE public.tb_affiliate_payout_batch
  DROP CONSTRAINT IF EXISTS tb_affiliate_payout_batch_method_chk;
ALTER TABLE public.tb_affiliate_payout_batch
  ADD CONSTRAINT tb_affiliate_payout_batch_method_chk
  CHECK (payout_method IN ('pix', 'gold'));

ALTER TABLE public.tb_affiliate_payout_batch
  DROP CONSTRAINT IF EXISTS tb_affiliate_payout_batch_fiscal_rule_chk;
ALTER TABLE public.tb_affiliate_payout_batch
  ADD CONSTRAINT tb_affiliate_payout_batch_fiscal_rule_chk
  CHECK (fiscal_rule IN ('legacy', 'b8'));

ALTER TABLE public.tb_affiliate_payout_batch
  DROP CONSTRAINT IF EXISTS tb_affiliate_payout_batch_doc_kind_chk;
ALTER TABLE public.tb_affiliate_payout_batch
  ADD CONSTRAINT tb_affiliate_payout_batch_doc_kind_chk
  CHECK (payee_doc_kind IS NULL OR payee_doc_kind IN ('cpf', 'cnpj', 'none'));

-- Pela regra B8, Pix PAGO sempre tem CNPJ e número de nota; Gold sempre tem valor.
ALTER TABLE public.tb_affiliate_payout_batch
  DROP CONSTRAINT IF EXISTS tb_affiliate_payout_batch_b8_chk;
ALTER TABLE public.tb_affiliate_payout_batch
  ADD CONSTRAINT tb_affiliate_payout_batch_b8_chk
  CHECK (
    fiscal_rule <> 'b8'
    OR (payout_method = 'gold' AND gold_amount IS NOT NULL AND gold_amount > 0)
    OR (payout_method = 'pix' AND (
          status <> 'PAID'
          OR (payee_doc_kind = 'cnpj' AND nfse_number IS NOT NULL AND nfse_issued_at IS NOT NULL)
       ))
  );

CREATE INDEX IF NOT EXISTS ix_tb_affiliate_payout_batch_paid_method
  ON public.tb_affiliate_payout_batch (paid_at, payout_method)
  WHERE status = 'PAID';

-- 2) Gold: tipo novo na carteira (lista completa da mig 329 + o novo).
ALTER TABLE public.polen_transactions DROP CONSTRAINT IF EXISTS polen_transactions_type_chk;
ALTER TABLE public.polen_transactions
  ADD CONSTRAINT polen_transactions_type_chk CHECK (
    type IN (
      'earn_rewarded_ad', 'earn_purchase_stripe', 'earn_level_up', 'earn_live_gift',
      'earn_community_goal', 'earn_affiliate_commission',
      'spend_profile_activation', 'spend_premium_highlight', 'spend_profile_boost',
      'spend_post_boost', 'spend_clan_highlight', 'spend_manifestation', 'spend_premium',
      'spend_live_gift', 'spend_function_purchase', 'spend_condo_listing_slot',
      'spend_meu_mundo',
      'spend_gold_coupon', 'spend_emerald_conversion', 'redenomination',
      'admin_adjustment', 'refund', 'reversal'
    )
  ) NOT VALID;

-- 3) Chave no Painel de Controle — nasce DESLIGADA.
INSERT INTO public.tb_feature_flag (flag_key, is_enabled, label, description)
VALUES (
  'afiliados_regra_fiscal', FALSE, 'Afiliados: regra fiscal (R$ só com CNPJ + nota)',
  'Ligada: comissão em R$ só para afiliado com MEI/CNPJ que emite NFS-e (número da nota obrigatório para pagar); sem CNPJ recebe em Gold. Desligada: pagamento manual como antes. Ligar só depois do contador confirmar (master §12).'
)
ON CONFLICT (flag_key) DO NOTHING;
