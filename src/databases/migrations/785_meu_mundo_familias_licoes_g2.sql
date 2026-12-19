-- 785 — MEU MUNDO: drops por nível do treinador e progresso das lições (G2, decisão do Alex, 2026-12-18).
--
-- 1) tb_mm_loot_family: a PRIMEIRA VEZ que a conta recebeu cada família de drop (comida fraca, fichas,
--    fragmentos, pós de refino; e as dos Domínios: amuleto, personagem, deus, Faísca). O INSERT ... ON
--    CONFLICT DO NOTHING dentro da transação do recibo decide qual recibo é o primeiro; o recibo leva
--    `result.firstFamilies` e o front começa a lição daquela família. Regra das famílias em
--    src/utils/mmItems/catalog/loot.js (familyOf, FAMILY_START).
--    Quem já joga e já tem itens de uma família na mochila não recebe a "primeira vez" dela de novo
--    (preenchido abaixo pelo prefixo do item, a mesma regra de familyOf).
-- 2) tb_mm_lesson: o progresso das lições do guia (Lição travada) no servidor — uma linha por conta ×
--    lição, 'seen' (começou) ou 'done' (aprendeu). GET/POST /meu-mundo/lessons.
-- Idempotente.

CREATE TABLE IF NOT EXISTS public.tb_mm_loot_family (
  id_user UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  family TEXT NOT NULL,
  source TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id_user, family)
);

INSERT INTO public.tb_mm_loot_family (id_user, family, source)
SELECT DISTINCT g.id_user,
       CASE
         WHEN g.item_id LIKE 'ficha\_%' THEN 'tokens'
         WHEN g.item_id LIKE 'po\_ref\_%' THEN 'powders'
         WHEN g.item_id = 'faisca_eter' THEN 'spark'
         WHEN g.item_id LIKE 'frag\_amuleto\_%' THEN 'amulet'
         WHEN g.item_id LIKE 'frag\_personagem\_%' THEN 'character'
         WHEN g.item_id LIKE 'frag\_deus\_%' THEN 'god'
         ELSE 'fragments'
       END,
       'mig785'
  FROM public.tb_mm_gear g
 WHERE g.qty > 0
   AND (g.item_id LIKE 'ficha\_%' OR g.item_id LIKE 'po\_ref\_%' OR g.item_id LIKE 'frag\_%' OR g.item_id = 'faisca_eter')
ON CONFLICT (id_user, family) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.tb_mm_lesson (
  id_user UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  lesson_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'seen' CHECK (state IN ('seen', 'done')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  done_at TIMESTAMPTZ NULL,
  PRIMARY KEY (id_user, lesson_id)
);
