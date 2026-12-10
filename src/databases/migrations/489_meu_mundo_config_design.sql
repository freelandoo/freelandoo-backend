-- 489 — Meu Mundo: Runas v2 F8 (10/12/2026) — CONFIG CENTRAL DE DESIGN com versão e auditoria.
--
--  • tb_mm_design_config: cada linha é uma VERSÃO da config (1, 2, 3…). `overrides` guarda o conjunto inteiro
--    de números trocados (o resto é o padrão do código, rules/designConfig.js); `changes` guarda o antes/depois
--    de cada número desta versão e se ele mexe na leitura do que já existe ("current") ou só no futuro.
--  • A chave primária na versão faz a concorrência: dois admins salvando em cima da mesma versão → só um entra.
--  • Nada de jogador é reescrito: a config muda a leitura e as próximas contas.
-- Aditiva e idempotente (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS public.tb_mm_design_config (
  version INTEGER PRIMARY KEY,
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  note TEXT NULL,
  acked BOOLEAN NOT NULL DEFAULT FALSE,
  id_user UUID NULL REFERENCES public.tb_user(id_user) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_mm_design_config_version CHECK (version >= 1),
  CONSTRAINT chk_mm_design_config_note CHECK (note IS NULL OR char_length(note) <= 500)
);
