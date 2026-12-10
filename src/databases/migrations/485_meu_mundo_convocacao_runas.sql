-- Runas v2 (F3b): 4º banner "Runas" nas Convocações. CHECK do banner = superset com o MESMO nome
-- (aceita os três antigos + 'runes'). Idempotente: só troca se o CHECK atual ainda não aceita 'runes'.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_mm_gacha_state_banner' AND pg_get_constraintdef(oid) NOT LIKE '%runes%'
  ) THEN
    ALTER TABLE public.tb_mm_gacha_state DROP CONSTRAINT chk_mm_gacha_state_banner;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_mm_gacha_state_banner') THEN
    ALTER TABLE public.tb_mm_gacha_state ADD CONSTRAINT chk_mm_gacha_state_banner
      CHECK (banner IN ('weapons', 'protections', 'characters', 'runes'));
  END IF;
END $$;
