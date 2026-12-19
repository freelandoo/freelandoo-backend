-- 784 — MEU MUNDO: curva nova do nível do TREINADOR (G1, decisão do Alex, 2026-12-18).
--
-- Curva antiga: XP para chegar ao nível L = round(400 × (L − 1)^1,05).
-- Curva nova:   XP para chegar ao nível L = 120(L − 1) + 30(L − 1)(L − 2)
--               (custo n → n+1 = 120 + 60(n − 1); regra em src/utils/meuMundoTrainer.js).
-- A tabela do que abre também mudou (utils/meuMundoBuildings.js e meuMundoDomains.js).
--
-- Migração escolhida: NINGUÉM perde nível nem prédio que o nível antigo já abria. Para cada
-- treinador: nível antigo (pela curva antiga) → nível-alvo na tabela nova que mantém TUDO o que
-- estava aberto (e nunca abaixo do nível antigo); o XP sobe até o começo desse nível se ainda
-- não chega lá (quem já passou pela curva nova fica como está). Alvos:
--   1–2 → 2 (Academia)            3 → 3          4 → 4
--   5–7 → 7 (Domínio Floresta)    8–9 → 11 (Igreja, Forja; Cânion)
--   10–12 → 12 (Hall, Laboratório completo)   13+ → o mesmo nível
-- (o mercado de personagens, 10 → 15, não conta: a tela ainda não existe.)
-- Luta na rua e Armeiro da Loja não tinham trava antes: não entram no alvo.
-- Idempotente: `curve` marca a curva de cada linha (1 = antiga, 2 = nova); só as linhas na 1
-- passam pela conversão e saem na 2. Linha nova (treinador criado depois) já nasce na 2.

ALTER TABLE public.tb_mm_trainer ADD COLUMN IF NOT EXISTS curve SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE public.tb_mm_trainer ALTER COLUMN curve SET DEFAULT 2;

WITH old AS (
  SELECT t.id_user, t.xp,
         (SELECT MAX(l) FROM generate_series(1, 300) AS l
           WHERE ROUND(400 * POWER((l - 1)::numeric, 1.05)) <= t.xp) AS old_level
    FROM public.tb_mm_trainer t
   WHERE t.curve = 1
),
target AS (
  SELECT id_user, xp,
         CASE
           WHEN old_level <= 2 THEN 2
           WHEN old_level BETWEEN 5 AND 7 THEN 7
           WHEN old_level BETWEEN 8 AND 9 THEN 11
           WHEN old_level BETWEEN 10 AND 12 THEN 12
           ELSE old_level
         END AS lv
    FROM old
)
UPDATE public.tb_mm_trainer t
   SET xp = (120 * (g.lv - 1) + 30 * (g.lv - 1) * (g.lv - 2))::bigint,
       updated_at = NOW()
  FROM target g
 WHERE t.id_user = g.id_user
   AND t.xp < 120 * (g.lv - 1) + 30 * (g.lv - 1) * (g.lv - 2);

-- o nível guardado (ranking) passa a ser o da curva nova
UPDATE public.tb_mm_trainer t
   SET level = n.lv, curve = 2
  FROM (
    SELECT id_user,
           (SELECT MAX(l) FROM generate_series(1, 400) AS l
             WHERE 120 * (l - 1) + 30 * (l - 1) * (l - 2) <= xp) AS lv
      FROM public.tb_mm_trainer
     WHERE curve = 1
  ) n
 WHERE t.id_user = n.id_user;

-- Capítulo 4 redistribuído (utils/meuMundoQuests.js): saíram arma, luta de treino, Armeiro e Forja
-- (viraram missões de prédio pr_arma/pr_treino/pr_arsenal e o último passo do capítulo 5).
-- Passos antigos: 0 corpo, 1 mente, 2 arma, 3 pedra, 4 armeiro, 5 forja, 6 noite (7 = fim).
-- Novos:          0 corpo, 1 mente, 2 noite (3 = fim).
-- Os recibos antigos "cap4:2…6" mudam de chave (o XP fica) para não responderem pelos passos novos.
-- Idempotente: só mexe nas chaves no formato antigo e nas linhas com passo acima de 3.
UPDATE public.tb_mm_receipt
   SET action_key = 'cap4-v1:' || substr(action_key, 6)
 WHERE source = 'quest'
   AND action_key IN ('cap4:2', 'cap4:3', 'cap4:4', 'cap4:5', 'cap4:6');

UPDATE public.tb_mm_quest
   SET step = CASE WHEN done_at IS NOT NULL THEN 3 ELSE 2 END
 WHERE quest_id = 'cap4'
   AND step > 2
   AND NOT (done_at IS NOT NULL AND step = 3);
