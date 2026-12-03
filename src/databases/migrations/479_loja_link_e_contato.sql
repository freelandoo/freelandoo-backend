-- 479 — A Loja vira vitrine: produto por LINK (afiliado) ou "tenho comigo" (contato).
--
-- Decisão do Alex (2026-12-03): por enquanto a Loja não cobra nada e a
-- Freelandoo não ganha nada com ela. Dois jeitos de anunciar:
--   own  → o vendedor tem o produto (novo ou usado); quem se interessa fala com
--          ele pelas mensagens e os dois combinam pagamento e entrega;
--   link → link de produto de outra loja (de afiliado ou não); o comprador
--          compra LÁ, pelo link que o vendedor colou.
--   sale → o checkout pelo Mercado Pago de antes. Fica no CHECK para o caminho
--          poder voltar, mas nenhum produto nasce assim e o cliente não escolhe.
--
-- Todo produto que já existe vira `own` (contato): o checkout sai junto.

ALTER TABLE public.tb_profile_product
  ADD COLUMN IF NOT EXISTS listing_kind TEXT NOT NULL DEFAULT 'own';

ALTER TABLE public.tb_profile_product
  ADD COLUMN IF NOT EXISTS external_url TEXT;

ALTER TABLE public.tb_profile_product
  ADD COLUMN IF NOT EXISTS external_store TEXT;

-- Quando o preço de um produto por link foi lido (ou digitado). A loja muda o
-- preço sem avisar: a vitrine diz "preço visto em DD/MM", nunca "o preço".
ALTER TABLE public.tb_profile_product
  ADD COLUMN IF NOT EXISTS price_seen_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tb_profile_product_listing_kind_check'
  ) THEN
    ALTER TABLE public.tb_profile_product
      ADD CONSTRAINT tb_profile_product_listing_kind_check
      CHECK (listing_kind IN ('sale', 'own', 'link'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tb_profile_product_link_url_check'
  ) THEN
    ALTER TABLE public.tb_profile_product
      ADD CONSTRAINT tb_profile_product_link_url_check
      CHECK (listing_kind <> 'link' OR external_url IS NOT NULL);
  END IF;
END $$;
