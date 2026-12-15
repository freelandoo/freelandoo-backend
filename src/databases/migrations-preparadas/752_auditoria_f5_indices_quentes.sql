-- 752_auditoria_f5_indices_quentes.sql — PREPARADA, NÃO APLICADA (auditoria global F5, 2026-12-15)
--
-- NÃO mover para src/databases/migrations/ sem decidir: o runner aplica tudo
-- que estiver lá dentro de BEGIN/COMMIT, e CREATE INDEX CONCURRENTLY não roda
-- dentro de transação. Este arquivo é para rodar À MÃO, fora de transação,
-- com psql (autocommit), um comando por vez, em horário calmo:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 752_auditoria_f5_indices_quentes.sql
--
-- Antes: conferir que nenhum índice equivalente já existe em produção
--   \d public.tb_profile_portfolio_media
--   \d public.portfolio_likes
--   \d public.tb_profile_portfolio_item
--   \d public.tb_conversation_participant
-- Depois: se um CONCURRENTLY falhar, ele deixa índice INVALID — conferir com
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
-- e, se aparecer, DROP INDEX CONCURRENTLY IF EXISTS <nome>; e rodar de novo.
--
-- Prova (banco local sintético: 50 mil perfis, 300 mil posts, 450 mil mídias,
-- 1,2 milhão de curtidas, 400 mil participantes de conversa):
--   * portfólio de um perfil (PortfolioStorage.listItemsWithMediaPublic):
--       811 ms -> 1 ms
--   * feed (PortfolioFeedStorage.listTopCandidates, 200 posts):
--       > 10 min (cancelado) -> 263 ms — a checagem "post tem mídia" e o
--       LATERAL de mídia varriam tb_profile_portfolio_media inteira por post
--   * lista de conversas (ConversationStorage.listByEntity):
--       141 ms -> 0,2 ms
--
-- ROLLBACK (também fora de transação):
--   DROP INDEX CONCURRENTLY IF EXISTS public.ix_portfolio_media_item;
--   DROP INDEX CONCURRENTLY IF EXISTS public.ix_portfolio_likes_item;
--   DROP INDEX CONCURRENTLY IF EXISTS public.ix_portfolio_item_profile_order;
--   DROP INDEX CONCURRENTLY IF EXISTS public.ix_conversation_participant_entity_alive;

-- Mídia por post: LATERAL de mídia do feed/portfólio/bookmarks/denúncias e o
-- EXISTS "post tem mídia" do feed. Sem ele: Seq Scan por post. Também cobre a
-- FK (ON DELETE CASCADE ao apagar post).
CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_portfolio_media_item
  ON public.tb_profile_portfolio_media (id_portfolio_item, sort_order, created_at);

-- Contagem de curtidas por post (LATERAL COUNT(*)). O índice existente é
-- parcial (WHERE id_user IS NOT NULL) e não serve ao COUNT sem esse filtro.
CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_portfolio_likes_item
  ON public.portfolio_likes (id_portfolio_item);

-- Posts de um perfil, já na ordem da página de perfil (is_featured, sort_order,
-- created_at). Também cobre a FK id_profile (ON DELETE CASCADE).
CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_portfolio_item_profile_order
  ON public.tb_profile_portfolio_item (id_profile, is_featured DESC, sort_order DESC, created_at DESC);

-- Conversas de um perfil (inbox) e checagem de acesso ao assinar conversa no
-- socket. Os índices de 027 começam por id_conversation / entity_type+unread.
CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_conversation_participant_entity_alive
  ON public.tb_conversation_participant (entity_id)
  WHERE deleted_at IS NULL;
