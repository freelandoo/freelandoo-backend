-- =============================================================================
-- Migration 774: MEU MUNDO — chat Global por servidor (servidores do jogo, fatia S10)
-- =============================================================================
-- Até aqui havia UMA sala ativa do tipo meu_mundo. Com vários servidores de jogo,
-- cada um tem o seu Global (não passa pela ponte): a sala é achada pelo
-- `internal_name` — `meu_mundo_global` (a de sempre, de quem roda sem
-- GAME_SERVER_ID) ou `meu_mundo_global:<GAME_SERVER_ID>`.
-- Idempotente.

-- A sala que já existe passa a se chamar `meu_mundo_global` (se ainda não tem nome).
UPDATE public.tb_chat_room r
   SET internal_name = 'meu_mundo_global'
 WHERE r.type = 'meu_mundo' AND r.status = 'active'
   AND r.internal_name IS DISTINCT FROM 'meu_mundo_global'
   AND (r.internal_name IS NULL OR r.internal_name = '')
   AND NOT EXISTS (
     SELECT 1 FROM public.tb_chat_room o
      WHERE o.type = 'meu_mundo' AND o.status = 'active' AND o.internal_name = 'meu_mundo_global'
   );

DROP INDEX IF EXISTS public.uq_chat_room_meu_mundo_active;

-- Uma sala ativa por servidor.
CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_room_meu_mundo_server
  ON public.tb_chat_room (internal_name)
  WHERE type = 'meu_mundo' AND status = 'active';
