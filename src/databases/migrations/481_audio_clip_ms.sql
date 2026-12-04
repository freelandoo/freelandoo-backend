-- =============================================================================
-- Migration 481: duração do trecho da música anexada (editor de música)
-- =============================================================================
-- Até aqui a música anexada (mig 108) guardava só o INÍCIO (audio_start_ms) e o
-- player repetia a faixa inteira a partir dele. Agora a pessoa escolhe o TRECHO
-- (início + duração, padrão 20s, até 30s na foto) e o player repete só ele.
--   audio_clip_ms → duração do trecho em ms. NULL = comportamento antigo (faixa
--                   inteira a partir do início) — posts antigos não mudam.
-- Vídeo com edição de música (vários trechos, cortes) não usa estas colunas: a
-- trilha é misturada no próprio arquivo pelo servidor.
-- Idempotente.
-- =============================================================================

ALTER TABLE public.tb_story
  ADD COLUMN IF NOT EXISTS audio_clip_ms INTEGER;
ALTER TABLE public.tb_story
  DROP CONSTRAINT IF EXISTS tb_story_audio_clip_ms_chk;
ALTER TABLE public.tb_story
  ADD CONSTRAINT tb_story_audio_clip_ms_chk
  CHECK (audio_clip_ms IS NULL OR (audio_clip_ms >= 1000 AND audio_clip_ms <= 600000));

ALTER TABLE public.tb_profile_portfolio_item
  ADD COLUMN IF NOT EXISTS audio_clip_ms INTEGER;
ALTER TABLE public.tb_profile_portfolio_item
  DROP CONSTRAINT IF EXISTS tb_portfolio_item_audio_clip_ms_chk;
ALTER TABLE public.tb_profile_portfolio_item
  ADD CONSTRAINT tb_portfolio_item_audio_clip_ms_chk
  CHECK (audio_clip_ms IS NULL OR (audio_clip_ms >= 1000 AND audio_clip_ms <= 600000));
