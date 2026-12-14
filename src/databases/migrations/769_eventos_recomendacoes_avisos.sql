-- =============================================================================
-- Migration 769: EVENTOS — Recomendações + avisos (fatia E8)
-- =============================================================================
-- Plano: docs/eventos/PLANO_EVENTOS.md (Q14, Q15).
--
--   tb_user_event_notify_pref  preferências de recomendação e de avisos. Sem
--                              linha = padrão: recomendação personalizada
--                              ligada; só o aviso de alteração/cancelamento
--                              de evento salvo ligado; teto de 3 por dia.
--   tb_event_notify_log        o que já foi avisado (não repete) e a conta do
--                              teto diário (só lembrete, amigos e sugestão
--                              contam; alteração/cancelamento sempre passa).
--   tb_notification            5 tipos novos (event_changed, event_reminder,
--                              event_friends_going, event_recommended,
--                              event_moderated).
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_user_event_notify_pref (
  id_user               UUID PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  personalize           BOOLEAN  NOT NULL DEFAULT TRUE,
  notify_changes        BOOLEAN  NOT NULL DEFAULT TRUE,
  notify_reminders      BOOLEAN  NOT NULL DEFAULT FALSE,
  notify_friends_going  BOOLEAN  NOT NULL DEFAULT FALSE,
  notify_recommended    BOOLEAN  NOT NULL DEFAULT FALSE,
  daily_cap             SMALLINT NOT NULL DEFAULT 3 CHECK (daily_cap BETWEEN 1 AND 10),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- O varredor só olha quem ligou algum aviso opcional.
CREATE INDEX IF NOT EXISTS ix_event_notify_pref_optin ON public.tb_user_event_notify_pref (id_user)
  WHERE notify_reminders OR notify_friends_going OR notify_recommended;

CREATE TABLE IF NOT EXISTS public.tb_event_notify_log (
  id_user     UUID   NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  id_event    BIGINT NOT NULL REFERENCES public.tb_event(id_event) ON DELETE CASCADE,
  kind        VARCHAR(48) NOT NULL,   -- reminder:AAAA-MM-DD | friends | recommended | change:<o quê>
  counts_cap  BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id_user, id_event, kind)
);
CREATE INDEX IF NOT EXISTS ix_event_notify_log_day ON public.tb_event_notify_log (id_user, created_at DESC)
  WHERE counts_cap;

-- Tipos novos, acrescentados à lista que já está no banco (mesmo molde da 745).
DO $$
DECLARE def TEXT;
BEGIN
  IF to_regclass('public.tb_notification') IS NULL THEN RETURN; END IF;
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conname = 'tb_notification_type_chk' AND conrelid = 'public.tb_notification'::regclass;
  IF def IS NULL OR position('event_friends_going' IN def) > 0 THEN RETURN; END IF;
  IF position('ARRAY[' IN def) = 0 THEN
    RAISE EXCEPTION 'tb_notification_type_chk sem ARRAY[...] (%): ajustar a mig 769', def;
  END IF;
  def := regexp_replace(def, '\s*NOT VALID\s*$', '');
  def := regexp_replace(def, 'ARRAY\[',
    'ARRAY[''event_changed'', ''event_reminder'', ''event_friends_going'', ''event_recommended'', ''event_moderated'', ');
  ALTER TABLE public.tb_notification DROP CONSTRAINT tb_notification_type_chk;
  EXECUTE 'ALTER TABLE public.tb_notification ADD CONSTRAINT tb_notification_type_chk ' || def || ' NOT VALID';
END $$;
