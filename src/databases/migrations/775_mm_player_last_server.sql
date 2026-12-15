-- =============================================================================
-- Migration 775: MEU MUNDO — último servidor de cada jogador (servidores do jogo, fatia S5)
-- =============================================================================
-- `mm_player_server` só diz onde a pessoa está AGORA (a linha sai quando ela sai
-- do jogo). A tela de servidores marca o "Último" servidor, então isto fica
-- guardado à parte: o batimento do servidor (gameServerRegistry) grava aqui só
-- quem entrou ou mudou de servidor naquele batimento (nunca reescreve quem
-- continua no mesmo lugar).
--
-- Produção sem GAME_SERVER_ID (PROCESS_ROLE=all) não escreve nada aqui.
-- Idempotente.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.mm_player_last_server (
  id_user    UUID         PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  server_id  VARCHAR(40)  NOT NULL REFERENCES public.mm_game_server(id) ON DELETE CASCADE,
  em         TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Quem já está num servidor agora já tem um "último".
INSERT INTO public.mm_player_last_server (id_user, server_id, em)
SELECT ps.id_user, ps.server_id, ps.desde FROM public.mm_player_server ps
ON CONFLICT (id_user) DO NOTHING;
