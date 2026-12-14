-- =============================================================================
-- Migration 767: EVENTOS — Cinema (fatia E6)
-- =============================================================================
-- Plano: docs/eventos/PLANO_EVENTOS.md (Q9).
--
--   tb_movie             ficha do filme (Wikidata, CC0; ou cadastro manual)
--   tb_movie_interaction quero ver / vi / favorito / nota / resenha (spoiler)
--                        — SEM onde nem quando a pessoa assistiu (nunca guarda)
--   tb_movie_showtime    sessões: só cadastro manual (cinema/organizador) ou
--                        parceiro; não existe fonte aberta e nunca se simula
--   tb_cinema_city_sync  cache da busca de cinemas no OpenStreetMap: 1 consulta
--                        por município a cada 30 dias
--
-- Cinema = tb_event_venue com kind='cinema' (OSM ou manual). Cartaz só entra
-- se a imagem for de licença livre (Commons); senão a tela gera a capa.
-- =============================================================================

-- ─── Cinemas manuais: quem cadastrou + moderação ────────────────────────────
ALTER TABLE public.tb_event_venue
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS moderation VARCHAR(16) NOT NULL DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS website TEXT,
  ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ;
ALTER TABLE public.tb_event_venue DROP CONSTRAINT IF EXISTS chk_event_venue_moderation;
ALTER TABLE public.tb_event_venue ADD CONSTRAINT chk_event_venue_moderation
  CHECK (moderation IN ('approved', 'pending', 'rejected'));

-- ─── Fontes novas (o varredor trata cada uma pelo provider) ─────────────────
-- OSM é sob demanda (por cidade, quando alguém abre a aba Cinema): o varredor
-- não a puxa (`config.on_demand`). Wikidata roda 1×/dia.
INSERT INTO public.tb_event_source (provider, source_key, label, base_url, attribution, interval_min, window_days, config)
VALUES
  ('osm_overpass', 'osm_overpass:cinemas', 'Cinemas — OpenStreetMap (Overpass)',
   'https://overpass-api.de/api/interpreter', '© colaboradores do OpenStreetMap (ODbL)', 43200, 30,
   '{"on_demand": true}'::jsonb),
  ('wikidata_movies', 'wikidata_movies:estreias', 'Filmes — Wikidata (estreias)',
   'https://query.wikidata.org/sparql', 'Dados de filmes: Wikidata (CC0)', 1440, 120, '{}'::jsonb)
ON CONFLICT (source_key) DO NOTHING;

-- ─── Filmes ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_movie (
  id_movie          BIGSERIAL PRIMARY KEY,
  wikidata_id       VARCHAR(16) UNIQUE,
  imdb_id           VARCHAR(16),
  title             VARCHAR(300) NOT NULL,
  title_original    VARCHAR(300),
  title_norm        VARCHAR(300) NOT NULL,
  genres            TEXT[]  NOT NULL DEFAULT '{}',
  duration_min      INT CHECK (duration_min IS NULL OR duration_min BETWEEN 1 AND 1000),
  directors         TEXT[]  NOT NULL DEFAULT '{}',
  cast_names        TEXT[]  NOT NULL DEFAULT '{}',
  classind          VARCHAR(8),                    -- L, 10, 12, 14, 16, 18
  release_br        DATE,                          -- estreia no Brasil (qualificador P291=Brasil)
  release_date      DATE,                          -- primeira data de lançamento conhecida
  poster_url        TEXT,                          -- só licença livre
  poster_license    VARCHAR(80),
  poster_credit     VARCHAR(300),
  poster_page_url   TEXT,
  origin            VARCHAR(16) NOT NULL DEFAULT 'wikidata' CHECK (origin IN ('wikidata', 'manual')),
  created_by        UUID REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  synced_at         TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_movie_title_norm ON public.tb_movie (title_norm);
CREATE INDEX IF NOT EXISTS ix_movie_release_br ON public.tb_movie (release_br) WHERE release_br IS NOT NULL;

-- ─── Ações da pessoa no filme ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_movie_interaction (
  id_movie        BIGINT NOT NULL REFERENCES public.tb_movie(id_movie) ON DELETE CASCADE,
  id_user         UUID   NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  want            BOOLEAN NOT NULL DEFAULT FALSE,
  watched         BOOLEAN NOT NULL DEFAULT FALSE,
  favorite        BOOLEAN NOT NULL DEFAULT FALSE,
  rating          SMALLINT CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
  review          TEXT CHECK (review IS NULL OR char_length(review) <= 2000),
  review_spoiler  BOOLEAN NOT NULL DEFAULT FALSE,
  showcase_hidden BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id_movie, id_user)
);
CREATE INDEX IF NOT EXISTS ix_movie_inter_user ON public.tb_movie_interaction (id_user) WHERE watched OR want;

-- ─── Sessões (manual / parceiro) ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_movie_showtime (
  id_showtime BIGSERIAL PRIMARY KEY,
  id_movie    BIGINT NOT NULL REFERENCES public.tb_movie(id_movie) ON DELETE CASCADE,
  id_venue    BIGINT NOT NULL REFERENCES public.tb_event_venue(id_venue) ON DELETE CASCADE,
  starts_at   TIMESTAMPTZ NOT NULL,
  format      VARCHAR(8)  NOT NULL DEFAULT '2d' CHECK (format IN ('2d', '3d', 'imax', '4dx', 'vip', 'other')),
  audio       VARCHAR(12) NOT NULL DEFAULT 'dublado' CHECK (audio IN ('dublado', 'legendado', 'nacional', 'original')),
  room        VARCHAR(40),
  price_text  VARCHAR(120),
  ticket_url  TEXT,
  origin      VARCHAR(16) NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'partner')),
  moderation  VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (moderation IN ('approved', 'pending', 'rejected')),
  created_by  UUID REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_movie_showtime
  ON public.tb_movie_showtime (id_venue, id_movie, starts_at, COALESCE(room, ''), format, audio);
CREATE INDEX IF NOT EXISTS ix_movie_showtime_time ON public.tb_movie_showtime (starts_at) WHERE moderation = 'approved';
CREATE INDEX IF NOT EXISTS ix_movie_showtime_movie ON public.tb_movie_showtime (id_movie, starts_at);

-- ─── Cache da busca de cinemas por município (OSM) ──────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_cinema_city_sync (
  cod_municipio INT PRIMARY KEY REFERENCES public.tb_ibge_municipio(cod_municipio),
  last_run_at   TIMESTAMPTZ,
  next_run_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ok            BOOLEAN,
  found         INT NOT NULL DEFAULT 0,
  last_error    TEXT
);
