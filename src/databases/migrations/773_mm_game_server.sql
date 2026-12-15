-- =============================================================================
-- Migration 773: MEU MUNDO — registro dos servidores do jogo (servidores do jogo, fatia S2)
-- =============================================================================
-- Cada processo com PROCESS_ROLE=game e GAME_SERVER_ID grava aqui um batimento a
-- cada 5 s com a contagem de jogadores. Sem batimento por mais de 20 s = fora do
-- ar (a conta é feita na leitura, por `heartbeat_at`; ninguém precisa "apagar").
-- `vaga_publica`/`vaga_convite` são configuração (o batimento não as sobrescreve).
--
-- `mm_player_server`: em que servidor cada pessoa está agora (o site consulta).
-- O próprio servidor sincroniza as suas linhas a cada batimento e as apaga ao
-- desligar; linha de servidor fora do ar é ignorada por quem lê.
--
-- Produção sem GAME_SERVER_ID (PROCESS_ROLE=all) não escreve nada aqui.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.mm_game_server (
  id            VARCHAR(40)  PRIMARY KEY,
  nome          VARCHAR(80)  NOT NULL,
  url_publica   TEXT,
  status        VARCHAR(10)  NOT NULL DEFAULT 'off',
  jogadores     INTEGER      NOT NULL DEFAULT 0,
  vaga_publica  INTEGER      NOT NULL DEFAULT 1500,
  vaga_convite  INTEGER      NOT NULL DEFAULT 100,
  heartbeat_at  TIMESTAMPTZ,
  criado_em     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT mm_game_server_status_chk CHECK (status IN ('off', 'on', 'draining')),
  CONSTRAINT mm_game_server_jogadores_chk CHECK (jogadores >= 0),
  CONSTRAINT mm_game_server_vagas_chk CHECK (vaga_publica >= 0 AND vaga_convite >= 0)
);

CREATE TABLE IF NOT EXISTS public.mm_player_server (
  id_user    UUID         PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  server_id  VARCHAR(40)  NOT NULL REFERENCES public.mm_game_server(id) ON DELETE CASCADE,
  desde      TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_mm_player_server_server ON public.mm_player_server (server_id);
