-- =============================================================================
-- Migration 772: EVENTOS — trailer oficial do filme (YouTube)
-- =============================================================================
-- O cartaz oficial exige licença (TMDB comercial ou distribuidora); o trailer
-- oficial no YouTube pode ser incorporado. O ID vem do Wikidata (P1651, de
-- preferência o marcado como trailer) e só é gravado se o oEmbed do YouTube
-- disser que o vídeo existe e aceita ser incorporado.
-- =============================================================================

ALTER TABLE public.tb_movie
  ADD COLUMN IF NOT EXISTS trailer_youtube_id VARCHAR(16);
