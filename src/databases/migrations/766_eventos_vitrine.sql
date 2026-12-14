-- =============================================================================
-- Migration 766: EVENTOS — vitrine "Experiências" no perfil (fatia E5)
-- =============================================================================
-- Plano: docs/eventos/PLANO_EVENTOS.md (Q8).
--
-- A vitrine é a lista de "fui" (tb_event_interaction.attended) mostrada no
-- perfil. Ela NASCE DESLIGADA: sem linha em tb_user_event_showcase = desligada.
-- Cada item já tinha `show_in_showcase` (ocultar) e `favorite` (destacar) na
-- 763; aqui entra `showcase_removed` (tirar da vitrine sem desfazer o "fui").
--
-- Quem vê (`audience`): public | followers | friends (seguem-se). Menor de
-- idade: o serviço força `friends`, qualquer que seja o valor gravado.
-- Nunca mostra horário, sessão, sala ou local — só ano/mês e cidade.
-- =============================================================================

ALTER TABLE public.tb_event_interaction
  ADD COLUMN IF NOT EXISTS showcase_removed BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS ix_event_interaction_user_attended
  ON public.tb_event_interaction (id_user, id_event)
  WHERE attended;

CREATE TABLE IF NOT EXISTS public.tb_user_event_showcase (
  id_user     UUID PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  enabled     BOOLEAN     NOT NULL DEFAULT FALSE,
  audience    VARCHAR(16) NOT NULL DEFAULT 'public',
  show_stats  BOOLEAN     NOT NULL DEFAULT TRUE,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_user_event_showcase_audience CHECK (audience IN ('public', 'followers', 'friends'))
);

COMMENT ON TABLE public.tb_user_event_showcase IS
  'Vitrine "Experiências" do perfil (mig 766): desligada por padrão; menor = só amigos (regra no serviço).';
