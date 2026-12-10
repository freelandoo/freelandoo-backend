-- 490 — Meu Mundo: venda de personagens por R$ (10/12/2026, fatia V2). Sem pagamento ainda (checkout = V4).
--
--  • tb_mm_market_listing ganha a MOEDA: 'marks' (o mercado virtual do F7, padrão) ou 'brl' (a aba "Meus
--    personagens à venda" da plataforma games). Em R$ o preço fica em centavos em price_cents (price guarda o
--    mesmo número, para o CHECK antigo continuar valendo) e fee = taxa da plataforma.
--    O índice único de anúncio ABERTO por personagem (ux_mm_market_listing_open) não muda: assim um personagem
--    nunca está nos dois mercados ao mesmo tempo, e a trava `listed` de descongelar/misturar vale para os dois.
--  • tb_mm_character_trade: o REGISTRO DE COMPRA E VENDA (certidão), APPEND-ONLY. Um trigger recusa UPDATE,
--    DELETE e TRUNCATE. Os ids de quem vende e de quem compra ficam aqui, mas nunca saem na certidão pública
--    (lá só o apelido do jogo, a data, o tipo e o valor). Sem FK (personagem e contas): apagar uma conta não pode
--    precisar mexer no histórico.
-- Aditiva e idempotente.

ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'marks';
ALTER TABLE public.tb_mm_market_listing ADD COLUMN IF NOT EXISTS price_cents INTEGER NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_mm_market_listing_currency') THEN
    ALTER TABLE public.tb_mm_market_listing
      ADD CONSTRAINT chk_mm_market_listing_currency CHECK (
        currency IN ('marks', 'brl')
        AND (currency = 'marks' OR (price_cents IS NOT NULL AND price_cents > 0 AND price = price_cents))
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS ix_mm_market_listing_brl
  ON public.tb_mm_market_listing (species, price_cents) WHERE status = 'open' AND currency = 'brl';

CREATE TABLE IF NOT EXISTS public.tb_mm_character_trade (
  id_trade UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_character UUID NOT NULL,
  kind TEXT NOT NULL,
  id_from UUID NULL,
  id_to UUID NULL,
  currency TEXT NOT NULL,
  -- Marcos (currency 'marks') ou centavos (currency 'brl')
  price INTEGER NOT NULL DEFAULT 0,
  id_listing UUID NULL,
  id_order UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_mm_character_trade_kind CHECK (kind IN ('sale', 'refund', 'admin')),
  CONSTRAINT chk_mm_character_trade_currency CHECK (currency IN ('marks', 'brl')),
  CONSTRAINT chk_mm_character_trade_price CHECK (price >= 0)
);

CREATE INDEX IF NOT EXISTS ix_mm_character_trade_char
  ON public.tb_mm_character_trade (id_character, created_at);

CREATE OR REPLACE FUNCTION public.fn_mm_character_trade_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'tb_mm_character_trade é append-only (% recusado)', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mm_character_trade_append_only ON public.tb_mm_character_trade;
CREATE TRIGGER trg_mm_character_trade_append_only
  BEFORE UPDATE OR DELETE ON public.tb_mm_character_trade
  FOR EACH ROW EXECUTE FUNCTION public.fn_mm_character_trade_append_only();

DROP TRIGGER IF EXISTS trg_mm_character_trade_no_truncate ON public.tb_mm_character_trade;
CREATE TRIGGER trg_mm_character_trade_no_truncate
  BEFORE TRUNCATE ON public.tb_mm_character_trade
  FOR EACH STATEMENT EXECUTE FUNCTION public.fn_mm_character_trade_append_only();
