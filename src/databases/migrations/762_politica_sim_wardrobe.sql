-- =============================================================================
-- 762 — Simulador RPG, fatia A8: guarda-roupa do personagem.
--
-- tb_pol_sim_wardrobe: o que o prefeito veste e a aparência (tom de pele, cor do
--   cabelo), uma linha por usuário, vale para todas as temporadas. As peças são do
--   catálogo do código (src/politics/simulator/wardrobe.js); a posse das compradas
--   é o lançamento `compra` da carteira pessoal com dedup_key `roupa:<peça>`
--   (mesma trava e mesmo saldo dos bens da residência; não vira bem da residência).
-- Só aparência: nada aqui entra em nota, caixa, voto, ranking ou atributos.
-- Aditiva: rollback = DROP TABLE public.tb_pol_sim_wardrobe;
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_wardrobe (
  id_user     UUID        PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  equipped    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  appearance  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
