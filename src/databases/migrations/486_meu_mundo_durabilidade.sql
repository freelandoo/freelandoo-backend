-- Runas v2, F5: afiação (só arma) e estrutura de cada cópia de equipamento, 0–100.
-- Só a luta conferida gasta (o servidor calcula no fechamento); nada gasta por tempo.
-- Aditiva e idempotente: toda cópia que já existe começa em 100.

ALTER TABLE public.tb_mm_gear_instance ADD COLUMN IF NOT EXISTS edge NUMERIC(5,2) NOT NULL DEFAULT 100;
ALTER TABLE public.tb_mm_gear_instance ADD COLUMN IF NOT EXISTS wear NUMERIC(5,2) NOT NULL DEFAULT 100;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_mm_instance_edge') THEN
    ALTER TABLE public.tb_mm_gear_instance ADD CONSTRAINT chk_mm_instance_edge CHECK (edge BETWEEN 0 AND 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_mm_instance_wear') THEN
    ALTER TABLE public.tb_mm_gear_instance ADD CONSTRAINT chk_mm_instance_wear CHECK (wear BETWEEN 0 AND 100);
  END IF;
END $$;
