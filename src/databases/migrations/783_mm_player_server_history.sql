-- =============================================================================
-- Migration 783: MEU MUNDO — histórico de servidores do jogador
-- =============================================================================
-- `mm_player_last_server` guarda só o ÚLTIMO servidor. O modal "Escolher
-- servidor" da tela de título mostra, à direita, TODOS os servidores por onde a
-- pessoa já passou (com data), mesmo os que não dá mais para entrar.
--
-- `server_id` SEM chave estrangeira de propósito: apagar um servidor de
-- `mm_game_server` não pode apagar o histórico (o nome sai da tabela de
-- servidores quando ela ainda tem a linha; senão o front mostra o id).
--
-- O batimento do servidor (gameServerRegistry, SQL_PLAYERS) grava aqui quem
-- está nele: linha nova na primeira vez; `ultimo_em` renovado no máximo a cada
-- 5 min por pessoa (não escreve a cada batimento).
-- Idempotente.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.mm_player_server_history (
  id_user      UUID         NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  server_id    VARCHAR(40)  NOT NULL,
  primeiro_em  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  ultimo_em    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (id_user, server_id)
);

CREATE INDEX IF NOT EXISTS mm_player_server_history_user_recent_idx
  ON public.mm_player_server_history (id_user, ultimo_em DESC);

-- O que já se sabe: o último servidor de cada um e onde está agora.
INSERT INTO public.mm_player_server_history (id_user, server_id, primeiro_em, ultimo_em)
SELECT ls.id_user, ls.server_id, ls.em, ls.em FROM public.mm_player_last_server ls
ON CONFLICT (id_user, server_id) DO NOTHING;

INSERT INTO public.mm_player_server_history (id_user, server_id, primeiro_em, ultimo_em)
SELECT ps.id_user, ps.server_id, ps.desde, now() FROM public.mm_player_server ps
ON CONFLICT (id_user, server_id) DO UPDATE SET ultimo_em = GREATEST(mm_player_server_history.ultimo_em, EXCLUDED.ultimo_em);
