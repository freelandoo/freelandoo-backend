-- 478 — MEU MUNDO 3D (2026-12-03): SEM ENERGIA e IDADE PELA EXPERIÊNCIA.
--
-- Regra do Alex: zerou a energia acordado = não luta nem entra em minijogo, vai para casa, anda
-- devagar e perde saúde até dormir; um café dá mais 3 lutas (uma vez). O estado fica em `spent`
-- (null = normal; { at, grace, coffee }). Regra em utils/meuMundoLife.js (SPENT).
-- A idade pela experiência (AGE: adulto/velho/selo/morte sorteada) mora no JSON `growth`, sem coluna.

ALTER TABLE public.tb_mm_character ADD COLUMN IF NOT EXISTS spent JSONB NULL;
