-- =============================================================================
-- Migration 752: POLÍTICA — Simulador de Governo 3D (fatia A1)
-- =============================================================================
-- Chave GLOBAL da cidade 3D em /politica/simulador. Desligada = a tela de hoje
-- (modo lista) segue igual; ligar ou desligar não mexe em nenhum dado do jogo
-- (tb_pol_sim_* é a mesma nas duas telas). Fica desligada até o Alex aprovar
-- o Marco B (primeiro ciclo completo hospital → lei → voto → dia seguinte).
-- =============================================================================

INSERT INTO public.tb_feature_flag (flag_key, is_enabled, label, description)
VALUES (
  'politics_sim_3d', FALSE, 'Política: Simulador de Governo 3D',
  'Ligada: /politica/simulador abre a cidade 3D (o modo lista continua num botão). Desligada: só a tela em lista. Não apaga nem altera partidas.'
)
ON CONFLICT (flag_key) DO NOTHING;
