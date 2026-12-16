-- =============================================================================
-- Migration 780: tabela do adapter Postgres do socket.io (P1-11, G-05)
-- =============================================================================
-- Só é usada com SOCKET_IO_ADAPTER=postgres (DESLIGADO por padrão; ligar só com
-- 2+ réplicas do site). O @socket.io/postgres-adapter manda os eventos entre as
-- réplicas por NOTIFY; mensagem maior que 8 KB não cabe no NOTIFY e vai para
-- esta tabela (o NOTIFY leva só o id). Cada réplica apaga as linhas com mais de
-- 30 s, então a tabela fica quase sempre vazia. Esquema = o do pacote.
-- Idempotente.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.socket_io_attachments (
  id          BIGSERIAL UNIQUE,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  payload     BYTEA
);

-- A limpeza de cada réplica filtra por created_at.
CREATE INDEX IF NOT EXISTS socket_io_attachments_created_at_idx
  ON public.socket_io_attachments (created_at);
