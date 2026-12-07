-- =============================================================================
-- Migration 483: a LINHA DE CORPO escolhida fica na classe (Meu Mundo, 07/12)
-- =============================================================================
-- A escolha (POST /clan) gravava a linha (vampiro_brasa, raposa_bruxa_f…) só no
-- personagem que já existia sem espécie. Conta nova (ou zerada) ainda não tem
-- personagem: ele nasce depois, no withLife, com a espécie da CLASSE — e a
-- pessoa que escolheu Brasa entrava com o corpo clássico. Agora a linha mora
-- aqui e o nascimento lê `line` antes de `clan`. NULL = o corpo de sempre.
-- Idempotente.
-- =============================================================================

ALTER TABLE public.tb_mm_clan ADD COLUMN IF NOT EXISTS line TEXT NULL;
