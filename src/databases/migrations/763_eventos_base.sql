-- =============================================================================
-- Migration 763: EVENTOS — plataforma + catálogo de eventos (fatia E1)
-- =============================================================================
-- Pedido do Alex (2026-12-14, "Ecossistema de eventos, cinema e experiências").
-- Mesma forma da Política (474): UMA linha de `tb_profile` para o site todo
-- (`community_kind='events'`, slug `eventos`), sem líder e sem membros. O
-- "espaço de cada evento" NÃO é uma comunidade por evento (milhares vazias):
-- é a página do evento + recorte do feed da plataforma (fatia E4).
--
-- Catálogo:
--   tb_event_source      fontes configuráveis (admin liga/desliga, intervalo)
--   tb_event_venue       locais/cinemas (endereço PÚBLICO do estabelecimento)
--   tb_event_series      identidade de eventos recorrentes ("CCXP")
--   tb_event             edição/evento ("CCXP 2026"); dado da fonte + override_*
--   tb_event_occurrence  datas concretas (janela de 90 dias para importados)
--   tb_event_sync_run    log de cada corrida de sincronização
--   tb_event_interaction ações autodeclaradas (E3) — nunca prova de presença
-- =============================================================================

-- ─── Modalidade nova nas quatro listas fechadas (superset, mesmo nome) ──────
ALTER TABLE public.tb_profile DROP CONSTRAINT IF EXISTS chk_profile_community_kind;
ALTER TABLE public.tb_profile ADD CONSTRAINT chk_profile_community_kind
  CHECK (community_kind IN
    ('common', 'academy', 'condo', 'neighborhood', 'pet', 'car', 'games', 'finance', 'fitness', 'politics', 'events'));

ALTER TABLE public.tb_profile DROP CONSTRAINT IF EXISTS chk_profile_clan_taxonomy;
ALTER TABLE public.tb_profile ADD CONSTRAINT chk_profile_clan_taxonomy CHECK (
  ( is_clan = FALSE AND is_community = FALSE AND id_category IS NOT NULL ) OR
  ( is_clan = TRUE  AND id_machine  IS NOT NULL AND id_category IS NULL ) OR
  ( is_community = TRUE AND id_machine IS NOT NULL AND id_category IS NULL ) OR
  ( is_community = TRUE
    AND community_kind IN ('condo', 'neighborhood', 'pet', 'car', 'games', 'common', 'finance', 'fitness', 'politics', 'events')
    AND id_category IS NULL )
);

ALTER TABLE public.tb_games_presence DROP CONSTRAINT IF EXISTS chk_games_presence_kind;
ALTER TABLE public.tb_games_presence ADD CONSTRAINT chk_games_presence_kind
  CHECK (kind IN ('games', 'finance', 'fitness', 'politics', 'events'));

ALTER TABLE public.tb_user_platform_avatar DROP CONSTRAINT IF EXISTS chk_user_platform_avatar_kind;
ALTER TABLE public.tb_user_platform_avatar ADD CONSTRAINT chk_user_platform_avatar_kind
  CHECK (kind IN ('games', 'finance', 'fitness', 'politics', 'events'));

CREATE UNIQUE INDEX IF NOT EXISTS ux_profile_events_singleton
  ON public.tb_profile ((TRUE))
  WHERE community_kind = 'events' AND deleted_at IS NULL;

-- ⚠️ O texto TEM QUE BATER com PLATFORM_SEED em PlatformStorage.js.
INSERT INTO public.tb_profile (
  id_user, sub_profile_slug, display_name, bio,
  is_community, community_kind, community_privacy,
  is_clan, is_visible, is_active, id_category, id_machine
)
SELECT u.id_user, 'eventos', 'Eventos',
       'Eventos, cultura e cinema da sua cidade. Todo mundo lê, todo mundo publica.',
       TRUE, 'events', 'public', FALSE, TRUE, TRUE, NULL, NULL
  FROM public.tb_user u
 WHERE u.is_admin = TRUE
 ORDER BY u.created_at
 LIMIT 1
ON CONFLICT DO NOTHING;

-- ─── Coordenadas do município (centroide; filtro por raio) ──────────────────
ALTER TABLE public.tb_ibge_municipio
  ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS lon DOUBLE PRECISION;

