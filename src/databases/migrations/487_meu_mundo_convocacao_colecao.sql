-- 487 — Meu Mundo: Runas v2 F6 (09/12/2026) — INVOCAÇÃO E COLEÇÃO.
--
--  • Personagem despertado por fragmentos no Laboratório (MeuMundoCharacterService.summon) passa a nascer com a
--    origem própria 'summon' (antes caía em 'prize'), e a entrega dele com a fonte 'summon'.
--  • summon_series: o número de série DA ESPÉCIE entre os convocados ("Íris nº 3"), dado uma vez no despertar
--    (lock por espécie no serviço) e nunca reescrito; a certidão mostra. Os já despertados antes desta migration
--    ficam como estão (origem 'prize', sem série): não se reescreve história de jogador.
-- Aditiva e idempotente: CHECK superset com o mesmo nome.

ALTER TABLE public.tb_mm_character DROP CONSTRAINT IF EXISTS chk_mm_character_origin;
ALTER TABLE public.tb_mm_character
  ADD CONSTRAINT chk_mm_character_origin CHECK (origin IN ('hospede', 'heir', 'skin', 'fusion', 'prize', 'market', 'gift', 'admin_test', 'lab', 'summon'));

ALTER TABLE public.tb_mm_character_grant DROP CONSTRAINT IF EXISTS chk_mm_character_grant_source;
ALTER TABLE public.tb_mm_character_grant
  ADD CONSTRAINT chk_mm_character_grant_source CHECK (source IN ('skin', 'prize', 'gift', 'admin_test', 'lab', 'summon'));

ALTER TABLE public.tb_mm_character ADD COLUMN IF NOT EXISTS summon_series INTEGER NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_mm_character_summon_series
  ON public.tb_mm_character (species, summon_series) WHERE summon_series IS NOT NULL;
