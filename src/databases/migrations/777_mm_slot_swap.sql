-- =============================================================================
-- Migration 777: MEU MUNDO — troca de vaga (servidores do jogo, fatia S9)
-- =============================================================================
-- Quem quer entrar num servidor LOTADO para jogar com um amigo pede uma troca. O
-- pedido aparece a quem está lá dentro (primeiro a quem está parado ou sozinho; nunca
-- a quem está em luta ou minijogo). Quem aceitar vai para outro servidor e a vaga
-- fica guardada 30 s para quem pediu. Ninguém é trocado à força.
--
-- status: aberto → aceito | expirado (5 min sem aceite) | cancelado (quem pediu
-- desistiu ou o processo do servidor reiniciou). Só um pedido aberto por pessoa.
-- O aceite é um UPDATE ... WHERE status = 'aberto' (dois aceites ao mesmo tempo:
-- só um vale).
--
-- `mm_player_title`: títulos cosméticos do jogo (o primeiro é "Bom vizinho", a
-- recompensa padrão da troca; desligável por configuração).
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.mm_slot_swap (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  pedido_por       UUID         NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  amigo            UUID         REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  servidor_alvo    VARCHAR(40)  NOT NULL REFERENCES public.mm_game_server(id) ON DELETE CASCADE,
  servidor_origem  VARCHAR(40)  REFERENCES public.mm_game_server(id) ON DELETE SET NULL,
  aceito_por       UUID         REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  status           VARCHAR(10)  NOT NULL DEFAULT 'aberto',
  expira_em        TIMESTAMPTZ  NOT NULL,
  aceito_em        TIMESTAMPTZ,
  criado_em        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT mm_slot_swap_status_chk CHECK (status IN ('aberto', 'aceito', 'expirado', 'cancelado')),
  CONSTRAINT mm_slot_swap_aceito_chk CHECK (status <> 'aceito' OR aceito_por IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_mm_slot_swap_aberto_por_pessoa
  ON public.mm_slot_swap (pedido_por) WHERE status = 'aberto';
CREATE INDEX IF NOT EXISTS ix_mm_slot_swap_alvo_aberto
  ON public.mm_slot_swap (servidor_alvo, expira_em) WHERE status = 'aberto';
CREATE INDEX IF NOT EXISTS ix_mm_slot_swap_pedido_dia ON public.mm_slot_swap (pedido_por, criado_em);
CREATE INDEX IF NOT EXISTS ix_mm_slot_swap_aceito_dia ON public.mm_slot_swap (aceito_por, aceito_em)
  WHERE aceito_por IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.mm_player_title (
  id_user    UUID         NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  titulo     VARCHAR(40)  NOT NULL,
  origem     VARCHAR(40)  NOT NULL,
  vezes      INTEGER      NOT NULL DEFAULT 1,
  desde      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (id_user, titulo)
);
