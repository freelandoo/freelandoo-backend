-- =============================================================================
-- Migration 482: "Mais tocadas" da biblioteca de música
-- =============================================================================
-- Cada post/bee publicado com música deixa aqui uma linha por faixa usada. O
-- ranking do picker (top 10) soma: quantas vezes a faixa foi escolhida + as
-- visualizações únicas (tb_reach_action, action='view') desses posts.
--   • Foto/carrossel/vídeo sem edição: a faixa fica em audio_track_id (mig 108)
--     → os gatilhos abaixo registram sozinhos (insert e troca de faixa).
--   • Vídeo com edição de música (mig 481): a faixa é misturada no arquivo e
--     audio_track_id fica NULL → o serviço grava as faixas dos trechos aqui.
-- target_kind segue tb_reach_action: 'post' (tb_profile_portfolio_item) e
-- 'bee' (tb_story). Idempotente.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_audio_track_use (
  target_kind    VARCHAR(8)  NOT NULL,
  id_target      UUID        NOT NULL,
  id_audio_track UUID        NOT NULL REFERENCES public.tb_audio_track(id_audio_track) ON DELETE CASCADE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (target_kind, id_target, id_audio_track),
  CONSTRAINT chk_audio_track_use_kind CHECK (target_kind IN ('post', 'bee'))
);
CREATE INDEX IF NOT EXISTS ix_audio_track_use_track
  ON public.tb_audio_track_use (id_audio_track);

CREATE OR REPLACE FUNCTION public.fl_audio_use_post() RETURNS trigger AS $$
BEGIN
  IF NEW.audio_track_id IS NOT NULL THEN
    INSERT INTO public.tb_audio_track_use (target_kind, id_target, id_audio_track)
    VALUES ('post', NEW.id_portfolio_item, NEW.audio_track_id)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION public.fl_audio_use_bee() RETURNS trigger AS $$
BEGIN
  IF NEW.audio_track_id IS NOT NULL THEN
    INSERT INTO public.tb_audio_track_use (target_kind, id_target, id_audio_track)
    VALUES ('bee', NEW.id_story, NEW.audio_track_id)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audio_use_post ON public.tb_profile_portfolio_item;
CREATE TRIGGER trg_audio_use_post
  AFTER INSERT OR UPDATE OF audio_track_id ON public.tb_profile_portfolio_item
  FOR EACH ROW EXECUTE FUNCTION public.fl_audio_use_post();

DROP TRIGGER IF EXISTS trg_audio_use_bee ON public.tb_story;
CREATE TRIGGER trg_audio_use_bee
  AFTER INSERT OR UPDATE OF audio_track_id ON public.tb_story
  FOR EACH ROW EXECUTE FUNCTION public.fl_audio_use_bee();

-- Backfill: o que já foi publicado com música.
INSERT INTO public.tb_audio_track_use (target_kind, id_target, id_audio_track, created_at)
SELECT 'post', id_portfolio_item, audio_track_id, created_at
  FROM public.tb_profile_portfolio_item
 WHERE audio_track_id IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO public.tb_audio_track_use (target_kind, id_target, id_audio_track, created_at)
SELECT 'bee', id_story, audio_track_id, created_at
  FROM public.tb_story
 WHERE audio_track_id IS NOT NULL
ON CONFLICT DO NOTHING;
