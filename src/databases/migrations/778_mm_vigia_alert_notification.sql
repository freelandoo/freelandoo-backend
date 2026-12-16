-- Servidores do jogo, fatia S11: o vigia avisa os admins no sino (teto de servidores
-- atingido, falha ao ligar/desligar). Tipo novo acrescentado à lista que já está no
-- banco (mesmo molde da 745/769/776). Idempotente.
DO $$
DECLARE def TEXT;
BEGIN
  IF to_regclass('public.tb_notification') IS NULL THEN RETURN; END IF;
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conname = 'tb_notification_type_chk' AND conrelid = 'public.tb_notification'::regclass;
  IF def IS NULL OR position('mm_vigia_alert' IN def) > 0 THEN RETURN; END IF;
  IF position('ARRAY[' IN def) = 0 THEN
    RAISE EXCEPTION 'tb_notification_type_chk sem ARRAY[...] (%): ajustar a mig 778', def;
  END IF;
  def := regexp_replace(def, '\s*NOT VALID\s*$', '');
  def := regexp_replace(def, 'ARRAY\[', 'ARRAY[''mm_vigia_alert'', ');
  ALTER TABLE public.tb_notification DROP CONSTRAINT tb_notification_type_chk;
  EXECUTE 'ALTER TABLE public.tb_notification ADD CONSTRAINT tb_notification_type_chk ' || def || ' NOT VALID';
END $$;