-- ─── Fontes ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_event_source (
  id_source     SERIAL PRIMARY KEY,
  provider      VARCHAR(32)  NOT NULL,             -- mapas_culturais | ticketmaster | sympla | manual …
  source_key    VARCHAR(120) NOT NULL UNIQUE,      -- ex. mapas_culturais:mapa.cultura.gov.br
  label         VARCHAR(160) NOT NULL,
  base_url      TEXT,
  attribution   VARCHAR(240),
  is_enabled    BOOLEAN      NOT NULL DEFAULT TRUE,
  interval_min  INT          NOT NULL DEFAULT 360 CHECK (interval_min BETWEEN 15 AND 43200),
  window_days   INT          NOT NULL DEFAULT 90  CHECK (window_days BETWEEN 1 AND 365),
  config        JSONB        NOT NULL DEFAULT '{}'::jsonb,
  next_run_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_run_at   TIMESTAMPTZ,
  last_ok_at    TIMESTAMPTZ,
  fail_count    INT          NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Instâncias do Mapas Culturais testadas em 2026-12-14 com ocorrências futuras.
INSERT INTO public.tb_event_source (provider, source_key, label, base_url, attribution, interval_min)
VALUES
  ('mapas_culturais', 'mapas_culturais:mapa.cultura.gov.br', 'Mapa da Cultura (MinC, nacional)',
   'https://mapa.cultura.gov.br', 'Fonte: Mapa da Cultura — Ministério da Cultura', 360),
  ('mapas_culturais', 'mapas_culturais:mapacultural.pe.gov.br', 'Mapa Cultural de Pernambuco',
   'https://mapacultural.pe.gov.br', 'Fonte: Mapa Cultural de Pernambuco', 360),
  ('mapas_culturais', 'mapas_culturais:mapacultural.pa.gov.br', 'Mapa Cultural do Pará',
   'https://mapacultural.pa.gov.br', 'Fonte: Mapa Cultural do Pará', 720),
  ('mapas_culturais', 'mapas_culturais:culturaz.santoandre.sp.gov.br', 'CulturAZ — Santo André',
   'https://culturaz.santoandre.sp.gov.br', 'Fonte: CulturAZ — Prefeitura de Santo André', 720),
  ('mapas_culturais', 'mapas_culturais:mapacultural.secult.ce.gov.br', 'Mapa Cultural do Ceará',
   'https://mapacultural.secult.ce.gov.br', 'Fonte: Mapa Cultural do Ceará', 720)
ON CONFLICT (source_key) DO NOTHING;

-- ─── Locais ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_event_venue (
  id_venue      BIGSERIAL PRIMARY KEY,
  kind          VARCHAR(16)  NOT NULL DEFAULT 'venue' CHECK (kind IN ('venue', 'cinema')),
  name          VARCHAR(240) NOT NULL,
  name_norm     VARCHAR(240) NOT NULL,
  cod_municipio INT REFERENCES public.tb_ibge_municipio(cod_municipio),
  address       VARCHAR(400),
  bairro        VARCHAR(160),
  cep           VARCHAR(9),
  lat           DOUBLE PRECISION,
  lon           DOUBLE PRECISION,
  id_source     INT REFERENCES public.tb_event_source(id_source) ON DELETE SET NULL,
  external_id   VARCHAR(120),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_event_venue_ext ON public.tb_event_venue (id_source, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_event_venue_city ON public.tb_event_venue (cod_municipio, kind);

-- ─── Séries (eventos recorrentes) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_event_series (
  id_series   BIGSERIAL PRIMARY KEY,
  slug        VARCHAR(160) NOT NULL UNIQUE,
  name        VARCHAR(240) NOT NULL,
  category    VARCHAR(32)  NOT NULL,
  description TEXT,
  image_url   TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Eventos (edições) ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_event (
  id_event          BIGSERIAL PRIMARY KEY,
  id_series         BIGINT REFERENCES public.tb_event_series(id_series) ON DELETE SET NULL,
  edition_label     VARCHAR(80),
  title             VARCHAR(300) NOT NULL,
  title_norm        VARCHAR(300) NOT NULL,
  short_description VARCHAR(600),
  description       TEXT,
  category          VARCHAR(32)  NOT NULL,
  subcategory       VARCHAR(48),
  tags              TEXT[]       NOT NULL DEFAULT '{}',
  age_rating        VARCHAR(24),
  price_text        VARCHAR(160),
  is_free           BOOLEAN,                        -- NULL = desconhecido
  price_min_cents   INT CHECK (price_min_cents IS NULL OR price_min_cents >= 0),
  ticket_url        TEXT,
  site_url          TEXT,
  image_url         TEXT,
  organizer_name    VARCHAR(240),
  id_venue          BIGINT REFERENCES public.tb_event_venue(id_venue) ON DELETE SET NULL,
  cod_municipio     INT REFERENCES public.tb_ibge_municipio(cod_municipio),
  starts_at         TIMESTAMPTZ,                    -- primeira ocorrência conhecida
  ends_at           TIMESTAMPTZ,                    -- última ocorrência conhecida (fim)
  status            VARCHAR(16)  NOT NULL DEFAULT 'scheduled'
                      CHECK (status IN ('scheduled', 'cancelled', 'postponed')),
  moderation        VARCHAR(16)  NOT NULL DEFAULT 'approved'
                      CHECK (moderation IN ('approved', 'pending', 'rejected')),
  origin            VARCHAR(16)  NOT NULL DEFAULT 'import' CHECK (origin IN ('import', 'manual')),
  id_source         INT REFERENCES public.tb_event_source(id_source) ON DELETE SET NULL,
  external_id       VARCHAR(160),
  external_url      TEXT,
  content_hash      VARCHAR(64),
  created_by        UUID REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  -- complementos que NUNCA sobrescrevem o dado da fonte (página mostra override ?? fonte)
  override_title       VARCHAR(300),
  override_description TEXT,
  override_image_url   TEXT,
  override_category    VARCHAR(32),
  -- monetização futura (só colunas; nenhuma cobrança)
  sponsored         BOOLEAN NOT NULL DEFAULT FALSE,
  sponsor_label     VARCHAR(120),
  affiliate_url     TEXT,
  duplicate_of      BIGINT REFERENCES public.tb_event(id_event) ON DELETE SET NULL,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_event_ext ON public.tb_event (id_source, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_event_city_time ON public.tb_event (cod_municipio, starts_at);
CREATE INDEX IF NOT EXISTS ix_event_dedupe ON public.tb_event (cod_municipio, title_norm);
CREATE INDEX IF NOT EXISTS ix_event_series ON public.tb_event (id_series);

CREATE TABLE IF NOT EXISTS public.tb_event_occurrence (
  id_occurrence BIGSERIAL PRIMARY KEY,
  id_event      BIGINT NOT NULL REFERENCES public.tb_event(id_event) ON DELETE CASCADE,
  starts_at     TIMESTAMPTZ NOT NULL,
  ends_at       TIMESTAMPTZ,
  UNIQUE (id_event, starts_at)
);
CREATE INDEX IF NOT EXISTS ix_event_occ_time ON public.tb_event_occurrence (starts_at);

CREATE TABLE IF NOT EXISTS public.tb_event_sync_run (
  id_run      BIGSERIAL PRIMARY KEY,
  id_source   INT NOT NULL REFERENCES public.tb_event_source(id_source) ON DELETE CASCADE,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  ok          BOOLEAN,
  requests    INT NOT NULL DEFAULT 0,
  fetched     INT NOT NULL DEFAULT 0,
  upserted    INT NOT NULL DEFAULT 0,
  skipped     INT NOT NULL DEFAULT 0,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS ix_event_sync_run_src ON public.tb_event_sync_run (id_source, started_at DESC);

-- ─── Ações autodeclaradas (E3) ──────────────────────────────────────────────
-- Participação é AUTODECLARADA. Nunca chamar de presença verificada.
CREATE TABLE IF NOT EXISTS public.tb_event_interaction (
  id_event           BIGINT NOT NULL REFERENCES public.tb_event(id_event) ON DELETE CASCADE,
  id_user            UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  interest           BOOLEAN NOT NULL DEFAULT FALSE,
  going              BOOLEAN NOT NULL DEFAULT FALSE,
  attended           BOOLEAN NOT NULL DEFAULT FALSE,
  saved              BOOLEAN NOT NULL DEFAULT FALSE,
  rating             SMALLINT CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
  review             TEXT,
  show_in_attendees  BOOLEAN NOT NULL DEFAULT FALSE,   -- opt-in; só adulto (regra no serviço)
  show_in_showcase   BOOLEAN NOT NULL DEFAULT TRUE,    -- item da vitrine (a vitrine inteira nasce desligada)
  favorite           BOOLEAN NOT NULL DEFAULT FALSE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id_event, id_user)
);
CREATE INDEX IF NOT EXISTS ix_event_interaction_user ON public.tb_event_interaction (id_user);

-- ─── Interruptor ────────────────────────────────────────────────────────────
-- DESLIGADO até a fatia E2 (front) passar no e2e; as rotas /events/* respondem
-- 404 com a flag desligada, mas o varredor já pode encher o catálogo.
INSERT INTO public.tb_feature_flag (flag_key, is_enabled, label, description)
VALUES ('eventos', FALSE, 'Eventos (plataforma)',
        'Plataforma Eventos: agenda da cidade, página do evento, cinema e experiências.')
ON CONFLICT (flag_key) DO NOTHING;
