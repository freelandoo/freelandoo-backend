-- =============================================================================
-- Migration 480: biblioteca de áudio com busca por assunto
-- =============================================================================
-- A biblioteca passa a ter centenas de faixas próprias (temas do dia a dia,
-- datas e feriados). Para a busca enquanto digita achar a música exata e as
-- relacionadas, cada faixa guarda tema, estilo, etiquetas (sinônimos e
-- assuntos vizinhos) e a letra. A busca roda num índice em memória do backend
-- (utils/audioSearch.js), então não precisa de extensão nova no banco.
-- source/source_ref deixam a importação idempotente (mesma faixa não entra 2x).
-- Idempotente: ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS.
-- =============================================================================

ALTER TABLE public.tb_audio_track ADD COLUMN IF NOT EXISTS theme      VARCHAR(60);
ALTER TABLE public.tb_audio_track ADD COLUMN IF NOT EXISTS genre      VARCHAR(60);
ALTER TABLE public.tb_audio_track ADD COLUMN IF NOT EXISTS tags       TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE public.tb_audio_track ADD COLUMN IF NOT EXISTS lyrics     TEXT;
ALTER TABLE public.tb_audio_track ADD COLUMN IF NOT EXISTS source     VARCHAR(30);
ALTER TABLE public.tb_audio_track ADD COLUMN IF NOT EXISTS source_ref VARCHAR(80);

CREATE UNIQUE INDEX IF NOT EXISTS uq_audio_track_source_ref
  ON public.tb_audio_track (source, source_ref)
  WHERE source_ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audio_track_theme
  ON public.tb_audio_track (theme)
  WHERE is_active = TRUE;
