-- =============================================================================
-- Migration 786: MEU MUNDO — Arcade em dupla (anfitrião + convidado sem conta)
-- =============================================================================
-- `tb_mm_arcade_party`: a dupla. Uma por anfitrião; o código é o que o convidado
-- digita. Fica no banco (e não na memória da sala) porque o convidado chega só
-- com o código, sem saber em que servidor do jogo o anfitrião está: `server_*`
-- diz para onde ir. `launch_*` = a partida que o anfitrião abriu; o convidado lê
-- e entra na MESMA sala (`launch_room`).
-- O convidado sem conta não existe em tb_user: `guest_key` é um id sorteado só
-- desta dupla e `guest_secret` o hash do passe que fica no aparelho dele.
--
-- `tb_mm_arcade_score`: vitórias no Arcade por jogo. Só de quem tem cadastro.
-- Nada daqui mexe no RPG (aventura, recibo, placar da semana).
-- Idempotente.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_mm_arcade_party (
  code          VARCHAR(8)   PRIMARY KEY,
  id_host       UUID         NOT NULL UNIQUE REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  host_body     VARCHAR(16)  NOT NULL DEFAULT 'vampiro',
  host_seen     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  host_wins     INTEGER      NOT NULL DEFAULT 0,
  server_id     VARCHAR(40),
  server_url    TEXT,
  guest_key     UUID,
  guest_secret  CHAR(64),
  guest_user    UUID         REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  guest_body    VARCHAR(16),
  guest_seen    TIMESTAMPTZ,
  guest_wins    INTEGER      NOT NULL DEFAULT 0,
  rounds        INTEGER      NOT NULL DEFAULT 0,
  launch_seq    INTEGER      NOT NULL DEFAULT 0,
  launch_open   BOOLEAN      NOT NULL DEFAULT FALSE,
  launch_room   TEXT,
  launch        JSONB,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.tb_mm_arcade_score (
  id_user     UUID         NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  game        VARCHAR(16)  NOT NULL,
  plays       INTEGER      NOT NULL DEFAULT 0,
  wins        INTEGER      NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (id_user, game)
);
