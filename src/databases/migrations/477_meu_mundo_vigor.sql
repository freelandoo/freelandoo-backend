-- 477 — MEU MUNDO 3D (2026-12-03): VIGOR, os pontos de HP que os minijogos dão.
--
-- Regra do Alex: cada minijogo dá dois status e todos juntos cobrem todos, até o HP. O HP da
-- Ficha vinha só de personagem + nível + equipamento; agora soma o VIGOR (1 ponto = +1 de vida
-- máxima na luta, conferida pelo servidor). Atributo de prática como os outros
-- (utils/meuMundoLife.js ATTR: piso 60% do pico, cai 5/dia sem praticar); todos começam em 0.
-- Status dos minijogos: utils/meuMundoAdventure.js MINIGAME_STATS (R9).

ALTER TABLE public.tb_mm_character ADD COLUMN IF NOT EXISTS vigor DOUBLE PRECISION NOT NULL DEFAULT 0;
UPDATE public.tb_mm_character
   SET attr_peaks = attr_peaks || jsonb_build_object('vigor', 0)
 WHERE attr_peaks IS NOT NULL AND NOT (attr_peaks ? 'vigor');
