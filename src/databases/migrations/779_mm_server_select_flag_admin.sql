-- =============================================================================
-- Migration 779: MEU MUNDO — tela de servidores (flag) + painel admin (S12)
-- =============================================================================
-- 1) Flag GLOBAL `mm_server_select`, DESLIGADA. Desligada = o jogo entra direto,
--    como sempre (o front lê fail-closed). Ligada = "Entrar no jogo" abre a lista
--    de servidores quando houver servidor no ar. Liga-se só na fatia S14.
-- 2) CPU e eco de cada servidor do jogo, gravados pelo batimento (5 s) para o
--    painel /administracao/meu-mundo/servidores. `cpu_pct` = uso de CPU do
--    processo no intervalo (100 = um núcleo inteiro); `laco_ms` = atraso do laço
--    de eventos (p95 no intervalo), o "eco" do lado do servidor.
-- Idempotente.
-- =============================================================================

INSERT INTO public.tb_feature_flag (flag_key, is_enabled, label, description)
VALUES (
  'mm_server_select', FALSE, 'Meu Mundo: tela de servidores',
  'Ligada: "Entrar no jogo" abre a lista de servidores do jogo (situação, amigos, convite, troca de vaga) quando há servidor no ar. Desligada: entra direto, como hoje. Não mexe em dado do jogo.'
)
ON CONFLICT (flag_key) DO NOTHING;

ALTER TABLE public.mm_game_server ADD COLUMN IF NOT EXISTS cpu_pct REAL;
ALTER TABLE public.mm_game_server ADD COLUMN IF NOT EXISTS laco_ms INTEGER;
