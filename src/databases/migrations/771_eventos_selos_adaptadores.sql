-- =============================================================================
-- Migration 771: EVENTOS — Selos, adaptadores desligados e patrocínio (fatia E10)
-- =============================================================================
-- Plano: docs/eventos/PLANO_EVENTOS.md (Q16 selos, Q17 monetização, fontes).
--
--   Fontes novas, TODAS DESLIGADAS (is_enabled = FALSE) até haver credencial
--   ou contrato: Ticketmaster (TICKETMASTER_API_KEY), Sympla (só por token do
--   próprio organizador), TMDB (contrato comercial) e Ingresso.com (parceria).
--   O adaptador devolve { inactive } sem credencial — nada é simulado.
--   Selos: calculados da vitrine (sem tabela). Patrocínio: as colunas
--   sponsored/sponsor_label/affiliate_url já existem desde a 763; aqui só a
--   data de quem marcou (sponsored_at) para o relatório.
-- =============================================================================

INSERT INTO public.tb_event_source (provider, source_key, label, base_url, attribution, is_enabled, interval_min, window_days, config)
VALUES
  ('ticketmaster', 'ticketmaster:discovery-br', 'Ticketmaster (Discovery API, Brasil)',
   'https://developer.ticketmaster.com', 'Fonte: Ticketmaster', FALSE, 720, 90, '{"needs": "TICKETMASTER_API_KEY"}'::jsonb),
  ('sympla', 'sympla:organizadores', 'Sympla (eventos do próprio organizador)',
   'https://developers.sympla.com.br', 'Fonte: Sympla', FALSE, 720, 90, '{"needs": "token do organizador", "per_organizer": true}'::jsonb),
  ('tmdb', 'tmdb:filmes', 'TMDB (filmes — só com contrato comercial)',
   'https://www.themoviedb.org', 'Dados de filmes: TMDB', FALSE, 1440, 120, '{"needs": "contrato comercial + TMDB_API_KEY"}'::jsonb),
  ('ingresso_partner', 'ingresso_partner:sessoes', 'Ingresso.com (sessões — só por parceria)',
   'https://www.ingresso.com', 'Fonte: Ingresso.com', FALSE, 360, 14, '{"needs": "parceria comercial"}'::jsonb)
ON CONFLICT (source_key) DO NOTHING;

ALTER TABLE public.tb_event
  ADD COLUMN IF NOT EXISTS sponsored_at TIMESTAMPTZ;
