-- =============================================================================
-- Migration 484: RUNAS v2 — cada runa é uma entidade (Meu Mundo, 09/12)
-- =============================================================================
-- As runas v1 eram pilhas (`runa_<tipo>_<1..5>` em tb_mm_item, engastadas por id
-- no JSONB `sockets` da cópia) e saíram do jogo em 24/11 (rotas 410). As v2 têm
-- identidade própria: dono, chave principal e secundária, grau I–V, nível 1–30,
-- refino +0…+10, despertar 0–3, conjunto (um por Domínio), casa onde está
-- engastada e histórico. Regra pura: src/utils/mmItems/rules/runesV2.js.
--  • Uma casa (id_instance, socket) só guarda UMA runa (índice único parcial). Runa engastada =
--    id_instance preenchido; se a cópia some, a FK zera id_instance e a runa volta solta.
--  • `version` sobe a cada mudança (concorrência otimista, como tb_mm_gear_instance).
--  • Runa gasta (dissolvida, fundida, doadora de refino) NÃO é apagada: `status` muda e o histórico fica.
--  • tb_mm_rune_event é só acréscimo: o serviço nunca apaga nem reescreve evento.
-- Só acrescenta tabelas; idempotente.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_mm_rune (
  id_rune UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_user UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  key TEXT NOT NULL,
  secondary_key TEXT NULL,
  grade SMALLINT NOT NULL DEFAULT 1,
  level SMALLINT NOT NULL DEFAULT 1,
  refine SMALLINT NOT NULL DEFAULT 0,
  awaken SMALLINT NOT NULL DEFAULT 0,
  set_id TEXT NULL,
  seed INTEGER NOT NULL DEFAULT 0,
  id_instance UUID NULL REFERENCES public.tb_mm_gear_instance(id_instance) ON DELETE SET NULL,
  socket SMALLINT NULL,
  locked BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'active',
  origin TEXT NOT NULL DEFAULT 'loot',
  rules TEXT NOT NULL DEFAULT 'runes-v2',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_mm_rune_key CHECK (key IN ('dmg', 'def', 'hp', 'acc', 'spd', 'int', 'dex')),
  CONSTRAINT ck_mm_rune_secondary CHECK (secondary_key IS NULL OR (secondary_key IN ('dmg', 'def', 'hp', 'acc', 'spd', 'int', 'dex') AND secondary_key <> key)),
  CONSTRAINT ck_mm_rune_grade CHECK (grade BETWEEN 1 AND 5),
  CONSTRAINT ck_mm_rune_level CHECK (level BETWEEN 1 AND 30),
  CONSTRAINT ck_mm_rune_refine CHECK (refine BETWEEN 0 AND 10),
  CONSTRAINT ck_mm_rune_awaken CHECK (awaken BETWEEN 0 AND 3),
  CONSTRAINT ck_mm_rune_socket CHECK (socket IS NULL OR socket BETWEEN 0 AND 5),
  CONSTRAINT ck_mm_rune_status CHECK (status IN ('active', 'dissolved', 'fused', 'donor')),
  CONSTRAINT ck_mm_rune_gone_free CHECK (status = 'active' OR id_instance IS NULL),
  CONSTRAINT ck_mm_rune_origin CHECK (origin IN ('loot', 'domain', 'boss', 'gacha', 'fuse', 'admin', 'starter', 'event'))
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_mm_rune_socket ON public.tb_mm_rune (id_instance, socket) WHERE id_instance IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_mm_rune_user ON public.tb_mm_rune (id_user, key, grade) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.tb_mm_rune_event (
  id_event BIGSERIAL PRIMARY KEY,
  id_rune UUID NOT NULL REFERENCES public.tb_mm_rune(id_rune) ON DELETE CASCADE,
  id_user UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  id_receipt UUID NULL REFERENCES public.tb_mm_receipt(id_receipt) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_mm_rune_event_kind CHECK (kind IN ('born', 'socket', 'unsocket', 'level', 'refine', 'awaken', 'dissolve', 'fuse', 'donor', 'lock', 'unlock'))
);

CREATE INDEX IF NOT EXISTS ix_mm_rune_event_rune ON public.tb_mm_rune_event (id_rune, created_at);
